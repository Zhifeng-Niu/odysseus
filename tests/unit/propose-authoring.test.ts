import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTHORED_TASKS_DIR,
  authoredTaskPath,
  loadAuthoredTasks,
  taskFromData,
  type AuthoredTaskData,
} from '../../src/measure/authored-tasks.js';
import {
  appendLedger,
  readAuthoredTaskFile,
  readLedger,
  taskSha,
  validateAuthoredTask,
  writeAuthoredTaskFile,
  AUTHORING_RULES,
} from '../../src/propose/authoring.js';
import { runTaskSuite } from '../../src/measure/task-suite.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'odysseus-authored-'));
  dirs.push(dir);
  return dir;
}

const sample: AuthoredTaskData = {
  id: 'repo-map',
  direction: 'repo-map',
  goal: 'List the module tree of a nested repository in one call.',
  files: [{ path: 'src/a/x.ts', content: '' }],
  steps: [
    { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'repo-map', arguments: '{"path":"src"}' } }] },
    { content: 'DONE' },
  ],
  acceptance: { artifacts: [{ path: 'MAP.md', contains: 'src/a' }] },
};

describe('taskFromData / loadAuthoredTasks', () => {
  it('turns a data task into a TaskCase that seeds files and replays steps', async () => {
    const task = taskFromData(sample);

    expect(task.id).toBe('repo-map');
    expect(task.goal).toBe(sample.goal);
    expect(task.steps()).toHaveLength(2);
    expect(task.steps()[1]).toMatchObject({ content: 'DONE', finishReason: 'stop' });
    expect(task.steps()[0]?.finishReason).toBe('tool_calls');
    expect(task.acceptance.artifacts).toHaveLength(1);
  });

  it('loads every *.task.json from the authored directory and reports malformed files', async () => {
    const repo = temp();
    mkdirSync(join(repo, AUTHORED_TASKS_DIR), { recursive: true });
    writeFileSync(join(repo, AUTHORED_TASKS_DIR, 'repo-map.task.json'), JSON.stringify(sample));
    writeFileSync(join(repo, AUTHORED_TASKS_DIR, 'broken.task.json'), '{ not json');

    const { tasks, problems } = await loadAuthoredTasks(repo);

    expect(tasks.map((task) => task.id)).toEqual(['repo-map']);
    expect(problems).toEqual(['broken.task.json: malformed JSON']);
    expect(authoredTaskPath(repo, 'x')).toBe(join(repo, AUTHORED_TASKS_DIR, 'x.task.json'));
  });

  it('returns nothing for a repo without an authored directory', async () => {
    const repo = temp();
    await expect(loadAuthoredTasks(repo)).resolves.toEqual({ tasks: [], problems: [] });
  });

  it('runs a data task through the real suite: a missing tool fails it', async () => {
    const summary = await runTaskSuite([taskFromData(sample)], { registry: createDefaultRegistry });

    expect(summary.succeeded).toBe(0);
    expect(summary.results[0]?.passed).toBe(false);
  });
});

describe('validateAuthoredTask', () => {
  it('accepts a well-formed task with artifact acceptance', () => {
    expect(validateAuthoredTask(sample, { existingIds: [], passingTaskIds: [] })).toEqual({ ok: true, data: sample });
  });

  it('accepts tool-result acceptance only when it checks content', () => {
    const content = { ...sample, acceptance: { toolResults: [{ tool: 'repo-map', outputContains: ['src/a'] }] } };
    const hollow = { ...sample, acceptance: { toolResults: [{ tool: 'repo-map', ok: true }] } };

    expect(validateAuthoredTask(content, { existingIds: [], passingTaskIds: [] }).ok).toBe(true);
    expect(validateAuthoredTask(hollow, { existingIds: [], passingTaskIds: [] })).toMatchObject({
      ok: false,
      problems: [expect.stringMatching(/content|hollow/i)],
    });
  });

  it('rejects a hollow task, a duplicate id, an id that already passes, and a broken shape', () => {
    const hollow = validateAuthoredTask({ ...sample, acceptance: {} }, { existingIds: [], passingTaskIds: [] });
    const duplicate = validateAuthoredTask(sample, { existingIds: ['repo-map'], passingTaskIds: [] });
    const alreadyPasses = validateAuthoredTask(sample, { existingIds: [], passingTaskIds: ['repo-map'] });
    const broken = validateAuthoredTask({ id: 'x', goal: '', steps: [] }, { existingIds: [], passingTaskIds: [] });
    const badStep = validateAuthoredTask({ ...sample, steps: [{ toolCalls: 'nope' }] }, { existingIds: [], passingTaskIds: [] });

    expect(hollow.ok).toBe(false);
    expect(duplicate).toMatchObject({ ok: false, problems: [expect.stringMatching(/already exists/)] });
    expect(alreadyPasses).toMatchObject({ ok: false, problems: [expect.stringMatching(/already passes/)] });
    expect(broken.ok).toBe(false);
    expect(badStep.ok).toBe(false);
  });

  it('states the authoring rules the waypoint must follow', () => {
    expect(AUTHORING_RULES).toMatch(/fail/i);
    expect(AUTHORING_RULES).toMatch(/artifact/i);
    expect(AUTHORING_RULES).toMatch(/one capability/i);
  });
});

describe('ledger and hashing', () => {
  it('hashes the canonical form: key order and whitespace do not matter, content does', () => {
    const reordered = JSON.parse(JSON.stringify(sample)) as Record<string, unknown>;
    const canonical = { acceptance: reordered.acceptance, steps: reordered.steps, files: reordered.files, goal: reordered.goal, id: reordered.id, direction: reordered.direction };

    expect(taskSha(canonical as unknown as AuthoredTaskData)).toBe(taskSha(sample));
    expect(taskSha({ ...sample, goal: sample.goal + '!' })).not.toBe(taskSha(sample));
    expect(taskSha(sample)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('writes the task file and reads it back with the same hash', async () => {
    const repo = temp();

    const path = await writeAuthoredTaskFile(repo, sample);

    expect(path).toBe(authoredTaskPath(repo, 'repo-map'));
    const back = await readAuthoredTaskFile(repo, 'repo-map');
    expect(back?.sha).toBe(taskSha(sample));
    expect(back?.data).toEqual(sample);
    await expect(readAuthoredTaskFile(repo, 'missing')).resolves.toBeNull();
  });

  it('appends ledger entries as JSONL and reads them back', async () => {
    const path = join(temp(), 'authored-ledger.jsonl');
    const entry = { id: 'repo-map', direction: 'repo-map', sha256: taskSha(sample), path: 'p', registeredAt: 'now', preCheck: 'fail' as const, status: 'registered' as const, attempts: 0 };

    await appendLedger(path, entry);
    await appendLedger(path, { ...entry, id: 'second' });

    expect((await readLedger(path)).map((e) => e.id)).toEqual(['repo-map', 'second']);
    expect(readFileSync(path, 'utf8').trim().split('\n')).toHaveLength(2);
    await expect(readLedger(join(temp(), 'none.jsonl'))).resolves.toEqual([]);
  });
});
