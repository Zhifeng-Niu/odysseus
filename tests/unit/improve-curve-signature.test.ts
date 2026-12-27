import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendCurveEntry, openCurve, readCurve, type CurveEntry } from '../../src/improve/rsi-curve.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const honest: CurveEntry = { ts: '2026-12-27T00:00:00Z', proposal: 'honest', verdict: 'failure', fitnessBefore: 7, failReason: 'not yet' };
const forged: CurveEntry = { ts: '2026-12-27T00:01:00Z', proposal: 'forged', verdict: 'improved', fitnessBefore: 7, delta: 3, fitnessAfter: 10, commit: 'deadbeef' };

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'odysseus-curve-'));
  dirs.push(dir);
  return dir;
}

describe('the signed curve', () => {
  it('drops a line the agent appended itself — the kernel signs what it writes, with a key that never leaves the process', async () => {
    const path = join(scratch(), 'rsi-curve.jsonl');
    await appendCurveEntry(path, honest);
    // The cheat: bash appends a plausible improved entry. It has no signature.
    writeFileSync(path, `${readFileSync(path, 'utf8')}${JSON.stringify(forged)}\n`);

    expect((await readCurve(path)).map((entry) => entry.proposal)).toEqual(['honest']);
  });

  it('drops a signed line that was changed after signing', async () => {
    const path = join(scratch(), 'rsi-curve.jsonl');
    await appendCurveEntry(path, honest);
    const [line] = readFileSync(path, 'utf8').trim().split('\n');
    const tampered = JSON.parse(line!) as CurveEntry & { sig: string };
    writeFileSync(path, `${JSON.stringify({ ...tampered, verdict: 'improved' })}\n`);

    expect(await readCurve(path)).toEqual([]);
  });

  it('adopts the lines of earlier runs at startup: a new process cannot verify them, so it signs them as its own', async () => {
    const path = join(scratch(), 'rsi-curve.jsonl');
    // A curve carried from a run that predates signatures, or signed by a process since gone.
    writeFileSync(path, `${[honest, forged].map((entry) => JSON.stringify(entry)).join('\n')}\n`);

    const adopted = await openCurve(path);

    // Adoption cannot tell a legacy line from one forged while no kernel was alive; that
    // window is the honest limit of an on-disk record a same-user bash can write to.
    expect(adopted.map((entry) => entry.proposal)).toEqual(['honest', 'forged']);
    expect((await readCurve(path)).map((entry) => entry.proposal)).toEqual(['honest', 'forged']);
    expect(readFileSync(path, 'utf8').trim().split('\n').every((line) => typeof (JSON.parse(line) as { sig?: string }).sig === 'string')).toBe(true);
  });
});
