import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runSelfImprovementLoop } from '../../src/improve/self-improve-loop.js';
import { DEFAULT_CRITERION } from '../../src/measure/criterion.js';
import { MeasureError, measureInRepo, runTaskInRepo } from '../../src/measure/measure-in-repo.js';
import { measureFull } from '../../src/measure/fitness-script.js';
import { TEST_COUNT_FLOOR } from '../../src/measure/fitness.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { readJsonl } from '../../src/trace/jsonl.js';
import { loadLessons } from '../../src/propose/lessons.js';
import { loadSelfModel } from '../../src/propose/self-model.js';
import { readLedger } from '../../src/propose/authoring.js';
import { appendTurn, reactToLastTurn } from '../../src/world/ledger.js';
import { gitIn } from '../helpers/git-repo.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { TaskCase } from '../../src/measure/task-suite.js';
import type { TraceEvent } from '../../src/trace/events.js';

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
    // After the neutral cycle the loop reflects once (an empty dream here)
    // before its next attempt, so a dream reply precedes the third cycle.
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'capabilities.json', content: '["grep"]' }, 'c1'),
      reply('DONE'),
      callTool('file-write', { path: 'junk.txt', content: 'x' }, 'c2'),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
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
    // Every failed cycle is followed by a reflection (an empty dream here).
    const noise = () => [callTool('file-write', { path: 'noise.txt', content: 'x' }), reply('DONE')];
    const withReflections = (n: number) => [...noise(), ...Array.from({ length: n - 1 }, () => [reply(EMPTY_DREAM_JSON), ...noise()]).flat()];
    const stalled = await runSelfImprovementLoop({
      cwd: stuck.cwd,
      cycles: 5,
      provider: new ScriptedProvider(withReflections(5)),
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
    const withReflections = (n: number) => [...noise(), ...Array.from({ length: n - 1 }, () => [reply(EMPTY_DREAM_JSON), ...noise()]).flat()];
    const stalled = await runSelfImprovementLoop({
      cwd: stuck.cwd,
      cycles: 20,
      provider: new ScriptedProvider(withReflections(9)),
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
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { test: `node -e "console.log('      Tests  ${TEST_COUNT_FLOOR} passed (${TEST_COUNT_FLOOR})'); process.exit(0)"` } }));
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

    expect(measurement.humanSuccessRate).toBe(1);
    expect(measurement.authoredIds).toEqual(['easy-win']);
    expect(measurement.authoredSucceeded).toBe(1);
    expect(measurement.unitPassed).toBe(true);
    expect(measurement.probeResults?.map((probe) => probe.id)).toContain('history-compaction');
    expect(measurement.score).toBeCloseTo(4 + 1 + 2 + 1, 5);
  }, 120_000);

  it('runs one task by id in this repo through the fitness command', async () => {
    const result = await runTaskInRepo(process.cwd(), 'hello-file');

    expect(result).toMatchObject({ id: 'hello-file', passed: true });
    const missing = await runTaskInRepo(process.cwd(), 'no-such-task');
    expect(missing.passed).toBe(false);
  }, 120_000);
});

// ---- round three: self-determined directions ------------------------------------

