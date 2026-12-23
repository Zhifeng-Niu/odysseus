import { execFileNoThrow } from '../util/exec.js';

export interface CheckpointInput {
  cwd: string;
  label: string;
  allowEmpty?: boolean;
}

export type CheckpointResult = { ok: true; sha: string } | { ok: false; error: string };

/**
 * Snapshots the whole working tree (tracked + untracked, not ignored) as a
 * commit so a later rollback can restore it exactly.
 */
export async function createCheckpoint(input: CheckpointInput): Promise<CheckpointResult> {
  const { cwd } = input;
  const inside = await execFileNoThrow('git', ['rev-parse', '--is-inside-work-tree'], { cwd });
  if (inside.exitCode !== 0) {
    return { ok: false, error: `not a git repository: ${inside.stderr.trim()}` };
  }

  const add = await execFileNoThrow('git', ['add', '-A'], { cwd });
  if (add.exitCode !== 0) {
    return { ok: false, error: `git add failed: ${add.stderr.trim()}` };
  }

  const staged = await execFileNoThrow('git', ['diff', '--cached', '--quiet'], { cwd });
  const nothingStaged = staged.exitCode === 0;
  const allowEmpty = input.allowEmpty ?? true;
  if (nothingStaged && !allowEmpty) {
    return { ok: false, error: 'nothing to checkpoint (empty diff)' };
  }

  const commit = await execFileNoThrow(
    'git',
    ['commit', '-m', `checkpoint/${input.label}`, ...(nothingStaged ? ['--allow-empty'] : [])],
    { cwd }
  );
  if (commit.exitCode !== 0) {
    return { ok: false, error: `git commit failed: ${commit.stderr.trim()}` };
  }

  const sha = await execFileNoThrow('git', ['rev-parse', 'HEAD'], { cwd });
  if (sha.exitCode !== 0) {
    return { ok: false, error: `git rev-parse HEAD failed: ${sha.stderr.trim()}` };
  }
  return { ok: true, sha: sha.stdout.trim() };
}
