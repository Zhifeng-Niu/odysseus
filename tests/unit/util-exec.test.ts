import { describe, expect, it } from 'vitest';
import { execFileNoThrow } from '../../src/util/exec.js';

const node = process.execPath;

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('execFileNoThrow', () => {
  it('resolves exit code 0 and stdout for a successful command', async () => {
    const args = ['-e', "console.log('hi')"] as const;

    const result = await execFileNoThrow(node, args);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hi\n');
    expect(result.command).toBe(node);
    expect(result.args).toEqual(args);
  });

  it('kills the whole process tree on timeout, not just the direct child', async () => {
    // Seen live: a measurement that timed out left the sandbox's `npm test`
    // and its ten vitest workers running as orphans; every cycle leaked one
    // more tree until the machine ran out of memory.
    const tree = [
      '-e',
      "const { spawn } = require('node:child_process');" +
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });" +
        "console.log(g.pid); setInterval(() => {}, 1000);",
    ] as const;

    // Long enough for the child to print even on a machine under load.
    const result = await execFileNoThrow(node, tree, { timeoutMs: 3000 });
    const grandchild = Number.parseInt(result.stdout.trim(), 10);

    expect(result.exitCode).not.toBe(0);
    expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
    // A killed orphan is reaped by launchd, which can take a moment under load.
    const deadline = Date.now() + 3000;
    while (alive(grandchild) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const survived = alive(grandchild);
    if (survived) process.kill(grandchild, 'SIGKILL');
    expect(survived).toBe(false);
  });

  it('kills descendants that started a process group of their own', async () => {
    // Seen live: a timed-out measurement killed its npm layer, but the
    // sandbox steps it had spawned — each in a group of its own — ran on for
    // another eighty minutes. The kill follows the tree, not just the group.
    const tree = [
      '-e',
      "const { spawn } = require('node:child_process');" +
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });" +
        "g.unref(); console.log(g.pid); setInterval(() => {}, 1000);",
    ] as const;

    const result = await execFileNoThrow(node, tree, { timeoutMs: 3000 });
    const grandchild = Number.parseInt(result.stdout.trim(), 10);
    expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);

    const deadline = Date.now() + 3000;
    while (alive(grandchild) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const survived = alive(grandchild);
    if (survived) process.kill(grandchild, 'SIGKILL');
    expect(survived).toBe(false);
  });

  it('resolves the exit code and stderr for a failing command instead of throwing', async () => {
    const result = await execFileNoThrow(node, [
      '-e',
      "console.error('boom'); process.exit(3)",
    ]);

    expect(result.exitCode).toBe(3);
    expect(result.stderr).toContain('boom');
  });

  it('never throws when the binary does not exist', async () => {
    const result = await execFileNoThrow('definitely-not-a-binary-xyz', []);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('kills the child and resolves when the timeout is exceeded', async () => {
    const started = Date.now();

    const result = await execFileNoThrow(node, ['-e', 'setTimeout(() => {}, 5000)'], {
      timeoutMs: 200,
    });

    expect(result.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('runs in the given cwd with the given env', async () => {
    const result = await execFileNoThrow(
      node,
      ['-e', "console.log(process.cwd() + '|' + process.env.PROBE)"],
      { cwd: '/', env: { ...process.env, PROBE: 'yes' } }
    );

    const [cwd, probe] = result.stdout.trim().split('|');
    expect(cwd).toBe('/');
    expect(probe).toBe('yes');
  });

  it('kills the child when the abort signal fires', async () => {
    const controller = new AbortController();
    const pending = execFileNoThrow(node, ['-e', 'setTimeout(() => {}, 5000)'], {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 100);

    const result = await pending;

    expect(result.exitCode).not.toBe(0);
  });
});
