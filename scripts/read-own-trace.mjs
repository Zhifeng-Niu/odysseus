#!/usr/bin/env node
/**
 * read-own-trace — trace introspection over the agent's own run artifacts.
 *
 * Parses the harness-recorded logs back as evidence instead of trusting stale
 * summary counters:
 *   - events.jsonl trace   (waypoint-start / tool-call / tool-result / waypoint-end;
 *                           tool-call args are JSON-encoded strings)
 *   - lessons.jsonl        (Lesson records: verdict / kind / detail / fingerprint)
 *   - rsi-curve.jsonl      (CurveEntry records: fitnessBefore / fitnessAfter / delta)
 *
 * Emits a per-waypoint stats table (id, task, iterations, exploration calls,
 * outcome, delta). Exploration calls = tool calls that are not file writes.
 *
 * Usage:
 *   node scripts/read-own-trace.mjs \
 *     --trace .odysseus/fixtures/events.jsonl \
 *     --lessons .odysseus/fixtures/lessons.jsonl \
 *     --curve .odysseus/fixtures/curve.jsonl \
 *     --out .odysseus/waypoint-stats.md
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Tools that modify the working tree; every other recorded tool call counts as exploration. */
const WRITE_TOOLS = new Set(['file-write', 'file-append', 'file-edit', 'multi-edit', 'patch']);

function parseJsonl(path) {
  if (!path || !existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((entry) => entry !== null);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag.startsWith('--')) {
      args[flag.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

/** Groups a flat event stream into per-waypoint records. */
export function collectWaypoints(events) {
  const waypoints = [];
  let current = null;
  for (const event of events) {
    if (event.type === 'waypoint-start') {
      current = { goal: event.goal, ts: event.ts, exploration: 0, iterations: 0, outcome: 'unknown' };
      waypoints.push(current);
    } else if (event.type === 'tool-call' && current !== null) {
      if (!WRITE_TOOLS.has(event.tool)) current.exploration += 1;
    } else if (event.type === 'waypoint-end' && current !== null) {
      current.iterations = event.iterations ?? 0;
      current.outcome = event.outcome ?? 'unknown';
      current.endTs = event.ts;
      current = null;
    }
  }
  return waypoints;
}

/** Matches a curve entry to a waypoint by proposal, falling back to exact ts. */
export function matchCurve(waypoint, curve) {
  const byProposal = curve.find((entry) => entry.proposal === waypoint.goal);
  if (byProposal !== undefined) return byProposal;
  return curve.find((entry) => entry.ts === (waypoint.endTs ?? waypoint.ts));
}

function formatDelta(delta) {
  if (typeof delta !== 'number' || Number.isNaN(delta)) return 'n/a';
  return `+${delta.toFixed(3)}`;
}

export function buildTable(waypoints, curve) {
  const rows = [];
  let totalIterations = 0;
  let totalExploration = 0;
  let totalDelta = 0;
  let successCount = 0;
  let failedCount = 0;

  waypoints.forEach((waypoint, index) => {
    const entry = matchCurve(waypoint, curve);
    const delta = formatDelta(entry?.delta);
    if (typeof entry?.delta === 'number') totalDelta += entry.delta;
    totalIterations += waypoint.iterations;
    totalExploration += waypoint.exploration;
    if (waypoint.outcome === 'success') successCount += 1;
    else failedCount += 1;
    rows.push(
      `| wp-${index + 1} | ${waypoint.goal} | ${waypoint.iterations} | ${waypoint.exploration} | ${waypoint.outcome} | ${delta} |`
    );
  });

  const header = [
    '| id | task | iterations | exploration calls | outcome | delta |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  const total = [
    `| total | ${waypoints.length} waypoints | ${totalIterations} | ${totalExploration} | ${successCount} success, ${failedCount} failed | ${formatDelta(totalDelta)} |`,
  ];
  return [...header, ...rows, ...total].join('\n') + '\n';
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const events = parseJsonl(args.trace);
  const curve = parseJsonl(args.curve);
  const lessons = parseJsonl(args.lessons);

  const waypoints = collectWaypoints(events);
  if (waypoints.length === 0) {
    console.error('read-own-trace: no waypoint-start/waypoint-end pairs found in trace');
    process.exit(1);
  }

  const table = buildTable(waypoints, curve);
  const out = resolve(args.out ?? '.odysseus/waypoint-stats.md');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `# Waypoint stats\n\n${table}`, 'utf8');
  const improved = lessons.filter((lesson) => lesson.verdict === 'improved').length;
  console.log(
    `read-own-trace: ${waypoints.length} waypoints (${improved} improved lessons) -> ${out}`
  );
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
