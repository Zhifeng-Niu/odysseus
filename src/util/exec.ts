import { spawn } from 'node:child_process';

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
 * Kills the child's whole process group. Children run detached — in a group
 * of their own — so a measurement that times out takes its sandbox (`npm
 * test` and its workers) with it instead of leaving them as orphans. Seen
 * live: one leaked tree per cycle until the machine ran out of memory.
 */
function killGroup(pid: number | undefined): void {
  if (!OWN_PROCESS_GROUP || pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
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
    const kill = () => killGroup(child?.pid);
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
