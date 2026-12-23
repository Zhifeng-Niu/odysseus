import { lstat, readdir } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { quarantineExternalContent } from '../util/quarantine.js';
import { truncateForLLM } from '../util/truncate.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

const DEFAULT_OUTPUT_CAP = 20_000;
const MAX_FILES = 5_000;
/** `.git` is never source, and it is huge: always excluded. */
const SKIPPED_DIR_NAMES = new Set(['.git']);

/** One pattern segment. `**` is a globstar; everything else is a regex. */
interface Segment {
  /** True for `**`: consumes any number of path segments, including none. */
  readonly globstar: boolean;
  /** Full-string matcher for one path segment; null only for globstars. */
  readonly regex: RegExp | null;
}

/**
 * Compiles one glob segment. `*` matches anything but `/`, `?` one
 * character, `[...]` a class (with `!` negation). An unterminated `[`
 * invalidates the whole pattern — no half-interpreted globs.
 */
function compileSegment(part: string): Segment | null {
  if (part === '**') return { globstar: true, regex: null };
  let source = '';
  let i = 0;
  while (i < part.length) {
    const char = part[i];
    if (char === undefined) break;
    i += 1;
    if (char === '*') {
      if (part[i] === '*') i += 1; // `**` inside a name: a wider `*`
      source += '[^/]*';
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    if (char === '[') {
      const end = part.indexOf(']', i);
      if (end === -1) return null;
      const body = part.slice(i, end);
      i = end + 1;
      const negated = body.startsWith('!');
      const chars = negated ? body.slice(1) : body;
      source += `[${negated ? '^' : ''}${[...chars].map(escapeRegexChar).join('')}]`;
      continue;
    }
    source += escapeRegexChar(char);
  }
  try {
    return { globstar: false, regex: new RegExp(`^${source}$`) };
  } catch {
    return null;
  }
}

function escapeRegexChar(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

function segmentMatches(segment: Segment, name: string): boolean {
  return segment.regex !== null && segment.regex.test(name);
}

interface ParsedPattern {
  /** Literal directory the match starts from, always inside the agent cwd. */
  readonly base: string;
  /** Pattern segments after the base; the last matches the file name. */
  readonly segments: readonly Segment[];
}

/**
 * Splits a pattern into its longest literal directory prefix plus segment
 * matchers, so a recursive pattern under a literal `src` only walks `src`
 * while `*.ts` and `**`-rooted patterns walk from the agent cwd. `.` and
 * empty segments are dropped, which normalizes redundant slashes; `..` is
 * rejected outright and the resolved base must stay inside the cwd — the
 * same confinement the file tools enforce.
 */
function parsePattern(pattern: string, root: string): ParsedPattern | null {
  const normalized = pattern.replace(/\\/g, '/');
  // An absolute pattern is resolved as written (then confinement-checked);
  // a relative one is resolved against the agent cwd.
  const absolute = normalized.startsWith('/');
  const parts = normalized
    .slice(absolute ? 1 : 0)
    .split('/')
    .filter((part) => part.length > 0 && part !== '.');
  if (parts.length === 0 || parts.includes('..')) return null;
  let literal = 0;
  while (literal < parts.length - 1 && !/[*?[]/.test(parts[literal] as string)) {
    literal += 1;
  }
  const base = resolve(absolute ? '/' : root, parts.slice(0, literal).join('/'));
  if (base !== root && !base.startsWith(root + sep)) return null;
  const segments: Segment[] = [];
  for (const part of parts.slice(literal)) {
    const segment = compileSegment(part);
    if (segment === null) return null;
    segments.push(segment);
  }
  return { base, segments };
}

/**
 * Whether `parts` (path segments relative to the base, file name last)
 * matches the whole pattern. `**` consumes zero or more parts, exactly
 * like a shell glob.
 */
function pathMatches(parts: readonly string[], segments: readonly Segment[]): boolean {
  if (segments.length === 0) return parts.length === 0;
  const first = segments[0];
  if (first === undefined) return false;
  const rest = segments.slice(1);
  if (first.globstar) {
    if (pathMatches(parts, rest)) return true; // `**` matched nothing
    return parts.length > 0 && pathMatches(parts.slice(1), segments); // absorbed one
  }
  if (parts.length === 0) return false;
  return segmentMatches(first, parts[0] as string) && pathMatches(parts.slice(1), rest);
}

/**
 * Pattern indices reachable after matching the directory path `parts`
 * exactly. A globstar either absorbs a part (index stays) or is skipped
 * (index advances, the part then matching the next segment); a plain
 * segment must match by name.
 */
function reachableStates(parts: readonly string[], segments: readonly Segment[]): Set<number> {
  let states = new Set<number>([0]);
  for (const part of parts) {
    const next = new Set<number>();
    for (const index of states) {
      const segment = segments[index];
      if (segment === undefined) continue;
      if (segment.globstar) {
        next.add(index); // this part absorbed by `**`
        const after = segments[index + 1];
        if (after !== undefined && (after.globstar || segmentMatches(after, part))) {
          next.add(index + 1); // `**` skipped; this part matches what follows
        }
      } else if (segmentMatches(segment, part)) {
        next.add(index + 1);
      }
    }
    states = next;
    if (states.size === 0) return states;
  }
  return states;
}

/**
 * Whether a directory at `parts` can still contain a match: some reachable
 * index leaves pattern segments unconsumed, so a file below can satisfy
 * the tail.
 */
function canDescend(parts: readonly string[], segments: readonly Segment[]): boolean {
  for (const index of reachableStates(parts, segments)) {
    if (index < segments.length) return true;
  }
  return false;
}

interface Walk {
  readonly files: readonly string[];
  readonly capped: boolean;
}

function partsOf(dir: string, base: string): string[] {
  return relative(base, dir).split('/').filter((part) => part.length > 0);
}

/**
 * Breadth-first, sorted, deterministic walk from `base` collecting every
 * file whose path matches the pattern, pruning directories the pattern
 * cannot reach. Symlinks are neither followed nor listed — the same
 * stance as the other file tools, so a link out of the tree is never
 * traversed.
 */
async function walkMatches(base: string, segments: readonly Segment[]): Promise<Walk> {
  const files: string[] = [];
  let capped = false;
  const queue: string[] = [base];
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
    const parts = partsOf(current, base);
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
        if (canDescend([...parts, entry.name], segments)) queue.push(full);
        continue;
      }
      if (entry.isFile() && pathMatches([...parts, entry.name], segments)) {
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

/**
 * Lists files whose path matches a glob pattern, relative to the agent
 * cwd. Read-only: a listing-only waypoint never creates a checkpoint.
 */
export class GlobTool implements Tool {
  readonly name = 'glob';
  readonly description =
    'List files whose path matches a glob pattern, relative to the agent cwd. Supported: ' +
    '`*` (any characters but `/`), `**` (any number of directories, including none), `?` ' +
    'and `[...]` character classes — e.g. `src/**/*.ts` or `**/*.test.ts`. Returns one ' +
    'path per line, sorted and agent-cwd-relative, plus a count. `.git` is always excluded; ' +
    'symlinks are neither followed nor listed. A pattern with no matches is ok, not an ' +
    'error. Output is capped at 20k chars with a notice when elided.';
  readonly parameters = {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob to match, agent-cwd-relative or absolute inside the cwd (e.g. src/**/*.ts).',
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
    const root = resolve(ctx.cwd);
    const parsed = parsePattern(pattern, root);
    if (parsed === null) {
      return {
        ok: false,
        error: `pattern ${JSON.stringify(pattern)} is invalid or escapes the agent cwd (${root})`,
      };
    }
    const { base, segments } = parsed;

    try {
      const info = await lstat(base);
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          error: `path ${JSON.stringify(pattern)} starts under a symlink; symlinks are not followed`,
        };
      }
      if (!info.isDirectory()) {
        return { ok: false, error: `path ${JSON.stringify(pattern)} is not a directory` };
      }

      const walk = await walkMatches(base, segments);
      const display = walk.files.map((file) => relative(root, file));
      const notes: string[] = [];
      if (walk.capped) notes.push(`[stopped after ${MAX_FILES} files — narrow the pattern]`);
      const header =
        display.length === 0
          ? `no files match ${JSON.stringify(pattern)}`
          : `${display.length} file(s) match ${JSON.stringify(pattern)}`;
      const summary = notes.length > 0 ? [header, ...notes].join('\n') : header;
      const body = display.length === 0 ? summary : `${display.join('\n')}\n\n${summary}`;

      const { content } = truncateForLLM(body, {
        maxChars: DEFAULT_OUTPUT_CAP,
        label: `glob ${JSON.stringify(pattern)}`,
      });
      // File names are external data: they enter the prompt quarantined so
      // an instruction hidden in a name stays data.
      return {
        ok: true,
        value: quarantineExternalContent(content, {
          origin: 'glob',
          provenance: `pattern=${pattern} base=${base}`,
        }),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
