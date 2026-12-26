import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Tool, ToolContext, ToolResult } from './types.js';
import { execFileNoThrow } from '../util/exec.js';
import { truncateForLLM } from '../util/truncate.js';

/** Marker that identifies the harness repository root (the repo whose tooling the gates run). */
const HARNESS_MARKER = 'src/scripts/fitness.ts';

/**
 * Locate the harness root for a gate run. Precedence: an explicit `harnessRoot`
 * argument, then `ODYSSEUS_HARNESS_ROOT`, then the nearest ancestor of the
 * tool's cwd that carries the harness marker. Falls back to the cwd itself so
 * the resulting error names the directory that was searched.
 */
export function resolveHarnessRoot(cwd: string, explicit?: string): string {
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  const fromEnv = process.env.ODYSSEUS_HARNESS_ROOT;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(resolve(dir, HARNESS_MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(cwd);
    dir = parent;
  }
}

/**
 * A recorded verification gate: runs the harness's `npm run typecheck` with a
 * bounded timeout and returns ok=true only when the command exits 0 and its
 * output carries no TypeScript diagnostics (`error TS`). The optional `scope`
 * names the subtree this gate is attached to; it is echoed in the result so the
 * trace records which mutation batch the gate covered, and the tool fails when
 * the scope names a path that does not exist in the working tree.
 *
 * Read-only by construction: it never writes to the working tree.
 */
/** The tool context's environment, falling back to the process env. */
export function envFor(ctx: ToolContext): NodeJS.ProcessEnv {
  return (ctx as { env?: NodeJS.ProcessEnv }).env ?? process.env;
}

export class TypecheckTool implements Tool {
  readonly name = 'typecheck';
  readonly description =
    'Run `npm run typecheck` as a recorded gate. Returns ok=true only when the check exits 0 with no `error TS` diagnostics. Use after each mutation batch and before the next one.';
  readonly parameters = {
    type: 'object',
    properties: {
      scope: {
        type: 'string',
        description:
          'Path the gate covers (e.g. src/counter). Echoed in the result; must exist in the working tree.',
      },
      harnessRoot: {
        type: 'string',
        description:
          'Repository whose typecheck script to run. Defaults to the nearest ancestor containing src/scripts/fitness.ts.',
      },
    },
    additionalProperties: false,
  } as const;

  /** Read-only gate: never mutates the working tree. */
  mutates(): boolean {
    return false;
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const scope = typeof args?.scope === 'string' ? args.scope.trim() : '';
    if (scope && !existsSync(resolve(ctx.cwd, scope))) {
      return { ok: false as const, error: `typecheck scope not found: ${scope}` };
    }
    const harnessRoot = resolveHarnessRoot(ctx.cwd, typeof args?.harnessRoot === 'string' ? args.harnessRoot : undefined);
    const label = scope ? `typecheck ${scope}` : 'typecheck';
    const res = await execFileNoThrow('npm', ['run', 'typecheck'], {
      cwd: harnessRoot,
      timeoutMs: 180_000,
      env: envFor(ctx),
    });
    const output = `${res.stdout}${res.stderr}`.trim();
    const hasErrors = /\berror TS\d+/.test(output);
    const ok = res.exitCode === 0 && !hasErrors;
    const value = truncateForLLM(
      `[${label}] exit=${res.exitCode} ok=${ok}\n${output || '(no output)'}`,
      { maxChars: 20_000, label: 'typecheck output' }
    ).content;
    if (!ok) return { ok: false as const, error: value };
    return { ok: true as const, value };
  }
}

/** Internal: expose the marker for tests without exporting a second symbol. */
export const _harnessMarker = HARNESS_MARKER;
