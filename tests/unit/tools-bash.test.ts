import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BashTool } from '../../src/tools/bash.js';
import { truncateForLLM } from '../../src/util/truncate.js';
import type { ToolContext } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-bash-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('BashTool', () => {
  it('runs the command in the agent cwd and returns stdout', async () => {
    writeFileSync(join(cwd, 'marker.txt'), 'x');

    const result = await new BashTool().execute(
      { command: 'pwd && ls marker.txt' },
      ctx
    );

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : '';
    // macOS tmp dirs resolve through a symlink; compare against the physical path.
    expect(value).toContain('marker.txt');
    expect(value.trim().split('\n')[0]).toBe(realpathOf(cwd));
  });

  it('returns a structured error with stderr on a non-zero exit', async () => {
    const result = await new BashTool().execute({ command: 'echo oops 1>&2; exit 4' }, ctx);

    expect(result).toEqual({ ok: false, error: 'exit 4: oops' });
  });

  it('caps stdout at 20k chars with a truncation notice', async () => {
    const command = 'printf "x%.0s" $(seq 1 25000)';

    const result = await new BashTool().execute({ command }, ctx);

    const expected = truncateForLLM('x'.repeat(25_000), {
      maxChars: 20_000,
      label: `stdout of: ${command}`,
    });
    expect(result).toEqual({ ok: true, value: expected.content });
  });

  it('fails the command when it exceeds the timeout', async () => {
    const result = await new BashTool().execute(
      { command: 'sleep 5', timeoutMs: 200 },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/exit/);
  }, 10_000);

  it('rejects an empty command without spawning anything', async () => {
    await expect(new BashTool().execute({ command: '   ' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'command required',
    });
  });
});

function realpathOf(dir: string): string {
  return realpathSync(dir);
}

import { realpathSync } from 'node:fs';
