import { describe, expect, it } from 'vitest';
import {
  applyDream,
  buildDreamPrompt,
  parseDream,
  reflect,
  DREAM_SYSTEM_PROMPT,
  type DreamInput,
} from '../../src/propose/dreamer.js';
import { summarizeExperience, type ExperienceSummary } from '../../src/propose/experience.js';
import { EMPTY_SELF_MODEL, withCapabilities, withDirection, type SelfModel } from '../../src/propose/self-model.js';
import { ScriptedProvider, reply } from '../../src/llm/scripted.js';
import type { LLMProvider } from '../../src/llm/provider.js';
import type { TraceEvent } from '../../src/trace/events.js';

const experience: ExperienceSummary = summarizeExperience([
  { ts: 't1', type: 'waypoint-start', goal: 'add grep' },
  { ts: 't2', type: 'tool-call', tool: 'bash', args: '{}' },
  { ts: 't3', type: 'tool-call', tool: 'file-read', args: '{}' },
  { ts: 't4', type: 'tool-call', tool: 'file-write', args: '{"path":"a.ts"}' },
  { ts: 't5', type: 'waypoint-end', outcome: 'success', iterations: 5 },
] as TraceEvent[]);

const selfModel: SelfModel = withCapabilities(
  withDirection(EMPTY_SELF_MODEL, {
    id: 'old-direction',
    status: 'pursuing',
    aspiration: 'something already underway',
    rationale: 'r',
    evidence: 'e',
    expectedDimension: 'tokens',
  }),
  ['hello-file', 'grep-search']
);

const input: DreamInput = {
  experience,
  selfModel,
  lessons: [{ ts: 't', goal: 'add grep', verdict: 'improved', kind: 'worked', detail: 'kept: delta +0.583', fingerprint: 'f' }],
  identityContract: 'You improve this project for its user; never touch the control plane.',
};

const goodDream = {
  directions: [
    {
      id: 'repo-map',
      aspiration: 'a one-call repository map',
      rationale: '2 of 3 tool calls were exploration',
      evidence: 'add grep: 2 exploration calls before the first write',
      expectedDimension: 'iterations',
      taskHint: 'Given a nested repo, one call lists the module tree.',
    },
    {
      id: 'cheaper-retries',
      aspiration: 'retry a failing edit without re-reading the file',
      rationale: 'lessons show repeated reads',
      evidence: 'lesson: kept +0.583',
      expectedDimension: 'tokens',
      taskHint: 'Edit a file twice with one read.',
    },
    { id: 'no-evidence', aspiration: 'vague', rationale: '', evidence: '', expectedDimension: 'x' },
    { id: 'hello-file', aspiration: 'duplicate of a capability', rationale: 'r', evidence: 'e', expectedDimension: 'x' },
  ],
  weaknesses: ['explores a lot before writing'],
  uncertainties: ['whether the user prefers short reports'],
};

describe('buildDreamPrompt', () => {
  it('gives the reflection its experience, self-model, lessons and identity contract', () => {
    const { systemPrompt, userPrompt } = buildDreamPrompt(input);

    expect(systemPrompt).toBe(DREAM_SYSTEM_PROMPT);
    expect(systemPrompt).toMatch(/evidence/i);
    expect(systemPrompt).toMatch(/fail/i);
    expect(systemPrompt).toMatch(/JSON/);
    expect(userPrompt).toContain('success rate: 1.00');
    expect(userPrompt).toContain('exploration calls before first write');
    expect(userPrompt).toContain('I can: hello-file, grep-search');
    expect(userPrompt).toContain('[pursuing] old-direction');
    expect(userPrompt).toContain('add grep: kept: delta +0.583');
    expect(userPrompt).toContain('identity contract');
    expect(userPrompt).toContain('never touch the control plane');
  });
});

describe('parseDream', () => {
  it('keeps directions that have a rationale and evidence, drops the rest, caps at three', () => {
    const result = parseDream(JSON.stringify(goodDream), ['hello-file']);

    expect(result.directions.map((d) => d.id)).toEqual(['repo-map', 'cheaper-retries']);
    expect(result.weaknesses).toEqual(['explores a lot before writing']);
    expect(result.uncertainties).toEqual(['whether the user prefers short reports']);
  });

  it('drops directions whose id already exists in the self-model', () => {
    const result = parseDream(
      JSON.stringify({
        directions: [
          { id: 'old-direction', aspiration: 'again', rationale: 'r', evidence: 'e', expectedDimension: 'x' },
          { id: 'fresh-one', aspiration: 'new', rationale: 'r', evidence: 'e', expectedDimension: 'x' },
        ],
      }),
      [],
      ['old-direction']
    );

    expect(result.directions.map((d) => d.id)).toEqual(['fresh-one']);
  });

  it('caps at three directions and normalizes ids to kebab case', () => {
    const many = {
      directions: Array.from({ length: 6 }, (_, i) => ({
        id: `Direction_${i}`,
        aspiration: `a${i}`,
        rationale: 'r',
        evidence: 'e',
        expectedDimension: 'x',
      })),
    };

    const result = parseDream(JSON.stringify(many));

    expect(result.directions).toHaveLength(3);
    expect(result.directions.map((d) => d.id)).toEqual(['direction-0', 'direction-1', 'direction-2']);
  });

  it('extracts JSON from fenced prose and survives malformed output with an empty dream', () => {
    const fenced = 'Here is my reflection:\n```json\n' + JSON.stringify(goodDream) + '\n```\nThanks.';
    expect(parseDream(fenced, ['hello-file']).directions).toHaveLength(2);
    expect(parseDream('not json at all')).toEqual({ directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [], criterionProposals: [] });
    expect(parseDream('{"directions": "oops", "weaknesses": 3}')).toEqual({ directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [], criterionProposals: [] });
  });
});

