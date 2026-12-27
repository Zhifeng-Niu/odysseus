import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runWaypoint } from '../../src/agent/waypoint.js';
import { ScriptedProvider, callTool, reply } from '../../src/llm/scripted.js';
import { FileReadTool, FileWriteTool } from '../../src/tools/file.js';
import { ToolRegistry } from '../../src/tools/registry.js';
import { makeGitRepo, removeDir } from '../helpers/git-repo.js';
import { readTurns } from '../../src/world/ledger.js';
import { SERVE_MISSION, serveTurn } from '../../src/world/serve.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function registry(): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(new FileReadTool());
  registry.register(new FileWriteTool());
  return registry;
}

function workdir(): string {
  const dir = makeGitRepo();
  dirs.push(dir);
  writeFileSync(join(dir, 'notes.txt'), 'one\n');
  return dir;
}

describe('serveTurn', () => {
  it('answers a request in the user directory and records the turn in the world ledger', async () => {
    const cwd = workdir();
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-serve-'));
    dirs.push(scratch);
    const ledger = join(scratch, 'turns.jsonl');
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'README.md', content: '# hi\n' }),
      reply('Wrote README.md with a title. Check that the name is what you want.\nDONE'),
    ]);

    const turn = await serveTurn({ cwd, request: 'add a README', session: 's1', provider, registry: registry(), ledger });

    expect(turn).toMatchObject({ outcome: 'success', iterations: 2, reply: 'Wrote README.md with a title. Check that the name is what you want.' });
    expect(await readTurns(ledger)).toEqual([turn]);
    expect(turn.request).toBe('add a README');
  });

  it('serves without a ledger when the world does not record', async () => {
    const provider = new ScriptedProvider([reply('Nothing to do.\nDONE')]);

    const turn = await serveTurn({ cwd: workdir(), request: 'hi', session: 's1', provider, registry: registry(), ledger: null });

    expect(turn.outcome).toBe('success');
  });

  it("keeps the answer when the model says DONE in a turn of its own — seen live, the world was shown '(no reply)'", async () => {
    const cwd = workdir();
    const scratch = mkdtempSync(join(tmpdir(), 'odysseus-serve-'));
    dirs.push(scratch);
    const provider = new ScriptedProvider([
      callTool('file-write', { path: 'README.md', content: '# hi\n' }),
      reply('Wrote README.md with a title. Check the name.'),
      reply('DONE'),
    ]);

    const turn = await serveTurn({ cwd, request: 'add a README', session: 's1', provider, registry: registry(), ledger: join(scratch, 'turns.jsonl') });

    expect(turn.outcome).toBe('success');
    expect(turn.reply).toBe('Wrote README.md with a title. Check the name.');
  });

  it('tells the agent it works for someone, and nothing about acceptance', () => {
    expect(SERVE_MISSION).toMatch(/their own directory/);
    expect(SERVE_MISSION).not.toMatch(/acceptance|DONE/);
  });
});

describe('the exploration cap in service', () => {
  it('is the chain default for a self-editing run, and can be lifted for a read-only request', async () => {
    const cwd = workdir();
    const reads = Array.from({ length: 6 }, () => callTool('file-read', { path: 'notes.txt' }));
    const capped = new ScriptedProvider([...reads, reply('done\nDONE')]);
    const lifted = new ScriptedProvider([...reads, reply('The file holds one line.\nDONE')]);

    const halt = await runWaypoint({ cwd, goal: 'read', provider: capped, registry: registry(), maxIterations: 12, explorationCap: 3 });
    expect(halt.outcome).toBe('failure');
    expect(halt.reason).toMatch(/exploration budget/i);

    const served = await runWaypoint({ cwd, goal: 'what does notes.txt hold?', provider: lifted, registry: registry(), maxIterations: 12, explorationCap: Number.POSITIVE_INFINITY });
    expect(served.outcome).toBe('success');
    expect(served.finalText).toContain('one line');
  });
});

describe('the handoff between served turns', () => {
    it("keeps the agent's own words from a turn that did not finish, and hands them to the next", async () => {
    const cwd = workdir();
    const handoffPath = join(cwd, '.odysseus', 'handoff.md');
    const first = new ScriptedProvider([
      callTool('file-read', { path: 'notes.txt' }),
      reply('STOP\n\nBlocker: out of iterations before the write. Next: write the gateway script in small pieces.'),
    ]);
    const second = new ScriptedProvider([reply('Picked up where I stopped. Wrote the script.\nDONE')]);

    const stalledTurn = await serveTurn({ cwd, request: 'build the gateway', session: 's1', provider: first, registry: registry(), ledger: null, handoffPath });
    expect(stalledTurn.outcome).toBe('abandoned');
    const note = readFileSync(handoffPath, 'utf8');
    expect(note).toContain('build the gateway');
    expect(note).toContain('Next: write the gateway script in small pieces.');

    const resumed = await serveTurn({ cwd, request: '继续', session: 's1', provider: second, registry: registry(), ledger: null, handoffPath });
    const seen = JSON.stringify(second.options[0]?.history ?? second.prompts[0]);
    expect(seen).toContain('build the gateway');
    expect(seen).toContain('Next: write the gateway script in small pieces.');
    expect(resumed.outcome).toBe('success');
    expect(existsSync(handoffPath)).toBe(false);
  });

  it('does not hand off a finished turn, and writes nothing without a handoff path', async () => {
    const cwd = workdir();
    const done = new ScriptedProvider([reply('All done.\nDONE')]);
    await serveTurn({ cwd, request: 'hi', session: 's1', provider: done, registry: registry(), ledger: null, handoffPath: join(cwd, '.odysseus', 'handoff.md') });
    expect(existsSync(join(cwd, '.odysseus', 'handoff.md'))).toBe(false);

    const noPath = new ScriptedProvider([reply('STOP\n\nnope')]);
    const turn = await serveTurn({ cwd, request: 'hi', session: 's1', provider: noPath, registry: registry(), ledger: null, handoffPath: null });
    expect(turn.outcome).toBe('abandoned');
  });
});
