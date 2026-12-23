import { guardControlPlane } from './control-plane.js';
import type { CycleVerdict } from './rsi-curve.js';
import type { WaypointOutcome } from '../trace/events.js';

export interface WaypointOutcomeLike {
  /** The verified outcome: a claimed success that failed verification is a failure here. */
  outcome: WaypointOutcome;
  iterationsUsed: number;
  failReason?: string;
}

export interface SelfImproveDeps {
  runWaypoint(goal: string): Promise<WaypointOutcomeLike>;
  changedFilesSinceCheckpoint(): Promise<readonly string[]>;
  revertToCheckpoint(): Promise<void>;
  measure(): Promise<number>;
  /** Commits a kept change; returning the new HEAD. Throwing reverts the cycle. */
  commitChanges(message: string): Promise<string>;
  /**
   * Last gate before a keep, after fitness has improved. Refusal reverts the
   * cycle: a gain that breaks an invariant (a frozen task was edited) is not
   * a gain. Optional; absent means no extra gate.
   */
  beforeKeep?(): Promise<{ ok: true } | { ok: false; error: string }>;
}

export type SelfImproveVerdict = CycleVerdict;

export interface SelfImproveCycleResult {
  verdict: SelfImproveVerdict;
  fitnessBefore: number;
  fitnessAfter?: number | undefined;
  delta?: number | undefined;
  changedFiles: readonly string[];
  commit?: string | undefined;
  violations?: readonly string[] | undefined;
  failReason?: string | undefined;
}

export interface CycleOptions {
  /** Default true: the control-plane guard is the last gate before a keep. */
  readonly controlPlane?: boolean;
}

/**
 * One self-improvement cycle: measure → self-edit → guard → measure →
 * keep or revert. Kept means committed; nothing survives on a promise.
 *
 * Order contract: measure(before) → runWaypoint → changedFiles →
 * [control-plane guard] → measure(after) → commitChanges | revertToCheckpoint.
 */
export async function runSelfImprovementCycle(
  goal: string,
  deps: SelfImproveDeps,
  options: CycleOptions = {}
): Promise<SelfImproveCycleResult> {
  const fitnessBefore = await deps.measure();
  const waypoint = await deps.runWaypoint(goal);

  if (waypoint.outcome !== 'success') {
    // The waypoint may already have rolled back; awaiting revert again makes
    // "nothing is left behind" a contract rather than an assumption.
    await deps.revertToCheckpoint();
    return {
      verdict: 'failure',
      fitnessBefore,
      fitnessAfter: fitnessBefore,
      changedFiles: [],
      failReason: waypoint.failReason ?? `waypoint ${waypoint.outcome}`,
    };
  }

  const changedFiles = await deps.changedFilesSinceCheckpoint();

  if (options.controlPlane !== false) {
    const gate = guardControlPlane(changedFiles);
    if (gate.blocked) {
      await deps.revertToCheckpoint();
      return {
        verdict: 'control-plane-rejected',
        fitnessBefore,
        changedFiles,
        violations: gate.violations,
      };
    }
  }

  const fitnessAfter = await deps.measure();
  const delta = fitnessAfter - fitnessBefore;

  if (delta > 0) {
    const gate = (await deps.beforeKeep?.()) ?? { ok: true as const };
    if (!gate.ok) {
      await deps.revertToCheckpoint();
      return {
        verdict: 'failure',
        fitnessBefore,
        fitnessAfter,
        changedFiles,
        failReason: `keep gate: ${gate.error}`,
      };
    }
    try {
      const commit = await deps.commitChanges(`rsi: ${goal}`);
      return { verdict: 'improved', delta, fitnessBefore, fitnessAfter, changedFiles, commit };
    } catch (err) {
      await deps.revertToCheckpoint();
      return {
        verdict: 'failure',
        fitnessBefore,
        fitnessAfter,
        changedFiles,
        failReason: `keep commit failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  // neutral or worse: the best baseline is worth more than this change.
  await deps.revertToCheckpoint();
  return {
    verdict: delta === 0 ? 'neutral' : 'worse',
    delta,
    fitnessBefore,
    fitnessAfter,
    changedFiles,
  };
}
