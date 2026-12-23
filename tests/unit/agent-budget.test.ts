import { describe, expect, it } from 'vitest';
import { budgetExceeded } from '../../src/agent/budget.js';
import { runWaypoint } from '../../src/agent/waypoint.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { createTempRepo, removeTempRepo } from '../../src/measure/temp-repo.js';
import type { BudgetState } from '../../src/agent/budget.js';
import type { LLMUsage } from '../../src/llm/provider.js';

function state(spent: number, tokenBudget?: number): BudgetState {
  const usage: LLMUsage = { inputTokens: spent, outputTokens: 0 };
  return {
    iterations: 0,
    maxIterations: 10,
    usage,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
  };
}

describe('budgetExceeded', () => {
  it('returns null when no token budget is given', () => {
    expect(budgetExceeded(state(1_000_000))).toBeNull();
  });

  it('returns null while cumulative usage stays within the budget', () => {
    expect(budgetExceeded(state(5_000, 5_000))).toBeNull();
    expect(budgetExceeded(state(4_999, 5_000))).toBeNull();
    expect(budgetExceeded(state(0, 5_000))).toBeNull();
  });

  it('sums input and output tokens against the budget', () => {
    const over: BudgetState = {
      iterations: 0,
      maxIterations: 10,
      usage: { inputTokens: 3_000, outputTokens: 2_001 },
      tokenBudget: 5_000,
    };
    expect(budgetExceeded(over)).toMatch(/token budget/i);
    // Exactly at the budget is still allowed; only passing it stops.
    const within: BudgetState = { ...over, usage: { inputTokens: 3_000, outputTokens: 2_000 } };
    expect(budgetExceeded(within)).toBeNull();
  });

  it('stops with a reason mentioning the token budget once usage passes it', () => {
    const reason = budgetExceeded(state(5_001, 5_000));
    expect(reason).toMatch(/token budget/i);
  });

  it('tolerates NaN usage or budget instead of silently allowing spend', () => {
    const nanUsage: BudgetState = {
      iterations: 0,
      maxIterations: 10,
      usage: { inputTokens: Number.NaN, outputTokens: 0 },
      tokenBudget: 5_000,
    };
    expect(budgetExceeded(nanUsage)).toMatch(/token budget/i);
    const nanBudget: BudgetState = {
      ...state(100, 5_000),
      tokenBudget: Number.NaN,
    };
    expect(budgetExceeded(nanBudget)).toMatch(/token budget/i);
  });
});

describe('runWaypoint with a tokenBudget', () => {
  const TOKEN_BUDGET = 5_000;
  const TOKENS_PER_CALL = 2_100;

  function heavyCall(i: number) {
    return {
      ...callTool('file-read', { path: 'README.md' }, `c${i}`),
      usage: { inputTokens: 2_000, outputTokens: 100 },
    };
  }

  it('spends up to the budget, then stops with a token-budget reason', async () => {
    const root = await createTempRepo();
    try {
      const provider = new ScriptedProvider([
        ...Array.from({ length: 10 }, (_, i) => heavyCall(i)),
        reply('DONE'),
      ]);
      const run = await runWaypoint({
        cwd: root,
        goal: 'keep reading',
        provider,
        registry: createDefaultRegistry(),
        tokenBudget: TOKEN_BUDGET,
      });

      expect(run.outcome).toBe('failure');
      expect(run.reason).toMatch(/token budget/i);
      // 3 calls × 2100 = 6300 > 5000, so the 4th call must be refused:
      // exactly ceil(budget / per-call) iterations are allowed.
      expect(run.iterations).toBe(Math.ceil(TOKEN_BUDGET / TOKENS_PER_CALL));
      // The provider must never be called again after the budget is passed.
      expect(provider.prompts.length).toBe(run.iterations);
    } finally {
      await removeTempRepo(root);
    }
  }, 30_000);

  it('finishes normally when the run stays within its budget', async () => {
    const root = await createTempRepo();
    try {
      const provider = new ScriptedProvider([
        { ...callTool('file-read', { path: 'README.md' }, 'c0'), usage: { inputTokens: 1_000, outputTokens: 100 } },
        { ...callTool('file-read', { path: 'README.md' }, 'c1'), usage: { inputTokens: 1_100, outputTokens: 100 } },
        reply('DONE'),
      ]);
      const run = await runWaypoint({
        cwd: root,
        goal: 'read a little',
        provider,
        registry: createDefaultRegistry(),
        tokenBudget: 5_000,
      });

      expect(run.outcome).toBe('success');
      expect(run.iterations).toBe(3);
      expect(run.usage.inputTokens).toBe(2_100);
      expect(run.usage.outputTokens).toBe(200);
    } finally {
      await removeTempRepo(root);
    }
  }, 30_000);
});
