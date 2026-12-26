import type { LLMProvider } from '../llm/provider.js';
import type { Lesson } from './lessons.js';
import { isDimensionName, type WeightProposal } from '../measure/criterion.js';
import { formatExperienceForPrompt, type ExperienceSummary } from './experience.js';
import {
  addUncertainty,
  addWeakness,
  withDirection,
  type Direction,
  type SelfModel,
} from './self-model.js';

export interface CandidateDirection {
  id: string;
  aspiration: string;
  rationale: string;
  evidence: string;
  expectedDimension: string;
  /** One sentence on what the verifying task should look like. */
  taskHint: string;
}

export interface DreamResult {
  directions: readonly CandidateDirection[];
  weaknesses: readonly string[];
  /** Weaknesses in the self-model that this reflection's evidence disproved. */
  resolvedWeaknesses: readonly string[];
  uncertainties: readonly string[];
  /** Proposed changes to the criterion: what counts as better. Slow-loop material. */
  criterionProposals: readonly WeightProposal[];
}

export interface DreamInput {
  experience: ExperienceSummary;
  selfModel: SelfModel;
  lessons: readonly Lesson[];
  /** The protected identity contract: what the agent is for and must not become otherwise. */
  identityContract?: string;
  /** Set when the criterion can no longer tell better from the same. */
  saturated?: { streak: number; generation: number };
  /** The criterion as it stands, so proposals can name what they would move. */
  criterion?: string;
  /** How the world used the agent of late and how it reacted; absent before anyone has. */
  world?: string;
}

const MAX_DIRECTIONS = 3;
const LESSON_PROMPT_LIMIT = 8;

export const DREAM_SYSTEM_PROMPT = `You are the reflective side of Odysseus, an agent that improves itself.
You are given your recent experience (numbers from your own trace), your self-model, and lessons from previous cycles. Propose where you should evolve next.

A direction is a falsifiable hypothesis about yourself: "I saw phenomenon P in my experience; if I could X, dimension D would improve."
Every direction must:
- cite evidence: a number or event from the experience, the real usage, or lessons (not a guess);
- be verifiable as a task that FAILS on your current harness and PASSES once you have the capability — say what that task looks like;
- not duplicate anything in "I can" or an existing direction;
- respect the identity contract, if one is given.

Prefer directions grounded in observed cost, repetition or failure: expensive exploration, repeated mistakes, capabilities you lacked. Do not propose abstract self-improvement. At most ${MAX_DIRECTIONS} directions. If you have nothing grounded to propose, return empty lists.
The self-model may list weaknesses that newer evidence disproves: name those in resolvedWeaknesses so they are retired.

You may also propose changes to the criterion — what counts as better — in criterionProposals. Rules: name a dimension, move its weight by at most 1 point (the weights must still sum to 10), raise a target only for a dimension that already meets its current one, and cite evidence. A proposal is applied only after a confirmation period and only if the new criterion is met by you and not by your former self. The world dimension — how the world reacted to real usage — starts at weight 0; moving weight toward it is a proposal like any other, and it only earns anything once the world has spoken.

Respond with JSON only, in this shape:
{"directions":[{"id":"kebab-case-id","aspiration":"what you could do","rationale":"why it matters","evidence":"where you saw it","expectedDimension":"iterations|tokens|success rate|other","taskHint":"one sentence: the task that fails now"}],"weaknesses":["observed weakness"],"resolvedWeaknesses":["a listed weakness this evidence disproves"],"uncertainties":["open question"],"criterionProposals":[{"dimension":"human|authored|unit|probes","weight":5,"reason":"why this matters more now","evidence":"where you saw it"}]}`;

const EMPTY_DREAM: DreamResult = { directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [], criterionProposals: [] };

export function buildDreamPrompt(input: DreamInput): { systemPrompt: string; userPrompt: string } {
  const sections: string[] = [];
  if (input.identityContract) {
    sections.push(`identity contract (your directions must stay inside it):\n${input.identityContract}`);
  }
  sections.push(formatExperienceForPrompt(input.experience));
  if (input.world) sections.push(input.world);
  sections.push(`Self-model:\n${formatSelfModel(input.selfModel)}`);
  if (input.criterion) sections.push(`Criterion (generation ${input.saturated?.generation ?? 'current'}, what counts as better):\n${input.criterion}`);
  if (input.saturated) {
    sections.push(
      `Your criterion has been saturated for ${input.saturated.streak} consecutive cycles: every dimension is at its target, so it can no longer tell better from the same. ` +
        'Propose the next generation in criterionProposals: a higher target for a dimension that meets its current one. ' +
        'A weight move alone cannot separate when everything is at its target (every weighting scores the same), so it will be refused here. ' +
        'It will be applied only if you meet it and your former self does not.'
    );
  }
  if (input.lessons.length > 0) {
    sections.push(
      `Lessons (most recent last):\n${input.lessons
        .slice(-LESSON_PROMPT_LIMIT)
        .map((lesson) => `- ${lesson.goal}: ${lesson.detail}`)
        .join('\n')}`
    );
  }
  return { systemPrompt: DREAM_SYSTEM_PROMPT, userPrompt: sections.join('\n\n') };
}

