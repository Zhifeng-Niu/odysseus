#!/usr/bin/env node
/**
 * Fitness measurement of the harness in this repo.
 *
 *   npx tsx src/scripts/fitness.ts          # human summary
 *   npx tsx src/scripts/fitness.ts --json   # machine-readable, for the RSI loop
 *
 * Always run inside the repo being measured: the score must reflect the code
 * on disk there, including a cycle's uncommitted or just-committed edits.
 */
import { measureFull, formatMeasurement } from '../measure/fitness-script.js';
import { loadDotenv } from '../util/dotenv.js';
import { resolve } from 'node:path';

async function main(): Promise<void> {
  loadDotenv(resolve(process.cwd(), '.env'));
  const json = process.argv.includes('--json');
  const measurement = await measureFull(process.cwd());
  console.log(formatMeasurement(measurement, { json }));
}

void main().catch((err: unknown) => {
  console.error('fitness failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
