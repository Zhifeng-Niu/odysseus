import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createResearchRecorder, phaseOf, recordFromEvents, type RecordEntry } from '../../src/research/record.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import type { TraceEvent, TraceEventInput } from '../../src/trace/events.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'odysseus-research-'));
  dirs.push(dir);
  return dir;
}

describe('phaseOf', () => {
  it('names the work from the goal a waypoint was given', () => {
    expect(phaseOf('Author a task for direction "x": …', 'loop')).toBe('authoring');
    expect(phaseOf('Make the authored task "x" pass.', 'loop')).toBe('implementing');
    expect(phaseOf('Retry: Make the authored task "x" pass. — previous attempt: …', 'loop')).toBe('implementing');
    expect(phaseOf('add grep', 'loop')).toBe('exam');
    expect(phaseOf('add a README', 'serving')).toBe('serving');
  });
});

describe('the research recorder', () => {
  it('classifies every event with its time, tokens and phase, and still writes the raw trace', async () => {
    const dir = scratch();
    const tracePath = join(dir, 'events.jsonl');
    const ledgerPath = join(dir, 'research', 'record.jsonl');
    const recorder = createResearchRecorder({ inner: createTraceRecorder(tracePath), ledgerPath, mode: 'loop' });

    const events: TraceEventInput[] = [
      { type: 'stage', stage: 'act' },
      { type: 'waypoint-start', goal: 'Author a task for direction "x"' },
      { type: 'assistant', content: '', toolCalls: 1, usage: { inputTokens: 100, outputTokens: 10 } },
      { type: 'tool-call', tool: 'file-read', args: '{"path":"a.ts"}' },
      { type: 'tool-result', tool: 'file-read', ok: true, summary: 'file content' },
      { type: 'assistant', content: 'Written.', toolCalls: 0, usage: { inputTokens: 200, outputTokens: 30 } },
      { type: 'compacted', beforeChars: 5000, afterChars: 2000 },
      { type: 'waypoint-end', outcome: 'success', iterations: 2 },
      { type: 'decision', verdict: 'improved', delta: 0.5, commit: 'abc1234', proposal: 'Author a task for direction "x"' },
    ];
    for (const event of events) recorder.record(event);
    await recorder.flush();

    const entries = readFileSync(ledgerPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as RecordEntry);
    // A turn that only called tools said nothing: its tokens count, its silence is not speech.
    expect(entries.map((entry) => entry.kind)).toEqual([
      'stage', 'tool-call', 'tool-result', 'speech', 'compaction', 'waypoint', 'decision',
    ]);
    expect(entries[0]).toMatchObject({ kind: 'stage', phase: 'cycle', data: { stage: 'act' } });
    expect(entries[1]).toMatchObject({ kind: 'tool-call', phase: 'authoring', data: { tool: 'file-read', args: '{"path":"a.ts"}' } });
    expect(entries[2]).toMatchObject({ kind: 'tool-result', data: { tool: 'file-read', ok: true, summary: 'file content' } });
    expect(entries[3]).toMatchObject({ kind: 'speech', phase: 'authoring', goal: 'Author a task for direction "x"', tokens: { input: 200, output: 30 } });
    expect(entries[3]?.data).toEqual({ text: 'Written.', toolCalls: 0 });
    expect(entries[4]).toMatchObject({ kind: 'compaction', data: { beforeChars: 5000, afterChars: 2000 } });

    const waypoint = entries[5];
    expect(waypoint).toMatchObject({
      kind: 'waypoint',
      phase: 'authoring',
      goal: 'Author a task for direction "x"',
      tokens: { input: 300, output: 40 },
      data: { outcome: 'success', iterations: 2, tools: { 'file-read': 1 }, speech: 1, compactions: 1 },
    });
    expect(typeof (waypoint?.data as { durationMs: number }).durationMs).toBe('number');
    expect(entries[6]).toMatchObject({ kind: 'decision', phase: 'cycle', data: { verdict: 'improved', delta: 0.5, commit: 'abc1234' } });

    const raw = readFileSync(tracePath, 'utf8').trim().split('\n');
    expect(raw).toHaveLength(events.length);
  });

  it('replays a raw trace into the record it would have produced live — old runs are not lost', () => {
    const events: TraceEvent[] = [
      { ts: '2026-12-27T00:00:00.000Z', type: 'waypoint-start', goal: 'add a README' },
      { ts: '2026-12-27T00:00:01.000Z', type: 'assistant', content: 'Wrote it.', toolCalls: 0, usage: { inputTokens: 10, outputTokens: 5 } },
      { ts: '2026-12-27T00:00:11.000Z', type: 'waypoint-end', outcome: 'success', iterations: 1 },
    ];

    const records = recordFromEvents(events, 'serving');

    expect(records.map((record) => record.kind)).toEqual(['speech', 'waypoint']);
    expect(records[1]).toMatchObject({ phase: 'serving', goal: 'add a README', tokens: { input: 10, output: 5 }, data: { durationMs: 11_000, startedAt: '2026-12-27T00:00:00.000Z' } });
  });

  it('calls served turns serving, wherever the request came from', () => {
    expect(phaseOf('add a README', 'serving')).toBe('serving');
  });
});
