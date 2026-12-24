import { describe, expect, it } from 'vitest';
import {
  formatExperienceForPrompt,
  summarizeExperience,
} from '../../src/propose/experience.js';
import type { TraceEvent, TraceEventInput } from '../../src/trace/events.js';
import type { CurveEntry } from '../../src/improve/rsi-curve.js';

let clock = 0;
const ev = (event: TraceEventInput): TraceEvent => ({ ts: `t${(clock += 1)}`, ...event });

const read = (tool: string, args = '{}') => ev({ type: 'tool-call', tool, args });
const write = (path: string) => ev({ type: 'tool-call', tool: 'file-write', args: JSON.stringify({ path }) });
const result = (tool: string) => ev({ type: 'tool-result', tool, ok: true, summary: 'ok' });
const says = (input: number, output: number) => ev({ type: 'assistant', content: '', toolCalls: 1, usage: { inputTokens: input, outputTokens: output } });

const trace: TraceEvent[] = [
  ev({ type: 'waypoint-start', goal: 'add grep' }),
  says(100, 10), read('bash'), result('bash'),
  says(100, 10), read('file-read'), result('file-read'),
  says(100, 10), read('grep'), result('grep'),
  says(100, 10), write('src/tools/grep.ts'), result('file-write'),
  says(100, 10), write('tests/unit/grep.test.ts'), result('file-write'),
  says(100, 10), read('bash'), result('bash'),
  ev({ type: 'waypoint-end', outcome: 'success', iterations: 6 }),
  ev({ type: 'waypoint-start', goal: 'add undo' }),
  says(500, 50), read('file-read'), result('file-read'),
  says(500, 50), read('file-read'), result('file-read'),
  ev({ type: 'waypoint-end', outcome: 'failure', iterations: 2, reason: 'max iterations (60) reached without DONE' }),
  ev({ type: 'waypoint-start', goal: 'add patch' }),
  says(200, 20), read('glob'), result('glob'),
  ev({ type: 'waypoint-end', outcome: 'failure', iterations: 1, reason: 'max iterations (60) reached without DONE' }),
];

describe('summarizeExperience', () => {
  it('turns a trace into per-waypoint experience with tool histograms and exploration cost', () => {
    const summary = summarizeExperience(trace);

    expect(summary.waypoints).toHaveLength(3);
    const [grep, undo, patch] = summary.waypoints;
    expect(grep).toMatchObject({
      goal: 'add grep',
      outcome: 'success',
      iterations: 6,
      toolCalls: 6,
      filesTouched: 2,
      explorationCalls: 3,
      tokens: { input: 600, output: 60 },
    });
    expect(grep?.toolHistogram).toEqual({ bash: 2, 'file-read': 1, grep: 1, 'file-write': 2 });
    expect(undo).toMatchObject({ outcome: 'failure', toolCalls: 2, explorationCalls: 2, filesTouched: 0 });
    expect(undo?.failureClass).toBe('max iterations');
    expect(patch?.failureClass).toBe('max iterations');
  });

  it('aggregates totals, failure classes and averages', () => {
    const summary = summarizeExperience(trace);

    expect(summary.totals).toEqual({ waypoints: 3, succeeded: 1, failed: 2, abandoned: 0 });
    expect(summary.recentSuccessRate).toBeCloseTo(1 / 3, 5);
    expect(summary.topFailureClasses).toEqual([{ reason: 'max iterations', count: 2 }]);
    expect(summary.avgIterations).toBeCloseTo(3, 5);
    expect(summary.avgExplorationCalls).toBeCloseTo(2, 5);
    expect(summary.toolHistogram['file-read']).toBe(3);
  });

  it('counts kept gains from the curve and keeps only the most recent waypoints', () => {
    const curve: CurveEntry[] = [
      { ts: 'a', proposal: 'x', verdict: 'improved', fitnessBefore: 1, delta: 1 },
      { ts: 'b', proposal: 'y', verdict: 'failure', fitnessBefore: 2 },
    ];

    const summary = summarizeExperience(trace, curve, { recent: 2 });

    expect(summary.keptGains).toBe(1);
    expect(summary.waypoints.map((waypoint) => waypoint.goal)).toEqual(['add undo', 'add patch']);
  });

  it('classifies failure reasons into a small vocabulary', () => {
    const reasons = [
      'max iterations (60) reached without DONE',
      'token budget exceeded: used 9 of 5',
      'artifact mismatch: missing x',
      'no progress: nothing was mutated',
      'GLM API 500: down',
      'something else entirely',
    ];
    const events = reasons.flatMap((reason, i) => [
      ev({ type: 'waypoint-start', goal: `g${i}` }),
      ev({ type: 'waypoint-end', outcome: 'failure', iterations: 1, reason }),
    ]);

    const classes = summarizeExperience(events).waypoints.map((waypoint) => waypoint.failureClass);

    expect(classes).toEqual([
      'max iterations',
      'token budget',
      'artifact mismatch',
      'no progress',
      'provider error',
      'something else entirely',
    ]);
  });

  it('is empty on an empty trace', () => {
    const summary = summarizeExperience([]);

    expect(summary.waypoints).toEqual([]);
    expect(summary.totals).toEqual({ waypoints: 0, succeeded: 0, failed: 0, abandoned: 0 });
    expect(summary.recentSuccessRate).toBe(0);
    expect(formatExperienceForPrompt(summary)).toContain('no waypoints yet');
  });

  it('renders a compact prompt block with the numbers a reflection needs', () => {
    const text = formatExperienceForPrompt(summarizeExperience(trace));

    expect(text).toContain('waypoints: 3');
    expect(text).toContain('success rate: 0.33');
    expect(text).toContain('max iterations');
    expect(text).toContain('exploration calls before first write: avg 2.0');
    expect(text).toContain('add grep: success, 6 iterations, 6 tool calls, 3 exploration, 2 files');
  });
});

