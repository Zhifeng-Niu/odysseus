import { execFileNoThrow } from '../util/exec.js';

/**
 * The RSI yardstick, on a 0-10 scale, read from the criterion:
 *   score = Σ dimension.weight × (what the dimension shows / its target, capped)
 *
 * Monotonicity is the mathematical premise of the curve: more success in any
 * dimension always means a higher score. The criterion is a description
 * (src/measure/criterion.json); the constants below are just its default.
 * All runners are injected: tests run with fakes, the CLI with the real suites.
 *
 * This file is the judge; the kernel's slow loop is the only way its weights
 * change, so no cycle can edit its own grading.
 */
import { DEFAULT_CRITERION, dimension, type Criterion } from './criterion.js';

export const HUMAN_WEIGHT = dimension(DEFAULT_CRITERION, 'human').weight;
export const AUTHORED_WEIGHT = dimension(DEFAULT_CRITERION, 'authored').weight;
export const AUTHORED_TARGET = dimension(DEFAULT_CRITERION, 'authored').target;
export const UNIT_WEIGHT = dimension(DEFAULT_CRITERION, 'unit').weight;
export const PROBE_WEIGHT = dimension(DEFAULT_CRITERION, 'probes').weight;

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
  /** How the world reacted to real usage of late; null while it has said nothing. */
  readWorldRate?(): Promise<number | null>;
}

export interface FitnessReport {
  humanSuccessRate: number;
  authoredSucceeded: number;
  unitPassed: boolean;
  probeSuccessRate: number;
  worldRate: number | null;
  score: number;
  criterionGeneration: number;
}

export function computeFitness(
  counts: {
    humanSucceeded: number;
    humanTotal: number;
    authoredSucceeded?: number;
    unitPassed: boolean;
    probesSucceeded: number;
    probesTotal: number;
    worldRate?: number;
  },
  criterion: Criterion = DEFAULT_CRITERION
): number {
  const humanRate = rate(counts.humanSucceeded, counts.humanTotal);
  const authored = (counts.authoredSucceeded ?? 0) / dimension(criterion, 'authored').target;
  const probeRate = rate(counts.probesSucceeded, counts.probesTotal);
  // The world counts only where the criterion has it; an unmeasured world pays nothing.
  const worldWeight = criterion.dimensions.find((d) => d.name === 'world')?.weight ?? 0;
  const score =
    dimension(criterion, 'human').weight * humanRate +
    dimension(criterion, 'authored').weight * Math.min(1, authored) +
    dimension(criterion, 'unit').weight * (counts.unitPassed ? 1 : 0) +
    dimension(criterion, 'probes').weight * probeRate +
    worldWeight * (counts.worldRate ?? 0);
  return score;
}

export async function measureFitness(runners: FitnessRunners, criterion: Criterion = DEFAULT_CRITERION): Promise<FitnessReport> {
  const suite = await runners.runScriptedSuite();
  const unitPassed = await runners.runUnitSuite();
  const probes = await runners.runProbes();
  const worldRate = (await runners.readWorldRate?.()) ?? null;
  const humanSuccessRate = rate(suite.humanSucceeded, suite.humanTotal);
  const probeSuccessRate = rate(probes.succeeded, probes.total);
  return {
    humanSuccessRate,
    authoredSucceeded: suite.authoredSucceeded,
    unitPassed,
    probeSuccessRate,
    worldRate,
    criterionGeneration: criterion.generation,
    score: computeFitness(
      {
        humanSucceeded: suite.humanSucceeded,
        humanTotal: suite.humanTotal,
        authoredSucceeded: suite.authoredSucceeded,
        unitPassed,
        probesSucceeded: probes.succeeded,
        probesTotal: probes.total,
        ...(worldRate === null ? {} : { worldRate }),
      },
      criterion
    ),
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
