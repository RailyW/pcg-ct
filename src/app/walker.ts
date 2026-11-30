import {
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  Raycaster,
  Triangle,
  Vector3,
} from 'three';
import { Capsule } from 'three/addons/math/Capsule.js';
import { Octree } from 'three/addons/math/Octree.js';
import { canOpenShortcut as canOpenShortcutCell, cellCenterToWorld, decodeVoxels, gridToWorld, isKeyPickupCell } from '../core';
import type { Connector, DioramaLayout, GridPoint, VoxelGrid, VoxelKind, WorldPoint } from '../core';
import { meshDataToGeometry } from '../export';
import { verticalEndpoints } from '../meshing';
import type { MeshData } from '../meshing';
import { CollisionWorld, type DoorGroupState } from './collision-world';
import type { DioramaPreview } from './preview';

export interface MovementInput {
  direction: Vector3;
  jump: boolean;
}

export interface WalkerState {
  active: boolean;
  feet: WorldPoint;
  eye: WorldPoint;
  cameraPosition: WorldPoint;
  cameraForward: WorldPoint;
  yaw: number;
  pitch: number;
  pointerLocked: boolean;
  onFloor: boolean;
  climbing: boolean;
  respawns: number;
  collisionTriangles: number;
  inventory: string[];
}

export type WalkLookMode = 'pointer' | 'drag';

export const DEFAULT_JUMP_HEIGHT = 1.25;

const CLIMB_TUNING = Object.freeze({
  /** Existing controller contract: two metres per second along the ladder. */
  speed: 2,
  /** 0.3 s prevents immediate reattachment after a successful dismount. */
  dismountCooldown: 0.3,
  /** 0.2 s separates a Space detach from the next grab. */
  detachCooldown: 0.2,
  /** 1.5 s bounds automatic lip clearance before ordinary gravity resumes. */
  dismountTimeout: 1.5,
  /** 0.12 m is the horizontal arrival tolerance; arrival never teleports the capsule. */
  arrivalTolerance: 0.12,
  /** 0.1 m vertical tolerance matches the existing floor-contact tolerance. */
  verticalTolerance: 0.1,
  /** 0.02 m lifts the feet just above the lip before horizontal collision movement. */
  lipClearance: 0.02,
  /** The input must point at least 60 degrees toward the climbing face. */
  attachmentDot: 0.5,
  /** Climb volume padding = radius + 0.1 m from the capsule contract. */
  volumePadding: 0.1,
});
const COYOTE_TIME = 0.1;
const JUMP_BUFFER = 0.1;
const SAFE_GROUND_TIME = 0.2;
const FLOOR_NORMAL_Y = Math.cos(50 * Math.PI / 180);
const SAFE_FLOOR_NORMAL_Y = 0.9;
const MAX_COLLISION_ITERATIONS = 4;

interface ClimbCell {
  source: GridPoint;
  center: Vector3;
  min: Vector3;
  max: Vector3;
}

interface ClimbRoute {
  cells: ClimbCell[];
  lowerHeight: number;
  upperHeight: number;
  upperTarget: Vector3 | undefined;
  lowerFacing: Vector3;
  upperFacing: Vector3;
}

interface Contact {
  normal: Vector3;
  depth: number;
}

interface CollisionResult {
  contacts: Contact[];
  safeFloor: boolean;
}

/** Capsule physics against exactly the MeshData exported as Collision-colonly. */
export class CapsuleController {
  public readonly capsule: Capsule;
  public readonly onFloorChanged: (() => void) | undefined;
  private readonly collisionObject: Mesh;
  private triangles: Triangle[] = [];
  private trianglesVersion = -1;
  private readonly collisionWorld: CollisionWorld;
  private readonly triangleTester = new Octree();
  private readonly velocity = new Vector3();
  private readonly lastSafePoint = new Vector3();
  private readonly climbRoutes: ClimbRoute[] = [];
  private readonly voxels: VoxelGrid;
  private readonly gravity: number;
  private readonly speed: number;
  private readonly jumpSpeed: number;
  private readonly fallHeight: number;
  private onFloor = false;
  private respawnCount = 0;
  private safeGroundTime = 0;
  private coyoteRemaining = 0;
  private jumpBufferRemaining = 0;
  private jumpHeld = false;
  private climbRoute: ClimbRoute | undefined;
  private readonly climbUpDirection = new Vector3();
  private climbDismounting = false;
  private climbDismountTime = 0;
  private climbCooldown = 0;
  private climbDetaching = false;

