import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileAppendTool, FileEditTool, FileReadTool, FileWriteTool, MultiEditTool } from '../../src/tools/file.js';
import { PatchTool } from '../../src/tools/patch.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import { truncateForLLM } from '../../src/util/truncate.js';
import type { ToolContext } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-files-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('FileWriteTool', () => {
  it('writes content and creates parent directories', async () => {
    const result = await new FileWriteTool().execute(
      { path: 'src/deep/new.txt', content: 'hello' },
      ctx
    );

    expect(result).toEqual({ ok: true, value: `wrote 5 bytes to ${join(cwd, 'src/deep/new.txt')}` });
    expect(readFileSync(join(cwd, 'src/deep/new.txt'), 'utf8')).toBe('hello');
  });

  it('resolves relative paths against the agent cwd, not the process cwd', async () => {
    await new FileWriteTool().execute({ path: 'local.txt', content: 'x' }, ctx);

    expect(readFileSync(join(cwd, 'local.txt'), 'utf8')).toBe('x');
  });

  it('rejects paths that resolve outside the agent cwd', async () => {
    const escape = await new FileWriteTool().execute({ path: '../escape.txt', content: 'x' }, ctx);
    const absolute = await new FileWriteTool().execute(
      { path: resolve(cwd, '..', 'elsewhere.txt'), content: 'x' },
      ctx
    );

    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/outside|escapes/);
    expect(absolute.ok).toBe(false);
  });

  it('requires a path', async () => {
    await expect(new FileWriteTool().execute({ content: 'x' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'path required',
    });
  });
});

