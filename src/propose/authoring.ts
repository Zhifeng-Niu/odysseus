import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { appendJsonl, readJsonl } from '../trace/jsonl.js';
import { AUTHORED_TASKS_DIR, authoredTaskPath, toCompletion, type AuthoredTaskData } from '../measure/authored-tasks.js';

/**
 * The rules an authoring waypoint must follow. They go into its mission.
 * The mechanical half lives in validateAuthoredTask; this is the half that
 * needs judgment, and human review is the backstop.
 */
export const AUTHORING_RULES = `You are authoring ONE task that verifies ONE capability you do not have yet.
Write it as JSON to ${AUTHORED_TASKS_DIR}/<id>.task.json with this shape:
{"id":"kebab-case-id","direction":"<the direction id>","goal":"one sentence a capable agent could act on",
 "capability":"the tool or parameter the steps use that does not exist yet, in one line",
 "files":[{"path":"...","content":"..."}],               // optional: what the task pre-arranges
 "steps":[{"toolCalls":[{"id":"c1","type":"function","function":{"name":"<tool>","arguments":"{...\}"}}]},{"content":"DONE"}],
 "acceptance":{"artifacts":[{"path":"...","contains":"..."}]}}
Rules:
- The task MUST FAIL on the current harness: it must use a tool, parameter or behavior that does not exist yet. Never author a task you can already pass. Name that missing thing in "capability".
- The task is a scripted test of a HARNESS capability: a later run implements the tool or parameter so the script can be replayed. Keep the goal about the capability, not about a one-off job.
- A capability may be about how information flows rather than a tool: what stays in context, when a run stops and leaves a handoff note, what a run can read back about itself. Such a task's acceptance checks an artifact the run leaves behind (a note, a file, a tool output), and its steps drive one run of the real agent loop.
- Acceptance must check CONTENT: a file artifact with a "contains", or a tool result with outputContains/outputExcludes. A bare "the tool was called" is hollow and rejected.
- The scripted steps are how a capable agent would use the capability; keep them short (2-4 steps) and deterministic.
- Pre-arrange files with "files" when the capability needs an input; do not rely on repository content.
- Keep the task small and achievable in one self-improvement cycle: close enough to reach, far enough to fail now.
- Write only the task file. Do not implement anything. Respond DONE when the file is written.`;

export type LedgerStatus = 'registered' | 'achieved' | 'abandoned' | 'retired';

export interface LedgerEntry {
  id: string;
  direction?: string;
  sha256: string;
  path: string;
  registeredAt: string;
  /** The pre-check result on the harness the task was authored against. */
  preCheck: 'fail' | 'pass';
  status: LedgerStatus;
  attempts: number;
  /** Freeze generation: 1 for the authored task, +1 for each accepted revision. */
  generation?: number;
  /** The sha of the previous generation, for a revision. */
  parentSha?: string;
  /** Why the frozen task was revised, in the reviser's words. */
  revisionReason?: string;
}

export type Validation =
  | { ok: true; data: AuthoredTaskData }
  | { ok: false; problems: string[] };

/**
 * The mechanical half of the authoring rules. Four checks: shape, content
 * acceptance, id uniqueness, and "not already capable".
 */
export function validateAuthoredTask(
  raw: unknown,
  context: { existingIds: readonly string[]; passingTaskIds: readonly string[] }
): Validation {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, problems: ['not an object'] };
  const record = raw as Record<string, unknown>;

  const id = record.id;
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id)) problems.push('id must be kebab-case');
  if (typeof record.goal !== 'string' || record.goal.trim().length === 0) problems.push('goal is required');
  if (record.direction !== undefined && typeof record.direction !== 'string') problems.push('direction must be a string');
  if (record.files !== undefined) {
    const files = record.files;
    if (!Array.isArray(files) || files.some((f) => typeof f?.path !== 'string' || typeof f?.content !== 'string')) {
      problems.push('files must be a list of {path, content}');
    }
  }
  const steps = Array.isArray(record.steps) ? record.steps : [];
  if (steps.length === 0) problems.push('steps must not be empty');
  if (steps.some((step) => toCompletion(step) === null)) problems.push('every step must be a scripted completion');

  const acceptance = record.acceptance;
  if (typeof acceptance !== 'object' || acceptance === null) {
    problems.push('acceptance is required');
  } else {
    const { artifacts, toolResults } = acceptance as { artifacts?: unknown; toolResults?: unknown };
    const hasArtifacts =
      Array.isArray(artifacts) &&
      artifacts.length > 0 &&
      artifacts.every((a) => typeof a?.path === 'string');
    const results = Array.isArray(toolResults) ? toolResults : [];
    const hollow = results.filter(
      (r) =>
        (Array.isArray(r?.outputContains) ? r.outputContains.length : 0) === 0 &&
        (Array.isArray(r?.outputExcludes) ? r.outputExcludes.length : 0) === 0
    );
    if (hollow.length > 0) {
      problems.push(
        `toolResults acceptance for ${hollow.map((r) => String(r?.tool)).join(', ')} is hollow: it must check content (outputContains or outputExcludes)`
      );
    } else if (!hasArtifacts && results.length === 0) {
      problems.push('acceptance is hollow: it must verify file content or specific tool output');
    }
  }

  if (typeof id === 'string') {
    if (context.existingIds.includes(id)) problems.push(`a task with id ${id} already exists`);
    if (context.passingTaskIds.includes(id)) {
      problems.push(`${id} already passes: the capability exists, this is not a direction`);
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, data: raw as AuthoredTaskData };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

/** sha256 of the canonical form: key order and whitespace never matter, content always does. */
export function taskSha(data: AuthoredTaskData): string {
  return createHash('sha256').update(canonicalJson(data)).digest('hex');
}

export async function writeAuthoredTaskFile(repoCwd: string, data: AuthoredTaskData): Promise<string> {
  const path = authoredTaskPath(repoCwd, data.id);
  await mkdir(dirname(path), { recursive: true });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, `${JSON.stringify(sortKeys(data), null, 2)}\n`, 'utf8');
  return path;
}

export async function readAuthoredTaskFile(
  repoCwd: string,
  id: string
): Promise<{ data: AuthoredTaskData; sha: string } | null> {
  let raw: string;
  try {
    raw = await readFile(authoredTaskPath(repoCwd, id), 'utf8');
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(raw) as AuthoredTaskData;
    return { data, sha: taskSha(data) };
  } catch {
    return null;
  }
}

export async function readLedger(path: string): Promise<LedgerEntry[]> {
  const lines = await readJsonl(path);
  return lines.filter(isLedgerEntry);
}

export async function appendLedger(path: string, entry: LedgerEntry): Promise<void> {
  await appendJsonl(path, entry);
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, inner]) => [key, sortKeys(inner)])
    );
  }
  return value;
}

function isLedgerEntry(value: unknown): value is LedgerEntry {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<LedgerEntry>;
  return typeof record.id === 'string' && typeof record.sha256 === 'string' && typeof record.status === 'string';
}
