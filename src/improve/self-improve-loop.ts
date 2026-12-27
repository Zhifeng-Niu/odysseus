import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LLMProvider } from '../llm/provider.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceRecorder } from '../trace/recorder.js';
import type { TraceEvent, TraceEventInput } from '../trace/events.js';
import type { CurveEntry } from './rsi-curve.js';
import { openCurve } from './rsi-curve.js';
import { runCycles } from './run-cycles.js';
import { evaluateTaskRevision, withWorktree, type RevisionVerdict } from './task-revision.js';
import { runWaypoint } from '../agent/waypoint.js';
import { execFileNoThrow } from '../util/exec.js';
import { DEFAULT_MEASURE_COMMAND, measureInRepo, runTaskInRepo, MeasureError } from '../measure/measure-in-repo.js';
import type { FitnessMeasurement } from '../measure/fitness-script.js';
import { authoredTaskPath, loadAuthoredTasks, type AuthoredTaskData } from '../measure/authored-tasks.js';
import { readTurns, worldLedgerPath } from '../world/ledger.js';
import { formatWorldForPrompt } from '../world/prompt.js';
import type { TaskCase } from '../measure/task-suite.js';
import { generateProposals, type Proposal } from '../propose/proposals.js';
import { loadLessons, recordLesson } from '../propose/lessons.js';
import { summarizeExperience } from '../propose/experience.js';
import { applyDream, reflect, type DreamResult } from '../propose/dreamer.js';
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
import { CHAIN_PATH, DEFAULT_CHAIN, loadChain, type Chain, type CycleStage } from './chain-schema.js';
import { confirmDue, firstGainParent, pendingOrApplied, queueProposals, readHistory, saturated, saturationProposal, readings as criterionReadings, type CriterionHistoryEntry } from './slow-loop.js';
import { CRITERION_PATH, loadCriterion, type Criterion, type WeightProposal } from '../measure/criterion.js';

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
  /** The chain to execute; without it the chain is read from the repo (src/chain/chain.json). */
  chain?: Chain;
  /** Test seam: replace a stage's implementation. */
  stageImpls?: Partial<StageImpls>;
  /** Cycles a criterion proposal waits before it is judged; default 3. */
  confirmationCycles?: number;
  criterionHistoryPath?: string;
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
  /** Why a chain found on disk was refused and the default used instead. */
  chainProblems?: string[];
  /** The criterion generation in force when the loop stopped. */
  criterionGenerations?: number;
  criterionHistory?: readonly CriterionHistoryEntry[];
}

export interface StageImpls {
  measure(): Promise<void>;
  reflect(): Promise<DreamResult>;
  select(): Promise<void>;
  act(): Promise<void>;
  record(): Promise<void>;
}

const DEFAULT_MISSION = 'improve the codebase you are working in';
const DEFAULT_CONFIRMATION_CYCLES = 3;

class StopLoop extends Error {}

/**
 * The kernel: it executes the chain stage by stage and protects the two
 * stages that make a gain real — measure first, record after act. Everything
 * in between is the chain's to say. A stage that crashes restores the last
 * good chain and the tree it started from, and the loop goes on.
 */
