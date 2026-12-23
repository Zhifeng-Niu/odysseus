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

  it('has capability gap probes that fail until a cycle implements their policy', async () => {
    const report = await runProbes();

    // Every gap probe is now implemented (history-compaction in
    // src/agent/context.ts, token-budget in src/agent/budget.ts), so the
    // list of probes still failing on purpose is empty. This test keeps
    // pinning the invariant: when a gap probe fails, it must say why.
    const stillOpen: string[] = [];
    const gapProbes = await Promise.all(
      EXPECTED_GAP_PROBE_IDS.map(async (id) => report.results.find((candidate) => candidate.id === id))
    );
    for (const result of gapProbes) {
      if (result?.passed) continue;
      stillOpen.push(result?.id ?? 'unknown');
      expect(result?.reason.length, `${result?.id} explains what is missing`).toBeGreaterThan(10);
    }
    expect(stillOpen, 'no gap probe should be an open gap anymore').toEqual([]);
    for (const id of EXPECTED_GAP_PROBE_IDS) {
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