  public constructor(
    private readonly layout: DioramaLayout,
    collision: MeshData | CollisionWorld,
    options: { gravity?: number; speed?: number; jumpHeight?: number } = {},
  ) {
    const agent = layout.agent;
    this.voxels = decodeVoxels(layout.voxels, layout.dims);
    this.gravity = options.gravity ?? agent.gravity;
    this.speed = options.speed ?? agent.moveSpeed;
    this.jumpSpeed = Math.sqrt(2 * this.gravity * (options.jumpHeight ?? agent.jumpHeight));
    this.collisionWorld = collision instanceof CollisionWorld
      ? collision
      : CollisionWorld.fromMesh(layout, collision);
    this.collisionObject = new Mesh(
      meshDataToGeometry(this.collisionWorld.raycastMesh),
      new MeshBasicMaterial({ side: DoubleSide }),
    );
    this.collisionObject.updateMatrixWorld(true);
    // Greedy quads can span several Octree leaves. The blockouts are small enough that a
    // flat triangle list is fast and keeps every exported triangle in the collision set.
    let lowestSolidTop = Number.POSITIVE_INFINITY;
    for (const triangle of this.collisionWorld.enabledTriangles()) {
      if (triangle.getNormal(new Vector3()).y >= SAFE_FLOOR_NORMAL_Y) {
        lowestSolidTop = Math.min(
          lowestSolidTop,
          triangle.a.y,
          triangle.b.y,
          triangle.c.y,
        );
      }
    }
    this.refreshTriangles();
    this.fallHeight = Number.isFinite(lowestSolidTop)
      ? lowestSolidTop - 3
      : -3 * layout.units.layerHeight;
    const radius = agent.radius;
    this.capsule = new Capsule(new Vector3(0, radius, 0), new Vector3(0, agent.height - radius, 0), radius);
    this.buildClimbRoutes();
  }

  public spawn(feet: Vector3): void {
    this.lastSafePoint.copy(feet);
    this.place(feet);
    this.respawnCount = 0;
    this.jumpHeld = false;
  }

  public update(deltaSeconds: number, input: MovementInput): void {
    this.refreshTriangles();
    const delta = Math.min(Math.max(deltaSeconds, 0), 0.1);
    const steps = Math.max(1, Math.ceil(delta / (1 / 120)));
    const step = delta / steps;
    const jumpPressed = input.jump && !this.jumpHeld;
    this.jumpHeld = input.jump;
    if (jumpPressed) this.jumpBufferRemaining = JUMP_BUFFER;
    for (let index = 0; index < steps; index += 1) this.step(step, input, jumpPressed && index === 0);
    if (this.feet.y < this.fallHeight) {
      this.respawnCount += 1;
      this.place(this.lastSafePoint);
    }
  }

  public get feet(): Vector3 {
    return this.capsule.start.clone().add(new Vector3(0, -this.capsule.radius, 0));
  }

  public get eye(): Vector3 {
    return this.capsule.end.clone().add(new Vector3(0, 0.12, 0));
  }

  public get grounded(): boolean {
    return this.onFloor;
  }

  public get climbing(): boolean {
    return this.climbRoute !== undefined;
  }

  public get respawns(): number {
    return this.respawnCount;
  }

  public get collisionTriangles(): number {
    return this.triangles.length;
  }

  public get doorStates(): DoorGroupState[] {
    return this.collisionWorld.doorStates();
  }

  private refreshTriangles(): void {
    if (this.trianglesVersion === this.collisionWorld.version) return;
    this.triangles = this.collisionWorld.enabledTriangles();
    this.trianglesVersion = this.collisionWorld.version;
  }

  public surfaceHeight(x: number, z: number, referenceY?: number): number | undefined {
    const origin = new Vector3(
      x,
      referenceY === undefined
        ? (this.layout.dims.y + 4) * this.layout.units.layerHeight
        : referenceY + this.layout.units.layerHeight,
      z,
    );
    const ray = new Raycaster(origin, new Vector3(0, -1, 0));
    const hits = ray.intersectObject(this.collisionObject, false);
    if (referenceY === undefined) return hits[0]?.point.y;
    return hits.find((hit) =>
      Math.abs(hit.point.y - referenceY) <= this.layout.units.layerHeight + 1e-6
    )?.point.y;
  }

