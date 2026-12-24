import type { LLMProvider } from '../llm/provider.js';
import { runWaypoint } from '../agent/waypoint.js';
import type { ContextBudget } from '../agent/context.js';
import { verifyWaypoint, type AcceptanceSpec, type VerifyLayer } from './verify.js';
import { runSelfImprovementCycle } from './self-improve-core.js';
import { rollbackTo } from './rollback.js';
import { appendCurveEntry, type CurveEntry, type ProposalSource } from './rsi-curve.js';
import { lessonFromCycle, lessonLines, loadLessons, recordLesson } from '../propose/lessons.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceRecorder } from '../trace/recorder.js';
import { execFileNoThrow, type ExecResult } from '../util/exec.js';

export class DirtyTreeError extends Error {
  constructor(
    readonly cwd: string,
    readonly status: string
  ) {
    super(
      `working tree is not clean (${cwd}). A cycle's revert runs git clean -fd and ` +
        'would eat uncommitted work; commit or stash it first.'
    );
    this.name = 'DirtyTreeError';
  }
}

export class NotAGitRepoError extends Error {
  constructor(readonly cwd: string) {
    super(`not a git repository: ${cwd}`);
    this.name = 'NotAGitRepoError';
  }
}

/** A fitness sample: the score, plus the unit-suite flag when the runner knows it. */
export type FitnessSample = number | { score: number; unitPassed: boolean };

export interface RunCyclesOptions {
  /** The repo the agent improves. Must be a clean git tree. */
  cwd: string;
  goals: readonly string[];
  provider: LLMProvider;
  registry: ToolRegistry;
  /** Outside `cwd`: a revert must never delete the curve, a checkpoint must never commit it. */
  curvePath: string;
  /** When set, every cycle writes a lesson here and later cycles read them into the prompt. */
  lessonsPath?: string;
  measure(): Promise<FitnessSample>;
  acceptance?(goal: string): AcceptanceSpec | undefined;
  trace?: TraceRecorder;
  mission?: string;
  source?: ProposalSource;
  maxCycles?: number;
  controlPlane?: boolean;
  /** LLM calls one waypoint may make before it is cut off (default 60). */
  maxIterations?: number;
  /** Which verify layers judge a claimed success, and in what order. */
  verifyLayers?: readonly VerifyLayer[];
  /** Context budget handed to the waypoint runner. */
  contextBudget?: ContextBudget;
  /** Marks the curve entry: a self-chosen direction verifying a frozen task. */
  origin?: 'exam' | 'direction';
  taskSha?: string;
  /** Last gate before a keep (see SelfImproveDeps.beforeKeep). */
  beforeKeep?(): Promise<{ ok: true } | { ok: false; error: string }>;
}

/**
 * Runs self-improvement cycles back to back against one repo and records
 * each on the curve. Each cycle starts from a clean tree; the revert target
 * is the cycle's starting commit, whose tree the pre-mutation checkpoint shares.
 */
export async function runCycles(options: RunCyclesOptions): Promise<readonly CurveEntry[]> {
  await assertCleanRepo(options.cwd);
  const limit = options.maxCycles ?? options.goals.length;
  const entries: CurveEntry[] = [];
  for (const goal of options.goals.slice(0, limit)) {
    entries.push(await runOneCycle(goal, options));
  }
  return entries;
}

