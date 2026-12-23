import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileNoThrow } from '../util/exec.js';

export interface TempRepoOptions {
  /** Synchronous seeding (writeFileSync/mkdirSync) run before the seed commit. */
  seed?: (root: string) => void;
}

/**
 * A throwaway git repo with one seed commit (README.md plus whatever the
 * seed adds), so everything a task pre-arranges is history and cannot
 * masquerade as the agent's progress.
 */
export async function createTempRepo(options: TempRepoOptions = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'odysseus-task-'));
  const git = (...args: string[]) => execFileNoThrow('git', args, { cwd: root });
  await git('init', '-q');
  await git('config', 'user.email', 'agent@example.test');
  await git('config', 'user.name', 'Odysseus Agent');
  await git('config', 'commit.gpgsign', 'false');
  await writeFile(join(root, 'README.md'), 'seed\n');
  options.seed?.(root);
  await git('add', '-A');
  await git('commit', '-q', '-m', 'seed');
  return root;
}

export async function removeTempRepo(root: string): Promise<void> {
  await rm(root, { recursive: true, force: true });
}