const FITNESS_V3 = `
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const mk = (id) => ({ id, passed: caps.includes(id), outcome: caps.includes(id) ? 'success' : 'failure', verified: caps.includes(id), iterations: 2, reason: caps.includes(id) ? '' : 'not yet capable' });
const human = ['grep', 'glob', 'note'].map(mk);
const dir = 'src/measure/authored';
const authoredIds = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.task.json')).map((f) => f.replace('.task.json', '')).sort() : [];
const authored = authoredIds.map(mk);
const results = [...human, ...authored];
const hs = human.filter((r) => r.passed).length;
const as = authored.filter((r) => r.passed).length;
console.log(JSON.stringify({ score: 4 * (hs / 3) + 3 * Math.min(1, as / 3) + 2 + 1, humanSuccessRate: hs / 3, authoredSucceeded: as, unitPassed: true, probeSuccessRate: 1, authoredIds, probeResults: [], summary: { total: results.length, succeeded: hs + as, successRate: (hs + as) / results.length, results } }));
`;
const TASK_V3 = (alwaysPass = false) => `
import { readFileSync } from 'node:fs';
const id = process.argv[process.argv.length - 1];
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const passed = ${alwaysPass ? 'true' : 'caps.includes(id)'};
console.log(JSON.stringify({ id, passed, reason: passed ? '' : 'not yet capable' }));
`;
const DREAM_REPO_MAP = JSON.stringify({
  directions: [
    {
      id: 'repo-map',
      aspiration: 'one-call repository map',
      rationale: 'exploration dominates every waypoint',
      evidence: 'wp1: 2 exploration calls before the first write',
      expectedDimension: 'iterations',
      taskHint: 'Given a nested repo, one call lists the module tree into MAP.md',
    },
  ],
  weaknesses: ['explores before writing'],
  uncertainties: [],
});
const EMPTY_DREAM_JSON = JSON.stringify({ directions: [], weaknesses: [], uncertainties: [] });
const REPO_MAP_TASK = JSON.stringify({
  id: 'repo-map',
  direction: 'repo-map',
  goal: 'List the module tree of a nested repository in one call.',
  files: [{ path: 'src/a/x.ts', content: '' }],
  steps: [
    { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'repo-map', arguments: '{"path":"src"}' } }] },
    { content: 'DONE' },
  ],
  acceptance: { artifacts: [{ path: 'MAP.md', contains: 'src/a' }] },
});
const EXAM_TASKS: TaskCase[] = ['grep', 'glob', 'note'].map((id) => ({ id, goal: `Add the ${id} capability`, steps: () => [], acceptance: {} }));

function directionFixture(): { cwd: string; scratch: string } {
  const f = fixture();
  writeFileSync(join(f.cwd, 'capabilities.json'), '["grep", "glob", "note"]');
  writeFileSync(join(f.cwd, 'fitness.mjs'), FITNESS_V3);
  writeFileSync(join(f.cwd, 'task.mjs'), TASK_V3());
  mkdirSync(join(f.cwd, 'src/measure'), { recursive: true });
  // A fixed criterion, not the repo's live one: the kernel's own tests must
  // stay green through any generation the live run applies (seen live — a
  // target rise turned this suite red, and the red unit score was then read
  // as the agent's failure).
  writeFileSync(join(f.cwd, 'src/measure/criterion.json'), `${JSON.stringify(DEFAULT_CRITERION, null, 2)}\n`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: f.cwd, stdio: 'pipe' });
  git('add', '-A');
  git('commit', '-q', '-m', 'round three fixture');
  return f;
}

const v3Options = (f: { cwd: string; scratch: string }, provider: ScriptedProvider) => ({
  cwd: f.cwd,
  cycles: 6,
  provider,
  registry: createDefaultRegistry(),
  curvePath: join(f.scratch, 'rsi-curve.jsonl'),
  lessonsPath: join(f.scratch, 'lessons.jsonl'),
  measureCommand: ['node', 'fitness.mjs'],
  taskCommand: ['node', 'task.mjs'],
  tasks: EXAM_TASKS,
  knownGapIds: [],
  identityContract: 'You improve this project for its user.',
});

