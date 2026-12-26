import type { WorldTurn } from './ledger.js';

/** How many served turns the reflection sees in full. */
export const RECENT_TURNS = 5;

/**
 * The world as it asked: what was requested, what became of it, and how the
 * world reacted — most recent last. Null before anyone has used the agent;
 * the reflection then has nothing real to look at.
 */
export function formatWorldForPrompt(turns: readonly WorldTurn[], recent: number = RECENT_TURNS): string | null {
  if (turns.length === 0) return null;
  const reacted = turns.filter((turn) => turn.reaction !== undefined).length;
  const wellReceived = turns.filter((turn) => turn.reaction === 'good').length;
  const lines = turns.slice(-recent).map((turn) => {
    const verdict = turn.reaction === 'good' ? 'good' : turn.reaction === 'bad' ? 'BAD' : 'no reaction';
    return `- [${verdict}] "${turn.request.slice(0, 120)}" → ${turn.outcome}, ${turn.iterations} iterations: "${turn.reply.slice(0, 160)}"`;
  });
  return [
    `Real usage — the world asked, most recent last (${turns.length} served, ${reacted} reacted, ${wellReceived} well received):`,
    ...lines,
  ].join('\n');
}
