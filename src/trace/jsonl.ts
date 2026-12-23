import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Appends one JSON object as a line, creating parent directories. */
export async function appendJsonl(path: string, record: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(record)}\n`, 'utf8');
}

/**
 * Reads a JSONL file. Malformed or blank lines are skipped: a corrupted
 * tail must not break reading the earlier records. A missing file is empty.
 */
export async function readJsonl(path: string): Promise<unknown[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  const records: unknown[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // Skip malformed line.
    }
  }
  return records;
}
