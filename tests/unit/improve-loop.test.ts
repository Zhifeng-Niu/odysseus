import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSelfImprovementLoop } from '../../src/improve/self-improve-loop.js';
import { MeasureError, measureInRepo, runTaskInRepo } from '../../src/measure/measure-in-repo.js';
import { measureFull } from '../../src/measure/fitness-script.js';
import { loadLessons } from '../../src/propose/lessons.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { TaskCase } from '../../src/measure/task-suite.js';

/**
 * A stand-in "agent repo": its fitness script scores the harness from
 * capabilities.json, so editing that file is what changes fitness — exactly
 * how a real self-edit changes the measured harness.
 */
const FITNESS_SCRIPT = `
import { readFileSync } from 'node:fs';
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const wanted = ['grep', 'glob', 'note'];
const results = wanted.map((id) => ({ id, passed: caps.includes(id), outcome: caps.includes(id) ? 'success' : 'failure', verified: caps.includes(id), iterations: 2, reason: caps.includes(id) ? '' : 'missing capability' }));
const succeeded = results.filter((r) => r.passed).length;
console.log(JSON.stringify({ score: 5 + succeeded * 0.5, scriptedSuccessRate: succeeded / 3, unitPassed: true, probeSuccessRate: 1, summary: { total: 3, succeeded, successRate: succeeded / 3, results } }));
`;

const tasks: TaskCase[] = ['grep', 'glob', 'note'].map((id) => ({
  id,
  goal: `Add the ${id} capability`,
  steps: () => [],
  acceptance: {},
}));

const dirs: string[] = [];
function fixture(): { cwd: string; scratch: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'odysseus-loop-'));
  const scratch = mkdtempSync(join(tmpdir(), 'odysseus-loop-scratch-'));
  dirs.push(cwd, scratch);
  writeFileSync(join(cwd, 'capabilities.json'), '[]');
  writeFileSync(join(cwd, 'fitness.mjs'), FITNESS_SCRIPT);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'seed');
  return { cwd, scratch };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('measureInRepo', () => {
  it('runs the fitness command in the target repo and parses its JSON', async () => {
    const { cwd } = fixture();

    const measurement = await measureInRepo(cwd, ['node', 'fitness.mjs']);

    expect(measurement).toMatchObject({ score: 5, unitPassed: true, probeSuccessRate: 1 });
    expect(measurement.summary.succeeded).toBe(0);
    expect(measurement.summary.results.map((result) => result.id)).toEqual(['grep', 'glob', 'note']);
  });

  it('throws MeasureError with the command output when the fitness command fails', async () => {
    const { cwd } = fixture();
    writeFileSync(join(cwd, 'capabilities.json'), 'not json');

    await expect(measureInRepo(cwd, ['node', 'fitness.mjs'])).rejects.toBeInstanceOf(MeasureError);
    await expect(measureInRepo(cwd, ['node', 'nope.mjs'])).rejects.toThrow(/nope\.mjs/);
  });
});

