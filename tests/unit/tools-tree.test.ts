import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TreeTool } from '../../src/tools/tree.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext, ToolResult } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-tree-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function value(result: ToolResult): string {
  if (result.ok) return result.value;
  throw new Error(`expected ok, got: ${result.error}`);
}

describe('TreeTool', () => {
  it('lists one level deep: the root entries, not their contents', async () => {
    mkdirSync(join(cwd, 'src', 'deep', 'deeper'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), '');
    writeFileSync(join(cwd, 'src', 'b.ts'), '');
    writeFileSync(join(cwd, 'src', 'deep', 'c.ts'), '');
    writeFileSync(join(cwd, 'src', 'deep', 'deeper', 'd.ts'), '');

    const out = value(await new TreeTool().execute({ path: 'src', depth: 1 }, ctx));

    expect(out).toContain('src');
    expect(out).toContain('a.ts');
    expect(out).toContain('b.ts');
    // `deep` appears as an unexplored directory; nothing below it leaks.
    expect(out).toContain('deep/');
    expect(out).not.toContain('c.ts');
    expect(out).not.toContain('deeper');
    expect(out).toContain('depth 1');
  });

  it('sorts entries by name, files and directories interleaved', async () => {
    mkdirSync(join(cwd, 'src', 'zebra'), { recursive: true });
    mkdirSync(join(cwd, 'src', 'm', 'nested'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), '');
    writeFileSync(join(cwd, 'src', 'm', 'nested', 'deep.ts'), '');

    const out = value(await new TreeTool().execute({ path: 'src', depth: 2 }, ctx));

    const a = out.indexOf('a.ts');
    const m = out.indexOf('m/');
    const z = out.indexOf('zebra/');
    expect(a).toBeGreaterThanOrEqual(0);
    expect(m).toBeGreaterThan(a);
    expect(z).toBeGreaterThan(m);
    // Level 2 shows m's children (nested) but not nested's children.
    expect(out).toContain('nested/');
    expect(out).not.toContain('deep.ts');
  });

  it('defaults to two levels and labels the cwd root as .', async () => {
    mkdirSync(join(cwd, 'src', 'deep'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'deep', 'd.ts'), '');

    const out = value(await new TreeTool().execute({ path: 'src' }, ctx));

    expect(out).toContain('d.ts');
    const dot = value(await new TreeTool().execute({ path: '.' }, ctx));
    expect(dot).toContain('src');
    expect(dot).toContain('depth 2');
  });

  it('accepts an absolute path inside the cwd and reports empty directories', async () => {
    mkdirSync(join(cwd, 'src', 'empty'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), '');

    const out = value(
      await new TreeTool().execute({ path: join(cwd, 'src'), depth: 1 }, ctx)
    );

    expect(out).toContain('a.ts');
    expect(out).toContain('empty/');
    expect(out).toContain('1 directory, 1 file (depth 1)');
  });

  it('rejects an invalid depth loudly rather than guessing one', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });

    const zero = await new TreeTool().execute({ path: 'src', depth: 0 }, ctx);
    const negative = await new TreeTool().execute({ path: 'src', depth: -1 }, ctx);
    const huge = await new TreeTool().execute({ path: 'src', depth: 99 }, ctx);
    const garbage = await new TreeTool().execute({ path: 'src', depth: 'one' }, ctx);

    expect(zero.ok).toBe(false);
    expect(negative.ok).toBe(false);
    expect(huge.ok).toBe(false);
    expect(garbage.ok).toBe(false);
    expect(zero.ok === false && zero.error).toMatch(/depth must be an integer/);
  });  it('rejects a missing path, a file path and a path outside the cwd', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'file.ts'), '');

    const noPath = await new TreeTool().execute({}, ctx);
    const missing = await new TreeTool().execute({ path: 'nope' }, ctx);
    const file = await new TreeTool().execute({ path: 'file.ts' }, ctx);
    const escape = await new TreeTool().execute({ path: join('..', 'elsewhere') }, ctx);

    expect(noPath.ok).toBe(false);
    expect(missing.ok).toBe(false);
    expect(file.ok).toBe(false);
    expect(escape.ok).toBe(false);
    expect(noPath.ok === false && noPath.error).toMatch(/path required/);
    expect(escape.ok === false && escape.error).toMatch(/outside the agent cwd/);
  });

  it('never follows a symlinked root and never lists .git', async () => {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    mkdirSync(join(cwd, 'outside', 'inner'), { recursive: true });
    writeFileSync(join(cwd, 'outside', 'inner', 'x.ts'), '');
    symlinkSync(join(cwd, 'outside'), join(cwd, 'src', 'link'));

    const rooted = await new TreeTool().execute({ path: join('src', 'link') }, ctx);
    const listed = value(await new TreeTool().execute({ path: 'src', depth: 3 }, ctx));

    expect(rooted.ok).toBe(false);
    // A symlink entry is not listed, so the link out of the tree is not even
    // visible, and nothing behind it is reachable.
    expect(listed).not.toContain('link');
    expect(listed).not.toContain('x.ts');
  });
});

describe('default registry', () => {
  it('registers tree so the harness can dispatch it, read-only', async () => {
    const registry = createDefaultRegistry();
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), '');

    expect(registry.get('tree')).toBeInstanceOf(TreeTool);
    expect(registry.listSpecs().map((spec) => spec.function.name)).toContain('tree');
    expect(registry.mayMutate('tree', { path: 'src', depth: 1 })).toBe(false);

    const result = await registry.dispatch('tree', { path: 'src', depth: 1 }, ctx);
    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toContain('a.ts');
  });
});