/** Defensive: malformed output yields an empty dream, never a crash. */
export function parseDream(
  text: string,
  capabilities: readonly string[] = [],
  existingDirectionIds: readonly string[] = []
): DreamResult {
  const json = extractJson(text);
  if (json === null) return EMPTY_DREAM;
  const directions = Array.isArray(json.directions) ? json.directions : [];
  const taken = new Set([...capabilities, ...existingDirectionIds]);
  const kept: CandidateDirection[] = [];
  for (const raw of directions) {
    if (kept.length >= MAX_DIRECTIONS) break;
    const candidate = toCandidate(raw);
    if (candidate === null || taken.has(candidate.id)) continue;
    taken.add(candidate.id);
    kept.push(candidate);
  }
  return {
    directions: kept,
    weaknesses: stringList(json.weaknesses),
    resolvedWeaknesses: stringList(json.resolvedWeaknesses),
    uncertainties: stringList(json.uncertainties),
    criterionProposals: criterionProposals(json.criterionProposals),
  };
}

function criterionProposals(value: unknown): WeightProposal[] {
  if (!Array.isArray(value)) return [];
  const out: WeightProposal[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const dimension = text(record.dimension);
    const weight = typeof record.weight === 'number' ? record.weight : undefined;
    const target = typeof record.target === 'number' ? record.target : undefined;
    const reason = text(record.reason);
    const evidence = text(record.evidence);
    if (!isDimensionName(dimension) || (weight === undefined && target === undefined) || reason === '' || evidence === '') continue;
    out.push({ dimension, ...(weight !== undefined ? { weight } : {}), ...(target !== undefined ? { target } : {}), reason, evidence });
  }
  return out;
}

export async function reflect(provider: LLMProvider, input: DreamInput): Promise<DreamResult> {
  const { systemPrompt, userPrompt } = buildDreamPrompt(input);
  try {
    const completion = await provider.complete(userPrompt, { systemPrompt });
    return parseDream(
      completion.content,
      input.selfModel.capabilities,
      input.selfModel.directions.map((direction) => direction.id)
    );
  } catch {
    return EMPTY_DREAM;
  }
}

export function applyDream(model: SelfModel, dream: DreamResult): SelfModel {
  let next: SelfModel = { ...model, weaknesses: model.weaknesses.filter((w) => !dream.resolvedWeaknesses.includes(w)) };
  for (const weakness of dream.weaknesses) next = addWeakness(next, weakness);
  for (const uncertainty of dream.uncertainties) next = addUncertainty(next, uncertainty);
  for (const candidate of dream.directions) {
    const direction: Direction = {
      id: candidate.id,
      status: 'open',
      aspiration: candidate.aspiration,
      rationale: candidate.rationale,
      evidence: candidate.evidence,
      expectedDimension: candidate.expectedDimension,
      ...(candidate.taskHint ? { hint: candidate.taskHint } : {}),
    };
    next = withDirection(next, direction);
  }
  return next;
}

function formatSelfModel(model: SelfModel): string {
  const lines = [`I can: ${model.capabilities.join(', ') || 'nothing verified yet'}`];
  if (model.weaknesses.length > 0) lines.push('I am weak at:', ...model.weaknesses.map((w) => `- ${w}`));
  if (model.directions.length > 0) {
    lines.push('I want to become:', ...model.directions.map((d) => `- [${d.status}] ${d.id}: ${d.aspiration}`));
  }
  if (model.uncertainties.length > 0) lines.push('I am unsure about:', ...model.uncertainties.map((u) => `- ${u}`));
  return lines.join('\n');
}

function extractJson(text: string): Record<string, unknown> | null {
  const unfenced = text.replace(/```(?:json)?/gi, '');
  const start = unfenced.indexOf('{');
  const end = unfenced.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(unfenced.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toCandidate(raw: unknown): CandidateDirection | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = normalizeId(record.id);
  const aspiration = text(record.aspiration);
  const rationale = text(record.rationale);
  const evidence = text(record.evidence);
  if (id === null || aspiration === '' || rationale === '' || evidence === '') return null;
  return {
    id,
    aspiration,
    rationale,
    evidence,
    expectedDimension: text(record.expectedDimension),
    taskHint: text(record.taskHint),
  };
}

function normalizeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z0-9][a-z0-9-]*$/.test(id) ? id : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}