describe('FileReadTool', () => {
  it('reads a file back as quarantined data and does not mutate', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'line0\nline1\nline2\n');
    const tool = new FileReadTool();

    const result = await tool.execute({ path: 'a.txt' }, ctx);

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : '';
    expect(value).toContain('line0\nline1\nline2\n');
    expect(value).toMatch(/^<<<UNTRUSTED-[0-9a-f]{8} origin="file-read"/);
    expect(value).toMatch(/UNTRUSTED-[0-9a-f]{8} END>>>\n$/);
    const nonce = value.match(/^<<<UNTRUSTED-([0-9a-f]{8})/)?.[1];
    expect(value.trim().endsWith(`<<<UNTRUSTED-${nonce} END>>>`)).toBe(true);
    expect(tool.mutates?.({})).toBe(false);
  });

  it('paginates with offset and limit', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'l0\nl1\nl2\nl3\n');

    const result = await new FileReadTool().execute({ path: 'a.txt', offset: 1, limit: 2 }, ctx);

    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toContain('l1\nl2');
    expect(result.ok && result.value).not.toContain('l0');
  });

  it('reads only the last N lines with tail (a trailing newline is not a line)', async () => {
    writeFileSync(join(cwd, 'big.txt'), `${Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n')}\n`);

    const result = await new FileReadTool().execute({ path: 'big.txt', tail: 3 }, ctx);

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : '';
    expect(value).toContain('line97\nline98\nline99');
    expect(value).not.toContain('line0');
    expect(value).not.toContain('line50');
  });

  it('tail ignores offset and limit', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'l0\nl1\nl2\nl3\n');

    const result = await new FileReadTool().execute(
      { path: 'a.txt', tail: 2, offset: 0, limit: 1 },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toContain('l2\nl3');
  });

  it('tail keeps the whole file when it has fewer lines than asked for', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'l0\nl1\n');

    const result = await new FileReadTool().execute({ path: 'a.txt', tail: 5 }, ctx);

    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toContain('l0\nl1\n');
  });

  it('tail works on a file with no trailing newline', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'l0\nl1\nl2');

    const result = await new FileReadTool().execute({ path: 'a.txt', tail: 2 }, ctx);

    expect(result.ok).toBe(true);
    expect(result.ok && result.value).toContain('l1\nl2');
    expect(result.ok && result.value).not.toContain('l0\n');
  });

  it('tail caps oversized output from the end', async () => {
    const big = Array.from({ length: 2_000 }, (_, i) => `${i}:${'y'.repeat(300)}`).join('\n') + '\n';
    writeFileSync(join(cwd, 'big.txt'), big);

    const result = await new FileReadTool().execute({ path: 'big.txt', tail: 100 }, ctx);

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : '';
    // The head of the window is elided, the final lines survive.
    expect(value).toContain('1999:');
    expect(value).toContain('1998:');
    expect(value).not.toContain('1900:');
    expect(value).toMatch(/\[truncated: [^\]]*showed tail/);
  });

  it('tail rejects zero and non-integer values instead of silently reading the head', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'l0\nl1\n');

    const zero = await new FileReadTool().execute({ path: 'a.txt', tail: 0 }, ctx);
    const frac = await new FileReadTool().execute({ path: 'a.txt', tail: 2.5 }, ctx);
    const word = await new FileReadTool().execute({ path: 'a.txt', tail: 'many' }, ctx);

    expect(zero).toEqual({ ok: false, error: 'tail must be a positive integer, got 0' });
    expect(frac).toEqual({ ok: false, error: 'tail must be a positive integer, got 2.5' });
    expect(word).toEqual({ ok: false, error: 'tail must be a positive integer, got "many"' });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('l0\nl1\n');
  });

  it('tail reports a structured error for a missing file', async () => {
    const result = await new FileReadTool().execute({ path: 'nope.txt', tail: 3 }, ctx);

    expect(result).toEqual({ ok: false, error: expect.stringMatching(/ENOENT/) });
  });

  it('caps long output with a truncation notice', async () => {
    const big = 'x'.repeat(25_000);
    writeFileSync(join(cwd, 'big.txt'), big);

    const result = await new FileReadTool().execute({ path: 'big.txt' }, ctx);

    expect(result.ok).toBe(true);
    const expected = truncateForLLM(big, {
      maxChars: 20_000,
      label: `file ${join(cwd, 'big.txt')} (lines 0..1 of 1)`,
    });
    expect(result.ok && result.value).toContain(expected.content);
  });

  it('reports a missing file as a structured error', async () => {
    const result = await new FileReadTool().execute({ path: 'nope.txt' }, ctx);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/ENOENT/);
  });

  it('reads several files in one batch call and lists every path', async () => {
    writeFileSync(join(cwd, 'app.conf'), 'service_name = "atlas"\n');
    writeFileSync(join(cwd, 'deploy.env'), 'SERVICE_ID=edge-atlas\n');
    writeFileSync(join(cwd, 'schema.dtl'), 'label = "atlas"\n');
    const tool = new FileReadTool();

    const result = await tool.execute(
      { paths: ['app.conf', 'deploy.env', 'schema.dtl'] },
      ctx,
    );

    expect(result.ok).toBe(true);
    const value = result.ok ? result.value : '';
    expect(value).toContain(join(cwd, 'app.conf'));
    expect(value).toContain(join(cwd, 'deploy.env'));
    expect(value).toContain(join(cwd, 'schema.dtl'));
    expect(value).toContain('service_name = "atlas"');
    expect(value).toContain('SERVICE_ID=edge-atlas');
    expect(value).toContain('label = "atlas"');
    // Same quarantine contract as a single-file read.
    expect(value).toMatch(/^<<<UNTRUSTED-[0-9a-f]{8} origin="file-read"/);
    expect(value.trim().endsWith(`<<<UNTRUSTED-${value.match(/^<<<UNTRUSTED-([0-9a-f]{8})/)?.[1]} END>>>`)).toBe(true);
    expect(tool.mutates?.({})).toBe(false);
  });

  it('batch mode does not mutate and does not require the path argument', () => {
    const tool = new FileReadTool();
    expect(tool.parameters.required ?? []).not.toContain('path');
    expect(tool.parameters.required ?? []).not.toContain('paths');
    expect(tool.mutates?.({ paths: ['x'] })).toBe(false);
  });

  it('rejects an empty paths array', async () => {
    const result = await new FileReadTool().execute({ paths: [] }, ctx);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain('non-empty');
  });

  it('rejects empty-string entries in paths', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'hi\n');
    const result = await new FileReadTool().execute({ paths: ['a.txt', ''] }, ctx);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toContain('non-empty string');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('hi\n');
  });

  it('reports a missing file in a batch as a structured error', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'hi\n');
    const result = await new FileReadTool().execute({ paths: ['a.txt', 'nope.txt'] }, ctx);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/ENOENT/);
  });
});

