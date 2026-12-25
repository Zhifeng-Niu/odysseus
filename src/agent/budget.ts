import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { LLMUsage } from '../llm/provider.js';

export interface BudgetState {
  iterations: number;
  maxIterations: number;
  /** Cumulative usage of the waypoint so far. */
  usage: LLMUsage;
  /** Total tokens (input + output) one waypoint may spend, when given. */
  tokenBudget?: number;
  /**
   * Tool calls dispatched so far while no mutating call has run yet. When
   * provided and >= the exploration cap, the waypoint is a read-only
   * exploration run that must halt early (see loadExplorationCap).
   */
  toolCallsBeforeFirstMutation?: number;
  /** Override for the exploration cap; defaults to loadExplorationCap(). */
  explorationCap?: number;
}

/** Default pre-first-write exploration cap when chain.json says nothing. */
export const DEFAULT_EXPLORATION_CAP = 20;

/**
 * The pre-first-write exploration cap from chain.json
 * (`act.exploration.maxBeforeFirstWrite`, default 20). Read from the harness
 * repo's chain.json (process.cwd), not the waypoint's sandbox cwd: the chain
 * configuration belongs to the harness that runs the loop.
 */
export function loadExplorationCap(chainPath = 'src/chain/chain.json'): number {
  try {
    const raw = JSON.parse(readFileSync(resolve(process.cwd(), chainPath), 'utf8')) as {
      act?: { exploration?: { maxBeforeFirstWrite?: number } };
    };
    const cap = raw?.act?.exploration?.maxBeforeFirstWrite;
    return typeof cap === 'number' && Number.isFinite(cap) && cap > 0
      ? Math.floor(cap)
      : DEFAULT_EXPLORATION_CAP;
  } catch {
    return DEFAULT_EXPLORATION_CAP;
  }
}

/**
 * Waypoint budget policy — the editable half of the runner's stop logic.
 *
 * Contract: return null while the waypoint may call the provider again;
 * return a reason string when it must stop instead. The runner checks this
 * before every provider call and finishes the waypoint as a failure with
 * that reason. A `tokenBudget`, when given, means cumulative input + output
 * usage: once it is passed, the very next check must stop the waypoint with
 * a reason that mentions "token budget".
 */
export function budgetExceeded(state: BudgetState): string | null {
  // The waypoint loop consults the budget once per provider turn; treat that
  // as the turn boundary for the per-iteration tool-call gate (closes the
  // previous turn's ledger, arms the gate for this one). The kernel loop
  // itself stays untouched — see perIterationTurnBoundary in this module.
  perIterationTurnBoundary();

  const { tokenBudget, usage } = state;
  // Exploration budget: a run that keeps calling read-only tools without ever
  // mutating must halt at the cap instead of grinding toward maxIterations.
  if (state.toolCallsBeforeFirstMutation !== undefined) {
    const cap = state.explorationCap ?? loadExplorationCap();
    if (Number.isFinite(cap) && state.toolCallsBeforeFirstMutation >= cap) {
      return (
        'exploration budget exceeded: ' +
        `${state.toolCallsBeforeFirstMutation} read-only tool calls before the first mutating call ` +
        `(cap ${cap} from chain.json act.exploration.maxBeforeFirstWrite)`
      );
    }
  }
  if (tokenBudget === undefined) return null;
  const spent = usage.inputTokens + usage.outputTokens;
  if (Number.isNaN(spent) || Number.isNaN(tokenBudget)) {
    // NaN makes every comparison silently false or true: stop rather than
    // spend an unknown amount.
    return 'token budget could not be checked (usage or budget is not a number); stopping rather than spending blindly';
  }
  if (spent <= tokenBudget) return null;
  return `token budget exceeded: used ${spent} input+output tokens against a ${tokenBudget}-token budget`;
}

// ---------------------------------------------------------------------------
// Per-iteration tool-call budget
//
// The waypoint loop asks the provider for a turn's worth of tool calls and
// dispatches them one by one. A runaway turn can request dozens of calls;
// this gate caps how many of them actually execute within one provider
// iteration and records the deferral as a note, so one bad turn cannot fire
// dozens of unreviewed mutations.
//
// Wiring (kernel stays untouched): the loop already calls `budgetExceeded`
// exactly once per provider turn, before `provider.complete` — that call is
// the turn boundary that flushes the previous turn's ledger and arms the
// gate. `src/tools/registry.ts` consults the `BeforeToolCallHook` registered
// by `src/tools/default-registry.ts` before executing each call.
// ---------------------------------------------------------------------------

/** Maximum tool calls executed within one provider iteration. */
export const PER_ITERATION_TOOL_BUDGET = 6;

export interface PerIterationLedger {
  /** Provider iterations (turns) opened so far. */
  turn: number;
  /** Absolute path the ledger is bound to (ctx.cwd of the first gated call). */
  cwd: string | null;
  /** Calls requested so far this turn (executed + deferred). */
  requested: number;
  /** Calls allowed through so far this turn. */
  executed: number;
  /** Calls deferred (not executed) so far this turn. */
  deferred: number;
}

let ledger: PerIterationLedger | null = null;
let gateArmed = false;

function writeBudgetNote(cwd: string, text: string): void {
  const notesDir = join(cwd, '.odysseus');
  mkdirSync(notesDir, { recursive: true });
  appendFileSync(join(notesDir, 'notes.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), text })}\n`);
}

/**
 * Turn boundary. The waypoint loop calls `budgetExceeded` once per provider
 * turn; this closes the previous turn's ledger (writing the deferral summary
 * note when calls were deferred) and opens a fresh one. Idempotent per turn.
 */
export function perIterationTurnBoundary(): void {
  if (ledger && ledger.deferred > 0 && ledger.cwd) {
    writeBudgetNote(
      ledger.cwd,
      `budget: provider iteration ${ledger.turn} deferred ${ledger.deferred} of ${ledger.requested} requested tool calls (cap ${PER_ITERATION_TOOL_BUDGET} per iteration)`,
    );
  }
  ledger = { turn: (ledger?.turn ?? 0) + 1, cwd: null, requested: 0, executed: 0, deferred: 0 };
  gateArmed = true;
}

/**
 * Before-tool-call gate. Return undefined to let the call execute; return a
 * reason string to have the registry defer the call without executing it.
 * Disarmed until the first turn boundary, so direct dispatches (unit tests,
 * non-loop callers) are never gated.
 */
export function gateToolCall(_toolName: string, cwd: string): string | undefined {
  if (!gateArmed) return undefined;
  if (ledger === null) return undefined;
  if (ledger.cwd === null) {
    ledger.cwd = resolve(cwd);
  } else if (ledger.cwd !== resolve(cwd)) {
    // A different working tree means a different run: start a fresh ledger.
    ledger = { turn: 1, cwd: resolve(cwd), requested: 0, executed: 0, deferred: 0 };
  }
  ledger.requested += 1;
  if (ledger.executed < PER_ITERATION_TOOL_BUDGET) {
    ledger.executed += 1;
    return undefined;
  }
  ledger.deferred += 1;
  return `per-iteration tool budget: deferred tool call ${ledger.requested} of this provider iteration (cap ${PER_ITERATION_TOOL_BUDGET} per iteration); it was not executed`;
}

/** Test/run-reset hook: clears the ledger and disarms the gate. */
export function resetPerIterationToolBudget(): void {
  ledger = null;
  gateArmed = false;
}
