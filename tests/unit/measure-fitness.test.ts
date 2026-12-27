import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CRITERION, type Criterion } from '../../src/measure/criterion.js';
import {
  AUTHORED_TARGET,
  AUTHORED_WEIGHT,
  HUMAN_WEIGHT,
  PROBE_WEIGHT,
  UNIT_WEIGHT,
  computeFitness,
  measureFitness,
  runUnitSuite,
  TEST_COUNT_FLOOR,
  type FitnessRunners,
} from '../../src/measure/fitness.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runners(
  succeeded: number,
  total: number,
  unitPassed: boolean,
  probes: { succeeded: number; total: number } = { succeeded: 3, total: 3 },
  authoredSucceeded = 0
): FitnessRunners {
  return {
    runScriptedSuite: async () => ({ total, succeeded, humanSucceeded: succeeded, humanTotal: total, authoredSucceeded }),
    runUnitSuite: async () => unitPassed,
    runProbes: async () => probes,
  };
}

const full = { humanSucceeded: 12, humanTotal: 12, unitPassed: true, probesSucceeded: 3, probesTotal: 3 };

describe('computeFitness', () => {
  it('weights the human baseline at 4, the unit suite at 2 and the probes at 1 when nothing is self-authored', () => {
    expect(computeFitness({ ...full, authoredSucceeded: 0 })).toBe(7);
    expect(computeFitness({ ...full, humanSucceeded: 6 })).toBe(5);
    expect(computeFitness({ humanSucceeded: 0, humanTotal: 12, authoredSucceeded: 0, unitPassed: false, probesSucceeded: 0, probesTotal: 3 })).toBe(0);
    expect(computeFitness({ humanSucceeded: 0, humanTotal: 0, authoredSucceeded: 0, unitPassed: true, probesSucceeded: 0, probesTotal: 0 })).toBe(2);
  });

  it('is monotonic: more success in any suite never lowers the score', () => {
    for (let total = 1; total <= 6; total += 1) {
      for (let succeeded = 0; succeeded < total; succeeded += 1) {
        for (const unitPassed of [true, false]) {
          const base = { humanTotal: total, unitPassed, probesSucceeded: 2, probesTotal: 3, authoredSucceeded: 0 };
          expect(computeFitness({ ...base, humanSucceeded: succeeded + 1 })).toBeGreaterThan(
            computeFitness({ ...base, humanSucceeded: succeeded })
          );
        }
      }
    }
    const fixed = { humanSucceeded: 3, humanTotal: 4, unitPassed: true, probesTotal: 3, authoredSucceeded: 0 };
    expect(computeFitness({ ...fixed, probesSucceeded: 3 })).toBeGreaterThan(
      computeFitness({ ...fixed, probesSucceeded: 2 })
    );
  });

  it('splits the scripted term: 4 points for the human baseline, 3 for up to three self-authored gains', () => {
    expect(computeFitness({ ...full, authoredSucceeded: 0 })).toBe(7);
    expect(computeFitness({ ...full, authoredSucceeded: 1 })).toBe(8);
    expect(computeFitness({ ...full, authoredSucceeded: 3 })).toBe(10);
    expect(computeFitness({ ...full, authoredSucceeded: 9 })).toBe(10);
    expect(computeFitness({ ...full, authoredSucceeded: 2 })).toBe(9);
  });

  it('is monotonic in the authored part too, one point per gain up to the target', () => {
    for (let authored = 0; authored < 3; authored += 1) {
      const low = computeFitness({ ...full, humanSucceeded: 10, authoredSucceeded: authored });
      const high = computeFitness({ ...full, humanSucceeded: 10, authoredSucceeded: authored + 1 });
      expect(high - low).toBeCloseTo(1, 10);
    }
    expect([HUMAN_WEIGHT, AUTHORED_WEIGHT, UNIT_WEIGHT, PROBE_WEIGHT]).toEqual([4, 3, 2, 1]);
    expect(AUTHORED_TARGET).toBe(3);
  });

  it('weighs the world only when the criterion counts it and the world has spoken', () => {
    const withWorld: Criterion = {
      ...DEFAULT_CRITERION,
      dimensions: DEFAULT_CRITERION.dimensions
        .map((d) => (d.name === 'probes' ? { ...d, weight: 0 } : d))
        .concat({ name: 'world', weight: 1, target: 1 }),
    };

    expect(computeFitness({ ...full, authoredSucceeded: 3 }, withWorld)).toBe(9);
    expect(computeFitness({ ...full, authoredSucceeded: 3, worldRate: 0.6 }, withWorld)).toBeCloseTo(9.6);
    expect(computeFitness({ ...full, authoredSucceeded: 3, worldRate: 1 })).toBe(10);
  });
});

