import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatMeasurement, readWorldReading, type FitnessMeasurement } from '../../src/measure/fitness-script.js';
import { appendTurn } from '../../src/world/ledger.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { readJsonl } from '../../src/trace/jsonl.js';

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

describe('the world in a measurement', () => {
  it('reads the world from the ledger the environment names, and is unmeasured without one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-world-reading-'));
    try {
      const path = join(dir, 'turns.jsonl');
      // Each turn is believed on its session trace's word (a waypoint with that request), and each reaction on the chat's event.
      const trace = createTraceRecorder(join(dir, 'sessions', 's.jsonl'));
      for (const [request, reaction] of [['a', 'good'], ['b', 'bad'], ['c', undefined]] as const) {
        trace.record({ type: 'waypoint-start', goal: request });
        trace.record({ type: 'waypoint-end', outcome: 'success', iterations: 1 });
        if (reaction) trace.record({ type: 'reaction', session: 's', reaction, request });
      }
      await trace.flush();
      const stamps = (await readJsonl(join(dir, 'sessions', 's.jsonl'))).filter((line) => (line as { type: string }).type === 'waypoint-end').map((line) => (line as { ts: string }).ts);
      await appendTurn(path, { ts: stamps[0]!, session: 's', cwd: '/', request: 'a', outcome: 'success', iterations: 1, reply: '', reaction: 'good' });
      await appendTurn(path, { ts: stamps[1]!, session: 's', cwd: '/', request: 'b', outcome: 'success', iterations: 1, reply: '', reaction: 'bad' });
      await appendTurn(path, { ts: stamps[2]!, session: 's', cwd: '/', request: 'c', outcome: 'success', iterations: 1, reply: '' });

      expect(await readWorldReading({ ODYSSEUS_WORLD_LEDGER: path })).toEqual({ rated: 2, positive: 1, rate: 0.5 });
      expect(await readWorldReading({ ODYSSEUS_WORLD_LEDGER: join(dir, 'missing.jsonl') })).toBeNull();
      expect(await readWorldReading({})).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints how the world reacted, or that it has not spoken yet', () => {
    const spoken = formatMeasurement({ ...measurement, world: { rated: 3, positive: 2, rate: 2 / 3 } }, { json: false });
    expect(spoken).toContain('world 2/3 (0.667)');
    expect(formatMeasurement(measurement, { json: false })).toContain('world unmeasured');
  });
});
