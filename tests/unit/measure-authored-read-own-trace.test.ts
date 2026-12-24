import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { copySupportScripts, taskFromData } from '../../src/measure/authored-tasks.js';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

describe('copySupportScripts', () => {
  it('copies repo support scripts into the sandbox root', () => {
    const repo = scratch('read-own-trace-repo-');
    const sandbox = scratch('read-own-trace-sandbox-');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    writeFileSync(join(repo, 'scripts', 'read-own-trace.mjs'), 'console.log("hi");');

    const copied = copySupportScripts(repo, sandbox);

    expect(copied).toEqual(['scripts/read-own-trace.mjs']);
    expect(existsSync(join(sandbox, 'scripts', 'read-own-trace.mjs'))).toBe(true);
    rmSync(repo, { recursive: true, force: true });
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('returns empty when the repo has no scripts dir', () => {
    const repo = scratch('read-own-trace-bare-');
    const sandbox = scratch('read-own-trace-sandbox-');
    expect(copySupportScripts(repo, sandbox)).toEqual([]);
    rmSync(repo, { recursive: true, force: true });
    rmSync(sandbox, { recursive: true, force: true });
  });
});

describe('taskFromData seed', () => {
  it('seeds data.files plus repo support scripts into the sandbox', () => {
    const repo = scratch('read-own-trace-repo2-');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    writeFileSync(join(repo, 'scripts', 'read-own-trace.mjs'), 'console.log("seeded");');
    const task = taskFromData(
      {
        id: 'seed-test',
        direction: 'seed-test',
        goal: 'seed test',
        capability: 'seed test',
        files: [{ path: '.odysseus/fixtures/events.jsonl', content: '{"type":"waypoint-start"}\n' }],
        steps: [],
        acceptance: { artifacts: [] },
      },
      repo
    );

    const sandbox = scratch('read-own-trace-sandbox2-');
    task.seed?.(sandbox);

    expect(existsSync(join(sandbox, '.odysseus/fixtures/events.jsonl'))).toBe(true);
    expect(existsSync(join(sandbox, 'scripts/read-own-trace.mjs'))).toBe(true);
    rmSync(repo, { recursive: true, force: true });
    rmSync(sandbox, { recursive: true, force: true });
  });
});

describe('scripts/read-own-trace.mjs', () => {
  it('emits the per-waypoint table from fixture artifacts', () => {
    const taskPath = join(
      repoRoot,
      'src',
      'measure',
      'authored',
      'read-own-trace.task.json'
    );
    const task = JSON.parse(readFileSync(taskPath, 'utf8'));
    const work = scratch('read-own-trace-run-');
    for (const file of task.files) {
      mkdirSync(dirname(join(work, file.path)), { recursive: true });
      writeFileSync(join(work, file.path), file.content);
    }
    execFileSync('node', [
      join(repoRoot, 'scripts', 'read-own-trace.mjs'),
      '--trace',
      join(work, '.odysseus/fixtures/events.jsonl'),
      '--lessons',
      join(work, '.odysseus/fixtures/lessons.jsonl'),
      '--curve',
      join(work, '.odysseus/fixtures/curve.jsonl'),
      '--out',
      join(work, '.odysseus/waypoint-stats.md'),
    ]);
    const table = readFileSync(join(work, '.odysseus/waypoint-stats.md'), 'utf8');
    expect(table).toContain('| wp-1 | locate replay adapter seam | 2 | 2 | success | +0.412 |');
    expect(table).toContain('| wp-2 | harden retry budget | 3 | 3 | success | +2.200 |');
    expect(table).toContain('| wp-3 | wire curve export flag | 1 | 1 | success | +0.200 |');
    expect(table).toContain('| total | 3 waypoints | 6 | 6 | 3 success, 0 failed | +2.812 |');
    rmSync(work, { recursive: true, force: true });
  });
});
