import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  confirmDue,
  firstGainParent,
  pendingOrApplied,
  queueProposals,
  readHistory,
  saturationProposal,
  type SlowLoopDeps,
} from '../../src/improve/slow-loop.js';
import { DEFAULT_CRITERION, type Criterion } from '../../src/measure/criterion.js';
import type { FitnessMeasurement } from '../../src/measure/fitness-script.js';
import { execFileSync } from 'node:child_process';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function measurement(score: number, authored: number): FitnessMeasurement {
  return {
    score,
    humanSuccessRate: 1,
    authoredSucceeded: authored,
    unitPassed: true,
    probeSuccessRate: 1,
    authoredIds: [],
    summary: { total: 3, succeeded: 3, successRate: 1, results: [] },
  };
}

describe('saturationProposal', () => {
  it('proposes raising the countable dimension by one when the criterion is saturated', () => {
    const proposal = saturationProposal(DEFAULT_CRITERION, measurement(10, 3), 3);

    expect(proposal).toEqual([
      {
        dimension: 'authored',
        target: 4,
        reason: 'saturation: every dimension is at its target, so the criterion can no longer tell better from the same',
        evidence: 'score 10.000 for 3 consecutive cycles; authored gains 3 of target 3',
      },
    ]);
  });

  it('proposes nothing before the criterion is saturated, or when the countable dimension has no headroom to describe', () => {
    expect(saturationProposal(DEFAULT_CRITERION, measurement(10, 3), 2)).toBeNull();
    expect(saturationProposal(DEFAULT_CRITERION, measurement(9.5, 3), 3)).toBeNull();
  });
});

describe('confirmDue on a saturated criterion', () => {
  it('applies the raised target after confirmation because it separates: the former self had fewer gains', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-slow-'));
    dirs.push(scratch);
    const cwd = makeRepo();
    dirs.push(cwd);
    const deps = depsFor(cwd, scratch, { now: 9.25, former: 8 });
    await queueProposals(deps, saturationProposal(DEFAULT_CRITERION, measurement(10, 3), 3)!, {
      cycle: 3,
      baseRef: 'HEAD',
      generation: 1,
    });

    const confirmed = await confirmDue(deps, { cycle: 6, current: DEFAULT_CRITERION, readings: { authored: 3, human: 1, unit: 1, probes: 1 } });

    expect(confirmed.changed).toBe(true);
    expect(confirmed.criterion.generation).toBe(2);
    expect(confirmed.criterion.dimensions.find((d) => d.name === 'authored')?.target).toBe(4);
    expect(JSON.parse(readFileSync(join(cwd, 'src/measure/criterion.json'), 'utf8')).generation).toBe(2);
    expect(execFileSync('git', ['log', '--pretty=%s'], { cwd, encoding: 'utf8' })).toContain('criterion: generation 2');
    expect((await readHistory(deps.historyPath)).map((entry) => entry.status)).toEqual(['proposed', 'applied']);

    // Seen live: the applied record carried the confirmation cycle, so the
    // original proposal never looked settled and was applied again as a
    // spurious next generation. One proposal settles exactly once.
    const again = await confirmDue(deps, { cycle: 9, current: confirmed.criterion, readings: { authored: 3, human: 1, unit: 1, probes: 1 } });
    expect(again.changed).toBe(false);
    expect(again.criterion.generation).toBe(2);
    expect((await readHistory(deps.historyPath)).map((entry) => entry.status)).toEqual(['proposed', 'applied']);
  });

  it('applies a weight move that sharpens: the former self falls further behind under it than under the current criterion', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-slow-'));
    dirs.push(scratch);
    const cwd = makeRepo();
    dirs.push(cwd);
    // Now: human 1.0, one gain. Former self: human 0.5, no gain. Moving weight toward
    // the human baseline (5/3/1/1) widens the gap: 3.5 under the candidate, 3 under 4/3/2/1.
    const deps: SlowLoopDeps = {
      ...depsFor(cwd, scratch, { now: 8, former: 7 }),
      measure: async () => measurement(8, 1),
      // args carry --criterion <file> for the candidate; empty for the current criterion.
      measureAt: async (_ref: string, args: readonly string[]) => (args.length === 0 ? measurement(5, 0) : measurement(4.5, 0)),
    };
    await queueProposals(deps, [{ dimension: 'human', weight: 5, reason: 'the baseline is where losses concentrate', evidence: 'curve' }, { dimension: 'unit', weight: 1, reason: 'green throughout', evidence: 'curve' }], { cycle: 1, baseRef: 'HEAD', generation: 1 });

    const confirmed = await confirmDue(deps, { cycle: 4, current: DEFAULT_CRITERION, readings: { human: 1, authored: 1, unit: 1, probes: 1 } });

    expect(confirmed.changed).toBe(true);
    expect(confirmed.criterion.dimensions.find((d) => d.name === 'human')?.weight).toBe(5);
  });

  it('refuses a weight move that leaves no room: the current self already saturates the candidate', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-slow-'));
    dirs.push(scratch);
    const cwd = makeRepo();
    dirs.push(cwd);
    // Everything at its target now; the former self one gain behind — the move separates,
    // but the current self scores a flat 10 under the candidate, so nothing has room to grow.
    const deps: SlowLoopDeps = {
      ...depsFor(cwd, scratch, { now: 10, former: 9 }),
      measure: async (args) => measurement(10, 3),
      measureAt: async (_ref: string, args: readonly string[]) => (args.length === 0 ? measurement(9, 2) : measurement(9, 2)),
    };
    await queueProposals(deps, [{ dimension: 'human', weight: 5, reason: 'baseline is binding', evidence: 'curve' }, { dimension: 'unit', weight: 1, reason: 'green', evidence: 'curve' }], { cycle: 1, baseRef: 'HEAD', generation: 1 });

    const confirmed = await confirmDue(deps, { cycle: 4, current: DEFAULT_CRITERION, readings: { human: 1, authored: 3, unit: 1, probes: 1 } });

    expect(confirmed.changed).toBe(false);
    expect((await readHistory(deps.historyPath)).at(-1)).toMatchObject({ status: 'rejected' });
    expect((await readHistory(deps.historyPath)).at(-1)?.reason).toMatch(/no room/);
  });

  it('still refuses a weight-only move at saturation: everything is at its target under any weights', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-slow-'));
    dirs.push(scratch);
    const cwd = makeRepo();
    dirs.push(cwd);
    const deps = depsFor(cwd, scratch, { now: 10, former: 10 });
    await queueProposals(
      deps,
      [
        { dimension: 'unit', weight: 3, reason: 'green throughout', evidence: 'curve' },
        { dimension: 'human', weight: 3, reason: 'less informative now', evidence: 'curve' },
      ],
      { cycle: 4, baseRef: 'HEAD', generation: 1 }
    );

    const confirmed = await confirmDue(deps, { cycle: 7, current: DEFAULT_CRITERION, readings: { authored: 3, human: 1, unit: 1, probes: 1 } });

    expect(confirmed.changed).toBe(false);
    const history = await readHistory(deps.historyPath);
    expect(history[1]).toMatchObject({ status: 'rejected' });
    expect(history[1]?.reason).toMatch(/does not separate/);
  });
});