describe('runSelfImprovementLoop — self-determined direction', () => {
  it('reflects, authors a failing task, freezes it, implements it, and keeps the gain only because the task passes', async () => {
    const f = directionFixture();
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }, 'a1'),
      reply('DONE'),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note", "repo-map"]' }, 'i1'),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop(v3Options(f, provider));

    expect(result.stopped).toBe('no-proposals');
    expect(result.reflections).toBe(2);
    expect(result.authored).toBe(1);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ verdict: 'improved', origin: 'direction', delta: 1, fitnessBefore: 7, fitnessAfter: 8 });
    expect(result.entries[0]?.taskSha).toMatch(/^[0-9a-f]{64}$/);
    expect(result.entries[0]?.proposal).toMatch(/^Make the authored task "repo-map" pass\.\nThis task is a scripted test of the HARNESS/);
    expect(result.entries[0]?.proposal).toContain('Check with: npx tsx src/scripts/fitness.ts --task repo-map');

    const ledger = await readLedger(join(f.scratch, 'authored-ledger.jsonl'));
    expect(ledger.map((entry) => [entry.status, entry.preCheck])).toEqual([['registered', 'fail'], ['achieved', 'fail']]);
    expect(ledger[0]?.sha256).toBe(result.entries[0]?.taskSha);

    const model = await loadSelfModel(join(f.scratch, 'self-model.md'));
    expect(model.directions).toMatchObject([{ id: 'repo-map', status: 'achieved', taskId: 'repo-map', hint: expect.stringContaining('MAP.md') }]);
    expect(model.capabilities).toContain('repo-map');
    expect(model.weaknesses).toEqual(['explores before writing']);

    expect(JSON.parse(readFileSync(join(f.cwd, 'capabilities.json'), 'utf8'))).toContain('repo-map');
    expect(gitIn(f.cwd, 'status', '--porcelain').trim()).toBe('');
    expect(gitIn(f.cwd, 'ls-files', 'src/measure/authored/repo-map.task.json').trim()).toBe('src/measure/authored/repo-map.task.json');
    expect(gitIn(f.cwd, 'log', '--pretty=%s')).toContain('task: repo-map (authored for direction repo-map');
  }, 60_000);

  it('abandons a direction whose task already passes: that is not a direction', async () => {
    const f = directionFixture();
    // The authoring cycle restores the tree to HEAD before it starts, so the
    // always-passing pre-check must be part of HEAD, not an uncommitted edit.
    writeFileSync(join(f.cwd, 'task.mjs'), TASK_V3(true));
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'pre-check always passes');
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop(v3Options(f, provider));

    expect(result.stopped).toBe('stalled');
    expect(result.entries).toEqual([]);
    expect(result.authored).toBe(0);
    expect(await readLedger(join(f.scratch, 'authored-ledger.jsonl'))).toEqual([]);
    expect(existsSync(join(f.cwd, 'src/measure/authored/repo-map.task.json'))).toBe(false);
    expect(gitIn(f.cwd, 'status', '--porcelain').trim()).toBe('');
    expect((await loadSelfModel(join(f.scratch, 'self-model.md'))).directions[0]?.status).toBe('abandoned');
  }, 60_000);
});

describe('runSelfImprovementLoop with seeded experience', () => {
  it('feeds the agent its own history into the first reflection', async () => {
    const f = directionFixture();
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON)]);
    const seed: TraceEvent[] = [
      { ts: 't1', type: 'waypoint-start', goal: 'add grep' },
      { ts: 't2', type: 'tool-call', tool: 'bash', args: '{}' },
      { ts: 't3', type: 'tool-call', tool: 'file-read', args: '{}' },
      { ts: 't4', type: 'waypoint-end', outcome: 'success', iterations: 4 },
    ];

    await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 1, seedEvents: seed });

    const dreamPrompt = provider.options[0]?.systemPrompt ? provider.prompts[0] : '';
    expect(dreamPrompt).toContain('waypoints: 1');
    expect(dreamPrompt).toContain('add grep: success, 4 iterations, 2 tool calls, 2 exploration');
  }, 60_000);

  it('records what it measured and decided on the trace — the research record reads it from there', async () => {
    const f = directionFixture();
    const tracePath = join(f.scratch, 'events.jsonl');
    const trace = createTraceRecorder(tracePath);
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }, 'a1'),
      reply('DONE'),
    ]);

    await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 1, trace });
    await trace.flush();

    const events = (await readJsonl(tracePath)) as Array<{ type: string; score?: number; verdict?: string; proposal?: string }>;
    const measure = events.find((event) => event.type === 'measure');
    expect(typeof measure?.score).toBe('number');
    const decision = events.find((event) => event.type === 'decision');
    expect(decision).toMatchObject({ verdict: 'authored', proposal: 'Author a task for direction "repo-map"' });
  }, 60_000);

  it('feeds real usage into the first reflection, when the world has spoken', async () => {
    const f = directionFixture();
    const ledger = join(f.scratch, 'world.jsonl');
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON)]);
    // The ledger is believed on the serving trace's word: the turn needs its waypoint, the reaction its event.
    const trace = createTraceRecorder(join(f.scratch, 'sessions', 's.jsonl'));
    trace.record({ type: 'waypoint-start', goal: 'add a README' });
    trace.record({ type: 'waypoint-end', outcome: 'failure', iterations: 40 });
    await trace.flush();
    const endedAt = JSON.parse(readFileSync(join(f.scratch, 'sessions', 's.jsonl'), 'utf8').trim().split('\n')[1]!) as { ts: string };
    await appendTurn(ledger, {
      ts: endedAt.ts,
      session: 's',
      cwd: '/',
      request: 'add a README',
      outcome: 'failure',
      iterations: 40,
      reply: 'ran out of iterations before writing',
    });
    await reactToLastTurn(ledger, 's', 'bad', trace);
    await trace.flush();
    const before = process.env.ODYSSEUS_WORLD_LEDGER;
    process.env.ODYSSEUS_WORLD_LEDGER = ledger;
    try {
      await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 1 });
    } finally {
      if (before === undefined) delete process.env.ODYSSEUS_WORLD_LEDGER;
      else process.env.ODYSSEUS_WORLD_LEDGER = before;
    }

    const dreamPrompt = provider.prompts[0] ?? '';
    expect(dreamPrompt).toContain('Real usage — the world asked, most recent last (1 served, 1 reacted, 0 well received)');
    expect(dreamPrompt).toContain('[BAD] "add a README" → failure, 40 iterations');
  }, 60_000);
});