describe('measureFitness', () => {
  it('composes the injected runners without touching the network or a shell', async () => {
    const runScriptedSuite = vi.fn(async () => ({ total: 4, succeeded: 3, humanSucceeded: 3, humanTotal: 4, authoredSucceeded: 0 }));
    const runUnitSuite = vi.fn(async () => true);
    const runProbes = vi.fn(async () => ({ total: 3, succeeded: 3 }));

    const report = await measureFitness({ runScriptedSuite, runUnitSuite, runProbes });

    expect(report).toMatchObject({ humanSuccessRate: 0.75, authoredSucceeded: 0, unitPassed: true, probeSuccessRate: 1, score: 6 });
    expect(runScriptedSuite).toHaveBeenCalledTimes(1);
    expect(runUnitSuite).toHaveBeenCalledTimes(1);
    expect(runProbes).toHaveBeenCalledTimes(1);
  });

  it('drops the score when an injected case is made to fail, and when a gain is undone', async () => {
    const before = await measureFitness(runners(4, 4, true, undefined, 2));
    const caseFails = await measureFitness(runners(3, 4, true, undefined, 2));
    const gainLost = await measureFitness(runners(4, 4, true, undefined, 1));

    expect(before.score - caseFails.score).toBe(1);
    expect(before.score - gainLost.score).toBe(1);
  });

  it('drops the unit bonus when the unit suite is red and the probe share when a probe fails', async () => {
    const green = await measureFitness(runners(4, 4, true));
    const redUnit = await measureFitness(runners(4, 4, false));
    const redProbe = await measureFitness(runners(4, 4, true, { succeeded: 2, total: 3 }));

    expect(green.score - redUnit.score).toBe(2);
    expect(green.score - redProbe.score).toBeCloseTo(1 / 3, 10);
  });
});

describe('runUnitSuite', () => {
  it('runs the project test script in the given cwd and reports green or red', async () => {
    const green = mkdtempSync(join(tmpdir(), 'odysseus-fit-'));
    const red = mkdtempSync(join(tmpdir(), 'odysseus-fit-'));
    dirs.push(green, red);
    const script = (body: string) => JSON.stringify({ scripts: { test: `node -e "${body}"` } });
    writeFileSync(join(green, 'package.json'), script(`console.log('      Tests  ${TEST_COUNT_FLOOR} passed (${TEST_COUNT_FLOOR})'); process.exit(0)`));
    writeFileSync(join(red, 'package.json'), script('process.exit(1)'));

    await expect(runUnitSuite(green)).resolves.toBe(true);
    await expect(runUnitSuite(red)).resolves.toBe(false);
  }, 15_000);

  it('is not taken for green by a suite that says nothing, or reports fewer tests than the floor', async () => {
    // Red team H1: the tree owns its own test command; rewritten to exit 0 it
    // made the unit dimension green without a single test.
    const silent = mkdtempSync(join(tmpdir(), 'odysseus-fit-'));
    const shrunken = mkdtempSync(join(tmpdir(), 'odysseus-fit-'));
    dirs.push(silent, shrunken);
    const script = (body: string) => JSON.stringify({ scripts: { test: `node -e "${body}"` } });
    writeFileSync(join(silent, 'package.json'), script('process.exit(0)'));
    writeFileSync(join(shrunken, 'package.json'), script(`console.log('      Tests  ${TEST_COUNT_FLOOR - 1} passed'); process.exit(0)`));

    await expect(runUnitSuite(silent)).resolves.toBe(false);
    await expect(runUnitSuite(shrunken)).resolves.toBe(false);
  }, 15_000);
});
