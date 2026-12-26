import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SANDBOX_PREFIXES = ['odysseus-task-', 'odysseus-probe-', 'odysseus-criterion-'] as const;

export const STALE_SANDBOX_AGE_MS = 60 * 60 * 1000;

/**
 * Removes the sandboxes a killed measurement left behind. A task run that
 * times out is killed as a tree, so its own cleanup never runs; seen live,
 * 346 sandboxes of a copied harness piled up in one day. Anything younger
 * than the age limit is left alone: it may belong to a run in flight.
 */
export async function sweepStaleSandboxes(
  dir: string = tmpdir(),
  maxAgeMs: number = STALE_SANDBOX_AGE_MS,
  now: number = Date.now()
): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const swept: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SANDBOX_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;
    const path = join(dir, entry.name);
    if (now - (await stat(path)).mtimeMs < maxAgeMs) continue;
    await rm(path, { recursive: true, force: true });
    swept.push(path);
  }
  return swept;
}
