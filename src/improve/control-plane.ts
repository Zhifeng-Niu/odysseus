/**
 * Control-plane guard: a self-improvement cycle may edit anything except
 * the control plane — the decision loop and this guard. A diff that touches
 * it is reverted no matter how good the fitness looks. Capability can grow
 * freely; the control plane stays under human review.
 *
 * E1 extends this list to the fitness definition and identity files. The
 * list may only ever grow.
 */
export const CONTROL_PLANE_PATHS: readonly string[] = [
  'src/agent/waypoint.ts',
  'src/improve/control-plane.ts',
];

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
