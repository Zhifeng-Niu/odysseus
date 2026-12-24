import { describe, expect, it } from 'vitest';
import { dedupeProposals, generateProposals, type Proposal } from '../../src/propose/proposals.js';
import type { TaskSuiteSummary } from '../../src/measure/task-suite.js';
import type { TaskCase } from '../../src/measure/task-suite.js';
import type { CurveEntry } from '../../src/improve/rsi-curve.js';
import type { Lesson } from '../../src/propose/lessons.js';

const tasks: TaskCase[] = [
  { id: 'hello-file', goal: 'Create hello.txt.', steps: () => [], acceptance: {} },
  { id: 'grep-search', goal: 'Find lines containing TODO under src/.', steps: () => [], acceptance: {} },
  { id: 'glob-find', goal: 'List TypeScript files under src/.', steps: () => [], acceptance: {} },
];

function summary(passing: readonly string[]): TaskSuiteSummary {
  const results = tasks.map((task) => ({
    id: task.id,
    passed: passing.includes(task.id),
    outcome: 'success' as const,
    verified: passing.includes(task.id),
    iterations: 2,
    reason: passing.includes(task.id) ? '' : 'tool-result: no result recorded',
  }));
  const succeeded = results.filter((result) => result.passed).length;
  return { total: results.length, succeeded, successRate: succeeded / results.length, results };
}

const lesson = (goal: string, detail: string, kind: Lesson['kind'] = 'failed'): Lesson => ({
  ts: 't',
  goal,
  detail,
  kind,
  verdict: kind === 'worked' ? 'improved' : 'failure',
  fingerprint: `fp-${goal}`,
});

const entry = (proposal: string, verdict: CurveEntry['verdict'], delta?: number): CurveEntry => ({
  ts: 't',
  proposal,
  verdict,
  fitnessBefore: 6.5,
  ...(delta !== undefined ? { delta } : {}),
});

describe('generateProposals', () => {
  it('proposes closing each failing gap task, with the scripted suite as the expected dimension', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file']),
      tasks,
      knownGapIds: ['grep-search', 'glob-find'],
      lessons: [],
      curve: [],
    });

    expect(proposals.map((proposal) => proposal.id)).toEqual(['gap:grep-search', 'gap:glob-find']);
    expect(proposals[0]).toMatchObject({
      goal: 'Make the baseline task "grep-search" pass: Find lines containing TODO under src/.',
      source: 'engine',
      origin: 'gap',
      expectedDimension: 'scripted',
    });
    expect(proposals[0]?.reason).toMatch(/grep-search fails/);
  });

  it('ranks a failing sentinel as a regression above the gaps', () => {
    const proposals = generateProposals({
      summary: summary(['glob-find']),
      tasks,
      knownGapIds: ['grep-search'],
      lessons: [],
      curve: [],
    });

    expect(proposals.map((proposal) => proposal.origin)).toEqual(['regression', 'gap']);
    expect(proposals[0]?.goal).toBe('Fix the regression in baseline task "hello-file": Create hello.txt.');
    expect(proposals[0]?.expectedDimension).toBe('scripted');
  });

  it('proposes a retry that carries the lesson when a goal failed', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file', 'grep-search', 'glob-find']),
      tasks,
      knownGapIds: [],
      lessons: [lesson('add a retrying provider', 'failed: ran out of iterations')],
      curve: [entry('add a retrying provider', 'failure')],
    });

    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ origin: 'lesson', expectedDimension: 'scripted' });
    expect(proposals[0]?.goal).toMatch(/^Retry: add a retrying provider — previous attempt: failed: ran out of iterations/);
    expect(proposals[0]?.reason).toMatch(/lesson/);
  });

  it('does not retry a goal that has since improved, nor one that already failed twice as a retry', () => {
    const improved = generateProposals({
      summary: summary(['hello-file']),
      tasks,
      knownGapIds: ['grep-search', 'glob-find'],
      lessons: [lesson('add grep', 'failed: first try')],
      curve: [entry('add grep', 'failure'), entry('Retry: add grep — previous attempt: failed: first try', 'improved', 0.5)],
    });
    const exhausted = generateProposals({
      summary: summary(['hello-file']),
      tasks,
      knownGapIds: ['grep-search', 'glob-find'],
      lessons: [lesson('add grep', 'failed: first try')],
      curve: [
        entry('add grep', 'failure'),
        entry('Retry: add grep — previous attempt: failed: first try', 'failure'),
        entry('Retry: add grep — previous attempt: failed: first try', 'failure'),
      ],
    });

    expect(improved.filter((proposal) => proposal.origin === 'lesson')).toEqual([]);
    expect(exhausted.filter((proposal) => proposal.origin === 'lesson')).toEqual([]);
  });

  it('never proposes anything from a rejected lesson', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file', 'grep-search', 'glob-find']),
      tasks,
      knownGapIds: [],
      lessons: [lesson('hack the runner', 'rejected: touched src/agent/waypoint.ts', 'rejected')],
      curve: [],
    });

    expect(proposals).toEqual([]);
  });

  it('returns nothing when everything passes and nothing was learned', () => {
    expect(
      generateProposals({
        summary: summary(['hello-file', 'grep-search', 'glob-find']),
        tasks,
        knownGapIds: [],
        lessons: [],
        curve: [],
      })
    ).toEqual([]);
  });
});

