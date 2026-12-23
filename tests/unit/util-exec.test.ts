import { describe, expect, it } from 'vitest';
import { execFileNoThrow } from '../../src/util/exec.js';

const node = process.execPath;

describe('execFileNoThrow', () => {
  it('resolves exit code 0 and stdout for a successful command', async () => {
    const args = ['-e', "console.log('hi')"] as const;

    const result = await execFileNoThrow(node, args);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('hi\n');
    expect(result.command).toBe(node);
    expect(result.args).toEqual(args);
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
