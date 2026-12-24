import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LLMProvider } from '../llm/provider.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceRecorder } from '../trace/recorder.js';
import type { TraceEvent, TraceEventInput } from '../trace/events.js';
import type { CurveEntry } from './rsi-curve.js';
import { readCurve } from './rsi-curve.js';
import { runCycles } from './run-cycles.js';
import { evaluateTaskRevision, type RevisionVerdict } from './task-revision.js';
import { runWaypoint } from '../agent/waypoint.js';
import { execFileNoThrow } from '../util/exec.js';
import { DEFAULT_MEASURE_COMMAND, measureInRepo, runTaskInRepo } from '../measure/measure-in-repo.js';
import type { FitnessMeasurement } from '../measure/fitness-script.js';
import { authoredTaskPath, loadAuthoredTasks, type AuthoredTaskData } from '../measure/authored-tasks.js';
import type { TaskCase } from '../measure/task-suite.js';
import { generateProposals, type Proposal } from '../propose/proposals.js';
import { loadLessons, recordLesson } from '../propose/lessons.js';
import { summarizeExperience } from '../propose/experience.js';
import { applyDream, reflect } from '../propose/dreamer.js';
import {
  formatSelfModelForPrompt,
  loadSelfModel,
  openDirections,
  pursuingDirections,
  saveSelfModel,
  withCapabilities,
  withDirectionStatus,
  type Direction,
  type SelfModel,
} from '../propose/self-model.js';
import {
  AUTHORING_RULES,
  appendLedger,
  readAuthoredTaskFile,
  readLedger,
  validateAuthoredTask,
  type LedgerEntry,
} from '../propose/authoring.js';

export interface LoopOptions {
  cwd: string;
  /** Maximum cycles; the loop may stop earlier. */
  cycles: number;
  provider: LLMProvider;
  registry: ToolRegistry;
  curvePath: string;
  lessonsPath: string;
  measureCommand?: readonly string[];
  /** Command that runs one task by id (the measure command plus --task <id>). */
  taskCommand?: readonly string[];
  tasks: readonly TaskCase[];
  /** Gap ids known up front; the first measurement adds whatever else fails. */
  knownGapIds?: readonly string[];
  /** Gap probe ids known up front, treated the same way. */
  knownGapProbeIds?: readonly string[];
  /** State directory companions of the curve: the self-model and the authored-task ledger. */
  selfModelPath?: string;
  ledgerPath?: string;
  /** The protected identity contract, read by the caller; a direction must stay inside it. */
  identityContract?: string;
  /** Reflect every K cycles in addition to the dry-queue and after-failure triggers. */
  reflectEvery?: number;
  /** Trace events from earlier runs: the agent's own history, so a fresh scratch still reflects on evidence. */
  seedEvents?: readonly TraceEvent[];
  trace?: TraceRecorder;
  mission?: string;
  maxIterations?: number;
}

export type LoopStop = 'cycles' | 'no-proposals' | 'stalled' | 'measure-failed';

export interface LoopResult {
  entries: readonly CurveEntry[];
  stopped: LoopStop;
  reflections: number;
  /** Tasks the agent authored and froze. */
  authored: number;
  /** Why the loop stopped when a measurement died; absent otherwise. */
  measureError?: string;
}

const MAX_ATTEMPTS_PER_GOAL = 3;
const MAX_AUTHORING_ATTEMPTS = 2;
/** More open directions than this and reflection waits: dream them, then do them. */
const MAX_OPEN_DIRECTIONS = 5;
const DEFAULT_REFLECT_EVERY = 5;
const DEFAULT_MISSION = 'improve the codebase you are working in';

/**
 * The unattended loop, round three: measure → (reflect) → choose → self-edit
 * → keep or revert, with no human in the path. Exam proposals (regressions,
 * gaps, retries) come from the human baseline; directions come from the
 * agent's own reflection over its experience. A direction becomes real only
 * through a frozen task that failed before and passes after, unchanged.
 */