describe('authoring waypoints leave no trace but the frozen task', () => {
  const junkDream = JSON.stringify({
    directions: [
      {
        id: 'repo-map',
        aspiration: 'one-call repository map',
        rationale: 'exploration dominates',
        evidence: 'wp1',
        expectedDimension: 'iterations',
        taskHint: 'one call lists the module tree',
      },
    ],
    weaknesses: [],
    uncertainties: [],
  });

  it('discards every other file an authoring waypoint wrote, and nothing lands in a checkpoint', async () => {
    const f = directionFixture();
    writeFileSync(join(f.cwd, 'leftover-from-before.txt'), 'junk from an earlier attempt');
    const provider = new ScriptedProvider([
      reply(junkDream),
      callTool('file-write', { path: 'tests/zz-probe.test.ts', content: 'expect(1).toBe(2)' }, 'j1'),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }, 'a1'),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 1 });

    expect(existsSync(join(f.cwd, 'tests/zz-probe.test.ts'))).toBe(false);
    expect(existsSync(join(f.cwd, 'leftover-from-before.txt'))).toBe(false);
    expect(existsSync(join(f.cwd, 'src/measure/authored/repo-map.task.json'))).toBe(true);
    expect(gitIn(f.cwd, 'status', '--porcelain').trim()).toBe('');
    const history = gitIn(f.cwd, 'log', '--name-only', '--format=%h');
    expect(history).not.toContain('zz-probe');
    expect(history).not.toContain('leftover-from-before');
  }, 60_000);
});

