import type { TraceEvent } from './events.js';

export interface Spoken {
  ts: string;
  /** The goal of the waypoint the agent was working on when it said this. */
  goal: string;
  text: string;
}

/**
 * What the agent said, in order, tagged with the work it was doing. The
 * trace holds everything — every tool call, result and compaction — but a
 * researcher needs its words where they can be read without the machinery.
 */
export function wordsFromEvents(events: readonly TraceEvent[]): Spoken[] {
  const spoken: Spoken[] = [];
  let goal = '';
  for (const event of events) {
    if (event.type === 'waypoint-start') goal = event.goal;
    if (event.type !== 'assistant') continue;
    const text = event.content.trim();
    if (text === '') continue;
    spoken.push({ ts: event.ts, goal, text });
  }
  return spoken;
}
