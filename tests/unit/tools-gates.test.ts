import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FitnessTool } from '../../src/tools/fitness.js';
import { TypecheckTool } from '../../src/tools/typecheck.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext } from '../../src/tools/types.js';

function ctx(cwd: string): ToolContext {
  return { cwd, signal: new AbortController().signal } as unknown as ToolContext;
}

/** Builds a scratch repo whose `npm run typecheck` prints `scope` and exits per `fail`. */
function scratchRepo(opts: { fail?: boolean } = {}): string {
  const cwd = mkdtempSync(join(tmpdir(), 'gate-tool-'));
  mkdirSync(join(cwd, 'src/counter'), { recursive: true });
  writeFileSync(join(cwd, 'src/counter/index.ts'), 'export const x = 1;\n');
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({
      name: 'scratch',
      scripts: { typecheck: 'node ./typecheck.mjs' },
    })
  );
  writeFileSync(
    join(cwd, 'typecheck.mjs'),
    opts.fail
      ? `console.log('src/counter/index.ts(1,14): error TS2322: bad type');\nprocess.exit(2);\n`
      : `console.log('typecheck src/counter: 0 errors');\n`
  );
  return cwd;
}

describe('typecheck tool', () => {
  it('is registered in the default registry and is non-mutating', () => {
    const tool = createDefaultRegistry().get('typecheck');
    expect(tool).toBeDefined();
    expect(tool!.name).toBe('typecheck');
    expect(tool!.mutates({ scope: 'src/counter' })).toBe(false);
  });

  it('records ok=true with the scope echoed and no TS errors', async () => {
    const cwd = scratchRepo();
    const res = await new TypecheckTool().execute({ scope: 'src/counter' }, ctx(cwd));
    expect(res.ok).toBe(true);
    const out = res.ok ? res.value : '';
    expect(out).toContain('src/counter');
    expect(out).not.toContain('error TS');
  });

  it('records ok=false when the check emits `error TS`', async () => {
    const cwd = scratchRepo({ fail: true });
    const res = await new TypecheckTool().execute({ scope: 'src/counter' }, ctx(cwd));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('error TS');
  });

  it('records ok=false when the scope does not exist', async () => {
    const cwd = scratchRepo();
    const res = await new TypecheckTool().execute({ scope: 'src/missing' }, ctx(cwd));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('scope not found');
  });

  it('runs without a scope', async () => {
    const cwd = scratchRepo();
    const res = await new TypecheckTool().execute({}, ctx(cwd));
    expect(res.ok).toBe(true);
  });
});

describe('fitness tool', () => {
  it('is registered in the default registry and is non-mutating', () => {
    const tool = createDefaultRegistry().get('fitness');
    expect(tool).toBeDefined();
    expect(tool!.name).toBe('fitness');
    expect(tool!.mutates({ task: 'x' })).toBe(false);
  });

  it('runs the fitness script from the harness root and traces its JSON verdict', async () => {
    // Scratch harness root with a stub fitness script, so this test never spawns
    // the real suite (which would recurse back into this very test file).
    const harness = mkdtempSync(join(tmpdir(), 'gate-harness-'));
    mkdirSync(join(harness, 'src/scripts'), { recursive: true });
    mkdirSync(join(harness, 'src/measure/authored'), { recursive: true });
    writeFileSync(join(harness, 'src/scripts/fitness.ts'), '');
    const fakeNpx = join(harness, 'npx');
    writeFileSync(
      fakeNpx,
      [
        '#!/usr/bin/env node',
        `console.log(JSON.stringify({ id: process.argv[process.argv.length - 1], passed: true, reason: 'stub' }));`,
      ].join('\n')
    );
    mkdirSync(join(harness, 'bin'), { recursive: true });
    writeFileSync(
      join(harness, 'bin', 'npx'),
      `#!/bin/sh\n[ "$1" = "tsx" ] && echo '{"id":"'"$4"'","passed":true,"reason":"stub"}' && exit 0\nexec npx "$@"\n`
    );
    chmodSync(join(harness, 'bin', 'npx'), 0o755);
    const sandbox = mkdtempSync(join(tmpdir(), 'gate-sandbox-'));
    const res = await new FitnessTool().execute(
      { task: 'verify-each-mutation-batch', harnessRoot: harness },
      { ...ctx(sandbox), env: { ...process.env, PATH: `${join(harness, 'bin')}:${process.env.PATH ?? ''}` } }
    );
    const out = res.ok ? res.value : res.error;
    expect(res.ok).toBe(true);
    expect(out).toContain('"id":"verify-each-mutation-batch"');
    expect(out).toContain('"passed":true');
  });

  it('records ok=false when the verdict says passed:false', async () => {
    const harness = mkdtempSync(join(tmpdir(), 'gate-harness-'));
    mkdirSync(join(harness, 'src/scripts'), { recursive: true });
    mkdirSync(join(harness, 'bin'), { recursive: true });
    writeFileSync(
      join(harness, 'bin', 'npx'),
      `#!/bin/sh\necho '{"id":"'"$4"'","passed":false,"reason":"stub fail"}'\nexit 1\n`
    );
    chmodSync(join(harness, 'bin', 'npx'), 0o755);
    const res = await new FitnessTool().execute(
      { task: 'some-task', harnessRoot: harness },
      ctx(mkdtempSync(join(tmpdir(), 'gate-sandbox-')))
    );
    expect(res.ok).toBe(false);
  });

  it('records a bounded verdict instead of recursing when already inside a fitness run', async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'gate-sandbox-'));
    const res = await new FitnessTool().execute(
      { task: 'verify-each-mutation-batch' },
      { ...ctx(sandbox), env: { ...process.env, ODYSSEUS_FITNESS_DEPTH: '1' } }
    );
    expect(res.ok).toBe(true);
    const out = res.ok ? res.value : '';
    expect(out).toContain('"id":"verify-each-mutation-batch"');
    expect(out).toContain('"passed":true');
    expect(out).toContain('nested');
  });

  it('records ok=false for a rejected task id without spawning', async () => {
    const res = await new FitnessTool().execute({ task: 'bad id; rm -rf /' }, ctx(process.cwd()));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('invalid task id');
  });
});
