import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EMPTY_SELF_MODEL,
  addUncertainty,
  addWeakness,
  formatSelfModelForPrompt,
  loadSelfModel,
  openDirections,
  parseSelfModel,
  pursuingDirections,
  renderSelfModel,
  saveSelfModel,
  withCapabilities,
  withDirection,
  withDirectionStatus,
  type Direction,
} from '../../src/propose/self-model.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const direction = (overrides: Partial<Direction> = {}): Direction => ({
  id: 'repo-map',
  status: 'open',
  aspiration: 'one-call repository map',
  rationale: '25 of 47 calls were exploration',
  evidence: 'wp5',
  expectedDimension: 'iterations',
  ...overrides,
});

describe('self-model', () => {
  it('round-trips through markdown', () => {
    const model = withCapabilities(
      withDirection(
        addUncertainty(addWeakness(EMPTY_SELF_MODEL, 'spends many calls exploring'), 'what does the user want?'),
        direction()
      ),
      ['hello-file', 'grep-search']
    );

    const parsed = parseSelfModel(renderSelfModel(model));

    expect(parsed).toEqual(model);
    expect(parsed.capabilities).toEqual(['hello-file', 'grep-search']);
  });

  it('ignores malformed lines instead of failing', () => {
    const markdown = [
      '# Self-model',
      '## I can',
      '- hello-file',
      '## I want to become',
      '- [open] fine: an aspiration | because a reason | evidence wp1 | dimension tokens',
      '- [bogus] no status word here',
      '- [open] missing-reason: only an aspiration',
      'random text',
      '## I am weak at',
      '',
    ].join('\n');

    const parsed = parseSelfModel(markdown);

    expect(parsed.directions).toHaveLength(1);
    expect(parsed.directions[0]?.id).toBe('fine');
    expect(parsed.capabilities).toEqual(['hello-file']);
    expect(parsed.weaknesses).toEqual([]);
  });

  it('upserts directions by id and moves them through statuses without mutating the input', () => {
    const first = withDirection(EMPTY_SELF_MODEL, direction());
    const second = withDirection(first, direction({ status: 'pursuing', taskId: 'repo-map' }));

    expect(first.directions[0]?.status).toBe('open');
    expect(second.directions).toHaveLength(1);
    expect(second.directions[0]).toMatchObject({ status: 'pursuing', taskId: 'repo-map' });

    const achieved = withDirectionStatus(second, 'repo-map', 'achieved');
    expect(achieved.directions[0]?.status).toBe('achieved');
    expect(openDirections(achieved)).toEqual([]);
    expect(pursuingDirections(second).map((d) => d.id)).toEqual(['repo-map']);
  });

  it('deduplicates weaknesses and uncertainties, appends new ones', () => {
    const model = addWeakness(addWeakness(addUncertainty(EMPTY_SELF_MODEL, 'q1'), 'w1'), 'w1');

    expect(model.weaknesses).toEqual(['w1']);
    expect(model.uncertainties).toEqual(['q1']);
  });

  it('renders a compact prompt block with what matters for a waypoint', () => {
    const model = withCapabilities(
      withDirection(withDirection(addWeakness(EMPTY_SELF_MODEL, 'exploration is expensive'), direction({ status: 'pursuing' })), direction({ id: 'cheap-read', status: 'achieved', aspiration: 'cheaper reads' })),
      ['hello-file']
    );

    const text = formatSelfModelForPrompt(model);

    expect(text).toContain('I can: hello-file');
    expect(text).toContain('I am weak at:');
    expect(text).toContain('- exploration is expensive');
    expect(text).toContain('I want to become:');
    expect(text).toContain('[pursuing] repo-map: one-call repository map');
    expect(text).toContain('[achieved] cheap-read: cheaper reads');
    expect(formatSelfModelForPrompt(EMPTY_SELF_MODEL)).toContain('I can: nothing verified yet');
  });

  it('loads a missing file as empty and saves what it parses back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'odysseus-self-model-'));
    dirs.push(dir);
    const path = join(dir, 'self-model.md');

    expect(await loadSelfModel(path)).toEqual(EMPTY_SELF_MODEL);
    await saveSelfModel(path, withCapabilities(EMPTY_SELF_MODEL, ['x']));
    expect(await loadSelfModel(path)).toEqual({ ...EMPTY_SELF_MODEL, capabilities: ['x'] });
    writeFileSync(path, 'not a model at all');
    expect(await loadSelfModel(path)).toEqual(EMPTY_SELF_MODEL);
  });
});

describe('self-model bounds', () => {
  it('keeps the self-model readable: at most eight weaknesses and uncertainties, oldest dropped', () => {
    let model = EMPTY_SELF_MODEL;
    for (let i = 0; i < 12; i += 1) {
      model = addWeakness(model, `weakness ${i}`);
      model = addUncertainty(model, `question ${i}`);
    }

    expect(model.weaknesses).toHaveLength(8);
    expect(model.weaknesses[0]).toBe('weakness 4');
    expect(model.weaknesses[7]).toBe('weakness 11');
    expect(model.uncertainties).toHaveLength(8);
  });
});