describe('reflect', () => {
  it('makes exactly one call with the dream prompt and returns the parsed dream', async () => {
    const provider = new ScriptedProvider([reply(JSON.stringify(goodDream))]);

    const result = await reflect(provider, input);

    expect(result.directions.map((d) => d.id)).toEqual(['repo-map', 'cheaper-retries']);
    expect(provider.prompts).toHaveLength(1);
    expect(provider.options[0]?.systemPrompt).toBe(DREAM_SYSTEM_PROMPT);
    expect(provider.remaining).toBe(0);
  });

  it('returns an empty dream instead of throwing when the provider fails', async () => {
    const broken: LLMProvider = {
      getModel: () => 'broken',
      complete: async () => Promise.reject(new Error('GLM API 500')),
    };

    await expect(reflect(broken, input)).resolves.toEqual({ directions: [], weaknesses: [], resolvedWeaknesses: [], uncertainties: [], criterionProposals: [] });
  });
});

describe('applyDream', () => {
  it('adds new open directions and the weaknesses and uncertainties, without duplicates', () => {
    const model = applyDream(selfModel, {
      directions: parseDream(JSON.stringify(goodDream), ['hello-file']).directions.map((d) => ({ ...d })),
      weaknesses: ['explores a lot before writing', 'explores a lot before writing'],
      uncertainties: ['whether the user prefers short reports'],
    });

    expect(model.directions.map((d) => [d.id, d.status])).toEqual([
      ['old-direction', 'pursuing'],
      ['repo-map', 'open'],
      ['cheaper-retries', 'open'],
    ]);
    expect(model.weaknesses).toEqual(['explores a lot before writing']);
    expect(model.uncertainties).toEqual(['whether the user prefers short reports']);
  });
});

describe('resolved weaknesses', () => {
  it('lets a reflection retire a weakness that later evidence disproved', () => {
    const dream = parseDream(
      JSON.stringify({ directions: [], weaknesses: ['a new one'], resolvedWeaknesses: ['stale observation', 'missing one'], uncertainties: [] })
    );

    expect(dream.resolvedWeaknesses).toEqual(['stale observation', 'missing one']);

    const model = applyDream(
      { ...EMPTY_SELF_MODEL, weaknesses: ['stale observation', 'still true'] },
      dream
    );

    expect(model.weaknesses).toEqual(['still true', 'a new one']);
  });
});

describe('criterion proposals in a dream', () => {
  it('parses criterionProposals that name a dimension and a move, dropping the rest', () => {
    const dream = parseDream(
      JSON.stringify({
        directions: [],
        weaknesses: [],
        uncertainties: [],
        criterionProposals: [
          { dimension: 'authored', weight: 4, reason: 'self-authored gains are what the trace shows improving', evidence: 'lessons: +1, +1' },
          { dimension: 'unit', weight: 1, reason: 'the unit suite has been green for 20 cycles', evidence: 'curve' },
          { dimension: 'glory', weight: 5, reason: 'x', evidence: 'y' },
          { dimension: 'probes', reason: 'no move proposed', evidence: 'z' },
          { dimension: 'probes', weight: 0.5, reason: '', evidence: 'z' },
        ],
      })
    );

    expect(dream.criterionProposals).toEqual([
      { dimension: 'authored', weight: 4, reason: 'self-authored gains are what the trace shows improving', evidence: 'lessons: +1, +1' },
      { dimension: 'unit', weight: 1, reason: 'the unit suite has been green for 20 cycles', evidence: 'curve' },
    ]);
  });

  it('tells the reflection when the criterion is saturated, and how to propose the next generation', () => {
    const { userPrompt, systemPrompt } = buildDreamPrompt({ ...input, saturated: { streak: 3, generation: 1 } });

    expect(userPrompt).toMatch(/saturated for 3 consecutive cycles/);
    expect(userPrompt).toMatch(/criterionProposals/);
    expect(systemPrompt).toMatch(/at most 1 point/);
  });
});

describe('real usage in the reflection', () => {
  it("shows the world's turns when it has spoken, and counts them as evidence", () => {
    const { systemPrompt, userPrompt } = buildDreamPrompt({ ...input, world: 'Real usage — the world asked (2 served, 1 reacted, 0 well received):\n- [BAD] "x" → failure' });

    expect(userPrompt).toContain('[BAD] "x" → failure');
    expect(systemPrompt).toMatch(/real usage/);
    expect(buildDreamPrompt(input).userPrompt).not.toContain('Real usage');
  });
});
