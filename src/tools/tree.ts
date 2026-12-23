import { lstat, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { quarantineExternalContent } from '../util/quarantine.js';
import { truncateForLLM } from '../util/truncate.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

const DEFAULT_OUTPUT_CAP = 20_000;
/** How many levels below the root to show when `depth` is omitted. */
const DEFAULT_DEPTH = 2;
const MAX_DEPTH = 20;
/** A hard ceiling on listed entries so a huge tree cannot hang the agent. */
const MAX_ENTRIES = 5_000;
/** `.git` is never source, and it is huge: always excluded. */
const SKIPPED_DIR_NAMES = new Set(['.git']);

interface Entry {
  readonly name: string;
  readonly directory: boolean;
}

interface TreeWalk {
  readonly lines: readonly string[];
  readonly files: number;
  readonly directories: number;
  readonly capped: boolean;
}

/**
 * Lists one directory's entries, sorted by name with files and directories
 * interleaved (`tree` order). Symlinks are neither followed nor descended:
 * they are shown as plain entries only when they are not the root, the same
 * stance as the other file tools, so a link out of the tree is never read.
 */
async function listEntries(dir: string): Promise<Entry[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const listed: Entry[] = [];
  for (const entry of entries) {
    if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
    // A symlink is a leaf: `isDirectory()` would follow it, `isFile()` alone
    // would drop it silently. Show it, never descend into it.
    if (entry.isSymbolicLink()) continue;
    listed.push({ name: entry.name, directory: entry.isDirectory() });
  }
  listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return listed;
}

/**
 * Renders `dir` as an indented tree, at most `depth` levels below it. Each
 * child of a level uses `indent + branch`; the last child of a level uses
 * `indent + lastBranch`, and its own children inherit the matching spacer.
 */
async function walk(
  dir: string,
  depth: number,
  indent: string,
  branch: string,
  lastBranch: string,
  walk0: { lines: string[]; files: number; directories: number; capped: boolean }
): Promise<void> {
  if (depth < 0 || walk0.capped) return;
  let entries: Entry[];
  try {
    entries = await listEntries(dir);
  } catch {
    // An unreadable directory is skipped, not fatal — the rest of the tree
    // still answers the question that was asked.
    return;
  }
  for (const [index, entry] of entries.entries()) {
    if (walk0.lines.length >= MAX_ENTRIES) {
      walk0.capped = true;
      return;
    }
    const last = index === entries.length - 1;
    const connector = last ? lastBranch : branch;
    walk0.lines.push(`${indent}${connector}${entry.name}${entry.directory ? '/' : ''}`);
    if (entry.directory) walk0.directories += 1;
    else walk0.files += 1;
    if (entry.directory && depth > 0) {
      await walk(
        join(dir, entry.name),
        depth - 1,
        `${indent}${last ? '    ' : '│   '}`,
        branch,
        lastBranch,
        walk0
      );
    }
  }
}

/**
 * Lists the directory tree under a path as an indented outline. Read-only:
 * a listing-only waypoint never creates a checkpoint.
 */
export class TreeTool implements Tool {
  readonly name = 'tree';
  readonly description =
    'List the directory tree under a path, agent-cwd-relative, as an indented outline. ' +
    '`depth` counts directory levels below the root: depth 1 shows only the root\'s ' +
    'immediate children (a directory appears as `name/` without its contents), the ' +
    'default is 2, the maximum is 20. Entries are sorted by name, files and ' +
    'directories interleaved, with a trailing summary of counts. `.git` is always ' +
    'excluded; symlinks are neither followed nor listed. Output is capped at 20k ' +
    'chars with a notice when elided.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory to list, agent-cwd-relative or absolute inside the cwd (e.g. src).',
      },
      depth: {
        type: 'number',
        description: `Directory levels below the root (default ${DEFAULT_DEPTH}, max ${MAX_DEPTH}). depth 1 lists only the root's children.`,
      },
    },
    required: ['path'],
  };

  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = typeof args.path === 'string' ? args.path : '';
    if (!rawPath) return { ok: false, error: 'path required' };
    const depthRaw = args.depth === undefined ? DEFAULT_DEPTH : args.depth;
    if (
      typeof depthRaw !== 'number' ||
      !Number.isInteger(depthRaw) ||
      depthRaw < 1 ||
      depthRaw > MAX_DEPTH
    ) {
      return {
        ok: false,
        error: `depth must be an integer between 1 and ${MAX_DEPTH}, got ${JSON.stringify(args.depth ?? 'undefined')}`,
      };
    }

    const root = resolve(ctx.cwd);
    const target = resolve(root, rawPath);
    if (target !== root && !target.startsWith(root + sep)) {
      return {
        ok: false,
        error: `path ${JSON.stringify(rawPath)} resolves outside the agent cwd (${root})`,
      };
    }

    try {
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          error: `path ${JSON.stringify(rawPath)} is a symlink; symlinks are not followed`,
        };
      }
      if (!info.isDirectory()) {
        return { ok: false, error: `path ${JSON.stringify(rawPath)} is not a directory` };
      }
    } catch (err) {
      return {
        ok: false,
        error: `path ${JSON.stringify(rawPath)}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const walk0 = { lines: [], files: 0, directories: 0, capped: false } as {
      lines: string[];
      files: number;
      directories: number;
      capped: boolean;
    };
    // The root line is the path as the caller wrote it (cwd-relative), so the
    // answer is recognizable even when the same tree is listed from elsewhere.
    const label = relative(root, target) === '' ? '.' : relative(root, target);
    walk0.lines.push(label);
    await walk(target, depthRaw - 1, '', '├── ', '└── ', walk0);

    const notes: string[] = [];
    if (walk0.capped) notes.push(`[stopped after ${MAX_ENTRIES} entries — narrow the path or lower the depth]`);
    const head =
      `${walk0.directories} director${walk0.directories === 1 ? 'y' : 'ies'}, ` +
      `${walk0.files} file${walk0.files === 1 ? '' : 's'} (depth ${depthRaw})`;
    const summary = notes.length > 0 ? [head, ...notes].join('\n') : head;
    const body = `${walk0.lines.join('\n')}\n\n${summary}`;

    const { content } = truncateForLLM(body, {
      maxChars: DEFAULT_OUTPUT_CAP,
      label: `tree ${JSON.stringify(rawPath)}`,
    });
    // Entry names are external data: they enter the prompt quarantined so an
    // instruction hidden in a name stays data.
    return {
      ok: true,
      value: quarantineExternalContent(content, {
        origin: 'tree',
        provenance: `path=${rawPath} depth=${depthRaw}`,
      }),
    };
  }
}
