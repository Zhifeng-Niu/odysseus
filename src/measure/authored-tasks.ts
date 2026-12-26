import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import type { LLMCompletion, ToolCall } from '../llm/provider.js';
import type { TaskCase } from './task-suite.js';

export const AUTHORED_TASKS_DIR = 'src/measure/authored';
export const AUTHORED_TASK_SUFFIX = '.task.json';
/** Repo-relative directory of support scripts copied into each authored-task sandbox. */
export const SUPPORT_SCRIPTS_DIR = 'scripts';
const SUPPORT_SCRIPT_EXTENSIONS = new Set(['.mjs', '.cjs', '.js']);

/**
 * A task in data form, so an agent can author one as JSON: `files` replaces
 * the seed function and `steps` is a literal list of scripted completions.
 */
export interface AuthoredTaskData {
  id: string;
  direction?: string;
  goal: string;
  /** One line: the tool or parameter the steps use that does not exist yet. */
  capability?: string;
  files?: readonly { path: string; content: string }[];
  steps: readonly LLMCompletion[];
  acceptance: TaskCase['acceptance'];
}

export function authoredTaskPath(repoCwd: string, id: string): string {
  return join(repoCwd, AUTHORED_TASKS_DIR, `${id}${AUTHORED_TASK_SUFFIX}`);
}

