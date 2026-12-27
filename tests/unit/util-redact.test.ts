import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/util/redact.js';
import { BashTool } from '../../src/tools/bash.js';
import { FileReadTool } from '../../src/tools/file.js';
import type { ToolContext } from '../../src/tools/types.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const env = { ...process.env, ODYSSEUS_LLM_API_KEY: 'sk-live-0123456789abcdef0123456789abcdef', harmless: 'plain' };

describe('redactSecrets', () => {
  it('masks the values of secret-looking variables wherever they appear', () => {
    const text = [
      'ODYSSEUS_LLM_API_KEY=sk-live-0123456789abcdef0123456789abcdef',
      'the key is sk-live-0123456789abcdef0123456789abcdef, use it',
      'harmless=plain',
      'token: abcdefghijklmnop',
      'just a line',
    ].join('\n');

    const redacted = redactSecrets(text, env);

    expect(redacted).not.toContain('sk-live-0123456789abcdef0123456789abcdef');
    expect(redacted).toContain('ODYSSEUS_LLM_API_KEY=<redacted>');
    expect(redacted).toContain('the key is <redacted>, use it');
    expect(redacted).toContain('harmless=plain');
    expect(redacted).toContain('token: <redacted>');
    expect(redacted).toContain('just a line');
  });

  it('leaves short or empty values alone', () => {
    expect(redactSecrets('KEY=\nTOKEN=ab\nSECRET=abcdefghijklmnop', env)).toBe('KEY=\nTOKEN=ab\nSECRET=<redacted>');
  });
});

describe('tools never hand the model a secret', () => {
  function fixture(): { cwd: string; ctx: ToolContext } {
    const cwd = mkdtempSync(join(tmpdir(), 'odysseus-redact-'));
    dirs.push(cwd);
    return { cwd, ctx: { cwd, env } };
  }

  it('bash: an env dump or a cat of .env comes back masked — seen live, the agent printed its own key', async () => {
    const { ctx } = fixture();

    const result = await new BashTool().execute({ command: 'env | grep ODYSSEUS_LLM_API_KEY' }, ctx);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).not.toContain('sk-live-0123456789abcdef0123456789abcdef');
    expect(result.value).toContain('<redacted>');
  });

  it('file-read: a .env inside the cwd is read back masked', async () => {
    const { cwd, ctx } = fixture();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(cwd, '.env'), 'ODYSSEUS_LLM_API_KEY=sk-live-0123456789abcdef0123456789abcdef\nX=1\n');

    const result = await new FileReadTool().execute({ path: '.env' }, ctx);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.stringify(result.value)).not.toContain('sk-live-0123456789abcdef0123456789abcdef');
  });
});
