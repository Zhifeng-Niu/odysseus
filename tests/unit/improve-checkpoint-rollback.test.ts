import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckpoint } from '../../src/improve/checkpoint.js';
import { rollbackTo } from '../../src/improve/rollback.js';
import { gitIn, makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
function repo(): string {
  const dir = makeGitRepo();
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('createCheckpoint', () => {
  it('commits the dirty tree and returns a sha that contains the changes', async () => {
    const cwd = repo();
    writeFileSync(join(cwd, 'work.txt'), 'in progress');

    const result = await createCheckpoint({ cwd, label: 'wp1' });

    expect(result.ok).toBe(true);
    const sha = result.ok ? result.sha : '';
    expect(gitIn(cwd, 'rev-parse', 'HEAD').trim()).toBe(sha);
    expect(gitIn(cwd, 'show', `${sha}:work.txt`)).toBe('in progress');
    expect(gitIn(cwd, 'log', '-1', '--pretty=%s').trim()).toBe('checkpoint/wp1');
  });

  it('allows an empty checkpoint on a clean tree by default', async () => {
    const cwd = repo();

    const result = await createCheckpoint({ cwd, label: 'clean' });

    expect(result.ok).toBe(true);
    expect(gitIn(cwd, 'log', '-1', '--pretty=%s').trim()).toBe('checkpoint/clean');
  });

  it('refuses an empty checkpoint when allowEmpty is false', async () => {
    const cwd = repo();

    await expect(createCheckpoint({ cwd, label: 'x', allowEmpty: false })).resolves.toEqual({
      ok: false,
      error: 'nothing to checkpoint (empty diff)',
    });
  });

  it('reports a non-repo directory as a structured error', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    rmSync(join(cwd, '.git'), { recursive: true, force: true });

    const result = await createCheckpoint({ cwd, label: 'x' });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/not a git repository/);
  });
});

describe('rollbackTo', () => {
  it('restores tracked files and removes untracked ones, keeping gitignored files', async () => {
    const cwd = repo();
    writeFileSync(join(cwd, '.gitignore'), 'ignored.txt\n');
    gitIn(cwd, 'add', '-A');
    gitIn(cwd, 'commit', '-q', '-m', 'gitignore');
    const sha = gitIn(cwd, 'rev-parse', 'HEAD').trim();

    writeFileSync(join(cwd, 'README.md'), 'mutated\n');
    mkdirSync(join(cwd, 'newdir'));
    writeFileSync(join(cwd, 'newdir', 'junk.txt'), 'junk');
    writeFileSync(join(cwd, 'ignored.txt'), 'keep me');

    const result = await rollbackTo({ cwd, sha });

    expect(result).toEqual({ ok: true, sha });
    expect(gitIn(cwd, 'show', 'HEAD:README.md')).toBe('seed\n');
    expect(gitIn(cwd, 'status', '--porcelain').trim()).toBe('');
    expect(existsSync(join(cwd, 'newdir', 'junk.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'ignored.txt'))).toBe(true);
  });

  it('is idempotent: rolling back twice is safe', async () => {
    const cwd = repo();
    const sha = gitIn(cwd, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(cwd, 'README.md'), 'changed\n');

    await rollbackTo({ cwd, sha });
    await expect(rollbackTo({ cwd, sha })).resolves.toEqual({ ok: true, sha });
    expect(gitIn(cwd, 'status', '--porcelain').trim()).toBe('');
  });

  it('refuses a sha outside the allowed list', async () => {
    const cwd = repo();
    const sha = gitIn(cwd, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(cwd, 'README.md'), 'changed\n');

    const result = await rollbackTo({ cwd, sha, allowedShas: ['deadbeef'] });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/safety violation/);
    expect(gitIn(cwd, 'status', '--porcelain').trim()).not.toBe('');
  });

  it('reports an unknown revision as a structured error', async () => {
    const cwd = repo();

    const result = await rollbackTo({ cwd, sha: '0'.repeat(40) });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/unknown revision/);
  });
});