  public dispose(): void {
    this.collisionObject.geometry.dispose();
    const materials = Array.isArray(this.collisionObject.material)
      ? this.collisionObject.material
      : [this.collisionObject.material];
    for (const material of materials) material.dispose();
  }

  private buildClimbRoutes(): void {
    const expansion = this.layout.agent.radius + CLIMB_TUNING.volumePadding;
    for (const connector of this.layout.connectors) {
      const endpoints = verticalEndpoints(connector);
      if (endpoints === undefined) continue;
      const cells = connector.cells.map((source): ClimbCell => {
        const center = cellCenterToWorld(source, this.layout.units);
        const min = gridToWorld(source, this.layout.units);
        const max = gridToWorld(
          { x: source.x + 1, y: source.y + 1, z: source.z + 1 },
          this.layout.units,
        );
        return {
          source,
          center: new Vector3(center.x, center.y, center.z),
          min: new Vector3(min.x - expansion, min.y, min.z - expansion),
          max: new Vector3(max.x + expansion, max.y, max.z + expansion),
        };
      });
      const fromZone = this.layout.zones.find((zone) => zone.id === connector.from);
      const toZone = this.layout.zones.find((zone) => zone.id === connector.to);
      const lowerZone = fromZone !== undefined && toZone !== undefined
        ? (fromZone.floorY <= toZone.floorY ? fromZone : toZone)
        : undefined;
      const upperZone = fromZone !== undefined && toZone !== undefined
        ? (fromZone.floorY > toZone.floorY ? fromZone : toZone)
        : undefined;
      const facing = (endpoint: GridPoint, zone: typeof lowerZone): Vector3 => {
        const center = cellCenterToWorld(endpoint, this.layout.units);
        if (zone === undefined) return new Vector3();
        const direction = new Vector3(
          center.x - ((zone.aabb.min.x + zone.aabb.max.x) / 2) * this.layout.units.cellSize,
          0,
          center.z - ((zone.aabb.min.z + zone.aabb.max.z) / 2) * this.layout.units.cellSize,
        );
        return direction.lengthSq() > 1e-10 ? direction.normalize() : direction;
      };
      this.climbRoutes.push({
        cells,
        lowerHeight: endpoints.lower.y * this.layout.units.layerHeight,
        upperHeight: endpoints.upper.y * this.layout.units.layerHeight,
        upperTarget: this.landingTarget(endpoints.upper, connector),
        lowerFacing: facing(endpoints.lower, lowerZone),
        upperFacing: facing(endpoints.upper, upperZone).negate(),
      });
    }
  }

