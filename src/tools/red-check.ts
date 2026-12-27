import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { taskFromData } from '../measure/authored-tasks.js';
import { createTempRepo, removeTempRepo } from '../measure/temp-repo.js';
import { ScriptedProvider } from '../llm/scripted.js';
import { createDefaultRegistry } from './default-registry.js';
import { runWaypoint } from '../agent/waypoint.js';
import { verifyWaypoint } from '../improve/verify.js';
import type { TaskCase } from '../measure/task-suite.js';
import type { AuthoredTaskData } from '../measure/authored-tasks.js';
import type { WaypointRun } from '../agent/waypoint.js';
import type { Tool, ToolContext, ToolResult } from './types.js';
import type { ToolRegistry } from './registry.js';
import type { TraceRecorder } from '../trace/recorder.js';

export interface RedCheckVerdict {
  /** Task id under check. */
  id: string;
  /** true when the draft's acceptance passes on the current harness (i.e. it is NOT a direction). */
  passed: boolean;
  /** Acceptance checks that failed; empty when passed. */
  failedChecks: string[];
  /** One-line human summary of the verdict. */
  summary: string;
  /** Path of the checked task file, as given. */
  path: string;
  /** Outcome of the replayed run (e.g. 'success' | 'abandoned' | 'failure'). */
  outcome: string;
}

/** Thrown when the task file is missing, unparseable, or structurally invalid. */
export class RedCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedCheckError';
  }
}

export interface RedCheckOptions {
  /** Registry for the replayed run; defaults to the default registry. */
  registry?: ToolRegistry;
  /** Use a pre-existing sandbox root instead of creating a temp repo (tests). */
  sandboxDir?: string;
  /** Do not remove the sandbox afterwards (tests). */
  keepSandbox?: boolean;
}

/** Verify layers red-check evaluates: the draft's own acceptance, nothing else. */
export const RED_CHECK_LAYERS = ['artifact'] as const;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Replay a pending authored-task file against the current sandbox and decide whether its
 * acceptance already passes — the in-run form of the fitness gate's post-hoc "already passes"
 * judgment. Same replay primitives as the gate (`taskFromData` → `seed` → `ScriptedProvider`
 * → `runWaypoint`), but it evaluates only the draft's own acceptance via the gate's own
 * `artifact` verify layer — not the `progress` veto (a seed-satisfied draft is the whole point
 * of a red-check) nor the `tests` layer (a full nested `npm test` takes minutes and says
 * nothing about the draft).
 *
 * Returns a verdict; never throws on a "red" draft — that is the good outcome.
 */
export async function redCheck(
  path: string,
  cwd: string = process.cwd(),
  options: RedCheckOptions = {},
): Promise<RedCheckVerdict> {
  // Absolute paths are taken as-is; relative paths resolve against `cwd` (the task file's
  // path in an authored task is repo-relative).
  const file = isAbsolute(path) ? path : join(cwd, path);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new RedCheckError(`red-check: cannot read task file ${path}`);
  }
  let data: AuthoredTaskData;
  try {
    data = JSON.parse(raw) as AuthoredTaskData;
  } catch (error) {
    throw new RedCheckError(`red-check: task file ${path} is not valid JSON: ${errorText(error)}`);
  }
  const task = taskFromData(data, cwd);

  const ownsSandbox = options.sandboxDir === undefined;
  const sandbox = options.sandboxDir ?? (await createTempRepo());
  try {
    task.seed?.(sandbox);
    const run = await runWaypoint({
      cwd: sandbox,
      goal: task.goal,
      provider: new ScriptedProvider(task.steps()),
      registry: options.registry ?? createDefaultRegistry(),
      trace: silentTrace,
      maxIterations: 60,
    });
    return await evaluateVerdict(task, run, sandbox, path);
  } finally {
    if (ownsSandbox && !options.keepSandbox) await removeTempRepo(sandbox);
  }
}

const silentTrace: TraceRecorder = {
  record(): void {},
  async flush(): Promise<void> {},
};

async function evaluateVerdict(
  task: TaskCase,
  run: WaypointRun,
  sandbox: string,
  path: string,
): Promise<RedCheckVerdict> {
  const report = await verifyWaypoint(run, { cwd: sandbox, acceptance: task.acceptance }, { layers: RED_CHECK_LAYERS });

  const failedChecks: string[] = [];
  for (const layer of report.layers) {
    if (layer.verdict === 'fail') failedChecks.push(`${layer.layer}: ${layer.detail}`);
  }
  const passed = run.outcome === 'success' && failedChecks.length === 0;
  const summary = passed
    ? `${task.id}: acceptance already passes on the current harness — not a direction`
    : `${task.id}: acceptance does not pass (run ${run.outcome})${failedChecks.length ? ` — ${failedChecks.join('; ')}` : ` — ${run.reason}`}`;

  return { id: task.id, passed, failedChecks, summary, path, outcome: run.outcome };
}

/** Tool wrapper: `red-check { path }` → JSON verdict. Read-only: never mutates the workspace. */
export class RedCheckTool implements Tool {
  name = 'red-check';
  description =
    "Replay a pending authored-task file against the current sandbox (same replay as the fitness gate) and return a verdict {id, passed, failedChecks, summary, path, outcome}. `passed:true` means the draft's acceptance already passes — it is not a direction: record 'not-a-direction' and stop instead of DONE.";
  parameters = {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path to the authored task JSON file (e.g. src/measure/authored/<id>.task.json).',
      },
    },
    required: ['path'],
    additionalProperties: false,
  };

  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const path = args.path;
    if (typeof path !== 'string' || path.length === 0) {
      return { ok: false, error: 'red-check: expected { path: string } pointing at an authored task JSON file' };
    }
    try {
      const verdict = await redCheck(path, ctx.cwd);
      return { ok: true, value: JSON.stringify(verdict) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  }
}
