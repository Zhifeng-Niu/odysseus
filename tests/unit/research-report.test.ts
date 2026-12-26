import { describe, expect, it } from 'vitest';
import { formatSummary, summarizeRecords, wordsOf, type RecordEntry } from '../../src/research/report.js';
import type { RecordEntry as Entry } from '../../src/research/record.js';

const entry = (ts: string, kind: Entry['kind'], phase: string, goal: string, data: Entry['data'], tokens?: { input: number; output: number }): RecordEntry => ({
  ts,
  kind,
  mode: 'loop',
  phase,
  goal,
  ...(tokens ? { tokens } : {}),
  data,
});

const records: RecordEntry[] = [
  entry('2026-12-27T00:00:00.000Z', 'stage', 'cycle', '', { stage: 'act' }),
  entry('2026-12-27T00:00:01.000Z', 'speech', 'authoring', 'Author a task for direction "x"', { text: 'Written.', toolCalls: 0 }, { input: 100, output: 20 }),
  entry('2026-12-27T00:00:02.000Z', 'tool-call', 'authoring', 'Author a task for direction "x"', { tool: 'file-read', args: '{}' }),
  entry('2026-12-27T00:00:03.000Z', 'tool-result', 'authoring', 'Author a task for direction "x"', { tool: 'file-read', ok: false, summary: 'nope' }),
  entry('2026-12-27T00:00:10.000Z', 'waypoint', 'authoring', 'Author a task for direction "x"', { outcome: 'success', iterations: 2, durationMs: 9000, tools: { 'file-read': 1 }, speech: 1, compactions: 0 }, { input: 100, output: 20 }),
  entry('2026-12-27T00:00:11.000Z', 'speech', 'implementing', 'Make the authored task "x" pass.', { text: 'Stopped here.', toolCalls: 0 }, { input: 300, output: 40 }),
  entry('2026-12-27T00:00:20.000Z', 'verify', 'implementing', 'Make the authored task "x" pass.', { layer: 'tests', verdict: 'fail', detail: 'red' }),
  entry('2026-12-27T00:00:30.000Z', 'waypoint', 'implementing', 'Make the authored task "x" pass.', { outcome: 'failure', iterations: 9, durationMs: 19000, tools: { bash: 4 }, speech: 1, compactions: 2, reason: 'cap' }, { input: 300, output: 40 }),
  entry('2026-12-27T00:00:31.000Z', 'measure', 'cycle', '', { score: 9.333, generation: 9 }),
  entry('2026-12-27T00:00:32.000Z', 'decision', 'cycle', '', { verdict: 'failure', delta: undefined, proposal: 'Make the authored task "x" pass.' }),
];

describe('summarizeRecords', () => {
  it('adds up a run: time, tokens, tools, failures, and every waypoint by phase', () => {
    const summary = summarizeRecords(records);

    expect(summary.from).toBe('2026-12-27T00:00:00.000Z');
    expect(summary.to).toBe('2026-12-27T00:00:32.000Z');
    expect(summary.durationMs).toBe(32_000);
    expect(summary.tokens).toEqual({ input: 400, output: 60 });
    expect(summary.speech).toBe(2);
    expect(summary.toolCalls).toBe(1);
    expect(summary.failedToolCalls).toBe(1);
    expect(summary.verifyFailures).toBe(1);
    expect(summary.compactions).toBe(2);
    expect(summary.waypoints).toHaveLength(2);
    expect(summary.waypoints[1]).toMatchObject({ phase: 'implementing', outcome: 'failure', iterations: 9, durationMs: 19_000, tokens: { input: 300, output: 40 }, reason: 'cap' });
    expect(summary.byPhase).toEqual({
      authoring: { waypoints: 1, durationMs: 9000, tokens: { input: 100, output: 20 }, outcomes: { success: 1 } },
      implementing: { waypoints: 1, durationMs: 19_000, tokens: { input: 300, output: 40 }, outcomes: { failure: 1 } },
    });
    expect(summary.decisions).toEqual([{ ts: '2026-12-27T00:00:32.000Z', verdict: 'failure', proposal: 'Make the authored task "x" pass.' }]);
    expect(summary.measures).toEqual([{ ts: '2026-12-27T00:00:31.000Z', score: 9.333 }]);
  });

  it('prints what a person can read at a glance', () => {
    const text = formatSummary(summarizeRecords(records));
    expect(text).toContain('tokens in 400 / out 60');
    expect(text).toMatch(/authoring\s+1 waypoint/);
    expect(text).toMatch(/implementing.*1 .*failure/);
    expect(text).toContain('file-read×1 bash×4');
  });
});

describe('wordsOf', () => {
  it('is what the agent said, in order, with the work it was doing', () => {
    expect(wordsOf(records)).toEqual([
      { ts: '2026-12-27T00:00:01.000Z', phase: 'authoring', goal: 'Author a task for direction "x"', text: 'Written.' },
      { ts: '2026-12-27T00:00:11.000Z', phase: 'implementing', goal: 'Make the authored task "x" pass.', text: 'Stopped here.' },
    ]);
  });
});
