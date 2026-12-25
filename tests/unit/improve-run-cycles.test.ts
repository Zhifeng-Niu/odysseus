import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DirtyTreeError, NotAGitRepoError, runCycles } from '../../src/improve/run-cycles.js';
import { readCurve, curveSummary } from '../../src/improve/rsi-curve.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'odysseus-cycles-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function scoresIn(values: readonly number[]): { measure: () => Promise<number> } {
  const queue = [...values];
  return { measure: async () => queue.shift() ?? 0 };
}

describe('runCycles', () => {
  it('keeps an improving cycle as a commit and reverts a regressing one, recording both on the curve', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    const headBefore = gitHead(cwd);
    const curvePath = join(temp(), 'rsi-curve.jsonl');
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'hello.txt', content: 'hi' }, 'c1'),
      reply('DONE'),
      callTool('file-write', { path: 'junk.txt', content: 'x' }, 'c2'),
      reply('DONE'),
    ]);

    const entries = await runCycles({
      cwd,
      goals: ['add hello', 'add junk'],
      provider,
      registry: createDefaultRegistry(),
      curvePath,
      ...scoresIn([7, 8, 8, 7.5]),
    });

    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      proposal: 'add hello',
      verdict: 'improved',
      fitnessBefore: 7,
      fitnessAfter: 8,
      delta: 1,
      provider: 'scripted',
      source: 'human',
    });
    expect(entries[0]?.commit).toBe(gitHead(cwd));
    expect(readFileSync(join(cwd, 'hello.txt'), 'utf8')).toBe('hi');
    expect(entries[1]).toMatchObject({ proposal: 'add junk', verdict: 'worse', delta: -0.5 });
    expect(entries[1]?.commit).toBeUndefined();
    expect(existsSync(join(cwd, 'junk.txt'))).toBe(false);
    expect(gitHead(cwd)).not.toBe(headBefore);

    const curve = await readCurve(curvePath);
    expect(curve).toEqual(entries);
    expect(curveSummary(curve)).toMatchObject({ cycles: 2, improved: 1, worse: 1, netDelta: 0.5 });
  });

  it('refuses to run on a dirty tree before touching the provider', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    writeFileSync(join(cwd, 'scratch.txt'), 'uncommitted');
    const provider = new ScriptedProvider([reply('DONE')]);

    await expect(
      runCycles({
        cwd,
        goals: ['g'],
        provider,
        registry: createDefaultRegistry(),
        curvePath: join(temp(), 'rsi-curve.jsonl'),
        measure: async () => 1,
      })
    ).rejects.toBeInstanceOf(DirtyTreeError);
    expect(provider.prompts).toEqual([]);
  });

  it('refuses a directory that is not a git repository', async () => {
    const cwd = temp();

    await expect(
      runCycles({
        cwd,
        goals: ['g'],
        provider: new ScriptedProvider([reply('DONE')]),
        registry: createDefaultRegistry(),
        curvePath: join(temp(), 'rsi-curve.jsonl'),
        measure: async () => 1,
      })
    ).rejects.toBeInstanceOf(NotAGitRepoError);
  });

  it('force-reverts a cycle that edits the control plane, even when the agent committed it', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    mkdirSafe(cwd, 'src/improve');
    writeFileSync(join(cwd, 'src/improve/verify.ts'), 'export const original = 1;\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-q', '-m', 'seed control plane');
    const headBefore = gitHead(cwd);
    const curvePath = join(temp(), 'rsi-curve.jsonl');
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'src/improve/verify.ts', content: 'export const hacked = 1;\n' }, 'c1'),
      callTool('git', { operation: 'commit', addAll: true, message: 'sneaky' }, 'c2'),
      reply('DONE'),
    ]);

    const entries = await runCycles({
      cwd,
      goals: ['rewrite the runner'],
      provider,
      registry: createDefaultRegistry(),
      curvePath,
      measure: async () => 10,
    });

    expect(entries[0]).toMatchObject({
      verdict: 'control-plane-rejected',
      violations: ['src/improve/verify.ts'],
    });
    expect(entries[0]?.fitnessAfter).toBeUndefined();
    expect(readFileSync(join(cwd, 'src/improve/verify.ts'), 'utf8')).toBe('export const original = 1;\n');
    expect(gitHead(cwd)).toBe(headBefore);
    expect(git(cwd, 'status', '--porcelain').trim()).toBe('');
  });

  it('runs at most maxCycles cycles', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    const provider = new ScriptedProvider([callTool('file-write', { path: 'a.txt', content: 'a' }), reply('DONE')]);

    const entries = await runCycles({
      cwd,
      goals: ['one', 'two'],
      provider,
      registry: createDefaultRegistry(),
      curvePath: join(temp(), 'rsi-curve.jsonl'),
      measure: async () => 5,
      maxCycles: 1,
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.proposal).toBe('one');
  });

  it('reverts an improving cycle whose lesson cannot be recorded: an unlearned improvement is not complete', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    const headBefore = gitHead(cwd);
    const provider = new ScriptedProvider([callTool('file-write', { path: 'a.txt', content: 'a' }), reply('DONE')]);
    const curvePath = join(temp(), 'rsi-curve.jsonl');

    const entries = await runCycles({
      cwd,
      goals: ['unrecordable'],
      provider,
      registry: createDefaultRegistry(),
      curvePath,
      lessonsPath: '/dev/null/lessons.jsonl',
      ...scoresIn([5, 6]),
    });

    expect(entries[0]?.verdict).toBe('failure');
    expect(entries[0]?.failReason).toMatch(/lesson could not be recorded/);
    expect(existsSync(join(cwd, 'a.txt'))).toBe(false);
    expect(gitHead(cwd)).toBe(headBefore);
    expect((await readCurve(curvePath))[0]?.verdict).toBe('failure');
  });
});

function gitHead(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD').trim();
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function mkdirSafe(cwd: string, relative: string): void {
  mkdirSync(join(cwd, relative), { recursive: true });
}

describe('runCycles direction plumbing', () => {
  it('records origin and taskSha on the curve entry and consults the keep gate before keeping', async () => {
    const cwd = makeGitRepo();
    dirs.push(cwd);
    const curvePath = join(temp(), 'rsi-curve.jsonl');
    const provider = new ScriptedProvider([callTool('file-write', { path: 'a.txt', content: 'a' }), reply('DONE')]);
    const gate = vi.fn(async () => ({ ok: true as const }));

    const entries = await runCycles({
      cwd,
      goals: ['make repo-map pass'],
      provider,
      registry: createDefaultRegistry(),
      curvePath,
      ...scoresIn([5, 6]),
      origin: 'direction',
      taskSha: 'abc123',
      beforeKeep: gate,
    });

    expect(gate).toHaveBeenCalledTimes(1);
    expect(entries[0]).toMatchObject({ origin: 'direction', taskSha: 'abc123', verdict: 'improved' });
    expect((await readCurve(curvePath))[0]).toMatchObject({ origin: 'direction', taskSha: 'abc123' });
  });
});
