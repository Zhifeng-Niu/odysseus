import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatMessage, LLMProvider, LLMUsage } from '../llm/provider.js';
import { createCheckpoint } from '../improve/checkpoint.js';
import { buildSystemPrompt } from './prompt.js';
import { compactHistory, DEFAULT_CONTEXT_BUDGET, toolResultChars, type ContextBudget } from './context.js';
import { budgetExceeded, loadExplorationCap } from './budget.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ToolResult } from '../tools/types.js';
import type { TraceRecorder } from '../trace/recorder.js';
import type { WaypointOutcome } from '../trace/events.js';

export interface WaypointOptions {
  cwd: string;
  goal: string;
  provider: LLMProvider;
  registry: ToolRegistry;
  trace?: TraceRecorder;
  mission?: string;
  /** Recent lessons as "goal: what happened" lines, oldest first. */
  lessons?: readonly string[];
  maxIterations?: number;
  /** Total tokens one waypoint may spend before the budget policy stops it. */
  tokenBudget?: number;
  contextBudget?: ContextBudget;
  /** Overrides the chain's pre-first-write exploration cap; Infinity lifts it (a served request may be read-only). */
  explorationCap?: number;
}

export interface WaypointRun {
  /** The runner's claim; verify layers judge whether a claimed success is real. */
  outcome: WaypointOutcome;
  iterations: number;
  reason?: string;
  finalText: string;
  usage: LLMUsage;
  /** Sha of the pre-mutation snapshot, or null when nothing mutating ran. */
  checkpointSha: string | null;
}

/** A real coding waypoint explores, implements, tests and verifies; 60 cut GLM off mid-finish. */
export const DEFAULT_MAX_ITERATIONS = 100;

const BARE_DONE = /^\s*DONE\s*$/i;
const DEFAULT_MISSION = 'improve the codebase you are working in';
const CHECKPOINT_LABEL_MAX = 40;
const STOP_PATTERN = /^\s*STOP\b/;
// A labelled stop — `STOP <verdict>: <reason>` — is an intentional, structured end of run
// (e.g. `STOP not-a-direction: red-check passed:true`). The run did its job and deliberately
// declined DONE; it is graded like a completed run so acceptance is evaluated, with the
// verdict kept in the reason. Bare `STOP` and `STOP — blocker: …` remain abandoned runs.
export const STOP_VERDICT_PATTERN = /^\s*STOP\s+([a-z0-9][a-z0-9-]*)\s*:\s*(\S[\s\S]*)$/;
const OUTPUT_LIMIT_NUDGE =
  'Your previous response was cut off by the output limit before it was finished. ' +
  'Continue exactly where you stopped, in smaller steps: at most one tool call per turn, and keep prose short.';
const DONE_NUDGE =
  'You stopped without the completion signal. If the goal is fully achieved, reply with exactly DONE and nothing else. ' +
  'If you are blocked, describe the blocker and stop.';
const ITERATION_LIMIT_NUDGE =
  'You have reached the iteration limit for this waypoint and get one final reply. ' +
  'If the goal is achieved, reply with exactly DONE and nothing else. Otherwise reply STOP with the blocker.';

const silent: TraceRecorder = { record: () => undefined, flush: async () => undefined };

/**
 * One goal → tool-call loop → claimed outcome. Checkpoints lazily before the
 * first mutating tool call, so read-only waypoints cost no git traffic, and
 * refuses to mutate at all if that checkpoint fails.
 */
