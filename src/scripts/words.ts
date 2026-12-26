#!/usr/bin/env node
/**
 * What the agent said in a trace, as readable JSONL: ts, the goal of the
 * waypoint it was working on, and its words.
 *
 *   npx tsx src/scripts/words.ts <trace.jsonl> [<trace.jsonl> ...]  > words.jsonl
 *
 * The research record of a run is three things: its scores (the curve), its
 * behavior (the raw trace), and its words — this prints the third.
 */
import { readJsonl } from '../trace/jsonl.js';
import { wordsFromEvents } from '../trace/words.js';
import type { TraceEvent } from '../trace/events.js';

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('Usage: words <trace.jsonl> [...]');
  process.exit(2);
}

for (const file of files) {
  const events = (await readJsonl(file)) as TraceEvent[];
  for (const spoken of wordsFromEvents(events)) {
    process.stdout.write(`${JSON.stringify({ ...spoken, trace: file })}\n`);
  }
}
