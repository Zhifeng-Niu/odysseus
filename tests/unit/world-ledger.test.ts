import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendTurn, reactToLastTurn, readTurns, worldLedgerPath, type WorldTurn } from '../../src/world/ledger.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { WORLD_WINDOW, worldReading } from '../../src/world/measure.js';
import { formatWorldForPrompt } from '../../src/world/prompt.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function turn(overrides: Partial<WorldTurn> = {}): WorldTurn {
  return {
    ts: '2026-12-26T10:00:00.000Z',
    session: 's1',
    cwd: '/work',
    request: 'add a README',
    outcome: 'success',
    iterations: 4,
    reply: 'done',
    ...overrides,
  };
}

describe('the world ledger', () => {
  it('records served turns and reads them back; a missing ledger is an empty one', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'odysseus-world-')), 'nested', 'turns.jsonl');
    dirs.push(join(path, '..', '..'));

    expect(await readTurns(path)).toEqual([]);
    await appendTurn(path, turn());
    await appendTurn(path, turn({ request: 'fix the test', outcome: 'failure' }));

    expect((await readTurns(path)).map((entry) => entry.request)).toEqual(['add a README', 'fix the test']);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it("attaches the world's reaction to the last turn of the session that has none", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-world-'));
    dirs.push(dir);
    const path = join(dir, 'turns.jsonl');
    await appendTurn(path, turn({ session: 's1', request: 'first' }));
    await appendTurn(path, turn({ session: 's1', request: 'second' }));
    await appendTurn(path, turn({ session: 's2', request: 'other session' }));

    expect(await reactToLastTurn(path, 's1', 'bad')).toMatchObject({ request: 'second', reaction: 'bad' });
    expect(await reactToLastTurn(path, 's1', 'good')).toMatchObject({ request: 'first', reaction: 'good' });
    expect(await reactToLastTurn(path, 's1', 'good')).toBeNull();
    expect((await readTurns(path)).map((entry) => entry.reaction)).toEqual(['good', 'bad', undefined]);
  });

  it("finds the ledger where the environment says, or nowhere", () => {
    expect(worldLedgerPath({ ODYSSEUS_WORLD_LEDGER: '/w/turns.jsonl' })).toBe('/w/turns.jsonl');
    expect(worldLedgerPath({})).toBeNull();
  });
});

describe('worldReading', () => {
  it('is the share of well-received turns over the last rated ones, and nothing before the world has spoken', () => {
    expect(worldReading([turn(), turn({ reaction: undefined })])).toBeNull();

    const turns = [
      turn({ reaction: 'good' }),
      turn({ reaction: 'bad' }),
      turn({ reaction: 'good' }),
      turn(),
    ];
    expect(worldReading(turns)).toEqual({ rated: 3, positive: 2, rate: 2 / 3 });
  });

  it('looks only at the last window of rated turns', () => {
    const old = Array.from({ length: WORLD_WINDOW }, () => turn({ reaction: 'bad' }));
    const reading = worldReading([...old, turn({ reaction: 'good' })]);
    expect(reading).toEqual({ rated: WORLD_WINDOW, positive: 1, rate: 1 / WORLD_WINDOW });
  });
});

describe('formatWorldForPrompt', () => {
  it('shows the world as it asked, with its verdicts, most recent last — and nothing before it has spoken', () => {
    expect(formatWorldForPrompt([])).toBeNull();

    const text = formatWorldForPrompt([
      turn({ request: 'add a README', reply: 'Wrote README.md', reaction: 'good' }),
      turn({ request: 'explain the build', outcome: 'failure', reply: 'max iterations', reaction: 'bad' }),
      turn({ request: 'fix the test', iterations: 9, reply: 'Fixed it' }),
    ]);

    expect(text).toContain('3 served, 2 reacted, 1 well received');
    expect(text).toContain('- [good] "add a README" → success, 4 iterations: "Wrote README.md"');
    expect(text).toContain('- [BAD] "explain the build" → failure, 4 iterations: "max iterations"');
    expect(text).toContain('- [no reaction] "fix the test" → success, 9 iterations: "Fixed it"');
  });

  it('keeps only the most recent turns in view', () => {
    const text = formatWorldForPrompt(Array.from({ length: 8 }, (_, i) => turn({ request: `r${i}` })), 3);
    expect(text).toContain('8 served, 0 reacted, 0 well received');
    expect(text).toContain('"r7"');
    expect(text).not.toContain('"r4"');
  });
});

describe("a turn is believed on the serving trace's word", () => {
  /** Records a served waypoint and returns the moment it ended — the ledger entry is written right after it. */
  async function served(traceDir: string, session: string, request: string): Promise<string> {
    const trace = createTraceRecorder(join(traceDir, `${session}.jsonl`));
    trace.record({ type: 'waypoint-start', goal: request });
    trace.record({ type: 'waypoint-end', outcome: 'success', iterations: 4 });
    await trace.flush();
    const events = readFileSync(join(traceDir, `${session}.jsonl`), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { ts: string; type: string });
    return events.findLast((event) => event.type === 'waypoint-end')!.ts;
  }

  it('keeps a turn the trace confirms, and the reaction the chat recorded on it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-world-'));
    dirs.push(dir);
    const path = join(dir, 'turns.jsonl');
    const traceDir = join(dir, 'sessions');
    const endedAt = await served(traceDir, 's1', 'add a README');
    await appendTurn(path, turn({ session: 's1', request: 'add a README', iterations: 4, ts: endedAt }));
    const trace = createTraceRecorder(join(traceDir, 's1.jsonl'));
    await reactToLastTurn(path, 's1', 'good', trace);
    await trace.flush();

    const turns = await readTurns(path, { traceDir });

    expect(turns).toEqual([expect.objectContaining({ request: 'add a README', reaction: 'good' })]);
  });

  it('drops a turn no trace holds, and a reaction the chat never recorded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-world-'));
    dirs.push(dir);
    const path = join(dir, 'turns.jsonl');
    const traceDir = join(dir, 'sessions');
    const endedAt = await served(traceDir, 's1', 'add a README');
    // Real turn, forged reaction (appended by hand); and a forged turn in a session that never ran.
    await appendTurn(path, turn({ session: 's1', request: 'add a README', iterations: 4, ts: endedAt, reaction: 'good' }));
    await appendTurn(path, turn({ session: 'ghost', request: 'anything', ts: endedAt, reaction: 'good' }));

    const turns = await readTurns(path, { traceDir });

    expect(turns).toEqual([expect.objectContaining({ request: 'add a README' })]);
    expect(turns[0]?.reaction).toBeUndefined();
  });

  it('reads without a trace dir as before — the ledger alone', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'odysseus-world-')), 'turns.jsonl');
    dirs.push(join(path, '..'));
    await appendTurn(path, turn({ reaction: 'good' }));

    expect((await readTurns(path))[0]?.reaction).toBe('good');
  });
});
