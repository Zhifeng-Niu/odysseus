#!/usr/bin/env node
/**
 * Fitness measurement of the harness in this repo.
 *
 *   npx tsx src/scripts/fitness.ts              # human summary
 *   npx tsx src/scripts/fitness.ts --json       # machine-readable, for the RSI loop
 *   npx tsx src/scripts/fitness.ts --task <id>  # one baseline or authored task (direction pre/post-check)
 *
 * Always run inside the repo being measured: the score must reflect the code
 * on disk there, including a cycle's uncommitted or just-committed edits.
 */
import { measureFull, formatMeasurement, runSingleTask } from '../measure/fitness-script.js';
import { loadDotenv } from '../util/dotenv.js';
import { resolve } from 'node:path';

async function main(): Promise<void> {
  loadDotenv(resolve(process.cwd(), '.env'));
  const taskIndex = process.argv.indexOf('--task');
  const taskId = taskIndex >= 0 ? process.argv[taskIndex + 1] : undefined;
  if (taskId !== undefined) {
    console.log(JSON.stringify(await runSingleTask(process.cwd(), taskId)));
    return;
  }
  const json = process.argv.includes('--json');
  const measurement = await measureFull(process.cwd());
  console.log(formatMeasurement(measurement, { json }));
}

void main().catch((err: unknown) => {
  console.error('fitness failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
