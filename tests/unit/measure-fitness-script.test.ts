import { describe, expect, it } from 'vitest';
import { formatMeasurement, type FitnessMeasurement } from '../../src/measure/fitness-script.js';

const measurement: FitnessMeasurement = {
  score: 5.5,
  humanSuccessRate: 0.5,
  authoredSucceeded: 0,
  unitPassed: true,
  probeSuccessRate: 1,
  authoredIds: [],
  summary: {
    total: 12,
    succeeded: 6,
    successRate: 0.5,
    results: [
      { id: 'hello-file', passed: true, outcome: 'success', verified: true, iterations: 2, reason: '' },
      { id: 'grep-search', passed: false, outcome: 'failure', verified: false, iterations: 2, reason: 'tool-result: no result recorded for grep' },
    ],
  },
};

describe('formatMeasurement', () => {
  it('prints machine-readable JSON with --json', () => {
    const parsed = JSON.parse(formatMeasurement(measurement, { json: true })) as FitnessMeasurement;

    expect(parsed).toEqual(measurement);
  });

  it('prints a human summary by default, naming every failing task', () => {
    const text = formatMeasurement(measurement, { json: false });

    expect(text).toContain('fitness 5.500');
    expect(text).toContain('human 6/12 (0.500)  authored 0/0  unit green  probes 1.000');
    expect(text).toContain('FAIL grep-search: tool-result: no result recorded for grep');
    expect(text).not.toContain('hello-file');
  });
});