export async function runWaypoint(options: WaypointOptions): Promise<WaypointRun> {
  const { cwd, goal, provider, registry } = options;
  const trace = options.trace ?? silent;
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const specs = registry.listSpecs();
  const systemPrompt = buildSystemPrompt({
    mission: options.mission ?? DEFAULT_MISSION,
    tools: specs.map((spec) => spec.function.name),
    lessons: options.lessons ?? [],
  });

  // The goal stays in the history for every later call: providers reject a
  // conversation that no longer says what the task was (GLM: error 1214).
  const history: ChatMessage[] = [{ role: 'user', content: goal }];
  let usage: LLMUsage = { inputTokens: 0, outputTokens: 0 };
  let checkpointSha: string | null = null;
  let iterations = 0;
  let doneNudged = false;
  let closingCallUsed = false;
  /** The last thing the model actually said: the answer when DONE comes in a turn of its own. */
  let lastAnswer = '';
  // Exploration budget (chain.json act.exploration.maxBeforeFirstWrite):
  // every dispatched call counts until the first mutating one lands.
  const explorationCap = options.explorationCap ?? loadExplorationCap();
  let preMutationCalls = 0;
  let firstMutationCallIndex: number | null = null;
  let totalToolCalls = 0;

  const dispatchGuarded = async (
    name: string,
    args: Record<string, unknown>
  ): Promise<ToolResult> => {
    if (checkpointSha === null && registry.mayMutate(name, args)) {
      const checkpoint = await createCheckpoint({
        cwd,
        label: `waypoint/${goal.slice(0, CHECKPOINT_LABEL_MAX)}`,
      });
      if (!checkpoint.ok) {
        return { ok: false, error: `checkpoint failed, refusing to mutate: ${checkpoint.error}` };
      }
      checkpointSha = checkpoint.sha;
    }
    return registry.dispatch(name, args, { cwd });
  };

  const finish = (outcome: WaypointOutcome, finalText: string, reason?: string): WaypointRun => {
    trace.record({ type: 'waypoint-end', outcome, iterations, ...(reason ? { reason } : {}) });
    return {
      outcome,
      iterations,
      finalText,
      usage,
      checkpointSha,
      ...(reason ? { reason } : {}),
    };
  };

  trace.record({ type: 'waypoint-start', goal });

  while (true) {
    if (iterations >= maxIterations) {
      if (closingCallUsed) {
        return finish('failure', '', `max iterations (${maxIterations}) reached without DONE`);
      }
      // One closing call: a model often has finished and is only running its
      // last checks when the cap hits. Do not throw verified work away — ask.
      closingCallUsed = true;
      history.push({ role: 'user', content: ITERATION_LIMIT_NUDGE });
    }
    // Both policies are editable (src/agent/budget.ts, src/agent/context.ts);
    // this loop only obeys them.
    const overBudget = budgetExceeded({
      iterations,
      maxIterations,
      usage,
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
    });
    if (overBudget !== null) return finish('failure', '', overBudget);

    const view = compactHistory(history, options.contextBudget ?? DEFAULT_CONTEXT_BUDGET);
    const beforeChars = toolResultChars(history);
    const afterChars = toolResultChars(view);
    if (afterChars < beforeChars) trace.record({ type: 'compacted', beforeChars, afterChars });
    let completion;
    try {
      completion = await provider.complete('', { systemPrompt, history: view, tools: specs });
    } catch (err) {
      return finish('failure', '', err instanceof Error ? err.message : String(err));
    }
    iterations += 1;
    usage = {
      inputTokens: usage.inputTokens + completion.usage.inputTokens,
      outputTokens: usage.outputTokens + completion.usage.outputTokens,
    };
    trace.record({
      type: 'assistant',
      content: completion.content,
      toolCalls: completion.toolCalls?.length ?? 0,
      usage: completion.usage,
    });

    const toolCalls = completion.toolCalls ?? [];
    if (closingCallUsed && (toolCalls.length > 0 || completion.finishReason === 'length')) {
      // The closing call asked for more work (or was cut off): there is no
      // budget left to give it.
      return finish('failure', '', `max iterations (${maxIterations}) reached without DONE`);
    }
    if (completion.finishReason === 'length') {
      // Cut off by the output limit (a thinking model spends most of it on
      // reasoning). This is not an answer: ask for the rest, in smaller steps.
      history.push({ role: 'assistant', content: completion.content });
      history.push({ role: 'user', content: OUTPUT_LIMIT_NUDGE });
      continue;
    }
    if (toolCalls.length === 0) {
      const text = completion.content.trim();
      // An empty reply carries neither tool calls nor an answer: treat it as a
      // silent turn (e.g. a scripted provider's empty content step) and move on
      // to the next iteration rather than reading it as a giving-up summary.
      // The iteration cap still bounds a provider that loops on empty replies.
      if (!text) {
        continue;
      }
      // An explicit STOP is the honest way out: take it at once, blocker and all.
      if (STOP_PATTERN.test(text)) {
        const labelled = STOP_VERDICT_PATTERN.exec(text);
        if (labelled) return finish('success', text, `stopped: ${labelled[1]}: ${labelled[2]}`);
        return finish('abandoned', text, text);
      }
      if (isDone(text)) {
        // Seen live: the answer in one turn, a bare DONE in the next — the
        // world was shown "(no reply)". A bare DONE hands back the answer.
        return finish('success', BARE_DONE.test(text) ? lastAnswer : text);
      }
      lastAnswer = text;
      // No DONE: a capable model often writes a summary instead of the bare
      // signal. Ask once before believing it gave up (the closing call is
      // already that question).
      if (!doneNudged && !closingCallUsed) {
        doneNudged = true;
        history.push({ role: 'assistant', content: completion.content });
        history.push({ role: 'user', content: DONE_NUDGE });
        continue;
      }
      return finish('abandoned', text, text);
    }

    history.push({ role: 'assistant', content: completion.content, toolCalls });
    for (const call of toolCalls) {
      const parsedArgs = parseArgs(call.function.arguments);
      totalToolCalls += 1;
      if (firstMutationCallIndex === null) {
        if (registry.mayMutate(call.function.name, parsedArgs)) {
          firstMutationCallIndex = totalToolCalls;
        } else {
          preMutationCalls += 1;
        }
      }
      trace.record({ type: 'tool-call', callId: call.id, tool: call.function.name, args: call.function.arguments });
      const result = await dispatchGuarded(call.function.name, parsedArgs);
      trace.record({
        type: 'tool-result',
        callId: call.id,
        tool: call.function.name,
        ok: result.ok,
        summary: result.ok ? result.value : result.error,
      });
      history.push({
        role: 'tool',
        toolCallId: call.id,
        content: result.ok ? result.value : `ERROR: ${result.error}`,
      });
    }
    // Policies also fire right after an iteration's tool work: an exploration
    // breach is known the moment the cap-crossing call ran, so the halt lands
    // before the next provider call is opened.
    const afterTools = budgetExceeded({
      iterations,
      maxIterations,
      usage,
      ...(options.tokenBudget !== undefined ? { tokenBudget: options.tokenBudget } : {}),
      ...(firstMutationCallIndex === null
        ? { toolCallsBeforeFirstMutation: preMutationCalls, explorationCap }
        : {}),
    });
    if (afterTools !== null) {
      if (/exploration budget/i.test(afterTools)) {
        writeStopNote(cwd, afterTools, { iterations, preMutationCalls, cap: explorationCap });
      }
      return finish('failure', '', afterTools);
    }
  }
}