function depsFor(cwd: string, scratch: string, scores: { now: number; former: number }): SlowLoopDeps {
  return {
    cwd,
    historyPath: join(scratch, 'criterion-history.jsonl'),
    criterionPath: join(cwd, 'src/measure/criterion.json'),
    measure: async () => measurement(scores.now, 3),
    measureAt: async () => measurement(scores.former, 2),
    lesson: async () => undefined,
    confirmationCycles: 3,
  };
}

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'odysseus-slow-repo-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'src/measure'), { recursive: true });
  writeCriterion(dir, DEFAULT_CRITERION);
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  return dir;
}

function writeCriterion(dir: string, criterion: Criterion): void {
  
  writeFileSync(join(dir, 'src/measure/criterion.json'), `${JSON.stringify(criterion, null, 2)}\n`);
}



describe('firstGainParent', () => {
  it('names the tree before the first kept self-authored gain: the former self a target rise must beat', () => {
    const curve = [
      { ts: 'a', proposal: 'p', verdict: 'failure' as const, fitnessBefore: 7 },
      { ts: 'b', proposal: 'q', verdict: 'improved' as const, fitnessBefore: 7, delta: 1, origin: 'exam' as const, commit: 'e1' },
      { ts: 'c', proposal: 'r', verdict: 'improved' as const, fitnessBefore: 8, delta: 1, origin: 'direction' as const, commit: 'd1' },
      { ts: 'd', proposal: 's', verdict: 'improved' as const, fitnessBefore: 9, delta: 1, origin: 'direction' as const, commit: 'd2' },
    ];
    expect(firstGainParent(curve)).toBe('d1');
    expect(firstGainParent(curve.slice(0, 2))).toBeNull();
  });
});

describe('pendingOrApplied', () => {
  const rise = [{ dimension: 'authored', target: 4, reason: 'saturation', evidence: 'x' }];

  it('is false once the only matching proposal was rejected, so the kernel may propose again on a new base', () => {
    const history = [
      { ts: '1', generation: 1, status: 'proposed', proposals: rise, cycle: 2, baseRef: 'a' },
      { ts: '2', generation: 1, status: 'rejected', proposals: rise, cycle: 2, baseRef: 'a', reason: 'does not separate' },
    ];
    expect(pendingOrApplied(history, rise)).toBe(false);
  });

  it('is true while a matching proposal is pending or has been applied', () => {
    const pending = [{ ts: '1', generation: 1, status: 'proposed', proposals: rise, cycle: 2, baseRef: 'a' }];
    const applied = [
      ...pending,
      { ts: '2', generation: 2, status: 'applied', proposals: rise, cycle: 5, baseRef: 'a', separation: { now: 9.25, former: 7 } },
    ];
    const other = [{ ts: '1', generation: 1, status: 'applied', proposals: [{ dimension: 'unit', weight: 1 }], cycle: 1, baseRef: 'a' }];
    expect(pendingOrApplied(pending, rise)).toBe(true);
    expect(pendingOrApplied(applied, rise)).toBe(true);
    expect(pendingOrApplied(other, rise)).toBe(false);
  });
});