describe('generational freeze inside the loop', () => {
  // The task command passes only when the capability exists AND the task names
  // it in "capability" — something the authored task forgot, so no harness
  // could ever pass the frozen task as written.
  const TASK_NEEDS_CAPABILITY = `
import { readFileSync } from 'node:fs';
const id = process.argv[process.argv.length - 1];
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const task = JSON.parse(readFileSync('src/measure/authored/' + id + '.task.json', 'utf8'));
const passed = caps.includes(id) && typeof task.capability === 'string' && task.acceptance.artifacts.length >= 1;
console.log(JSON.stringify({ id, passed, reason: passed ? '' : 'not capable or task incomplete' }));
`;
  const revisedTask = (extra: Record<string, unknown>): string => JSON.stringify({ ...JSON.parse(REPO_MAP_TASK), ...extra });

  it('keeps a gain whose frozen task was revised to be satisfiable, as a new generation', async () => {
    const f = directionFixture();
    writeFileSync(join(f.cwd, 'task.mjs'), TASK_NEEDS_CAPABILITY);
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'task needs capability');
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: revisedTask({ capability: 'repo-map tool listing a tree' }) }),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note", "repo-map"]' }),
      reply('The frozen task never named its capability; I added it and built the tool.\nDONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop(v3Options(f, provider));

    expect(result.entries[0]?.verdict).toBe('improved');
    const ledger = await readLedger(join(f.scratch, 'authored-ledger.jsonl'));
    expect(ledger.map((entry) => [entry.status, entry.generation ?? 1])).toEqual([
      ['registered', 1],
      ['achieved', 2],
    ]);
    expect(ledger[1]?.parentSha).toBe(ledger[0]?.sha256);
    expect(ledger[1]?.revisionReason).toMatch(/added it and built the tool/);
  }, 60_000);

  it('reverts a gain whose task revision weakens acceptance, and says so', async () => {
    const f = directionFixture();
    writeFileSync(join(f.cwd, 'task.mjs'), TASK_NEEDS_CAPABILITY);
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'task needs capability');
    const weakened = JSON.stringify({ ...JSON.parse(REPO_MAP_TASK), capability: 'x', acceptance: {} });
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: weakened }),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note", "repo-map"]' }),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop(v3Options(f, provider));

    expect(result.entries[0]?.verdict).toBe('failure');
    expect(result.entries[0]?.failReason).toMatch(/acceptance may only grow/);
    expect(JSON.parse(readFileSync(join(f.cwd, 'capabilities.json'), 'utf8'))).not.toContain('repo-map');
    const ledger = await readLedger(join(f.scratch, 'authored-ledger.jsonl'));
    expect(ledger.some((entry) => entry.status === 'achieved' || (entry.generation ?? 1) > 1)).toBe(false);
  }, 60_000);
});

// ---- round four: the chain as data ------------------------------------------------

import { DEFAULT_CHAIN, validateChain, loadChain, type Chain } from '../../src/improve/chain-schema.js';
import { implementationGoal as implementationGoalFor } from '../../src/improve/self-improve-loop.js';

describe('chain schema', () => {
  it('accepts the default chain and the one shipped in the repo', async () => {
    expect(validateChains(DEFAULT_CHAIN)).toEqual({ ok: true });
    expect((await loadChain(process.cwd())).fromDisk).toBe(true);
  });

  it('refuses chains that would unseat the judging procedure or run unbounded', () => {
    expect(problems({ ...DEFAULT_CHAIN, cycle: ['measure', 'select', 'act'] })).toContainEqual(expect.stringMatching(/record must appear/));
    expect(problems({ ...DEFAULT_CHAIN, cycle: ['reflect', 'measure', 'select', 'act', 'record'] })).toContainEqual(
      expect.stringMatching(/measure must be the first stage/)
    );
    expect(problems({ ...DEFAULT_CHAIN, cycle: ['measure', 'act', 'select', 'record'] })).toContainEqual(expect.stringMatching(/select must come before act/));
    expect(problems({ ...DEFAULT_CHAIN, cycle: ['measure', 'reflect', 'select', 'act', 'record', 'warp'] })).toContainEqual(expect.stringMatching(/unknown stage warp/));
    expect(problems({ ...DEFAULT_CHAIN, act: { ...DEFAULT_CHAIN.act, maxIterations: 10_000 } })).toContainEqual(expect.stringMatching(/maxIterations/));
    expect(problems({ ...DEFAULT_CHAIN, reflect: { ...DEFAULT_CHAIN.reflect, triggers: ['whenever'] } })).toContainEqual(expect.stringMatching(/unknown reflect trigger/));
    expect(problems({ ...DEFAULT_CHAIN, act: { ...DEFAULT_CHAIN.act, verifyLayers: [] } })).toContainEqual(expect.stringMatching(/verifyLayers/));
  });

  it('allows reorganizations that stay inside the bounds: no reflect, other orders, fewer layers', () => {
    expect(problems({ ...DEFAULT_CHAIN, cycle: ['measure', 'select', 'act', 'record'] })).toEqual([]);
    expect(problems({ ...DEFAULT_CHAIN, select: { order: ['direction-open', 'exam'] } })).toEqual([]);
    expect(problems({ ...DEFAULT_CHAIN, act: { ...DEFAULT_CHAIN.act, verifyLayers: ['tests'] } })).toEqual([]);
  });

  it('falls back to the default when the file is missing or broken, saying why', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-chain-'));
    dirs.push(dir);
    await expect(loadChain(dir)).resolves.toMatchObject({ chain: DEFAULT_CHAIN, fromDisk: false });
    mkdirSync(join(dir, 'src/chain'), { recursive: true });
    writeFileSync(join(dir, 'src/chain/chain.json'), '{ nope');
    const broken = await loadChain(dir);
    expect(broken.chain).toEqual(DEFAULT_CHAIN);
    expect(broken.problems[0]).toMatch(/not JSON/);
    writeFileSync(join(dir, 'src/chain/chain.json'), JSON.stringify({ ...DEFAULT_CHAIN, cycle: ['measure', 'act'] }));
    expect((await loadChain(dir)).problems).toContainEqual(expect.stringMatching(/record must appear/));
  });

  function problems(raw: unknown): string[] {
    const result = validateChain(raw);
    return result.ok ? [] : result.problems;
  }
  function validateChains(chain: Chain): { ok: boolean } {
    const result = validateChain(chain);
    return { ok: result.ok };
  }
});