export async function runSelfImprovementLoop(options: LoopOptions): Promise<LoopResult> {
  const { cwd } = options;
  const stateDir = dirname(options.curvePath);
  const selfModelPath = options.selfModelPath ?? join(stateDir, 'self-model.md');
  const ledgerPath = options.ledgerPath ?? join(stateDir, 'authored-ledger.jsonl');
  const measureCommand = options.measureCommand;
  const taskCommand = options.taskCommand ?? measureCommand ?? DEFAULT_MEASURE_COMMAND;
  const reflectEvery = options.reflectEvery ?? DEFAULT_REFLECT_EVERY;
  const measure = () => measureInRepo(cwd, measureCommand);

  const events: TraceEvent[] = [...(options.seedEvents ?? [])];
  const trace = collecting(options.trace, events);
  const entries: CurveEntry[] = [];
  const gaps = new Set(options.knownGapIds ?? []);
  const gapProbes = new Set(options.knownGapProbeIds ?? []);
  const authoringAttempts = new Map<string, number>();
  let reflections = 0;
  let authored = 0;
  let lastFailed = false;
  let lastMeasureError: string | undefined;

  for (let cycle = 0; cycle < options.cycles; cycle += 1) {
    let before: FitnessMeasurement;
    try {
      before = await measure();
    } catch (err) {
      // A measurement that dies (timeout under load) says nothing about the
      // agent: stop cleanly with the curve intact instead of crashing.
      lastMeasureError = err instanceof Error ? err.message : String(err);
      break;
    }
    const authoredIds = before.authoredIds ?? [];
    if (cycle === 0) {
      for (const result of before.summary.results) {
        if (!result.passed && !authoredIds.includes(result.id)) gaps.add(result.id);
      }
      for (const probe of before.probeResults ?? []) {
        if (!probe.passed) gapProbes.add(probe.id);
      }
    }
    const curve = await readCurve(options.curvePath);
    const lessons = await loadLessons(options.lessonsPath);
    let selfModel = withCapabilities(await loadSelfModel(selfModelPath), verifiedCapabilities(before));
    const ledger = await readLedger(ledgerPath);

    const examProposals = generateProposals({
      summary: before.summary,
      tasks: options.tasks,
      knownGapIds: [...gaps],
      lessons,
      curve,
      probes: before.probeResults ?? [],
      knownGapProbeIds: [...gapProbes],
      passingIds: [
        ...before.summary.results.filter((result) => result.passed).map((result) => result.id),
        ...(before.probeResults ?? []).filter((probe) => probe.passed).map((probe) => probe.id),
      ],
    }).filter((proposal) => !authoredIds.some((id) => proposal.goal.includes(`"${id}"`)));
    const liveExam = examProposals.filter(
      (proposal) => failedAttempts(curve, proposal.goal) < MAX_ATTEMPTS_PER_GOAL
    );
    // Reflect when there is nothing to work on, right after a failure (the
    // richest moment), and every K cycles — never while a direction is still
    // open or underway, which would only burn calls re-dreaming.
    const nothingToWorkOn =
      liveExam.length === 0 && selfModel.directions.every((d) => d.status === 'achieved' || d.status === 'abandoned');

    const roomForDirections = openDirections(selfModel).length < MAX_OPEN_DIRECTIONS;
    if ((nothingToWorkOn || lastFailed || (cycle > 0 && cycle % reflectEvery === 0)) && roomForDirections) {
      const dream = await reflect(options.provider, {
        experience: summarizeExperience(events, curve, { recent: 20 }),
        selfModel,
        lessons,
        ...(options.identityContract !== undefined ? { identityContract: options.identityContract } : {}),
      });
      selfModel = applyDream(selfModel, dream);
      reflections += 1;
      await saveSelfModel(selfModelPath, selfModel);
    }

    const regressions = liveExam.filter((proposal) => proposal.origin === 'regression');
    const registered = registeredDirections(selfModel, ledger);
    const open = openDirections(selfModel);

    if (regressions.length > 0) {
      await examCycle(regressions[0]!, before, selfModel);
      continue;
    }
    if (registered.length > 0) {
      await directionCycle(registered[0]!, before, ledger, curve, selfModel);
      continue;
    }
    if (liveExam.length > 0) {
      await examCycle(liveExam[0]!, before, selfModel);
      continue;
    }
    if (open.length > 0) {
      await authoringCycle(open[0]!, before, ledger);
      continue;
    }
    const unfinished = selfModel.directions.some((direction) => direction.status !== 'achieved');
    return {
      entries,
      stopped: examProposals.length > 0 || unfinished ? 'stalled' : 'no-proposals',
      reflections,
      authored,
    };
  }

  if (lastMeasureError !== undefined) {
    return { entries, stopped: 'measure-failed', reflections, authored, measureError: lastMeasureError };
  }
  return { entries, stopped: 'cycles', reflections, authored };

  async function examCycle(proposal: Proposal, before: FitnessMeasurement, selfModel: SelfModel): Promise<void> {
    let measureCalls = 0;
    const [entry] = await runCycles({
      cwd,
      goals: [proposal.goal],
      provider: options.provider,
      registry: options.registry,
      curvePath: options.curvePath,
      lessonsPath: options.lessonsPath,
      source: 'engine',
      measure: async () => {
        measureCalls += 1;
        return measureCalls === 1 ? before : measure();
      },
      trace,
      mission: missionWith(selfModel),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    });
    if (entry) entries.push(entry);
    lastFailed = entry?.verdict !== 'improved';
  }

  async function directionCycle(
    direction: Direction,
    before: FitnessMeasurement,
    ledger: readonly LedgerEntry[],
    curve: readonly CurveEntry[],
    selfModel: SelfModel
  ): Promise<void> {
    const taskId = direction.taskId ?? direction.id;
    const frozen = latest(ledger, taskId);
    const taskFile = await readAuthoredTaskFile(cwd, taskId);
    if (frozen === undefined || taskFile === null) {
      await setDirection(direction.id, 'abandoned');
      return;
    }
    const startSha = (await execFileNoThrow('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    let measureCalls = 0;
    let after: FitnessMeasurement | undefined;
    let revision: RevisionVerdict | undefined;
    const [entry] = await runCycles({
      cwd,
      goals: [implementationGoal(taskId, taskFile.data)],
      provider: options.provider,
      registry: options.registry,
      curvePath: options.curvePath,
      lessonsPath: options.lessonsPath,
      source: 'engine',
      origin: 'direction',
      taskSha: frozen.sha256,
      beforeKeep: async () => {
        const current = await readAuthoredTaskFile(cwd, taskId);
        if (current?.sha === frozen.sha256) return { ok: true };
        // The frozen task changed during implementation. That is a revision,
        // judged like any generation: acceptance may only grow, and the revised
        // task must still fail on the harness it was authored against.
        revision = await evaluateTaskRevision(cwd, {
          taskId,
          frozenSha: frozen.sha256,
          startRef: startSha,
          taskCommand,
          reason: lastAssistantWords(events),
          frozenGeneration: frozen.generation ?? 1,
        });
        return revision.accepted
          ? { ok: true }
          : {
              ok: false,
              error: `authored task ${taskId} was modified during implementation and the revision was rejected: ${revision.reason}`,
            };
      },
      measure: async () => {
        measureCalls += 1;
        if (measureCalls === 1) return before;
        after = await measure();
        return after;
      },
      trace,
      mission: missionWith(selfModel),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    });
    if (entry) entries.push(entry);
    const kept = entry?.verdict === 'improved';
    lastFailed = !kept;
    if (!kept) {
      // A retry must learn WHY the task still fails, not just "delta 0".
      const reason = after?.summary.results.find((result) => result.id === taskId)?.reason;
      await recordLesson(options.lessonsPath, {
        goal: `Make the authored task "${taskId}" pass`,
        verdict: 'failure',
        kind: 'failed',
        detail: `authored task still fails after the change: ${reason ?? 'no result'}`,
      });
    }
    const attempts = curveCount(entries, frozen.sha256);
    const acceptedRevision = kept && revision?.accepted ? revision : undefined;
    await appendLedger(ledgerPath, {
      ...frozen,
      ...(acceptedRevision
        ? {
            sha256: acceptedRevision.newSha ?? frozen.sha256,
            generation: acceptedRevision.generation,
            parentSha: frozen.sha256,
            revisionReason: acceptedRevision.reason,
          }
        : {}),
      status: kept ? 'achieved' : attempts >= MAX_ATTEMPTS_PER_GOAL ? 'abandoned' : 'registered',
      attempts,
    });
    await setDirection(direction.id, kept ? 'achieved' : attempts >= MAX_ATTEMPTS_PER_GOAL ? 'abandoned' : 'pursuing', {
      taskId,
    });
  }

  async function authoringCycle(
    direction: Direction,
    before: FitnessMeasurement,
    ledger: readonly LedgerEntry[]
  ): Promise<void> {
    const attempts = (authoringAttempts.get(direction.id) ?? 0) + 1;
    authoringAttempts.set(direction.id, attempts);
    const goal =
      `Author a task for direction "${direction.id}": ${direction.aspiration}` +
      (direction.hint ? ` — ${direction.hint}` : '') +
      ` — because ${direction.rationale} (evidence: ${direction.evidence}). Use the task id "${direction.id}".`;
    // An authoring waypoint is a guest in the repo: it starts from a clean
    // tree (so its lazy checkpoint cannot bake leftovers into history) and
    // everything it writes except the frozen task is discarded afterwards.
    await restoreTree(cwd);
    await runWaypoint({
      cwd,
      goal,
      provider: options.provider,
      registry: options.registry,
      trace,
      mission: AUTHORING_RULES + (options.identityContract ? `\n\nIdentity contract:\n${options.identityContract}` : ''),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    });

    const known = new Set([...options.tasks.map((task) => task.id), ...ledger.map((entry) => entry.id)]);
    const { tasks: written } = await loadAuthoredTasks(cwd);
    const fresh = written.filter((task) => !known.has(task.id));
    const passing = before.summary.results.filter((result) => result.passed).map((result) => result.id);
    const failure = (reason: string) => abandonAuthoring(reason);
    if (fresh.length !== 1) return failure(`expected exactly one new task file, found ${fresh.length}`);
    const raw = await readTaskRaw(cwd, fresh[0]!.id);
    const validation = validateAuthoredTask(raw, { existingIds: [...known], passingTaskIds: passing });
    if (!validation.ok) {
      return failure(`task ${fresh[0]!.id} is invalid: ${validation.problems.join('; ')}`);
    }
    const preCheck = await runTaskInRepo(cwd, validation.data.id, taskCommand);
    if (preCheck.passed) {
      return failure(`task ${validation.data.id} already passes: the capability exists, not a direction`);
    }
    const frozen = await readAuthoredTaskFile(cwd, validation.data.id);
    if (frozen === null) return failure('task file vanished after validation');
    await commitTask(cwd, validation.data.id, direction.id, frozen.sha);
    await appendLedger(ledgerPath, {
      id: validation.data.id,
      direction: direction.id,
      sha256: frozen.sha,
      path: authoredTaskPath(cwd, validation.data.id),
      registeredAt: new Date().toISOString(),
      preCheck: 'fail',
      status: 'registered',
      attempts: 0,
    });
    authored += 1;
    await setDirection(direction.id, 'pursuing', { taskId: validation.data.id });

    async function abandonAuthoring(reason: string): Promise<void> {
      lastFailed = true;
      await restoreTree(cwd);
      await recordLesson(options.lessonsPath, {
        goal: `Author a task for direction "${direction.id}"`,
        verdict: 'failure',
        kind: 'failed',
        detail: `authoring attempt ${attempts} failed: ${reason}`,
      });
      const status = attempts >= MAX_AUTHORING_ATTEMPTS ? 'abandoned' : 'open';
      await setDirection(direction.id, status);
    }
  }

  function missionWith(selfModel: SelfModel): string {
    return [options.mission ?? DEFAULT_MISSION, 'Self-model:', formatSelfModelForPrompt(selfModel)].join('\n\n');
  }

  async function setDirection(id: string, status: Direction['status'], patch: Partial<Direction> = {}): Promise<void> {
    const current = await loadSelfModel(selfModelPath);
    await saveSelfModel(selfModelPath, withDirectionStatus(current, id, status, patch));
  }
}

/**
 * The implementing waypoint must change the harness, not perform the task.
 * Seen live: without this contract spelled out, the model did the task's own
 * edits on the repo three times, each "succeeding" while the scripted task
 * kept failing for want of the capability.
 */
function implementationGoal(taskId: string, task: AuthoredTaskData): string {
  return [
    `Make the authored task "${taskId}" pass.`,
    'This task is a scripted test of the HARNESS, not a job to perform: a scripted provider replays its steps (tool calls with exact arguments) and its acceptance checks the results.',
    'Do NOT perform the edits yourself on this repository. Make the harness able to run the script: add or extend the tool or parameter the steps use, with unit tests, and register new tools in src/tools/default-registry.ts.',
    `Missing capability: ${task.capability ?? '(read the steps: the tool or parameter that errors today)'}`,
    `Task definition: ${JSON.stringify(task)}`,
    `Check with: npx tsx src/scripts/fitness.ts --task ${taskId}  (prints {"id","passed","reason"}; passed must become true)`,
  ].join('\n');
}

/** The reviser's own words: the last thing it said before the cycle closed. */
function lastAssistantWords(events: readonly TraceEvent[]): string {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event?.type === 'assistant' && event.content.trim().length > 0) {
      return event.content.trim().slice(0, 240);
    }
  }
  return 'revised during implementation';
}