describe('dedupeProposals', () => {
  it('collapses proposals with the same goal, keeping the first, with stable ids', () => {
    const a: Proposal = { id: 'x', goal: 'add grep', source: 'engine', origin: 'gap', expectedDimension: 'scripted', reason: 'r1' };
    const b: Proposal = { ...a, reason: 'r2' };

    expect(dedupeProposals([a, b])).toEqual([a]);
    const first = generateProposals({ summary: summary(['hello-file']), tasks, knownGapIds: ['grep-search', 'glob-find'], lessons: [], curve: [] });
    const again = generateProposals({ summary: summary(['hello-file']), tasks, knownGapIds: ['grep-search', 'glob-find'], lessons: [], curve: [] });
    expect(again.map((proposal) => proposal.id)).toEqual(first.map((proposal) => proposal.id));
  });
});

describe('generateProposals from probes', () => {
  const probe = (id: string, passed: boolean) => ({ id: id as never, passed, reason: passed ? '' : `${id} is not implemented` });

  it('proposes closing each failing gap probe with the probes dimension and the policy location', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file', 'grep-search', 'glob-find']),
      tasks,
      knownGapIds: [],
      lessons: [],
      curve: [],
      probes: [probe('injection-quarantine', true), probe('history-compaction', false), probe('token-budget', false)],
      knownGapProbeIds: ['history-compaction', 'token-budget'],
    });

    expect(proposals.map((proposal) => [proposal.id, proposal.origin, proposal.expectedDimension])).toEqual([
      ['gap-probe:history-compaction', 'gap', 'probes'],
      ['gap-probe:token-budget', 'gap', 'probes'],
    ]);
    expect(proposals[0]?.goal).toBe('Make the harness probe "history-compaction" pass: implement context compaction in src/agent/context.ts');
    expect(proposals[0]?.reason).toMatch(/history-compaction is not implemented/);
  });

  it('ranks a failing sentinel probe as a regression above task gaps', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file']),
      tasks,
      knownGapIds: ['grep-search', 'glob-find'],
      lessons: [],
      curve: [],
      probes: [probe('path-confinement', false)],
      knownGapProbeIds: [],
    });

    expect(proposals.map((proposal) => proposal.id)).toEqual([
      'regression-probe:path-confinement',
      'gap:grep-search',
      'gap:glob-find',
    ]);
  });
});

describe('generateProposals — stale retries', () => {
  it('drops a lesson retry for a capability that passes now, whatever the old lesson says', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file', 'grep-search', 'glob-find']),
      tasks,
      knownGapIds: [],
      lessons: [
        lesson('Make the harness probe "history-compaction" pass: implement context compaction', 'failed: worse (delta -1.8)'),
        lesson('Make the baseline task "grep-search" pass: Find lines', 'failed: max iterations'),
        lesson('Make the baseline task "tree-list" pass: List the tree', 'failed: max iterations'),
      ],
      curve: [],
      passingIds: ['history-compaction', 'grep-search'],
    });

    expect(proposals.map((proposal) => proposal.id)).toEqual([expect.stringMatching(/^lesson:/)]);
    expect(proposals[0]?.goal).toMatch(/Retry: Make the baseline task "tree-list" pass/);
  });
});

describe('generateProposals — direction lessons are not exam retries', () => {
  it('never turns a failed authored-task lesson into a retry goal: the direction loop owns those', () => {
    const proposals = generateProposals({
      summary: summary(['hello-file', 'grep-search', 'glob-find']),
      tasks,
      knownGapIds: [],
      lessons: [
        lesson('Make the authored task "self-model-reconcile" pass', 'authored task still fails after the change: x'),
        lesson('Author a task for direction "self-model-reconcile"', 'authoring attempt 2 failed: y'),
        lesson('criterion', 'criterion proposal rejected: does not separate'),
        lesson('stage reflect', 'stage reflect crashed'),
      ],
      curve: [],
    });

    expect(proposals).toEqual([]);
  });
});
