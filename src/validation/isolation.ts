/**
 * The one definition of a behind-lock surface (R4-3). Both the coarse flood
 * and the voxel validator call this, so the two can never drift apart.
 *
 * A surface belongs to B(s) when it is the ground of a zone whose mission
 * stage is at least s, or when it is a walking face or port of a template
 * whose two ends are both at least s. Zone ground is the whole floor of the
 * zone, perimeter and port cells included.
 */
export interface BehindSurface {
  /** Set only for surfaces standing on a zone floor. */
  zoneId?: string;
  zoneStage?: number;
  /** Mission stages of the template ends, for template walking faces and ports. */
  fromStage?: number;
  toStage?: number;
}

export function isBehindSurface(surface: BehindSurface, stage: number): boolean {
  if (surface.zoneId !== undefined) return (surface.zoneStage ?? 0) >= stage;
  return (surface.fromStage ?? 0) >= stage && (surface.toStage ?? 0) >= stage;
}
