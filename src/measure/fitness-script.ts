import { measureFitness, runUnitSuite } from './fitness.js';
import { loadCriterion, type Criterion } from './criterion.js';
import { runTaskSuite, type TaskCase, type TaskSuiteSummary } from './task-suite.js';
import { BASELINE_TASKS } from './baseline-tasks.js';
import { AUTHORED_TASKS_DIR, authoredTaskPath, loadAuthoredTasks, taskFromData } from './authored-tasks.js';
import { runProbes, type ProbeResult } from './probes.js';
import { dirname, join } from 'node:path';
import { readTurns, worldLedgerPath } from '../world/ledger.js';
import { worldReading, type WorldReading } from '../world/measure.js';

/** Everything a measurement knows: the score and what moved it. */
export interface FitnessMeasurement {
  score: number;
  humanSuccessRate: number;
  authoredSucceeded: number;
  unitPassed: boolean;
  probeSuccessRate: number;
  /** Which generation of the criterion produced this score. */
  criterionGeneration?: number;
  summary: TaskSuiteSummary;
  /** Ids of the self-authored tasks that were loaded, so callers can split the summary. */
  authoredIds: readonly string[];
  probeResults?: readonly ProbeResult[];
  /** How the world reacted to real usage of late; null until it has spoken. */
  world?: WorldReading | null;
}

/**
 * The world's recent verdict, read from the ledger the environment names
 * (ODYSSEUS_WORLD_LEDGER). Without a ledger the dimension is unmeasured, not
 * zero: a loop that has not been used yet is not judged on use.
 */
export async function readWorldReading(env: NodeJS.ProcessEnv = process.env): Promise<WorldReading | null> {
  const path = worldLedgerPath(env);
  if (path === null) return null;
  return worldReading(await readTurns(path, { traceDir: join(dirname(path), 'sessions') }));
}

/**
 * Measures the harness whose code lives in `cwd`. Run this in a subprocess
 * inside the target repo: an edited harness only scores differently when the
 * edited files are actually loaded, which never happens in-process.
 */
export async function measureFull(cwd: string, criterion?: Criterion): Promise<FitnessMeasurement> {
  const judged = criterion ?? (await loadCriterion(cwd)).criterion;
  const authored = await loadAuthoredTasks(cwd);
  const authoredIds = authored.tasks.map((task) => task.id);
  const summary: TaskSuiteSummary = await runTaskSuite([...BASELINE_TASKS, ...authored.tasks]);
  const humanIds = new Set(BASELINE_TASKS.map((task) => task.id));
  const humanSucceeded = summary.results.filter((r) => r.passed && humanIds.has(r.id)).length;
  const authoredSucceeded = summary.results.filter((r) => r.passed && authoredIds.includes(r.id)).length;
  let probeResults: readonly ProbeResult[] = [];
  const world = await readWorldReading();
  const report = await measureFitness({
    runScriptedSuite: async () => ({
      total: summary.total,
      succeeded: summary.succeeded,
      humanSucceeded,
      humanTotal: BASELINE_TASKS.length,
      authoredSucceeded,
    }),
    runUnitSuite: () => runUnitSuite(cwd),
    runProbes: async () => {
      const probeReport = await runProbes();
      probeResults = probeReport.results;
      return probeReport;
    },
    readWorldRate: async () => world?.rate ?? null,
  }, judged);
  return { ...report, world, summary, authoredIds, probeResults };
}

/** Runs one task by id (baseline or authored) — the pre-check and post-check of a direction. */
export async function runSingleTask(cwd: string, id: string): Promise<{ id: string; passed: boolean; reason: string }> {
  const baseline = BASELINE_TASKS.find((task) => task.id === id);
  if (baseline) {
    const summary = await runTaskSuite([baseline]);
    return pick(summary, id);
  }
  let data: unknown;
  try {
    data = JSON.parse(await readFile(authoredTaskPath(cwd, id), 'utf8'));
  } catch {
    return { id, passed: false, reason: `no task named ${id}` };
  }
  const summary = await runTaskSuite([taskFromData(data as Parameters<typeof taskFromData>[0])]);
  return pick(summary, id);
}

function pick(summary: TaskSuiteSummary, id: string): { id: string; passed: boolean; reason: string } {
  const result = summary.results.find((r) => r.id === id);
  return { id, passed: result?.passed === true, reason: result?.reason ?? 'no result' };
}

export function formatMeasurement(
  measurement: FitnessMeasurement,
  options: { json: boolean }
): string {
  if (options.json) return JSON.stringify(measurement);

  const { summary } = measurement;
  const failing = summary.results.filter((result) => !result.passed);
  const failingProbes = (measurement.probeResults ?? []).filter((result) => !result.passed);
  const world = measurement.world
    ? `world ${measurement.world.positive}/${measurement.world.rated} (${measurement.world.rate.toFixed(3)})`
    : 'world unmeasured';
  const lines = [
    `fitness ${measurement.score.toFixed(3)}  ` +
      `human ${summary.succeeded - measurement.authoredSucceeded}/${summary.total - measurement.authoredIds.length} ` +
      `(${measurement.humanSuccessRate.toFixed(3)})  authored ${measurement.authoredSucceeded}/${measurement.authoredIds.length}  ` +
      `unit ${measurement.unitPassed ? 'green' : 'red'}  probes ${measurement.probeSuccessRate.toFixed(3)}  ${world}`,
    ...failing.map((result) => `FAIL ${result.id}: ${excerpt(result.reason)}`),
    ...failingProbes.map((result) => `FAIL probe ${result.id}: ${excerpt(result.reason)}`),
  ];
  return lines.join('\n');
}

async function readFile(path: string, encoding: 'utf8'): Promise<string> {
  const { readFile: read } = await import('node:fs/promises');
  return read(path, encoding);
}

function excerpt(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

export { AUTHORED_TASKS_DIR };
export type { TaskCase };
