import { readFileSync } from 'node:fs';

export interface DotenvOptions {
  /** Default true: real env wins over the file, as in standard dotenv. */
  preserveExisting?: boolean;
}

/** Minimal dependency-free .env loader. A missing file is a no-op. */
export function loadDotenv(
  filePath: string,
  target: Record<string, string | undefined> = process.env,
  options: DotenvOptions = {}
): Record<string, string> {
  const preserveExisting = options.preserveExisting ?? true;

  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }

  const parsed: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();

    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }

    if (!key) continue;
    parsed[key] = value;

    if (preserveExisting && target[key] !== undefined) continue;
    target[key] = value;
  }

  return parsed;
}
