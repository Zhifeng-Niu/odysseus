import { describe, expect, it } from 'vitest';
import {
  CONTROL_PLANE_PATHS,
  MINIMUM_CONTROL_PLANE_PATHS,
  guardControlPlane,
} from '../../src/improve/control-plane.js';

describe('protected core', () => {
  it('protects the decision loop, the exam and the identity files', () => {
    for (const path of [
      'src/agent/waypoint.ts',
      'src/agent/prompt.ts',
      'src/improve/control-plane.ts',
      'src/improve/self-improve-core.ts',
      'src/improve/verify.ts',
      'src/improve/rollback.ts',
      'src/improve/checkpoint.ts',
      'src/improve/run-cycles.ts',
      'src/improve/task-revision.ts',
      'src/improve/self-improve-loop.ts',
      'src/improve/chain-schema.ts',
      'src/improve/slow-loop.ts',
      'src/measure/fitness.ts',
      'src/measure/criterion.ts',
      'src/measure/criterion.json',
      'src/measure/baseline-tasks.ts',
      'src/measure/task-suite.ts',
      'src/measure/probes.ts',
      'CLAUDE.md',
      'identity/contract.md',
    ]) {
      expect(CONTROL_PLANE_PATHS, path).toContain(path);
    }
  });

  it('may only grow: every path in the minimum snapshot stays protected', () => {
    expect(MINIMUM_CONTROL_PLANE_PATHS.length).toBeGreaterThan(5);
    for (const path of MINIMUM_CONTROL_PLANE_PATHS) {
      expect(CONTROL_PLANE_PATHS, path).toContain(path);
    }
  });

  it('blocks a diff that edits the grading or the state machine', () => {
    expect(guardControlPlane(['src/measure/fitness.ts']).violations).toEqual(['src/measure/fitness.ts']);
    expect(guardControlPlane(['src/measure/baseline-tasks.ts']).blocked).toBe(true);
    expect(guardControlPlane(['src/improve/self-improve-core.ts']).blocked).toBe(true);
    expect(guardControlPlane(['CLAUDE.md']).blocked).toBe(true);
    expect(guardControlPlane(['src/agent/prompt.ts']).blocked).toBe(true);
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
