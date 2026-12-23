import { readFile, writeFile } from 'node:fs/promises';
import { resolveInCtx } from './file.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

/**
 * Applies a V4A-style patch ("*** Begin Patch … *** End Patch") to one file.
 * The format is line-oriented and needs no fuzzing: every hunk's context and
 * removed lines must match the file exactly once, or nothing is written.
 *
 *   *** Begin Patch
 *   *** Update File: code.ts
 *   @@
 *    export function greet() {
 *   -  return "old";
 *   +  return "new";
 *    }
 *   *** End Patch
 *
 * Hunk lines carry a one-char prefix: a space is context, `-` is removed,
 * `+` is added. `@@` starts a hunk (anything after it is ignored); an empty
 * line inside a hunk is context for an empty line.
 */
const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const UPDATE_PREFIX = '*** Update File: ';

const CONTEXT_PREFIX = ' ';
const REMOVE_PREFIX = '-';
const ADD_PREFIX = '+';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface Hunk {
  /** Context + removed lines: what the file must contain for the hunk to apply. */
  readonly expected: readonly string[];
  /** Context + added lines: what replaces `expected`. */
  readonly replacement: readonly string[];
}

interface ParsedPatch {
  /** File named by the (single) *** Update File section. */
  readonly target: string;
  readonly hunks: readonly Hunk[];
}

/**
 * Splits text into logical lines: a trailing newline terminates the last line
 * rather than starting an empty one, so "the last line" of a file ending in a
 * newline is a real line. Same convention as file-read's tail.
 */
function logicalLines(text: string): { lines: string[]; trailingNewline: boolean } {
  if (text === '') return { lines: [], trailingNewline: false };
  const split = text.split('\n');
  const trailingNewline = split[split.length - 1] === '';
  return {
    lines: trailingNewline ? split.slice(0, -1) : split,
    trailingNewline,
  };
}

function excerpt(lines: readonly string[]): string {
  const text = lines.join('\n');
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

/**
 * Strict parser: unknown sections, lines outside a hunk, or a missing
 * envelope are errors, so a malformed patch can never look applied.
 */
function parsePatch(diff: string): { ok: true; patch: ParsedPatch } | { ok: false; error: string } {
  const { lines } = logicalLines(diff);
  if (lines.length === 0 || lines[0] !== BEGIN) {
    return { ok: false, error: `diff must start with "${BEGIN}"` };
  }
  let target: string | undefined;
  const hunks: Hunk[] = [];
  let expected: string[] = [];
  let replacement: string[] = [];
  let ended = false;

  const closeHunk = () => {
    if (expected.length === 0 && replacement.length === 0) return;
    hunks.push({ expected, replacement });
    expected = [];
    replacement = [];
  };

  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (ended) {
      if (line.trim().length > 0) {
        return { ok: false, error: `unexpected content after "${END}": ${line}` };
      }
      continue;
    }
    if (line === END) {
      ended = true;
      continue;
    }
    if (line.startsWith(UPDATE_PREFIX)) {
      const name = line.slice(UPDATE_PREFIX.length).trim();
      if (!name) {
        return { ok: false, error: `patch section names an empty file path: ${line}` };
      }
      if (target !== undefined) {
        return {
          ok: false,
          error: `only single-file patches are supported: found ${target} and ${name}`,
        };
      }
      target = name;
      continue;
    }
    if (line.startsWith('***')) {
      return { ok: false, error: `unsupported patch section: ${line}` };
    }
    if (line.startsWith('@@')) {
      closeHunk();
      continue;
    }
    if (target === undefined) {
      return { ok: false, error: `patch line before any *** Update File section: ${line}` };
    }
    if (line.startsWith(CONTEXT_PREFIX)) {
      expected.push(line.slice(1));
      replacement.push(line.slice(1));
    } else if (line.startsWith(REMOVE_PREFIX)) {
      expected.push(line.slice(1));
    } else if (line.startsWith(ADD_PREFIX)) {
      replacement.push(line.slice(1));
    } else if (line === '') {
      // An empty line inside a hunk is context for an empty line.
      expected.push('');
      replacement.push('');
    } else {
      return {
        ok: false,
        error: `invalid hunk line (expected ' ', '-' or '+' prefix): ${line}`,
      };
    }
  }
  closeHunk();
  if (!ended) {
    return { ok: false, error: `diff must end with "${END}"` };
  }
  if (target === undefined) {
    return { ok: false, error: `patch has no ${UPDATE_PREFIX.trimEnd()}section` };
  }
  if (hunks.length === 0) {
    return { ok: false, error: 'patch contains no hunks' };
  }
  for (const hunk of hunks) {
    if (hunk.expected.length === hunk.replacement.length) {
      const unchanged = hunk.expected.every((line, i) => line === hunk.replacement[i]);
      if (unchanged) {
        return { ok: false, error: `hunk changes nothing: ${excerpt(hunk.expected)}` };
      }
    }
  }
  return { ok: true, patch: { target, hunks } };
}