async function runOneCycle(goal: string, options: RunCyclesOptions): Promise<CurveEntry> {
  const { cwd } = options;
  const preSha = (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim();
  const trace = options.trace;
  const traceOption = trace ? { trace } : {};
  let lastUnitPassed: boolean | undefined;

  const result = await runSelfImprovementCycle(
    goal,
    {
      runWaypoint: async (waypointGoal) => {
        const lessons = options.lessonsPath
          ? lessonLines(await loadLessons(options.lessonsPath))
          : [];
        const run = await runWaypoint({
          cwd,
          goal: waypointGoal,
          provider: options.provider,
          registry: options.registry,
          ...traceOption,
          ...(options.mission !== undefined ? { mission: options.mission } : {}),
          ...(lessons.length > 0 ? { lessons } : {}),
          ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
          ...(options.contextBudget !== undefined ? { contextBudget: options.contextBudget } : {}),
        });
        const acceptance = options.acceptance?.(waypointGoal);
        const report = await verifyWaypoint(
          run,
          { cwd, ...(acceptance ? { acceptance } : {}) },
          options.verifyLayers ? { ...traceOption, layers: options.verifyLayers } : traceOption
        );
        const failReason = report.reason ?? run.reason;
        return {
          outcome: report.outcome,
          iterationsUsed: run.iterations,
          ...(failReason !== undefined ? { failReason } : {}),
        };
      },
      changedFilesSinceCheckpoint: () => changedFilesSince(cwd, preSha),
      revertToCheckpoint: async () => {
        const reverted = await rollbackTo({ cwd, sha: preSha, allowedShas: [preSha] });
        if (!reverted.ok) throw new Error(`revert failed: ${reverted.error}`);
      },
      measure: async () => {
        const sample = await options.measure();
        if (typeof sample !== 'number') lastUnitPassed = sample.unitPassed;
        return typeof sample === 'number' ? sample : sample.score;
      },
      commitChanges: async (message) => {
        await git(cwd, 'add', '-A');
        const staged = await git(cwd, 'diff', '--cached', '--quiet');
        if (staged.exitCode !== 0) {
          const committed = await git(cwd, 'commit', '-m', message);
          if (committed.exitCode !== 0) {
            throw new Error(`git commit failed: ${committed.stderr}`);
          }
        }
        return (await git(cwd, 'rev-parse', 'HEAD')).stdout.trim();
      },
      ...(options.beforeKeep ? { beforeKeep: options.beforeKeep } : {}),
    },
    { controlPlane: options.controlPlane ?? true }
  );

  const entry: CurveEntry = {
    ts: new Date().toISOString(),
    proposal: goal,
    verdict: result.verdict,
    fitnessBefore: result.fitnessBefore,
    ...(result.fitnessAfter !== undefined ? { fitnessAfter: result.fitnessAfter } : {}),
    ...(result.delta !== undefined ? { delta: result.delta } : {}),
    ...(result.commit !== undefined ? { commit: result.commit } : {}),
    ...(result.violations !== undefined ? { violations: result.violations } : {}),
    ...(result.failReason !== undefined ? { failReason: result.failReason } : {}),
    ...(lastUnitPassed !== undefined ? { unitPassed: lastUnitPassed } : {}),
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    ...(options.taskSha !== undefined ? { taskSha: options.taskSha } : {}),
    provider: options.provider.getModel(),
    source: options.source ?? 'human',
  };
  const recorded: CurveEntry = { ...entry };
  if (entry.verdict === 'improved' && options.lessonsPath) {
    // Lessons contract: a kept improvement that cannot be learned from is
    // not complete. Revert it rather than keep an unrecorded gain.
    try {
      await recordLesson(options.lessonsPath, lessonFromCycle(entry));
    } catch (err) {
      await rollbackTo({ cwd, sha: preSha, allowedShas: [preSha] });
      const reason = `improvement reverted: its lesson could not be recorded (${err instanceof Error ? err.message : String(err)})`;
      recorded.verdict = 'failure';
      recorded.failReason = reason;
      delete recorded.commit;
      delete recorded.delta;
    }
  }
  if (recorded.verdict !== 'improved' && options.lessonsPath) {
    await recordLesson(options.lessonsPath, lessonFromCycle(recorded)).catch(() => undefined);
  }
  await appendCurveEntry(options.curvePath, recorded);
  return recorded;
}

async function assertCleanRepo(cwd: string): Promise<void> {
  const inside = await git(cwd, 'rev-parse', '--is-inside-work-tree');
  if (inside.exitCode !== 0) throw new NotAGitRepoError(cwd);
  const status = await git(cwd, 'status', '--porcelain');
  if (status.stdout.trim().length > 0) throw new DirtyTreeError(cwd, status.stdout.trim());
}

/**
 * Everything that differs from `sha`: tracked changes (committed or not) plus
 * untracked files. `git status` alone would miss a change the agent committed
 * itself, which must not slip past the control-plane guard.
 */
async function changedFilesSince(cwd: string, sha: string): Promise<readonly string[]> {
  const diff = await git(cwd, 'diff', '--name-only', sha);
  const status = await git(cwd, 'status', '--porcelain', '--untracked-files=all');
  const files = new Set(lines(diff.stdout));
  for (const line of lines(status.stdout)) {
    if (line.startsWith('?? ')) files.add(line.slice(3).trim());
  }
  return [...files];
}

function lines(text: string): string[] {
  return text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
}

function git(cwd: string, ...args: string[]): Promise<ExecResult> {
  return execFileNoThrow('git', args, { cwd });
}
