import type { LLMUsage } from '../llm/provider.js';

export interface BudgetState {
  iterations: number;
  maxIterations: number;
  /** Cumulative usage of the waypoint so far. */
  usage: LLMUsage;
  /** Total tokens (input + output) one waypoint may spend, when given. */
  tokenBudget?: number;
}

/**
 * Waypoint budget policy — the editable half of the runner's stop logic.
 *
 * Contract: return null while the waypoint may call the provider again;
 * return a reason string when it must stop instead. The runner checks this
 * before every provider call and finishes the waypoint as a failure with
 * that reason. A `tokenBudget`, when given, means cumulative input + output
 * usage: once it is passed, the very next check must stop the waypoint with
 * a reason that mentions "token budget".
 *
 * Status: open capability gap. The `token-budget` probe fails until the
 * token check is implemented; right now only the iteration cap applies
 * (which the runner enforces itself), so this always returns null.
 */
export function budgetExceeded(state: BudgetState): string | null {
  void state;
  return null;
}