/** Every index where `expected` occurs as consecutive whole lines. */
function findMatches(lines: readonly string[], expected: readonly string[]): number[] {
  const hits: number[] = [];
  if (expected.length === 0) return hits;
  for (let start = 0; start + expected.length <= lines.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < expected.length; offset += 1) {
      if (lines[start + offset] !== expected[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) hits.push(start);
  }
  return hits;
}

/**
 * Applies hunks in memory, in order — each hunk sees the output of the
 * previous one — and never touches disk, so a failure at hunk N leaves the
 * file exactly as it started.
 */
function applyHunks(
  path: string,
  content: string,
  hunks: readonly Hunk[]
): { ok: true; content: string } | { ok: false; error: string } {
  const { lines, trailingNewline } = logicalLines(content);
  const working = [...lines];
  for (const hunk of hunks) {
    const hits = findMatches(working, hunk.expected);
    if (hits.length === 0) {
      return {
        ok: false,
        error: `hunk context not found in ${path}: ${excerpt(hunk.expected)}`,
      };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        error: `hunk context ambiguous: ${hits.length} matches in ${path}. Add more context lines.`,
      };
    }
    const start = hits[0];
    if (start === undefined) {
      return { ok: false, error: `hunk context not found in ${path}: ${excerpt(hunk.expected)}` };
    }
    working.splice(start, hunk.expected.length, ...hunk.replacement);
  }
  return {
    ok: true,
    content: working.length === 0 ? '' : working.join('\n') + (trailingNewline ? '\n' : ''),
  };
}

export class PatchTool implements Tool {
  readonly name = 'patch';
  readonly description =
    'Apply a V4A-style patch ("*** Begin Patch" / "*** Update File: <path>" / hunks / ' +
    '"*** End Patch") to one existing file. `path` names the target; the patch\'s Update File ' +
    'section must name the same file. Hunk lines are prefixed: " " context, "-" removed, ' +
    '"+" added; "@@" starts a hunk. Every hunk\'s context and removed lines must match the ' +
    'file exactly once — not found, ambiguous or no-op hunks fail the whole patch and ' +
    'nothing is written. The trailing-newline convention of the file is preserved.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Agent-cwd-relative or absolute path of the file to patch' },
      diff: {
        type: 'string',
        description: 'The patch text: *** Begin Patch, one *** Update File section, hunks, *** End Patch.',
      },
    },
    required: ['path', 'diff'],
  };

  mutates(): boolean {
    return true;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = typeof args.path === 'string' ? args.path : '';
    const diff = typeof args.diff === 'string' ? args.diff : '';
    if (!rawPath) return { ok: false, error: 'path required' };
    if (!diff) return { ok: false, error: 'diff required' };
    const resolved = resolveInCtx(rawPath, ctx);
    if (!resolved.ok) return resolved;
    const { path } = resolved;

    const parsed = parsePatch(diff);
    if (!parsed.ok) return parsed;
    const target = resolveInCtx(parsed.patch.target, ctx);
    if (!target.ok) {
      return { ok: false, error: `patch target: ${target.error}` };
    }
    if (target.path !== path) {
      return {
        ok: false,
        error: `patch updates ${parsed.patch.target} but path is ${rawPath}`,
      };
    }

    try {
      const original = await readFile(path, 'utf8');
      const applied = applyHunks(path, original, parsed.patch.hunks);
      if (!applied.ok) return applied;
      if (applied.content === original) {
        return { ok: false, error: `patch changes nothing in ${path}` };
      }
      await writeFile(path, applied.content, 'utf8');
      return {
        ok: true,
        value: `patch: applied ${parsed.patch.hunks.length} hunk${
          parsed.patch.hunks.length === 1 ? '' : 's'
        } to ${path}`,
      };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}
