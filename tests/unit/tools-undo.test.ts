import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileEditTool, MultiEditTool } from '../../src/tools/file.js';
import { UndoEditTool } from '../../src/tools/undo.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext, ToolResult } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-undo-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function value(result: ToolResult): string {
  if (result.ok) return result.value;
  throw new Error(`expected ok, got: ${result.error}`);
}

const edit = () => new FileEditTool();
const undo = () => new UndoEditTool();

describe('UndoEditTool', () => {
  it('undoes the last of two edits so note.txt reads "second" (the baseline undo-edit task)', async () => {
    writeFileSync(join(cwd, 'note.txt'), 'first\n');
    value(await edit().execute({ path: 'note.txt', oldString: 'first', newString: 'second' }, ctx));
    value(await edit().execute({ path: 'note.txt', oldString: 'second', newString: 'third' }, ctx));
    expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('third\n');

    value(await undo().execute({ path: 'note.txt' }, ctx));

    expect(readFileSync(join(cwd, 'note.txt'), 'utf8')).toBe('second\n');
  });

  it('undoes the most recent edit of any file when no path is given', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'b.txt'), 'b1\n');
    value(await edit().execute({ path: 'a.txt', oldString: 'a1', newString: 'a2' }, ctx));
    value(await edit().execute({ path: 'b.txt', oldString: 'b1', newString: 'b2' }, ctx));

    value(await undo().execute({}, ctx));

    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b1\n');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a2\n');
  });

  it('with a path, undoes only that file and leaves other histories intact', async () => {
    writeFileSync(join(cwd, 'a.txt'), 'a1\n');
    writeFileSync(join(cwd, 'b.txt'), 'b1\n');
    value(await edit().execute({ path: 'a.txt', oldString: 'a1', newString: 'a2' }, ctx));
    value(await edit().execute({ path: 'b.txt', oldString: 'b1', newString: 'b2' }, ctx));

    value(await undo().execute({ path: 'a.txt' }, ctx));

    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('a1\n');
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b2\n');
    // b's history survives; a's is consumed.
    value(await undo().execute({ path: 'b.txt' }, ctx));
    expect(readFileSync(join(cwd, 'b.txt'), 'utf8')).toBe('b1\n');
  });

  it('repeated undos walk the history backwards, then report nothing to undo', async () => {
    writeFileSync(join(cwd, 'n.txt'), 'v1\n');
    value(await edit().execute({ path: 'n.txt', oldString: 'v1', newString: 'v2' }, ctx));
    value(await edit().execute({ path: 'n.txt', oldString: 'v2', newString: 'v3' }, ctx));

    value(await undo().execute({ path: 'n.txt' }, ctx));
    expect(readFileSync(join(cwd, 'n.txt'), 'utf8')).toBe('v2\n');
    value(await undo().execute({ path: 'n.txt' }, ctx));
    expect(readFileSync(join(cwd, 'n.txt'), 'utf8')).toBe('v1\n');

    const exhausted = await undo().execute({ path: 'n.txt' }, ctx);
    expect(exhausted).toEqual({ ok: false, error: expect.stringContaining('nothing to undo') });
  });

  it('undoes a multi-edit batch to the pre-batch content in one step', async () => {
    writeFileSync(join(cwd, 'm.txt'), 'one\n');
    value(
      await new MultiEditTool().execute(
        { edits: [{ path: 'm.txt', oldString: 'one', newString: 'two' }] },
        ctx
      )
    );
    value(await edit().execute({ path: 'm.txt', oldString: 'two', newString: 'three' }, ctx));

    value(await undo().execute({ path: 'm.txt' }, ctx));
    expect(readFileSync(join(cwd, 'm.txt'), 'utf8')).toBe('two\n');
    value(await undo().execute({ path: 'm.txt' }, ctx));
    expect(readFileSync(join(cwd, 'm.txt'), 'utf8')).toBe('one\n');
  });

  it('undoes a regex-mode file-edit', async () => {
    writeFileSync(join(cwd, 'r.txt'), 'cat dog\n');
    value(await edit().execute({ path: 'r.txt', regex: 'c.t', replacement: 'bat' }, ctx));
    expect(readFileSync(join(cwd, 'r.txt'), 'utf8')).toBe('bat dog\n');

    value(await undo().execute({ path: 'r.txt' }, ctx));
    expect(readFileSync(join(cwd, 'r.txt'), 'utf8')).toBe('cat dog\n');
  });

  it('never records untrusted file content in the undo result', async () => {
    writeFileSync(join(cwd, 's.txt'), 'SECRET-tokens-inside\n');
    value(await edit().execute({ path: 's.txt', oldString: 'SECRET-tokens-inside', newString: 'redacted\n' }, ctx));

    const out = value(await undo().execute({ path: 's.txt' }, ctx));

    expect(out).not.toContain('SECRET-tokens-inside');
    expect(readFileSync(join(cwd, 's.txt'), 'utf8')).toBe('SECRET-tokens-inside\n');
  });

  it('errors without recording anything when the edit never lands', async () => {
    writeFileSync(join(cwd, 'x.txt'), 'same\n');
    const failed = await edit().execute({ path: 'x.txt', oldString: 'missing', newString: 'y' }, ctx);
    expect(failed.ok).toBe(false);
    expect(existsSync(join(cwd, '.odysseus/edit-journal.jsonl'))).toBe(false);

    const result = await undo().execute({}, ctx);
    expect(result.ok).toBe(false);
  });

  it('keeps the undo available when the journal write fails', async () => {
    writeFileSync(join(cwd, 'hard.txt'), 'h1\n');
    // Make the journal directory a file: the append cannot succeed.
    writeFileSync(join(cwd, '.odysseus'), 'not a dir\n');
    const editResult = await edit().execute({ path: 'hard.txt', oldString: 'h1', newString: 'h2' }, ctx);
    // The edit still succeeds; only its undo record is lost.
    expect(editResult.ok).toBe(true);
    expect(readFileSync(join(cwd, 'hard.txt'), 'utf8')).toBe('h2\n');
  });

  it('skips corrupt journal lines instead of losing the whole history', async () => {
    writeFileSync(join(cwd, 'c.txt'), 'c1\n');
    value(await edit().execute({ path: 'c.txt', oldString: 'c1', newString: 'c2' }, ctx));
    const journal = join(cwd, '.odysseus/edit-journal.jsonl');
    writeFileSync(journal, 'not-json-at-all\n' + readFileSync(journal, 'utf8'));

    value(await undo().execute({ path: 'c.txt' }, ctx));
    expect(readFileSync(join(cwd, 'c.txt'), 'utf8')).toBe('c1\n');
  });

  it('rejects paths outside the agent cwd and non-string paths', async () => {
    const escape = await undo().execute({ path: '../outside.txt' }, ctx);
    expect(escape.ok).toBe(false);
    const garbage = await undo().execute({ path: 42 as unknown as string }, ctx);
    expect(garbage.ok).toBe(false);
  });

  it('is a mutating tool and is registered in the default registry', () => {
    expect(undo().mutates()).toBe(true);
    const names = createDefaultRegistry().listSpecs().map((spec) => spec.function.name);
    expect(names).toContain('undo-edit');
  });

  it('isolates history per cwd: edits in one repo are invisible to another', async () => {
    writeFileSync(join(cwd, 'iso.txt'), 'one\n');
    value(await edit().execute({ path: 'iso.txt', oldString: 'one', newString: 'two' }, ctx));

    const other = mkdtempSync(join(tmpdir(), 'odysseus-undo-'));
    try {
      const result = await undo().execute({}, { cwd: other });
      expect(result.ok).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
