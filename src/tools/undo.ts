import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Tool, ToolContext, ToolResult } from './types.js';
import { resolveInCtx } from './file.js';

/**
 * The edit journal: one JSON object per line under `.odysseus/`, the same
 * well-known place notes live. Each mutating edit appends the file's
 * previous content, so `undo-edit` can restore exactly the intermediate
 * state between edits — a state git cannot see, because the waypoint
 * runner checkpoints once before the first mutation, not per edit.
 *
 * The journal is state on disk, never in memory: a registry is created
 * fresh per run, so module-level state would both leak across runs and
 * miss sibling processes. Being on disk it also doubles as honest evidence
 * of work — a waypoint whose last edit was undone still differs from the
 * checkpoint by the journal line itself, which is the truth: an edit
 * happened and was then undone.
 */
const JOURNAL_DIR = '.odysseus';
const JOURNAL_FILE = 'edit-journal.jsonl';

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One JSON object per line, like notes.jsonl: greppable, orderable, append-safe. */
export interface EditJournalEntry {
  readonly ts: string;
  /** Path as recorded (resolved against the agent cwd at edit time). */
  readonly path: string;
  /** The file's full content immediately before the edit was applied. */
  readonly previous: string;
}

function journalPath(ctx: ToolContext): string {
  return join(resolve(ctx.cwd), JOURNAL_DIR, JOURNAL_FILE);
}

/**
 * Records the pre-edit content of one path. Best-effort by design: an
 * edit that succeeded must not be reported as failed just because its
 * undo record could not be written, so every failure is swallowed — undo
 * becomes unavailable for that edit, the edit itself stands.
 */
export async function recordEdit(ctx: ToolContext, path: string, previous: string): Promise<void> {
  const entry: EditJournalEntry = { ts: new Date().toISOString(), path, previous };
  try {
    const file = journalPath(ctx);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', flag: 'a' });
  } catch {
    // Swallowed deliberately (see above).
  }
}

/**
 * Reads the journal for one root. A missing journal is an empty history,
 * not an error; a line that does not parse is skipped rather than making
 * the whole history unusable — undo degrades to the last readable entry.
 */
async function readJournal(file: string): Promise<EditJournalEntry[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return [];
  }
  const entries: EditJournalEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as { ts?: unknown; path?: unknown; previous?: unknown };
      if (typeof parsed.path === 'string' && typeof parsed.previous === 'string') {
        entries.push({
          ts: typeof parsed.ts === 'string' ? parsed.ts : '',
          path: parsed.path,
          previous: parsed.previous,
        });
      }
    } catch {
      // Corrupt line: skip it, keep the rest of the history.
    }
  }
  return entries;
}

/**
 * Undoes the last recorded edit. Without `path`, the most recent edit in
 * the journal is undone, whatever file it touched; with `path`, only that
 * file's history is considered, so interleaved edits to several files can
 * each be undone independently. Undoing truncates the consumed entry, so
 * repeating the call walks the history backwards step by step.
 *
 * The restored content is written byte-for-byte and never echoed into the
 * result: the summary carries counts only, so untrusted file content can
 * not enter the conversation through an undo.
 */
export class UndoEditTool implements Tool {
  readonly name = 'undo-edit';
  readonly description =
    'Undo the last recorded file edit made by file-edit or multi-edit in this workspace, ' +
    'restoring the file to its content before that edit. Without `path` the most recent ' +
    'edit of any file is undone; with `path` only that file\'s last edit is. Repeating the ' +
    'call walks further back through the history. Edits made by file-write, file-append, ' +
    'patch or bash are not recorded and cannot be undone.';
  readonly parameters = {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description:
          'Undo the last edit to this file (agent-cwd-relative or absolute inside the cwd). ' +
          'Omit to undo the most recent edit of any file.',
      },
    },
    required: [],
  };

  mutates(): boolean {
    return true;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rawPath = args.path;
    let target: string | undefined;
    if (rawPath !== undefined && rawPath !== null) {
      if (typeof rawPath !== 'string' || rawPath === '') {
        return { ok: false, error: 'path must be a non-empty string' };
      }
      const resolved = resolveInCtx(rawPath, ctx);
      if (!resolved.ok) return resolved;
      target = resolved.path;
    }
    const file = journalPath(ctx);
    const entries = await readJournal(file);
    const scope = target ?? 'any file';
    if (entries.length === 0) {
      return { ok: false, error: `nothing to undo: no recorded edits for ${scope}` };
    }
    // Last matching entry wins; everything after it is older history.
    let index = -1;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (target === undefined || entries[i]?.path === target) {
        index = i;
        break;
      }
    }
    const entry = entries[index];
    if (entry === undefined) {
      return { ok: false, error: `nothing to undo: no recorded edits for ${scope}` };
    }
    try {
      await writeFile(entry.path, entry.previous, 'utf8');
    } catch (err) {
      return { ok: false, error: `undo failed for ${entry.path}: ${errorMessage(err)}` };
    }
    // Consume the entry only after the restore succeeded, so a failed undo
    // leaves the history intact and retryable.
    entries.splice(index, 1);
    try {
      const remaining =
        entries.length > 0 ? entries.map((e) => `${JSON.stringify(e)}\n`).join('') : '';
      await writeFile(file, remaining, 'utf8');
    } catch (err) {
      // The undo itself landed; a journal cleanup failure must not lie about
      // that, but the next undo may replay this entry — say so.
      return {
        ok: true,
        value: `undid the last edit to ${entry.path}: previous content restored (${entry.previous.length} bytes). Note: the journal could not be updated (${errorMessage(err)}), so the next undo may repeat this one.`,
      };
    }
    return {
      ok: true,
      value: `undid the last edit to ${entry.path}: previous content restored (${entry.previous.length} bytes); ${entries.length} recorded edit${entries.length === 1 ? '' : 's'} remain`,
    };
  }
}
