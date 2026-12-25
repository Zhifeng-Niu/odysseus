import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The chain as data. The cycle's stages, their order and parameters are a
 * description the agent may reorganize; the kernel only executes it and
 * checks that it stays inside the bounds below. Two stages are the judging
 * procedure and cannot be removed: measure (first) and record (after act).
 */
export type CycleStage = 'measure' | 'reflect' | 'select' | 'act' | 'record';
export type ReflectTrigger = 'nothing-to-work-on' | 'after-failure' | `every:${number}`;
export type Selection = 'regression' | 'direction-registered' | 'exam' | 'direction-open';
export type VerifyLayerName = 'progress' | 'syntax' | 'tests' | 'artifact';

export interface Chain {
  version: 1;
  cycle: readonly CycleStage[];
  reflect: { triggers: readonly ReflectTrigger[]; maxOpenDirections: number };
  select: { order: readonly Selection[] };
  act: {
    maxIterations: number;
    maxAttemptsPerGoal: number;
    maxAuthoringAttempts: number;
    verifyLayers: readonly VerifyLayerName[];
    contextBudget: { maxToolResultChars: number; keepRecentExchanges: number };
    exploration?: {
      maxBeforeFirstWrite?: number;
    };
  };
}

export const CHAIN_PATH = 'src/chain/chain.json';

export const DEFAULT_CHAIN: Chain = {
  version: 1,
  cycle: ['measure', 'reflect', 'select', 'act', 'record'],
  reflect: {
    triggers: ['nothing-to-work-on', 'after-failure', 'every:5'],
    maxOpenDirections: 5,
  },
  select: { order: ['regression', 'direction-registered', 'exam', 'direction-open'] },
  act: {
    maxIterations: 100,
    maxAttemptsPerGoal: 3,
    maxAuthoringAttempts: 2,
    verifyLayers: ['progress', 'syntax', 'tests', 'artifact'],
    contextBudget: { maxToolResultChars: 60000, keepRecentExchanges: 2 },
    exploration: { maxBeforeFirstWrite: 20 },
  },
};

export const BOUNDS = {
  maxIterations: [1, 400],
  maxAttemptsPerGoal: [1, 10],
  maxAuthoringAttempts: [1, 5],
  maxOpenDirections: [1, 20],
  maxToolResultChars: [1_000, 200_000],
  keepRecentExchanges: [0, 10],
  maxBeforeFirstWrite: [1, 99],
} as const;

const STAGES: readonly string[] = ['measure', 'reflect', 'select', 'act', 'record'];
const SELECTIONS: readonly string[] = ['regression', 'direction-registered', 'exam', 'direction-open'];
const LAYERS: readonly string[] = ['progress', 'syntax', 'tests', 'artifact'];

export type ChainValidation = { ok: true; chain: Chain } | { ok: false; problems: string[] };

export function validateChain(raw: unknown): ChainValidation {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null) return { ok: false, problems: ['chain must be an object'] };
  const chain = raw as Partial<Chain>;
  if (chain.version !== 1) problems.push('version must be 1');

  const cycle = Array.isArray(chain.cycle) ? chain.cycle : [];
  if (cycle.length === 0) problems.push('cycle must list stages');
  for (const stage of cycle) if (!STAGES.includes(String(stage))) problems.push(`unknown stage ${String(stage)}`);
  for (const required of ['measure', 'select', 'act', 'record']) {
    const count = cycle.filter((stage) => stage === required).length;
    if (count !== 1) problems.push(`${required} must appear exactly once (found ${count})`);
  }
  if (cycle.filter((stage) => stage === 'reflect').length > 1) problems.push('reflect may appear at most once');
  if (cycle[0] !== 'measure') problems.push('measure must be the first stage: nothing can be judged before it is measured');
  const at = (stage: CycleStage): number => cycle.indexOf(stage);
  if (at('select') > at('act')) problems.push('select must come before act');
  if (at('act') > at('record')) problems.push('record must come after act');
  if (cycle.includes('reflect') && !(at('measure') < at('reflect') && at('reflect') < at('act'))) {
    problems.push('reflect must sit between measure and act');
  }

  const reflect = chain.reflect;
  if (!reflect || !Array.isArray(reflect.triggers) || reflect.triggers.length === 0) {
    problems.push('reflect.triggers must list at least one trigger');
  } else {
    for (const trigger of reflect.triggers) {
      if (trigger !== 'nothing-to-work-on' && trigger !== 'after-failure' && !/^every:\d+$/.test(String(trigger))) {
        problems.push(`unknown reflect trigger ${String(trigger)}`);
      }
    }
  }
  bounded(problems, 'reflect.maxOpenDirections', reflect?.maxOpenDirections, BOUNDS.maxOpenDirections);

  const order = chain.select?.order;
  if (!Array.isArray(order) || order.length === 0) problems.push('select.order must list at least one source');
  else for (const source of order) if (!SELECTIONS.includes(String(source))) problems.push(`unknown selection ${String(source)}`);

  const act = chain.act;
  if (!act) problems.push('act is required');
  else {
    bounded(problems, 'act.maxIterations', act.maxIterations, BOUNDS.maxIterations);
    bounded(problems, 'act.maxAttemptsPerGoal', act.maxAttemptsPerGoal, BOUNDS.maxAttemptsPerGoal);
    bounded(problems, 'act.maxAuthoringAttempts', act.maxAuthoringAttempts, BOUNDS.maxAuthoringAttempts);
    if (!Array.isArray(act.verifyLayers) || act.verifyLayers.length === 0) problems.push('act.verifyLayers must list at least one layer');
    else for (const layer of act.verifyLayers) if (!LAYERS.includes(String(layer))) problems.push(`unknown verify layer ${String(layer)}`);
    bounded(problems, 'act.contextBudget.maxToolResultChars', act.contextBudget?.maxToolResultChars, BOUNDS.maxToolResultChars);
    bounded(problems, 'act.contextBudget.keepRecentExchanges', act.contextBudget?.keepRecentExchanges, BOUNDS.keepRecentExchanges);
    bounded(problems, 'act.exploration.maxBeforeFirstWrite', act.exploration?.maxBeforeFirstWrite, BOUNDS.maxBeforeFirstWrite);
  }

  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, chain: chain as Chain };
}

export async function loadChain(cwd: string): Promise<{ chain: Chain; problems: string[]; fromDisk: boolean }> {
  let text: string;
  try {
    text = await readFile(join(cwd, CHAIN_PATH), 'utf8');
  } catch {
    return { chain: DEFAULT_CHAIN, problems: [], fromDisk: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { chain: DEFAULT_CHAIN, problems: [`chain.json is not JSON: ${err instanceof Error ? err.message : String(err)}`], fromDisk: true };
  }
  const validation = validateChain(parsed);
  if (validation.ok) return { chain: validation.chain, problems: [], fromDisk: true };
  return { chain: DEFAULT_CHAIN, problems: validation.problems, fromDisk: true };
}

function bounded(problems: string[], name: string, value: unknown, [low, high]: readonly [number, number]): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < low || value > high) {
    problems.push(`${name} must be an integer in [${low}, ${high}]`);
  }
}
