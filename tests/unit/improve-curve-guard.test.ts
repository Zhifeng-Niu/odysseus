import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendCurveEntry, curveSummary, openCurve, readCurve, type CurveEntry } from '../../src/improve/rsi-curve.js';
import { CONTROL_PLANE_PATHS, guardControlPlane } from '../../src/improve/control-plane.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odysseus-curve-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(overrides: Partial<CurveEntry>): CurveEntry {
  return { ts: '2026-12-23T00:00:00.000Z', proposal: 'p', verdict: 'improved', fitnessBefore: 7.5, ...overrides };
}

const up = (delta: number): CurveEntry => entry({ fitnessAfter: 7.5 + delta, delta });

describe('rsi-curve', () => {
  it('appends entries as JSONL and reads them back in order', async () => {
    const path = join(dir, 'rsi-curve.jsonl');

    await appendCurveEntry(path, entry({ proposal: 'first', fitnessAfter: 8, delta: 0.5 }));
    await appendCurveEntry(path, entry({ proposal: 'second', delta: -0.25, verdict: 'worse' }));

    const curve = await readCurve(path);
    expect(curve.map((item) => item.proposal)).toEqual(['first', 'second']);
    expect(curve[1]).toMatchObject({ verdict: 'worse', delta: -0.25, fitnessBefore: 7.5 });
  });

  it('reads an empty curve when the file is missing and skips corrupt lines', async () => {
    expect(await readCurve(join(dir, 'none.jsonl'))).toEqual([]);

    // A hand-written file is a curve from an earlier run: opening it signs its lines.
    const path = join(dir, 'rsi-curve.jsonl');
    writeFileSync(path, 'garbage\n' + JSON.stringify(entry({ proposal: 'ok' })) + '\n');
    await openCurve(path);
    expect((await readCurve(path)).map((item) => item.proposal)).toEqual(['ok']);
  });

  it('summarizes verdict counts, net delta and the longest improving streak', () => {
    const summary = curveSummary([
      up(0.5),
      up(0.25),
      entry({ verdict: 'neutral', delta: 0 }),
      up(0.5),
      up(0.5),
      up(0.5),
      entry({ verdict: 'worse', delta: -1 }),
      entry({ verdict: 'control-plane-rejected' }),
      entry({ verdict: 'failure' }),
    ]);

    expect(summary).toEqual({
      cycles: 9,
      improved: 5,
      neutral: 1,
      worse: 1,
      rejected: 1,
      failed: 1,
      netDelta: 1.25,
      bestStreak: 3,
    });
  });

  it('keeps the first improving run in bestStreak when it is the longest', () => {
    const summary = curveSummary([
      up(0.5),
      up(0.5),
      up(0.5),
      up(0.5),
      up(0.5),
      entry({ verdict: 'worse', delta: -0.5 }),
      up(0.5),
    ]);

    expect(summary.bestStreak).toBe(5);
    expect(summary.cycles).toBe(7);
  });
});

describe('guardControlPlane', () => {
  it('blocks a diff that touches a protected path and names every violation', () => {
    const result = guardControlPlane(['src/tools/file.ts', 'src/improve/verify.ts', 'src/measure/fitness.ts']);

    expect(result.blocked).toBe(true);
    expect(result.violations).toEqual(['src/improve/verify.ts', 'src/measure/fitness.ts']);
  });

  it('protects the guard itself and build variants of protected files', () => {
    expect(guardControlPlane(['src/improve/control-plane.ts']).blocked).toBe(true);
    expect(guardControlPlane(['src/improve/verify.js.map']).violations).toEqual(['src/improve/verify.js.map']);
  });

  it('lets every capability change through', () => {
    const result = guardControlPlane(['src/tools/grep.ts', 'src/propose/lessons.ts', 'README.md']);

    expect(result).toEqual({ blocked: false, violations: [] });
  });

  it('declares a non-empty protected list that includes the guard', () => {
    expect(CONTROL_PLANE_PATHS.length).toBeGreaterThan(0);
    expect(CONTROL_PLANE_PATHS).toContain('src/improve/control-plane.ts');
  });
});
