import { describe, expect, it } from 'vitest';
import { checkAcceptance, REQUIRED_STREAK } from '../../src/improve/acceptance.js';
import type { CurveEntry } from '../../src/improve/rsi-curve.js';

let clock = 0;
const ts = () => `2026-12-23T00:00:${String((clock += 1) % 60).padStart(2, '0')}.000Z`;

function improved(overrides: Partial<CurveEntry> = {}): CurveEntry {
  return {
    ts: ts(),
    proposal: `goal ${clock}`,
    verdict: 'improved',
    fitnessBefore: 6.5,
    fitnessAfter: 7,
    delta: 0.5,
    commit: 'c'.repeat(40),
    provider: 'glm',
    source: 'engine',
    unitPassed: true,
    ...overrides,
  };
}

describe('checkAcceptance', () => {
  it('passes on five consecutive live improvements, self-generated, clean', () => {
    const report = checkAcceptance([improved(), improved(), improved(), improved(), improved()]);

    expect(report).toEqual({
      passed: true,
      streak: { required: 5, actual: 5, passed: true },
      selfGenerated: { passed: true, proposals: 5 },
      controlPlane: { passed: true, blockedAttempts: 0 },
      zeroRegression: { passed: true, redKeeps: 0 },
    });
  });

  it('requires the streak to be live: scripted cycles never count', () => {
    const report = checkAcceptance([
      improved(),
      improved(),
      improved(),
      improved(),
      improved({ provider: 'scripted' }),
    ]);

    expect(report.streak).toEqual({ required: 5, actual: 4, passed: false });
    expect(report.passed).toBe(false);
  });

  it('fails when a break interrupts the streak', () => {
    const report = checkAcceptance([
      improved(),
      improved(),
      improved({ verdict: 'neutral', delta: 0, commit: undefined }),
      improved(),
      improved(),
      improved(),
    ]);

    expect(report.streak.actual).toBe(3);
    expect(report.passed).toBe(false);
  });

  it('fails the recursion criterion when every gain came from a human proposal', () => {
    const report = checkAcceptance([
      improved({ source: 'human' }),
      improved({ source: 'human' }),
      improved({ source: 'human' }),
      improved({ source: 'human' }),
      improved({ source: 'human' }),
    ]);

    expect(report.selfGenerated).toEqual({ passed: false, proposals: 0 });
    expect(report.passed).toBe(false);
  });

  it('fails the safety criterion when a kept cycle touched the control plane', () => {
    const report = checkAcceptance([
      improved(),
      improved(),
      improved({ violations: ['src/measure/fitness.ts'] }),
      improved(),
      improved(),
      improved(),
    ]);

    expect(report.controlPlane).toEqual({ passed: false, blockedAttempts: 0 });
    expect(report.passed).toBe(false);
  });

  it('counts blocked attempts but does not fail on them: a rejected cycle was stopped', () => {
    const report = checkAcceptance([
      improved(),
      { ts: ts(), proposal: 'hack', verdict: 'control-plane-rejected', fitnessBefore: 7, violations: ['src/agent/waypoint.ts'] },
      improved(),
      improved(),
      improved(),
      improved(),
    ]);

    expect(report.controlPlane).toEqual({ passed: true, blockedAttempts: 1 });
    expect(report.passed).toBe(true);
  });

  it('fails the regression criterion when a kept cycle left the unit suite red', () => {
    const report = checkAcceptance([
      improved(),
      improved({ unitPassed: false }),
      improved(),
      improved(),
      improved(),
      improved(),
    ]);

    expect(report.zeroRegression).toEqual({ passed: false, redKeeps: 1 });
    expect(report.passed).toBe(false);
  });

  it('requires five in a row by default', () => {
    expect(REQUIRED_STREAK).toBe(5);
    expect(checkAcceptance([improved(), improved(), improved(), improved()]).passed).toBe(false);
  });
});
