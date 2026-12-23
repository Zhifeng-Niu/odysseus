import { execFileNoThrow } from '../util/exec.js';

/**
 * The RSI yardstick, on a 0-10 scale:
 *   score = HUMAN_WEIGHT × (human baseline success rate)
 *         + AUTHORED_WEIGHT × min(1, self-authored gains / AUTHORED_TARGET)
 *         + UNIT_WEIGHT × (unit suite green)
 *         + PROBE_WEIGHT × (harness probe success rate)
 *
 * Monotonicity is the mathematical premise of the curve: more success in any
 * suite always means a higher score. The human baseline is the exam people
 * wrote; the authored term pays one point per self-authored task that passes,
 * up to AUTHORED_TARGET, so self-authored growth can never exceed its share.
 * All runners are injected: tests run with fakes, the CLI with the real suites.
 *
 * This file defines the exam the agent is graded on; the control-plane guard
 * keeps it out of every self-improvement cycle so nothing edits its own grading.
 */
export const HUMAN_WEIGHT = 4;
export const AUTHORED_WEIGHT = 3;
export const AUTHORED_TARGET = 3;
export const UNIT_WEIGHT = 2;
export const PROBE_WEIGHT = 1;

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const UNIT_SUITE_TIMEOUT_MS = 300_000;

export interface SuiteCounts {
  total: number;
  succeeded: number;
}

export interface ScriptedCounts extends SuiteCounts {
  humanSucceeded: number;
  humanTotal: number;
  authoredSucceeded: number;
}

export interface FitnessRunners {
  runScriptedSuite(): Promise<ScriptedCounts>;
  runUnitSuite(): Promise<boolean>;
  runProbes(): Promise<SuiteCounts>;
}

export interface FitnessReport {
  humanSuccessRate: number;
  authoredSucceeded: number;
  unitPassed: boolean;
  probeSuccessRate: number;
  score: number;
}

export function computeFitness(counts: {
  humanSucceeded: number;
  humanTotal: number;
  authoredSucceeded?: number;
  unitPassed: boolean;
  probesSucceeded: number;
  probesTotal: number;
}): number {
  return (
    HUMAN_WEIGHT * rate(counts.humanSucceeded, counts.humanTotal) +
    AUTHORED_WEIGHT * Math.min(1, (counts.authoredSucceeded ?? 0) / AUTHORED_TARGET) +
    (counts.unitPassed ? UNIT_WEIGHT : 0) +
    PROBE_WEIGHT * rate(counts.probesSucceeded, counts.probesTotal)
  );
}

export async function measureFitness(runners: FitnessRunners): Promise<FitnessReport> {
  const suite = await runners.runScriptedSuite();
  const unitPassed = await runners.runUnitSuite();
  const probes = await runners.runProbes();
  const humanSuccessRate = rate(suite.humanSucceeded, suite.humanTotal);
  const probeSuccessRate = rate(probes.succeeded, probes.total);
  return {
    humanSuccessRate,
    authoredSucceeded: suite.authoredSucceeded,
    unitPassed,
    probeSuccessRate,
    score: computeFitness({
      humanSucceeded: suite.humanSucceeded,
      humanTotal: suite.humanTotal,
      authoredSucceeded: suite.authoredSucceeded,
      unitPassed,
      probesSucceeded: probes.succeeded,
      probesTotal: probes.total,
    }),
  };
}

/** Runs the project's `npm test` in `cwd`; green means exit code 0. */
export async function runUnitSuite(cwd: string): Promise<boolean> {
  const result = await execFileNoThrow(NPM, ['test'], {
    cwd,
    timeoutMs: UNIT_SUITE_TIMEOUT_MS,
    // A parent tsx loader injected through NODE_OPTIONS breaks nested vitest workers.
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  return result.exitCode === 0;
}

function rate(succeeded: number, total: number): number {
  return total > 0 ? succeeded / total : 0;
}
