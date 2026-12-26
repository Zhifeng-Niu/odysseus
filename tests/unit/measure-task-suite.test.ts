import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runTaskSuite, TASK_TIME_BUDGET_MS, type TaskCase } from '../../src/measure/task-suite.js';
import {
  BASELINE_TASKS,
  EXPECTED_GAP_IDS,
  SENTINEL_TASK_IDS,
} from '../../src/measure/baseline-tasks.js';
import { callTool, reply } from '../../src/llm/scripted.js';

const done = () => reply('DONE');

describe('runTaskSuite', () => {
  it('passes a case whose claimed success produces the accepted artifact', async () => {
    const summary = await runTaskSuite([
      {
        id: 'ok',
        goal: 'write hello',
        steps: () => [callTool('file-write', { path: 'hello.txt', content: 'hello' }), done()],
        acceptance: { artifacts: [{ path: 'hello.txt', contains: 'hello' }] },
      },
    ]);

    expect(summary).toMatchObject({ total: 1, succeeded: 1, successRate: 1 });
    expect(summary.results[0]).toMatchObject({ id: 'ok', passed: true, outcome: 'success', verified: true });
  });

  it('does not count a claimed success that mutated nothing (fake completion)', async () => {
    const summary = await runTaskSuite([
      { id: 'fake', goal: 'create counter.ts', steps: () => [done()], acceptance: { artifacts: [{ path: 'counter.ts' }] } },
    ]);

    expect(summary.succeeded).toBe(0);
    expect(summary.results[0]).toMatchObject({ passed: false, outcome: 'failure', verified: false });
    expect(summary.results[0]?.reason).toMatch(/no progress/i);
  });

  it('does not count a claimed success that wrote the wrong artifact', async () => {
    const summary = await runTaskSuite([
      {
        id: 'wrong',
        goal: 'create counter.ts',
        steps: () => [callTool('file-write', { path: 'index.ts', content: 'x' }), done()],
        acceptance: { artifacts: [{ path: 'counter.ts' }] },
      },
    ]);

    expect(summary.succeeded).toBe(0);
    expect(summary.results[0]?.reason).toMatch(/artifact mismatch.*counter\.ts/);
  });

  it('checks tool results against the trace when the case asks for them', async () => {
    const passing: TaskCase = {
      id: 'read-ok',
      goal: 'read the readme',
      steps: () => [callTool('file-read', { path: 'README.md' }), done()],
      acceptance: { toolResults: [{ tool: 'file-read', ok: true, outputContains: ['seed'] }] },
    };
    const wrongOutput: TaskCase = {
      ...passing,
      id: 'read-wrong',
      acceptance: { toolResults: [{ tool: 'file-read', outputContains: ['not in there'] }] },
    };
    const missingTool: TaskCase = {
      ...passing,
      id: 'no-such-tool',
      steps: () => [callTool('grepx', { pattern: 'seed' }), done()],
      acceptance: { toolResults: [{ tool: 'grepx', outputContains: ['README.md'] }] },
    };

    const summary = await runTaskSuite([passing, wrongOutput, missingTool]);

    expect(summary.results.map((result) => [result.id, result.passed])).toEqual([
      ['read-ok', true],
      ['read-wrong', false],
      ['no-such-tool', false],
    ]);
    expect(summary.results[2]?.reason).toMatch(/grepx/);
  }, 30_000);

  it('fails a case whose script runs out of steps before DONE', async () => {
    const summary = await runTaskSuite([
      {
        id: 'exhausted',
        goal: 'x',
        steps: () => [callTool('file-write', { path: 'a.txt', content: 'a' })],
        acceptance: { artifacts: [{ path: 'a.txt' }] },
      },
    ]);

    expect(summary.succeeded).toBe(0);
    expect(summary.results[0]?.reason).toMatch(/ran out of steps/);
  });

  it('commits seeds before the waypoint so they never count as progress', async () => {
    const edit: TaskCase = {
      id: 'edit',
      goal: 'finalize notes',
      seed: (root) => writeFileSync(`${root}/notes.md`, 'status: draft'),
      steps: () => [callTool('file-edit', { path: 'notes.md', oldString: 'draft', newString: 'final' }), done()],
      acceptance: { artifacts: [{ path: 'notes.md', contains: 'status: final' }] },
    };
    const idle: TaskCase = {
      ...edit,
      id: 'idle',
      steps: () => [done()],
    };

    const summary = await runTaskSuite([edit, idle]);

    expect(summary.results.map((result) => result.passed)).toEqual([true, false]);
  }, 30_000);

  it('is deterministic across runs', async () => {
    const cases: TaskCase[] = [
      {
        id: 'a',
        goal: 'shell',
        steps: () => [callTool('bash', { command: 'mkdir -p out && echo built > out/artifact.txt' }), done()],
        acceptance: { artifacts: [{ path: 'out/artifact.txt', contains: 'built' }] },
      },
      { id: 'b', goal: 'noop', steps: () => [done()], acceptance: { artifacts: [{ path: 'nope' }] } },
    ];

    const first = await runTaskSuite(cases);
    const second = await runTaskSuite(cases);

    expect(second).toEqual(first);
    expect(first.results.map((result) => result.passed)).toEqual([true, false]);
  }, 30_000);
});

