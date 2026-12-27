import { execFileNoThrow } from '../util/exec.js';
import { truncateForLLM } from '../util/truncate.js';
import { redactSecrets } from '../util/redact.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_OUTPUT_CAP = 20_000;

/** The one place a shell string is executed: `bash -c` via execFile, in the agent cwd. */
export class BashTool implements Tool {
  readonly name = 'bash';
  readonly description =
    'Run a shell command via `bash -c` in the agent cwd. Returns stdout (capped at 20k chars; ' +
    'if exceeded, a notice explains what was elided). Use for arbitrary one-off shell tasks ' +
    '(build, test, scripts). Prefer the dedicated file/git tools when they fit. ' +
    'Long-running commands are bounded by a timeout (default 30s).';
  readonly parameters = {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The bash command string to execute.' },
      timeoutMs: { type: 'number', description: 'Optional max runtime in milliseconds (default 30000).' },
    },
    required: ['command'],
  };

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const command = String(args.command ?? '');
    if (!command.trim()) return { ok: false, error: 'command required' };

    const timeoutMs =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
        ? Math.max(0, Math.floor(args.timeoutMs))
        : DEFAULT_TIMEOUT_MS;

    const result = await execFileNoThrow('bash', ['-c', command], {
      cwd: ctx.cwd,
      timeoutMs,
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });

    if (result.exitCode !== 0) {
      const { content } = truncateForLLM(redactSecrets(result.stderr.trim(), ctx.env), {
        maxChars: DEFAULT_OUTPUT_CAP,
        label: `stderr of: ${command}`,
      });
      return { ok: false, error: `exit ${result.exitCode}: ${content}` };
    }

    // Seen live: an env dump handed the model its own API key.
    const { content } = truncateForLLM(redactSecrets(result.stdout, ctx.env), {
      maxChars: DEFAULT_OUTPUT_CAP,
      label: `stdout of: ${command}`,
    });
    return { ok: true, value: content };
  }
}