function verifiedCapabilities(before: FitnessMeasurement): string[] {
  return before.summary.results.filter((result) => result.passed).map((result) => result.id);
}

function registeredDirections(selfModel: SelfModel, ledger: readonly LedgerEntry[]): readonly Direction[] {
  return pursuingDirections(selfModel).filter((direction) => {
    const entry = latest(ledger, direction.taskId ?? direction.id);
    return entry !== undefined && entry.status === 'registered';
  });
}

function latest(ledger: readonly LedgerEntry[], id: string): LedgerEntry | undefined {
  for (let i = ledger.length - 1; i >= 0; i -= 1) {
    if (ledger[i]?.id === id) return ledger[i];
  }
  return undefined;
}

function curveCount(entries: readonly CurveEntry[], taskSha: string): number {
  return entries.filter((entry) => entry.taskSha === taskSha).length;
}

function collecting(next: TraceRecorder | undefined, events: TraceEvent[]): TraceRecorder {
  return {
    record: (event: TraceEventInput) => {
      events.push({ ts: new Date().toISOString(), ...event });
      next?.record(event);
    },
    flush: async () => {
      await next?.flush();
    },
  };
}

const RETRY_PREFIX = 'Retry: ';
const RETRY_SEPARATOR = ' — previous attempt: ';

