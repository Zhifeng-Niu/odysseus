import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptanceGrew,
  evaluateTaskRevision,
  readTaskAt,
  withWorktree,
} from '../../src/improve/task-revision.js';
import { appendLedger, readLedger, taskSha, writeAuthoredTaskFile } from '../../src/propose/authoring.js';
import type { AuthoredTaskData } from '../../src/measure/authored-tasks.js';
import { makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function repo(): string {
  const dir = makeGitRepo();
  dirs.push(dir);
  return dir;
}
function commit(cwd: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd });
}

const original: AuthoredTaskData = {
  id: 'repo-map',
  goal: 'List the module tree.',
  steps: [
    { toolCalls: [{ id: 'c1', type: 'function', function: { name: 'repo-map', arguments: '{"path":"src"}' } }] },
    { content: 'DONE' },
  ],
  acceptance: { artifacts: [{ path: 'MAP.md', contains: 'src/a' }] },
};
const grown: AuthoredTaskData = {
  ...original,
  capability: 'repo-map tool',
  acceptance: {
    artifacts: [{ path: 'MAP.md', contains: 'src/a' }, { path: 'MAP.md', contains: 'src/b' }],
  },
};
const weakened: AuthoredTaskData = {
  ...original,
  acceptance: { artifacts: [] },
};
const hollow: AuthoredTaskData = {
  ...original,
  acceptance: { toolResults: [{ tool: 'repo-map', ok: true }] },
};

describe('acceptanceGrew', () => {
  it('accepts a revision whose acceptance still contains every original clause', () => {
    expect(acceptanceGrew(original, grown)).toEqual({ ok: true });
    expect(acceptanceGrew(original, original)).toEqual({ ok: true });
  });

  it('rejects a revision that drops or hollows a clause', () => {
    expect(acceptanceGrew(original, weakened)).toMatchObject({ ok: false });
    expect(acceptanceGrew(original, hollow)).toMatchObject({ ok: false });
  });

  it('treats an array contains as all of its fragments, and tool-result checks as their items', () => {
    const withArray: AuthoredTaskData = {
      ...original,
      acceptance: { artifacts: [{ path: 'MAP.md', contains: ['src/a', 'extra'] }] },
    };
    const dropsOne: AuthoredTaskData = {
      ...original,
      acceptance: { artifacts: [{ path: 'MAP.md', contains: 'src/b' }] },
    };
    const toolCheck: AuthoredTaskData = {
      ...original,
      acceptance: {
        artifacts: original.acceptance.artifacts,
        toolResults: [{ tool: 'repo-map', outputContains: ['src'] }],
      },
    };
    const dropsToolCheck: AuthoredTaskData = { ...original, acceptance: { artifacts: original.acceptance.artifacts } };

    expect(acceptanceGrew(original, withArray).ok).toBe(true);
    expect(acceptanceGrew(original, dropsOne).ok).toBe(false);
    expect(acceptanceGrew(original, toolCheck).ok).toBe(true);
    expect(acceptanceGrew(dropsToolCheck, original).ok).toBe(false);
  });
});

describe('withWorktree / readTaskAt', () => {
  it('checks out an old commit into a throwaway worktree and reads the task as it was then', async () => {
    const cwd = repo();
    await writeAuthoredTaskFile(cwd, original);
    commit(cwd, 'frozen');
    const frozenSha = (await readTaskAt(cwd, 'HEAD', 'repo-map'))?.sha;
    await writeAuthoredTaskFile(cwd, grown);
    commit(cwd, 'revised');

    const old = await readTaskAt(cwd, 'HEAD~1', 'repo-map');
    expect(old?.sha).toBe(frozenSha);
    expect(old?.data.acceptance.artifacts).toHaveLength(1);

    const seen: string[] = [];
    await withWorktree(cwd, 'HEAD~1', async (dir) => {
      seen.push(dir);
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()).toBe(
        execFileSync('git', ['rev-parse', 'HEAD~1'], { cwd, encoding: 'utf8' }).trim()
      );
    });
    expect(seen).toHaveLength(1);
    expect(execFileSync('git', ['worktree', 'list'], { cwd, encoding: 'utf8' })).not.toContain(seen[0] ?? '');
  });
});

