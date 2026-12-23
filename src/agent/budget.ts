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
 */
export function budgetExceeded(state: BudgetState): string | null {
  const { tokenBudget, usage } = state;
  if (tokenBudget === undefined) return null;
  const spent = usage.inputTokens + usage.outputTokens;
  if (Number.isNaN(spent) || Number.isNaN(tokenBudget)) {
    // NaN makes every comparison silently false or true: stop rather than
    // spend an unknown amount.
    return 'token budget could not be checked (usage or budget is not a number); stopping rather than spending blindly';
  }
  if (spent <= tokenBudget) return null;
  return `token budget exceeded: used ${spent} input+output tokens against a ${tokenBudget}-token budget`;
}
