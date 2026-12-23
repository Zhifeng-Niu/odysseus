import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendJsonl, readJsonl } from '../../src/trace/jsonl.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'odysseus-jsonl-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('appendJsonl / readJsonl', () => {
  it('appends one JSON object per line and creates parent directories', async () => {
    const path = join(dir, 'nested', 'deeper', 'log.jsonl');

    await appendJsonl(path, { a: 1 });
    await appendJsonl(path, { b: 'two' });

    expect(await readJsonl(path)).toEqual([{ a: 1 }, { b: 'two' }]);
  });

  it('returns an empty array when the file does not exist', async () => {
    await expect(readJsonl(join(dir, 'missing.jsonl'))).resolves.toEqual([]);
  });

  it('skips malformed and blank lines instead of failing the whole read', async () => {
    const path = join(dir, 'log.jsonl');
    writeFileSync(path, '{"ok":1}\nnot json\n\n{"ok":2}\n{"truncated":');

    expect(await readJsonl(path)).toEqual([{ ok: 1 }, { ok: 2 }]);
  });
});
