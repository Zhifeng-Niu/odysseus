import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotenv } from '../../src/util/dotenv.js';

type Env = Record<string, string | undefined>;

const dirs: string[] = [];

function writeEnv(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dotenv-'));
  dirs.push(dir);
  const file = join(dir, '.env');
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadDotenv', () => {
  it('parses bare and quoted values into the target', () => {
    const target: Env = {};

    const parsed = loadDotenv(
      writeEnv('A=1\nB="two words"\nC=\'three\'\n# comment\n\nD=\n'),
      target
    );

    expect(parsed).toEqual({ A: '1', B: 'two words', C: 'three', D: '' });
    expect(target).toEqual({ A: '1', B: 'two words', C: 'three', D: '' });
  });

  it('keeps values already present in the target by default', () => {
    const target: Env = { A: 'existing' };

    loadDotenv(writeEnv('A=from-file\n'), target);

    expect(target.A).toBe('existing');
  });

  it('overwrites existing values when preserveExisting is false', () => {
    const target: Env = { A: 'existing' };

    loadDotenv(writeEnv('A=from-file\n'), target, { preserveExisting: false });

    expect(target.A).toBe('from-file');
  });

  it('is a no-op when the file is missing', () => {
    expect(loadDotenv(join(tmpdir(), 'no-such.env'), {})).toEqual({});
  });

  it('ignores lines without an equals sign', () => {
    expect(loadDotenv(writeEnv('garbage\nA=1\n'), {})).toEqual({ A: '1' });
  });
});
