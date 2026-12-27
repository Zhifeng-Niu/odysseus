import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runWaypoint } from '../agent/waypoint.js';
import type { LLMProvider } from '../llm/provider.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceRecorder } from '../trace/recorder.js';
import { appendTurn, type WorldTurn } from './ledger.js';

/**
 * What the agent is told when it serves the world for real: it works for
 * someone, in their directory. Nothing about acceptance — the world reacts
 * or it does not, and that reaction is the measure.
 */
export const SERVE_MISSION = [
  'You are working for someone in their own directory. Do what they asked with your tools.',
  'Read only what the request needs.',
  'When done, say plainly what you did and what they should check; if you could not, say why and what you would need.',
  'Be brief.',
].join('\n');

/** Where a turn that did not finish leaves its own words for the next one; inside the user's workspace. */
export const HANDOFF_FILE = '.odysseus/handoff.md';

export interface ServeOptions {
  cwd: string;
  request: string;
  session: string;
  provider: LLMProvider;
  registry: ToolRegistry;
  /** Where the turn is recorded; null serves without a ledger. */
  ledger: string | null;
  /** Where an unfinished turn hands off to the next; null serves without one. */
  handoffPath?: string | null;
  trace?: TraceRecorder;
  maxIterations?: number;
  mission?: string;
}

/**
 * One served turn: the agent works on a real request, answers, and the turn
 * enters the world ledger. A turn that did not finish leaves its own last
 * words where the next turn will read them — seen live, three requests died
 * at the iteration cap and the next one started from zero.
 */
export async function serveTurn(options: ServeOptions): Promise<WorldTurn> {
  const handoffPath = options.handoffPath ?? join(options.cwd, HANDOFF_FILE);
  const prior = options.handoffPath === null ? null : await readHandoff(handoffPath);
  const goal =
    prior === null
      ? options.request
      : [
          options.request,
          '',
          `(Your previous turn on "${prior.request}" did not finish. Your own note from where it stopped is below — continue from it unless this request says otherwise.)`,
          prior.note,
        ].join('\n');
  const run = await runWaypoint({
    cwd: options.cwd,
    goal,
    provider: options.provider,
    registry: options.registry,
    ...(options.trace ? { trace: options.trace } : {}),
    mission: options.mission ?? SERVE_MISSION,
    ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    // A request may legitimately be answered by reading alone.
    explorationCap: Number.POSITIVE_INFINITY,
  });
  const reply = (run.finalText.replace(/\n?DONE\s*$/, '').trim() || run.reason || '');
  const turn: WorldTurn = {
    ts: new Date().toISOString(),
    session: options.session,
    cwd: options.cwd,
    request: options.request,
    outcome: run.outcome,
    iterations: run.iterations,
    reply,
    tokens: { input: run.usage.inputTokens, output: run.usage.outputTokens },
  };
  if (options.ledger !== null) await appendTurn(options.ledger, turn);
  if (options.handoffPath !== null) {
    if (run.outcome === 'success') await rm(handoffPath, { force: true });
    else await writeHandoff(handoffPath, turn);
  }
  return turn;
}

interface Handoff {
  request: string;
  note: string;
}

async function readHandoff(path: string): Promise<Handoff | null> {
  try {
    const text = await readFile(path, 'utf8');
    const request = /^# request: (.*)$/m.exec(text)?.[1] ?? '';
    const note = text.split('\n').slice(2).join('\n').trim();
    return { request, note };
  } catch {
    return null;
  }
}

async function writeHandoff(path: string, turn: WorldTurn): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const text = [
    `# request: ${turn.request}`,
    `# ${turn.outcome} after ${turn.iterations} iterations, ${turn.ts} — the agent's own last words:`,
    // The STOP marker is protocol, not a note.
    turn.reply.replace(/^\s*STOP\b[^\n]*\n?/, '').trim(),
  ].join('\n');
  await writeFile(path, `${text}\n`, 'utf8');
}
