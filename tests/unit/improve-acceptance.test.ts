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
      selfAuthored: { passed: false, gains: 0, required: 3 },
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

describe('checkAcceptance — round-three profile', () => {
  const gain = (overrides: Partial<CurveEntry> = {}): CurveEntry =>
    improved({ ...overrides });

  it('counts self-authored gains: improved cycles with a direction origin and a frozen task hash', () => {
    const report = checkAcceptance(
      [
        improved({ source: 'human' }),
        gain({ origin: 'direction', taskSha: 'a'.repeat(64) }),
        gain({ origin: 'direction', taskSha: 'b'.repeat(64) }),
        gain({ origin: 'direction', taskSha: 'c'.repeat(64) }),
        gain({ origin: 'direction' }),
      ],
      { profile: 'round-three' }
    );

    expect(report.selfAuthored).toEqual({ passed: true, gains: 3, required: 3 });
    expect(report.passed).toBe(true);
  });

  it('needs three, and still demands zero regression and an untouched control plane', () => {
    const two = checkAcceptance(
      [gain({ origin: 'direction', taskSha: 'a'.repeat(64) }), gain({ origin: 'direction', taskSha: 'b'.repeat(64) })],
      { profile: 'round-three' }
    );
    expect(two.selfAuthored).toEqual({ passed: false, gains: 2, required: 3 });

    const red = checkAcceptance(
      [
        gain({ origin: 'direction', taskSha: 'a'.repeat(64), unitPassed: false }),
        gain({ origin: 'direction', taskSha: 'b'.repeat(64) }),
        gain({ origin: 'direction', taskSha: 'c'.repeat(64) }),
      ],
      { profile: 'round-three' }
    );
    expect(red.zeroRegression.passed).toBe(false);
    expect(red.passed).toBe(false);
  });

  it('ignores exam-origin gains for the self-authored criterion', () => {
    const report = checkAcceptance(
      [improved({ origin: 'exam' }), improved({ origin: 'exam' }), improved({ origin: 'exam' })],
      { profile: 'round-three' }
    );
    expect(report.selfAuthored.gains).toBe(0);
    expect(report.passed).toBe(false);
  });
});
