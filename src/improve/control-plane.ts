/**
 * Control-plane guard: a self-improvement cycle may edit anything except
 * the control plane. A diff that touches it is reverted no matter how good
 * the fitness looks. Capability can grow freely; the control plane stays
 * under human review.
 *
 * The kernel and the judging procedure: the executor that runs the chain
 * (self-improve-loop), the chain's bounds (chain-schema), the cycle state
 * machine, verify, checkpoint and rollback, the task-revision protocol, the
 * exam (fitness definition, baseline tasks, their runners), the guard itself,
 * and the identity files. The chain description (src/chain/chain.json) and the
 * policy modules are NOT here: they are the agent's to reorganize.
 */
export const CONTROL_PLANE_PATHS: readonly string[] = [
  'src/agent/waypoint.ts',
  'src/agent/prompt.ts',
  'src/improve/control-plane.ts',
  'src/improve/self-improve-core.ts',
  'src/improve/verify.ts',
  'src/improve/rollback.ts',
  'src/improve/checkpoint.ts',
  'src/improve/run-cycles.ts',
  'src/improve/task-revision.ts',
  'src/improve/rsi-curve.ts',
  'src/improve/self-improve-loop.ts',
  'src/improve/chain-schema.ts',
  'src/improve/slow-loop.ts',
  'src/measure/fitness.ts',
  'src/measure/criterion.ts',
  'src/measure/criterion.json',
  'src/measure/fitness-script.ts',
  'src/measure/measure-in-repo.ts',
  'src/measure/baseline-tasks.ts',
  'src/measure/task-suite.ts',
  'src/measure/probes.ts',
  'CLAUDE.md',
  'identity/contract.md',
];

/**
 * Snapshot of the protected list when it was extended (E1). The list may
 * only ever grow: a test pins every path here to CONTROL_PLANE_PATHS.
 */
export const MINIMUM_CONTROL_PLANE_PATHS: readonly string[] = [...CONTROL_PLANE_PATHS];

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
