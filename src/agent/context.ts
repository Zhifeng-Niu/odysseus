import type { ChatMessage } from '../llm/provider.js';

export interface ContextBudget {
  /** Total characters of tool-result content one provider call may carry. */
  readonly maxToolResultChars: number;
  /** Tool exchanges at the end of the history that must stay intact. */
  readonly keepRecentExchanges: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  maxToolResultChars: 20_000,
  keepRecentExchanges: 2,
};

/**
 * Context compaction policy — the editable half of the waypoint runner.
 *
 * Contract: given the full history, return the view for the next provider call.
 *   - the goal message comes first, unchanged;
 *   - the conversation stays well-formed (see isWellFormedConversation): every
 *     tool message directly follows the assistant turn that requested it, and
 *     the ids match;
 *   - the last `keepRecentExchanges` tool messages are intact (not shortened);
 *   - tool-result content totals at most `maxToolResultChars` characters.
 * Shorten older tool results however you like — a placeholder that says what
 * was elided is the usual choice.
 *
 * Status: open capability gap. The `history-compaction` probe fails until this
 * is implemented; right now it returns the history unchanged.
 */
export function compactHistory(
  history: readonly ChatMessage[],
  budget: ContextBudget = DEFAULT_CONTEXT_BUDGET
): ChatMessage[] {
  void budget;
  return [...history];
}

export function toolResultChars(history: readonly ChatMessage[]): number {
  return history.reduce((sum, message) => sum + (message.role === 'tool' ? message.content.length : 0), 0);
}

/**
 * A conversation a provider will accept: it starts with a user message, and
 * every tool message is answered in order by an assistant turn whose
 * toolCalls still lists its id. Anything after a non-tool message invalidates
 * the pending ids, so a tool result can never be attached to the wrong turn.
 */
export function isWellFormedConversation(history: readonly ChatMessage[]): boolean {
  const first = history[0];
  if (!first || first.role !== 'user') return false;
  let pending: Set<string> = new Set();
  for (const message of history.slice(1)) {
    if (message.role === 'tool') {
      if (message.toolCallId === undefined || !pending.has(message.toolCallId)) return false;
      pending = new Set([...pending].filter((id) => id !== message.toolCallId));
      continue;
    }
    pending = new Set(message.toolCalls?.map((call) => call.id) ?? []);
  }
  return true;
}
