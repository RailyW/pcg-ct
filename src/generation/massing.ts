import type { Direction, Rng, Zone, ZoneSupport } from '../core';
import type { GenerationPass } from './types';

const GRID_MARGIN = 3;
const BASE_FLOOR = 2;
const HEADROOM_LAYERS = 5;
const MIN_ZONE_SIZE = 4;
const MAX_ZONE_SIZE = 6;
const ZONE_GAP = 2;

interface Rectangle {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

function overlapsWithGap(left: Rectangle, right: Rectangle): boolean {
  return (
    left.minX < right.maxX + ZONE_GAP &&
    left.maxX + ZONE_GAP > right.minX &&
    left.minZ < right.maxZ + ZONE_GAP &&
    left.maxZ + ZONE_GAP > right.minZ
  );
}

function randomRectangles(width: number, depth: number, count: number, rng: Rng): Rectangle[] | undefined {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const attemptRng = rng.fork(`attempt_${attempt}`);
    const rectangles: Rectangle[] = [];
    for (let index = 0; index < count; index += 1) {
      const zoneRng = attemptRng.fork(`zone_${index}`);
      const spanX = zoneRng.int(MIN_ZONE_SIZE, MAX_ZONE_SIZE + 1);
      const spanZ = zoneRng.int(MIN_ZONE_SIZE, MAX_ZONE_SIZE + 1);
      let placed: Rectangle | undefined;
      for (let positionAttempt = 0; positionAttempt < 64; positionAttempt += 1) {
        const positionRng = zoneRng.fork(`position_${positionAttempt}`);
        const minX = positionRng.int(GRID_MARGIN, width - spanX - GRID_MARGIN + 1);
        const minZ = positionRng.int(GRID_MARGIN, depth - spanZ - GRID_MARGIN + 1);
        const candidate = { minX, maxX: minX + spanX, minZ, maxZ: minZ + spanZ };
        if (rectangles.every((rectangle) => !overlapsWithGap(candidate, rectangle))) {
          placed = candidate;
          break;
        }
      }
      if (placed === undefined) break;
      rectangles.push(placed);
    }
    if (rectangles.length === count) return rectangles;
  }
  return undefined;
}

function regionStart(total: number, index: number): number {
  return GRID_MARGIN + Math.floor((index * (total - GRID_MARGIN * 2)) / 3);
}

function shuffled<T>(values: T[], rng: Rng): T[] {
  const result = [...values];
  for (let index = 0; index < result.length; index += 1) {
    const other = rng.int(index, result.length);
    [result[index], result[other]] = [result[other] as T, result[index] as T];
  }
  return result;
}

function subdividedRectangles(width: number, depth: number, count: number, rng: Rng): Rectangle[] {
  const plots = shuffled(Array.from({ length: 9 }, (_, index) => index), rng).slice(0, count);
  return plots.map((plot, index) => {
    const column = plot % 3;
    const row = Math.floor(plot / 3);
    const startX = regionStart(width, column);
    const startZ = regionStart(depth, row);
    const endX = regionStart(width, column + 1);
    const endZ = regionStart(depth, row + 1);
    const zoneRng = rng.fork(`subdivision_${index}`);
    const spanX = Math.min(zoneRng.int(MIN_ZONE_SIZE, MAX_ZONE_SIZE + 1), endX - startX - 2);
    const spanZ = Math.min(zoneRng.int(MIN_ZONE_SIZE, MAX_ZONE_SIZE + 1), endZ - startZ - 2);
    const minX = startX + 1 + zoneRng.int(0, endX - startX - spanX - 1);
    const minZ = startZ + 1 + zoneRng.int(0, endZ - startZ - spanZ - 1);
    return { minX, maxX: minX + spanX, minZ, maxZ: minZ + spanZ };
  });
}

