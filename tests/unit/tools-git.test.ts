import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GitTool } from '../../src/tools/git.js';
import { gitIn, makeGitRepo, removeDir } from '../helpers/git-repo.js';
import type { ToolContext } from '../../src/tools/types.js';

const repos: string[] = [];
function repo(): { cwd: string; ctx: ToolContext } {
  const cwd = makeGitRepo();
  repos.push(cwd);
  return { cwd, ctx: { cwd } };
}
afterEach(() => {
  for (const dir of repos.splice(0)) removeDir(dir);
});

describe('GitTool', () => {
  it('commits staged changes and returns the new sha', async () => {
    const { cwd, ctx } = repo();
    writeFileSync(join(cwd, 'new.txt'), 'x');

    const result = await new GitTool().execute({ operation: 'commit', addAll: true, message: 'add new' }, ctx);

    expect(result.ok).toBe(true);
    const sha = result.ok ? result.value : '';
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(gitIn(cwd, 'rev-parse', 'HEAD').trim()).toBe(sha);
    expect(gitIn(cwd, 'log', '-1', '--pretty=%s').trim()).toBe('add new');
  });

  it('refuses to commit when nothing is staged', async () => {
    const { ctx } = repo();

    const result = await new GitTool().execute({ operation: 'commit', message: 'empty' }, ctx);

    expect(result).toEqual({ ok: false, error: 'nothing staged to commit' });
  });

  it('requires a commit message', async () => {
    const { ctx } = repo();

    await expect(new GitTool().execute({ operation: 'commit' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'commit message required',
    });
  });

  it('reports status, log, rev-parse and diff read-only', async () => {
    const { cwd, ctx } = repo();
    const tool = new GitTool();

    await expect(tool.execute({ operation: 'status' }, ctx)).resolves.toEqual({
      ok: true,
      value: 'nothing to commit, working tree clean',
    });
    writeFileSync(join(cwd, 'dirty.txt'), 'x');
    const dirty = await tool.execute({ operation: 'status' }, ctx);
    expect(dirty).toEqual({ ok: true, value: '?? dirty.txt' });

    const log = await tool.execute({ operation: 'log', limit: 1 }, ctx);
    expect(log).toEqual({ ok: true, value: expect.stringContaining('seed') });

    const rev = await tool.execute({ operation: 'rev-parse' }, ctx);
    expect(rev.ok && rev.value).toMatch(/^[0-9a-f]{40}$/);

    const diff = await tool.execute({ operation: 'diff', target: 'HEAD' }, ctx);
    expect(diff.ok).toBe(true);
  });

  it('does not expose reset: only commit mutates', async () => {
    const { ctx } = repo();
    const tool = new GitTool();

    await expect(tool.execute({ operation: 'reset', target: 'HEAD~1' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'Unknown git operation: reset',
    });
    expect(tool.mutates?.({ operation: 'commit' })).toBe(true);
    expect(tool.mutates?.({ operation: 'log' })).toBe(false);
  });
});
