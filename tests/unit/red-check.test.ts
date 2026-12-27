import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RedCheckTool, redCheck } from '../../src/tools/red-check.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { createTempRepo } from '../../src/measure/temp-repo.js';
import type { AuthoredTaskData } from '../../src/measure/authored-tasks.js';

// Unit tests for the red-check tool (direction: authoring-red-check).
// red-check replays a pending authored-task file against a sandbox built from the current
// harness and reports whether the draft's acceptance already passes — the in-run form of the
// fitness gate's post-hoc "already passes" judgment.

const dirs: string[] = [];
async function sandbox(): Promise<string> {
  const dir = await createTempRepo();
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rmSync(dir, { recursive: true, force: true });
});

function writeTask(root: string, data: AuthoredTaskData): string {
  mkdirSync(join(root, 'drafts'), { recursive: true });
  const path = join(root, 'drafts', `${data.id}.task.json`);
  writeFileSync(path, JSON.stringify(data), 'utf8');
  return path;
}

const greenDraft: AuthoredTaskData = {
  id: 'green-draft',
  direction: 'green-draft',
  goal: 'Read the seeded handoff note.',
  capability: 'fixture: a draft whose acceptance is satisfied by its own seed',
  files: [{ path: '.odysseus/handoff.md', content: 'resume: fix the ranged-read off-by-one\n' }],
  steps: [
    {
      toolCalls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'file-read', arguments: '{"path":".odysseus/handoff.md"}' },
        },
      ],
    },
    { content: 'DONE' },
  ],
  acceptance: { artifacts: [{ path: '.odysseus/handoff.md', contains: 'ranged-read off-by-one' }] },
};

const redDraft: AuthoredTaskData = {
  id: 'red-draft',
  direction: 'red-draft',
  goal: 'Use the resume tool to read the handoff note.',
  capability: 'fixture: a draft whose script needs a tool the harness does not have',
  files: [{ path: '.odysseus/handoff.md', content: 'resume: fix the ranged-read off-by-one\n' }],
  steps: [
    {
      toolCalls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'no-such-tool', arguments: '{"path":".odysseus/handoff.md"}' },
        },
      ],
    },
    { content: 'DONE' },
  ],
  acceptance: {
    artifacts: [{ path: 'resume.txt', contains: 'ranged-read off-by-one' }],
    toolResults: [{ tool: 'no-such-tool', outputContains: ['ranged-read off-by-one'] }],
  },
};

describe('red-check', () => {
  it('reports passed:true for a draft whose acceptance already passes', async () => {
    const root = await sandbox();
    const path = writeTask(root, greenDraft);

    const verdict = await redCheck(path, root);

    expect(verdict.id).toBe('green-draft');
    expect(verdict.passed).toBe(true);
    expect(verdict.failedChecks).toEqual([]);
    expect(verdict.path).toBe(path);
    expect(verdict.outcome).toBe('success');
    expect(verdict.summary).toContain('not a direction');
  });

  it('reports passed:false with failedChecks for a draft that is genuinely red', async () => {
    const root = await sandbox();
    const path = writeTask(root, redDraft);

    const verdict = await redCheck(path, root);

    expect(verdict.id).toBe('red-draft');
    // The unknown tool does not abort the run (its error is fed back and the script continues to
    // DONE) — exactly like the fitness gate, the verdict is decided by acceptance, not outcome.
    expect(verdict.passed).toBe(false);
    expect(verdict.failedChecks.length).toBeGreaterThan(0);
    expect(verdict.failedChecks.join('\n')).toMatch(/resume\.txt|no-such-tool/);
    expect(verdict.summary).toContain('red-draft');
  });

  it('never writes into the workspace it checks from', async () => {
    const root = await sandbox();
    const path = writeTask(root, greenDraft);
    writeFileSync(join(root, 'untouched.txt'), 'before\n', 'utf8');

    await redCheck(path, root, { registry: createDefaultRegistry() });

    expect(await import('node:fs').then((fs) => fs.readFileSync(join(root, 'untouched.txt'), 'utf8'))).toBe(
      'before\n',
    );
    expect(await import('node:fs').then((fs) => fs.existsSync(join(root, '.odysseus', 'notes.jsonl')))).toBe(false);
  });

  it('throws RedCheckError when the task file does not exist', async () => {
    const root = await sandbox();
    await expect(redCheck(join(root, 'drafts', 'missing.task.json'), root)).rejects.toThrow(/cannot read task file/);
  });

  it('throws RedCheckError when the task file is not valid JSON', async () => {
    const root = await sandbox();
    mkdirSync(join(root, 'drafts'), { recursive: true });
    const path = join(root, 'drafts', 'broken.task.json');
    writeFileSync(path, '{ not json', 'utf8');
    await expect(redCheck(path, root)).rejects.toThrow(/not valid JSON/);
  });
});

describe('RedCheckTool', () => {
  it('is registered in the default registry and is read-only', () => {
    const registry = createDefaultRegistry();
    const tool = registry.get('red-check');
    expect(tool).toBeInstanceOf(RedCheckTool);
    expect(tool!.mutates()).toBe(false);
  });

  it('returns a JSON verdict with passed:true for a green draft', async () => {
    const root = await sandbox();
    const path = writeTask(root, greenDraft);

    const result = await new RedCheckTool().execute({ path }, { cwd: root });

    expect(result.ok).toBe(true);
    const verdict = JSON.parse(result.value) as { id: string; passed: boolean; failedChecks: string[] };
    expect(verdict.id).toBe('green-draft');
    expect(verdict.passed).toBe(true);
    expect(result.value).toContain('"passed":true');
  });

  it('returns ok:false for a missing path argument or an unreadable file', async () => {
    const tool = new RedCheckTool();
    const root = await sandbox();
    expect((await tool.execute({}, { cwd: root })).ok).toBe(false);
    expect((await tool.execute({ path: join(root, 'nope.task.json') }, { cwd: root })).ok).toBe(false);
  });
});
