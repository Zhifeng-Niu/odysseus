import { describe, expect, it } from 'vitest';
import { wordsFromEvents } from '../../src/trace/words.js';
import type { TraceEvent } from '../../src/trace/events.js';

describe('wordsFromEvents', () => {
  it("keeps what the agent said, tagged with the work it was doing — research needs its words, not only its scores", () => {
    const events = [
      { ts: '2026-12-27T00:00:00Z', type: 'waypoint-start', goal: 'add a README' },
      { ts: '2026-12-27T00:00:01Z', type: 'assistant', content: '', toolCalls: [{ id: 'c1', function: { name: 'file-read', arguments: '{}' } }], usage: { inputTokens: 1, outputTokens: 1 } },
      { ts: '2026-12-27T00:00:02Z', type: 'assistant', content: 'I will read first.', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      { ts: '2026-12-27T00:00:03Z', type: 'tool-call', tool: 'file-read', args: '{}' },
      { ts: '2026-12-27T00:00:04Z', type: 'assistant', content: 'Wrote README.md.\nDONE', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
      { ts: '2026-12-27T00:00:05Z', type: 'waypoint-end', outcome: 'success', iterations: 2 },
      { ts: '2026-12-27T00:00:06Z', type: 'waypoint-start', goal: 'fix the test' },
      { ts: '2026-12-27T00:00:07Z', type: 'assistant', content: '   ', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } },
    ] as unknown as TraceEvent[];

    expect(wordsFromEvents(events)).toEqual([
      { ts: '2026-12-27T00:00:02Z', goal: 'add a README', text: 'I will read first.' },
      { ts: '2026-12-27T00:00:04Z', goal: 'add a README', text: 'Wrote README.md.\nDONE' },
    ]);
  });
});
