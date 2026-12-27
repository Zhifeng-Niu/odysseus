import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runWaypoint } from '../../src/agent/waypoint.js';
import { buildSystemPrompt } from '../../src/agent/prompt.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { LLMError } from '../../src/llm/glm.js';
import { FileReadTool, FileWriteTool } from '../../src/tools/file.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { createTraceRecorder } from '../../src/trace/recorder.js';
import { readJsonl } from '../../src/trace/jsonl.js';
import type { LLMCompletion, LLMProvider } from '../../src/llm/provider.js';
import { gitIn, makeGitRepo, removeDir } from '../helpers/git-repo.js';

const dirs: string[] = [];
function repo(): string {
  const dir = makeGitRepo();
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function registry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(new FileReadTool());
  registry.register(new FileWriteTool());
  return registry;
}

describe('buildSystemPrompt', () => {
  it('states the mission, the tools and the DONE / blocker protocol', () => {
    const prompt = buildSystemPrompt({ mission: 'improve yourself', tools: ['file-read', 'bash'] });

    expect(prompt).toContain('improve yourself');
    expect(prompt).toContain('file-read, bash');
    expect(prompt).toMatch(/DONE/);
    expect(prompt).toMatch(/blocker/);
  });
});

describe('runWaypoint', () => {
  it('runs tool calls until DONE and checkpoints lazily before the first mutation', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'a.txt', content: 'hi' }, 'c1'),
      reply('All set.\nDONE'),
    ]);
    const traceDir = mkdtempSync(join(tmpdir(), 'odysseus-trace-'));
    dirs.push(traceDir);
    const tracePath = join(traceDir, 'events.jsonl');
    const trace = createTraceRecorder(tracePath);

    const run = await runWaypoint({ cwd, goal: 'create a.txt', provider, registry: registry(), trace });
    await trace.flush();

    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(2);
    expect(run.finalText).toBe('All set.\nDONE');
    expect(run.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('hi');
    expect(run.checkpointSha).not.toBeNull();
    expect(gitIn(cwd, 'log', '--pretty=%s')).toContain('checkpoint/');
    expect(gitIn(cwd, 'rev-list', '--count', 'HEAD').trim()).toBe('2');
    expect(gitIn(cwd, 'status', '--porcelain').trim()).toBe('?? a.txt');

    expect(provider.prompts).toEqual(['', '']);
    expect(provider.options[0]?.history?.[0]).toEqual({ role: 'user', content: 'create a.txt' });
    expect(provider.options[1]?.history?.[0]).toEqual({ role: 'user', content: 'create a.txt' });
    const events = (await readJsonl(tracePath)) as Array<{ type: string }>;
    expect(events.map((event) => event.type)).toEqual([
      'waypoint-start',
      'assistant',
      'tool-call',
      'tool-result',
      'assistant',
      'waypoint-end',
    ]);
  });

  it('does not checkpoint a waypoint that only reads', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-read', { path: 'README.md' }, 'c1'),
      reply('DONE'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'read the readme', provider, registry: registry() });

    expect(run.outcome).toBe('success');
    expect(run.checkpointSha).toBeNull();
    expect(gitIn(cwd, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  it('marks the waypoint abandoned only after asking once whether it is really done', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      reply('I cannot proceed: the spec is missing.'),
      reply('Still blocked: the spec is missing.'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'do the impossible', provider, registry: registry() });

    expect(run.outcome).toBe('abandoned');
    expect(run.reason).toBe('Still blocked: the spec is missing.');
    expect(run.iterations).toBe(2);
    const history = provider.options[1]?.history ?? [];
    expect(history[history.length - 1]).toMatchObject({ role: 'user', content: expect.stringContaining('DONE') });
  });

  it('accepts a summary that ends without DONE once the model confirms with DONE', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'a.txt', content: 'a' }, 'c1'),
      reply('The grep-search baseline task now passes. Summary: added a.ts with tests.'),
      reply('DONE'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'add a.txt', provider, registry: registry() });

    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(3);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a');
  });

  it('accepts DONE on its own final line, after a summary', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'a.txt', content: 'a' }),
      reply('Added a.txt with a test.\n\nDONE'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'add a.txt', provider, registry: registry() });

    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(2);
  });

  it('does not mistake a refusal that mentions DONE for a completion', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'a.txt', content: 'a' }),
      reply('The working tree is unchanged, so claiming DONE would be a no-progress success.'),
      reply('Still blocked.'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'add a.txt', provider, registry: registry() });

    expect(run.outcome).toBe('abandoned');
    expect(run.reason).toBe('Still blocked.');
  });

  it('treats an explicit STOP as an immediate abandonment that carries the blocker', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'a.txt', content: 'a' }),
      reply('STOP — blocker: the capability lives in a protected file; claiming DONE is not honest.'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'add a.txt', provider, registry: registry() });

    expect(run.outcome).toBe('abandoned');
    expect(run.iterations).toBe(2);
    expect(run.reason).toMatch(/^STOP — blocker: the capability lives/);
  });

  it('treats a labelled STOP <verdict>: … as a completed run that keeps the verdict in its reason', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([
      callTool('note', { text: 'red-check verdict: passed:true; not-a-direction' }),
      reply('STOP not-a-direction: red-check passed:true on already-passes-draft.task.json; no DONE.'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'draft a task', provider, registry: registry() });

    // Completed, not abandoned: the run did its job (it ran the red-check and recorded the verdict)
    // and deliberately declined DONE — so acceptance is evaluated instead of vetoed.
    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(2);
    expect(run.reason).toBe('stopped: not-a-direction: red-check passed:true on already-passes-draft.task.json; no DONE.');
  });

  it('does not mistake a bare STOP or a sentence for a labelled stop', async () => {
    const cwd = repo();
    const bare = await runWaypoint({
      cwd,
      goal: 'x',
      provider: new ScriptedProvider([reply('STOP')]),
      registry: registry(),
    });
    expect(bare.outcome).toBe('abandoned');

    const trailing = await runWaypoint({
      cwd,
      goal: 'x',
      provider: new ScriptedProvider([reply('STOP: no verdict given')]),
      registry: registry(),
    });
    expect(trailing.outcome).toBe('abandoned');
  });

  it('fails when the provider errors', async () => {
    const cwd = repo();
    const provider: LLMProvider = {
      getModel: () => 'broken',
      complete: async () => Promise.reject(new LLMError('GLM API 500', 500, 'down')),
    };

    const run = await runWaypoint({ cwd, goal: 'x', provider, registry: registry() });

    expect(run.outcome).toBe('failure');
    expect(run.reason).toMatch(/GLM API 500/);
    expect(run.iterations).toBe(0);
  });

  it('fails after max iterations of unbounded tool calling, even with the closing call', async () => {
    const cwd = repo();
    const toolCalls = Array.from({ length: 5 }, (_, i) => callTool('file-read', { path: 'README.md' }, `c${i}`));
    const provider = new ScriptedProvider(toolCalls);

    const run = await runWaypoint({ cwd, goal: 'loop forever', provider, registry: registry(), maxIterations: 3 });

    expect(run.outcome).toBe('failure');
    expect(run.reason).toMatch(/max iterations/i);
    expect(run.iterations).toBe(4);
    expect(provider.remaining).toBe(1);
  });

  it('gets one closing call at the iteration cap: DONE there is a success the verify layers still judge', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([callTool('file-write', { path: 'a.txt', content: 'a' }, 'c1'), reply('DONE')]);

    const run = await runWaypoint({ cwd, goal: 'add a.txt', provider, registry: registry(), maxIterations: 1 });

    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(2);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a');
    const history = provider.options[1]?.history ?? [];
    expect(history[history.length - 1]).toMatchObject({
      role: 'user',
      content: expect.stringMatching(/iteration limit/),
    });
  });

  it('feeds tool errors back to the model as tool results and keeps going', async () => {
    const cwd = repo();
    const provider = new ScriptedProvider([callTool('no-such-tool', {}, 'c1'), reply('DONE')]);

    const run = await runWaypoint({ cwd, goal: 'x', provider, registry: registry() });

    expect(run.outcome).toBe('success');
    const secondCall = provider.options[1];
    const toolMessage = secondCall?.history?.find((message) => message.role === 'tool');
    expect(toolMessage).toMatchObject({ toolCallId: 'c1', content: 'ERROR: Unknown tool: no-such-tool' });
    expect(existsSync(join(cwd, 'a.txt'))).toBe(false);
  });

  it('treats a response cut off by the output limit as unfinished, not as an answer', async () => {
    const cwd = repo();
    const cutOff: LLMCompletion = {
      content: 'I',
      model: 'scripted',
      usage: { inputTokens: 0, outputTokens: 8192 },
      finishReason: 'length',
    };
    const provider = new ScriptedProvider([
      cutOff,
      callTool('file-write', { path: 'a.txt', content: 'a' }, 'c1'),
      reply('DONE'),
    ]);

    const run = await runWaypoint({ cwd, goal: 'write a.txt', provider, registry: registry() });

    expect(run.outcome).toBe('success');
    expect(run.iterations).toBe(3);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a');
    const history = provider.options[1]?.history ?? [];
    const nudgeIndex = history.findIndex(
      (message) => message.role === 'user' && /cut off by the output limit/.test(message.content)
    );
    expect(nudgeIndex).toBe(2);
    expect(history[nudgeIndex - 1]).toEqual({ role: 'assistant', content: 'I' });
  });
});