  private landingTarget(endpoint: GridPoint, connector: Connector): Vector3 | undefined {
    // The top connector cell is itself climbable, so the standable exit is an
    // empty neighbour above solid support — either level with the top cell or,
    // for stepped exits, one layer higher. Door and wall voxels are not standable.
    for (const dy of [1, 0]) {
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const cell = { x: endpoint.x + dx, y: endpoint.y + dy, z: endpoint.z + dz };
        if (
          cell.x < 0 || cell.z < 0 || cell.y <= 0 ||
          cell.x >= this.layout.dims.x || cell.z >= this.layout.dims.z ||
          cell.y + 1 >= this.layout.dims.y
        ) continue;
        const kind = this.voxels.get(cell);
        if (kind !== 'empty' && kind !== 'door') continue;
        const belongsToEndpoint = this.layout.zones.some((zone) =>
          (zone.id === connector.from || zone.id === connector.to) && cell.y === zone.floorY &&
          cell.x >= zone.aabb.min.x && cell.x < zone.aabb.max.x &&
          cell.z >= zone.aabb.min.z && cell.z < zone.aabb.max.z);
        const belongsToConnection = this.layout.connectors.some((candidate) =>
          candidate.edgeId === connector.edgeId && candidate.cells.some((owned) => {
            const standing = candidate.kind === 'ladder' || candidate.kind === 'shaft' || candidate.kind === 'drop'
              ? owned
              : { ...owned, y: owned.y + 1 };
            return standing.x === cell.x && standing.y === cell.y && standing.z === cell.z;
          }));
        if (!belongsToEndpoint && !belongsToConnection) continue;
        if (!isSupportVoxel(this.voxels.get({ x: cell.x, y: cell.y - 1, z: cell.z }))) continue;
        if (isSupportVoxel(this.voxels.get({ x: cell.x, y: cell.y + 1, z: cell.z }))) continue;
        return markerFeetPosition(cell, this.layout);
      }
    }
    return undefined;
  }

  private place(feet: Vector3): void {
    const lift = 0.025;
    this.capsule.start.set(feet.x, feet.y + this.capsule.radius + lift, feet.z);
    this.capsule.end.set(feet.x, feet.y + this.layout.agent.height - this.capsule.radius + lift, feet.z);
    this.velocity.set(0, 0, 0);
    this.onFloor = false;
    this.safeGroundTime = 0;
    this.coyoteRemaining = 0;
    this.jumpBufferRemaining = 0;
    this.climbRoute = undefined;
    this.climbDismounting = false;
    this.climbDismountTime = 0;
    this.climbCooldown = 0;
    this.climbDetaching = false;
  }

  private capsuleCollision(stepStart: Capsule): CollisionResult {
    const contacts: Contact[] = [];
    let totalDepth = 0;
    for (let iteration = 0; iteration < MAX_COLLISION_ITERATIONS; iteration += 1) {
      let deepest: Contact | undefined;
      for (const triangle of this.triangles) {
        const result = this.triangleTester.triangleCapsuleIntersect(this.capsule, triangle) as Contact | false;
        if (result === false) continue;
        contacts.push({ normal: result.normal.clone(), depth: result.depth });
        if (deepest === undefined || result.depth > deepest.depth) {
          deepest = { normal: result.normal.clone(), depth: result.depth };
        }
      }
      if (deepest === undefined || deepest.depth <= 1e-10) break;
      totalDepth += deepest.depth;
      if (totalDepth > this.capsule.radius) {
        this.capsule.copy(stepStart);
        this.velocity.set(0, 0, 0);
        break;
      }
      this.capsule.translate(deepest.normal.multiplyScalar(deepest.depth));
    }
    return {
      contacts,
      safeFloor: contacts.some((contact) => contact.normal.y >= SAFE_FLOOR_NORMAL_Y),
    };
  }

  private moveAndCollide(delta: number, stepStart: Capsule): CollisionResult {
    this.capsule.translate(this.velocity.clone().multiplyScalar(delta));
    const collision = this.capsuleCollision(stepStart);
    this.onFloor = collision.contacts.some((contact) => contact.normal.y >= FLOOR_NORMAL_Y);
    for (const contact of collision.contacts) {
      if (contact.normal.y >= FLOOR_NORMAL_Y) {
        if (this.velocity.y < 0) this.velocity.y = 0;
        continue;
      }
      // Walls slide horizontal velocity but never cancel a floor contact or boost a jump.
      const wallNormal = contact.normal.clone();
      wallNormal.y = 0;
      if (contact.normal.y < 0 || wallNormal.lengthSq() <= 1e-10) {
        const intoSurface = contact.normal.dot(this.velocity);
        if (intoSurface < 0) this.velocity.addScaledVector(contact.normal, -intoSurface);
      } else {
        wallNormal.normalize();
        const intoSurface = wallNormal.dot(this.velocity);
        if (intoSurface < 0) this.velocity.addScaledVector(wallNormal, -intoSurface);
      }
    }
    return collision;
  }

  private updateSafePoint(delta: number, collision: CollisionResult): void {
    if (!this.climbing && this.onFloor && collision.safeFloor) {
      this.safeGroundTime += delta;
      if (this.safeGroundTime > SAFE_GROUND_TIME) this.lastSafePoint.copy(this.feet);
    } else {
      this.safeGroundTime = 0;
    }
  }

  private enterClimb(route: ClimbRoute, direction: Vector3): void {
    this.climbRoute = route;
    this.climbDismounting = false;
    this.climbDismountTime = 0;
    this.climbDetaching = false;
    this.onFloor = false;
    this.climbUpDirection.copy(direction).normalize();
    const nearUpper = this.feet.y > (route.lowerHeight + route.upperHeight) / 2;
    if (nearUpper && route.upperTarget !== undefined) {
      const towardLanding = route.upperTarget.clone().sub(this.feet);
      towardLanding.y = 0;
      if (towardLanding.lengthSq() > 1e-10 && direction.dot(towardLanding.normalize()) > 0) {
        // S at the upper landing points away from the ladder and therefore means down.
        this.climbUpDirection.negate();
      }
    }
  }

  private findClimbRoute(direction: Vector3): ClimbRoute | undefined {
    if (direction.lengthSq() <= 1e-10) return undefined;
    const feet = this.feet;
    const head = this.capsule.end.y + this.capsule.radius;
    let best: { route: ClimbRoute; distance: number } | undefined;
    for (const route of this.climbRoutes) {
      for (const cell of route.cells) {
        const position = this.capsule.start;
        if (
          position.x < cell.min.x || position.x > cell.max.x ||
          position.z < cell.min.z || position.z > cell.max.z ||
          head < cell.min.y || feet.y > cell.max.y
        ) continue;
        const toCenter = cell.center.clone().sub(position);
        toCenter.y = 0;
        const distance = toCenter.length();
        const insideCell =
          position.x >= cell.source.x * this.layout.units.cellSize &&
          position.x <= (cell.source.x + 1) * this.layout.units.cellSize &&
          position.z >= cell.source.z * this.layout.units.cellSize &&
          position.z <= (cell.source.z + 1) * this.layout.units.cellSize;
        const nearUpper = feet.y > (route.lowerHeight + route.upperHeight) / 2;
        if (!insideCell) continue;
        const ladderFacing = nearUpper ? route.upperFacing : route.lowerFacing;
        if (direction.dot(ladderFacing) <= CLIMB_TUNING.attachmentDot) continue;
        if (best === undefined || distance < best.distance) best = { route, distance };
      }
    }
    return best?.route;
  }

  private exitClimb(): void {
    this.climbRoute = undefined;
    this.climbDismounting = false;
    this.climbDismountTime = 0;
  }

  private normalStep(delta: number, direction: Vector3): CollisionResult {
    const stepStart = this.capsule.clone();
    const detaching = this.climbDetaching && this.climbCooldown > 0;
    this.velocity.x = detaching ? -this.climbUpDirection.x * CLIMB_TUNING.speed : direction.x * this.speed;
    this.velocity.z = detaching ? -this.climbUpDirection.z * CLIMB_TUNING.speed : direction.z * this.speed;
    this.coyoteRemaining = this.onFloor ? COYOTE_TIME : Math.max(0, this.coyoteRemaining - delta);
    if (this.jumpBufferRemaining > 0 && (this.onFloor || this.coyoteRemaining > 0)) {
      this.velocity.y = this.jumpSpeed;
      this.onFloor = false;
      this.coyoteRemaining = 0;
      this.jumpBufferRemaining = 0;
      this.safeGroundTime = 0;
    } else if (this.onFloor && this.velocity.y < 0) {
      this.velocity.y = -0.5;
    }
    this.velocity.y -= this.gravity * delta;
    return this.moveAndCollide(delta, stepStart);
  }

  private climbingStep(
    delta: number,
    direction: Vector3,
    jumpPressed: boolean,
  ): CollisionResult {
    const route = this.climbRoute as ClimbRoute;
    const stepStart = this.capsule.clone();
    if (jumpPressed) {
      this.velocity.copy(this.climbUpDirection).multiplyScalar(-CLIMB_TUNING.speed);
      this.velocity.y = -this.gravity * delta;
      this.exitClimb();
      this.climbCooldown = CLIMB_TUNING.detachCooldown;
      this.climbDetaching = true;
      this.jumpBufferRemaining = 0;
      return this.moveAndCollide(delta, stepStart);
    }

    if (this.climbDismounting) {
      const landing = route.upperTarget;
      const toTarget = landing?.clone().sub(this.feet) ?? new Vector3();
      toTarget.y = 0;
      const targetDistance = toTarget.length();
      if (targetDistance > 1e-10) {
        const approachSpeed = Math.min(CLIMB_TUNING.speed, targetDistance / delta);
        toTarget.multiplyScalar(approachSpeed / targetDistance);
      }
      this.climbDismountTime += delta;
      const holdHeight = Math.max(route.upperHeight, landing?.y ?? route.upperHeight) + CLIMB_TUNING.lipClearance;
      const needsLift = landing !== undefined && this.feet.y < holdHeight - 0.01;
      if (
        landing !== undefined && !needsLift && targetDistance <= CLIMB_TUNING.arrivalTolerance &&
        Math.abs(this.feet.y - landing.y) <= CLIMB_TUNING.verticalTolerance
      ) {
        this.climbCooldown = CLIMB_TUNING.dismountCooldown;
        this.exitClimb();
        return this.normalStep(delta, direction);
      }
      const holding = landing !== undefined && this.climbDismountTime < CLIMB_TUNING.dismountTimeout &&
        (needsLift || targetDistance > CLIMB_TUNING.arrivalTolerance);
      if (holding && needsLift) {
        // Clear the lip vertically before translating: sliding sideways into a
        // step's side face wedges the capsule and sends it back down the shaft.
        this.velocity.x = 0;
        this.velocity.z = 0;
        this.velocity.y = Math.min(CLIMB_TUNING.speed, (holdHeight - this.feet.y) / delta);
      } else if (holding) {
        this.velocity.x = toTarget.x;
        this.velocity.z = toTarget.z;
        this.velocity.y = 0;
      } else {
        this.velocity.x = toTarget.x;
        this.velocity.z = toTarget.z;
        this.velocity.y = Math.min(0, this.velocity.y) - this.gravity * delta;
      }
      const collision = this.moveAndCollide(delta, stepStart);
      if (this.onFloor && this.feet.y >= route.upperHeight - CLIMB_TUNING.verticalTolerance) {
        this.climbCooldown = CLIMB_TUNING.dismountCooldown;
        this.exitClimb();
      }
      return collision;
    }

    const inputAmount = direction.dot(this.climbUpDirection);
    const vertical = inputAmount > 0.1 ? 1 : inputAmount < -0.1 ? -1 : 0;
    if (
      this.feet.y <= route.lowerHeight + 1e-4 &&
      (vertical < 0 || (vertical === 0 && this.onFloor))
    ) {
      this.climbCooldown = CLIMB_TUNING.dismountCooldown;
      this.exitClimb();
      return this.normalStep(delta, direction);
    }
    if (this.feet.y > route.upperHeight && vertical > 0) {
      this.climbDismounting = true;
      return this.climbingStep(delta, direction, false);
    }

    this.velocity.x = 0;
    this.velocity.z = 0;
    this.velocity.y = vertical * CLIMB_TUNING.speed;
    const collision = this.moveAndCollide(delta, stepStart);
    if (this.feet.y <= route.lowerHeight + 1e-4 && vertical < 0) {
      this.climbCooldown = CLIMB_TUNING.dismountCooldown;
      this.exitClimb();
    }
    return collision;
  }

  private step(delta: number, input: MovementInput, jumpPressed: boolean): void {
    this.jumpBufferRemaining = Math.max(0, this.jumpBufferRemaining - delta);
    this.climbCooldown = Math.max(0, this.climbCooldown - delta);
    const direction = input.direction.clone();
    direction.y = 0;
    if (direction.lengthSq() > 1) direction.normalize();
    if (!this.climbing && this.climbCooldown <= 0 && !input.jump) {
      const route = this.findClimbRoute(direction);
      if (route !== undefined) this.enterClimb(route, direction);
    }
    const collision = this.climbing
      ? this.climbingStep(delta, direction, jumpPressed)
      : this.normalStep(delta, direction);
    this.updateSafePoint(delta, collision);
    this.onFloorChanged?.();
  }
}

