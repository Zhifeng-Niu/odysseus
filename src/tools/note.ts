import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { Tool, ToolContext, ToolResult } from './types.js';

/** Notes live inside the agent cwd under `.odysseus/`, one JSON object per line. */
const NOTES_DIR = '.odysseus';
const NOTES_FILE = 'notes.jsonl';
/** Notes are written, never read by this tool; keep the count cheap and bounded. */
const MAX_COUNT_BYTES = 1_000_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** One JSON object per line, and nothing else: a note is greppable, orderable, and append-safe. */
interface NoteRecord {
  readonly ts: string;
  readonly text: string;
}

/**
 * Counts the lines already in the note log so a result can say how much
 * memory has accumulated. A log that does not exist yet is zero notes;
 * one that cannot be read (permissions, or an unknown encoding) never
 * fails the write — the note still lands, the count just degrades to
 * "unknown" rather than lying with a number.
 */
async function countNotes(path: string): Promise<number | null> {
  try {
    const existing = await readFile(path, 'utf8');
    if (existing.length > MAX_COUNT_BYTES) return null;
    const lines = existing.split('\n');
    const lastEmpty = lines[lines.length - 1] === '';
    const rows = lastEmpty ? lines.slice(0, -1) : lines;
    return rows.filter((line) => line.trim().length > 0).length;
  } catch (err) {
    if (err !== null && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT') {
      return 0;
    }
    return null;
  }
}

/**
 * Appends a note to `.odysseus/notes.jsonl`, so knowledge persists across
 * waypoints as durable state in the repo rather than evaporating with the
 * conversation. The file and its directory are created on first use, and
 * existing notes are never modified — memory only grows.
 *
 * The path is not a parameter: notes always land in the same well-known
 * place, so a note taken in one cycle is findable by the next. The agent
 * cwd is the root, which keeps notes confined exactly like every other
 * write and means a checkpoint before the first note captures the state
 * the memory will grow from.
 */
export class NoteTool implements Tool {
  readonly name = 'note';
  readonly description =
    'Persist a note as durable memory: append one line to .odysseus/notes.jsonl inside the ' +
    'agent cwd. Each line is a JSON object `{"ts": <ISO timestamp>, "text": <note>}`, so notes ' +
    'stay greppable and ordered, and newlines inside the text are escaped rather than breaking ' +
    'the log. The file (and .odysseus/) is created on first use; existing notes are never ' +
    'modified. Read the log back with file-read (e.g. tail) to recall earlier notes.';
  readonly parameters = {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        description: 'The note to remember, in your own words (required, non-empty).',
      },
    },
    required: ['text'],
  };

  mutates(): boolean {
    // A note is a write: the runner checkpoints before the first one, and a
    // waypoint that only takes notes still counts as real progress.
    return true;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const text = String(args.text ?? '');
    if (!text.trim()) return { ok: false, error: 'text required' };

    const root = resolve(ctx.cwd);
    const path = join(root, NOTES_DIR, NOTES_FILE);
    // Defense in depth: the path is built from constants, but it must still
    // resolve inside the agent cwd like every other write.
    if (!path.startsWith(root + sep)) {
      return { ok: false, error: `note path resolves outside the agent cwd (${root})` };
    }

    const record: NoteRecord = { ts: new Date().toISOString(), text };
    try {
      const before = await countNotes(path);
      await mkdir(dirname(path), { recursive: true });
      // JSON.stringify escapes newlines in the text, so one note is exactly
      // one line and appends never corrupt earlier lines.
      await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
      const noteCount = before === null ? '1+' : String(before + 1);
      return { ok: true, value: `noted: ${text} (${noteCount} note(s) in ${path})` };
    } catch (err) {
      return { ok: false, error: errorMessage(err) };
    }
  }
}