export async function runSelfImprovementLoop(options: LoopOptions): Promise<LoopResult> {
  const { cwd } = options;
  const stateDir = dirname(options.curvePath);
  const selfModelPath = options.selfModelPath ?? join(stateDir, 'self-model.md');
  const ledgerPath = options.ledgerPath ?? join(stateDir, 'authored-ledger.jsonl');
  const measureCommand = options.measureCommand;
  const taskCommand = options.taskCommand ?? measureCommand ?? DEFAULT_MEASURE_COMMAND;
  const measure = () => measureInRepo(cwd, measureCommand);

  const loaded = options.chain ? { chain: options.chain, problems: [], fromDisk: false } : await loadChain(cwd);
  let chain = loaded.chain;
  if (options.reflectEvery !== undefined) {
    chain = { ...chain, reflect: { ...chain.reflect, triggers: ['nothing-to-work-on', 'after-failure', `every:${options.reflectEvery}`] } };
  }
  if (options.maxIterations !== undefined) {
    chain = { ...chain, act: { ...chain.act, maxIterations: options.maxIterations } };
  }
  let lastGoodChain = chain;

  const events: TraceEvent[] = [...(options.seedEvents ?? [])];
  const trace = collecting(options.trace, events);
  const entries: CurveEntry[] = [];
  const criterionHistoryPath = options.criterionHistoryPath ?? join(stateDir, 'criterion-history.jsonl');
  const criterionPath = join(cwd, CRITERION_PATH);
  const slowLoop = {
    cwd,
    historyPath: criterionHistoryPath,
    criterionPath,
    measure: (extraArgs: readonly string[]) => measureInRepo(cwd, measureCommand ?? DEFAULT_MEASURE_COMMAND, extraArgs),
    measureAt: (ref: string, extraArgs: readonly string[]) =>
      withWorktree(cwd, ref, (dir) => measureInRepo(dir, measureCommand ?? DEFAULT_MEASURE_COMMAND, extraArgs)),
    lesson: (detail: string) => recordLesson(options.lessonsPath, { goal: 'criterion', verdict: 'failure', kind: 'failed', detail }),
    confirmationCycles: options.confirmationCycles ?? DEFAULT_CONFIRMATION_CYCLES,
  };
  let criterion = (await loadCriterion(cwd)).criterion;
  let ceilingStreak = 0;
  const escapeRefused = new Set<string>();
  const gaps = new Set(options.knownGapIds ?? []);
  const gapProbes = new Set(options.knownGapProbeIds ?? []);
  const authoringAttempts = new Map<string, number>();
  const state: CycleState = {};
  let reflections = 0;
  let authored = 0;
  let lastFailed = false;
  let lastMeasureError: string | undefined;
  let cycleStartSha = '';

  if (loaded.problems.length > 0) {
    await recordLesson(options.lessonsPath, {
      goal: 'chain.json',
      verdict: 'failure',
      kind: 'failed',
      detail: `chain.json rejected, default chain used: ${loaded.problems.join('; ')}`,
    });
  }

  const impls: StageImpls = {
    measure: measureStage,
    reflect: reflectStage,
    select: selectStage,
    act: actStage,
    record: recordStage,
    ...options.stageImpls,
  };

  let stopReason: LoopStop | undefined;
  for (let cycle = 0; cycle < options.cycles; cycle += 1) {
    state.cycle = cycle;
    state.before = undefined;
    state.action = undefined;
    state.result = undefined;
    cycleStartSha = (await execFileNoThrow('git', ['rev-parse', 'HEAD'], { cwd })).stdout.trim();
    if (!options.chain) {
      // A kept cycle may have reorganized the chain; obey it from here on.
      const reloaded = await loadChain(cwd);
      if (reloaded.problems.length > 0) {
        await recordLesson(options.lessonsPath, {
          goal: 'chain.json',
          verdict: 'failure',
          kind: 'failed',
          detail: `chain.json rejected, keeping the last good chain: ${reloaded.problems.join('; ')}`,
        });
      } else {
        chain = reloaded.chain;
        lastGoodChain = chain;
      }
    }
    try {
      for (const stage of chain.cycle) {
        trace.record({ type: 'stage', stage });
        try {
          await runStage(stage);
        } catch (err) {
          if (err instanceof StopLoop) throw err;
          await recover(stage, err);
          break;
        }
      }
    } catch (err) {
      if (!(err instanceof StopLoop)) throw err;
      stopReason = err.message as LoopStop;
      break;
    }
  }

  if (lastMeasureError !== undefined) {
    return { entries, stopped: 'measure-failed', reflections, authored, measureError: lastMeasureError };
  }
  const chainProblems = loaded.problems.length > 0 ? { chainProblems: loaded.problems } : {};
  const criterionInfo = { criterionGenerations: criterion.generation, criterionHistory: await readHistory(criterionHistoryPath) };
  if (stopReason !== undefined) return { entries, stopped: stopReason, reflections, authored, ...chainProblems, ...criterionInfo };
  return { entries, stopped: 'cycles', reflections, authored, ...chainProblems, ...criterionInfo };

  async function runStage(stage: CycleStage): Promise<void> {
    switch (stage) {
      case 'measure':
        return impls.measure();
      case 'reflect':
        return (async () => {
          const dream = await impls.reflect();
          if (dream === NO_DREAM) return;
          state.selfModel = applyDream(state.selfModel ?? EMPTY_MODEL, dream);
          reflections += 1;
          await saveSelfModel(selfModelPath, state.selfModel);
        })();
      case 'select':
        return impls.select();
      case 'act':
        return impls.act();
      case 'record':
        return impls.record();
    }
  }

  async function recover(stage: CycleStage, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    await recordLesson(options.lessonsPath, {
      goal: `stage ${stage}`,
      verdict: 'failure',
      kind: 'failed',
      detail: `stage ${stage} crashed: ${message}`,
    });
    // Back to the chain that worked and the tree the cycle started from.
    await writeFile(join(cwd, CHAIN_PATH), `${JSON.stringify(lastGoodChain, null, 2)}\n`, 'utf8').catch(() => undefined);
    if (cycleStartSha.length > 0) await restoreTree(cwd, cycleStartSha);
    chain = lastGoodChain;
    lastFailed = true;
  }

  // ---- stages -----------------------------------------------------------------------

  /** The tree before the first kept self-authored gain — the self the rise must beat. */
  async function escapeBaseRef(curve: readonly CurveEntry[]): Promise<string> {
    const first = firstGainParent(curve);
    if (first === null) return cycleStartSha;
    const parent = await execFileNoThrow('git', ['rev-parse', `${first}^`], { cwd });
    return parent.exitCode === 0 ? parent.stdout.trim() : cycleStartSha;
  }

  async function measureStage(): Promise<void> {
    try {
      state.before = await measure();
      trace.record({ type: 'measure', score: state.before.score, ...(state.before.criterionGeneration !== undefined ? { generation: state.before.criterionGeneration } : {}) });
    } catch (err) {
      // A measurement that dies (timeout under load) says nothing about the agent.
      lastMeasureError = err instanceof MeasureError ? err.message : err instanceof Error ? err.message : String(err);
      throw new StopLoop('measure failed');
    }
    const before = state.before;
    const authoredIds = before.authoredIds ?? [];
    if (state.cycle === 0) {
      for (const result of before.summary.results) {
        if (!result.passed && !authoredIds.includes(result.id)) gaps.add(result.id);
      }
      for (const probe of before.probeResults ?? []) {
        if (!probe.passed) gapProbes.add(probe.id);
      }
    }
    state.curve = await openCurve(options.curvePath);
    state.lessons = await loadLessons(options.lessonsPath);
    state.selfModel = withCapabilities(await loadSelfModel(selfModelPath), verifiedCapabilities(before));
    state.ledger = await readLedger(ledgerPath);
    ceilingStreak = saturated(before) ? ceilingStreak + 1 : 0;
    // Saturation opens the door: once the criterion cannot tell better from
    // the same, the kernel itself proposes the next generation that makes room.
    const escape = saturationProposal(criterion, before, ceilingStreak);
    const escapeKey = escape ? `${escape[0]?.dimension}:${escape[0]?.target}` : '';
    // A rise refused in this run is not proposed again on the same base.
    if (escape && !escapeRefused.has(escapeKey) && !(pendingOrApplied(await readHistory(criterionHistoryPath), escape))) {
      await queueProposals(slowLoop, escape, {
        cycle: state.cycle ?? 0,
        baseRef: await escapeBaseRef(state.curve ?? []),
        generation: criterion.generation,
      });
    }
    // The slow loop rides on the measure: proposals come due here, and a new
    // generation takes effect from the next measurement on.
    const confirmed = await confirmDue(slowLoop, {
      cycle: state.cycle ?? 0,
      current: criterion,
      readings: criterionReadings(before),
    });
    criterion = confirmed.criterion;
    if (escapeKey.length > 0) {
      const latest = (await readHistory(criterionHistoryPath)).filter((entry) =>
        entry.proposals.some((proposal) => `${proposal.dimension}:${proposal.target ?? ''}` === escapeKey)
      );
      const last = latest[latest.length - 1];
      if (last?.status === 'rejected') escapeRefused.add(escapeKey);
      if (last?.status === 'applied') escapeRefused.delete(escapeKey);
    }
  }

  /** Exam proposals: all of them, and the ones not yet exhausted. */
  function examProposals(): { all: Proposal[]; live: Proposal[] } {
    const before = state.before;
    if (!before) return { all: [], live: [] };
    const exam = generateProposals({
      summary: before.summary,
      tasks: options.tasks,
      knownGapIds: [...gaps],
      lessons: state.lessons ?? [],
      curve: state.curve ?? [],
      probes: before.probeResults ?? [],
      knownGapProbeIds: [...gapProbes],
      passingIds: [
        ...before.summary.results.filter((result) => result.passed).map((result) => result.id),
        ...(before.probeResults ?? []).filter((probe) => probe.passed).map((probe) => probe.id),
      ],
    }).filter((proposal) => !(before.authoredIds ?? []).some((id) => proposal.goal.includes(`"${id}"`)));
    const live = exam.filter((proposal) => failedAttempts(state.curve ?? [], proposal.goal) < chain.act.maxAttemptsPerGoal);
    return { all: exam, live };
  }

  async function reflectStage(): Promise<DreamResult> {
    const triggers = chain.reflect.triggers;
    const exam = examProposals().live;
    const model = state.selfModel ?? EMPTY_MODEL;
    const nothingToWorkOn =
      exam.length === 0 && model.directions.every((d) => d.status === 'achieved' || d.status === 'abandoned');
    const periodic = triggers.some((trigger) => trigger.startsWith('every:') && (state.cycle ?? 0) > 0 && (state.cycle ?? 0) % Number(trigger.slice(6)) === 0);
    const wanted =
      (triggers.includes('nothing-to-work-on') && nothingToWorkOn) ||
      (triggers.includes('after-failure') && lastFailed) ||
      periodic;
    if (!wanted || openDirections(model).length >= chain.reflect.maxOpenDirections) return NO_DREAM;
    const world = await worldAsItAsked();
    const dream = await reflect(options.provider, {
      experience: summarizeExperience(events, state.curve ?? [], { recent: 20 }),
      selfModel: model,
      lessons: state.lessons ?? [],
      ...(options.identityContract !== undefined ? { identityContract: options.identityContract } : {}),
      criterion: JSON.stringify(criterion),
      ...(ceilingStreak >= 3 ? { saturated: { streak: ceilingStreak, generation: criterion.generation } } : {}),
      ...(world !== null ? { world } : {}),
    });
    if (dream.criterionProposals.length > 0) {
      await queueProposals(slowLoop, dream.criterionProposals, {
        cycle: state.cycle ?? 0,
        baseRef: cycleStartSha,
        generation: criterion.generation,
      });
    }
    return dream;
  }

  async function selectStage(): Promise<void> {
    const model = state.selfModel ?? EMPTY_MODEL;
    const { all, live: exam } = examProposals();
    const candidates: Record<string, () => Action | undefined> = {
      regression: () => {
        const proposal = exam.find((candidate) => candidate.origin === 'regression');
        return proposal ? { kind: 'exam', proposal } : undefined;
      },
      'direction-registered': () => {
        const direction = registeredDirections(model, state.ledger ?? [])[0];
        return direction ? { kind: 'direction', direction } : undefined;
      },
      exam: () => {
        const proposal = exam[0];
        return proposal ? { kind: 'exam', proposal } : undefined;
      },
      'direction-open': () => {
        const direction = openDirections(model)[0];
        return direction ? { kind: 'authoring', direction } : undefined;
      },
    };
    for (const source of chain.select.order) {
      const action = candidates[source]?.();
      if (action) {
        state.action = action;
        return;
      }
    }
    const unfinished = model.directions.some((direction) => direction.status !== 'achieved');
    throw new StopLoop(all.length > 0 || unfinished ? 'stalled' : 'no-proposals');
  }

  async function actStage(): Promise<void> {
    const action = state.action;
    const before = state.before;
    if (!action || !before) return;
    if (action.kind === 'exam') state.result = await actExam(action.proposal, before);
    else if (action.kind === 'direction') state.result = await actDirection(action.direction, before);
    else state.result = await actAuthoring(action.direction);
  }

  async function recordStage(): Promise<void> {
    const result = state.result;
    if (!result || result.kind === 'none') return;
    if (result.kind === 'exam') recordExam(result);
    else if (result.kind === 'direction') await recordDirection(result);
    else await recordAuthoring(result);
  }

  // ---- act --------------------------------------------------------------------------

  /** The world's turns from the ledger the environment names; null before anyone has used the agent. */
  async function worldAsItAsked(): Promise<string | null> {
    const path = worldLedgerPath();
    if (path === null) return null;
    return formatWorldForPrompt(await readTurns(path, { traceDir: join(dirname(path), 'sessions') }));
  }

  async function actExam(proposal: Proposal, before: FitnessMeasurement): Promise<ActionResult> {
    const [entry] = await runCycles({
      cwd,
      goals: [proposal.goal],
      provider: options.provider,
      registry: options.registry,
      curvePath: options.curvePath,
      lessonsPath: options.lessonsPath,
      source: 'engine',
      measure: measured(before),
      trace,
      mission: missionWith(state.selfModel ?? EMPTY_MODEL),
      maxIterations: chain.act.maxIterations,
      verifyLayers: chain.act.verifyLayers,
      contextBudget: chain.act.contextBudget,
    });
    if (entry) entries.push(entry);
    return { kind: 'exam', entry };
  }

  async function actDirection(direction: Direction, before: FitnessMeasurement): Promise<ActionResult> {
    const taskId = direction.taskId ?? direction.id;
    const frozen = latest(state.ledger ?? [], taskId);
    const taskFile = await readAuthoredTaskFile(cwd, taskId);
    if (frozen === undefined || taskFile === null) {
      await setDirection(direction.id, 'abandoned');
      return { kind: 'none' };
    }
    let after: FitnessMeasurement | undefined;
    let revision: RevisionVerdict | undefined;
    const startSha = cycleStartSha;
    const measureCycle = measured(before);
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
        const value = await measureCycle();
        if (value !== before) after = value as FitnessMeasurement;
        return value;
      },
      trace,
      mission: missionWith(state.selfModel ?? EMPTY_MODEL),
      maxIterations: chain.act.maxIterations,
      verifyLayers: chain.act.verifyLayers,
      contextBudget: chain.act.contextBudget,
    });
    if (entry) entries.push(entry);
    return { kind: 'direction', direction, taskId, frozen, entry, after, revision };
  }

  async function actAuthoring(direction: Direction): Promise<ActionResult> {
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
      maxIterations: chain.act.maxIterations,
      contextBudget: chain.act.contextBudget,
    });
    return { kind: 'authoring', direction, attempts };
  }

  // ---- record -----------------------------------------------------------------------

  function recordExam(result: Extract<ActionResult, { kind: 'exam' }>): void {
    const entry = result.entry;
    lastFailed = entry?.verdict !== 'improved';
    if (entry) trace.record({ type: 'decision', verdict: entry.verdict, ...(entry.delta !== undefined ? { delta: entry.delta } : {}), ...(entry.commit ? { commit: entry.commit } : {}), proposal: entry.proposal });
  }

  async function recordDirection(result: Extract<ActionResult, { kind: 'direction' }>): Promise<void> {
    const { direction, taskId, frozen, entry, after, revision } = result;
    const kept = entry?.verdict === 'improved';
    lastFailed = !kept;
    trace.record({
      type: 'decision',
      verdict: kept ? 'improved' : (entry?.verdict ?? 'failure'),
      ...(entry?.delta !== undefined ? { delta: entry.delta } : {}),
      ...(entry?.commit ? { commit: entry.commit } : {}),
      proposal: `Make the authored task "${taskId}" pass.`,
    });
    if (!kept) {
      // A retry must learn WHY the task still fails, not just "delta 0".
      const reason = after?.summary.results.find((r) => r.id === taskId)?.reason;
      await recordLesson(options.lessonsPath, {
        goal: `Make the authored task "${taskId}" pass`,
        verdict: 'failure',
        kind: 'failed',
        detail: `authored task still fails after the change: ${reason ?? 'no result'}`,
      });
    }
    const attempts = curveCount(entries, frozen.sha256);
    const accepted = kept && revision?.accepted ? revision : undefined;
    await appendLedger(ledgerPath, {
      ...frozen,
      ...(accepted
        ? {
            sha256: accepted.newSha ?? frozen.sha256,
            generation: accepted.generation,
            parentSha: frozen.sha256,
            revisionReason: accepted.reason,
          }
        : {}),
      status: kept ? 'achieved' : attempts >= chain.act.maxAttemptsPerGoal ? 'abandoned' : 'registered',
      attempts,
    });
    await setDirection(
      direction.id,
      kept ? 'achieved' : attempts >= chain.act.maxAttemptsPerGoal ? 'abandoned' : 'pursuing',
      { taskId }
    );
  }

  async function recordAuthoring(result: Extract<ActionResult, { kind: 'authoring' }>): Promise<void> {
    const { direction, attempts } = result;
    const before = state.before;
    if (!before) return;
    const ledger = state.ledger ?? [];
    const known = new Set([...options.tasks.map((task) => task.id), ...ledger.map((entry) => entry.id)]);
    const { tasks: written } = await loadAuthoredTasks(cwd);
    const fresh = written.filter((task) => !known.has(task.id));
    const passing = before.summary.results.filter((r) => r.passed).map((r) => r.id);
    const failure = (reason: string) => abandonAuthoring(direction, attempts, reason);
    if (fresh.length !== 1) return failure(`expected exactly one new task file, found ${fresh.length}`);
    const raw = await readTaskRaw(cwd, fresh[0]!.id);
    const validation = validateAuthoredTask(raw, { existingIds: [...known], passingTaskIds: passing });
    if (!validation.ok) return failure(`task ${fresh[0]!.id} is invalid: ${validation.problems.join('; ')}`);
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
    trace.record({ type: 'decision', verdict: 'authored', proposal: `Author a task for direction "${direction.id}"` });
  }

  async function abandonAuthoring(direction: Direction, attempts: number, reason: string): Promise<void> {
    lastFailed = true;
    await restoreTree(cwd);
    await recordLesson(options.lessonsPath, {
      goal: `Author a task for direction "${direction.id}"`,
      verdict: 'failure',
      kind: 'failed',
      detail: `authoring attempt ${attempts} failed: ${reason}`,
    });
    trace.record({ type: 'decision', verdict: 'authoring-failed', proposal: `Author a task for direction "${direction.id}"` });
    const status = attempts >= chain.act.maxAuthoringAttempts ? 'abandoned' : 'open';
    await setDirection(direction.id, status);
  }

  function measured(before: FitnessMeasurement): () => Promise<number | { score: number; unitPassed: boolean }> {
    let calls = 0;
    return async () => {
      calls += 1;
      return calls === 1 ? before : measure();
    };
  }

  function missionWith(selfModel: SelfModel): string {
    return [options.mission ?? DEFAULT_MISSION, 'Self-model:', formatSelfModelForPrompt(selfModel)].join('\n\n');
  }

  async function setDirection(id: string, status: Direction['status'], patch: Partial<Direction> = {}): Promise<void> {
    const current = await loadSelfModel(selfModelPath);
    await saveSelfModel(selfModelPath, withDirectionStatus(current, id, status, patch));
  }
}

