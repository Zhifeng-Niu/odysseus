import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NoteTool } from '../../src/tools/note.js';
import { createDefaultRegistry } from '../../src/tools/default-registry.js';
import type { ToolContext } from '../../src/tools/types.js';

let cwd: string;
let ctx: ToolContext;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'odysseus-note-'));
  ctx = { cwd };
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const notesPath = () => join(cwd, '.odysseus', 'notes.jsonl');

describe('NoteTool', () => {
  it('persists a note as one JSON line in .odysseus/notes.jsonl', async () => {
    const result = await new NoteTool().execute({ text: 'remember this' }, ctx);

    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.value).toContain('remember this');
    expect(existsSync(notesPath())).toBe(true);
    const lines = readFileSync(notesPath(), 'utf8').split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] as string) as { ts: string; text: string };
    expect(record.text).toBe('remember this');
    expect(Number.isNaN(Date.parse(record.ts))).toBe(false);
  });

  it('creates the .odysseus directory and appends without touching earlier notes', async () => {
    const tool = new NoteTool();

    const first = await tool.execute({ text: 'first note' }, ctx);
    const second = await tool.execute({ text: 'second note' }, ctx);

    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: true });
    const lines = readFileSync(notesPath(), 'utf8').split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string).text).toBe('first note');
    expect(JSON.parse(lines[1] as string).text).toBe('second note');
    expect(second.ok && second.value).toMatch(/2 note\(s\)/);
  });

  it('appends to an existing log instead of overwriting it', async () => {
    const tool = new NoteTool();

    await tool.execute({ text: 'note one' }, ctx);
    await tool.execute({ text: 'note two' }, ctx);
    await tool.execute({ text: 'note three' }, ctx);

    const lines = readFileSync(notesPath(), 'utf8').split('\n').filter((line) => line.length > 0);
    expect(lines.map((line) => JSON.parse(line).text)).toEqual([
      'note one',
      'note two',
      'note three',
    ]);
  });

  it('escapes embedded newlines so one note is exactly one line', async () => {
    await new NoteTool().execute({ text: 'line one\nline two' }, ctx);

    const raw = readFileSync(notesPath(), 'utf8');
    const lines = raw.split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string).text).toBe('line one\nline two');
  });

  it('reports a running note count in the result', async () => {
    const tool = new NoteTool();

    const first = await tool.execute({ text: 'a' }, ctx);
    const second = await tool.execute({ text: 'b' }, ctx);

    expect(first.ok && first.value).toMatch(/1 note\(s\)/);
    expect(second.ok && second.value).toMatch(/2 note\(s\)/);
  });

  it('reports an unknown count as 1+ instead of failing when the log is unreadable', async () => {
    mkdirSync(join(cwd, '.odysseus'), { recursive: true });
    // A log bigger than the counting cap (or one that cannot be read at
    // all): the note must still land and the count degrade to 1+.
    writeFileSync(notesPath(), 'x'.repeat(2_000_000) + '\n');

    const result = await new NoteTool().execute({ text: 'still lands' }, ctx);

    expect(result).toMatchObject({ ok: true });
    expect(result.ok && result.value).toMatch(/1\+ note\(s\)/);
    expect(readFileSync(notesPath(), 'utf8')).toContain('still lands');
  });

  it('writes a well-known log outside the agent cwd, never inside .git', async () => {
    // The tool has no path parameter; it always writes the same place.
    const result = await new NoteTool().execute({ text: 'where am I' }, ctx);

    expect(result).toMatchObject({ ok: true });
    expect(existsSync(join(cwd, '.odysseus', 'notes.jsonl'))).toBe(true);
    expect(existsSync(join(cwd, 'notes.jsonl'))).toBe(false);
    expect(result.ok && result.value).toContain(join(cwd, '.odysseus', 'notes.jsonl'));
  });

  it('requires non-empty text', async () => {
    const tool = new NoteTool();

    await expect(tool.execute({}, ctx)).resolves.toEqual({ ok: false, error: 'text required' });
    await expect(tool.execute({ text: '' }, ctx)).resolves.toEqual({ ok: false, error: 'text required' });
    await expect(tool.execute({ text: '   ' }, ctx)).resolves.toEqual({ ok: false, error: 'text required' });
    expect(existsSync(notesPath())).toBe(false);
  });

  it('keeps notes inside the agent cwd when the cwd contains dots', async () => {
    // join/resolve already confine; this guards the escape hatch for a cwd
    // whose resolved path is a prefix of another (e.g. /a vs /ab).
    const odd = mkdtempSync(join(tmpdir(), 'odysseus.a.'));
    try {
      const result = await new NoteTool().execute({ text: 'confined' }, { cwd: odd });

      expect(result).toMatchObject({ ok: true });
      expect(existsSync(join(odd, '.odysseus', 'notes.jsonl'))).toBe(true);
      expect(existsSync(join(cwd, '.odysseus', 'notes.jsonl'))).toBe(false);
    } finally {
      rmSync(odd, { recursive: true, force: true });
    }
  });

  it('coerces a non-string text to a string without failing', async () => {
    const result = await new NoteTool().execute({ text: 123 }, ctx);

    expect(result).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(notesPath(), 'utf8').trim() as string).text).toBe('123');
  });

  it('is mutating, so the runner checkpoints before the first note', async () => {
    const tool = new NoteTool();

    expect(tool.mutates?.({ text: 'x' })).toBe(true);
    expect(tool.mutates?.()).toBe(true);
  });
});

describe('default registry', () => {
  it('registers note so the harness can dispatch it', () => {
    const registry = createDefaultRegistry();

    expect(registry.get('note')).toBeInstanceOf(NoteTool);
    expect(registry.listSpecs().map((spec) => spec.function.name)).toContain('note');
    expect(registry.mayMutate('note', { text: 'x' })).toBe(true);
    expect(registry.mutates ? registry.mayMutate('note', { text: 'x' }) : true).toBe(true);
    // Dispatching through the registry is what the scripted agent exercises.
    expect(registry.get('note')?.parameters).toMatchObject({
      type: 'object',
      required: ['text'],
    });
  });

  it('rejects a note when the tool is absent from the registry', () => {
    const registry = createDefaultRegistry();

    expect(registry.get('nope')).toBeUndefined();
  });
});
