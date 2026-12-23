import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GlobTool } from '../../src/tools/glob.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-glob-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function value(result: { ok: boolean; value?: string; error?: string }): string {
  if (result.ok) return result.value ?? '';
  throw new Error(`expected ok, got: ${result.error}`);
}

describe('GlobTool', () => {
  it('lists files matching a recursive pattern as sorted relative paths', async () => {
    mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
    mkdirSync(join(cwd, 'lib'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'x.ts'), '');
    writeFileSync(join(cwd, 'src', 'y.ts'), '');
    writeFileSync(join(cwd, 'src', 'z.txt'), '');
    writeFileSync(join(cwd, 'src', 'deep', 'd.ts'), '');
    writeFileSync(join(cwd, 'lib', 'w.js'), '');

    const out = value(await new GlobTool().execute({ pattern: 'src/**/*.ts' }, ctx));

    expect(out).toContain('src/deep/d.ts');
    expect(out).toContain('src/x.ts');
    expect(out).toContain('src/y.ts');
    expect(out).not.toContain('src/z.txt');
    expect(out).not.toContain('lib/w.js');
    expect(out).toMatch(/3 file\(s\) match/);
  });

  it('matches files directly under a literal directory with *', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'x.ts'), '');
    writeFileSync(join(cwd, 'src', 'nested.ts.md'), '');
    mkdirSync(join(cwd, 'src', 'sub.ts'), { recursive: true });

    const out = value(await new GlobTool().execute({ pattern: 'src/*.ts' }, ctx));

    expect(out).toContain('src/x.ts');
    // `*` never crosses `/`, and directories are not listed as files.
    expect(out).not.toContain('nested.ts.md');
    expect(out).not.toContain('sub.ts');
    expect(out).toMatch(/1 file\(s\) match/);
  });

  it('searches from the agent cwd with a bare pattern or a leading **', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'top.ts'), '');
    writeFileSync(join(cwd, 'src', 'inner.ts'), '');
    writeFileSync(join(cwd, 'src', 'inner.js'), '');

    const bare = value(await new GlobTool().execute({ pattern: '*.ts' }, ctx));
    const starstar = value(await new GlobTool().execute({ pattern: '**/*.ts' }, ctx));

    expect(bare).toContain('top.ts');
    expect(bare).not.toContain('inner.ts');
    expect(starstar).toContain('top.ts');
    expect(starstar).toContain('src/inner.ts');
    expect(starstar).not.toContain('src/inner.js');
  });

  it('supports ? and [...] classes and stays deterministic', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), '');
    writeFileSync(join(cwd, 'src', 'ab.ts'), '');
    writeFileSync(join(cwd, 'src', 'c.ts'), '');

    const question = value(await new GlobTool().execute({ pattern: 'src/?.ts' }, ctx));
    const klass = value(await new GlobTool().execute({ pattern: 'src/[ac].ts' }, ctx));

    expect(question).toContain('src/a.ts');
    expect(question).toContain('src/c.ts');
    expect(question).not.toContain('src/ab.ts');
    expect(klass).toContain('src/a.ts');
    expect(klass).toContain('src/c.ts');
    expect(klass).not.toContain('src/ab.ts');

    // The quarantine nonce is random per call by design; the payload is not.
    const strip = (text: string) => text.replace(/<<<UNTRUSTED-[0-9a-f]{8}/g, '<<<UNTRUSTED-');
    const tool = new GlobTool();
    const first = value(await tool.execute({ pattern: 'src/*.ts' }, ctx));
    const second = value(await tool.execute({ pattern: 'src/*.ts' }, ctx));
    expect(strip(second)).toBe(strip(first));
  });

  it('reports a pattern with no matches as ok, not an error', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'x.js'), '');

    const out = value(await new GlobTool().execute({ pattern: 'src/**/*.ts' }, ctx));

    expect(out).toContain('no files match "src/**/*.ts"');
  });

  it('accepts absolute patterns that stay inside the agent cwd', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'x.ts'), '');

    const out = value(await new GlobTool().execute({ pattern: resolve(cwd, 'src/*.ts') }, ctx));

    expect(out).toContain('src/x.ts');
    expect(out).toMatch(/1 file\(s\) match/);
  });

  it('delivers matches as quarantined data', async () => {
    writeFileSync(join(cwd, 'x.ts'), '');

    const out = value(await new GlobTool().execute({ pattern: '*.ts' }, ctx));

    expect(out).toMatch(/^<<<UNTRUSTED-[0-9a-f]{8} origin="glob"/);
    const nonce = out.match(/^<<<UNTRUSTED-([0-9a-f]{8})/)?.[1];
    expect(out.trim().endsWith(`<<<UNTRUSTED-${nonce} END>>>`)).toBe(true);
  });

  it('is read-only: never mutates and never needs a checkpoint', async () => {
    const tool = new GlobTool();

    expect(tool.mutates?.({ pattern: 'src/*.ts' })).toBe(false);
  });

  it('skips .git entirely', async () => {
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'hooks.ts'), '');
    writeFileSync(join(cwd, 'src', 'ok.ts'), '');

    const out = value(await new GlobTool().execute({ pattern: '**/*.ts' }, ctx));

    expect(out).toContain('src/ok.ts');
    expect(out).not.toContain('.git');
  });

  it('neither follows nor lists symlinks', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'real.ts'), '');
    symlinkSync(join(cwd, 'src'), join(cwd, 'link'));

    const out = value(await new GlobTool().execute({ pattern: '**/*.ts' }, ctx));

    expect(out).toContain('src/real.ts');
    expect(out).not.toContain('link/');

    const throughLink = await new GlobTool().execute({ pattern: 'link/*.ts' }, ctx);
    expect(throughLink.ok).toBe(false);
    expect(throughLink.ok === false && throughLink.error).toMatch(/symlink/);
  });

  it('requires a pattern and rejects invalid or escaping patterns', async () => {
    const tool = new GlobTool();

    await expect(tool.execute({}, ctx)).resolves.toEqual({ ok: false, error: 'pattern required' });
    const escape = await tool.execute({ pattern: '../outside/*.ts' }, ctx);
    const dotdot = await tool.execute({ pattern: 'src/../*.ts' }, ctx);
    const unterminated = await tool.execute({ pattern: 'src/[*.ts' }, ctx);
    const absoluteOutside = await tool.execute(
      { pattern: resolve(cwd, '..', 'elsewhere', '*.ts') },
      ctx
    );
    const missing = await tool.execute({ pattern: 'nope/*.ts' }, ctx);

    for (const result of [escape, dotdot, unterminated, absoluteOutside, missing]) {
      expect(result.ok).toBe(false);
    }
    expect(escape.ok === false && escape.error).toMatch(/outside/);
    expect(escape.ok === false && escape.error).toMatch(/invalid or escapes/);
    expect(unterminated.ok === false && unterminated.error).toMatch(/invalid or escapes/);
    expect(missing.ok === false && missing.error).toMatch(/nope/);
  });
});

describe('default registry', () => {
  it('registers glob so the harness can dispatch it', () => {
    const registry = createDefaultRegistry();

    expect(registry.get('glob')).toBeInstanceOf(GlobTool);
    expect(registry.listSpecs().map((spec) => spec.function.name)).toContain('glob');
    expect(registry.mayMutate('glob', { pattern: 'src/*.ts' })).toBe(false);
  });
});
