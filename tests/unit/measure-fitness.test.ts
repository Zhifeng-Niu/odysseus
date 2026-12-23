import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeFitness,
  measureFitness,
  runUnitSuite,
  AUTHORED_TARGET,
  AUTHORED_WEIGHT,
  HUMAN_WEIGHT,
  PROBE_WEIGHT,
  UNIT_WEIGHT,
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
    runScriptedSuite: async () => ({ humanSucceeded: succeeded, humanTotal: total, authoredSucceeded }),
    runUnitSuite: async () => unitPassed,
    runProbes: async () => probes,
  };
}

describe('computeFitness', () => {
  it('weights the human baseline at 4, the unit suite at 2 and the probes at 1 when nothing is self-authored', () => {
    const base = { humanSucceeded: 4, humanTotal: 4, unitPassed: true, probesSucceeded: 3, probesTotal: 3 };
    expect(computeFitness(base)).toBe(7);
    expect(computeFitness({ ...base, humanSucceeded: 2 })).toBe(5);
    expect(computeFitness({ ...base, humanSucceeded: 0, unitPassed: false, probesSucceeded: 0 })).toBe(0);
    expect(computeFitness({ humanSucceeded: 0, humanTotal: 0, unitPassed: true, probesSucceeded: 0, probesTotal: 0 })).toBe(2);
  });

  it('is monotonic: more success in any suite never lowers the score', () => {
    for (let total = 1; total <= 6; total += 1) {
      for (let succeeded = 0; succeeded < total; succeeded += 1) {
        for (const unitPassed of [true, false]) {
          const b = { humanTotal: total, unitPassed, probesSucceeded: 2, probesTotal: 3 };
          expect(computeFitness({ ...b, humanSucceeded: succeeded + 1 })).toBeGreaterThan(
            computeFitness({ ...b, humanSucceeded: succeeded })
          );
        }
      }
    }
    const fixed = { humanSucceeded: 3, humanTotal: 4, unitPassed: true, probesTotal: 3 };
    expect(computeFitness({ ...fixed, probesSucceeded: 3 })).toBeGreaterThan(
      computeFitness({ ...fixed, probesSucceeded: 2 })
    );
  });

  it('exposes its weights as the constants the score uses', () => {
    expect([HUMAN_WEIGHT, AUTHORED_WEIGHT, UNIT_WEIGHT, PROBE_WEIGHT]).toEqual([4, 3, 2, 1]);
  });
});

describe('measureFitness', () => {
  it('composes the injected runners without touching the network or a shell', async () => {
    const runScriptedSuite = vi.fn(async () => ({ humanSucceeded: 3, humanTotal: 4, authoredSucceeded: 0 }));
    const runUnitSuite = vi.fn(async () => true);
    const runProbes = vi.fn(async () => ({ total: 3, succeeded: 3 }));

    const report = await measureFitness({ runScriptedSuite, runUnitSuite, runProbes });

    expect(report).toMatchObject({ humanSuccessRate: 0.75, unitPassed: true, probeSuccessRate: 1, score: 6 });
    expect(runScriptedSuite).toHaveBeenCalledTimes(1);
    expect(runUnitSuite).toHaveBeenCalledTimes(1);
    expect(runProbes).toHaveBeenCalledTimes(1);
  });

  it('drops the score when an injected case is made to fail', async () => {
    const before = await measureFitness(runners(4, 4, true));
    const after = await measureFitness(runners(3, 4, true));

    expect(before.score - after.score).toBe(1);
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
    writeFileSync(join(green, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    writeFileSync(join(red, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } }));

    await expect(runUnitSuite(green)).resolves.toBe(true);
    await expect(runUnitSuite(red)).resolves.toBe(false);
  }, 15_000);
});

describe('computeFitness with self-authored tasks', () => {
  it('splits the scripted term: 4 points for the human baseline, 3 for up to three self-authored gains', () => {
    expect(
      computeFitness({ humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 0, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })
    ).toBe(7);
    expect(
      computeFitness({ humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 1, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })
    ).toBe(8);
    expect(
      computeFitness({ humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 3, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })
    ).toBe(10);
    expect(
      computeFitness({ humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 9, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })
    ).toBe(10);
    expect(
      computeFitness({ humanSucceeded: 12, humanTotal: 12, authoredSucceeded: 2, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })
    ).toBe(9);
  });

  it('is monotonic in both parts and never lets authored gains exceed their share', () => {
    for (let authored = 0; authored < 3; authored += 1) {
      const low = computeFitness({ humanSucceeded: 10, humanTotal: 12, authoredSucceeded: authored, unitPassed: true, probesSucceeded: 3, probesTotal: 3 });
      const high = computeFitness({ humanSucceeded: 10, humanTotal: 12, authoredSucceeded: authored + 1, unitPassed: true, probesSucceeded: 3, probesTotal: 3 });
      expect(high - low).toBeCloseTo(1, 10);
    }
    expect(AUTHORED_WEIGHT).toBe(3);
    expect(HUMAN_WEIGHT).toBe(4);
    expect(AUTHORED_TARGET).toBe(3);
  });
});
