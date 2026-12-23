import { measureFitness, runUnitSuite } from './fitness.js';
import { runTaskSuite, type TaskSuiteSummary } from './task-suite.js';
import { BASELINE_TASKS } from './baseline-tasks.js';
import { runProbes, type ProbeResult } from './probes.js';

/** Everything a measurement knows: the score and what moved it. */
export interface FitnessMeasurement {
  score: number;
  scriptedSuccessRate: number;
  unitPassed: boolean;
  probeSuccessRate: number;
  summary: TaskSuiteSummary;
  probeResults?: readonly ProbeResult[];
}

/**
 * Measures the harness whose code lives in `cwd`. Run this in a subprocess
 * inside the target repo: an edited harness only scores differently when the
 * edited files are actually loaded, which never happens in-process.
 */
export async function measureFull(cwd: string): Promise<FitnessMeasurement> {
  let summary: TaskSuiteSummary = { total: 0, succeeded: 0, successRate: 0, results: [] };
  let probeResults: readonly ProbeResult[] = [];
  const report = await measureFitness({
    runScriptedSuite: async () => {
      summary = await runTaskSuite(BASELINE_TASKS);
      return summary;
    },
    runUnitSuite: () => runUnitSuite(cwd),
    runProbes: async () => {
      const probeReport = await runProbes();
      probeResults = probeReport.results;
      return probeReport;
    },
  });
  return { ...report, summary, probeResults };
}

export function formatMeasurement(
  measurement: FitnessMeasurement,
  options: { json: boolean }
): string {
  if (options.json) return JSON.stringify(measurement);

  const { summary } = measurement;
  const failing = summary.results.filter((result) => !result.passed);
  const failingProbes = (measurement.probeResults ?? []).filter((result) => !result.passed);
  const lines = [
    `fitness ${measurement.score.toFixed(3)}  ` +
      `scripted ${summary.succeeded}/${summary.total} (${measurement.scriptedSuccessRate.toFixed(3)})  ` +
      `unit ${measurement.unitPassed ? 'green' : 'red'}  probes ${measurement.probeSuccessRate.toFixed(3)}`,
    ...failing.map((result) => `FAIL ${result.id}: ${result.reason}`),
    ...failingProbes.map((result) => `FAIL probe ${result.id}: ${excerpt(result.reason)}`),
  ];
  return lines.join('\n');
}

function excerpt(text: string): string {
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}