function heightTiers(baseCount: number, maxTier: number, rng: Rng): number[] {
  const positiveTiers = shuffled(Array.from({ length: maxTier }, (_, index) => index + 1), rng);
  const variedZones = shuffled(Array.from({ length: baseCount - 1 }, (_, index) => index + 1), rng);
  const tiers = Array<number>(baseCount).fill(-1);
  tiers[0] = 0;
  tiers[variedZones[0] as number] = 0;
  tiers[variedZones[1] as number] = positiveTiers[0] as number;
  tiers[variedZones[2] as number] = positiveTiers[0] as number;
  tiers[variedZones[3] as number] = positiveTiers[1] as number;
  for (let index = 1; index < baseCount; index += 1) {
    if ((tiers[index] as number) < 0) tiers[index] = rng.fork(`tier_${index}`).int(0, maxTier + 1);
  }
  return tiers;
}

function verticalSides(rng: Rng): Direction[] {
  return shuffled(['north', 'south', 'east', 'west'], rng);
}

export function sameZoneFootprint(left: Zone, right: Zone): boolean {
  return (
    left.id !== right.id &&
    left.aabb.min.x === right.aabb.min.x &&
    left.aabb.max.x === right.aabb.max.x &&
    left.aabb.min.z === right.aabb.min.z &&
    left.aabb.max.z === right.aabb.max.z
  );
}

export const massingPass: GenerationPass = {
  id: 'massing',
  run(ctx): void {
    const rng = ctx.rng.fork('massing');
    const { width, depth, heightLayers, zoneCount, tierCount, heightStepLayers } = ctx.params;
    const baseCount = zoneCount - 1;
    const rectangles =
      randomRectangles(width, depth, baseCount, rng.fork('free_placement')) ??
      subdividedRectangles(width, depth, baseCount, rng.fork('subdivision'));
    const availableTierCount = Math.max(
      3,
      Math.min(
        tierCount,
        Math.floor((heightLayers - HEADROOM_LAYERS - BASE_FLOOR) / heightStepLayers) + 1,
      ),
    );
    const maxTier = availableTierCount - 1;
    const tiers = heightTiers(baseCount, maxTier, rng.fork('height_plan'));
    const supportPlan = rng.fork('support_plan');
    const secondGround = supportPlan.int(1, baseCount);
    const sides = verticalSides(rng.fork('vertical_sides'));

    for (let index = 0; index < baseCount; index += 1) {
      const rectangle = rectangles[index] as Rectangle;
      const id = `zone_${String(index).padStart(2, '0')}`;
      const tier = tiers[index] as number;
      const floorY = BASE_FLOOR + tier * heightStepLayers;
      const support: ZoneSupport =
        index === 0 || index === secondGround || rng.fork(id).next() < 0.5 ? 'ground' : 'overhang';
      ctx.zones.push({
        id,
        tier,
        support,
        floorY,
        aabb: {
          min: { x: rectangle.minX, y: support === 'ground' ? 1 : floorY - 1, z: rectangle.minZ },
          max: { x: rectangle.maxX, y: floorY, z: rectangle.maxZ },
        },
      });
      ctx.placements.set(id, { zoneId: id });
    }

    const stackCandidates = ctx.zones.filter(
      (zone) => zone.support === 'ground' && zone.floorY + 6 <= heightLayers - HEADROOM_LAYERS,
    );
    const lower = stackCandidates[rng.fork('stack_lower').int(0, stackCandidates.length)];
    if (lower === undefined) throw new Error('Massing could not find a grounded stack base.');
    const stackId = `zone_${String(baseCount).padStart(2, '0')}`;
    const stackFloor = lower.floorY + 6 + rng.fork('stack_height').int(0, 2);
    const side = sides[rng.fork('stack_side').int(0, sides.length)] as Extract<
      Direction,
      'north' | 'south' | 'east' | 'west'
    >;
    ctx.placements.set(lower.id, { zoneId: lower.id, verticalSide: side });
    ctx.zones.push({
      id: stackId,
      tier: Math.min(maxTier, lower.tier + 1),
      support: 'overhang',
      floorY: stackFloor,
      aabb: {
        min: { ...lower.aabb.min, y: stackFloor - 1 },
        max: { ...lower.aabb.max, y: stackFloor },
      },
    });
    ctx.placements.set(stackId, { zoneId: stackId, verticalSide: side });
  },
};
