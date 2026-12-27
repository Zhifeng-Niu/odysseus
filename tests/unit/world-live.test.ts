import { describe, expect, it } from 'vitest';
import { createLiveTrace } from '../../src/world/live.js';
import type { TraceEventInput } from '../../src/trace/events.js';

describe('the live view of a served turn', () => {
  it("shows the agent's words as it says them and its actions as it takes them", () => {
    const lines: string[] = [];
    const live = createLiveTrace((line) => lines.push(line));

    live.record({ type: 'waypoint-start', goal: 'build the gateway' });
    live.record({ type: 'assistant', content: 'I will look first.', toolCalls: 1, usage: { inputTokens: 10, outputTokens: 2 } });
    live.record({ type: 'tool-call', tool: 'bash', args: '{"command":"ls -la"}' });
    live.record({ type: 'assistant', content: '', toolCalls: 0, usage: { inputTokens: 10, outputTokens: 0 } });
    live.record({ type: 'compacted', beforeChars: 58000, afterChars: 3000 });
    live.record({ type: 'assistant', content: 'Wrote it.\nDONE', toolCalls: 0, usage: { inputTokens: 10, outputTokens: 3 } });
    live.record({ type: 'waypoint-end', outcome: 'success', iterations: 2 });

    // The account of a turn is printed once, by the caller; the view only speaks and acts.
    expect(lines).toEqual([
      'I will look first.',
      '· bash ls -la',
      '· context compacted 58000 → 3000 chars',
      'Wrote it.\nDONE',
    ]);
  });

  it('never throws into the caller and forwards nothing else', () => {
    const lines: string[] = [];
    const live = createLiveTrace((line) => lines.push(line));
    expect(() => live.record({ type: 'tool-result', tool: 'bash', ok: true, summary: 'x'.repeat(10_000) })).not.toThrow();
    expect(lines).toEqual([]);
  });
});
