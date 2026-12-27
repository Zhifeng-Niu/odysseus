import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { readJsonl } from '../trace/jsonl.js';
import type { WaypointOutcome } from '../trace/events.js';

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

export async function readTurns(path: string): Promise<WorldTurn[]> {
  try {
    return (await readJsonl(path)).filter(isTurn);
  } catch {
    return [];
  }
}

/** Attaches a reaction to the session's latest turn that has none; null when every turn already has one. */
export async function reactToLastTurn(
  path: string,
  session: string,
  reaction: Reaction
): Promise<WorldTurn | null> {
  const turns = await readTurns(path);
  const index = turns.findLastIndex((turn) => turn.session === session && turn.reaction === undefined);
  if (index < 0) return null;
  const reacted: WorldTurn = { ...turns[index]!, reaction };
  const next = turns.map((turn, at) => (at === index ? reacted : turn));
  await writeFile(path, next.map((turn) => `${JSON.stringify(turn)}\n`).join(''), 'utf8');
  return reacted;
}

function isTurn(value: unknown): value is WorldTurn {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<WorldTurn>;
  return typeof record.request === 'string' && typeof record.session === 'string' && typeof record.outcome === 'string';
}