/** Fills the defaults a JSON author may leave out; null when the step is not a step. */
export function toCompletion(raw: unknown): LLMCompletion | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.toolCalls !== undefined && !Array.isArray(record.toolCalls)) return null;
  const toolCalls: ToolCall[] = [];
  for (const item of Array.isArray(record.toolCalls) ? record.toolCalls : []) {
    const call = toToolCall(item);
    if (call === null) return null;
    toolCalls.push(call);
  }
  const content = typeof record.content === 'string' ? record.content : '';
  const finish = record.finishReason;
  const finishReason: LLMCompletion['finishReason'] =
    finish === 'stop' || finish === 'length' || finish === 'tool_calls'
      ? finish
      : toolCalls.length > 0
        ? 'tool_calls'
        : 'stop';
  return {
    content,
    model: 'scripted',
    usage: { inputTokens: 0, outputTokens: 0 },
    finishReason,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

interface AuthoredArtifactAcceptance {
  path: string;
  contains: string | string[];
}

/**
 * Authored-task steps may run repo support scripts (e.g.
 * `node scripts/read-own-trace.mjs`), but the sandbox repo is seeded only
 * from `data.files`, so the step would fail with MODULE_NOT_FOUND. The seed
 * therefore also copies the repo's own top-level support scripts into the
 * sandbox root. Returns the list of relative paths copied.
 */
export function copySupportScripts(repoCwd: string, root: string): string[] {
  const sourceDir = join(repoCwd, SUPPORT_SCRIPTS_DIR);
  if (!existsSync(sourceDir)) return [];
  const copied: string[] = [];
  for (const entry of readdirSync(sourceDir)) {
    const source = join(sourceDir, entry);
    if (!statSync(source).isFile()) continue;
    if (!SUPPORT_SCRIPT_EXTENSIONS.has(entry.slice(entry.lastIndexOf('.')))) continue;
    mkdirSync(join(root, SUPPORT_SCRIPTS_DIR), { recursive: true });
    copyFileSync(source, join(root, SUPPORT_SCRIPTS_DIR, entry));
    copied.push(join(SUPPORT_SCRIPTS_DIR, entry));
  }
  return copied;
}

/**
 * Authored tasks may list several required substrings for one file
 * (`contains` as an array). The harness's artifact check matches a single
 * substring per artifact entry, so expand each array into one entry per
 * substring (an AND of the same substrings).
 */
function normalizeAcceptance(
  acceptance: AuthoredTaskData['acceptance'],
  steps: AuthoredTaskData['steps'],
): TaskCase['acceptance'] {
  if (!acceptance) return acceptance;
  const artifacts = (acceptance.artifacts ?? []).map((artifact) => {
    const contains = (artifact as AuthoredArtifactAcceptance).contains;
    if (!Array.isArray(contains)) return artifact;
    return contains.map((fragment) => ({ path: artifact.path, contains: fragment }));
  });
  // Authored tasks may pin a tool-result check by `toolCallId` (a scripted
  // step's call id) instead of by tool name. The harness checker matches by
  // tool name only, so resolve ids against the task's own steps and expand
  // `outputContains` arrays into one entry per substring (an AND).
  const callIdToTool = new Map<string, string>();
  for (const step of steps) {
    for (const call of step.toolCalls ?? []) {
      if (call?.id && call?.function?.name) callIdToTool.set(call.id, call.function.name);
    }
  }
  const toolResults = (acceptance.toolResults ?? [])
    .map((entry) => {
      const spec = entry as AuthoredToolResultAcceptance;
      const tool = spec.tool ?? (spec.toolCallId ? callIdToTool.get(spec.toolCallId) : undefined);
      if (!tool) return [];
      const contains = Array.isArray(spec.outputContains)
        ? spec.outputContains
        : [spec.outputContains];
      return contains.map((fragment) => ({ tool, contains: fragment }));
    })
    .flat();
  return {
    ...acceptance,
    artifacts: artifacts.flat(),
    ...(toolResults.length > 0 ? { toolResults } : {}),
  };
}

interface AuthoredToolResultAcceptance {
  tool?: string;
  toolCallId?: string;
  outputContains: string | string[];
}

export function taskFromData(data: AuthoredTaskData, repoCwd: string = process.cwd()): TaskCase {
  const files = data.files ?? [];
  const steps = data.steps.map(toCompletion).filter((step): step is LLMCompletion => step !== null);
  const seedFiles = (root: string) => {
    // Harness support first (repo src/tests/configs/node_modules) so the
    // sandbox can run repo tooling (e.g. `npx vitest run` with relative
    // `src/` imports); task files land after and win on path conflicts.
    copyHarnessSupport(repoCwd, root);
    for (const file of files) {
      mkdirSync(dirname(join(root, file.path)), { recursive: true });
      writeFileSync(join(root, file.path), file.content);
    }
    copySupportScripts(repoCwd, root);
  };
  return {
    id: data.id,
    goal: data.goal,
    ...(files.length > 0 ? { seed: seedFiles } : {}),
    steps: () => steps,
    acceptance: normalizeAcceptance(data.acceptance, data.steps),
  };
}

export async function loadAuthoredTasks(
  repoCwd: string
): Promise<{ tasks: TaskCase[]; problems: string[] }> {
  const dir = join(repoCwd, AUTHORED_TASKS_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { tasks: [], problems: [] };
  }
  const tasks: TaskCase[] = [];
  const problems: string[] = [];
  for (const name of names.filter((n) => n.endsWith(AUTHORED_TASK_SUFFIX)).sort()) {
    const path = join(dir, name);
    let data: unknown;
    try {
      data = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      problems.push(`${name}: malformed JSON`);
      continue;
    }
    if (!looksLikeTask(data)) {
      problems.push(`${name}: not a task`);
      continue;
    }
    tasks.push(taskFromData(data, repoCwd));
  }
  return { tasks, problems };
}

function looksLikeTask(value: unknown): value is AuthoredTaskData {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<AuthoredTaskData>;
  return (
    typeof record.id === 'string' &&
    typeof record.goal === 'string' &&
    Array.isArray(record.steps) &&
    typeof record.acceptance === 'object' &&
    record.acceptance !== null
  );
}

function toToolCall(raw: unknown): ToolCall | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as { id?: unknown; function?: unknown };
  const fn = record.function as { name?: unknown; arguments?: unknown } | undefined;
  if (typeof record.id !== 'string' || typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
    return null;
  }
  return { id: record.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
}
/**
 * Authored tasks whose steps run repo tooling inside the sandbox (e.g.
 * `npx vitest run tests/unit/….test.ts` where the seeded test imports
 * `../../src/agent/….js`) need the harness itself in the seeded sandbox:
 * the repo's `src/` and `tests/` trees, root configs, and a `node_modules`
 * link to the shared install. Task files land after (win on conflicts).
 */
export function copyHarnessSupport(repoCwd: string, seedRoot: string): string[] {
  const copied: string[] = [];  for (const name of ['package.json', 'tsconfig.json', 'vitest.config.ts']) {
    // vitest.config.ts travels too: it caps the worker pool, and a sandbox
    // step that runs the whole suite otherwise opens one worker per core.
    const source = join(repoCwd, name);
    if (existsSync(source) && statSync(source).isFile()) {
      copyFileSync(source, join(seedRoot, name));
      copied.push(name);
    }
  }
  for (const entry of readdirSync(repoCwd)) {
    if (!/^(vitest|vite)\.config\./.test(entry)) continue;
    const source = join(repoCwd, entry);
    if (statSync(source).isFile()) {
      copyFileSync(source, join(seedRoot, entry));
      copied.push(entry);
    }
  }
  for (const dir of ['src', 'tests']) {
    const source = join(repoCwd, dir);
    if (existsSync(source) && statSync(source).isDirectory()) {
      cpSync(source, join(seedRoot, dir), { recursive: true });
      copied.push(`${dir}/`);
    }
  }
  const nodeModules = join(repoCwd, 'node_modules');
  if (existsSync(nodeModules)) {
    try {
      symlinkSync(nodeModules, join(seedRoot, 'node_modules'), 'dir');
      copied.push('node_modules');
    } catch {
      // best effort: leave whatever is already there
    }
  }
  return copied;
}