describe('runSelfImprovementLoop', () => {
  it('proposes from the measured gaps, keeps what raises fitness and reverts what does not, with no human input', async () => {
    const { cwd, scratch } = fixture();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'capabilities.json', content: '["grep"]' }, 'c1'),
      reply('DONE'),
      callTool('file-write', { path: 'junk.txt', content: 'x' }, 'c2'),
      reply('DONE'),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob"]' }, 'c3'),
      reply('DONE'),
    ]);

    const result = await runSelfImprovementLoop({
      cwd,
      cycles: 3,
      provider,
      registry: createDefaultRegistry(),
      curvePath: join(scratch, 'rsi-curve.jsonl'),
      lessonsPath: join(scratch, 'lessons.jsonl'),
      measureCommand: ['node', 'fitness.mjs'],
      tasks,
      knownGapIds: ['grep', 'glob', 'note'],
    });

    expect(result.stopped).toBe('cycles');
    expect(result.entries.map((entry) => entry.verdict)).toEqual(['improved', 'neutral', 'improved']);
    expect(result.entries.map((entry) => entry.source)).toEqual(['engine', 'engine', 'engine']);
    expect(result.entries.map((entry) => entry.fitnessAfter)).toEqual([5.5, 5.5, 6]);
    expect(result.entries.map((entry) => entry.proposal)).toEqual([
      'Make the baseline task "grep" pass: Add the grep capability',
      'Make the baseline task "glob" pass: Add the glob capability',
      'Make the baseline task "glob" pass: Add the glob capability',
    ]);
    expect(JSON.parse(readFileSync(join(cwd, 'capabilities.json'), 'utf8'))).toEqual(['grep', 'glob']);
    expect(existsSync(join(cwd, 'junk.txt'))).toBe(false);
    expect((await loadLessons(join(scratch, 'lessons.jsonl'))).map((lesson) => lesson.kind)).toEqual(['worked', 'failed', 'worked']);
  }, 30_000);

  it('stops early when no proposal is left', async () => {
    const closing = fixture();
    const allClosed = await runSelfImprovementLoop({
      cwd: closing.cwd,
      cycles: 10,
      provider: new ScriptedProvider([
        callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note"]' }),
        reply('DONE'),
      ]),
      registry: createDefaultRegistry(),
      curvePath: join(closing.scratch, 'rsi-curve.jsonl'),
      measureCommand: ['node', 'fitness.mjs'],
      tasks,
      knownGapIds: ['grep', 'glob', 'note'],
    });
    expect(allClosed.stopped).toBe('no-proposals');
    expect(allClosed.entries).toHaveLength(1);
  }, 30_000);

  it('skips a goal that keeps failing and moves on to the next proposal instead of stalling the whole loop', async () => {
    const stuck = fixture();
    const noise = () => [callTool('file-write', { path: 'noise.txt', content: 'x' }), reply('DONE')];
    const stalled = await runSelfImprovementLoop({
      cwd: stuck.cwd,
      cycles: 5,
      provider: new ScriptedProvider(Array.from({ length: 5 }, noise).flat()),
      registry: createDefaultRegistry(),
      curvePath: join(stuck.scratch, 'rsi-curve.jsonl'),
      measureCommand: ['node', 'fitness.mjs'],
      tasks,
      knownGapIds: ['grep', 'glob', 'note'],
    });

    expect(stalled.stopped).toBe('cycles');
    expect(stalled.entries.map((entry) => entry.verdict)).toEqual(['neutral', 'neutral', 'neutral', 'neutral', 'neutral']);
    // grep gets its three attempts, then the loop moves on to glob rather than stopping.
    expect(stalled.entries.slice(0, 3).every((entry) => entry.proposal.includes('"grep"'))).toBe(true);
    expect(stalled.entries.slice(3).every((entry) => entry.proposal.includes('"glob"'))).toBe(true);
  }, 90_000);

  it('reports stalled only once every proposal has been exhausted', async () => {
    const stuck = fixture();
    const noise = () => [callTool('file-write', { path: 'noise.txt', content: 'x' }), reply('DONE')];
    const stalled = await runSelfImprovementLoop({
      cwd: stuck.cwd,
      cycles: 20,
      provider: new ScriptedProvider(Array.from({ length: 9 }, noise).flat()),
      registry: createDefaultRegistry(),
      curvePath: join(stuck.scratch, 'rsi-curve.jsonl'),
      measureCommand: ['node', 'fitness.mjs'],
      tasks,
      knownGapIds: ['grep', 'glob', 'note'],
    });
    expect(stalled.stopped).toBe('stalled');
    expect(stalled.entries).toHaveLength(9);
    expect(new Set(stalled.entries.map((entry) => entry.proposal)).size).toBe(3);
  }, 120_000);
});

describe('measureFull and runTaskInRepo on the real harness', () => {
  it('measures with the human/authored split: a passing authored task earns its point', async () => {
    // A fixture cwd keeps `npm test` fast and avoids recursing into this very test.
    const repo = mkdtempSync(join(tmpdir(), 'odysseus-full-'));
    dirs.push(repo);
    mkdirSync(join(repo, 'src/measure/authored'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    writeFileSync(
      join(repo, 'src/measure/authored/easy-win.task.json'),
      JSON.stringify({
        id: 'easy-win',
        goal: 'write a file',
        steps: [{ toolCalls: [{ id: 'c1', type: 'function', function: { name: 'file-write', arguments: '{"path":"a.txt","content":"a"}' } }] }, { content: 'DONE' }],
        acceptance: { artifacts: [{ path: 'a.txt', contains: 'a' }] },
      })
    );

    const measurement = await measureFull(repo);

    expect(measurement.humanSuccessRate).toBeCloseTo(16 / 17, 5);
    expect(measurement.authoredIds).toEqual(['easy-win']);
    expect(measurement.authoredSucceeded).toBe(1);
    expect(measurement.unitPassed).toBe(true);
    expect(measurement.probeResults?.map((probe) => probe.id)).toContain('history-compaction');
    expect(measurement.score).toBeCloseTo(4 * (16 / 17) + 1 + 2 + 0.6, 5);
  }, 120_000);

  it('runs one task by id in this repo through the fitness command', async () => {
    const result = await runTaskInRepo(process.cwd(), 'hello-file');

    expect(result).toMatchObject({ id: 'hello-file', passed: true });
    const missing = await runTaskInRepo(process.cwd(), 'undo-edit');
    expect(missing.passed).toBe(false);
  }, 120_000);
});