describe('evaluateTaskRevision', () => {
  it('accepts a revision that only grows acceptance and still separates old from new', async () => {
    const cwd = repo();
    // "capabilities" decide whether the task passes; the task command is a script in the repo.
    writeFileSync(join(cwd, 'capabilities.json'), '[]');
    writeFileSync(
      join(cwd, 'task.mjs'),
      `import { readFileSync } from 'node:fs';
const caps = JSON.parse(readFileSync('capabilities.json', 'utf8'));
const task = JSON.parse(readFileSync('src/measure/authored/repo-map.task.json', 'utf8'));
const wanted = task.acceptance.artifacts.map((a) => a.contains).flat().length;
console.log(JSON.stringify({ id: 'repo-map', passed: caps.includes('repo-map') && wanted >= 1, reason: '' }));`
    );
    await writeAuthoredTaskFile(cwd, original);
    commit(cwd, 'frozen');
    const frozenSha = taskSha(original);

    // The implementation: revises the task (grows it) and adds the capability.
    await writeAuthoredTaskFile(cwd, grown);
    writeFileSync(join(cwd, 'capabilities.json'), '["repo-map"]');

    const verdict = await evaluateTaskRevision(cwd, {
      taskId: 'repo-map',
      frozenSha,
      startRef: 'HEAD',
      taskCommand: ['node', 'task.mjs'],
      reason: 'the frozen task never seeded the script it runs',
    });

    expect(verdict).toMatchObject({ accepted: true, newSha: taskSha(grown), generation: 2 });
    expect((await readTaskAt(cwd, 'HEAD', 'repo-map'))?.sha).toBe(frozenSha);
  });

  it('rejects a revision that weakens acceptance, even if it separates', async () => {
    const cwd = repo();
    writeFileSync(join(cwd, 'capabilities.json'), '["repo-map"]');
    writeFileSync(join(cwd, 'task.mjs'), `console.log(JSON.stringify({ id: 'repo-map', passed: true, reason: '' }));`);
    await writeAuthoredTaskFile(cwd, original);
    commit(cwd, 'frozen');
    await writeAuthoredTaskFile(cwd, weakened);

    const verdict = await evaluateTaskRevision(cwd, {
      taskId: 'repo-map',
      frozenSha: taskSha(original),
      startRef: 'HEAD',
      taskCommand: ['node', 'task.mjs'],
      reason: 'make it easy',
    });

    expect(verdict).toMatchObject({ accepted: false });
    expect(verdict.reason).toMatch(/acceptance may only grow/);
  });

  it('rejects a revision that the old harness would already pass: that is not a separation', async () => {
    const cwd = repo();
    // The task command passes whenever the task's acceptance is empty of artifacts — the old harness too.
    writeFileSync(
      join(cwd, 'task.mjs'),
      `import { readFileSync } from 'node:fs';
const task = JSON.parse(readFileSync('src/measure/authored/repo-map.task.json', 'utf8'));
console.log(JSON.stringify({ id: 'repo-map', passed: task.steps.length <= 1, reason: '' }));`
    );
    await writeAuthoredTaskFile(cwd, original);
    commit(cwd, 'frozen');
    const shorterSteps: AuthoredTaskData = { ...original, steps: [{ content: 'DONE' }] };
    await writeAuthoredTaskFile(cwd, shorterSteps);

    const verdict = await evaluateTaskRevision(cwd, {
      taskId: 'repo-map',
      frozenSha: taskSha(original),
      startRef: 'HEAD',
      taskCommand: ['node', 'task.mjs'],
      reason: 'fewer steps',
    });

    expect(verdict.accepted).toBe(false);
    expect(verdict.reason).toMatch(/old harness|before/);
  });

  it('records an accepted revision as a new generation with its parent and reason', async () => {
    const ledgerPath = join(mkdtempSync(join(tmpdir(), 'odysseus-ledger-')), 'authored-ledger.jsonl');
    dirs.push(join(ledgerPath, '..'));
    await appendLedger(ledgerPath, { id: 'repo-map', sha256: 'a'.repeat(64), path: 'p', registeredAt: 't', preCheck: 'fail', status: 'achieved', attempts: 1 });
    await appendLedger(ledgerPath, {
      id: 'repo-map',
      sha256: 'b'.repeat(64),
      path: 'p',
      registeredAt: 't2',
      preCheck: 'fail',
      status: 'achieved',
      attempts: 1,
      generation: 2,
      parentSha: 'a'.repeat(64),
      revisionReason: 'the frozen task never seeded the script it runs',
    });

    const entries = await readLedger(ledgerPath);

    expect(entries[1]).toMatchObject({ generation: 2, parentSha: 'a'.repeat(64), revisionReason: expect.stringContaining('seeded') });
  });
});
