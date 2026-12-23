import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeFitness,
  measureFitness,
  runUnitSuite,
  PROBE_WEIGHT,
  SCRIPTED_WEIGHT,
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
  probes: { succeeded: number; total: number } = { succeeded: 3, total: 3 }
): FitnessRunners {
  return {
    runScriptedSuite: async () => ({ total, succeeded }),
    runUnitSuite: async () => unitPassed,
    runProbes: async () => probes,
  };
}

describe('computeFitness', () => {
  it('weights scripted success at 7, the unit suite at 2 and the probes at 1, for a 0-10 score', () => {
    expect(computeFitness({ succeeded: 4, total: 4, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })).toBe(10);
    expect(computeFitness({ succeeded: 0, total: 5, unitPassed: false, probesSucceeded: 0, probesTotal: 3 })).toBe(0);
    expect(computeFitness({ succeeded: 2, total: 4, unitPassed: true, probesSucceeded: 3, probesTotal: 3 })).toBe(6.5);
    expect(computeFitness({ succeeded: 2, total: 4, unitPassed: true, probesSucceeded: 0, probesTotal: 3 })).toBe(5.5);
  });

  it('counts empty suites as zero success, not as perfect', () => {
    expect(computeFitness({ succeeded: 0, total: 0, unitPassed: true, probesSucceeded: 0, probesTotal: 0 })).toBe(2);
  });

  it('is monotonic: more success in any suite never lowers the score', () => {
    for (let total = 1; total <= 6; total += 1) {
      for (let succeeded = 0; succeeded < total; succeeded += 1) {
        for (const unitPassed of [true, false]) {
          const base = { total, unitPassed, probesSucceeded: 2, probesTotal: 3 };
          expect(computeFitness({ ...base, succeeded: succeeded + 1 })).toBeGreaterThan(
            computeFitness({ ...base, succeeded })
          );
        }
      }
    }
    const fixed = { succeeded: 3, total: 4, unitPassed: true, probesTotal: 3 };
    expect(computeFitness({ ...fixed, probesSucceeded: 3 })).toBeGreaterThan(
      computeFitness({ ...fixed, probesSucceeded: 2 })
    );
  });

  it('exposes its weights as the constants the score uses', () => {
    expect([SCRIPTED_WEIGHT, UNIT_WEIGHT, PROBE_WEIGHT]).toEqual([7, 2, 1]);
  });
});

describe('measureFitness', () => {
  it('composes the injected runners without touching the network or a shell', async () => {
    const runScriptedSuite = vi.fn(async () => ({ total: 4, succeeded: 3 }));
    const runUnitSuite = vi.fn(async () => true);
    const runProbes = vi.fn(async () => ({ total: 3, succeeded: 3 }));

    const report = await measureFitness({ runScriptedSuite, runUnitSuite, runProbes });

    expect(report).toEqual({ scriptedSuccessRate: 0.75, unitPassed: true, probeSuccessRate: 1, score: 8.25 });
    expect(runScriptedSuite).toHaveBeenCalledTimes(1);
    expect(runUnitSuite).toHaveBeenCalledTimes(1);
    expect(runProbes).toHaveBeenCalledTimes(1);
  });

  it('drops the score when an injected case is made to fail', async () => {
    const before = await measureFitness(runners(4, 4, true));
    const after = await measureFitness(runners(3, 4, true));

    expect(before.score - after.score).toBe(1.75);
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
