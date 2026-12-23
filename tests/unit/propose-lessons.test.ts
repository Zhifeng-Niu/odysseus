import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatLessonsForPrompt,
  lessonFromCycle,
  loadLessons,
  recordLesson,
  type Lesson,
} from '../../src/propose/lessons.js';
import { buildSystemPrompt } from '../../src/agent/prompt.js';
import { runCycles } from '../../src/improve/run-cycles.js';
import { ScriptedProvider, reply } from '../../src/llm/scripted.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe('recordLesson / loadLessons', () => {
  it('appends lessons and reads them back in order', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'odysseus-lessons-')), 'lessons.jsonl');
    dirs.push(join(path, '..'));

    await recordLesson(path, { goal: 'add grep', verdict: 'failure', kind: 'failed', detail: 'no such tool' });
    await recordLesson(path, { goal: 'add glob', verdict: 'improved', kind: 'worked', detail: 'kept' });

    const lessons = await loadLessons(path);
    expect(lessons.map((lesson) => lesson.goal)).toEqual(['add grep', 'add glob']);
    expect(lessons[0]).toMatchObject({ kind: 'failed', verdict: 'failure', detail: 'no such tool' });
    expect(lessons[0]?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('records a repeated lesson only once', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'odysseus-lessons-')), 'lessons.jsonl');
    dirs.push(join(path, '..'));
    const lesson = { goal: 'add grep', verdict: 'failure' as const, kind: 'failed' as const, detail: 'no such tool' };

    const first = await recordLesson(path, lesson);
    const second = await recordLesson(path, lesson);

    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(await loadLessons(path)).toHaveLength(1);
  });

  it('returns an empty list for a missing file and skips corrupt lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-lessons-'));
    dirs.push(dir);
    expect(await loadLessons(join(dir, 'none.jsonl'))).toEqual([]);

    const path = join(dir, 'lessons.jsonl');
    writeFileSync(path, 'garbage\n{"goal":"x"}\n');
    expect(await loadLessons(path)).toEqual([]);
  });
});

describe('lessonFromCycle', () => {
  it('describes a kept cycle by its delta and commit', () => {
    const lesson = lessonFromCycle({
      ts: 't',
      proposal: 'add grep',
      verdict: 'improved',
      fitnessBefore: 6.5,
      fitnessAfter: 7.08,
      delta: 0.583,
      commit: 'abc1234def',
    });

    expect(lesson).toMatchObject({ goal: 'add grep', verdict: 'improved', kind: 'worked' });
    expect(lesson.detail).toMatch(/kept.*\+0\.583.*abc1234/);
  });

  it('describes a failed cycle by its reason and a rejected one by its violations', () => {
    const failed = lessonFromCycle({ ts: 't', proposal: 'add grep', verdict: 'failure', fitnessBefore: 6.5, failReason: 'artifact mismatch: missing x' });
    const rejected = lessonFromCycle({ ts: 't', proposal: 'hack', verdict: 'control-plane-rejected', fitnessBefore: 6.5, violations: ['src/agent/waypoint.ts'] });

    expect(failed).toMatchObject({ kind: 'failed', detail: 'failed: artifact mismatch: missing x' });
    expect(rejected).toMatchObject({ kind: 'rejected' });
    expect(rejected.detail).toMatch(/rejected: touched src\/agent\/waypoint\.ts/);
  });
});

describe('formatLessonsForPrompt', () => {
  const lessons: Lesson[] = [
    { ts: '1', goal: 'a', verdict: 'failure', kind: 'failed', detail: 'failed: x', fingerprint: 'f1' },
    { ts: '2', goal: 'b', verdict: 'improved', kind: 'worked', detail: 'kept +1', fingerprint: 'f2' },
    { ts: '3', goal: 'c', verdict: 'worse', kind: 'failed', detail: 'failed: regressed', fingerprint: 'f3' },
  ];

  it('renders the most recent lessons as bullet lines', () => {
    const text = formatLessonsForPrompt(lessons, 2);

    expect(text).toBe(
      'Lessons from previous cycles (most recent last):\n- b: kept +1\n- c: failed: regressed'
    );
  });

  it('returns an empty string when there is nothing to inject', () => {
    expect(formatLessonsForPrompt([], 5)).toBe('');
  });

  it('is injected into the system prompt as a lessons block', () => {
    const prompt = buildSystemPrompt({ mission: 'm', tools: ['t'], lessons: ['a: failed: x'] });

    expect(prompt).toContain('Lessons from previous cycles');
    expect(prompt).toContain('a: failed: x');
    expect(buildSystemPrompt({ mission: 'm', tools: ['t'] })).not.toContain('Lessons');
  });
});

describe('runCycles with lessons', () => {
  it('records a lesson per cycle and feeds earlier lessons into later prompts', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-scratch-'));
    dirs.push(scratch);
    const provider = new ScriptedProvider([
      reply('I cannot proceed: the spec is missing.'),
      reply('Blocked: the spec is missing.'),
      reply('I cannot proceed: still missing.'),
      reply('Blocked: still missing.'),
    ]);

    const entries = await runCycles({
      cwd,
      goals: ['first try', 'second try'],
      provider,
      registry: createDefaultRegistry(),
      curvePath: join(scratch, 'rsi-curve.jsonl'),
      lessonsPath: join(scratch, 'lessons.jsonl'),
      measure: async () => 5,
    });

    expect(entries.map((entry) => entry.verdict)).toEqual(['failure', 'failure']);
    const lessons = await loadLessons(join(scratch, 'lessons.jsonl'));
    expect(lessons.map((lesson) => lesson.goal)).toEqual(['first try', 'second try']);
    expect(lessons[0]?.detail).toMatch(/failed: Blocked: the spec is missing/);
    // Two calls per waypoint now (the DONE nudge): cycle two starts at index 2.
    expect(provider.options[0]?.systemPrompt ?? '').not.toContain('Lessons from previous cycles');
    expect(provider.options[2]?.systemPrompt ?? '').toContain('first try: failed: Blocked: the spec is missing');
  });
});
