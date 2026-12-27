#!/usr/bin/env node
/**
 * The research record of a run, read back: what the agent did, said, spent
 * and got — summed up per waypoint and per phase, with its words.
 *
 *   npx tsx src/scripts/research.ts --ledger <record.jsonl> [...]            # the summary
 *   npx tsx src/scripts/research.ts --ledger <record.jsonl> --words <out> --summary <out>
 *   npx tsx src/scripts/research.ts --trace <events.jsonl> [--serving]   # replay an old trace
 *
 * The ledger is written as the run happens by the research recorder that
 * wraps the trace; nothing here touches the agent.
 */
import { writeFile } from 'node:fs/promises';
import { readRecords, recordFromEvents, type RecordMode } from '../research/record.js';
import { readJsonl } from '../trace/jsonl.js';
import type { TraceEvent } from '../trace/events.js';
import { formatSummary, summarizeRecords, wordsOf } from '../research/report.js';

interface Args {
  ledgers: string[];
  /** Raw traces to replay into records — for runs that predate the recorder. */
  traces: { path: string; mode: RecordMode }[];
  words?: string;
  summary?: string;
}

function parseArgs(argv: readonly string[]): Args {
  const ledgers: string[] = [];
  const traces: { path: string; mode: RecordMode }[] = [];
  let words: string | undefined;
  let summary: string | undefined;
  // --serving applies to every --trace, wherever it stands among them.
  const mode: RecordMode = argv.includes('--serving') ? 'serving' : 'loop';
  for (let at = 0; at < argv.length; at += 1) {
    const arg = argv[at];
    const next = argv[at + 1];
    if (arg === '--ledger' && next !== undefined) ledgers.push(next);
    if (arg === '--trace') {
      // Every path up to the next flag — a glob expands to several.
      for (let at2 = at + 1; at2 < argv.length && !argv[at2]!.startsWith('--'); at2 += 1) traces.push({ path: argv[at2]!, mode });
    }
    if (arg === '--words' && next !== undefined) words = next;
    if (arg === '--summary' && next !== undefined) summary = next;
  }
  if (ledgers.length === 0 && traces.length === 0) {
    console.error('Usage: research (--ledger <record.jsonl> | --trace <events.jsonl> [--serving]) [...] [--words <out>] [--summary <out>] [--record <out>]');
    process.exit(2);
  }
  return { ledgers, traces, ...(words !== undefined ? { words } : {}), ...(summary !== undefined ? { summary } : {}) };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const replayed = (await Promise.all(args.traces.map(async ({ path, mode }) => recordFromEvents((await readJsonl(path)) as TraceEvent[], mode)))).flat();
  const records = [...(await Promise.all(args.ledgers.map(readRecords))).flat(), ...replayed].sort((a, b) => a.ts.localeCompare(b.ts));
  const summary = summarizeRecords(records);
  console.log(formatSummary(summary));
  if (args.words !== undefined) {
    await writeFile(args.words, wordsOf(records).map((spoken) => `${JSON.stringify(spoken)}\n`).join(''), 'utf8');
  }
  if (args.summary !== undefined) {
    await writeFile(args.summary, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }
}

await main();
