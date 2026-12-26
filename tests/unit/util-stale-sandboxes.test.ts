import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sweepStaleSandboxes, STALE_SANDBOX_AGE_MS } from '../../src/util/stale-sandboxes.js';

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
});

function exists(path: string): boolean {
  try {
    utimesSync(path, new Date(), new Date());
    return true;
  } catch {
    return false;
  }
}
