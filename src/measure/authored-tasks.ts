import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
): TaskCase['acceptance'] {
  if (!acceptance) return acceptance;
  const artifacts = (acceptance.artifacts ?? []).map((artifact) => {
    const contains = (artifact as AuthoredArtifactAcceptance).contains;
    if (!Array.isArray(contains)) return artifact;
    return contains.map((fragment) => ({ path: artifact.path, contains: fragment }));
  });
  return { ...acceptance, artifacts: artifacts.flat() };
}

export function taskFromData(data: AuthoredTaskData, repoCwd: string = process.cwd()): TaskCase {
  const files = data.files ?? [];
  const steps = data.steps.map(toCompletion).filter((step): step is LLMCompletion => step !== null);
  const seedFiles = (root: string) => {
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
    acceptance: normalizeAcceptance(data.acceptance),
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
