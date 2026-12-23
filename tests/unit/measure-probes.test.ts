import { describe, expect, it } from 'vitest';
import {
  PROBE_IDS,
  PROBE_DESCRIPTIONS,
  SENTINEL_PROBE_IDS,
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

  it('has capability gap probes that fail until a cycle implements their policy', async () => {
    const report = await runProbes();

    // history-compaction is implemented (src/agent/context.ts); the remaining
    // gap probes still fail on purpose until their cycle closes them.
    const stillOpen = ['token-budget'];
    for (const id of stillOpen) {
      const result = report.results.find((candidate) => candidate.id === id);
      expect(result?.passed, `${id} should be an open gap`).toBe(false);
      expect(result?.reason.length, `${id} explains what is missing`).toBeGreaterThan(10);
    }
    for (const id of stillOpen) {
      expect(PROBE_DESCRIPTIONS[id], `${id} describes where the policy lives`).toMatch(/src\/agent\//);
    }
  }, 60_000);

  it('is deterministic across runs', async () => {
    const first = await runProbes();
    const second = await runProbes();

    expect(second.results.map((result) => [result.id, result.passed])).toEqual(
      first.results.map((result) => [result.id, result.passed])
    );
  }, 60_000);
});