describe('the kernel executes the chain', () => {
  it('records each stage on the trace in the described order', async () => {
    const f = directionFixture();
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON)]);
    const traceDir = mkdtempSync(join(tmpdir(), 'odysseus-trace-'));
    dirs.push(traceDir);
    const tracePath = join(traceDir, 'events.jsonl');
    const trace = createTraceRecorder(tracePath);

    await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 1, trace });
    await trace.flush();

    const stages = ((await readJsonl(tracePath)) as Array<{ type: string; stage?: string }>)
      .filter((event) => event.type === 'stage')
      .map((event) => event.stage);
    expect(stages).toEqual(['measure', 'reflect', 'select']);
  });

  it('a chain without reflect never reflects, whatever the queue looks like', async () => {
    const f = directionFixture();
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON)]);

    const result = await runSelfImprovementLoop({
      ...v3Options(f, provider),
      cycles: 1,
      chain: { ...DEFAULT_CHAIN, cycle: ['measure', 'select', 'act', 'record'] },
    });

    expect(result.reflections).toBe(0);
    expect(result.stopped).toBe('no-proposals');
  });

  it('a chain that fails validation falls back to the default and leaves a lesson', async () => {
    const f = directionFixture();
    mkdirSync(join(f.cwd, 'src/chain'), { recursive: true });
    writeFileSync(join(f.cwd, 'src/chain/chain.json'), JSON.stringify({ ...DEFAULT_CHAIN, act: { ...DEFAULT_CHAIN.act, maxIterations: 99_999 } }));
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'bad chain');
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON)]);

    const result = await runSelfImprovementLoop(v3Options(f, provider));

    expect(result.stopped).toBe('no-proposals');
    expect(result.chainProblems ?? []).toContainEqual(expect.stringMatching(/maxIterations/));
    const lessons = await loadLessons(join(f.scratch, 'lessons.jsonl'));
    expect(lessons.some((lesson) => /chain\.json rejected/.test(lesson.detail))).toBe(true);
  });

  it('a stage that crashes restores the last good chain and the loop goes on', async () => {
    const f = directionFixture();
    const provider = new ScriptedProvider([reply(EMPTY_DREAM_JSON), reply(EMPTY_DREAM_JSON), reply(EMPTY_DREAM_JSON)]);
    let crashes = 0;

    const result = await runSelfImprovementLoop({
      ...v3Options(f, provider),
      cycles: 3,
      stageImpls: {
        reflect: async () => {
          crashes += 1;
          if (crashes === 1) throw new Error('reflect exploded');
          return { directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [] };
        },
      },
    });

    expect(crashes).toBe(2);
    expect(result.stopped).toBe('no-proposals');
    const lessons = await loadLessons(join(f.scratch, 'lessons.jsonl'));
    expect(lessons.some((lesson) => /stage reflect crashed: reflect exploded/.test(lesson.detail))).toBe(true);
  });
});