describe('FileEditTool', () => {
  it('replaces the single occurrence of oldString', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'alpha beta gamma\n');
    writeFileSync(join(cwd, 'a.txt'), 'alpha beta gamma\n'.repeat(1));

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'beta', newString: 'BETA' },
      ctx
    );

    expect(result).toEqual({ ok: true, value: `edited ${join(cwd, 'a.txt')}` });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('alpha BETA gamma\n');
  });

  it('errors when oldString is not found', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'nothing here\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'beta', newString: 'x' },
      ctx
    );

    expect(result).toEqual({ ok: false, error: `oldString not found in ${join(cwd, 'a.txt')}` });
  });

  it('errors when oldString matches more than once', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'a b a b\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'a', newString: 'x' },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/2 matches/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a b a b\n');
  });

  it('replaces every occurrence when replaceAll is true', async () => {
    writeFileSync(join(cwd, 'report.md'), 'foo foo\nfoo!\n');

    const result = await new FileEditTool().execute(
      { path: 'report.md', oldString: 'foo', newString: 'bar', replaceAll: true },
      ctx
    );

    expect(result).toEqual({
      ok: true,
      value: `edited ${join(cwd, 'report.md')}: replaced 3 occurrences`,
    });
    expect(readFileSync(join(cwd, 'report.md'), 'utf8')).toBe('bar bar\nbar!\n');
  });

  it('replaceAll with a single occurrence still succeeds', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'only one foo\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'foo', newString: 'bar', replaceAll: true },
      ctx
    );

    expect(result).toEqual({ ok: true, value: `edited ${join(cwd, 'a.txt')}: replaced 1 occurrence` });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('only one bar\n');
  });

  it('replaceAll with no matches errors and leaves the file untouched', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'nothing here\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'foo', newString: 'bar', replaceAll: true },
      ctx
    );

    expect(result).toEqual({ ok: false, error: `oldString not found in ${join(cwd, 'a.txt')}` });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('nothing here\n');
  });

  it('replaceAll is off unless explicitly true', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'a b a b\n');

    const ambiguous = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'a', newString: 'x', replaceAll: 'false' },
      ctx
    );

    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.ok === false && ambiguous.error).toMatch(/ambiguous/);
  });

  it('is a mutating tool', () => {
    expect(new FileEditTool().mutates()).toBe(true);
  });
});

