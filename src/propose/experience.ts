import type { CurveEntry } from '../improve/rsi-curve.js';
import type { TraceEvent, WaypointOutcome } from '../trace/events.js';

export interface WaypointExperience {
  goal: string;
  outcome: WaypointOutcome;
  iterations: number;
  toolCalls: number;
  toolHistogram: Record<string, number>;
  /** Distinct paths written or edited. */
  filesTouched: number;
  /** Tool calls before the first mutating call: what the waypoint spent on looking around. */
  explorationCalls: number;
  tokens: { input: number; output: number };
  /** A short vocabulary for why it failed; absent on success. */
  failureClass?: string;
  /** Tool output the waypoint took in, in characters. */
  bytesRead: number;
  /** Tool output the context policy elided during the waypoint. */
  elidedChars: number;
  /** elided / read: how much of what came in was dropped before it could be used. */
  lostBeforeUse: number;
  /** Reads of a path the waypoint had already read. */
  rereads: number;
}

export interface ExperienceSummary {
  waypoints: readonly WaypointExperience[];
  totals: { waypoints: number; succeeded: number; failed: number; abandoned: number };
  recentSuccessRate: number;
  topFailureClasses: readonly { reason: string; count: number }[];
  avgIterations: number;
  avgExplorationCalls: number;
  toolHistogram: Record<string, number>;
  /** Cycles kept on the curve: what actually worked. */
  keptGains: number;
  /** Mean per-waypoint lostBeforeUse. */
  avgElidedRatio: number;
  avgRereads: number;
}

const DEFAULT_RECENT = 10;
const REASON_MAX_CHARS = 60;
const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'file-write',
  'file-edit',
  'file-append',
  'multi-edit',
  'patch',
  'git',
  'note',
  'undo-edit',
]);

/**
 * Turns the raw trace into the numbers a reflection can reason from. It
 * reads what happened, never what the model was thinking: histograms, costs,
 * and a small vocabulary of failure classes.
 */
