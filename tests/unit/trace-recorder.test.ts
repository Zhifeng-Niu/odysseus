import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { readJsonl } from '../../src/trace/jsonl.js';
import type { TraceEvent } from '../../src/trace/events.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odysseus-trace-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('TraceRecorder', () => {
  it('stamps each event and writes them in emission order', async () => {
    const path = join(dir, 'events.jsonl');
    const recorder = createTraceRecorder(path);

    recorder.record({ type: 'waypoint-start', goal: 'add a test' });
    recorder.record({ type: 'tool-call', tool: 'file-read', args: '{"path":"a"}' });
    recorder.record({
      type: 'waypoint-end',
      outcome: 'success',
      iterations: 2,
    });
    await recorder.flush();

    const events = (await readJsonl(path)) as TraceEvent[];
    expect(events.map((event) => event.type)).toEqual([
      'waypoint-start',
      'tool-call',
      'waypoint-end',
    ]);
    for (const event of events) {
      expect(event.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect(events[0]).toMatchObject({ type: 'waypoint-start', goal: 'add a test' });
  });

  it('flush resolves immediately when nothing was recorded', async () => {
    await expect(createTraceRecorder(join(dir, 'none.jsonl')).flush()).resolves.toBeUndefined();
  });

  it('never throws into the caller when the path is unwritable', async () => {
    const recorder = createTraceRecorder('/dev/null/nope/events.jsonl');

    expect(() => recorder.record({ type: 'waypoint-start', goal: 'x' })).not.toThrow();
    await expect(recorder.flush()).resolves.toBeUndefined();
  });
});
