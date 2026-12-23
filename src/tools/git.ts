import { execFileNoThrow } from '../util/exec.js';
import type { Tool, ToolContext, ToolResult } from './types.js';

type GitOperation = 'commit' | 'log' | 'status' | 'rev-parse' | 'diff';

/**
 * `reset` is deliberately not exposed: rollback belongs to the checkpoint
 * primitive, never to the agent's own hands.
 */
export class GitTool implements Tool {
  readonly name = 'git';
  readonly description =
    'Git wrapper. Operations: commit, log, status, rev-parse, diff. Uses execFile (no shell). ' +
    'Note: git reset is intentionally NOT exposed — rollback is owned by the checkpoint primitive.';
  readonly parameters = {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['commit', 'log', 'status', 'rev-parse', 'diff'] },
      message: { type: 'string', description: 'commit message (operation=commit)' },
      addAll: { type: 'boolean', description: 'git add -A before commit (operation=commit)' },
      target: { type: 'string', description: 'SHA or ref (operation=diff)' },
      unified: {
        type: 'boolean',
        description: 'unified content diff instead of --stat (operation=diff)',
      },
      limit: { type: 'number', description: 'commit count (operation=log)' },
      rev: { type: 'string', description: 'revision (operation=rev-parse, default HEAD)' },
    },
    required: ['operation'],
  };

  mutates(args: Record<string, unknown>): boolean {
    return args.operation === 'commit';
  }

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const op = String(args.operation ?? '') as GitOperation;
    switch (op) {
      case 'commit':
        return this.commit(args, ctx);
      case 'log':
        return this.log(args, ctx);
      case 'status':
        return this.status(ctx);
      case 'rev-parse':
        return this.revParse(args, ctx);
      case 'diff':
        return this.diff(args, ctx);
      default:
        return { ok: false, error: `Unknown git operation: ${op}` };
    }
  }

  private async git(args: readonly string[], ctx: ToolContext): Promise<ExecLike> {
    return execFileNoThrow('git', args, { cwd: ctx.cwd });
  }

  private async commit(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const message = String(args.message ?? '');
    if (!message) return { ok: false, error: 'commit message required' };

    if (args.addAll) {
      const add = await this.git(['add', '-A'], ctx);
      if (add.exitCode !== 0) return { ok: false, error: `git add failed: ${add.stderr}` };
    }

    const staged = await this.git(['diff', '--cached', '--quiet'], ctx);
    if (staged.exitCode === 0) return { ok: false, error: 'nothing staged to commit' };

    const commit = await this.git(['commit', '-m', message], ctx);
    if (commit.exitCode !== 0) return { ok: false, error: `git commit failed: ${commit.stderr}` };

    const sha = await this.git(['rev-parse', 'HEAD'], ctx);
    if (sha.exitCode !== 0) return { ok: false, error: `git rev-parse failed: ${sha.stderr}` };
    return { ok: true, value: sha.stdout.trim() };
  }

  private async log(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const limit = Number(args.limit ?? 10);
    const count = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 10;
    const result = await this.git(['log', '--pretty=format:%h %s', '-n', String(count)], ctx);
    return result.exitCode === 0
      ? { ok: true, value: result.stdout }
      : { ok: false, error: `git log failed: ${result.stderr}` };
  }

  private async status(ctx: ToolContext): Promise<ToolResult> {
    const result = await this.git(['status', '--porcelain'], ctx);
    if (result.exitCode !== 0) return { ok: false, error: `git status failed: ${result.stderr}` };
    const output = result.stdout.trimEnd();
    return { ok: true, value: output === '' ? 'nothing to commit, working tree clean' : output };
  }

  private async revParse(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const rev = String(args.rev ?? 'HEAD');
    const result = await this.git(['rev-parse', rev], ctx);
    return result.exitCode === 0
      ? { ok: true, value: result.stdout.trim() }
      : { ok: false, error: `git rev-parse failed: ${result.stderr}` };
  }

  private async diff(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    const target = args.target ? String(args.target) : 'HEAD';
    const unified = args.unified === true;
    const diffArgs = ['diff', '--no-color'];
    if (!unified) diffArgs.push('--stat');
    diffArgs.push(target);
    const result = await this.git(diffArgs, ctx);
    return result.exitCode === 0
      ? { ok: true, value: result.stdout }
      : { ok: false, error: `git diff failed: ${result.stderr}` };
  }
}

type ExecLike = Awaited<ReturnType<typeof execFileNoThrow>>;
