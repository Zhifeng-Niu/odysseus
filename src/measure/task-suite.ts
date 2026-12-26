import type { LLMCompletion } from '../llm/provider.js';
import { ScriptedProvider } from '../llm/scripted.js';
import { runWaypoint } from '../agent/waypoint.js';
import { verifyWaypoint, type AcceptanceSpec, type VerifyLayer } from '../improve/verify.js';
import { createDefaultRegistry } from '../tools/default-registry.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceEvent, TraceEventInput, WaypointOutcome } from '../trace/events.js';
import type { TraceRecorder } from '../trace/recorder.js';
import { createTempRepo, removeTempRepo } from './temp-repo.js';

export interface ToolResultAcceptance {
  tool: string;
  ok?: boolean;
  outputContains?: readonly string[];
  outputExcludes?: readonly string[];
}

export interface TaskCase {
  id: string;
  goal: string;
  seed?: (root: string) => void;
  /** Scripted completions a capable agent would produce for this goal. */
  steps: () => readonly LLMCompletion[];
  acceptance: AcceptanceSpec & { toolResults?: readonly ToolResultAcceptance[] };
}

export interface TaskResult {
  id: string;
  passed: boolean;
  outcome: WaypointOutcome;
  /** True when the verify layers accepted the claimed success. */
  verified: boolean;
  iterations: number;
  reason: string;
}

export interface TaskSuiteSummary {
  total: number;
  succeeded: number;
  successRate: number;
  results: readonly TaskResult[];
}

export interface TaskSuiteOptions {
  registry?: () => ToolRegistry;
  /** How long one task may take to measure; a task that overruns it fails. */
  timeBudgetMs?: number;
}

/**
 * One task gets five minutes of measurement. Seen live: an authored task
 * nested a full fitness measurement inside its sandbox, and one measurement
 * of the suite took two hours and timed out the loop. A task too expensive
 * to judge is not a gain.
 */
export const TASK_TIME_BUDGET_MS = 5 * 60_000;

const READ_ONLY_LAYERS: readonly VerifyLayer[] = ['syntax', 'tests', 'artifact'];

/**
 * Drives the real waypoint runner with a scripted provider per case, in a
 * fresh repo. A case passes only when the claimed success survives the
 * verify layers AND its tool-result expectations hold: "success" without
 * the artifact is not task completion.
 */
export async function runTaskSuite(
  cases: readonly TaskCase[],
  options: TaskSuiteOptions = {}
): Promise<TaskSuiteSummary> {
  const results: TaskResult[] = [];
  for (const task of cases) {
    results.push(await runCase(task, options));
  }
  const succeeded = results.filter((result) => result.passed).length;
  return {
    total: results.length,
    succeeded,
    successRate: results.length > 0 ? succeeded / results.length : 0,
    results,
  };
}

async function runCase(task: TaskCase, options: TaskSuiteOptions): Promise<TaskResult> {
  const root = await createTempRepo(task.seed ? { seed: task.seed } : {});
  try {
    const events: TraceEvent[] = [];
    const trace: TraceRecorder = {
      record: (event: TraceEventInput) => {
        events.push({ ts: '', ...event });
      },
      flush: async () => undefined,
    };
    const run = await withinTimeBudget(
      () =>
        runWaypoint({
          cwd: root,
          goal: task.goal,
          provider: new ScriptedProvider(task.steps()),
          registry: options.registry?.() ?? createDefaultRegistry(),
          trace,
        }),
      options.timeBudgetMs ?? TASK_TIME_BUDGET_MS
    );
    if (run === null) {
      return {
        id: task.id,
        passed: false,
        outcome: 'failure',
        verified: false,
        iterations: 0,
        reason: `task time budget exceeded (${Math.round((options.timeBudgetMs ?? TASK_TIME_BUDGET_MS) / 60_000)} min)`,
      };
    }
    // A case accepted on artifacts expects a diff. A case accepted on tool
    // results alone is read-only work: the tool call itself is the progress.
    const expectsDiff = (task.acceptance.artifacts?.length ?? 0) > 0;
    const report = await verifyWaypoint(
      run,
      { cwd: root, acceptance: task.acceptance },
      expectsDiff ? {} : { layers: READ_ONLY_LAYERS }
    );

    let passed = report.passed;
    let reason = report.reason ?? run.reason ?? '';
    if (passed && task.acceptance.toolResults) {
      const problem = checkToolResults(events, task.acceptance.toolResults);
      if (problem !== null) {
        passed = false;
        reason = problem;
      }
    }
    return {
      id: task.id,
      passed,
      outcome: passed ? 'success' : 'failure',
      verified: report.passed,
      iterations: run.iterations,
      reason,
    };
  } finally {
    await removeTempRepo(root);
  }
}

function checkToolResults(
  events: readonly TraceEvent[],
  specs: readonly ToolResultAcceptance[]
): string | null {
  for (const spec of specs) {
    const candidates = events.filter(
      (event): event is TraceEvent & { type: 'tool-result' } =>
        event.type === 'tool-result' && event.tool === spec.tool
    );
    if (candidates.length === 0) {
      return `tool-result: no result recorded for ${spec.tool}`;
    }
    const satisfied = candidates.some(
      (event) =>
        (spec.ok === undefined || event.ok === spec.ok) &&
        (spec.outputContains ?? []).every((text) => event.summary.includes(text)) &&
        (spec.outputExcludes ?? []).every((text) => !event.summary.includes(text))
    );
    if (!satisfied) {
      const last = candidates[candidates.length - 1];
      return `tool-result: ${spec.tool} did not satisfy the expectation (last result ok=${String(last?.ok)}: ${excerpt(last?.summary ?? '')})`;
    }
  }
  return null;
}

function excerpt(text: string): string {
  return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}

/** Races a task against its budget; null when the budget ran out first. The run itself is not cancellable — its temp repo is removed by the caller, which ends it soon after. */
async function withinTimeBudget<T>(run: () => Promise<T>, budgetMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([run(), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