/**
 * Plan-or-stop handoff for an exploration-budget halt: a structured note at
 * the fixed harness path a retry run can consume. Best effort — the note must
 * never mask the halt itself.
 */
function writeStopNote(
  cwd: string,
  reason: string,
  facts: { iterations: number; preMutationCalls: number; cap: number }
): void {
  try {
    const dir = join(cwd, '.odysseus');
    mkdirSync(dir, { recursive: true });
    const note = [
      '# waypoint stop note',
      '',
      'Blocker: exploration budget exceeded before the first mutating tool call.',
      '',
      `Evidence: ${facts.preMutationCalls} read-only tool calls across ${facts.iterations} iterations; ` +
        `cap ${facts.cap} from chain.json act.exploration.maxBeforeFirstWrite.`,
      '',
      'Next steps: plan the change, then make the first mutating edit within the cap ' +
        `(reach a write within ${facts.cap} tool calls) or stop cleanly; a retry should ` +
        'consume this plan instead of re-exploring from scratch.',
      '',
      `Reason: ${reason}`,
      '',
    ].join('\n');
    writeFileSync(join(dir, 'stop-note.md'), note);
  } catch {
    // best effort
  }
}

/**
 * DONE must stand on its own final line. Seen live: a refusal that read
 * "claiming DONE would be a no-progress success" was taken for a completion.
 */
function isDone(text: string): boolean {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const last = lines[lines.length - 1];
  return last !== undefined && last.replace(/[.!?]+$/, '').toUpperCase() === 'DONE';
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
