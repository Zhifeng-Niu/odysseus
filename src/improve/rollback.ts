import { execFileNoThrow } from '../util/exec.js';

export interface RollbackInput {
  cwd: string;
  sha: string;
  /**
   * Zeroth-law guard: when provided, the target must be in this list, so
   * the agent can never hard-reset to arbitrary history.
   */
  allowedShas?: readonly string[];
}

export type RollbackResult = { ok: true; sha: string } | { ok: false; error: string };

/**
 * Hard-resets to a checkpoint and removes untracked files written since.
 * Gitignored files are preserved. Idempotent.
 */
export async function rollbackTo(input: RollbackInput): Promise<RollbackResult> {
  const { cwd, sha } = input;
  if (input.allowedShas && !input.allowedShas.includes(sha)) {
    return {
      ok: false,
      error: `safety violation: SHA ${sha} is not in this session's allowed list`,
    };
  }

  const exists = await execFileNoThrow('git', ['cat-file', '-t', sha], { cwd });
  if (exists.exitCode !== 0) {
    return { ok: false, error: `unknown revision ${sha}: ${exists.stderr.trim()}` };
  }

  const reset = await execFileNoThrow('git', ['reset', '--hard', sha], { cwd });
  if (reset.exitCode !== 0) {
    return { ok: false, error: `git reset failed: ${reset.stderr.trim()}` };
  }

  const clean = await execFileNoThrow('git', ['clean', '-fd'], { cwd });
  if (clean.exitCode !== 0) {
    return { ok: false, error: `git clean failed: ${clean.stderr.trim()}` };
  }

  return { ok: true, sha };
}