export function summarizeExperience(
  events: readonly TraceEvent[],
  curve: readonly CurveEntry[] = [],
  options: { recent?: number } = {}
): ExperienceSummary {
  const recent = options.recent ?? DEFAULT_RECENT;
  const waypoints: WaypointExperience[] = [];
  let current: WaypointExperience | null = null;
  let mutated = false;
  let paths = new Set<string>();
  let readPaths = new Set<string>();

  for (const event of events) {
    switch (event.type) {
      case 'waypoint-start': {
        current = {
          goal: event.goal,
          outcome: 'abandoned',
          iterations: 0,
          toolCalls: 0,
          toolHistogram: {},
          filesTouched: 0,
          explorationCalls: 0,
          tokens: { input: 0, output: 0 },
          bytesRead: 0,
          elidedChars: 0,
          lostBeforeUse: 0,
          rereads: 0,
        };
        readPaths = new Set();
        mutated = false;
        paths = new Set<string>();
        waypoints.push(current);
        break;
      }
      case 'assistant':
        if (current) {
          current.tokens = {
            input: current.tokens.input + event.usage.inputTokens,
            output: current.tokens.output + event.usage.outputTokens,
          };
        }
        break;
      case 'tool-call':
        if (current) {
          current.toolCalls += 1;
          if (event.tool === 'file-read') {
            const readPath = pathOf(event.args);
            if (readPath !== null) {
              if (readPaths.has(readPath)) current.rereads += 1;
              readPaths.add(readPath);
            }
          }
          current.toolHistogram[event.tool] = (current.toolHistogram[event.tool] ?? 0) + 1;
          if (MUTATING_TOOLS.has(event.tool)) {
            const path = pathOf(event.args);
            if (path !== null && !paths.has(path)) {
              paths.add(path);
              current.filesTouched += 1;
            }
          }
          if (!mutated) {
            if (MUTATING_TOOLS.has(event.tool)) mutated = true;
            else current.explorationCalls += 1;
          }
        }
        break;
      case 'tool-result':
        if (current) current.bytesRead += event.summary.length;
        break;
      case 'compacted':
        if (current) current.elidedChars += Math.max(0, event.beforeChars - event.afterChars);
        break;
      case 'waypoint-end':
        if (current) {
          current.outcome = event.outcome;
          current.iterations = event.iterations;
          if (event.outcome !== 'success') {
            current.failureClass = classifyFailure(event.reason ?? 'unknown');
          }
        }
        break;
      case 'verify':
        break;
    }
  }

  const window = waypoints.slice(-recent);
  const totals = { waypoints: window.length, succeeded: 0, failed: 0, abandoned: 0 };
  const toolHistogram: Record<string, number> = {};
  const failureCounts = new Map<string, number>();
  let iterations = 0;
  let exploration = 0;
  let elidedRatio = 0;
  let rereads = 0;
  for (const waypoint of window) {
    if (waypoint.bytesRead > 0) waypoint.lostBeforeUse = waypoint.elidedChars / waypoint.bytesRead;
    elidedRatio += waypoint.lostBeforeUse;
    rereads += waypoint.rereads;
    if (waypoint.outcome === 'success') totals.succeeded += 1;
    else if (waypoint.outcome === 'failure') totals.failed += 1;
    else totals.abandoned += 1;
    iterations += waypoint.iterations;
    exploration += waypoint.explorationCalls;
    for (const [tool, count] of Object.entries(waypoint.toolHistogram)) {
      toolHistogram[tool] = (toolHistogram[tool] ?? 0) + count;
    }
    if (waypoint.failureClass !== undefined) {
      failureCounts.set(waypoint.failureClass, (failureCounts.get(waypoint.failureClass) ?? 0) + 1);
    }
  }
  return {
    waypoints: window,
    totals,
    recentSuccessRate: window.length > 0 ? totals.succeeded / window.length : 0,
    topFailureClasses: [...failureCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    avgIterations: window.length > 0 ? iterations / window.length : 0,
    avgExplorationCalls: window.length > 0 ? exploration / window.length : 0,
    toolHistogram,
    keptGains: curve.filter((entry) => entry.verdict === 'improved').length,
    avgElidedRatio: window.length > 0 ? elidedRatio / window.length : 0,
    avgRereads: window.length > 0 ? rereads / window.length : 0,
  };
}

export function formatExperienceForPrompt(summary: ExperienceSummary): string {
  if (summary.waypoints.length === 0) return 'Experience: no waypoints yet.';
  const tools = Object.entries(summary.toolHistogram)
    .sort((a, b) => b[1] - a[1])
    .map(([tool, count]) => `${tool}×${count}`)
    .join(', ');
  const lines = [
    `Experience: waypoints: ${summary.totals.waypoints}, success rate: ${summary.recentSuccessRate.toFixed(2)}, ` +
      `kept gains so far: ${summary.keptGains}, avg iterations: ${summary.avgIterations.toFixed(1)}, ` +
      `exploration calls before first write: avg ${summary.avgExplorationCalls.toFixed(1)}`,
    `tools used: ${tools}`,
    `context: elided before use avg ${Math.round(summary.avgElidedRatio * 100)}% · rereads avg ${summary.avgRereads.toFixed(1)}`,
  ];
  if (summary.topFailureClasses.length > 0) {
    lines.push(`failure classes: ${summary.topFailureClasses.map((f) => `${f.reason}×${f.count}`).join(', ')}`);
  }
  for (const waypoint of summary.waypoints) {
    const parts = [
      waypoint.outcome,
      `${waypoint.iterations} iterations`,
      `${waypoint.toolCalls} tool calls`,
      `${waypoint.explorationCalls} exploration`,
      `${waypoint.filesTouched} files`,
    ];
    if (waypoint.failureClass) parts.push(`failed: ${waypoint.failureClass}`);
    lines.push(`${waypoint.goal.slice(0, 60)}: ${parts.join(', ')}`);
  }
  return lines.join('\n');
}

function pathOf(args: string): string | null {
  try {
    const parsed: unknown = JSON.parse(args);
    const path = (parsed as { path?: unknown }).path;
    return typeof path === 'string' ? path : null;
  } catch {
    return null;
  }
}

function classifyFailure(reason: string): string {
  if (/max iterations/i.test(reason)) return 'max iterations';
  if (/token budget/i.test(reason)) return 'token budget';
  if (/artifact/i.test(reason)) return 'artifact mismatch';
  if (/no progress/i.test(reason)) return 'no progress';
  if (/\bAPI\b|\bLLM\b|provider/i.test(reason)) return 'provider error';
  return reason.trim().slice(0, REASON_MAX_CHARS);
}
