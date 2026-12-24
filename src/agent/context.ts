import type { ChatMessage } from '../llm/provider.js';

export interface ContextBudget {
  /** Total characters of tool-result content one provider call may carry. */
  readonly maxToolResultChars: number;
  /** Tool exchanges at the end of the history that must stay intact. */
  readonly keepRecentExchanges: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  // 20k starved a real implementation run: the model kept re-reading files
  // whose earlier reads had already been elided ("reads kept getting compacted").
  maxToolResultChars: 60_000,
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
 * Implementation: every tool result outside the recent window becomes a
 * short `[compacted]` placeholder (role and toolCallId preserved, so
 * assistant/tool pairings stay well-formed). If even the intact tail would
 * blow the budget, its results are elided oldest-first; under a degenerate
 * budget the placeholders themselves shrink to empty, oldest-first, so the
 * total never exceeds `maxToolResultChars` whenever that is achievable.
 */
export function compactHistory(
  history: readonly ChatMessage[],
  budget: ContextBudget = DEFAULT_CONTEXT_BUDGET
): ChatMessage[] {
  const view = history.map((message) => ({ ...message }));
  if (view.length <= 1) return view;

  const keep = Math.max(0, budget.keepRecentExchanges);
  // Every tool result, paired with its original; the last
  // `keepRecentExchanges` stay intact.
  const toolMessages: Array<{ index: number; original: ChatMessage }> = [];
  view.forEach((message, index) => {
    if (message.role === 'tool') toolMessages.push({ index, original: message });
  });
  const intact = new Set(keep > 0 ? toolMessages.slice(-keep).map((entry) => entry.index) : []);

  // Shorten older results in place: role and toolCallId survive, so each
  // elided result still answers the assistant turn that requested it and the
  // conversation stays well-formed (see isWellFormedConversation).
  for (const entry of toolMessages) {
    if (!intact.has(entry.index)) view[entry.index] = elidedToolResult(entry.original);
  }

  // Even the kept tail must fit the budget: give up intactness oldest-first,
  // which only happens when the recent exchanges alone exceed the budget.
  for (const entry of keep > 0 ? toolMessages.slice(-keep) : []) {
    if (toolResultChars(view) <= budget.maxToolResultChars) break;
    view[entry.index] = elidedToolResult(entry.original);
  }
  // Degenerate budgets: placeholders alone can still bust the limit. Shrink
  // them to nothing oldest-first; structure (and well-formedness) survives.
  for (const entry of toolMessages) {
    if (toolResultChars(view) <= budget.maxToolResultChars) break;
    const shrunk: ChatMessage = entry.original.toolCallId === undefined
      ? { role: 'tool', content: '' }
      : { role: 'tool', toolCallId: entry.original.toolCallId, content: '' };
    view[entry.index] = shrunk;
  }
  return view;
}

/** A short marker that says what compaction removed, standing in for old output. */
function elidedToolResult(message: ChatMessage): ChatMessage {
  return {
    ...message,
    content: `[compacted] ${message.content.length} chars of earlier tool output elided to fit the context budget`,
  };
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
