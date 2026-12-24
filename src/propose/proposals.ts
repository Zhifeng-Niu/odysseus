import { createHash } from 'node:crypto';
import type { CurveEntry, ProposalSource } from '../improve/rsi-curve.js';
import type { TaskCase, TaskSuiteSummary } from '../measure/task-suite.js';
import { PROBE_TITLES, type ProbeId } from '../measure/probes.js';
import type { Lesson } from './lessons.js';

export type ProposalOrigin = 'regression' | 'gap' | 'lesson';
export type ExpectedDimension = 'scripted' | 'unit' | 'probes';

/** What the loop should try next, and which part of fitness it should move. */
export interface Proposal {
  id: string;
  goal: string;
  source: ProposalSource;
  origin: ProposalOrigin;
  expectedDimension: ExpectedDimension;
  reason: string;
}

export interface ProposalInputs {
  summary: TaskSuiteSummary;
  tasks: readonly TaskCase[];
  /** Gap task ids are known headroom; a failing task outside them is a regression. */
  knownGapIds: readonly string[];
  lessons: readonly Lesson[];
  curve: readonly CurveEntry[];
  /** Harness probe results from the same measurement, when it took them. */
  probes?: readonly { id: string; passed: boolean; reason: string }[];
  /** Probe ids that are known headroom; a failing probe outside them is a regression. */
  knownGapProbeIds?: readonly string[];
  /** Task and probe ids that pass right now: an old lesson about them is history, not a retry. */
  passingIds?: readonly string[];
}

const RETRY_PREFIX = 'Retry: ';
const AUTHORING_GOAL_PREFIX = 'Author a task for direction';
const AUTHORED_TASK_GOAL_PREFIX = 'Make the authored task';
const MAX_RETRIES_PER_GOAL = 2;

/**
 * Turns evidence into proposals, most urgent first: regressions (something
 * that used to work broke — tasks, then probes), then known gaps (task
 * gaps, then probe gaps), then retries that carry a lesson. A goal that has
 * since improved is never retried, a goal that already failed twice as a
 * retry is left alone, and a rejected lesson — one that touched the control
 * plane — never becomes a proposal.
 */
export function generateProposals(inputs: ProposalInputs): Proposal[] {
  const failing = inputs.summary.results.filter((result) => !result.passed);
  const regressions: Proposal[] = [];
  const gaps: Proposal[] = [];
  for (const result of failing) {
    const task = inputs.tasks.find((candidate) => candidate.id === result.id);
    if (!task) continue;
    const knownGap = inputs.knownGapIds.includes(result.id);
    const proposal: Proposal = {
      id: knownGap ? `gap:${result.id}` : `regression:${result.id}`,
      goal: knownGap
        ? `Make the baseline task "${result.id}" pass: ${task.goal}`
        : `Fix the regression in baseline task "${result.id}": ${task.goal}`,
      source: 'engine',
      origin: knownGap ? 'gap' : 'regression',
      expectedDimension: 'scripted',
      reason: knownGap
        ? `${result.id} fails: ${result.reason}`
        : `regression: ${result.id} used to pass and now fails: ${result.reason}`,
    };
    (knownGap ? gaps : regressions).push(proposal);
  }

  const probeRegressions: Proposal[] = [];
  const probeGaps: Proposal[] = [];
  for (const probe of inputs.probes ?? []) {
    if (probe.passed) continue;
    const title = PROBE_TITLES[probe.id as ProbeId] ?? probe.id;
    const knownGap = (inputs.knownGapProbeIds ?? []).includes(probe.id);
    const proposal: Proposal = {
      id: knownGap ? `gap-probe:${probe.id}` : `regression-probe:${probe.id}`,
      goal: `Make the harness probe "${probe.id}" pass: ${title}`,
      source: 'engine',
      origin: knownGap ? 'gap' : 'regression',
      expectedDimension: 'probes',
      reason: knownGap ? `${probe.reason}` : `regression: probe ${probe.id} used to pass: ${probe.reason}`,
    };
    (knownGap ? probeGaps : probeRegressions).push(proposal);
  }

  const retries = inputs.lessons
    .filter((lesson) => lesson.kind === 'failed' && !lesson.goal.startsWith(RETRY_PREFIX))
    // Authoring failures belong to the direction loop, which retries the
    // direction itself; as a lesson-retry they would re-run "Author a task"
    // as an implementation cycle, which can only fail.
    .filter((lesson) => !lesson.goal.startsWith(AUTHORING_GOAL_PREFIX))
    // Kernel bookkeeping (a crashed stage, a refused chain) is not a goal to retry.
    .filter((lesson) => !lesson.goal.startsWith('stage ') && lesson.goal !== 'chain.json' && lesson.goal !== 'criterion')
    // A failed authored-task attempt is retried by the direction loop, with
    // its own attempt cap; as an exam retry it only burns cycles on an
    // abandoned direction.
    .filter((lesson) => !lesson.goal.startsWith(AUTHORED_TASK_GOAL_PREFIX))
    .filter((lesson) => !hasImproved(inputs.curve, lesson.goal))
    .filter((lesson) => !(inputs.passingIds ?? []).some((id) => lesson.goal.includes(`"${id}"`)))
    .filter((lesson) => retryCount(inputs.curve, lesson.goal) < MAX_RETRIES_PER_GOAL)
    .map((lesson): Proposal => ({
      id: `lesson:${shortHash(`${lesson.goal}|${lesson.detail}`)}`,
      goal: `${RETRY_PREFIX}${lesson.goal} — previous attempt: ${lesson.detail}`,
      source: 'engine',
      origin: 'lesson',
      expectedDimension: 'scripted',
      reason: `lesson: ${lesson.goal} ${lesson.detail}`,
    }));

  return dedupeProposals([...regressions, ...probeRegressions, ...gaps, ...probeGaps, ...retries]);
}

export function dedupeProposals(proposals: readonly Proposal[]): Proposal[] {
  const seen = new Set<string>();
  return proposals.filter((proposal) => {
    if (seen.has(proposal.goal)) return false;
    seen.add(proposal.goal);
    return true;
  });
}

function hasImproved(curve: readonly CurveEntry[], goal: string): boolean {
  return curve.some(
    (entry) => entry.verdict === 'improved' && (entry.proposal === goal || entry.proposal.startsWith(`${RETRY_PREFIX}${goal} —`))
  );
}

function retryCount(curve: readonly CurveEntry[], goal: string): number {
  const prefix = `${RETRY_PREFIX}${goal} —`;
  return curve.filter((entry) => entry.proposal.startsWith(prefix)).length;
}

function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}
