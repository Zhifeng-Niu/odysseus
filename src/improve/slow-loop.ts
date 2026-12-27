import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileNoThrow } from '../util/exec.js';
import { appendJsonl, readJsonl } from '../trace/jsonl.js';
import type { FitnessMeasurement } from '../measure/fitness-script.js';
import type { CurveEntry } from './rsi-curve.js';
import {
  applyWeightProposals,
  type Criterion,
  type DimensionReadings,
  type WeightProposal,
} from '../measure/criterion.js';
import { withWorktree } from './task-revision.js';

/**
 * The slow loop: the criterion changes on a longer time-scale than the
 * things it judges. A reflection's proposal is queued with evidence, waits a
 * confirmation period, and is applied only if the next generation separates
 * — the agent meets it and its former self (the commit the proposal was made
 * from) does not. Nothing else may write the criterion.
 */
export type CriterionStatus = 'proposed' | 'applied' | 'rejected';

export interface CriterionHistoryEntry {
  ts: string;
  generation: number;
  status: CriterionStatus;
  proposals: readonly WeightProposal[];
  /** The cycle the proposal was made in; verdicts copy it so one proposal settles once. */
  cycle: number;
  /** The commit the proposal was made from: the former self it must beat. */
  baseRef: string;
  reason?: string;
  separation?: { now: number; former: number };
  confirmedCycle?: number;
}

export interface SlowLoopDeps {
  cwd: string;
  historyPath: string;
  criterionPath: string;
  measure(extraArgs: readonly string[]): Promise<FitnessMeasurement>;
  measureAt(ref: string, extraArgs: readonly string[]): Promise<FitnessMeasurement>;
  lesson(detail: string): Promise<unknown>;
  confirmationCycles: number;
}

/** A score within a hair of ten: the criterion can no longer tell better from the same. */
export function saturated(before: FitnessMeasurement): boolean {
  return saturatedBy(before.score);
}

export function saturatedBy(score: number): boolean {
  return score >= 9.999;
}

export function readings(before: FitnessMeasurement): DimensionReadings {
  return {
    human: before.humanSuccessRate,
    authored: before.authoredSucceeded,
    unit: before.unitPassed ? 1 : 0,
    probes: before.probeSuccessRate,
    ...(before.world ? { world: before.world.rate } : {}),
  };
}

export const SATURATION_CYCLES = 3;

/**
 * The escape from saturation. When every dimension sits at its target, no
 * weight move can separate (everything scores ten under any weights); the
 * only next generation that creates room is a higher target on the one
 * dimension that can grow — the count of self-authored gains. The kernel
 * proposes it on saturation; it still waits its confirmation and still has
 * to separate: the agent meets it, its former self does not.
 */
export function saturationProposal(
  criterion: Criterion,
  before: FitnessMeasurement,
  streak: number
): WeightProposal[] | null {
  if (streak < SATURATION_CYCLES || !saturated(before)) return null;
  const authored = criterion.dimensions.find((dimension) => dimension.name === 'authored');
  if (!authored || before.authoredSucceeded < authored.target) return null;
  return [
    {
      dimension: 'authored',
      target: authored.target + 1,
      reason: 'saturation: every dimension is at its target, so the criterion can no longer tell better from the same',
      evidence: `score ${before.score.toFixed(3)} for ${streak} consecutive cycles; authored gains ${before.authoredSucceeded} of target ${authored.target}`,
    },
  ];
}

/**
 * The former self a target rise must beat: the tree before the first kept
 * self-authored gain. Seen live: with the proposal-time commit as the base,
 * now and former both carried the same gains and the rise could not separate.
 */
export function firstGainParent(curve: readonly CurveEntry[]): string | null {
  const first = curve.find((entry) => entry.origin === 'direction' && entry.verdict === 'improved' && entry.commit);
  return first?.commit ?? null;
}

/**
 * Whether a matching proposal is pending or already in force. A matching
 * proposal that was rejected does not count: the history is append-only and
 * keeps the original 'proposed' row next to its verdict, so a naive look at
 * 'proposed' rows would block every fresh attempt (seen live).
 */
export function pendingOrApplied(history: readonly CriterionHistoryEntry[], proposals: readonly WeightProposal[]): boolean {
  const settled = new Set(history.filter((entry) => entry.status !== 'proposed').map(settlementKey));
  return history.some((entry) => {
    if (!entry.status) return false;
    if (entry.status === 'rejected') return false;
    if (entry.status === 'proposed' && settled.has(settlementKey(entry))) return false;
    return entry.proposals.some((proposal) =>
      proposals.some((candidate) => candidate.dimension === proposal.dimension && candidate.target === proposal.target)
    );
  });
}

export async function readHistory(path: string): Promise<CriterionHistoryEntry[]> {
  const lines = await readJsonl(path);
  return lines.filter(isEntry);
}

export async function queueProposals(
  deps: SlowLoopDeps,
  proposals: readonly WeightProposal[],
  context: { cycle: number; baseRef: string; generation: number }
): Promise<boolean> {
  if (proposals.length === 0) return false;
  await appendJsonl(deps.historyPath, {
    ts: new Date().toISOString(),
    generation: context.generation,
    status: 'proposed',
    proposals,
    cycle: context.cycle,
    baseRef: context.baseRef,
  } satisfies CriterionHistoryEntry);
  return true;
}

