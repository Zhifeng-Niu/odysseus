import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitTool } from '../../src/tools/git.js';

function sh(cwd: string, cmd: string): string {
  return execFileSync('bash', ['-c', cmd], { cwd, encoding: 'utf8' });
}

describe('GitTool diff', () => {
  let repo: string;
  const name = 'test-user';
  const email = 'test@example.com';

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), 'git-tool-test-'));
    sh(repo, 'git init -q');
    sh(repo, `git config user.name '${name}' && git config user.email '${email}'`);
    writeFileSync(join(repo, 'notes.md'), '# notes\n\npublished: 2019-11-03\n');
    sh(repo, 'git add -A && git commit -qm seed');
    writeFileSync(join(repo, 'notes.md'), '# notes\n\npublished: 2020-05-01\n');
  });

  afterAll(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it('default diff stays --stat', async () => {
    const res = await new GitTool().execute({ operation: 'diff', target: 'HEAD' }, { cwd: repo });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toContain('notes.md');
      expect(res.value).not.toContain('-published');
    }
  });

  it('unified diff emits -/+ content lines', async () => {
    const res = await new GitTool().execute(
      { operation: 'diff', target: 'HEAD', unified: true },
      { cwd: repo },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value).toContain('-published: 2019-11-03');
      expect(res.value).toContain('+published: 2020-05-01');
    }
  });
});
