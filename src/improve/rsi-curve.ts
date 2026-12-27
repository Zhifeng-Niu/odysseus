import { createHmac, randomBytes } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { appendJsonl, readJsonl } from '../trace/jsonl.js';

/**
 * Every line the kernel writes is signed with a key that exists only in this
 * process. The red team showed a line appended by the agent's bash read back
 * as a kept gain; an unsigned line, or one whose signature does not verify,
 * is dropped. The honest limit: a new process cannot verify the lines of
 * earlier runs, so at startup it adopts them as its own — a line forged while
 * no kernel is alive is adopted with them. The agent only runs inside a
 * process, so the attack as written is closed; the window is documented.
 */
const KEY = randomBytes(32);

function sign(entry: CurveEntry): string {
  const { sig: _ignored, ...rest } = entry as CurveEntry & { sig?: string };
  const canonical = JSON.stringify(Object.keys(rest).sort().map((key) => [key, (rest as Record<string, unknown>)[key]]));
  return createHmac('sha256', KEY).update(canonical).digest('hex');
}

function verifies(raw: Record<string, unknown>): boolean {
  const { sig, ...rest } = raw;
  if (typeof sig !== 'string') return false;
  const canonical = JSON.stringify(Object.keys(rest).sort().map((key) => [key, rest[key]]));
  const expected = createHmac('sha256', KEY).update(canonical).digest('hex');
  return expected.length === sig.length && expected.split('').every((char, at) => char === sig[at]);
}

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
  await appendJsonl(path, { ...entry, sig: sign(entry) });
}

/**
 * Reads the curve. Lines whose signature is missing or does not verify are
 * dropped; `verify: false` is for a reader in another process (the human's
 * acceptance report), which cannot check signatures and says so.
 */
export async function readCurve(path: string, options: { verify?: boolean } = {}): Promise<CurveEntry[]> {
  const lines = await readJsonl(path);
  if (options.verify === false) return lines.filter(isCurveEntry);
  return lines
    .filter((line): line is CurveEntry => isCurveEntry(line) && verifies(line as unknown as Record<string, unknown>))
    .map((line) => {
      const { sig: _signature, ...entry } = line as CurveEntry & { sig: string };
      return entry;
    });
}

/**
 * Opens the curve for a new kernel process: every line is signed as this
 * process's own and the file is rewritten in place, so that from here on
 * readCurve can refuse whatever was not written through appendCurveEntry.
 */
export async function openCurve(path: string): Promise<CurveEntry[]> {
  let entries: CurveEntry[];
  try {
    entries = (await readJsonl(path)).filter(isCurveEntry);
  } catch {
    return [];
  }
  if (entries.length === 0) return [];
  const signed = entries.map((entry) => JSON.stringify({ ...entry, sig: sign(entry) }));
  const tmp = `${path}.open`;
  await writeFile(tmp, `${signed.join('\n')}\n`, 'utf8');
  await rename(tmp, path);
  return entries;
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