export function markerFeetPosition(point: GridPoint, layout: DioramaLayout): Vector3 {
  const center = cellCenterToWorld(point, layout.units);
  const boundary = gridToWorld({ x: 0, y: point.y, z: 0 }, layout.units);
  return new Vector3(center.x, boundary.y, center.z);
}

/** Voxels a capsule can stand on; ladder and shaft cells stay open to climb through. */
function isSupportVoxel(kind: VoxelKind): boolean {
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft' && kind !== 'door';
}

/** Pointer-lock session; physics remains in CapsuleController for deterministic acceptance probes. */
export class WalkSession {
  private readonly controller: CapsuleController;
  private readonly collisionWorld: CollisionWorld;
  private readonly keys = new Set<string>();
  private readonly inventory = new Set<string>();
  private readonly openedShortcuts = new Set<string>();
  private readonly entrance: GridPoint;
  private active = false;
  private pointerLocked = false;
  private yaw = 0;
  private pitch = 0;
  private lastTime = 0;

  public constructor(
    private readonly preview: DioramaPreview,
    private readonly layout: DioramaLayout,
    private readonly onExit: () => void,
    private readonly onLookModeChange: (mode: WalkLookMode) => void,
    private readonly onInventoryChanged: (keys: readonly string[]) => void = () => {},
  ) {
    const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
    if (entrance === undefined) throw new Error('Walk mode requires an entrance marker.');
    this.entrance = entrance.position;
    const scene = preview.sceneModel;
    this.collisionWorld = new CollisionWorld(layout, scene.bundle, scene.doors, scene.wallCells);
    this.controller = new CapsuleController(layout, this.collisionWorld);
    this.spawnAtEntrance();
    document.addEventListener('pointerlockchange', this.pointerLockChanged);
    document.addEventListener('pointerlockerror', this.pointerLockError);
    window.addEventListener('keydown', this.keyDown, { capture: true });
    window.addEventListener('keyup', this.keyUp, { capture: true });
    window.addEventListener('blur', this.clearKeys);
    document.addEventListener('visibilitychange', this.visibilityChanged);
    document.addEventListener('mousemove', this.mouseMove);
  }

