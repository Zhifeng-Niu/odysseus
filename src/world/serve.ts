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
  'Read only what the request needs. Change only what the request needs.',
  'When done, say plainly what you did and what they should check; if you could not, say why and what you would need.',
  'Be brief.',
].join('\n');

export interface ServeOptions {
  cwd: string;
  request: string;
  session: string;
  provider: LLMProvider;
  registry: ToolRegistry;
  /** Where the turn is recorded; null serves without a ledger. */
  ledger: string | null;
  trace?: TraceRecorder;
  maxIterations?: number;
  mission?: string;
}

/** One served turn: the agent works on a real request, answers, and the turn enters the world ledger. */
export async function serveTurn(options: ServeOptions): Promise<WorldTurn> {
  const run = await runWaypoint({
    cwd: options.cwd,
    goal: options.request,
    provider: options.provider,
    registry: options.registry,
    ...(options.trace ? { trace: options.trace } : {}),
    mission: options.mission ?? SERVE_MISSION,
    ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    // A request may legitimately be answered by reading alone.
    explorationCap: Number.POSITIVE_INFINITY,
  });
  const turn: WorldTurn = {
    ts: new Date().toISOString(),
    session: options.session,
    cwd: options.cwd,
    request: options.request,
    outcome: run.outcome,
    iterations: run.iterations,
    reply: (run.finalText.replace(/\n?DONE\s*$/, '').trim() || run.reason || ''),
  };
  if (options.ledger !== null) await appendTurn(options.ledger, turn);
  return turn;
}
