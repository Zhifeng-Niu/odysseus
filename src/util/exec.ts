import { execFileSync, spawn } from 'node:child_process';

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  command: string;
  args: readonly string[];
}

const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const OWN_PROCESS_GROUP = process.platform !== 'win32';

/**
 * Kills the child's whole tree: every descendant, then its process group.
 * Descendants are collected before anything dies — once the child is gone,
 * its children are reparented to launchd and can no longer be found from
 * here. Seen live: a timed-out measurement killed its npm layer, but the
 * sandbox steps it had spawned ran on for another eighty minutes.
 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  for (const descendant of descendantsOf(pid)) killOne(descendant);
  if (OWN_PROCESS_GROUP) killOne(-pid);
  killOne(pid);
}

function killOne(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

function descendantsOf(pid: number): number[] {
  const children = childrenOf(pid);
  return [...children, ...children.flatMap((child) => descendantsOf(child))];
}

function childrenOf(pid: number): number[] {
  try {
    const out = execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' });
    return out
      .trim()
      .split('\n')
      .filter((line) => line !== '')
      .map(Number)
      .filter((child) => Number.isInteger(child) && child > 0);
  } catch {
    return [];
  }
}

/**
 * Shell-free subprocess: never throws, never resolves through a shell.
 * Every subprocess in the codebase goes through here. A child that is
 * killed, times out or overruns its buffer takes its whole process tree
 * with it.
 */
export function execFileNoThrow(
  file: string,
  args: readonly string[],
  options: ExecOptions = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (exitCode: number, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      resolve({
        exitCode,
        stdout,
        stderr: error !== undefined && !stderr.includes(error) ? `${stderr}${error}\n` : stderr,
        command: file,
        args,
      });
    };
    const kill = () => killTree(child?.pid);
    const onAbort = () => kill();

    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: OWN_PROCESS_GROUP,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const onOutput = (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length + stderr.length > maxBuffer) {
        kill();
        finish(-1, `maxBuffer exceeded: more than ${maxBuffer} bytes of output`);
      }
    };
    child.stdout.on('data', onOutput);
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stdout.length + stderr.length > maxBuffer) {
        kill();
        finish(-1, `maxBuffer exceeded: more than ${maxBuffer} bytes of output`);
      }
    });

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        kill();
        finish(-1, `ETIMEDOUT: ${file} exceeded ${options.timeoutMs}ms`);
      }, options.timeoutMs);
    }
    if (options.signal) {
      if (options.signal.aborted) kill();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      finish(-1, `${err.code ?? 'error'}: ${err.message}`);
    });
    child.on('close', (code) => {
      // Sweep whatever the child left behind, on a clean exit too: nothing a
      // measurement started may outlive it.
      kill();
      finish(code ?? -1);
    });
  });
}
