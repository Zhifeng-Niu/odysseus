#!/usr/bin/env node
/**
 * Fitness measurement of the harness in this repo.
 *
 *   npx tsx src/scripts/fitness.ts              # human summary
 *   npx tsx src/scripts/fitness.ts --json       # machine-readable, for the RSI loop
 *   npx tsx src/scripts/fitness.ts --task <id>  # one baseline or authored task (direction pre/post-check)
 *   npx tsx src/scripts/fitness.ts --criterion <file>  # judge by a candidate criterion (separation test)
 *
 * Always run inside the repo being measured: the score must reflect the code
 * on disk there, including a cycle's uncommitted or just-committed edits.
 */
import { measureFull, formatMeasurement, runSingleTask } from '../measure/fitness-script.js';
import { validateCriterion } from '../measure/criterion.js';
import { loadDotenv } from '../util/dotenv.js';
import { sweepStaleSandboxes } from '../util/stale-sandboxes.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

async function main(): Promise<void> {
  loadDotenv(resolve(process.cwd(), '.env'));
  await sweepStaleSandboxes();
  const taskIndex = process.argv.indexOf('--task');
  const taskId = taskIndex >= 0 ? process.argv[taskIndex + 1] : undefined;
  if (taskId !== undefined) {
    console.log(JSON.stringify(await runSingleTask(process.cwd(), taskId)));
    return;
  }
  const json = process.argv.includes('--json');
  const criterionIndex = process.argv.indexOf('--criterion');
  let criterion;
  if (criterionIndex >= 0) {
    const file = process.argv[criterionIndex + 1];
    if (file === undefined) {
      console.error('fitness failed: --criterion needs a file');
      process.exit(1);
    }
    const validation = validateCriterion(JSON.parse(await readFile(file, 'utf8')));
    if (!validation.ok) {
      console.error(`fitness failed: criterion rejected: ${validation.problems.join('; ')}`);
      process.exit(1);
    }
    criterion = validation.criterion;
  }
  const measurement = await measureFull(process.cwd(), criterion);
  console.log(formatMeasurement(measurement, { json }));
}

void main().catch((err: unknown) => {
  console.error('fitness failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
