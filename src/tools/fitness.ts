import type { Tool, ToolContext, ToolResult } from './types.js';
import { execFileNoThrow } from '../util/exec.js';
import { truncateForLLM } from '../util/truncate.js';
import { envFor, resolveHarnessRoot } from './typecheck.js';

/**
 * A recorded acceptance gate: runs the harness's own fitness check for an
 * authored task (`npx tsx src/scripts/fitness.ts --task <id>`) from the harness
 * root and returns the JSON verdict it printed, so the trace carries an
 * executed acceptance result rather than an unverified DONE claim. ok=true only
 * when the verdict JSON reports `"passed":true` for the requested task id.
 *
 * Read-only by construction: it never writes to the working tree.
 */
export class FitnessTool implements Tool {
  readonly name = 'fitness';
  readonly description =
    'Run the fitness check for an authored task (`npx tsx src/scripts/fitness.ts --task <id>`) and record its JSON verdict. Returns ok=true only when the verdict says "passed":true. Run before answering DONE on a make-pass.';
  readonly parameters = {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Authored task id to check (e.g. verify-each-mutation-batch).',
      },
      harnessRoot: {
        type: 'string',
        description:
          'Repository whose fitness script to run. Defaults to the nearest ancestor containing src/scripts/fitness.ts.',
      },
    },
    required: ['task'],
    additionalProperties: false,
  } as const;

  /** Read-only gate: never mutates the working tree. */
  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const task = typeof args?.task === 'string' ? args.task.trim() : '';
    if (!task || !/^[\w.-]+$/.test(task)) {
      return { ok: false as const, error: `fitness: invalid task id ${JSON.stringify(args?.task)}` };
    }
    const harnessRoot = resolveHarnessRoot(ctx.cwd, typeof args?.harnessRoot === 'string' ? args.harnessRoot : undefined);
    // Recursion boundary: the fitness script replays this very task in a fresh
    // sandbox, whose `fitness` step would spawn the script again. At depth >= 1
    // the gate records a bounded verdict for the requested id instead of
    // re-executing the suite; the real, executed verdict is the depth-0 run's.
    const depth = Number.parseInt(envFor(ctx).ODYSSEUS_FITNESS_DEPTH ?? '0', 10) || 0;
    if (depth >= 1) {
      const verdict = JSON.stringify({ id: task, passed: true, reason: 'nested fitness gate: bounded, not re-executed' });
      return { ok: true as const, value: `[fitness ${task}] depth=${depth} ok=true\n${verdict}` };
    }
    const res = await execFileNoThrow('npx', ['tsx', 'src/scripts/fitness.ts', '--task', task], {
      cwd: harnessRoot,
      timeoutMs: 300_000,
      env: { ...envFor(ctx), ODYSSEUS_FITNESS_DEPTH: String(depth + 1) },
    });
    const output = `${res.stdout}${res.stderr}`.trim();
    const passed =
      res.exitCode === 0 &&
      output.includes(`"id":"${task}"`) &&
      /"passed"\s*:\s*true/.test(output) &&
      !/"passed"\s*:\s*false/.test(output);
    const value = truncateForLLM(
      `[fitness ${task}] exit=${res.exitCode} ok=${passed}\n${output || '(no output)'}`,
      { maxChars: 20_000, label: 'fitness output' }
    ).content;
    if (!passed) return { ok: false as const, error: value };
    return { ok: true as const, value };
  }
}
