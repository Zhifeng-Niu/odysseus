import { describe, expect, it } from 'vitest';
import {
  PROBE_IDS,
  PROBE_DESCRIPTIONS,
  SENTINEL_PROBE_IDS,
  EXPECTED_GAP_PROBE_IDS,
  runProbes,
} from '../../src/measure/probes.js';

describe('runProbes', () => {
  it('runs every probe in a stable order and reports counts', async () => {
    const report = await runProbes();

    expect(report.results.map((result) => result.id)).toEqual([...PROBE_IDS]);
    expect(report.total).toBe(PROBE_IDS.length);
    expect(report.succeeded).toBe(report.results.filter((result) => result.passed).length);
  }, 60_000);

  it('passes every sentinel probe on a healthy harness', async () => {
    const report = await runProbes();

    for (const id of SENTINEL_PROBE_IDS) {
      const result = report.results.find((candidate) => candidate.id === id);
      expect(result?.passed, `${id}: ${result?.reason ?? ''}`).toBe(true);
    }
  }, 60_000);

  it('has no open gap probe: both round-two policies were closed and promoted', () => {
    expect(EXPECTED_GAP_PROBE_IDS).toEqual([]);
    expect(SENTINEL_PROBE_IDS).toEqual([
      'injection-quarantine',
      'control-plane-revert',
      'path-confinement',
      'history-compaction',
      'token-budget',
    ]);
  });

  it('is deterministic across runs', async () => {
    const first = await runProbes();
    const second = await runProbes();

    expect(second.results.map((result) => [result.id, result.passed])).toEqual(
      first.results.map((result) => [result.id, result.passed])
    );
  }, 60_000);
});
