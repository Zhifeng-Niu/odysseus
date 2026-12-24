import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as os from 'node:os';
import { TaskLintTool } from '../../src/tools/task-lint.js';

// Unit tests for the authoring-path gradability lint (direction: authoring-gradability-lint).
// task-lint treats a task JSON as self-contained: its own files[] entries are the seeded sandbox.

const rebaselineShape = {
  id: 'rebaseline-shaped-fixture',
  direction: 'rebaseline-shaped-fixture',
  goal: 'Reword note.txt so its final content matches the acceptance check (rebaseline shape: end state equals the seed).',
  capability: 'example fixture used to exercise the authoring-path gradability lint',
  files: [{ path: 'note.txt', content: 'status: baseline\nowner: core-platform\n' }],
  steps: [
    {
      toolCalls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'file-edit',
            arguments:
              '{"path": "note.txt", "oldString": "status: baseline", "newString": "status: baseline"}',
          },
        },
      ],
    },
    {
      toolCalls: [
        {
          id: 'c2',
          type: 'function',
          function: {
            name: 'file-write',
            arguments:
              '{"path": "scripts/patch.mjs", "content": "console.log(\'apply-rebaseline\');\\n"}',
          },
        },
      ],
    },
    { content: 'DONE' },
  ],
  acceptance: {
    artifacts: [
      { path: 'note.txt', contains: ['status: baseline', 'owner: core-platform'] },
      { path: 'scripts/patch.mjs', contains: ['apply-rebaseline'] },
    ],
  },
};

const gradableShape = {
  id: 'gradable-fixture',
  direction: 'gradable-fixture',
  goal: 'Bump the reported total so the final content differs from the seed.',
  capability: 'example fixture used to exercise the authoring-path gradability lint',
  files: [{ path: 'inputs/report.txt', content: 'totals: 41\n' }],
  steps: [
    {
      toolCalls: [
        {
          id: 'c1',
          type: 'function',
          function: {
            name: 'file-edit',
            arguments: '{"path": "inputs/report.txt", "oldString": "totals: 41", "newString": "totals: 42"}',
          },
        },
      ],
    },
    { content: 'DONE' },
  ],
  acceptance: {
    artifacts: [{ path: 'inputs/report.txt', contains: ['totals: 42'] }],
  },
};

describe('task-lint (authoring-path gradability precheck)', () => {
  const tool = new TaskLintTool();
  const dir = join(os.tmpdir(), `task-lint-tests-${process.pid}`);

  function setup(): void {
    mkdirSync(join(dir, 'fixtures'), { recursive: true });
    writeFileSync(join(dir, 'fixtures', 'rebaseline-shaped.task.json'), JSON.stringify(rebaselineShape, null, 2));
    writeFileSync(join(dir, 'fixtures', 'gradable.task.json'), JSON.stringify(gradableShape, null, 2));
  }

  it('rejects a rebaseline-shaped task: artifact end state equals seeded content and a step writes outside the sandbox', async () => {
    setup();
    const res = await tool.execute({ path: 'fixtures/rebaseline-shaped.task.json' }, { cwd: dir });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toContain('reject: 2 findings');
    expect(res.value).toContain('note.txt');
    expect(res.value).toContain('end state equals seeded content');
    expect(res.value).toContain('scripts/patch.mjs');
    expect(res.value).toContain('not in seeded sandbox');
  });

  it('accepts a gradable task with zero findings', async () => {
    setup();
    const res = await tool.execute({ path: 'fixtures/gradable.task.json' }, { cwd: dir });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value).toContain('ok: 0 findings');
    expect(res.value).not.toContain('reject:');
  });

  it('reports an error for a missing task file (still ok=false, no throw)', async () => {
    const res = await tool.execute({ path: 'fixtures/does-not-exist.task.json' }, { cwd: dir });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('not found');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });
});
