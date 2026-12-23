import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GrepTool } from '../../src/tools/grep.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-grep-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function value(result: { ok: boolean; value?: string; error?: string }): string {
  if (result.ok) return result.value ?? '';
  throw new Error(`expected ok, got: ${result.error}`);
}

describe('GrepTool', () => {
  it('finds matching lines recursively, as relative path:line:text rows', async () => {
    mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
    mkdirSync(join(cwd, 'lib'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), 'TODO fix\n');
    writeFileSync(join(cwd, 'src', 'b.ts'), 'clean\n');
    writeFileSync(join(cwd, 'src', 'deep', 'c.ts'), 'also TODO here\n');
    writeFileSync(join(cwd, 'lib', 'd.ts'), 'TODO elsewhere\n');

    const result = await new GrepTool().execute({ pattern: 'TODO', path: 'src' }, ctx);

    const out = value(result);
    expect(out).toContain('src/a.ts:1:TODO fix');
    expect(out).toContain('src/deep/c.ts:1:also TODO here');
    expect(out).not.toContain('src/b.ts');
    expect(out).not.toContain('lib/d.ts');
    expect(out).toMatch(/2 match\(es\) in 2 file\(s\)/);
  });

  it('searches a single file when the path is one', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\nTODO y\nx\nTODO z\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO', path: 'a.txt' }, ctx));

    expect(out).toContain('a.txt:2:TODO y');
    expect(out).toContain('a.txt:4:TODO z');
    expect(out).toContain('2 match(es)');
  });

  it('defaults to the whole agent cwd and strips CRLF line endings', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), 'TODO fix\r\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO' }, ctx));

    expect(out).toContain('src/a.ts:1:TODO fix');
    expect(out).not.toContain('\r');
  });

  it('reports a search with no matches as ok, not an error', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'nothing here\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO', path: 'a.txt' }, ctx));

    expect(out).toContain('no matches for "TODO"');
  });

  it('matches literally and case-sensitively', async () => {
    writeFileSync(join(cwd, 'a.ts'), 'TODO\ntodo .*\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO', path: 'a.ts' }, ctx));

    expect(out).toContain('a.ts:1:TODO');
    expect(out).toContain('1 match(es) in 1 file(s)');
    expect(out).not.toContain('todo .');
  });

  it('delivers matches as quarantined data', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), 'TODO fix\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO', path: 'src' }, ctx));

    expect(out).toMatch(/^<<<UNTRUSTED-[0-9a-f]{8} origin="grep"/);
    const nonce = out.match(/^<<<UNTRUSTED-([0-9a-f]{8})/)?.[1];
    expect(out.trim().endsWith(`<<<UNTRUSTED-${nonce} END>>>`)).toBe(true);
  });

  it('is read-only: never mutates and never needs a checkpoint', async () => {
    const tool = new GrepTool();

    expect(tool.mutates?.({ pattern: 'x', path: 'src' })).toBe(false);
  });

  it('requires a pattern and rejects paths outside the agent cwd', async () => {
    const tool = new GrepTool();

    await expect(tool.execute({ path: 'src' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'pattern required',
    });
    const escape = await tool.execute({ pattern: 'x', path: '../outside' }, ctx);
    const absolute = await tool.execute({ pattern: 'x', path: resolve(cwd, '..', 'elsewhere') }, ctx);

    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/outside/);
    expect(absolute.ok).toBe(false);
  });

  it('errors on a missing or symlinked path instead of silently passing', async () => {
    const tool = new GrepTool();
    const missing = await tool.execute({ pattern: 'x', path: 'nope' }, ctx);
    expect(missing.ok).toBe(false);
    expect(missing.ok === false && missing.error).toMatch(/nope/);

    writeFileSync(join(cwd, 'real.txt'), 'TODO x\n');
    symlinkSync(join(cwd, 'real.txt'), join(cwd, 'link.txt'));
    const link = await tool.execute({ pattern: 'x', path: 'link.txt' }, ctx);
    expect(link.ok).toBe(false);
    expect(link.ok === false && link.error).toMatch(/symlink/);
  });

  it('skips .git and binary files without failing the search', async () => {
    mkdirSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, '.git', 'config'), 'TODO in git config\n');
    writeFileSync(join(cwd, 'src', 'bin.dat'), 'TODO\u0000binary\n');
    writeFileSync(join(cwd, 'src', 'ok.ts'), 'TODO visible\n');

    const out = value(await new GrepTool().execute({ pattern: 'TODO', path: '.' }, ctx));

    expect(out).toContain('src/ok.ts:1:TODO visible');
    expect(out).not.toContain('.git');
    expect(out).not.toContain('bin.dat');
    expect(out).toContain('[skipped 1 binary file(s)]');
  });

  it('is deterministic across runs', async () => {
    for (const dir of ['src/x', 'src/a', 'src/m']) {
      mkdirSync(join(cwd, dir), { recursive: true });
      writeFileSync(join(cwd, dir, 'f.ts'), 'TODO one\n');
    }

    // The quarantine nonce is random per call by design; the payload is not.
    const strip = (text: string) => text.replace(/<<<UNTRUSTED-[0-9a-f]{8}/g, '<<<UNTRUSTED-');
    const tool = new GrepTool();
    const first = value(await tool.execute({ pattern: 'TODO', path: 'src' }, ctx));
    const second = value(await tool.execute({ pattern: 'TODO', path: 'src' }, ctx));

    expect(strip(second)).toBe(strip(first));
  });
});

describe('default registry', () => {
  it('registers grep so the harness can dispatch it', () => {
    const registry = createDefaultRegistry();

    expect(registry.get('grep')).toBeInstanceOf(GrepTool);
    expect(registry.listSpecs().map((spec) => spec.function.name)).toContain('grep');
    expect(registry.mayMutate('grep', { pattern: 'x', path: 'src' })).toBe(false);
  });
});
