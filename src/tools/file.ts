import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { truncateForLLM } from '../util/truncate.js';
import { redactSecrets } from '../util/redact.js';
import { quarantineExternalContent } from '../util/quarantine.js';
import { recordEdit } from './undo.js';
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
    'count as a line, and `tail` ignores offset/limit). Batch mode: pass `paths` (array of ' +
    'paths) to read every listed file in one call — each path followed by its content — ' +
    'so cross-file edits can be planned from a single bounded read.';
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
      paths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Batch mode: read every file in this list in one call; the result contains each ' +
          'path followed by its content. Mutually exclusive with path/offset/limit/tail.',
      },
    },
  };

  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    if (Array.isArray(args.paths)) return this.executeBatch(args.paths, ctx);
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
      // Secrets never reach the model, even from a file the agent may read.
      const body = redactSecrets(sliced.join('\n') + (trailingNewline && sliced.length > 0 ? '\n' : ''), ctx.env);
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

  /**
   * Batch mode: read every file in `paths` in one call. The result contains
   * each requested path followed by its content, so callers can plan
   * cross-file edits from a single bounded read. Same quarantine contract as
   * single-file reads: file content is external data and stays quarantined.
   */
  private async executeBatch(paths: readonly unknown[], ctx: ToolContext): Promise<ToolResult> {
    if (paths.length === 0) return { ok: false, error: 'paths must be a non-empty array' };
    const resolvedPaths: string[] = [];
    for (const entry of paths) {
      const rawPath = String(entry ?? '');
      if (!rawPath) return { ok: false, error: 'every entry in paths must be a non-empty string' };
      const resolved = resolveInCtx(rawPath, ctx);
      if (!resolved.ok) return resolved;
      resolvedPaths.push(resolved.path);
    }
    try {
      const sections: string[] = [];
      for (const path of resolvedPaths) {
        const { content } = truncateForLLM(await readFile(path, 'utf8'), {
          maxChars: DEFAULT_CHAR_CAP,
          from: 'head',
          label: `file ${path}`,
        });
        sections.push(`${path}:\n${content}`);
      }
      const { content } = truncateForLLM(sections.join('\n\n'), {
        maxChars: DEFAULT_CHAR_CAP,
        from: 'head',
        label: `batch read of ${resolvedPaths.length} files`,
      });
      return {
        ok: true,
        value: quarantineExternalContent(content, {
          origin: 'file-read',
          provenance: `paths=${resolvedPaths.join(',')}`,
        }),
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

/**
 * Applies a batch of file-edit style replacements in one call, atomically:
 * every edit must be applicable against the file as it exists when the
 * batch starts, or nothing is written at all. Multiple edits to the same
 * path apply in order; each one sees the output of the previous one.
 */
export class MultiEditTool implements Tool {
  readonly name = 'multi-edit';
  readonly description =
    'Apply a batch of file-edit replacements in one atomic call: `edits` is an ordered array ' +
    'of { path, oldString, newString, replaceAll? }. Every edit is validated first — a missing ' +
    'oldString, an ambiguous (non-replaceAll) match, an unknown file or a path outside the ' +
    'agent cwd fails the whole batch and writes nothing. Edits to the same path apply in ' +
    'order; each one sees the output of the previous one.';
  readonly parameters = {
    type: 'object',
    properties: {
      edits: {
        type: 'array',
        description: 'Ordered batch of edits to apply atomically.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Agent-cwd-relative or absolute path inside the cwd' },
            oldString: { type: 'string' },
            newString: { type: 'string' },
            replaceAll: {
              type: 'boolean',
              description: 'Replace every occurrence of oldString (default false: exactly one match).',
            },
          },
          required: ['path', 'oldString', 'newString'],
        },
      },
    },
    required: ['edits'],
  };

  mutates(): boolean {
    return true;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawEdits = args.edits;
    if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
      return { ok: false, error: 'edits must be a non-empty array' };
    }
    if (!rawEdits.every((edit) => edit !== null && typeof edit === 'object' && !Array.isArray(edit))) {
      return { ok: false, error: 'each edit must be an object' };
    }
    // Validate first (paths and shape), so a malformed entry can never
    // become a half-applied write.
    const entries: { index: number; path: string; oldString: string; newString: string; replaceAll: boolean }[] = [];
    for (let index = 0; index < rawEdits.length; index += 1) {
      const raw = rawEdits[index] as Record<string, unknown>;
      const rawPath = typeof raw.path === 'string' ? raw.path : '';
      const oldString = typeof raw.oldString === 'string' ? raw.oldString : '';
      const rawNew = typeof raw.newString === 'string' ? raw.newString : undefined;
      if (!rawPath || !oldString) {
        return { ok: false, error: `edits[${index}]: path and oldString required` };
      }
      const resolved = resolveInCtx(rawPath, ctx);
      if (!resolved.ok) return { ok: false, error: `edits[${index}]: ${resolved.error}` };
      // undefined keeps the file-edit convention: a missing newString is an
      // empty replacement, but a non-string is rejected loudly.
      if (rawNew === undefined && raw.newString !== undefined) {
        return { ok: false, error: `edits[${index}]: newString must be a string` };
      }
      entries.push({
        index,
        path: resolved.path,
        oldString,
        newString: rawNew ?? '',
        replaceAll: raw.replaceAll === true,
      });
    }
    try {
      // Read every file once up front, then apply the whole batch in memory:
      // a failure at edit N leaves every file exactly as it started.
      const contents = new Map<string, string>();
      for (const entry of entries) {
        if (contents.has(entry.path)) continue;
        try {
          contents.set(entry.path, await readFile(entry.path, 'utf8'));
        } catch (err) {
          // A missing file is an edit failure like any other: the batch
          // stops before any write, so the message says so explicitly.
          return {
            ok: false,
            error: `atomic batch failed: edits[${entry.index}]: ${errorMessage(err)} (no files were written)`,
          };
        }
      }
      const applied: string[] = [];
      // One journal entry per distinct path, holding the batch's original
      // content: undoing a multi-edit restores the pre-batch state for that
      // file in a single step.
      const journaled = new Set<string>();
      for (const entry of entries) {
        const original = contents.get(entry.path) as string;
        const occurrences = original.split(entry.oldString).length - 1;
        if (occurrences === 0) {
          return {
            ok: false,
            error:
              `atomic batch failed: edits[${entry.index}]: oldString not found in ${entry.path} ` +
              '(no files were written)',
          };
        }
        if (!entry.replaceAll && occurrences > 1) {
          return {
            ok: false,
            error:
              `atomic batch failed: edits[${entry.index}]: oldString ambiguous: ${occurrences} matches in ` +
              `${entry.path}. Include more context or set replaceAll. (no files were written)`,
          };
        }
        if (!journaled.has(entry.path)) {
          journaled.add(entry.path);
          await recordEdit(ctx, entry.path, original);
        }
        contents.set(
          entry.path,
          entry.replaceAll
            ? original.split(entry.oldString).join(entry.newString)
            : original.replace(entry.oldString, entry.newString)
        );
        applied.push(
          entry.replaceAll
            ? `${entry.path}: replaced ${occurrences} occurrence${occurrences === 1 ? '' : 's'}`
            : `${entry.path}: edited`
        );
      }
      // Only now, with every edit validated and applied in memory, touch disk.
      for (const [path, content] of contents) {
        await writeFile(path, content, 'utf8');
      }
      return {
        ok: true,
        value: `multi-edit: applied ${applied.length} edit${applied.length === 1 ? '' : 's'} (${applied.join('; ')})`,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}

/**
 * Parses and compiles the regex mode of file-edit. The pattern is a
 * JavaScript regex source; flags may include `i` (case-insensitive) and
 * `s` (dotAll) — and only those, so the mode stays predictable: `g` and
 * `y` are always forced on/off by the tool, and `m` is offered because
 * line-anchored patterns are the common case for text edits.
 */
function compileEditRegex(
  pattern: unknown,
  flags: unknown
): { ok: true; regex: RegExp } | { ok: false; error: string } {
  if (typeof pattern !== 'string' || pattern === '') {
    return { ok: false, error: 'regex must be a non-empty string' };
  }
  let flagString = '';
  if (flags !== undefined && flags !== null) {
    if (typeof flags !== 'string' || !/^[ims]*$/.test(flags)) {
      return { ok: false, error: `flags must be a string containing only i, m or s, got ${JSON.stringify(flags)}` };
    }
    flagString = flags;
  }
  try {
    // Global is forced: regex mode replaces every match, like replaceAll.
    return { ok: true, regex: new RegExp(pattern, `${flagString}g`) };
  } catch (err) {
    return { ok: false, error: `invalid regex ${JSON.stringify(pattern)}: ${errorMessage(err)}` };
  }
}

export class FileEditTool implements Tool {
  readonly name = 'file-edit';
  readonly description =
    'Replace text in a file. Literal mode: pass oldString (and newString) — replaces the ' +
    'single occurrence, errors if zero or multiple matches; replaceAll: true replaces every ' +
    'occurrence. Regex mode: pass regex and replacement instead of oldString — replaces every ' +
    'match of the pattern (global is forced; optional flags are i, m, s) with replacement, ' +
    'which may use $1-style group references; zero matches still errors.';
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
      regex: {
        type: 'string',
        description: 'JavaScript regex source. Replaces every match; use instead of oldString.',
      },
      replacement: {
        type: 'string',
        description: 'Replacement text for regex mode; may use $1-style group references.',
      },
      flags: { type: 'string', description: 'Optional regex flags: i, m, s only.' },
    },
    required: ['path'],
  };

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = String(args.path ?? '');
    if (!rawPath) return { ok: false, error: 'path required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;
    const hasRegex = args.regex !== undefined && args.regex !== null;
    const hasOldString = args.oldString !== undefined && args.oldString !== null;
    if (hasRegex && hasOldString) {
      return { ok: false, error: 'pass either oldString or regex, not both' };
    }
    if (!hasRegex && !hasOldString) {
      return { ok: false, error: 'oldString or regex required' };
    }
    if (hasRegex) {
      return this.executeRegex(args, resolved.path, ctx);
    }
    const oldString = args.oldString;
    if (typeof oldString !== 'string' || oldString === '') {
      return { ok: false, error: 'oldString must be a non-empty string' };
    }
    if (args.newString !== undefined && typeof args.newString !== 'string') {
      return { ok: false, error: 'newString must be a string' };
    }
    const newString = args.newString ?? '';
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
      // Record before writing: the undo journal stores what this edit is
      // about to replace. Best-effort — it can never fail the edit.
      await recordEdit(ctx, path, original);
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

  mutates(): boolean {
    return true;
  }

  /**
   * Regex mode: replace every match of the pattern, mirroring the
   * replaceAll semantics of literal mode (zero matches is an error, not a
   * silent no-op) so a regex edit either changes the file or fails loudly.
   */
  private async executeRegex(
    args: Record<string, unknown>,
    path: string,
    ctx: ToolContext
  ): Promise<ToolResult> {
    const compiled = compileEditRegex(args.regex, args.flags);
    if (!compiled.ok) return compiled;
    if (args.replacement === undefined || args.replacement === null) {
      return { ok: false, error: 'replacement required in regex mode' };
    }
    if (typeof args.replacement !== 'string') {
      return { ok: false, error: 'replacement must be a string' };
    }
    const replacement = args.replacement;
    try {
      const original = await readFile(path, 'utf8');
      const matches = original.match(compiled.regex);
      // match() with a global regex drops capture groups, but the count is
      // all we need here: the rewrite below uses replace() with the same
      // pattern, where groups are live for $1 references.
      const occurrences = matches === null ? 0 : matches.length;
      if (occurrences === 0) {
        return { ok: false, error: `regex ${compiled.regex.source} not found in ${path}` };
      }
      // Record before writing, like literal mode: best-effort, never fatal.
      await recordEdit(ctx, path, original);
      const updated = original.replace(compiled.regex, replacement);
      await writeFile(path, updated, 'utf8');
      return {
        ok: true,
        value: `edited ${path}: replaced ${occurrences} regex match${occurrences === 1 ? '' : 'es'}`,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}
