import { execFileNoThrow } from '../util/exec.js';
import type { FitnessMeasurement } from './fitness-script.js';

/** The in-repo fitness command: run inside the target repo, never in-process. */
export const DEFAULT_MEASURE_COMMAND: readonly string[] = [
  'npx',
  'tsx',
  'src/scripts/fitness.ts',
  '--json',
];

/** A full measurement runs three suites; under load 15 minutes was not enough. */
/**
 * A measurement must be able to afford its own budget: tasks that each use
 * their whole TASK_TIME_BUDGET_MS (five minutes) must not outlast it. Seen
 * live in run 4 — thirteen authored tasks, several slow, and the thirty-minute
 * measurement gave up before the suite ended. Grow-only, like the control
 * plane: a slower measurement raises this, never the reverse.
 */
export const MEASURE_TIMEOUT_MS = 60 * 60_000;
const EXCERPT_CHARS = 400;

export class MeasureError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly output: string
  ) {
    super(message);
    this.name = 'MeasureError';
  }
}

/**
 * Measures fitness by running the fitness command inside `cwd`, so the code
 * being measured is the code on disk there — including anything a cycle just
 * edited. Parses the JSON line it prints.
 */
export async function measureInRepo(
  cwd: string,
  command: readonly string[] = DEFAULT_MEASURE_COMMAND,
  extraArgs: readonly string[] = []
): Promise<FitnessMeasurement> {
  const [file, ...args] = [...command, ...extraArgs];
  if (file === undefined) throw new MeasureError('measure command is empty', -1, '');
  const result = await execFileNoThrow(file, args, {
    cwd,
    timeoutMs: MEASURE_TIMEOUT_MS,
    // A parent tsx loader injected through NODE_OPTIONS breaks nested vitest workers.
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (result.exitCode !== 0) {
    const output = excerpt(`${result.stdout}\n${result.stderr}`.trim());
    throw new MeasureError(`fitness command failed (exit ${result.exitCode}): ${output}`, result.exitCode, output);
  }
  const lastLine = result.stdout.trim().split('\n').pop() ?? '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new MeasureError(`fitness command printed no JSON: ${excerpt(result.stdout)}`, 0, result.stdout);
  }
  if (!isMeasurement(parsed)) {
    throw new MeasureError('fitness command printed an unexpected shape', 0, lastLine);
  }
  return parsed;
}

function isMeasurement(value: unknown): value is FitnessMeasurement {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<FitnessMeasurement>;
  return (
    typeof record.score === 'number' &&
    typeof record.unitPassed === 'boolean' &&
    typeof record.summary === 'object' &&
    record.summary !== null
  );
}

/** Keeps the head (where the error line is) and the tail (where the stack ends). */
function excerpt(text: string): string {
  if (text.length <= EXCERPT_CHARS) return text;
  const half = EXCERPT_CHARS / 2;
  return `${text.slice(0, half)} … ${text.slice(-half)}`;
}

const TASK_COMMAND_SUFFIX = ['--task'] as const;

/** Runs one task by id inside the target repo: the pre-check and post-check of a direction. */
export async function runTaskInRepo(
  cwd: string,
  id: string,
  command: readonly string[] = DEFAULT_MEASURE_COMMAND
): Promise<{ id: string; passed: boolean; reason: string }> {
  const [file, ...args] = command;
  if (file === undefined) throw new MeasureError('measure command is empty', -1, '');
  const result = await execFileNoThrow(file, [...args, ...TASK_COMMAND_SUFFIX, id], {
    cwd,
    timeoutMs: MEASURE_TIMEOUT_MS,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  if (result.exitCode !== 0) {
    const output = excerpt(`${result.stdout}\n${result.stderr}`.trim());
    throw new MeasureError(`task command failed (exit ${result.exitCode}): ${output}`, result.exitCode, output);
  }
  const lastLine = result.stdout.trim().split('\n').pop() ?? '';
  const parsed: unknown = JSON.parse(lastLine);
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { id?: unknown }).id !== 'string') {
    throw new MeasureError('task command printed an unexpected shape', 0, lastLine);
  }
  const record = parsed as { id: string; passed?: unknown; reason?: unknown };
  return { id: record.id, passed: record.passed === true, reason: typeof record.reason === 'string' ? record.reason : '' };
}