describe('information flow', () => {
  const flowTrace: TraceEvent[] = [
    ev({ type: 'waypoint-start', goal: 'big read' }),
    says(100, 10), ev({ type: 'tool-call', tool: 'file-read', args: JSON.stringify({ path: 'a.ts' }) }), ev({ type: 'tool-result', tool: 'file-read', ok: true, summary: 'x'.repeat(3000) }),
    says(100, 10), ev({ type: 'tool-call', tool: 'file-read', args: JSON.stringify({ path: 'a.ts' }) }), ev({ type: 'tool-result', tool: 'file-read', ok: true, summary: 'x'.repeat(3000) }),
    says(100, 10), ev({ type: 'tool-call', tool: 'file-read', args: JSON.stringify({ path: 'b.ts' }) }), ev({ type: 'tool-result', tool: 'file-read', ok: true, summary: 'y'.repeat(1000) }),
    ev({ type: 'compacted', beforeChars: 7000, afterChars: 3000 }),
    says(100, 10), write('out.ts'), result('file-write'),
    ev({ type: 'waypoint-end', outcome: 'success', iterations: 4 }),
  ];

  it('measures what was read, what was elided before it could be used, and what was read again', () => {
    const [waypoint] = summarizeExperience(flowTrace).waypoints;

    expect(waypoint).toMatchObject({ bytesRead: 7002, elidedChars: 4000, rereads: 1, lostBeforeUse: expect.closeTo(4000 / 7002, 5) });
  });

  it('summarises the flow and puts it in front of the reflection', () => {
    const summary = summarizeExperience(flowTrace);

    expect(summary.avgElidedRatio).toBeCloseTo(4000 / 7002, 5);
    expect(summary.avgRereads).toBe(1);
    const text = formatExperienceForPrompt(summary);
    expect(text).toContain('context: elided before use avg 57%');
    expect(text).toContain('rereads avg 1.0');
  });

  it('reports zero loss when nothing was compacted', () => {
    const [waypoint] = summarizeExperience(trace).waypoints;
    expect(waypoint).toMatchObject({ bytesRead: 12, elidedChars: 0, rereads: 0, lostBeforeUse: 0 });
  });
});