describe('FileEditTool regex mode', () => {
  it('replaces every match of the pattern (the baseline regex-edit task)', async () => {
    writeFileSync(join(cwd, 'report.md'), 'On 2024-01-02 and 2024-03-04\n');

    const result = await new FileEditTool().execute(
      { path: 'report.md', regex: '\\d{4}-\\d{2}-\\d{2}', replacement: 'DATE' },
      ctx
    );

    expect(result).toEqual({
      ok: true,
      value: `edited ${join(cwd, 'report.md')}: replaced 2 regex matches`,
    });
    expect(readFileSync(join(cwd, 'report.md'), 'utf8')).toBe('On DATE and DATE\n');
  });

  it('supports capture-group references in the replacement', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x=1 y=2\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', regex: '(\\w)=(\\d)', replacement: '$2:$1' },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('1:x 2:y\n');
  });

  it('accepts only the i, m and s flags and rejects anything else', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'One one\n');

    const ok = await new FileEditTool().execute(
      { path: 'a.txt', regex: 'one', replacement: 'X', flags: 'i' },
      ctx
    );
    const bad = await new FileEditTool().execute(
      { path: 'a.txt', regex: 'one', replacement: 'X', flags: 'g' },
      ctx
    );

    expect(ok.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('X X\n');
    expect(bad).toEqual({
      ok: false,
      error: 'flags must be a string containing only i, m or s, got "g"',
    });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('X X\n');
  });

  it('errors on zero matches and leaves the file untouched', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'no dates here\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', regex: '\\d{4}-\\d{2}-\\d{2}', replacement: 'DATE' },
      ctx
    );

    expect(result).toEqual({
      ok: false,
      error: `regex \\d{4}-\\d{2}-\\d{2} not found in ${join(cwd, 'a.txt')}`,
    });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('no dates here\n');
  });

  it('reports an invalid pattern as a structured error without throwing', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', regex: '([unclosed', replacement: 'y' },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/^invalid regex "\(\[unclosed": /);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('x\n');
  });

  it('regex mode requires a replacement', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');

    const missing = await new FileEditTool().execute({ path: 'a.txt', regex: 'x' }, ctx);
    const nonString = await new FileEditTool().execute({ path: 'a.txt', regex: 'x', replacement: 7 }, ctx);

    expect(missing).toEqual({ ok: false, error: 'replacement required in regex mode' });
    expect(nonString).toEqual({ ok: false, error: 'replacement must be a string' });
  });

  it('rejects an empty or non-string pattern', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');

    const empty = await new FileEditTool().execute({ path: 'a.txt', regex: '', replacement: 'y' }, ctx);
    const nonString = await new FileEditTool().execute({ path: 'a.txt', regex: 5, replacement: 'y' }, ctx);

    expect(empty).toEqual({ ok: false, error: 'regex must be a non-empty string' });
    expect(nonString).toEqual({ ok: false, error: 'regex must be a non-empty string' });
  });

  it('oldString and regex are mutually exclusive, and one of them is required', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');

    const both = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 'x', regex: 'x', replacement: 'y' },
      ctx
    );
    const neither = await new FileEditTool().execute({ path: 'a.txt' }, ctx);

    expect(both).toEqual({ ok: false, error: 'pass either oldString or regex, not both' });
    expect(neither).toEqual({ ok: false, error: 'oldString or regex required' });
  });

  it('a non-string oldString is rejected instead of being coerced to "undefined"', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'undefined undefined\n');

    const result = await new FileEditTool().execute(
      { path: 'a.txt', oldString: 5, newString: 'y' },
      ctx
    );

    expect(result).toEqual({ ok: false, error: 'oldString must be a non-empty string' });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('undefined undefined\n');
  });

  it('rejects paths that resolve outside the agent cwd', async () => {
    const escape = await new FileEditTool().execute(
      { path: '../escape.txt', regex: 'x', replacement: 'y' },
      ctx
    );

    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/outside|escapes/);
  });

  it('reports a missing file as a structured error in regex mode', async () => {
    const result = await new FileEditTool().execute(
      { path: 'nope.txt', regex: 'x', replacement: 'y' },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/ENOENT/);
  });
});

describe('FileAppendTool', () => {
  it('appends a line without touching existing content', async () => {
    writeFileSync(join(cwd, 'log.txt'), 'line1\n');

    const result = await new FileAppendTool().execute(
      { path: 'log.txt', content: 'line2\n' },
      ctx
    );

    expect(result).toEqual({ ok: true, value: `appended 6 bytes to ${join(cwd, 'log.txt')}` });
    expect(readFileSync(join(cwd, 'log.txt'), 'utf8')).toBe('line1\nline2\n');
  });

  it('creates the file and parent directories when missing', async () => {
    const result = await new FileAppendTool().execute(
      { path: 'logs/deep/log.txt', content: 'first\n' },
      ctx
    );

    expect(result).toEqual({ ok: true, value: `appended 6 bytes to ${join(cwd, 'logs/deep/log.txt')}` });
    expect(readFileSync(join(cwd, 'logs/deep/log.txt'), 'utf8')).toBe('first\n');
  });

  it('is a mutating tool', () => {
    expect(new FileAppendTool().mutates()).toBe(true);
  });

  it('requires a path', async () => {
    await expect(new FileAppendTool().execute({ content: 'x' }, ctx)).resolves.toEqual({
      ok: false,
      error: 'path required',
    });
  });

  it('rejects paths that resolve outside the agent cwd', async () => {
    const escape = await new FileAppendTool().execute({ path: '../escape.txt', content: 'x' }, ctx);

    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/outside|escapes/);
  });
});

