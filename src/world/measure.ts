import type { WorldTurn } from './ledger.js';

/** How many recent rated turns the world's verdict is read over. */
export const WORLD_WINDOW = 20;

export interface WorldReading {
  rated: number;
  positive: number;
  rate: number;
}

/**
 * How the world has been reacting to the agent of late: the share of
 * well-received turns among the last rated ones. Null while the world has
 * said nothing — an unmeasured dimension, not a zero.
 */
export function worldReading(turns: readonly WorldTurn[], window: number = WORLD_WINDOW): WorldReading | null {
  const rated = turns.filter((turn) => turn.reaction !== undefined).slice(-window);
  if (rated.length === 0) return null;
  const positive = rated.filter((turn) => turn.reaction === 'good').length;
  return { rated: rated.length, positive, rate: positive / rated.length };
}
