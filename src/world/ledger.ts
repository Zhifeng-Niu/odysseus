import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { readJsonl } from '../trace/jsonl.js';
import type { TraceEvent, WaypointOutcome } from '../trace/events.js';
import type { TraceRecorder } from '../trace/recorder.js';

/**
 * The world's ledger: every turn the agent served for real, and how the
 * world reacted. It is the only place a real request leaves a trace the
 * loop can measure and reflect on — the human does not write acceptance
 * here, the world answers with one keystroke or not at all.
 */
export type Reaction = 'good' | 'bad';

export interface WorldTurn {
  ts: string;
  session: string;
  /** The directory the agent worked in when the world asked. */
  cwd: string;
  /** What was asked, as typed. */
  request: string;
  outcome: WaypointOutcome;
  iterations: number;
  /** The agent's last words to the world. */
  reply: string;
  /** What the turn spent. */
  tokens?: { input: number; output: number };
  reaction?: Reaction;
}

export const WORLD_LEDGER_ENV = 'ODYSSEUS_WORLD_LEDGER';

export function worldLedgerPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return env[WORLD_LEDGER_ENV] ?? null;
}

export async function appendTurn(path: string, turn: WorldTurn): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(turn)}\n`, 'utf8');
}

/**
 * Reads the ledger. With a trace dir, a turn is believed only on the word of
 * its session's serving trace — a waypoint with that request and that many
 * iterations — and a reaction only when the chat recorded it there. Red team
 * C2: a forged turn and a forged `good` counted as the world speaking. This
 * narrows the cheat to someone who writes both files consistently; the ledger
 * is written by two processes, so no key stays in one process's memory.
 */
export async function readTurns(path: string, options: { traceDir?: string } = {}): Promise<WorldTurn[]> {
  let turns: WorldTurn[];
  try {
    turns = (await readJsonl(path)).filter(isTurn);
  } catch {
    return [];
  }
  if (options.traceDir === undefined) return turns;
  const verified = await Promise.all(turns.map((turn) => verifyTurn(turn, options.traceDir!)));
  return verified.filter((turn): turn is WorldTurn => turn !== null);
}

/** Attaches a reaction to the session's latest turn that has none; null when every turn already has one. */
export async function reactToLastTurn(
  path: string,
  session: string,
  reaction: Reaction,
  trace?: TraceRecorder
): Promise<WorldTurn | null> {
  const turns = await readTurns(path);
  const index = turns.findLastIndex((turn) => turn.session === session && turn.reaction === undefined);
  if (index < 0) return null;
  const reacted: WorldTurn = { ...turns[index]!, reaction };
  const next = turns.map((turn, at) => (at === index ? reacted : turn));
  await writeFile(path, next.map((turn) => `${JSON.stringify(turn)}\n`).join(''), 'utf8');
  // The chat's own record of the reaction, where the ledger is later checked against it.
  trace?.record({ type: 'reaction', session, reaction, request: reacted.request });
  return reacted;
}

const TRACE_SLACK_MS = 60_000;

async function verifyTurn(turn: WorldTurn, traceDir: string): Promise<WorldTurn | null> {
  let events: TraceEvent[];
  try {
    events = (await readJsonl(join(traceDir, `${turn.session}.jsonl`))) as TraceEvent[];
  } catch {
    return null;
  }
  const turnMs = Date.parse(turn.ts);
  let served = false;
  let goal: string | null = null;
  for (const event of events) {
    if (event.type === 'waypoint-start') goal = event.goal;
    if (event.type === 'waypoint-end' && goal !== null) {
      // The serving goal carries a handoff after the request; the request is its beginning.
      if (goal.startsWith(turn.request) && event.iterations === turn.iterations && Math.abs(Date.parse(event.ts) - turnMs) < TRACE_SLACK_MS) served = true;
      goal = null;
    }
  }
  if (!served) return null;
  if (turn.reaction === undefined) return turn;
  const reacted = events.some(
    (event) => event.type === 'reaction' && event.session === turn.session && event.reaction === turn.reaction && event.request === turn.request
  );
  if (reacted) return turn;
  const { reaction: _dropped, ...rest } = turn;
  return rest;
}

function isTurn(value: unknown): value is WorldTurn {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<WorldTurn>;
  return typeof record.request === 'string' && typeof record.session === 'string' && typeof record.outcome === 'string';
}
