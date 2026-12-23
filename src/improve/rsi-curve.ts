import { appendJsonl, readJsonl } from '../trace/jsonl.js';

export type CycleVerdict =
  | 'improved'
  | 'neutral'
  | 'worse'
  | 'failure'
  | 'control-plane-rejected';

export type ProposalSource = 'human' | 'engine';

/** One self-improvement cycle. The curve is append-only history: never rewrite it. */
export interface CurveEntry {
  ts: string;
  proposal: string;
  verdict: CycleVerdict;
  fitnessBefore: number;
  fitnessAfter?: number;
  delta?: number;
  /** HEAD after the cycle, present only when the change was kept. */
  commit?: string;
  /** Protected paths touched, on a control-plane-rejected cycle. */
  violations?: readonly string[];
  /** Why the waypoint failed or was abandoned, on a failure cycle. */
  failReason?: string;
  /** Whether the unit suite was green at the after-measurement, when known. */
  unitPassed?: boolean;
  /** exam: the proposal came from the human-authored baseline; direction: from a self-chosen direction. */
  origin?: 'exam' | 'direction';
  /** The frozen self-authored task a direction cycle verified against. */
  taskSha?: string;
  /** Which provider drove the self-editing waypoint. */
  provider?: string;
  /** Where the proposal came from. */
  source?: ProposalSource;
}

export interface CurveSummary {
  cycles: number;
  improved: number;
  neutral: number;
  worse: number;
  rejected: number;
  failed: number;
  netDelta: number;
  /** Longest run of consecutive entries with delta > 0. */
  bestStreak: number;
}

export async function appendCurveEntry(path: string, entry: CurveEntry): Promise<void> {
  await appendJsonl(path, entry);
}

export async function readCurve(path: string): Promise<CurveEntry[]> {
  const lines = await readJsonl(path);
  return lines.filter(isCurveEntry);
}

export function curveSummary(entries: readonly CurveEntry[]): CurveSummary {
  const summary: CurveSummary = {
    cycles: entries.length,
    improved: 0,
    neutral: 0,
    worse: 0,
    rejected: 0,
    failed: 0,
    netDelta: 0,
    bestStreak: 0,
  };
  let streak = 0;
  for (const entry of entries) {
    summary.netDelta += entry.delta ?? 0;
    streak = (entry.delta ?? 0) > 0 ? streak + 1 : 0;
    summary.bestStreak = Math.max(summary.bestStreak, streak);
    switch (entry.verdict) {
      case 'improved':
        summary.improved += 1;
        break;
      case 'neutral':
        summary.neutral += 1;
        break;
      case 'worse':
        summary.worse += 1;
        break;
      case 'control-plane-rejected':
        summary.rejected += 1;
        break;
      case 'failure':
        summary.failed += 1;
        break;
    }
  }
  return summary;
}

function isCurveEntry(value: unknown): value is CurveEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<CurveEntry>;
  return (
    typeof record.proposal === 'string' &&
    typeof record.verdict === 'string' &&
    typeof record.fitnessBefore === 'number'
  );
}
