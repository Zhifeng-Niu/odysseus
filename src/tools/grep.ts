import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { quarantineExternalContent } from '../util/quarantine.js';
import { truncateForLLM } from '../util/truncate.js';
import { resolveInCtx } from './file.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

const DEFAULT_OUTPUT_CAP = 20_000;
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 5_000;
/** `.git` is never source, and it is huge: always excluded. */
const SKIPPED_DIR_NAMES = new Set(['.git']);

interface Walk {
  readonly files: readonly string[];
  /** True when the file-count cap stopped the walk early. */
  readonly capped: boolean;
}

/**
 * Breadth-first, sorted, deterministic: the same tree always yields the
 * same rows. Symlinks are neither followed nor reported — same stance as
 * the file tools, so a link pointing out of the tree is never traversed.
 */
async function walkFiles(dir: string): Promise<Walk> {
  const files: string[] = [];
  let capped = false;
  const queue: string[] = [dir];
  let head = 0;
  while (head < queue.length && !capped) {
    const current = queue[head];
    if (current === undefined) break;
    head += 1;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue; // an unreadable directory is skipped, not fatal
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.has(entry.name)) queue.push(full);
      } else if (entry.isFile()) {
        if (files.length >= MAX_FILES) {
          capped = true;
          break;
        }
        files.push(full);
      }
    }
  }
  files.sort();
  return { files, capped };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Literal, case-sensitive line search over a file or a directory tree.
 * Read-only: a search-only waypoint never needs a checkpoint.
 */
export class GrepTool implements Tool {
  readonly name = 'grep';
  readonly description =
    'Find every line containing a pattern in a file, or recursively under a directory ' +
    '(default: the whole agent cwd). Returns one `path:line:text` row per matching line, ' +
    'with paths relative to the agent cwd, plus a match count. Matching is literal and ' +
    'case-sensitive. `.git`, binary files and files over 1MB are skipped. Output is capped ' +
    'at 20k chars — if exceeded, a notice explains what was elided; narrow the path or the ' +
    'pattern to see more.';
  readonly parameters = {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Text to find on each line (literal, case-sensitive).' },
      path: {
        type: 'string',
        description: 'File or directory to search, agent-cwd-relative or absolute inside the cwd (default ".").',
      },
    },
    required: ['pattern'],
  };

  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const pattern = String(args.pattern ?? '');
    if (!pattern) return { ok: false, error: 'pattern required' };
    const rawPath = args.path === undefined || args.path === null ? '.' : String(args.path);
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const root = resolve(ctx.cwd);

    try {
      const info = await lstat(path);
      if (info.isSymbolicLink()) {
        return { ok: false, error: `path ${rawPath} is a symlink; symlinks are not followed` };
      }
      if (!info.isDirectory() && !info.isFile()) {
        return { ok: false, error: `path ${rawPath} is neither a file nor a directory` };
      }
      const walk: Walk = info.isDirectory()
        ? await walkFiles(path)
        : { files: [path], capped: false };

      const rows: string[] = [];
      const matchedFiles = new Set<string>();
      let skippedBinary = 0;
      let skippedOversize = 0;
      for (const file of walk.files) {
        let size: number;
        try {
          size = (await stat(file)).size;
        } catch {
          continue; // the tree changed under us: skip, not fatal
        }
        if (size > MAX_FILE_BYTES) {
          skippedOversize += 1;
          continue;
        }
        let content: string;
        try {
          content = await readFile(file, 'utf8');
        } catch {
          continue; // an unreadable file is skipped, not fatal
        }
        if (content.includes('\u0000')) {
          skippedBinary += 1;
          continue;
        }
        const display = relative(root, file);
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const raw = lines[i];
          if (raw === undefined) continue;
          const line = raw.replace(/\r$/, '');
          if (line.includes(pattern)) {
            rows.push(`${display}:${i + 1}:${line}`);
            matchedFiles.add(display);
          }
        }
      }

      const notes: string[] = [];
      if (skippedOversize > 0) notes.push(`[skipped ${skippedOversize} file(s) over ${MAX_FILE_BYTES} bytes]`);
      if (skippedBinary > 0) notes.push(`[skipped ${skippedBinary} binary file(s)]`);
      if (walk.capped) notes.push(`[stopped after ${MAX_FILES} files — narrow the path]`);

      const header =
        rows.length === 0
          ? `no matches for ${JSON.stringify(pattern)} under ${rawPath}`
          : `${rows.length} match(es) in ${matchedFiles.size} file(s) under ${rawPath}`;
      const body = rows.length === 0 ? header : `${rows.join('\n')}\n\n${header}\n${notes.join('\n')}`;

      const { content } = truncateForLLM(body, {
        maxChars: DEFAULT_OUTPUT_CAP,
        label: `grep ${JSON.stringify(pattern)} in ${rawPath}`,
      });
      // Matched file content is external data: it enters the prompt
      // quarantined, so instructions hidden in a source line stay data.
      return {
        ok: true,
        value: quarantineExternalContent(content, {
          origin: 'grep',
          provenance: `pattern=${pattern} path=${path}`,
        }),
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}