describe('MultiEditTool', () => {
  it('applies edits across multiple files in one call', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'one\n');
    writeFileSync(join(cwd, 'b.txt'), 'two\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'one', newString: '1' },
          { path: 'b.txt', oldString: 'two', newString: '2' },
        ],
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('1\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('2\n');
  });

  it('applies several edits to the same file in order, each seeing the prior result', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'first second third\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'first', newString: '1st' },
          { path: 'a.txt', oldString: '1st second', newString: '1st 2nd' },
          { path: 'a.txt', oldString: 'third', newString: '3rd' },
        ],
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('1st 2nd 3rd\n');
  });

  it('is a mutating tool', () => {
    expect(new MultiEditTool().mutates()).toBe(true);
  });

  it('reports which edits ran and how many', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'foo foo\n');
    writeFileSync(join(cwd, 'b.txt'), 'two\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'foo', newString: 'bar', replaceAll: true },
          { path: 'b.txt', oldString: 'two', newString: '2' },
        ],
      },
      ctx
    );

    expect(result).toEqual({
      ok: true,
      value:
        `multi-edit: applied 2 edits (${join(cwd, 'a.txt')}: replaced 2 occurrences; ` +
        `${join(cwd, 'b.txt')}: edited)`,
    });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('bar bar\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('2\n');
  });

  it('writes nothing when a later edit fails: the batch is atomic', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'one\n');
    writeFileSync(join(cwd, 'b.txt'), 'two\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'one', newString: '1' },
          { path: 'b.txt', oldString: 'missing', newString: '2' },
        ],
      },
      ctx
    );

    expect(result).toEqual({
      ok: false,
      error: `atomic batch failed: edits[1]: oldString not found in ${join(cwd, 'b.txt')} (no files were written)`,
    });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('two\n');
  });

  it('writes nothing when an edit is ambiguous without replaceAll', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'a b a b\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'b', newString: 'x' },
          { path: 'a.txt', oldString: 'a', newString: 'y' },
        ],
      },
      ctx
    );

    // The first edit already matches twice, so the batch dies at edits[0].
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/edits\[0\]: oldString ambiguous: 2 matches/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a b a b\n');
  });

  it('rejects a missing or empty edits array without touching anything', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'keep me\n');

    const missing = await new MultiEditTool().execute({}, ctx);
    const empty = await new MultiEditTool().execute({ edits: [] }, ctx);

    expect(missing).toEqual({ ok: false, error: 'edits must be a non-empty array' });
    expect(empty).toEqual({ ok: false, error: 'edits must be a non-empty array' });
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('keep me\n');
  });

  it('rejects malformed edits and paths outside the agent cwd', async () => {
    const noPath = await new MultiEditTool().execute(
      { edits: [{ oldString: 'x', newString: 'y' }] },
      ctx
    );
    const nonString = await new MultiEditTool().execute(
      { edits: [{ path: 'a.txt', oldString: 'x', newString: 7 }] },
      ctx
    );
    const escape = await new MultiEditTool().execute(
      { edits: [{ path: '../escape.txt', oldString: 'x', newString: 'y' }] },
      ctx
    );

    expect(noPath).toEqual({ ok: false, error: 'edits[0]: path and oldString required' });
    expect(nonString).toEqual({ ok: false, error: 'edits[0]: newString must be a string' });
    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/edits\[0\]:.*outside/);
  });

  it('reports a missing file as a structured, atomic failure', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'one\n');

    const result = await new MultiEditTool().execute(
      {
        edits: [
          { path: 'a.txt', oldString: 'one', newString: '1' },
          { path: 'nope.txt', oldString: 'x', newString: 'y' },
        ],
      },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/nope\.txt.*no files were written/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
  });

  it('treats a missing newString as an empty replacement, like file-edit', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'hello world\n');

    const result = await new MultiEditTool().execute(
      { edits: [{ path: 'a.txt', oldString: ' world' }] },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('hello\n');
  });
});

