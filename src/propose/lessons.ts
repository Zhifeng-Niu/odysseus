import { createHash } from 'node:crypto';
import type { CycleVerdict, CurveEntry } from '../improve/rsi-curve.js';
import { appendJsonl, readJsonl } from '../trace/jsonl.js';
import { renderLessonsBlock } from '../agent/prompt.js';

export type LessonKind = 'worked' | 'failed' | 'rejected';

/** What one cycle taught: the synapse the loop writes after every attempt. */
export interface Lesson {
  ts: string;
  goal: string;
  verdict: CycleVerdict;
  kind: LessonKind;
  detail: string;
  fingerprint: string;
}

export type LessonInput = Omit<Lesson, 'ts' | 'fingerprint'>;

const FINGERPRINT_LENGTH = 16;
const DEFAULT_PROMPT_LIMIT = 5;

export async function recordLesson(path: string, input: LessonInput): Promise<Lesson | null> {
  const fingerprint = fingerprintOf(input);
  const existing = await loadLessons(path);
  if (existing.some((lesson) => lesson.fingerprint === fingerprint)) return null;
  const lesson: Lesson = { ts: new Date().toISOString(), fingerprint, ...input };
  await appendJsonl(path, lesson);
  return lesson;
}

export async function loadLessons(path: string): Promise<Lesson[]> {
  const lines = await readJsonl(path);
  return lines.filter(isLesson);
}

export function lessonFromCycle(entry: CurveEntry, now: Date = new Date()): Lesson {
  const base = { ts: now.toISOString(), goal: entry.proposal, verdict: entry.verdict };
  if (entry.verdict === 'improved') {
    const commit = entry.commit ?? 'unknown';
    return {
      ...base,
      kind: 'worked',
      detail: `kept: delta +${(entry.delta ?? 0).toFixed(3)} (commit ${commit.slice(0, 7)})`,
      fingerprint: '',
    };
  }
  if (entry.verdict === 'control-plane-rejected') {
    return {
      ...base,
      kind: 'rejected',
      detail: `rejected: touched ${(entry.violations ?? []).join(', ')}`,
      fingerprint: '',
    };
  }
  const detail =
    entry.verdict === 'failure'
      ? `failed: ${entry.failReason ?? 'waypoint failed'}`
      : `failed: ${entry.verdict} (delta ${entry.delta ?? 0})`;
  return { ...base, kind: 'failed', detail, fingerprint: '' };
}

/** The most recent lessons as prompt lines, oldest first. */
export function lessonLines(lessons: readonly Lesson[], limit = DEFAULT_PROMPT_LIMIT): string[] {
  return lessons.slice(-limit).map((lesson) => `${lesson.goal}: ${lesson.detail}`);
}

export function formatLessonsForPrompt(lessons: readonly Lesson[], limit = DEFAULT_PROMPT_LIMIT): string {
  return renderLessonsBlock(lessonLines(lessons, limit));
}

function fingerprintOf(input: LessonInput): string {
  return createHash('sha256')
    .update(`${input.goal}|${input.verdict}|${input.kind}|${input.detail}`)
    .digest('hex')
    .slice(0, FINGERPRINT_LENGTH);
}

function isLesson(value: unknown): value is Lesson {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<Lesson>;
  return (
    typeof record.goal === 'string' &&
    typeof record.verdict === 'string' &&
    typeof record.kind === 'string' &&
    typeof record.detail === 'string'
  );
}