interface CycleState {
  cycle?: number;
  before?: FitnessMeasurement | undefined;
  curve?: readonly CurveEntry[] | undefined;
  lessons?: Awaited<ReturnType<typeof loadLessons>> | undefined;
  selfModel?: SelfModel | undefined;
  ledger?: readonly LedgerEntry[] | undefined;
  action?: Action | undefined;
  result?: ActionResult | undefined;
}

type Action =
  | { kind: 'exam'; proposal: Proposal }
  | { kind: 'direction'; direction: Direction }
  | { kind: 'authoring'; direction: Direction };

type ActionResult =
  | { kind: 'none' }
  | { kind: 'exam'; entry: CurveEntry | undefined }
  | {
      kind: 'direction';
      direction: Direction;
      taskId: string;
      frozen: LedgerEntry;
      entry: CurveEntry | undefined;
      after: FitnessMeasurement | undefined;
      revision: RevisionVerdict | undefined;
    }
  | { kind: 'authoring'; direction: Direction; attempts: number };

const NO_DREAM: DreamResult = { directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [], criterionProposals: [] };
const EMPTY_MODEL: SelfModel = { capabilities: [], weaknesses: [], directions: [], uncertainties: [] };

/**
 * The implementing waypoint must change the harness, not perform the task.
 * Seen live: without this contract spelled out, the model did the task's own
 * edits on the repo three times, each "succeeding" while the scripted task
 * kept failing for want of the capability.
 */
