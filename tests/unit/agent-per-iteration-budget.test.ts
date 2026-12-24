import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PER_ITERATION_TOOL_BUDGET,
  gateToolCall,
  perIterationTurnBoundary,
  resetPerIterationToolBudget,
} from '../../src/agent/budget.js';
import { setBeforeToolCallHook } from '../../src/tools/registry.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { runWaypoint } from '../../src/agent/waypoint.js';
import { createTempRepo, removeTempRepo } from '../../src/measure/temp-repo.js';

/** A single completion carrying `n` file-append tool calls. */
function appendCalls(n: number): ReturnType<typeof callTool> {
  const base = callTool(
    'file-append',
    { path: 'probe/budget-ledger/executed.txt', content: 'budget-probe:call-01 executed\n' },
    'c01',
  );
  const rest = Array.from({ length: n - 1 }, (_, i) => ({
    id: `c${String(i + 2).padStart(2, '0')}`,
    type: 'function' as const,
    function: {
      name: 'file-append',
      arguments: JSON.stringify({
        path: 'probe/budget-ledger/executed.txt',
        content: `budget-probe:call-${String(i + 2).padStart(2, '0')} executed\n`,
      }),
    },
  }));
  return { ...base, toolCalls: [...base.toolCalls, ...rest] };
}

describe('per-iteration tool budget', () => {
  afterEach(() => {
    resetPerIterationToolBudget();
    setBeforeToolCallHook(undefined);
  });

  it('exposes the 6-call cap constant', () => {
    expect(PER_ITERATION_TOOL_BUDGET).toBe(6);
  });

  it('is disarmed until the first turn boundary (direct dispatches pass)', () => {
    expect(gateToolCall('file-read', process.cwd())).toBeUndefined();
    expect(gateToolCall('file-read', process.cwd())).toBeUndefined();
  });

  it('allows the first 6 calls of a turn, defers 7+, and notes the deferral on boundary', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'per-iter-budget-'));
    try {
      perIterationTurnBoundary();
      const outcomes: Array<'allowed' | 'deferred'> = [];
      for (let i = 1; i <= 12; i++) {
        outcomes.push(gateToolCall('file-append', dir) === undefined ? 'allowed' : 'deferred');
      }
      expect(outcomes.filter((o) => o === 'allowed')).toHaveLength(6);
      expect(outcomes.slice(0, 6).every((o) => o === 'allowed')).toBe(true);
      expect(outcomes.slice(6).every((o) => o === 'deferred')).toBe(true);

      perIterationTurnBoundary();
      const notes = await readFile(join(dir, '.odysseus', 'notes.jsonl'), 'utf8');
      const line = notes.split('\n').find((l) => l.includes('deferred'));
      expect(line).toBeTruthy();
      for (const substring of ['budget', '12', '6', 'deferred']) {
        expect(line!).toContain(substring);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('writes no deferral note for a turn with zero deferrals', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'per-iter-budget-'));
    try {
      perIterationTurnBoundary();
      for (let i = 0; i < 3; i++) gateToolCall('file-read', dir);
      perIterationTurnBoundary();
      const notes = await readFile(join(dir, '.odysseus', 'notes.jsonl'), 'utf8').catch(() => '');
      expect(notes).not.toContain('deferred');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('registry defers via the hook and never executes the deferred call', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'per-iter-budget-'));
    try {
      perIterationTurnBoundary();
      const registry = createDefaultRegistry();
      const ctx = { cwd: dir };
      const append = (content: string) =>
        registry.dispatch('file-append', { path: 'probe/ledger.txt', content }, ctx);

      for (let i = 1; i <= 6; i++) {
        const result = await append(`x${i}\n`);
        expect(result.ok).toBe(true);
      }
      const seventh = await append('x7\n');
      expect(seventh.ok).toBe(false);
      expect(seventh.error).toContain('deferred');

      const body = await readFile(join(dir, 'probe/ledger.txt'), 'utf8');
      expect(body).toContain('x6');
      expect(body).not.toContain('x7');

      perIterationTurnBoundary();
      const notes = await readFile(join(dir, '.odysseus', 'notes.jsonl'), 'utf8');
      expect(notes).toContain('deferred 1 of 7');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('integration: runWaypoint caps a 12-call turn at 6 executed and notes the deferral', async () => {
    const root = await createTempRepo();
    try {
      const provider = new ScriptedProvider([appendCalls(12), reply('DONE')]);
      const run = await runWaypoint({
        cwd: root,
        goal: 'budget probe: 12 calls in one turn, cap 6',
        provider,
        registry: createDefaultRegistry(),
        maxIterations: 5,
      });
      expect(run.outcome).toBe('success');

      const executed = await readFile(join(root, 'probe/budget-ledger/executed.txt'), 'utf8');
      for (let i = 1; i <= 6; i++) {
        expect(executed).toContain(`budget-probe:call-${String(i).padStart(2, '0')} executed`);
      }
      for (let i = 7; i <= 12; i++) {
        expect(executed).not.toContain(`budget-probe:call-${String(i).padStart(2, '0')}`);
      }

      const notes = await readFile(join(root, '.odysseus', 'notes.jsonl'), 'utf8');
      for (const substring of ['budget', '12', '6', 'deferred']) {
        expect(notes).toContain(substring);
      }
    } finally {
      await removeTempRepo(root);
    }
  }, 30_000);
});
