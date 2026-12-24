import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileNoThrow } from '../util/exec.js';
import { authoredTaskPath, type AuthoredTaskData } from '../measure/authored-tasks.js';
import { canonicalJson, readAuthoredTaskFile, taskSha, validateAuthoredTask } from '../propose/authoring.js';
import { runTaskInRepo } from '../measure/measure-in-repo.js';

/**
 * Generational freeze. A frozen task is immutable while it is in force — but
 * a frozen task can be wrong (seen live: the task ran a script it never
 * seeded into its sandbox, so no harness could ever pass it). A revision is
 * accepted when it still separates: acceptance may only grow, the revised
 * task must still fail on the harness it was authored against, and pass on
 * the current one. That is the same test a fresh task takes, one generation on.
 */

export interface AcceptanceVerdict {
  ok: boolean;
  reason?: string;
}

type Acceptance = AuthoredTaskData['acceptance'];

export function acceptanceGrew(original: AuthoredTaskData, revised: AuthoredTaskData): AcceptanceVerdict {
  const before = clauses(original.acceptance);
  const after = clauses(revised.acceptance);
  const missing = [...before].filter((clause) => !after.has(clause));
  if (missing.length > 0) {
    return { ok: false, reason: `acceptance may only grow: dropped ${missing.join('; ')}` };
  }
  return { ok: true };
}

function clauses(acceptance: Acceptance): Set<string> {
  const out = new Set<string>();
  for (const artifact of acceptance.artifacts ?? []) {
    for (const fragment of Array.isArray(artifact.contains) ? artifact.contains : [artifact.contains]) {
      out.add(`artifact:${artifact.path}:${fragment}`);
    }
  }
  for (const result of acceptance.toolResults ?? []) {
    for (const item of result.outputContains ?? []) out.add(`contains:${result.tool}:${item}`);
    for (const item of result.outputExcludes ?? []) out.add(`excludes:${result.tool}:${item}`);
  }
  return out;
}

export async function readTaskAt(
  cwd: string,
  ref: string,
  id: string
): Promise<{ data: AuthoredTaskData; sha: string } | null> {
  const shown = await execFileNoThrow('git', ['show', `${ref}:${authoredTaskPath(cwd, id).slice(resolve(cwd).length + 1)}`], {
    cwd,
  });
  if (shown.exitCode !== 0) return null;
  try {
    const data = JSON.parse(shown.stdout) as AuthoredTaskData;
    return { data, sha: taskSha(data) };
  } catch {
    return null;
  }
}

/** Runs `fn` inside a throwaway worktree of `ref`; the worktree is gone afterwards. */
export async function withWorktree<T>(cwd: string, ref: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'odysseus-wt-'));
  const added = await execFileNoThrow('git', ['worktree', 'add', '--detach', dir, ref], { cwd });
  if (added.exitCode !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new Error(`worktree add failed: ${added.stderr}`);
  }
  try {
    const modules = join(cwd, 'node_modules');
    await symlink(modules, join(dir, 'node_modules')).catch(() => undefined);
    return await fn(dir);
  } finally {
    await execFileNoThrow('git', ['worktree', 'remove', '--force', dir], { cwd });
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RevisionVerdict {
  accepted: boolean;
  reason: string;
  newSha?: string;
  parentSha?: string;
  generation?: number;
}

export interface RevisionInput {
  taskId: string;
  frozenSha: string;
  /** The commit the cycle started from: the harness the task was authored against. */
  startRef: string;
  taskCommand: readonly string[];
  reason: string;
  frozenGeneration?: number;
}

export async function evaluateTaskRevision(cwd: string, input: RevisionInput): Promise<RevisionVerdict> {
  const { taskId, frozenSha, startRef, taskCommand } = input;
  const revised = await readAuthoredTaskFile(cwd, taskId);
  if (revised === null) return { accepted: false, reason: `no revised task ${taskId} on disk` };

  const original = await readTaskAt(cwd, startRef, taskId);
  if (original === null || original.sha !== frozenSha) {
    return { accepted: false, reason: `frozen task ${taskId} not found at ${startRef}` };
  }

  const grew = acceptanceGrew(original.data, revised.data);
  if (!grew.ok) return { accepted: false, reason: grew.reason ?? 'acceptance may only grow' };

  const validation = validateAuthoredTask(revised.data, { existingIds: [], passingTaskIds: [] });
  if (!validation.ok) return { accepted: false, reason: `revised task is invalid: ${validation.problems.join('; ')}` };

  const onOld = await withWorktree(cwd, startRef, async (dir) => {
    const path = authoredTaskPath(dir, taskId);
    await mkdir(join(path, '..'), { recursive: true });
    await (await import('node:fs/promises')).writeFile(path, `${canonicalJson(revised.data)}\n`, 'utf8');
    return runTaskInRepo(dir, taskId, taskCommand).then(
      (result) => result.passed,
      () => false
    );
  });
  if (onOld) {
    return {
      accepted: false,
      reason: `the old harness already passes the revised task: the revision does not separate before from after`,
    };
  }

  let onCurrent = false;
  try {
    onCurrent = (await runTaskInRepo(cwd, taskId, taskCommand)).passed;
  } catch {
    onCurrent = false;
  }
  if (!onCurrent) return { accepted: false, reason: 'the revised task does not pass on the current harness' };

  return {
    accepted: true,
    reason: input.reason,
    newSha: revised.sha,
    parentSha: frozenSha,
    generation: (input.frozenGeneration ?? 1) + 1,
  };
}
