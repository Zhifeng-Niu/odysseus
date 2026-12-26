import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * The criterion — what counts as better — is itself a description: named
 * dimensions, weights that sum to ten, and targets. It changes only through
 * the kernel's slow loop: a proposal with evidence, a move of at most one
 * point per dimension, a confirmation period, and — for a new generation —
 * a separation test. Nothing else may edit it.
 */
/**
 * `world` is real usage: the share of served turns the world reacted well
 * to (see src/world/). It enters the criterion with weight 0 — the loop may
 * move weight toward it once there is something to weigh.
 */
export type DimensionName = 'human' | 'authored' | 'unit' | 'probes' | 'world';

export interface Dimension {
  name: DimensionName;
  weight: number;
  /** The value at which the dimension pays in full (a rate or a count). */
  target: number;
  note?: string;
}

export interface Criterion {
  version: 1;
  generation: number;
  dimensions: readonly Dimension[];
}

export interface WeightProposal {
  dimension: string;
  weight?: number;
  target?: number;
  reason?: string;
  evidence?: string;
}

export const CRITERION_PATH = 'src/measure/criterion.json';
export const MAX_WEIGHT_MOVE = 1;

export const DEFAULT_CRITERION: Criterion = {
  version: 1,
  generation: 1,
  dimensions: [
    { name: 'human', weight: 4, target: 1, note: 'pass rate on the human-written baseline' },
    { name: 'authored', weight: 3, target: 3, note: 'self-authored gains, up to target' },
    { name: 'unit', weight: 2, target: 1, note: 'unit suite green' },
    { name: 'probes', weight: 1, target: 1, note: 'harness probes passing' },
  ],
};

const NAMES: readonly string[] = ['human', 'authored', 'unit', 'probes', 'world'];

export function isDimensionName(value: string): value is DimensionName {
  return NAMES.includes(value);
}

export type CriterionValidation =
  | { ok: true; criterion: Criterion }
  | { ok: false; problems: string[] };

export function validateCriterion(raw: unknown): CriterionValidation {
  if (typeof raw !== 'object' || raw === null) return { ok: false, problems: ['criterion must be an object'] };
  const criterion = raw as Partial<Criterion>;
  const problems: string[] = [];
  if (criterion.version !== 1) problems.push('version must be 1');
  if (typeof criterion.generation !== 'number' || criterion.generation < 1) problems.push('generation must be a positive number');
  const dimensions = Array.isArray(criterion.dimensions) ? criterion.dimensions : [];
  if (dimensions.length === 0) problems.push('at least one dimension is required');
  const seen = new Set<string>();
  let sum = 0;
  for (const dimension of dimensions) {
    if (!isDimensionName(String(dimension?.name))) problems.push(`unknown dimension ${String(dimension?.name)}`);
    if (seen.has(String(dimension?.name))) problems.push(`duplicate dimension ${String(dimension?.name)}`);
    seen.add(String(dimension?.name));
    if (typeof dimension?.weight !== 'number' || dimension.weight < 0) problems.push(`${String(dimension?.name)} weight must be a non-negative number`);
    else sum += dimension.weight;
    if (typeof dimension?.target !== 'number' || dimension.target <= 0) problems.push(`${String(dimension?.name)} target must be positive`);
  }
  if (Math.abs(sum - 10) > 1e-9) problems.push(`weights must sum to 10 (got ${sum})`);
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, criterion: criterion as Criterion };
}

export async function loadCriterion(cwd: string): Promise<{ criterion: Criterion; problems: string[]; fromDisk: boolean }> {
  let text: string;
  try {
    text = await readFile(join(cwd, CRITERION_PATH), 'utf8');
  } catch {
    return { criterion: DEFAULT_CRITERION, problems: [], fromDisk: false };
  }
  try {
    const validation = validateCriterion(JSON.parse(text));
    if (validation.ok) return { criterion: validation.criterion, problems: [], fromDisk: true };
    return { criterion: DEFAULT_CRITERION, problems: validation.problems, fromDisk: true };
  } catch (err) {
    return { criterion: DEFAULT_CRITERION, problems: [`criterion.json is not JSON: ${err instanceof Error ? err.message : String(err)}`], fromDisk: true };
  }
}

/** The value a dimension currently shows: a rate for human and probes, a count for authored, 0/1 for unit. */
export interface DimensionReadings {
  human?: number;
  authored?: number;
  unit?: number;
  probes?: number;
  world?: number;
}

export type ProposalVerdict =
  | { ok: true; criterion: Criterion }
  | { ok: false; reason: string };

/**
 * Inertia: each dimension moves at most one point, the weights still sum to
 * ten, and a target may rise only once the dimension meets its current one.
 * The result is the next generation.
 */
export function applyWeightProposals(
  criterion: Criterion,
  proposals: readonly WeightProposal[],
  readings: DimensionReadings = {}
): ProposalVerdict {
  const next = new Map(criterion.dimensions.map((dimension) => [dimension.name, { ...dimension }]));
  for (const proposal of proposals) {
    const dimension = next.get(proposal.dimension as DimensionName);
    if (!dimension) return { ok: false, reason: `unknown dimension ${proposal.dimension}` };
    if (proposal.weight !== undefined) {
      if (Math.abs(proposal.weight - dimension.weight) > MAX_WEIGHT_MOVE + 1e-9) {
        return { ok: false, reason: `${proposal.dimension} may move at most ${MAX_WEIGHT_MOVE} point per proposal` };
      }
      if (proposal.weight < 0) return { ok: false, reason: `${proposal.dimension} weight must be non-negative` };
      dimension.weight = proposal.weight;
    }
    if (proposal.target !== undefined) {
      if (proposal.target < dimension.target) return { ok: false, reason: `${proposal.dimension} target may only rise` };
      if (proposal.target > dimension.target) {
        const shown = readings[dimension.name];
        if (shown === undefined || shown < dimension.target) {
          return { ok: false, reason: `${proposal.dimension} target may rise only once it meets its current target (${dimension.target})` };
        }
        dimension.target = proposal.target;
      }
    }
  }
  const candidate: Criterion = { version: 1, generation: criterion.generation + 1, dimensions: [...next.values()] };
  const validation = validateCriterion(candidate);
  if (!validation.ok) return { ok: false, reason: validation.problems.join('; ') };
  return { ok: true, criterion: validation.criterion };
}

export function dimension(criterion: Criterion, name: DimensionName): Dimension {
  const found = criterion.dimensions.find((dimension) => dimension.name === name);
  if (!found) throw new Error(`criterion has no dimension ${name}`);
  return found;
}
