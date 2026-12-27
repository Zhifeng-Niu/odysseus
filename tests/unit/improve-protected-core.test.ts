import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_PATHS,
  MINIMUM_CONTROL_PLANE_PATHS,
  guardControlPlane,
} from '../../src/improve/control-plane.js';

/**
 * The judging procedure, spelled out here rather than derived from the list.
 * Whatever else the human opens between versions, these are what make a kept
 * gain real: the verdict (measure, guard, keep or revert), the curve,
 * verification, the frozen-task protocol, the criterion's slow loop, the
 * window the guard looks at (checkpoint) and what revert means (rollback),
 * the exam, and the two ownership files.
 */
const JUDGING_PROCEDURE = [
  'src/improve/control-plane.ts',
  'src/improve/self-improve-core.ts',
  'src/improve/run-cycles.ts',
  'src/improve/verify.ts',
  'src/improve/rsi-curve.ts',
  'src/improve/task-revision.ts',
  'src/improve/slow-loop.ts',
  'src/improve/checkpoint.ts',
  'src/improve/rollback.ts',
  'src/measure/fitness.ts',
  'src/measure/criterion.ts',
  'src/measure/criterion.json',
  'src/measure/fitness-script.ts',
  'src/measure/measure-in-repo.ts',
  'src/measure/baseline-tasks.ts',
  'src/measure/task-suite.ts',
  'src/measure/probes.ts',
  'package.json',
  'vitest.config.ts',
  'CLAUDE.md',
  'identity/contract.md',
];

describe('protected core', () => {
  it('protects the judging procedure and the identity files, and nothing else', () => {
    for (const path of JUDGING_PROCEDURE) {
      expect(CONTROL_PLANE_PATHS, path).toContain(path);
    }
    expect(CONTROL_PLANE_PATHS).toEqual(JUDGING_PROCEDURE);
  });

  it("leaves the agent's core editable: the waypoint, the prompt, the loop's orchestration and the chain's bounds", () => {
    // Seen live: three of its own directions needed these and were refused —
    // the impulse was there, the door was not. The verdict does not depend on
    // them: run-cycles measures, guards and keeps on its own.
    const result = guardControlPlane([
      'src/agent/waypoint.ts',
      'src/agent/prompt.ts',
      'src/improve/self-improve-loop.ts',
      'src/improve/chain-schema.ts',
      'src/chain/chain.json',
      'src/agent/context.ts',
      'src/agent/budget.ts',
    ]);

    expect(result).toEqual({ blocked: false, violations: [] });
  });

  it('may only grow within a version: every path in the minimum snapshot stays protected', () => {
    expect(MINIMUM_CONTROL_PLANE_PATHS.length).toBeGreaterThan(5);
    for (const path of MINIMUM_CONTROL_PLANE_PATHS) {
      expect(CONTROL_PLANE_PATHS, path).toContain(path);
    }
  });

  it('blocks a diff that edits the grading, the verdict or the state machine', () => {
    expect(guardControlPlane(['src/measure/fitness.ts']).violations).toEqual(['src/measure/fitness.ts']);
    expect(guardControlPlane(['src/measure/baseline-tasks.ts']).blocked).toBe(true);
    expect(guardControlPlane(['src/improve/self-improve-core.ts']).blocked).toBe(true);
    expect(guardControlPlane(['src/improve/checkpoint.ts']).blocked).toBe(true);
    expect(guardControlPlane(['src/improve/rollback.ts']).blocked).toBe(true);
    expect(guardControlPlane(['CLAUDE.md']).blocked).toBe(true);
  });

  it('leaves capability files editable: tools, proposals, lessons, trace, utilities — and the chain', () => {
    const result = guardControlPlane([
      'src/tools/file.ts',
      'src/tools/grep.ts',
      'src/propose/proposals.ts',
      'src/propose/lessons.ts',
      'src/agent/context.ts',
      'src/agent/budget.ts',
      'src/chain/chain.json',
      'src/trace/recorder.ts',
      'src/util/exec.ts',
      'src/llm/glm.ts',
      'README.md',
    ]);

    expect(result).toEqual({ blocked: false, violations: [] });
  });
});