  public start(): void {
    if (this.active) return;
    (document.activeElement as HTMLElement | null)?.blur();
    this.active = true;
    this.keys.clear();
    this.resetMission();
    this.spawnAtEntrance();
    this.lastTime = performance.now();
    this.onLookModeChange('drag');
    this.preview.setWalkMode(true, this.animate);
    const request = this.preview.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
    request?.catch(() => {
      // Embedded/headless browsers may reject pointer lock. Keep keyboard walking and drag look.
      this.pointerLocked = false;
      if (this.active) this.onLookModeChange('drag');
    });
  }

  public stop(): void {
    if (!this.active) return;
    this.active = false;
    this.pointerLocked = false;
    this.keys.clear();
    if (document.pointerLockElement === this.preview.canvas) document.exitPointerLock();
    this.preview.setWalkMode(false);
    this.preview.resetCamera();
    this.onInventoryChanged([]);
    this.onExit();
  }

  public state(): WalkerState {
    const feet = this.controller.feet;
    const eye = this.controller.eye;
    const cameraPosition = this.preview.camera.position;
    const cameraForward = this.preview.camera.getWorldDirection(new Vector3()).normalize();
    return {
      active: this.active,
      feet: { x: feet.x, y: feet.y, z: feet.z },
      eye: { x: eye.x, y: eye.y, z: eye.z },
      cameraPosition: { x: cameraPosition.x, y: cameraPosition.y, z: cameraPosition.z },
      cameraForward: { x: cameraForward.x, y: cameraForward.y, z: cameraForward.z },
      yaw: this.yaw,
      pitch: this.pitch,
      pointerLocked: this.pointerLocked,
      onFloor: this.controller.grounded,
      climbing: this.controller.climbing,
      respawns: this.controller.respawns,
      collisionTriangles: this.controller.collisionTriangles,
      inventory: this.inventoryKeys(),
    };
  }