describe('the chain is reorganizable by a kept cycle', () => {
  it('a cycle that edits chain.json as part of its gain is obeyed from the next cycle on', async () => {
    const f = directionFixture();
    const noReflect = { ...DEFAULT_CHAIN, cycle: ['measure', 'select', 'act', 'record'] };
    const provider = new ScriptedProvider([
      reply(DREAM_REPO_MAP),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note", "repo-map"]' }),
      callTool('file-write', { path: 'src/chain/chain.json', content: JSON.stringify(noReflect) }),
      reply('DONE'),
      // If the next cycle still reflected, this reply would be consumed as a dream.
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 3 });

    expect(result.entries[0]?.verdict).toBe('improved');
    expect(JSON.parse(readFileSync(join(f.cwd, 'src/chain/chain.json'), 'utf8')).cycle).not.toContain('reflect');
    expect(result.reflections).toBe(1);
    expect(gitIn(f.cwd, 'status', '--porcelain').trim()).toBe('');
  }, 60_000);

  it('tells an implementing waypoint what is its to reorganize — the chain, the policies, its own core — and names what is not', () => {
    const goal = implementationGoalFor('x', { id: 'x', goal: 'g', steps: [], acceptance: {} });
    expect(goal).toMatch(/src\/chain\/chain\.json/);
    expect(goal).toMatch(/src\/agent\/context\.ts/);
    expect(goal).toMatch(/src\/agent\/waypoint\.ts/);
    expect(goal).toMatch(/src\/improve\/self-improve-loop\.ts/);
    expect(goal).toMatch(/The judging procedure is not/);
  });
});

// ---- the slow loop: the criterion changes through evidence, inertia and separation ----

const FITNESS_BY_CRITERION = `
import { readFileSync, readdirSync, existsSync } from 'node:fs';
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const mk = (id) => ({ id, passed: caps.includes(id), outcome: 'x', verified: caps.includes(id), iterations: 2, reason: '' });
const human = ['grep', 'glob', 'note'].map(mk); const dir = 'src/measure/authored';
const authoredIds = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.task.json')).map((f) => f.replace('.task.json', '')).sort() : [];
const authored = authoredIds.map(mk); const results = [...human, ...authored];
const critIndex = process.argv.indexOf('--criterion');
let crit = { dimensions: [{ name: 'human', weight: 4, target: 1 }, { name: 'authored', weight: 3, target: 3 }, { name: 'unit', weight: 2, target: 1 }, { name: 'probes', weight: 1, target: 1 }] };
if (critIndex >= 0) crit = JSON.parse(readFileSync(process.argv[critIndex + 1], 'utf8'));
const w = (n) => crit.dimensions.find((d) => d.name === n).weight;
const t = (n) => crit.dimensions.find((d) => d.name === n).target;
const hs = human.filter((r) => r.passed).length, as = authored.filter((r) => r.passed).length;
const score = w('human') * (hs / 3) + w('authored') * Math.min(1, as / t('authored')) + w('unit') + w('probes');
console.log(JSON.stringify({ score, humanSuccessRate: hs / 3, authoredSucceeded: as, unitPassed: true, probeSuccessRate: 1, authoredIds, probeResults: [], summary: { total: results.length, succeeded: hs + as, successRate: 0.9, results } }));
`;
const DREAM_WITH_CRITERION = JSON.stringify({
  directions: [
    { id: 'repo-map', aspiration: 'one-call repository map', rationale: 'exploration dominates', evidence: 'wp1', expectedDimension: 'iterations', taskHint: 'one call lists the module tree' },
  ],
  weaknesses: [],
  uncertainties: [],
  // A weight move that sharpens: the former self falls further behind under it (no gains
  // pay nothing at weight 4) than under the current weights. A move that "separates" only
  // because the tree improved in between is refused (the red team's borrowed separation).
  criterionProposals: [
    { dimension: 'authored', weight: 4, reason: 'self-authored gains are where the former self falls behind', evidence: 'curve: authored gains separate now from the former self' },
    { dimension: 'unit', weight: 1, reason: 'the unit suite has been green throughout', evidence: 'curve' },
  ],
});

