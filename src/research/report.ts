import type { RecordEntry, RecordMode } from './record.js';

export interface WaypointRow {
  ts: string;
  phase: string;
  goal: string;
  outcome: string;
  iterations: number;
  durationMs: number;
  tokens: { input: number; output: number };
  tools: Record<string, number>;
  speech: number;
  compactions: number;
  reason?: string;
}

export interface RunSummary {
  mode: RecordMode | 'mixed';
  from: string;
  to: string;
  durationMs: number;
  tokens: { input: number; output: number };
  speech: number;
  compactions: number;
  toolCalls: number;
  failedToolCalls: number;
  verifyFailures: number;
  tools: Record<string, number>;
  waypoints: WaypointRow[];
  byPhase: Record<string, { waypoints: number; durationMs: number; tokens: { input: number; output: number }; outcomes: Record<string, number> }>;
  decisions: { ts: string; verdict: string; delta?: number; commit?: string; proposal: string }[];
  measures: { ts: string; score: number }[];
}

const GOAL_WIDTH = 70;

/** One run, added up: time, tokens, tools and failures, and every waypoint by phase. */
export function summarizeRecords(entries: readonly RecordEntry[]): RunSummary {
  const modes = new Set(entries.map((entry) => entry.mode));
  const tools: Record<string, number> = {};
  // Waypoint sums are the truth for tokens: a speech record carries its own turn's tokens for reading.
  let input = 0;
  let output = 0;
  let compactions = 0;
  const byPhase: RunSummary['byPhase'] = {};
  const waypoints: WaypointRow[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'waypoint') continue;
    input += entry.tokens?.input ?? 0;
    output += entry.tokens?.output ?? 0;
    compactions += Number(entry.data.compactions);
    for (const [tool, count] of Object.entries((entry.data.tools as Record<string, number>) ?? {})) {
      tools[tool] = (tools[tool] ?? 0) + count;
    }
    const row: WaypointRow = {
      ts: entry.ts,
      phase: entry.phase,
      goal: entry.goal.split('\n')[0]?.slice(0, GOAL_WIDTH) ?? '',
      outcome: String(entry.data.outcome),
      iterations: Number(entry.data.iterations),
      durationMs: Number(entry.data.durationMs),
      tokens: { input: entry.tokens?.input ?? 0, output: entry.tokens?.output ?? 0 },
      tools: (entry.data.tools as Record<string, number>) ?? {},
      speech: Number(entry.data.speech),
      compactions: Number(entry.data.compactions),
      ...(typeof entry.data.reason === 'string' ? { reason: entry.data.reason } : {}),
    };
    waypoints.push(row);
    const phase = (byPhase[row.phase] ??= { waypoints: 0, durationMs: 0, tokens: { input: 0, output: 0 }, outcomes: {} });
    phase.waypoints += 1;
    phase.durationMs += row.durationMs;
    phase.tokens.input += row.tokens.input;
    phase.tokens.output += row.tokens.output;
    phase.outcomes[row.outcome] = (phase.outcomes[row.outcome] ?? 0) + 1;
  }
  const first = entries[0];
  const last = entries[entries.length - 1];
  return {
    mode: modes.size === 1 ? ([...modes][0] as RecordMode) : 'mixed',
    from: first?.ts ?? '',
    to: last?.ts ?? '',
    durationMs: first && last ? Date.parse(last.ts) - Date.parse(first.ts) : 0,
    tokens: { input, output },
    speech: entries.filter((entry) => entry.kind === 'speech').length,
    compactions,
    toolCalls: entries.filter((entry) => entry.kind === 'tool-call').length,
    failedToolCalls: entries.filter((entry) => entry.kind === 'tool-result' && entry.data.ok === false).length,
    verifyFailures: entries.filter((entry) => entry.kind === 'verify' && entry.data.verdict === 'fail').length,
    tools,
    waypoints,
    byPhase,
    decisions: entries
      .filter((entry) => entry.kind === 'decision')
      .map((entry) => ({
        ts: entry.ts,
        verdict: String(entry.data.verdict),
        proposal: String(entry.data.proposal),
        ...(typeof entry.data.delta === 'number' ? { delta: entry.data.delta } : {}),
        ...(typeof entry.data.commit === 'string' ? { commit: entry.data.commit } : {}),
      })),
    measures: entries.filter((entry) => entry.kind === 'measure').map((entry) => ({ ts: entry.ts, score: Number(entry.data.score) })),
  };
}

export function formatSummary(summary: RunSummary): string {
  const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)}m`;
  const lines = [
    `run ${summary.mode} · ${summary.from.slice(11, 19)} → ${summary.to.slice(11, 19)} (${minutes(summary.durationMs)}) · ` +
      `tokens in ${summary.tokens.input} / out ${summary.tokens.output}`,
    `speech ${summary.speech} · tool calls ${summary.toolCalls} (failed ${summary.failedToolCalls}) · verify failures ${summary.verifyFailures} · compactions ${summary.compactions}`,
    `tools: ${Object.entries(summary.tools).map(([tool, count]) => `${tool}×${count}`).join(' ') || 'none'}`,
    '',
    ...Object.entries(summary.byPhase).map(([phase, row]) => {
      const outcomes = Object.entries(row.outcomes).map(([outcome, count]) => `${count} ${outcome}`).join(', ');
      return `${phase.padEnd(12)} ${row.waypoints} waypoint${row.waypoints === 1 ? '' : 's'} · ${minutes(row.durationMs)} · tokens in ${row.tokens.input} / out ${row.tokens.output} · ${outcomes}`;
    }),
    '',
    ...summary.waypoints.map((row) => `  [${row.ts.slice(11, 19)}] ${row.phase.padEnd(12)} ${row.outcome.padEnd(9)} ${String(row.iterations).padStart(3)} it · ${minutes(row.durationMs).padStart(6)} · ${row.goal}`),
    '',
    ...summary.measures.map((measure) => `  measure ${measure.score.toFixed(3)} at ${measure.ts.slice(11, 19)}`),
    ...summary.decisions.map((decision) => `  decision ${decision.verdict}${decision.delta !== undefined ? ` ${decision.delta >= 0 ? '+' : ''}${decision.delta.toFixed(3)}` : ''}${decision.commit ? ` @ ${decision.commit.slice(0, 7)}` : ''} — ${decision.proposal.slice(0, 60)}`),
  ];
  return lines.join('\n');
}

export function wordsOf(entries: readonly RecordEntry[]): { ts: string; phase: string; goal: string; text: string }[] {
  return entries
    .filter((entry) => entry.kind === 'speech')
    .map((entry) => ({ ts: entry.ts, phase: entry.phase, goal: entry.goal, text: String(entry.data.text) }));
}

export type { RecordEntry };