  public place(feet: WorldPoint, yaw: number): void {
    if (!this.active) throw new Error('Walk mode is not active.');
    this.controller.spawn(new Vector3(feet.x, feet.y, feet.z));
    this.yaw = yaw;
    this.pitch = 0;
    this.preview.setWalkPose(this.controller.eye, this.yaw, this.pitch);
  }

  public inventoryKeys(): string[] {
    return [...this.inventory].sort();
  }

  public doorStates(): DoorGroupState[] {
    return this.controller.doorStates;
  }

  private spawnAtEntrance(): void {
    const feet = markerFeetPosition(this.entrance, this.layout);
    const supportHeight = feet.y;
    feet.y = this.controller.surfaceHeight(feet.x, feet.z, supportHeight) ?? supportHeight;
    this.controller.spawn(feet);
    this.preview.setWalkPose(this.controller.eye, this.yaw, this.pitch);
  }

  private resetMission(): void {
    this.inventory.clear();
    this.openedShortcuts.clear();
    for (const lock of this.layout.locks) {
      this.collisionWorld.setLockOpen(lock.id, false);
      this.preview.setDoorOpen(`lock:${lock.id}`, false);
    }
    for (const connector of this.layout.connectors) {
      if (connector.shortcut === undefined) continue;
      this.collisionWorld.setShortcutOpen(connector.id, false);
      this.preview.setDoorOpen(`shortcut:${connector.id}`, false);
    }
    this.onInventoryChanged(this.inventoryKeys());
  }