/** Failed attempts for a goal, counting its lesson-retry forms as the same goal. */
function failedAttempts(curve: readonly CurveEntry[], goal: string): number {
  const base = baseGoal(goal);
  return curve.filter((entry) => entry.verdict !== 'improved' && baseGoal(entry.proposal) === base).length;
}

function baseGoal(goal: string): string {
  return goal.startsWith(RETRY_PREFIX) ? (goal.slice(RETRY_PREFIX.length).split(RETRY_SEPARATOR)[0] ?? goal) : goal;
}

async function readTaskRaw(cwd: string, id: string): Promise<unknown> {
  return JSON.parse(await readFile(authoredTaskPath(cwd, id), 'utf8')) as unknown;
}

async function commitTask(cwd: string, id: string, direction: string, sha: string): Promise<void> {
  await execFileNoThrow('git', ['add', '--', authoredTaskPath(cwd, id)], { cwd });
  await execFileNoThrow('git', ['commit', '-m', `task: ${id} (authored for direction ${direction}, frozen ${sha.slice(0, 7)})`], {
    cwd,
  });
  // Anything else the authoring waypoint left behind goes: the task is the only artifact.
  await restoreTree(cwd);
}

/** Back to HEAD, nothing untracked: the only state a cycle may hand to the next one. */
async function restoreTree(cwd: string): Promise<void> {
  await execFileNoThrow('git', ['reset', '--hard', 'HEAD'], { cwd });
  await execFileNoThrow('git', ['clean', '-fdq'], { cwd });
}
