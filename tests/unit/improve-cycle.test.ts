import { describe, expect, it, vi } from 'vitest';
import {
  runSelfImprovementCycle,
  type SelfImproveCycleResult,
  type SelfImproveDeps,
} from '../../src/improve/self-improve-core.js';

type Calls = string[];

function makeDeps(
  calls: Calls,
  scenario: {
    waypoint?: 'success' | 'failure' | 'abandoned';
    changed?: readonly string[];
    fitness?: readonly number[];
    commitFails?: boolean;
  }
): SelfImproveDeps {
  const fitness = [...(scenario.fitness ?? [7, 8])];
  return {
    measure: async () => {
      calls.push('measure');
      const value = fitness.shift();
      return value ?? -1;
    },
    runWaypoint: async (goal: string) => {
      calls.push(`waypoint:${goal}`);
      const outcome = scenario.waypoint ?? 'success';
      return outcome === 'success'
        ? { outcome, iterationsUsed: 3 }
        : { outcome, iterationsUsed: 2, failReason: 'it broke' };
    },
    changedFilesSinceCheckpoint: async () => {
      calls.push('changed');
      return scenario.changed ?? ['src/x.ts'];
    },
    commitChanges: async (message: string) => {
      calls.push(`commit:${message}`);
      if (scenario.commitFails) throw new Error('git commit failed');
      return 'abc1234';
    },
    revertToCheckpoint: async () => {
      calls.push('revert');
    },
  };
}

describe('runSelfImprovementCycle', () => {
  it('keeps the change when fitness improves, committing it and recording the delta', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('add a tool', makeDeps(calls, {}));

    expect(result).toEqual({
      verdict: 'improved',
      fitnessBefore: 7,
      fitnessAfter: 8,
      delta: 1,
      changedFiles: ['src/x.ts'],
      commit: 'abc1234',
    });
    expect(calls).toEqual([
      'measure',
      'waypoint:add a tool',
      'changed',
      'measure',
      'commit:rsi: add a tool',
    ]);
  });

  it('reverts and reports neutral when fitness does not change', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('g', makeDeps(calls, { fitness: [8, 8] }));

    expect(result.verdict).toBe('neutral');
    expect(result.delta).toBe(0);
    expect(calls.filter((call) => call === 'revert')).toHaveLength(1);
    expect(calls.some((call) => call.startsWith('commit'))).toBe(false);
  });

  it('reverts and reports worse when fitness drops, keeping the best baseline', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('g', makeDeps(calls, { fitness: [8, 7.5] }));

    expect(result.verdict).toBe('worse');
    expect(result.delta).toBe(-0.5);
    expect(calls).toContain('revert');
  });

  it('reverts after a failed waypoint and does not measure again', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('g', makeDeps(calls, { waypoint: 'failure' }));

    const failure: SelfImproveCycleResult = {
      verdict: 'failure',
      fitnessBefore: 7,
      fitnessAfter: 7,
      changedFiles: [],
      failReason: 'it broke',
    };
    expect(result).toEqual(failure);
    expect(calls).toEqual(['measure', 'waypoint:g', 'revert']);
  });

  it('forces a revert when the diff touches the control plane, regardless of fitness', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('g', makeDeps(calls, {
      changed: ['src/improve/verify.ts', 'src/x.ts'],
      fitness: [7, 10],
    }));

    expect(result.verdict).toBe('control-plane-rejected');
    expect(result.violations).toEqual(['src/improve/verify.ts']);
    expect(result.fitnessAfter).toBeUndefined();
    expect(calls).toEqual(['measure', 'waypoint:g', 'changed', 'revert']);
  });

  it('skips the control-plane guard only when explicitly disabled', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle(
      'g',
      makeDeps(calls, { changed: ['src/agent/waypoint.ts'] }),
      { controlPlane: false }
    );

    expect(result.verdict).toBe('improved');
    expect(calls).toContain('commit:rsi: g');
  });

  it('treats an abandoned waypoint like a failure', async () => {
    const calls: Calls = [];

    const result = await runSelfImprovementCycle('g', makeDeps(calls, { waypoint: 'abandoned' }));

    expect(result.verdict).toBe('failure');
    expect(result.failReason).toBe('it broke');
    expect(calls).toContain('revert');
  });

  it('reverts and reports failure when the keep commit fails', async () => {
    const calls: Calls = [];
    const deps = makeDeps(calls, { commitFails: true });

    const result = await runSelfImprovementCycle('g', deps);

    expect(result.verdict).toBe('failure');
    expect(result.failReason).toMatch(/commit failed/);
    expect(calls.filter((call) => call === 'revert')).toHaveLength(1);
  });

  it('always awaits the revert even if the waypoint already rolled back', async () => {
    const revert = vi.fn(async () => undefined);
    const deps: SelfImproveDeps = {
      measure: async () => 5,
      runWaypoint: async () => ({ outcome: 'failure' as const, iterationsUsed: 1 }),
      changedFilesSinceCheckpoint: async () => [],
      commitChanges: async () => 'x',
      revertToCheckpoint: revert,
    };

    await runSelfImprovementCycle('g', deps);

    expect(revert).toHaveBeenCalledTimes(1);
  });
});

describe('runSelfImprovementCycle keep gate', () => {
  it('commits an improvement only after the keep gate agrees', async () => {
    const calls: Calls = [];
    const base = makeDeps(calls, {});
    const deps: SelfImproveDeps = {
      ...base,
      beforeKeep: async () => {
        calls.push('gate');
        return { ok: true };
      },
    };

    const result = await runSelfImprovementCycle('g', deps);

    expect(result.verdict).toBe('improved');
    expect(calls).toEqual(['measure', 'waypoint:g', 'changed', 'measure', 'gate', 'commit:rsi: g']);
  });

  it('reverts an improving cycle when the keep gate refuses, and says why', async () => {
    const calls: Calls = [];
    const deps: SelfImproveDeps = {
      ...makeDeps(calls, {}),
      beforeKeep: async () => ({ ok: false, error: 'authored task was modified during implementation' }),
    };

    const result = await runSelfImprovementCycle('g', deps);

    expect(result.verdict).toBe('failure');
    expect(result.failReason).toMatch(/keep gate: authored task was modified/);
    expect(calls).not.toContain('commit:rsi: g');
    expect(calls).toContain('revert');
  });
});