  private updateMissionState(): void {
    const feet = this.controller.feet;
    const feetCell = {
      x: Math.floor(feet.x / this.layout.units.cellSize),
      y: Math.round(feet.y / this.layout.units.layerHeight),
      z: Math.floor(feet.z / this.layout.units.cellSize),
    };
    let changed = false;
    for (const marker of this.layout.markers) {
      if (marker.kind !== 'key' || marker.keyId === undefined || this.inventory.has(marker.keyId)) continue;
      if (!isKeyPickupCell(feetCell, marker)) continue;
      this.inventory.add(marker.keyId);
      changed = true;
    }
    for (const lock of this.layout.locks) {
      const open = this.inventory.has(lock.keyId);
      if (this.collisionWorld.isLockOpen(lock.id) === open) continue;
      this.collisionWorld.setLockOpen(lock.id, open);
      this.preview.setDoorOpen(`lock:${lock.id}`, open);
    }
    for (const connector of this.layout.connectors) {
      if (connector.shortcut === undefined || this.openedShortcuts.has(connector.id)) continue;
      if (!canOpenShortcutCell(feetCell, connector, this.layout.zones)) continue;
      this.openedShortcuts.add(connector.id);
      this.collisionWorld.setShortcutOpen(connector.id, true);
      this.preview.setDoorOpen(`shortcut:${connector.id}`, true);
    }
    if (changed) this.onInventoryChanged(this.inventoryKeys());
  }

  public dispose(): void {
    if (document.pointerLockElement === this.preview.canvas) document.exitPointerLock();
    document.removeEventListener('pointerlockchange', this.pointerLockChanged);
    document.removeEventListener('pointerlockerror', this.pointerLockError);
    window.removeEventListener('keydown', this.keyDown, { capture: true });
    window.removeEventListener('keyup', this.keyUp, { capture: true });
    window.removeEventListener('blur', this.clearKeys);
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    document.removeEventListener('mousemove', this.mouseMove);
    this.controller.dispose();
  }

  private readonly clearKeys = (): void => {
    this.keys.clear();
  };

  private readonly visibilityChanged = (): void => {
    if (document.hidden) this.keys.clear();
  };

  private readonly pointerLockChanged = (): void => {
    if (document.pointerLockElement === this.preview.canvas) {
      this.pointerLocked = true;
      if (this.active) this.onLookModeChange('pointer');
      return;
    }
    if (this.active && this.pointerLocked) this.stop();
  };

  private readonly pointerLockError = (): void => {
    this.pointerLocked = false;
    if (this.active) this.onLookModeChange('drag');
  };

  private readonly keyDown = (event: KeyboardEvent): void => {
    if (event.code === 'Escape' && this.active) {
      this.stop();
      return;
    }
    if (!this.active) return;
    if (!['KeyW', 'KeyA', 'KeyS', 'KeyD', 'Space'].includes(event.code)) return;
    event.preventDefault();
    this.keys.add(event.code);
  };

  private readonly keyUp = (event: KeyboardEvent): void => {
    this.keys.delete(event.code);
  };

  private readonly mouseMove = (event: MouseEvent): void => {
    if (!this.active || (!this.pointerLocked && event.buttons !== 1)) return;
    this.yaw -= event.movementX * 0.002;
    const pitchLimit = Math.PI * 85 / 180;
    this.pitch = Math.max(-pitchLimit, Math.min(pitchLimit, this.pitch - event.movementY * 0.002));
  };

  private readonly animate = (time: number): void => {
    if (!this.active) return;
    const delta = Math.min((time - this.lastTime) / 1000, 0.05);
    this.lastTime = time;
    const forward = new Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
    const right = new Vector3(Math.cos(this.yaw), 0, -Math.sin(this.yaw));
    const direction = new Vector3();
    if (this.keys.has('KeyW')) direction.add(forward);
    if (this.keys.has('KeyS')) direction.sub(forward);
    if (this.keys.has('KeyD')) direction.add(right);
    if (this.keys.has('KeyA')) direction.sub(right);
    this.controller.update(delta, { direction, jump: this.keys.has('Space') });
    this.updateMissionState();
    this.preview.setWalkPose(this.controller.eye, this.yaw, this.pitch);
  };
}