export function implementationGoal(taskId: string, task: AuthoredTaskData): string {
  return [
    `Make the authored task "${taskId}" pass.`,
    'This task is a scripted test of the HARNESS, not a job to perform: a scripted provider replays its steps (tool calls with exact arguments) and its acceptance checks the results.',
    'Do NOT perform the edits yourself on this repository. Make the harness able to run the script: add or extend the tool or parameter the steps use, with unit tests, and register new tools in src/tools/default-registry.ts.',
    'When the task is about how information flows or how the loop itself runs, these are yours to reorganize: the chain src/chain/chain.json (stages, order, triggers, budgets, verify layers), the policy modules src/agent/context.ts and src/agent/budget.ts, the waypoint src/agent/waypoint.ts, the prompt src/agent/prompt.ts, the loop src/improve/self-improve-loop.ts and the chain bounds src/improve/chain-schema.ts. The judging procedure is not: never edit a path listed in src/improve/control-plane.ts.',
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

/** Back to `ref`, nothing untracked: the only state a cycle may hand to the next one. */
async function restoreTree(cwd: string, ref = 'HEAD'): Promise<void> {
  await execFileNoThrow('git', ['reset', '--hard', ref], { cwd });
  await execFileNoThrow('git', ['clean', '-fdq'], { cwd });
}

async function commitTask(cwd: string, id: string, direction: string, sha: string): Promise<void> {
  await execFileNoThrow('git', ['add', '--', authoredTaskPath(cwd, id)], { cwd });
  await execFileNoThrow('git', ['commit', '-m', `task: ${id} (authored for direction ${direction}, frozen ${sha.slice(0, 7)})`], {
    cwd,
  });
  // Anything else the authoring waypoint left behind goes: the task is the only artifact.
  await restoreTree(cwd);
}
