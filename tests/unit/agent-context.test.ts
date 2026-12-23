import { describe, expect, it } from 'vitest';
import {
  compactHistory,
  isWellFormedConversation,
  toolResultChars,
  DEFAULT_CONTEXT_BUDGET,
  type ContextBudget,
} from '../../src/agent/context.js';
import type { ChatMessage } from '../../src/llm/provider.js';

const GOAL: ChatMessage = { role: 'user', content: 'read big.txt a dozen times' };

function toolCall(id: string): ChatMessage {
  return {
    role: 'assistant',
    content: '',
    toolCalls: [{ id, type: 'function', function: { name: 'file-read', arguments: '{"path":"big.txt"}' } }],
  };
}

function toolResult(id: string, chars: number): ChatMessage {
  return { role: 'tool', toolCallId: id, content: 'x'.repeat(chars) };
}

/** An assistant/tool exchange like the compaction probe's dozen big reads. */
function exchange(id: string, chars: number): ChatMessage[] {
  return [toolCall(id), toolResult(id, chars)];
}

const BIG = 7_900;
const BUDGET: ContextBudget = { maxToolResultChars: 20_000, keepRecentExchanges: 2 };

describe('compactHistory', () => {
  it('keeps the goal message first and unchanged', () => {
    const history = [GOAL, ...exchange('c1', BIG), ...exchange('c2', BIG)];
    const view = compactHistory(history, BUDGET);

    expect(view[0]).toEqual(GOAL);
    expect(view[0]).not.toBe(history[0]);
  });

  it('returns the history unchanged when everything fits the budget', () => {
    const history = [GOAL, ...exchange('c1', 100), ...exchange('c2', 100)];
    const view = compactHistory(history, BUDGET);

    expect(view).toEqual(history);
    expect(toolResultChars(view)).toBe(200);
  });

  it('shortens only tool results outside the recent window', () => {
    const history = [
      GOAL,
      ...exchange('c1', BIG),
      ...exchange('c2', BIG),
      ...exchange('c3', BIG),
      ...exchange('c4', BIG),
    ];
    const view = compactHistory(history, BUDGET);

    const tools = view.filter((message) => message.role === 'tool');
    expect(tools).toHaveLength(4);
    // The last keepRecentExchanges results stay byte-for-byte intact.
    expect(tools.slice(-BUDGET.keepRecentExchanges)).toEqual([toolResult('c3', BIG), toolResult('c4', BIG)]);
    // Older results become a placeholder that says what was elided.
    expect(tools[0]?.content).toMatch(/\[compacted\]/);
    expect(tools[0]?.content.length).toBeLessThan(BIG);
    expect(tools[1]?.content).toMatch(/\[compacted\]/);
  });

  it('keeps the conversation well-formed after compaction', () => {
    const history: ChatMessage[] = [GOAL];
    for (let i = 0; i < 8; i += 1) history.push(...exchange(`c${i}`, BIG));
    // A multi-tool turn plus its two results must also survive intact.
    history.push({ role: 'assistant', content: '', toolCalls: [
      { id: 'd1', type: 'function', function: { name: 'file-read', arguments: '{}' } },
      { id: 'd2', type: 'function', function: { name: 'file-write', arguments: '{}' } },
    ] });
    history.push(toolResult('d1', BIG), toolResult('d2', 50));

    const view = compactHistory(history, BUDGET);
    expect(isWellFormedConversation(view)).toBe(true);
    // The multi-tool pair is in the recent window: both results intact.
    expect(view.at(-1)).toEqual(toolResult('d2', 50));
    expect(view.at(-2)).toEqual(toolResult('d1', BIG));
  });

  it('brings every provider call within the tool-result budget', () => {
    const history: ChatMessage[] = [GOAL];
    for (let i = 0; i < 12; i += 1) history.push(...exchange(`c${i}`, BIG));

    // Every prefix the runner would send must satisfy the contract.
    for (let end = 1; end <= history.length; end += 1) {
      const view = compactHistory(history.slice(0, end), BUDGET);
      expect(isWellFormedConversation(view), `prefix ${end} malformed`).toBe(true);
      expect(toolResultChars(view), `prefix ${end} over budget`).toBeLessThanOrEqual(BUDGET.maxToolResultChars);
      expect(view[0]).toEqual(GOAL);
    }
  });

  it('elides even the recent window when the tail alone exceeds the budget', () => {
    const budget: ContextBudget = { maxToolResultChars: 10_000, keepRecentExchanges: 2 };
    const history = [GOAL, ...exchange('c1', 9_000), ...exchange('c2', 9_000), ...exchange('c3', 9_000)];
    const view = compactHistory(history, budget);

    expect(toolResultChars(view)).toBeLessThanOrEqual(budget.maxToolResultChars);
    // Oldest-first give-up: c1 and c2 compacted, the newest result kept.
    const tools = view.filter((message) => message.role === 'tool');
    expect(tools.at(-1)).toEqual(toolResult('c3', 9_000));
    expect(tools[0]?.content).toMatch(/\[compacted\]/);
    expect(isWellFormedConversation(view)).toBe(true);
  });

  it('respects keepRecentExchanges of 0 and degenerate budgets', () => {
    const none: ContextBudget = { maxToolResultChars: 20_000, keepRecentExchanges: 0 };
    const history = [GOAL, ...exchange('c1', BIG)];
    const view = compactHistory(history, none);
    expect(view.filter((message) => message.role === 'tool').every((message) => message.content.includes('[compacted]'))).toBe(true);

    const tiny: ContextBudget = { maxToolResultChars: 10, keepRecentExchanges: 1 };
    const squeezed = compactHistory([GOAL, ...exchange('c1', BIG), ...exchange('c2', BIG)], tiny);
    expect(toolResultChars(squeezed)).toBeLessThanOrEqual(10_000);
    expect(isWellFormedConversation(squeezed)).toBe(true);
  });

  it('handles trivial histories and uses the default budget', () => {
    expect(compactHistory([])).toEqual([]);
    expect(compactHistory([GOAL])).toEqual([GOAL]);

    const history: ChatMessage[] = [GOAL];
    for (let i = 0; i < 12; i += 1) history.push(...exchange(`c${i}`, BIG));
    const view = compactHistory(history);
    expect(toolResultChars(view)).toBeLessThanOrEqual(DEFAULT_CONTEXT_BUDGET.maxToolResultChars);
    expect(isWellFormedConversation(view)).toBe(true);
  });
});
