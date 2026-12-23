import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verifyWaypoint } from '../../src/improve/verify.js';
import { createCheckpoint } from '../../src/improve/checkpoint.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { readJsonl } from '../../src/trace/jsonl.js';
import type { WaypointRun } from '../../src/agent/waypoint.js';
import { makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

async function fixture(): Promise<{
  cwd: string;
  checkpointSha: string;
}> {
  const cwd = makeGitRepo();
  dirs.push(cwd);
  const checkpoint = await createCheckpoint({ cwd, label: 'before' });
  if (!checkpoint.ok) throw new Error(checkpoint.error);
  return { cwd, checkpointSha: checkpoint.sha };
}

function claimedSuccess(checkpointSha: string): WaypointRun {
  return {
    outcome: 'success',
    iterations: 2,
    finalText: 'DONE',
    usage: { inputTokens: 0, outputTokens: 0 },
    checkpointSha,
  };
}

function withPackage(cwd: string, scripts: Record<string, string>): void {
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', scripts }));
}

describe('verifyWaypoint', () => {
  it('fails the progress layer when success is claimed with an empty diff', async () => {
    const { cwd, checkpointSha } = await fixture();

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), { cwd });

    expect(report.passed).toBe(false);
    expect(report.outcome).toBe('failure');
    expect(report.layers[0]).toMatchObject({ layer: 'progress', verdict: 'fail' });
    expect(report.reason).toMatch(/no progress/i);
  });

  it('passes a real change when no typecheck, test script or acceptance applies', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'new.txt'), 'changed');

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), { cwd });

    expect(report.passed).toBe(true);
    expect(report.outcome).toBe('success');
    expect(report.layers.map((layer) => [layer.layer, layer.verdict])).toEqual([
      ['progress', 'pass'],
      ['syntax', 'pass'],
      ['tests', 'pass'],
      ['artifact', 'pass'],
    ]);
  });

  it('fails the artifact layer when an accepted artifact is missing', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'other.txt'), 'not the artifact');

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), {
      cwd,
      acceptance: { artifacts: [{ path: 'src/new.ts' }] },
    });

    expect(report.passed).toBe(false);
    expect(report.outcome).toBe('failure');
    expect(report.layers[3]).toMatchObject({ layer: 'artifact', verdict: 'fail' });
    expect(report.reason).toMatch(/src\/new\.ts/);
  });

  it('passes the artifact layer when every artifact exists and contains what it should', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'greet.ts'), 'export function greet() { return "hi"; }\n');

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), {
      cwd,
      acceptance: { artifacts: [{ path: 'greet.ts', contains: 'export function greet' }] },
    });

    expect(report.passed).toBe(true);
    expect(report.layers[3]).toMatchObject({ layer: 'artifact', verdict: 'pass' });
  });

  it('fails when the typecheck script exits non-zero', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'new.txt'), 'changed');
    withPackage(cwd, { typecheck: 'node -e "process.exit(2)"' });

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), { cwd });

    expect(report.layers[1]).toMatchObject({ layer: 'syntax', verdict: 'fail' });
    expect(report.passed).toBe(false);
  });

  it('fails when the test script exits non-zero', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'new.txt'), 'changed');
    withPackage(cwd, {
      typecheck: 'node -e "process.exit(0)"',
      test: 'node -e "console.error(\'1 failed\'); process.exit(1)"',
    });

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), { cwd });

    expect(report.layers[1]).toMatchObject({ layer: 'syntax', verdict: 'pass' });
    expect(report.layers[2]).toMatchObject({ layer: 'tests', verdict: 'fail' });
    expect(report.reason).toMatch(/1 failed/);
  });

  it('runs only the requested layers', async () => {
    const { cwd, checkpointSha } = await fixture();
    writeFileSync(join(cwd, 'new.txt'), 'changed');
    withPackage(cwd, { test: 'node -e "process.exit(1)"' });

    const report = await verifyWaypoint(claimedSuccess(checkpointSha), { cwd }, { layers: ['progress'] });

    expect(report.layers.map((layer) => layer.layer)).toEqual(['progress']);
    expect(report.passed).toBe(true);
  });

  it('does not verify a waypoint that already failed or was abandoned', async () => {
    const { cwd } = await fixture();
    const run: WaypointRun = {
      outcome: 'abandoned',
      iterations: 1,
      finalText: 'blocked',
      usage: { inputTokens: 0, outputTokens: 0 },
      checkpointSha: null,
    };

    const report = await verifyWaypoint(run, { cwd });

    expect(report).toEqual({ passed: false, outcome: 'abandoned', layers: [] });
  });

  it('records a verify event per layer when given a trace', async () => {
    const { cwd, checkpointSha } = await fixture();
    const traceDir = mkdtempSync(join(tmpdir(), 'odysseus-trace-'));
    dirs.push(traceDir);
    const tracePath = join(traceDir, 'events.jsonl');
    const trace = createTraceRecorder(tracePath);
    writeFileSync(join(cwd, 'new.txt'), 'changed');

    await verifyWaypoint(claimedSuccess(checkpointSha), { cwd }, { layers: ['progress'], trace });
    await trace.flush();

    const events = (await readJsonl(tracePath)) as Array<{ type: string; layer?: string }>;
    expect(existsSync(tracePath)).toBe(true);
    expect(events).toEqual([expect.objectContaining({ type: 'verify', layer: 'progress' })]);
  });
});
