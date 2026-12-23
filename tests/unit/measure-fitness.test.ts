import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeFitness,
  measureFitness,
  runUnitSuite,
  SCRIPTED_WEIGHT,
  UNIT_WEIGHT,
  type FitnessRunners,
} from '../../src/measure/fitness.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runners(succeeded: number, total: number, unitPassed: boolean): FitnessRunners {
  return {
    runScriptedSuite: async () => ({ total, succeeded, successRate: total > 0 ? succeeded / total : 0 }),
    runUnitSuite: async () => unitPassed,
  };
}

describe('computeFitness', () => {
  it('weights scripted success at 8 and the unit suite at 2, for a 0-10 score', () => {
    expect(computeFitness({ succeeded: 3, total: 4, unitPassed: true })).toBe(8);
    expect(computeFitness({ succeeded: 4, total: 4, unitPassed: true })).toBe(10);
    expect(computeFitness({ succeeded: 0, total: 5, unitPassed: false })).toBe(0);
    expect(computeFitness({ succeeded: 2, total: 5, unitPassed: true })).toBe(5.2);
  });

  it('counts an empty suite as zero success, not as perfect', () => {
    expect(computeFitness({ succeeded: 0, total: 0, unitPassed: true })).toBe(2);
  });

  it('is monotonic: more scripted success never lowers the score', () => {
    for (let total = 1; total <= 8; total += 1) {
      for (let succeeded = 0; succeeded < total; succeeded += 1) {
        for (const unitPassed of [true, false]) {
          const low = computeFitness({ succeeded, total, unitPassed });
          const high = computeFitness({ succeeded: succeeded + 1, total, unitPassed });
          expect(high).toBeGreaterThan(low);
        }
      }
    }
  });

  it('exposes its weights as the constants the score uses', () => {
    expect(SCRIPTED_WEIGHT).toBe(8);
    expect(UNIT_WEIGHT).toBe(2);
  });
});

describe('measureFitness', () => {
  it('composes the injected runners without touching the network or a shell', async () => {
    const runScriptedSuite = vi.fn(async () => ({ total: 4, succeeded: 3, successRate: 0.75 }));
    const runUnitSuite = vi.fn(async () => true);

    const report = await measureFitness({ runScriptedSuite, runUnitSuite });

    expect(report).toEqual({ scriptedSuccessRate: 0.75, unitPassed: true, score: 8 });
    expect(runScriptedSuite).toHaveBeenCalledTimes(1);
    expect(runUnitSuite).toHaveBeenCalledTimes(1);
  });

  it('drops the score when an injected case is made to fail', async () => {
    const before = await measureFitness(runners(4, 4, true));
    const after = await measureFitness(runners(3, 4, true));

    expect(before.score - after.score).toBe(2);
  });

  it('drops the unit bonus when the unit suite is red', async () => {
    const green = await measureFitness(runners(4, 4, true));
    const red = await measureFitness(runners(4, 4, false));

    expect(green.score - red.score).toBe(2);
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