export async function confirmDue(
  deps: SlowLoopDeps,
  context: { cycle: number; current: Criterion; readings: DimensionReadings }
): Promise<{ criterion: Criterion; changed: boolean }> {
  let current = context.current;
  let changed = false;
  const history = await readHistory(deps.historyPath);
  // The history is append-only: a proposal is settled when a later entry
  // with the same cycle and base carries a verdict.
  const settled = new Set(history.filter((entry) => entry.status !== 'proposed').map(settlementKey));
  for (const entry of history) {
    if (entry.status !== 'proposed' || settled.has(settlementKey(entry))) continue;
    if (context.cycle - entry.cycle < deps.confirmationCycles) continue;
    const verdict = applyWeightProposals(current, entry.proposals, context.readings);
    if (!verdict.ok) {
      await settle(deps, entry, 'rejected', verdict.reason);
      continue;
    }
    if (unchanged(verdict.criterion, current)) {
      await settle(deps, entry, 'rejected', 'already in force: the proposal changes nothing');
      continue;
    }
    const candidate = verdict.criterion;
    const separation = await separate(deps, candidate, entry.baseRef);
    if (separation === null || separation.now <= separation.former) {
      const reason =
        separation === null
          ? 'the candidate criterion could not be measured'
          : `does not separate: now ${separation.now.toFixed(3)}, former self ${separation.former.toFixed(3)}`;
      await settle(deps, entry, 'rejected', reason);
      continue;
    }
    // Room: the candidate must leave the current self something to reach for. A move
    // the current self already saturates tells better from the same no better than before.
    if (saturatedBy(separation.now)) {
      await settle(deps, entry, 'rejected', `leaves no room: the current self already saturates the candidate (${separation.now.toFixed(3)})`);
      continue;
    }
    // A weight-only move must sharpen: separate this pair better than the current
    // criterion does. Seen live (generation 4) and by the red team: a weight move
    // "separated" only because the tree had improved in between.
    if (entry.proposals.every((proposal) => proposal.target === undefined)) {
      const now = (await deps.measure([])).score;
      const former = (await deps.measureAt(entry.baseRef, [])).score;
      if (separation.now - separation.former <= now - former + 1e-9) {
        await settle(deps, entry, 'rejected', `does not sharpen: the current criterion separates the same pair as well (${(now - former).toFixed(3)} vs ${(separation.now - separation.former).toFixed(3)})`);
        continue;
      }
    }
    await writeFile(deps.criterionPath, `${JSON.stringify(candidate, null, 2)}\n`, 'utf8');
    const reasons = entry.proposals.map((proposal) => proposal.reason).join('; ');
    await execFileNoThrow('git', ['add', '--', deps.criterionPath], { cwd: deps.cwd });
    await execFileNoThrow('git', ['commit', '-m', `criterion: generation ${candidate.generation} — ${reasons}`], { cwd: deps.cwd });
    await appendJsonl(deps.historyPath, {
      ts: new Date().toISOString(),
      generation: candidate.generation,
      status: 'applied',
      proposals: entry.proposals,
      // The proposal's own cycle, so the settlement key matches and the
      // proposal is never settled twice.
      cycle: entry.cycle,
      baseRef: entry.baseRef,
      reason: reasons,
      separation: { now: separation.now, former: separation.former },
      confirmedCycle: context.cycle,
    } satisfies CriterionHistoryEntry);
    await deps.lesson(`criterion proposal applied as generation ${candidate.generation}: ${reasons} (now ${separation.now.toFixed(3)} vs former ${separation.former.toFixed(3)})`);
    current = candidate;
    changed = true;
  }
  return { criterion: current, changed };
}

async function settle(deps: SlowLoopDeps, entry: CriterionHistoryEntry, status: CriterionStatus, reason: string): Promise<void> {
  await appendJsonl(deps.historyPath, { ...entry, ts: new Date().toISOString(), status, reason } satisfies CriterionHistoryEntry);
  await deps.lesson(`criterion proposal rejected: ${reason}`);
}

/** Measures the candidate on the current tree and on the former self; null if either measurement dies. */
async function separate(
  deps: SlowLoopDeps,
  candidate: Criterion,
  baseRef: string
): Promise<{ now: number; former: number } | null> {
  const dir = await mkdtemp(join(tmpdir(), 'odysseus-criterion-'));
  const file = join(dir, 'criterion.json');
  try {
    await writeFile(file, JSON.stringify(candidate), 'utf8');
    const now = await deps.measure(['--criterion', file]).then(
      (measurement) => measurement.score,
      () => null
    );
    const former = await deps.measureAt(baseRef, ['--criterion', file]).then(
      (measurement) => measurement.score,
      () => null
    );
    if (now === null || former === null) return null;
    return { now, former };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function unchanged(next: Criterion, current: Criterion): boolean {
  if (next.dimensions.length !== current.dimensions.length) return false;
  return next.dimensions.every((dimension) => {
    const before = current.dimensions.find((candidate) => candidate.name === dimension.name);
    return before !== undefined && before.weight === dimension.weight && before.target === dimension.target;
  });
}

function settlementKey(entry: CriterionHistoryEntry): string {
  return `${entry.cycle}|${entry.baseRef}|${JSON.stringify(entry.proposals)}`;
}

function isEntry(value: unknown): value is CriterionHistoryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<CriterionHistoryEntry>;
  return typeof record.status === 'string' && Array.isArray(record.proposals) && typeof record.baseRef === 'string';
}

export { withWorktree };
