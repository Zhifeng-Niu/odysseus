import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CRITERION,
  loadCriterion,
  validateCriterion,
  applyWeightProposals,
  type Criterion,
  type WeightProposal,
} from '../../src/measure/criterion.js';
import { computeFitness } from '../../src/measure/fitness.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('criterion', () => {
  it('is a description whose weights must sum to ten, with unique named dimensions', () => {
    expect(validateCriterion(DEFAULT_CRITERION)).toMatchObject({ ok: true });
    expect(problems({ ...DEFAULT_CRITERION, dimensions: DEFAULT_CRITERION.dimensions.map((d, i) => (i === 0 ? { ...d, weight: 5 } : d)) })).toContainEqual(
      expect.stringMatching(/sum to 10/)
    );
    expect(problems({ ...DEFAULT_CRITERION, dimensions: [...DEFAULT_CRITERION.dimensions, { name: 'human', weight: 0, target: 1 }] })).toContainEqual(
      expect.stringMatching(/duplicate dimension/)
    );
    expect(problems({ ...DEFAULT_CRITERION, dimensions: [] })).toContainEqual(expect.stringMatching(/at least one/));
  });

  it('drives the score: the old constants are just the default criterion', async () => {
    const counts = { humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 2, unitPassed: true, probesSucceeded: 3, probesTotal: 3 };
    expect(await scoreWith(DEFAULT_CRITERION, counts)).toBe(4 + 2 + 2 + 1);
    const shifted = applyWeightProposals(
      DEFAULT_CRITERION,
      [
        { dimension: 'unit', weight: 1 },
        { dimension: 'authored', weight: 4, target: 4 },
      ],
      { authored: 3 }
    );
    expect(shifted.ok).toBe(true);
    if (shifted.ok) {
      expect(shifted.criterion.generation).toBe(2);
      expect(await scoreWith(shifted.criterion, counts)).toBe(4 + 2 + 1 + 1);
    }
  });

  it('loads from the repo, falls back to the default when absent or invalid, and can be overridden by a file', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'odysseus-crit-'));
    dirs.push(repo);
    await expect(loadCriterion(repo)).resolves.toMatchObject({ criterion: DEFAULT_CRITERION, fromDisk: false });
    mkdirSync(join(repo, 'src/measure'), { recursive: true });
    const custom: Criterion = applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'unit', weight: 1 }, { dimension: 'probes', weight: 2 }]).ok
      ? (applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'unit', weight: 1 }, { dimension: 'probes', weight: 2 }]) as { criterion: Criterion }).criterion
      : DEFAULT_CRITERION;
    writeFileSync(join(repo, 'src/measure/criterion.json'), JSON.stringify({ ...custom, version: 7 }));
    expect(await loadCriterion(repo)).toMatchObject({ criterion: DEFAULT_CRITERION, fromDisk: true, problems: [expect.stringMatching(/version/)] });
  });

  it('moves a weight at most one point per proposal and keeps the sum at ten', () => {
    const tooFar = applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'authored', weight: 5 }]);
    expect(tooFar.ok).toBe(false);
    if (!tooFar.ok) expect(tooFar.reason).toMatch(/at most 1/);
    const unbalanced = applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'authored', weight: 4 }]);
    expect(unbalanced.ok).toBe(false);
    if (!unbalanced.ok) expect(unbalanced.reason).toMatch(/sum to 10/);
    const unknown = applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'glory', weight: 1 }]);
    expect(unknown.ok).toBe(false);
  });

  it('lets a target rise only when the dimension already meets its current target', () => {
    const risen = applyWeightProposals(DEFAULT_CRITERION, [], { authored: 3 });
    expect(risen.ok).toBe(true);
    const premature = applyWeightProposals(DEFAULT_CRITERION, [{ dimension: 'authored', target: 5 }], { authored: 2 });
    expect(premature.ok).toBe(false);
    if (!premature.ok) expect(premature.reason).toMatch(/meets its current target/);
  });
});

describe('the world dimension', () => {
  it('counts real usage as a dimension: a weight move toward it is a move like any other', () => {
    const withWorld: Criterion = {
      ...DEFAULT_CRITERION,
      dimensions: [
        ...DEFAULT_CRITERION.dimensions.map((d) => (d.name === 'human' ? { ...d, weight: 3 } : d)),
        { name: 'world', weight: 1, target: 1 },
      ],
    };

    expect(validateCriterion(withWorld)).toEqual({ ok: true, criterion: withWorld });
    const moved = applyWeightProposals(withWorld, [
      { dimension: 'world', weight: 2 },
      { dimension: 'unit', weight: 1 },
    ]);
    expect(moved.ok && moved.criterion.dimensions.find((d) => d.name === 'world')?.weight).toBe(2);
  });
});

async function scoreWith(criterion: Criterion, counts: Parameters<typeof computeFitness>[0]): Promise<number> {
  return computeFitness(counts, criterion);
}

function problems(raw: unknown): string[] {
  const result = validateCriterion(raw);
  return result.ok ? [] : result.problems;
}
void (null as unknown as WeightProposal);
