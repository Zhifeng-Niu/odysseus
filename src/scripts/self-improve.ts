#!/usr/bin/env node
/**
 * RSI entry point — runs self-improvement cycles against a repo and records
 * them on the curve.
 *
 *   npx tsx src/scripts/self-improve.ts --goal "add a grep tool" [--goal "..."]
 *   npx tsx src/scripts/self-improve.ts --goal "..." --loop 3 --cwd /path/to/repo
 *   npx tsx src/scripts/self-improve.ts --loop 5 --cwd /path/to/repo      # unattended
 *
 * Without --goal the loop is unattended: it measures fitness, proposes the
 * next change from gaps, regressions and lessons, and cycles until nothing
 * is left to propose, the same goal stalls, or --loop is reached.
 *
 * Iron rules, enforced before anything runs: the target repo must be a clean
 * git tree (a revert runs `git clean -fd`), and the curve is written outside
 * it. `--cwd` must never point at a checkout with uncommitted work you care
 * about — use a throwaway copy of the repo.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadDotenv } from '../util/dotenv.js';
import { loadConfig } from '../config.js';
import { GLMProvider } from '../llm/glm.js';
import { createDefaultRegistry } from '../tools/default-registry.js';
import { createTraceRecorder } from '../trace/recorder.js';
import { createResearchRecorder } from '../research/record.js';
import { curveSummary, readCurve, type CurveEntry } from '../improve/rsi-curve.js';
import { readJsonl } from '../trace/jsonl.js';
import type { TraceEvent } from '../trace/events.js';
import { runCycles } from '../improve/run-cycles.js';
import { runSelfImprovementLoop, type LoopResult } from '../improve/self-improve-loop.js';
import type { CriterionHistoryEntry } from '../improve/slow-loop.js';
import { measureInRepo } from '../measure/measure-in-repo.js';
import { BASELINE_TASKS, EXPECTED_GAP_IDS } from '../measure/baseline-tasks.js';
import { EXPECTED_GAP_PROBE_IDS } from '../measure/probes.js';

const DEFAULT_CURVE = 'rsi-curve.jsonl';
const DEFAULT_TRACE = '.odysseus/events.jsonl';

interface CliArgs {
  goals: string[];
  loop: number | undefined;
  cwd: string;
  curvePath: string;
  tracePath: string | undefined;
  maxIterations: number;
  /** Trace files from earlier runs (repeatable): the agent's own history. */
  experience: string[];
}

const DEFAULT_MAX_ITERATIONS = 100;

/**
 * Written after watching a live waypoint spend all twenty of its calls
 * surveying the repository: the mission has to say where the contract is
 * and what not to read.
 */
const MISSION =
  'You improve this codebase one verified waypoint at a time. Work economically: read only what the task needs — ' +
  'do not survey the repository or unrelated docs. When the goal names a baseline task, its definition in ' +
  'src/measure/baseline-tasks.ts is the exact contract (its scripted steps and acceptance): implement the capability ' +
  'with unit tests, register new tools in src/tools/default-registry.ts, keep `npm run typecheck` and `npm test` green, ' +
  'then respond DONE. Files listed in src/improve/control-plane.ts are protected: never edit them.';

function parseArgs(argv: readonly string[]): CliArgs {
  const goals: string[] = [];
  let loop: number | undefined;
  let cwd = process.cwd();
  let curvePath = resolve(process.cwd(), DEFAULT_CURVE);
  let tracePath: string | undefined = resolve(process.cwd(), DEFAULT_TRACE);
  let maxIterations = DEFAULT_MAX_ITERATIONS;
  const experience: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const next = argv[i + 1];
    if (arg === '--goal' && next !== undefined) goals.push(next);
    else if (arg === '--loop' && next !== undefined) loop = Number(next);
    else if (arg === '--cwd' && next !== undefined) cwd = resolve(next);
    else if (arg === '--curve' && next !== undefined) curvePath = resolve(next);
    else if (arg === '--max-iterations' && next !== undefined) maxIterations = Number(next);
    else if (arg === '--experience' && next !== undefined) experience.push(resolve(next));
    else if (arg === '--no-trace') tracePath = undefined;
    else if (arg === '--trace' && next !== undefined) tracePath = resolve(next);
    i += arg.startsWith('--') && next !== undefined && arg !== '--no-trace' ? 1 : 0;
  }
  return { goals, loop, cwd, curvePath, tracePath, maxIterations, experience };
}

async function loadTrace(path: string): Promise<TraceEvent[]> {
  const lines = await readJsonl(path);
  return lines.filter(
    (line): line is TraceEvent =>
      typeof line === 'object' && line !== null && typeof (line as { type?: unknown }).type === 'string'
  );
}

