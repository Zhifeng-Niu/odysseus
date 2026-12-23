#!/usr/bin/env node
/**
 * RSI entry point — runs self-improvement cycles against a repo and records
 * them on the curve.
 *
 *   npx tsx src/scripts/self-improve.ts --goal "add a grep tool" [--goal "..."]
 *   npx tsx src/scripts/self-improve.ts --goal "..." --loop 3 --cwd /path/to/repo
 *
 * Iron rules, enforced before anything runs: the target repo must be a clean
 * git tree (a revert runs `git clean -fd`), and the curve is written outside
 * it. `--cwd` must never point at a checkout with uncommitted work you care
 * about — use a throwaway copy of the repo.
 */
import { resolve } from 'node:path';
import { loadDotenv } from '../util/dotenv.js';
import { loadConfig } from '../config.js';
import { GLMProvider } from '../llm/glm.js';
import { createDefaultRegistry } from '../tools/default-registry.js';
import { createTraceRecorder } from '../trace/recorder.js';
import { curveSummary, readCurve } from '../improve/rsi-curve.js';
import { runCycles } from '../improve/run-cycles.js';
import { measureFitness, runUnitSuite } from '../measure/fitness.js';
import { runTaskSuite } from '../measure/task-suite.js';
import { BASELINE_TASKS } from '../measure/baseline-tasks.js';
import { runProbes } from '../measure/probes.js';

const DEFAULT_CURVE = 'rsi-curve.jsonl';
const DEFAULT_TRACE = '.odysseus/events.jsonl';

interface CliArgs {
  goals: string[];
  loop: number | undefined;
  cwd: string;
  curvePath: string;
  tracePath: string | undefined;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const goals: string[] = [];
  let loop: number | undefined;
  let cwd = process.cwd();
  let curvePath = resolve(process.cwd(), DEFAULT_CURVE);
  let tracePath: string | undefined = resolve(process.cwd(), DEFAULT_TRACE);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const next = argv[i + 1];
    if (arg === '--goal' && next !== undefined) goals.push(next);
    else if (arg === '--loop' && next !== undefined) loop = Number(next);
    else if (arg === '--cwd' && next !== undefined) cwd = resolve(next);
    else if (arg === '--curve' && next !== undefined) curvePath = resolve(next);
    else if (arg === '--no-trace') tracePath = undefined;
    else if (arg === '--trace' && next !== undefined) tracePath = resolve(next);
    i += arg.startsWith('--') && next !== undefined && arg !== '--no-trace' ? 1 : 0;
  }
  return { goals, loop, cwd, curvePath, tracePath };
}

function usage(): never {
  console.error(
    'Usage: self-improve --goal "<proposal>" [--goal ...] [--loop N] [--cwd <repo>] [--curve <path>] [--trace <path> | --no-trace]'
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.goals.length === 0 || Number.isNaN(args.loop)) usage();

  loadDotenv(resolve(process.cwd(), '.env'));
  const cfg = loadConfig();
  const provider = new GLMProvider({ apiKey: cfg.apiKey, model: cfg.model, baseUrl: cfg.baseUrl });
  const trace = args.tracePath ? createTraceRecorder(args.tracePath) : undefined;

  const entries = await runCycles({
    cwd: args.cwd,
    goals: args.goals,
    provider,
    registry: createDefaultRegistry(),
    curvePath: args.curvePath,
    ...(trace ? { trace } : {}),
    mission: 'improve the codebase you are working in; follow its test conventions',
    measure: async () =>
      (
        await measureFitness({
          runScriptedSuite: () => runTaskSuite(BASELINE_TASKS),
          runUnitSuite: () => runUnitSuite(args.cwd),
          runProbes,
        })
      ).score,
    ...(args.loop !== undefined ? { maxCycles: args.loop } : {}),
  });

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
  if (trace) await trace.flush();
}

void main().catch((err: unknown) => {
  console.error('self-improve failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
