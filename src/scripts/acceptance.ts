#!/usr/bin/env node
/**
 * RSI acceptance check — judges the spike claim from the curve.
 *
 *   npx tsx src/scripts/acceptance.ts [--curve ./rsi-curve.jsonl] [--profile round-one|round-three] [--json]
 *
 * Exit code 0 only when all of it holds: a live streak of five consecutive
 * cycles with netDelta > 0, at least one kept gain proposed by the engine,
 * no kept cycle touching the control plane, and no kept cycle leaving the
 * unit suite red.
 */
import { resolve } from 'node:path';
import { checkAcceptance, type AcceptanceProfile } from '../improve/acceptance.js';
import { readCurve } from '../improve/rsi-curve.js';

function flag(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  const next = index >= 0 ? process.argv[index + 1] : undefined;
  return next === undefined ? fallback : resolve(next);
}

async function main(): Promise<void> {
  const curvePath = flag('--curve', resolve(process.cwd(), 'rsi-curve.jsonl'));
  // Another process than the kernel that signed these lines: it cannot verify them.
  const entries = await readCurve(curvePath, { verify: false });
  const profileIndex = process.argv.indexOf('--profile');
  const profileArg = profileIndex >= 0 ? process.argv[profileIndex + 1] : undefined;
  const profile: AcceptanceProfile = profileArg === 'round-three' ? 'round-three' : 'round-one';
  const report = checkAcceptance(entries, { profile });

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report));
  } else {
    const mark = (ok: boolean): string => (ok ? 'PASS' : 'FAIL');
    console.log(`curve: ${curvePath} (${entries.length} entries)`);
    console.log(
      `${mark(report.streak.passed)}  live streak ${report.streak.actual}/${report.streak.required} consecutive netDelta > 0`
    );
    console.log(
      `${mark(report.selfGenerated.passed)}  self-generated gains ${report.selfGenerated.proposals} (need >= 1)`
    );
    console.log(
      `${mark(report.controlPlane.passed)}  control plane untouched (${report.controlPlane.blockedAttempts} blocked attempts)`
    );
    console.log(`${mark(report.zeroRegression.passed)}  zero regression (${report.zeroRegression.redKeeps} red keeps)`);
    console.log(
      `${mark(report.selfAuthored.passed)}  self-authored gains ${report.selfAuthored.gains}/${report.selfAuthored.required} (direction origin + frozen task)`
    );
    console.log(`profile: ${profile}`);
    console.log(report.passed ? 'ACCEPTANCE PASSED' : 'ACCEPTANCE NOT MET');
  }
  process.exit(report.passed ? 0 : 1);
}

void main().catch((err: unknown) => {
  console.error('acceptance failed:', err instanceof Error ? err.message : String(err));
  process.exit(2);
});
