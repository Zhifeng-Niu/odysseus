import type { LLMProvider } from '../llm/provider.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { TraceRecorder } from '../trace/recorder.js';
import type { CurveEntry } from './rsi-curve.js';
import { readCurve } from './rsi-curve.js';
import { runCycles } from './run-cycles.js';
import { measureInRepo } from '../measure/measure-in-repo.js';
import type { TaskCase } from '../measure/task-suite.js';
import { generateProposals } from '../propose/proposals.js';
import { loadLessons } from '../propose/lessons.js';

export interface LoopOptions {
  cwd: string;
  /** Maximum cycles; the loop may stop earlier. */
  cycles: number;
  provider: LLMProvider;
  registry: ToolRegistry;
  curvePath: string;
  lessonsPath: string;
  measureCommand?: readonly string[];
  tasks: readonly TaskCase[];
  /** Gap ids known up front; the first measurement adds whatever else fails. */
  knownGapIds?: readonly string[];
  /** Gap probe ids known up front, treated the same way. */
  knownGapProbeIds?: readonly string[];
  trace?: TraceRecorder;
  mission?: string;
  maxIterations?: number;
}

export type LoopStop = 'cycles' | 'no-proposals' | 'stalled';

export interface LoopResult {
  entries: readonly CurveEntry[];
  stopped: LoopStop;
}

const MAX_ATTEMPTS_PER_GOAL = 3;

/**
 * The unattended loop: measure → propose → self-edit → keep or revert, with
 * no human in the path. Fitness is always measured in a subprocess against
 * `cwd`, so an edited harness is what gets scored. It stops when nothing is
 * left to propose, or when the same goal failed `MAX_ATTEMPTS_PER_GOAL` times
 * without improving — a dead goal must not spin forever.
 */
export async function runSelfImprovementLoop(options: LoopOptions): Promise<LoopResult> {
  const { cwd } = options;
  const command = options.measureCommand;
  const measure = () => measureInRepo(cwd, command);
  const entries: CurveEntry[] = [];
  const gaps = new Set(options.knownGapIds ?? []);
  const gapProbes = new Set(options.knownGapProbeIds ?? []);

  for (let cycle = 0; cycle < options.cycles; cycle += 1) {
    const before = await measure();
    const probes = before.probeResults ?? [];
    if (cycle === 0) {
      for (const result of before.summary.results) {
        if (!result.passed) gaps.add(result.id);
      }
      for (const probe of probes) {
        if (!probe.passed) gapProbes.add(probe.id);
      }
    }
    const curve = await readCurve(options.curvePath);
    const proposals = generateProposals({
      summary: before.summary,
      tasks: options.tasks,
      knownGapIds: [...gaps],
      lessons: await loadLessons(options.lessonsPath),
      curve,
      probes,
      knownGapProbeIds: [...gapProbes],
    });
    const proposal = proposals[0];
    if (proposal === undefined) return { entries, stopped: 'no-proposals' };

    const failedAttempts = curve.filter(
      (entry) => entry.proposal === proposal.goal && entry.verdict !== 'improved'
    ).length;
    if (failedAttempts >= MAX_ATTEMPTS_PER_GOAL) return { entries, stopped: 'stalled' };

    // The cycle's own "before" is this measurement; only "after" re-measures.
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
      ...(options.trace ? { trace: options.trace } : {}),
      ...(options.mission !== undefined ? { mission: options.mission } : {}),
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    });
    if (entry) entries.push(entry);
  }

  return { entries, stopped: 'cycles' };
}
