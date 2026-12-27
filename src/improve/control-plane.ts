/**
 * Control-plane guard: a self-improvement cycle may edit anything except the
 * judging procedure. A diff that touches it is reverted no matter how good the
 * fitness looks.
 *
 * The judging procedure is what makes a kept gain real: the verdict (measure →
 * guard → keep or revert, in self-improve-core and run-cycles), the curve, the
 * verification layers, the frozen-task protocol and the criterion's slow loop,
 * the window the guard looks at (checkpoint) and what revert means (rollback),
 * the exam (fitness definition, baseline tasks, their runners), the guard
 * itself, and the two ownership files: who it is for, and the constraints.
 *
 * Everything else is the agent's — since 2026-12-25 including its core: the
 * waypoint, the prompt, the loop's orchestration and the chain's bounds. Seen
 * live: three of its own directions needed those and were refused. The verdict
 * does not depend on them: run-cycles measures, guards and keeps on its own.
 * The boundary is the human's to draw between versions; within a version it
 * only grows, because the guard itself is protected.
 */
export const MINIMUM_CONTROL_PLANE_PATHS: readonly string[] = [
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
  // The unit dimension runs the tree's own test command; its definition is the judge's.
  'package.json',
  'vitest.config.ts',
  'CLAUDE.md',
  'identity/contract.md',
];

/** What a cycle may not edit: the judging procedure plus whatever the human adds between versions. */
export const CONTROL_PLANE_PATHS: readonly string[] = [...MINIMUM_CONTROL_PLANE_PATHS];

export interface ControlPlaneVerdict {
  readonly blocked: boolean;
  readonly violations: readonly string[];
}

export function guardControlPlane(changedFiles: readonly string[]): ControlPlaneVerdict {
  const violations = changedFiles.filter((file) =>
    CONTROL_PLANE_PATHS.some(
      (guarded) => file === guarded || file.startsWith(`${guarded.replace(/\.tsx?$/, '')}.`)
    )
  );
  return { blocked: violations.length > 0, violations };
}