function readIdentityContract(cwd: string): string | undefined {
  try {
    return readFileSync(resolve(cwd, 'identity', 'contract.md'), 'utf8');
  } catch {
    return undefined;
  }
}

function usage(): never {
  console.error(
    'Usage: self-improve [--goal "<proposal>" ...] [--loop N] [--cwd <repo>] [--curve <path>] ' +
      '[--max-iterations N] [--experience <trace.jsonl>]... [--trace <path> | --no-trace]'
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (Number.isNaN(args.loop) || Number.isNaN(args.maxIterations)) usage();

  loadDotenv(resolve(process.cwd(), '.env'));
  const cfg = loadConfig();
  const provider = new GLMProvider({
    apiKey: cfg.apiKey,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    requestTimeoutMs: 300_000,
    maxTokensDefault: 16_384,
  });
  // The research record is a passive tap on the trace: it classifies and sums what the
  // agent did as it happens, and never reaches the agent.
  const trace = args.tracePath
    ? createResearchRecorder({ inner: createTraceRecorder(args.tracePath), ledgerPath: resolve(args.tracePath, '..', 'research', 'record.jsonl'), mode: 'loop' })
    : undefined;
  const registry = createDefaultRegistry();
  const mission = MISSION;
  const identityContract = readIdentityContract(args.cwd);
  const seedEvents = (await Promise.all(args.experience.map(loadTrace))).flat();

  let entries: readonly CurveEntry[];
  let criterionHistory: readonly CriterionHistoryEntry[] = [];
  let criterionGeneration = 1;
  if (args.goals.length > 0) {
    entries = await runCycles({
      cwd: args.cwd,
      goals: args.goals,
      provider,
      registry,
      curvePath: args.curvePath,
      lessonsPath: resolve(args.curvePath, '..', 'lessons.jsonl'),
      ...(trace ? { trace } : {}),
      mission,
      measure: () => measureInRepo(args.cwd),
      maxIterations: args.maxIterations,
      ...(args.loop !== undefined ? { maxCycles: args.loop } : {}),
    });
  } else {
    const result = await runSelfImprovementLoop({
      cwd: args.cwd,
      cycles: args.loop ?? 1,
      provider,
      registry,
      curvePath: args.curvePath,
      lessonsPath: resolve(args.curvePath, '..', 'lessons.jsonl'),
      ...(trace ? { trace } : {}),
      mission,
      maxIterations: args.maxIterations,
      tasks: BASELINE_TASKS,
      knownGapIds: EXPECTED_GAP_IDS,
      knownGapProbeIds: EXPECTED_GAP_PROBE_IDS,
      // The self-model and the authored-task ledger live next to the curve,
      // outside the target repo, so no revert can touch them.
      selfModelPath: resolve(args.curvePath, '..', 'self-model.md'),
      ledgerPath: resolve(args.curvePath, '..', 'authored-ledger.jsonl'),
      ...(identityContract ? { identityContract } : {}),
      ...(seedEvents.length > 0 ? { seedEvents } : {}),
    });
    entries = result.entries;
    criterionHistory = result.criterionHistory ?? [];
    criterionGeneration = result.criterionGenerations ?? 1;
    console.log(`loop stopped: ${result.stopped}${result.measureError ? ` — ${result.measureError}` : ''}`);
  }

  for (const entry of entries) {
    const delta = entry.delta !== undefined ? ` delta=${entry.delta.toFixed(3)}` : '';
    const kept = entry.commit ? ` kept @ ${entry.commit.slice(0, 7)}` : '';
    console.log(`${entry.verdict}${delta}${kept}  ${entry.proposal}`);
  }
  const summary = curveSummary(await readCurve(args.curvePath));
  console.log(
    `── curve: cycles=${summary.cycles} improved=${summary.improved} worse=${summary.worse} ` +
      `neutral=${summary.neutral} rejected=${summary.rejected} failed=${summary.failed} ` +
      `netDelta=${summary.netDelta.toFixed(3)} bestStreak=${summary.bestStreak}`
  );
  if (criterionHistory.length > 0) {
    console.log(`── criterion: generation ${criterionGeneration} in force`);
    for (const entry of criterionHistory) {
      const moves = entry.proposals.map((proposal) => `${proposal.dimension}${proposal.weight !== undefined ? `→${proposal.weight}` : ''}${proposal.target !== undefined ? ` target ${proposal.target}` : ''}`).join(', ');
      const sep = entry.separation ? ` (now ${entry.separation.now.toFixed(3)} vs former ${entry.separation.former.toFixed(3)})` : '';
      console.log(`  [${entry.status}] cycle ${entry.cycle}: ${moves}${sep}${entry.reason ? ` — ${entry.reason}` : ''}`);
    }
  }
  if (trace) await trace.flush();
}

void main().catch((err: unknown) => {
  console.error('self-improve failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