describe('PatchTool', () => {
  const CODE_TS = 'export function greet() {\n  return "old";\n}\n';

  const patchOf = (hunkLines: string[]) =>
    ['*** Begin Patch', '*** Update File: code.ts', '@@', ...hunkLines, '*** End Patch'].join('\n');

  it('applies the baseline patch: greeting old -> new', async () => {
    writeFileSync(join(cwd, 'code.ts'), CODE_TS);

    const result = await new PatchTool().execute(
      {
        path: 'code.ts',
        diff: patchOf([
          ' export function greet() {',
          '-  return "old";',
          '+  return "new";',
          ' }',
        ]),
      },
      ctx
    );

    expect(result).toEqual({
      ok: true,
      value: `patch: applied 1 hunk to ${join(cwd, 'code.ts')}`,
    });
    expect(readFileSync(join(cwd, 'code.ts'), 'utf8')).toBe(
      'export function greet() {\n  return "new";\n}\n'
    );
  });

  it('applies several hunks in order, each seeing the prior result, and keeps the trailing newline', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'one\ntwo\nthree\n');

    const result = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: [
          '*** Begin Patch',
          '*** Update File: a.txt',
          '@@',
          '-one',
          '+1',
          '@@',
          '-three',
          '+3',
          '*** End Patch',
        ].join('\n'),
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('1\ntwo\n3\n');
  });

  it('adds and removes lines through whole-line hunks', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'top\nbottom\n');

    const result = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: patchOf([
          ' top',
          '+middle',
          ' bottom',
        ]).replace('*** Update File: code.ts', '*** Update File: a.txt'),
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('top\nmiddle\nbottom\n');
  });

  it('preserves a file with no trailing newline', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'one\ntwo');

    const result = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-two', '+2', '*** End Patch'].join('\n'),
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n2');
  });

  it('treats an empty line inside a hunk as context for an empty line', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n\ny\n');

    const result = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: ['*** Begin Patch', '*** Update File: a.txt', '@@', ' x', '', '-y', '+z', '*** End Patch'].join('\n'),
      },
      ctx
    );

    expect(result.ok).toBe(true);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('x\n\nz\n');
  });

  it('is a mutating tool', () => {
    expect(new PatchTool().mutates()).toBe(true);
  });

  it('rejects a hunk whose context is not found, writing nothing', async () => {
    writeFileSync(join(cwd, 'code.ts'), CODE_TS);

    const result = await new PatchTool().execute(
      {
        path: 'code.ts',
        diff: patchOf([' export function greet() {', '-  return "absent";', '+  return "new";', ' }']),
      },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/context not found/);
    expect(readFileSync(join(cwd, 'code.ts'), 'utf8')).toBe(CODE_TS);
  });

  it('rejects an ambiguous hunk with multiple matches, writing nothing', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'dupe\ndupe\n');

    const result = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: ['*** Begin Patch', '*** Update File: a.txt', '@@', '-dupe', '+once', '*** End Patch'].join('\n'),
      },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/ambiguous: 2 matches/);
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('dupe\ndupe\n');
  });

  it('rejects a hunk that changes nothing', async () => {
    writeFileSync(join(cwd, 'code.ts'), CODE_TS);

    const result = await new PatchTool().execute(
      { path: 'code.ts', diff: patchOf([' export function greet() {', ' }']) },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/changes nothing/);
  });

  it('rejects malformed patches: no envelope, stray content, bad prefix', async () => {
    writeFileSync(join(cwd, 'code.ts'), CODE_TS);

    const noBegin = await new PatchTool().execute(
      { path: 'code.ts', diff: patchOf(['-  return "old";', '+  return "new";']).replace('*** Begin Patch\n', '') },
      ctx
    );
    const afterEnd = await new PatchTool().execute(
      {
        path: 'code.ts',
        diff: `${patchOf(['-  return "old";', '+  return "new";'])}\nstray`,
      },
      ctx
    );
    const badPrefix = await new PatchTool().execute(
      { path: 'code.ts', diff: patchOf(['*  return "old";', '+  return "new";']) },
      ctx
    );
    const noHunks = await new PatchTool().execute(
      { path: 'code.ts', diff: ['*** Begin Patch', '*** Update File: code.ts', '*** End Patch'].join('\n') },
      ctx
    );

    for (const result of [noBegin, afterEnd, badPrefix, noHunks]) {
      expect(result.ok).toBe(false);
    }
    expect(readFileSync(join(cwd, 'code.ts'), 'utf8')).toBe(CODE_TS);
  });

  it('rejects a patch whose Update File section disagrees with path', async () => {
    writeFileSync(join(cwd, 'code.ts'), CODE_TS);
    writeFileSync(join(cwd, 'other.ts'), CODE_TS);

    const result = await new PatchTool().execute(
      { path: 'other.ts', diff: patchOf(['-  return "old";', '+  return "new";']) },
      ctx
    );

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/patch updates code\.ts but path is other\.ts/);
    expect(readFileSync(join(cwd, 'code.ts'), 'utf8')).toBe(CODE_TS);
  });

  it('refuses multi-file patches and paths outside the agent cwd', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'x\n');
    writeFileSync(join(cwd, 'b.txt'), 'y\n');

    const twoFiles = await new PatchTool().execute(
      {
        path: 'a.txt',
        diff: [
          '*** Begin Patch',
          '*** Update File: a.txt',
          '@@',
          '-x',
          '+1',
          '*** Update File: b.txt',
          '*** End Patch',
        ].join('\n'),
      },
      ctx
    );
    const escape = await new PatchTool().execute(
      { path: '../escape.txt', diff: ['*** Begin Patch', '*** Update File: ../escape.txt', '@@', '-x', '+1', '*** End Patch'].join('\n') },
      ctx
    );

    expect(twoFiles.ok).toBe(false);
    expect(twoFiles.ok === false && twoFiles.error).toMatch(/single-file/);
    expect(escape.ok).toBe(false);
    expect(escape.ok === false && escape.error).toMatch(/outside/);
  });

  it('requires path and diff, and fails on a missing file', async () => {
    const noPath = await new PatchTool().execute({ diff: patchOf(['-a', '+b']) }, ctx);
    const noDiff = await new PatchTool().execute({ path: 'a.txt' }, ctx);
    const missingFile = await new PatchTool().execute(
      { path: 'absent.txt', diff: ['*** Begin Patch', '*** Update File: absent.txt', '@@', '-a', '+b', '*** End Patch'].join('\n') },
      ctx
    );

    expect(noPath).toEqual({ ok: false, error: 'path required' });
    expect(noDiff).toEqual({ ok: false, error: 'diff required' });
    expect(missingFile.ok).toBe(false);
    expect(missingFile.ok === false && missingFile.error).toMatch(/absent\.txt/);
  });
});

describe('default registry', () => {
  it('registers patch so the harness can dispatch it', () => {
    const registry = createDefaultRegistry();

    expect(registry.get('patch')).toBeInstanceOf(PatchTool);
    expect(registry.listSpecs().map((spec) => spec.function.name)).toContain('patch');
    expect(registry.mayMutate('patch', { path: 'a.txt', diff: 'x' })).toBe(true);
    expect(registry.get('patch')?.parameters).toMatchObject({
      type: 'object',
      required: ['path', 'diff'],
    });
  });
});
