import { execFileNoThrow } from '../util/exec.js';

/**
 * The RSI yardstick: score = SCRIPTED_WEIGHT × (scripted suite success rate)
 * + UNIT_WEIGHT × (unit suite green), on a 0-10 scale.
 *
 * Monotonicity is the mathematical premise of the curve: a higher success
 * rate always means a higher score. The scripted suite drives the real
 * waypoint runner with a deterministic provider, so any edit to the
 * machinery shows up in the rate. Both runners are injected: tests run
 * with fakes, the CLI with the task suite and `npm test`.
 *
 * This file defines the exam the agent is graded on; E1 puts it behind the
 * control-plane guard so no cycle can edit its own grading.
 */
export const SCRIPTED_WEIGHT = 8;
export const UNIT_WEIGHT = 2;

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const UNIT_SUITE_TIMEOUT_MS = 300_000;

export interface SuiteCounts {
  total: number;
  succeeded: number;
}

export interface FitnessRunners {
  runScriptedSuite(): Promise<SuiteCounts>;
  runUnitSuite(): Promise<boolean>;
}

export interface FitnessReport {
  scriptedSuccessRate: number;
  unitPassed: boolean;
  score: number;
}

export function computeFitness(counts: SuiteCounts & { unitPassed: boolean }): number {
  const rate = successRate(counts);
  return SCRIPTED_WEIGHT * rate + (counts.unitPassed ? UNIT_WEIGHT : 0);
}

export async function measureFitness(runners: FitnessRunners): Promise<FitnessReport> {
  const suite = await runners.runScriptedSuite();
  const unitPassed = await runners.runUnitSuite();
  const scriptedSuccessRate = successRate(suite);
  return {
    scriptedSuccessRate,
    unitPassed,
    score: SCRIPTED_WEIGHT * scriptedSuccessRate + (unitPassed ? UNIT_WEIGHT : 0),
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

function successRate(suite: SuiteCounts): number {
  return suite.total > 0 ? suite.succeeded / suite.total : 0;
}
