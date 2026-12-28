import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sweepStaleSandboxes, STALE_SANDBOX_AGE_MS } from '../../src/util/stale-sandboxes.js';

// Seen in the full suite: several tests run the fitness script at once, each sweep
// lists the same tmpdir, and a sandbox another test just removed is gone by stat.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const actualStat = actual.stat as unknown as (path: unknown, ...rest: unknown[]) => Promise<unknown>;
  return {
    ...actual,
    stat: async (path: unknown, ...rest: unknown[]) => {
      if (String(path).endsWith('odysseus-task-vanished')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return actualStat(path, ...rest);
    },
  };
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('sweepStaleSandboxes', () => {
  it('removes only the sandboxes older than the age limit, and nothing else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'odysseus-sweep-test-'));
    dirs.push(root);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of ['odysseus-task-old', 'odysseus-probe-old', 'odysseus-criterion-old']) {
      mkdirSync(join(root, name));
      utimesSync(join(root, name), twoHoursAgo, twoHoursAgo);
    }
    mkdirSync(join(root, 'odysseus-task-fresh'));
    mkdirSync(join(root, 'unrelated'));
    writeFileSync(join(root, 'odysseus-task-a-file'), 'not a directory');

    const swept = await sweepStaleSandboxes(root, STALE_SANDBOX_AGE_MS);

    expect(swept.sort()).toEqual(
      ['odysseus-criterion-old', 'odysseus-probe-old', 'odysseus-task-old'].map((name) => join(root, name))
    );
    expect(exists(join(root, 'odysseus-task-fresh'))).toBe(true);
    expect(exists(join(root, 'unrelated'))).toBe(true);
    expect(exists(join(root, 'odysseus-task-a-file'))).toBe(true);
  });

  it('skips a sandbox another process removed between listing and stat', async () => {
    const root = mkdtempSync(join(tmpdir(), 'odysseus-sweep-test-'));
    dirs.push(root);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of ['odysseus-task-vanished', 'odysseus-probe-old']) {
      mkdirSync(join(root, name));
      utimesSync(join(root, name), twoHoursAgo, twoHoursAgo);
    }

    const swept = await sweepStaleSandboxes(root, STALE_SANDBOX_AGE_MS);

    expect(swept).toEqual([join(root, 'odysseus-probe-old')]);
  });
});

function exists(path: string): boolean {
  try {
    utimesSync(path, new Date(), new Date());
    return true;
  } catch {
    return false;
  }
}