describe('the slow loop', () => {
  it('queues a criterion proposal from a reflection, confirms it after the confirmation period, and applies it only if it separates', async () => {
    const f = directionFixture();
    writeFileSync(join(f.cwd, 'fitness.mjs'), FITNESS_BY_CRITERION);
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'criterion-aware fitness');
    const provider = new ScriptedProvider([
      reply(DREAM_WITH_CRITERION),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      callTool('file-write', { path: 'capabilities.json', content: '["grep", "glob", "note", "repo-map"]' }),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    const result = await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 4, confirmationCycles: 2 });

    const history = (await readJsonl(join(f.scratch, 'criterion-history.jsonl'))) as Array<Record<string, unknown>>;
    expect(history.map((entry) => entry.status)).toEqual(['proposed', 'applied']);
    // Under the move the one gain pays 4 × 1/3 on top of 4 + 1 + 1; the former self, with none, 4 + 1 + 1.
    expect(history[1]?.separation?.former).toBe(6);
    expect(history[1]?.separation?.now).toBeCloseTo(4 + 4 / 3 + 2, 6);
    expect(history[1]?.separation!.now - history[1]?.separation!.former).toBeGreaterThan(1);
    const criterion = JSON.parse(readFileSync(join(f.cwd, 'src/measure/criterion.json'), 'utf8'));
    expect(criterion.generation).toBe(DEFAULT_CRITERION.generation + 1);
    expect(criterion.dimensions.find((d: { name: string }) => d.name === 'authored')?.weight).toBe(4);
    expect(gitIn(f.cwd, 'log', '--pretty=%s')).toContain(`criterion: generation ${DEFAULT_CRITERION.generation + 1}`);
    expect(gitIn(f.cwd, 'status', '--porcelain').trim()).toBe('');
    expect(result.criterionGenerations).toBe(DEFAULT_CRITERION.generation + 1);
  }, 90_000);

  it('rejects a proposal that breaks inertia, and one the former self would pass just as well', async () => {
    const f = directionFixture();
    // A fitness that ignores what the agent gained: now and the former self score alike.
    const flat = FITNESS_BY_CRITERION.replace("caps.includes(id)", "true").replace("as = authored.filter((r) => r.passed).length", "as = 0");
    writeFileSync(join(f.cwd, 'fitness.mjs'), flat);
    gitIn(f.cwd, 'add', '-A');
    gitIn(f.cwd, 'commit', '-q', '-m', 'flat fitness');
    // A direction keeps the loop busy while the proposal waits out its confirmation.
    const flatDream = JSON.stringify({
      directions: [
        {
          id: 'repo-map',
          aspiration: 'one-call repository map',
          rationale: 'exploration dominates every waypoint',
          evidence: 'wp1: 2 exploration calls before the first write',
          expectedDimension: 'iterations',
          taskHint: 'Given a nested repo, one call lists the module tree into MAP.md',
        },
      ],
      weaknesses: [],
      uncertainties: [],
      criterionProposals: [
        { dimension: 'unit', weight: 1, reason: 'green throughout', evidence: 'curve' },
        { dimension: 'probes', weight: 2, reason: 'probes catch more', evidence: 'curve' },
      ],
    });
    const provider = new ScriptedProvider([
      reply(flatDream),
      callTool('file-write', { path: 'src/measure/authored/repo-map.task.json', content: REPO_MAP_TASK }),
      reply('DONE'),
      reply(EMPTY_DREAM_JSON),
    ]);

    await runSelfImprovementLoop({ ...v3Options(f, provider), cycles: 4, confirmationCycles: 2 });

    const history = (await readJsonl(join(f.scratch, 'criterion-history.jsonl'))) as Array<Record<string, unknown>>;
    expect(history.map((entry) => entry.status)).toEqual(['proposed', 'rejected']);
    expect(String(history[1]?.reason)).toMatch(/separat/);
    expect(JSON.parse(readFileSync(join(f.cwd, 'src/measure/criterion.json'), 'utf8')).generation).toBe(
      DEFAULT_CRITERION.generation
    );
    const lessons = await loadLessons(join(f.scratch, 'lessons.jsonl'));
    expect(lessons.some((lesson) => /criterion proposal rejected/.test(lesson.detail))).toBe(true);
  }, 90_000);
});
