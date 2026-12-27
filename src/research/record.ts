import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TraceEvent, TraceEventInput } from '../trace/events.js';
import type { TraceRecorder } from '../trace/recorder.js';

/**
 * The research record: everything the agent did, said, spent and got —
 * classified as it happens, so a run can be read without the machinery.
 * Every event keeps its time and its tokens; every waypoint is summed up
 * when it ends (duration, tokens, tools, outcome). The raw trace still
 * holds every byte; this is the ledger a researcher opens first.
 *
 * It is a passive tap: it reads events that already flowed and never reaches
 * the agent — not its context, not its control flow, not its time (writes are
 * asynchronous and never thrown into the caller). Because the classification
 * is a pure function of a trace, an old trace can be replayed into a record.
 */
export type RecordKind =
  | 'speech'
  | 'tool-call'
  | 'tool-result'
  | 'verify'
  | 'measure'
  | 'decision'
  | 'stage'
  | 'compaction'
  | 'waypoint'
  | 'world';

export type RecordMode = 'loop' | 'serving';

export interface RecordEntry {
  ts: string;
  kind: RecordKind;
  mode: RecordMode;
  /** authoring | implementing | exam | serving — or cycle, outside a waypoint. */
  phase: string;
  /** The goal of the waypoint the event belongs to; '' outside one. */
  goal: string;
  /** This event's tokens (speech), or the waypoint's sum (waypoint). */
  tokens?: { input: number; output: number };
  data: Record<string, unknown>;
}

export function phaseOf(goal: string, mode: RecordMode): string {
  if (goal.startsWith('Author a task for direction')) return 'authoring';
  if (goal.startsWith('Make the authored task') || goal.startsWith('Retry:')) return 'implementing';
  return mode === 'serving' ? 'serving' : 'exam';
}

interface WaypointTally {
  goal: string;
  phase: string;
  startedAt: string;
  startedMs: number;
  input: number;
  output: number;
  tools: Record<string, number>;
  speech: number;
  compactions: number;
}

/** Classifies stamped trace events into records, keeping the per-waypoint tallies in between. */
export function createClassifier(mode: RecordMode) {
  let tally: WaypointTally | null = null;
  return (event: TraceEvent): RecordEntry[] => {
    const ts = event.ts;
    const goal = tally?.goal ?? '';
    const phase = tally?.phase ?? 'cycle';
    switch (event.type) {
      case 'waypoint-start': {
        const next = phaseOf(event.goal, mode);
        tally = { goal: event.goal, phase: next, startedAt: ts, startedMs: Date.parse(ts), input: 0, output: 0, tools: {}, speech: 0, compactions: 0 };
        return [];
      }
      case 'assistant': {
        if (tally) {
          tally.input += event.usage.inputTokens;
          tally.output += event.usage.outputTokens;
          if (event.content.trim() !== '') tally.speech += 1;
        }
        if (event.content.trim() === '') return [];
        return [{ ts, kind: 'speech', mode, phase, goal, tokens: { input: event.usage.inputTokens, output: event.usage.outputTokens }, data: { text: event.content, toolCalls: event.toolCalls } }];
      }
      case 'tool-call':
        if (tally) tally.tools[event.tool] = (tally.tools[event.tool] ?? 0) + 1;
        return [{ ts, kind: 'tool-call', mode, phase, goal, data: { tool: event.tool, args: event.args } }];
      case 'tool-result':
        return [{ ts, kind: 'tool-result', mode, phase, goal, data: { tool: event.tool, ok: event.ok, summary: event.summary } }];
      case 'verify':
        return [{ ts, kind: 'verify', mode, phase, goal, data: { layer: event.layer, verdict: event.verdict, detail: event.detail } }];
      case 'compacted':
        if (tally) tally.compactions += 1;
        return [{ ts, kind: 'compaction', mode, phase, goal, data: { beforeChars: event.beforeChars, afterChars: event.afterChars } }];
      case 'measure':
        return [{ ts, kind: 'measure', mode, phase: 'cycle', goal: '', data: { score: event.score, ...(event.generation !== undefined ? { generation: event.generation } : {}) } }];
      case 'reaction':
        return [{ ts, kind: 'world', mode, phase: 'serving', goal: event.request, data: { session: event.session, reaction: event.reaction } }];
      case 'decision':
        return [{ ts, kind: 'decision', mode, phase: 'cycle', goal: '', data: { verdict: event.verdict, ...(event.delta !== undefined ? { delta: event.delta } : {}), ...(event.commit ? { commit: event.commit } : {}), proposal: event.proposal } }];
      case 'stage':
        return [{ ts, kind: 'stage', mode, phase: 'cycle', goal: '', data: { stage: event.stage } }];
      case 'waypoint-end': {
        const ended = tally;
        tally = null;
        if (ended === null) return [];
        return [{
          ts,
          kind: 'waypoint',
          mode,
          phase: ended.phase,
          goal: ended.goal,
          tokens: { input: ended.input, output: ended.output },
          data: {
            outcome: event.outcome,
            iterations: event.iterations,
            ...(event.reason ? { reason: event.reason } : {}),
            startedAt: ended.startedAt,
            durationMs: Math.max(0, Date.parse(ts) - ended.startedMs),
            tools: ended.tools,
            speech: ended.speech,
            compactions: ended.compactions,
          },
        }];
      }
    }
  };
}

/** Replays a raw trace into the record it would have produced live. */
export function recordFromEvents(events: readonly TraceEvent[], mode: RecordMode): RecordEntry[] {
  const classify = createClassifier(mode);
  return events.flatMap((event) => classify(event));
}

export interface ResearchRecorderOptions {
  inner: TraceRecorder;
  ledgerPath: string;
  mode: RecordMode;
}

/** Wraps a trace recorder: every event still goes to the trace, and classified to the ledger. */
export function createResearchRecorder(options: ResearchRecorderOptions): TraceRecorder {
  const { inner, ledgerPath, mode } = options;
  const classify = createClassifier(mode);
  let chain: Promise<void> = Promise.resolve();
  const append = (entry: RecordEntry): void => {
    chain = chain.then(async () => {
      await mkdir(dirname(ledgerPath), { recursive: true });
      await appendFile(ledgerPath, `${JSON.stringify(entry)}\n`, 'utf8');
    });
  };
  return {
    record(event: TraceEventInput) {
      inner.record(event);
      // The trace stamps the time; the record shares it, so the two can be read side by side.
      const stamped: TraceEvent = { ts: new Date().toISOString(), ...event };
      for (const entry of classify(stamped)) append(entry);
    },
    async flush() {
      await inner.flush();
      await chain;
    },
  };
}

/** Reads a research ledger; lines that are not records are skipped. */
export async function readRecords(path: string): Promise<RecordEntry[]> {
  const { readJsonl } = await import('../trace/jsonl.js');
  const lines = await readJsonl(path);
  return lines.filter(isRecord);
}

function isRecord(value: unknown): value is RecordEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<RecordEntry>;
  return typeof record.ts === 'string' && typeof record.kind === 'string' && typeof record.data === 'object';
}