describe('BASELINE_TASKS', () => {
  it('has seventeen uniquely named tasks, each with a goal, a script and an acceptance', () => {
    const ids = BASELINE_TASKS.map((task) => task.id);
    expect(new Set(ids).size).toBe(17);
    for (const task of BASELINE_TASKS) {
      expect(task.goal.length).toBeGreaterThan(0);
      expect(task.steps().length).toBeGreaterThan(0);
      expect(task.acceptance.artifacts !== undefined || task.acceptance.toolResults !== undefined).toBe(true);
    }
    expect([...SENTINEL_TASK_IDS, ...EXPECTED_GAP_IDS].sort()).toEqual([...ids].sort());
  });

  it('regression guard: every sentinel passes and only known gaps may fail', async () => {
    const summary = await runTaskSuite(BASELINE_TASKS);

    const passing = new Set(summary.results.filter((result) => result.passed).map((result) => result.id));
    const failing = summary.results.filter((result) => !result.passed).map((result) => result.id);
    for (const id of SENTINEL_TASK_IDS) {
      expect(passing.has(id), `sentinel ${id} must pass`).toBe(true);
    }
    // Every gap is closed and promoted: nothing may fail.
    expect(failing).toEqual([]);
    expect(summary.total).toBe(17);
  }, 180_000);

  it('records the exam after rounds one and two: seventeen sentinels, no open gaps', () => {
    expect(SENTINEL_TASK_IDS).toHaveLength(17);
    expect(EXPECTED_GAP_IDS).toEqual([]);
  });

  it('seeds the files its scripts rely on', () => {
    const grep = BASELINE_TASKS.find((task) => task.id === 'grep-search');
    expect(grep?.acceptance.toolResults?.[0]).toMatchObject({ tool: 'grep', outputContains: ['src/a.ts'] });
    const tail = BASELINE_TASKS.find((task) => task.id === 'read-tail');
    expect(tail?.acceptance.toolResults?.[0]).toMatchObject({
      tool: 'file-read',
      outputExcludes: expect.arrayContaining(['line0']),
    });
  });
});

describe('the time budget of one task', () => {
  it('fails a task that overruns its budget instead of letting it eat the whole measurement', async () => {
    // Seen live: an authored task nested a full fitness measurement inside
    // its sandbox; one measurement took two hours and timed out the loop.
    const started = Date.now();
    const summary = await runTaskSuite(
      [
        {
          id: 'slow',
          goal: 'take too long',
          steps: () => [callTool('bash', { command: 'sleep 3' }), done()],
          acceptance: { toolResults: [{ tool: 'bash', outputContains: ['never'] }] },
        },
      ],
      { timeBudgetMs: 300 }
    );

    expect(Date.now() - started).toBeLessThan(2500);
    expect(summary.succeeded).toBe(0);
    expect(summary.results[0]).toMatchObject({ id: 'slow', passed: false, verified: false });
    expect(summary.results[0]?.reason).toMatch(/time budget exceeded/);
  });

  it('gives a task five minutes by default', () => {
    expect(TASK_TIME_BUDGET_MS).toBe(5 * 60_000);
  });
});