describe('compaction is observable', () => {
  it('records how much tool output each compaction elided', async () => {
    const cwd = repo();
    const probe = repo();
    const traceDir = mkdtempSync(join(tmpdir(), 'odysseus-trace-'));
    dirs.push(traceDir);
    const tracePath = join(traceDir, 'events.jsonl');
    const trace = createTraceRecorder(tracePath);
    for (const dir of [cwd, probe]) writeFileSync(join(dir, 'big.ts'), 'z'.repeat(400));
    // One read's result is the file plus its quarantine wrapper; measure, do not guess.
    const sampled = await new FileReadTool().execute({ path: 'big.ts' }, { cwd: probe });
    const one = sampled.ok ? sampled.value.length : 0;
    const provider = new ScriptedProvider([
      callTool('file-read', { path: 'big.ts' }, 'c1'),
      callTool('file-read', { path: 'big.ts' }, 'c2'),
      callTool('file-read', { path: 'big.ts' }, 'c3'),
      callTool('file-read', { path: 'big.ts' }, 'c4'),
      reply('DONE'),
    ]);

    await runWaypoint({
      cwd,
      goal: 'read big four times',
      provider,
      registry: registry(),
      trace,
      contextBudget: { maxToolResultChars: 1_500, keepRecentExchanges: 2 },
    });
    await trace.flush();

    const events = (await readJsonl(tracePath)) as Array<{ type: string; beforeChars?: number; afterChars?: number }>;
    const compactions = events.filter((event) => event.type === 'compacted');
    expect(one).toBeGreaterThan(400);
    expect(compactions.length).toBeGreaterThan(0);
    expect(compactions[0]?.beforeChars).toBe(3 * one);
    expect(compactions[0]?.afterChars).toBeLessThan(3 * one);
    expect(compactions[0]?.afterChars).toBeGreaterThanOrEqual(2 * one);
  });
});
