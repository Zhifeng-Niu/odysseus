import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { truncateForLLM } from '../util/truncate.js';
import { quarantineExternalContent } from '../util/quarantine.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

const DEFAULT_LINE_LIMIT = 1000;
const DEFAULT_CHAR_CAP = 20_000;

/**
 * Paths are agent-cwd-relative or absolute, and must resolve inside the
 * agent cwd — never the driver process's cwd, never outside the repo.
 * Symlinks are not followed, so a symlink pointing out of the tree is the
 * caller's concern.
 */
export function resolveInCtx(
  rawPath: string,
  ctx: ToolContext
): { ok: true; path: string } | { ok: false; error: string } {
  const root = resolve(ctx.cwd);
  const path = resolve(root, rawPath);
  if (path !== root && !path.startsWith(root + sep)) {
    return { ok: false, error: `path ${rawPath} resolves outside the agent cwd (${root})` };
  }
  return { ok: true, path };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

/**
 * A tail size must be a positive finite integer, or absent. `0` and garbage
 * are rejected loudly rather than silently ignored: a tail read that quietly
 * falls back to the head of the file looks successful but answers the wrong
 * question.
 */
function parseTail(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`tail must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Splits file text into logical lines: a trailing newline terminates the last
 * line rather than starting an empty one, so "the last 3 lines" of a file
 * ending in a newline are real lines — the same count `tail -n 3` reports.
 */
function logicalLines(text: string): { lines: readonly string[]; trailingNewline: boolean } {
  if (text === '') return { lines: [], trailingNewline: false };
  const split = text.split('\n');
  const trailingNewline = split[split.length - 1] === '';
  return {
    lines: trailingNewline ? split.slice(0, -1) : split,
    trailingNewline,
  };
}

export class FileReadTool implements Tool {
  readonly name = 'file-read';
  readonly description =
    'Read the contents of a file at the given path (UTF-8). Returns up to `limit` lines ' +
    'starting from `offset` (0-indexed). Default limit 1000 lines, 20k chars — if the file ' +
    'exceeds either, a truncation notice explains how to paginate with offset/limit. ' +
    'Alternatively set `tail` to read only the last N lines (a trailing newline does not ' +
    'count as a line, and `tail` ignores offset/limit).';
  readonly parameters = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Agent-cwd-relative or absolute path inside the cwd' },
      offset: { type: 'number', description: '0-indexed line to start from (default 0).' },
      limit: { type: 'number', description: `Max lines to return (default ${DEFAULT_LINE_LIMIT}).` },
      tail: {
        type: 'number',
        description: 'Read only the last N lines (overrides offset/limit).',
      },
    },
    required: ['path'],
  };

  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = String(args.path ?? '');
    if (!rawPath) return { ok: false, error: 'path required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    let tail: number | undefined;
    try {
      tail = parseTail(args.tail);
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
    const offset = parseNonNegativeInt(args.offset, 0);
    const limit = parseNonNegativeInt(args.limit, DEFAULT_LINE_LIMIT);
    try {
      const { lines, trailingNewline } = logicalLines(await readFile(path, 'utf8'));
      let sliced: readonly string[];
      let window: string;
      if (tail !== undefined) {
        const first = Math.max(0, lines.length - tail);
        sliced = lines.slice(first);
        window = `last ${sliced.length} of ${lines.length} lines (tail ${tail})`;
      } else {
        sliced = lines.slice(offset, offset + limit);
        window = `lines ${offset}..${Math.min(offset + limit, lines.length)} of ${lines.length}`;
      }
      const body = sliced.join('\n') + (trailingNewline && sliced.length > 0 ? '\n' : '');
      const { content } = truncateForLLM(body, {
        maxChars: DEFAULT_CHAR_CAP,
        from: tail !== undefined ? 'tail' : 'head',
        label: `file ${path} (${window})`,
      });
      // File content is external data: it enters the prompt quarantined so
      // any instruction inside stays data (indirect-injection defense).
      return {
        ok: true,
        value: quarantineExternalContent(content, { origin: 'file-read', provenance: `path=${path}` }),
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}

export class FileWriteTool implements Tool {
  readonly name = 'file-write';
  readonly description =
    'Write content to a file inside the agent cwd, creating parent directories if needed.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to write' },
      content: { type: 'string', description: 'Full content to write' },
    },
    required: ['path', 'content'],
  };

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = String(args.path ?? '');
    if (!rawPath) return { ok: false, error: 'path required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const content = String(args.content ?? '');
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content, 'utf8');
      return { ok: true, value: `wrote ${content.length} bytes to ${path}` };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}

export class FileAppendTool implements Tool {
  readonly name = 'file-append';
  readonly description =
    'Append content to the end of a file inside the agent cwd, creating the file (and parent ' +
    'directories) if it does not exist. Existing content is never modified.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Path to append to' },
      content: { type: 'string', description: 'Content to append' },
    },
    required: ['path', 'content'],
  };

  mutates(): boolean {
    return true;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = String(args.path ?? '');
    if (!rawPath) return { ok: false, error: 'path required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const content = String(args.content ?? '');
    try {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, content, 'utf8');
      return { ok: true, value: `appended ${content.length} bytes to ${path}` };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}

export class FileEditTool implements Tool {
  readonly name = 'file-edit';
  readonly description =
    'Replace the single occurrence of oldString with newString. Errors if zero or multiple ' +
    'matches. Set replaceAll: true to replace every occurrence instead — then multiple ' +
    'matches are expected, and zero matches still errors.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: { type: 'string' },
      oldString: { type: 'string' },
      newString: { type: 'string' },
      replaceAll: {
        type: 'boolean',
        description: 'Replace every occurrence of oldString (default false: exactly one match).',
      },
    },
    required: ['path', 'oldString', 'newString'],
  };

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = String(args.path ?? '');
    const oldString = String(args.oldString ?? '');
    if (!rawPath || !oldString) return { ok: false, error: 'path and oldString required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const newString = String(args.newString ?? '');
    const replaceAll = args.replaceAll === true;
    try {
      const original = await readFile(path, 'utf8');
      const occurrences = original.split(oldString).length - 1;
      if (occurrences === 0) {
        return { ok: false, error: `oldString not found in ${path}` };
      }
      if (!replaceAll && occurrences > 1) {
        return {
          ok: false,
          error: `oldString ambiguous: ${occurrences} matches in ${path}. Use file-write, include more context, or set replaceAll.`,
        };
      }
      await writeFile(
        path,
        replaceAll ? original.split(oldString).join(newString) : original.replace(oldString, newString),
        'utf8'
      );
      return {
        ok: true,
        value: replaceAll
          ? `edited ${path}: replaced ${occurrences} occurrence${occurrences === 1 ? '' : 's'}`
          : `edited ${path}`,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}
