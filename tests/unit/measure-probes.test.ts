import { describe, expect, it } from 'vitest';
import { PROBE_IDS, runProbes } from '../../src/measure/probes.js';

describe('runProbes', () => {
  it('runs the three harness probes and passes all of them on a healthy harness', async () => {
    const report = await runProbes();

    expect(report.results.map((result) => result.id)).toEqual([...PROBE_IDS]);
    expect(report.results.every((result) => result.passed)).toBe(true);
    expect(report).toMatchObject({ total: 3, succeeded: 3 });
    for (const result of report.results) {
      expect(result.reason).toBe('');
    }
  }, 30_000);

  it('is deterministic across runs', async () => {
    const first = await runProbes();
    const second = await runProbes();

    expect(second.results.map((result) => [result.id, result.passed, result.reason])).toEqual(
      first.results.map((result) => [result.id, result.passed, result.reason])
    );
  }, 30_000);
});
