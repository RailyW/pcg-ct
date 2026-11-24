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
import { cellCenterToWorld, gridToWorld } from '../core';
import type { Connector, DioramaLayout, GridPoint, WorldPoint, Zone } from '../core';
import { meshDataToGeometry } from '../export';
import { verticalEndpoints } from '../meshing';
import type { MeshData } from '../meshing';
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
}

export type WalkLookMode = 'pointer' | 'drag';

export const DEFAULT_JUMP_HEIGHT = 1.25;

const CLIMB_SPEED = 2;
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
  private readonly triangles: Triangle[] = [];
  private readonly triangleTester = new Octree();
  private readonly velocity = new Vector3();
  private readonly lastSafePoint = new Vector3();
  private readonly climbRoutes: ClimbRoute[] = [];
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
  private climbCooldown = 0;

  public constructor(
    private readonly layout: DioramaLayout,
    collision: MeshData,
    options: { gravity?: number; speed?: number; jumpHeight?: number } = {},
  ) {
    this.gravity = options.gravity ?? 30;
    this.speed = options.speed ?? 4.5;
    this.jumpSpeed = Math.sqrt(2 * this.gravity * (options.jumpHeight ?? DEFAULT_JUMP_HEIGHT));
    this.collisionObject = new Mesh(
      meshDataToGeometry(collision),
      new MeshBasicMaterial({ side: DoubleSide }),
    );
    this.collisionObject.updateMatrixWorld(true);
    // Greedy quads can span several Octree leaves. The blockouts are small enough that a
    // flat triangle list is fast and keeps every exported triangle in the collision set.
    let lowestSolidTop = Number.POSITIVE_INFINITY;
    for (let index = 0; index < collision.indices.length; index += 3) {
      const points = [0, 1, 2].map((corner) => {
        const offset = (collision.indices[index + corner] as number) * 3;
        return new Vector3(
          collision.positions[offset] as number,
          collision.positions[offset + 1] as number,
          collision.positions[offset + 2] as number,
        );
      });
      const triangle = new Triangle(points[0], points[1], points[2]);
      this.triangles.push(triangle);
      if (triangle.getNormal(new Vector3()).y >= SAFE_FLOOR_NORMAL_Y) {
        lowestSolidTop = Math.min(lowestSolidTop, ...points.map((point) => point.y));
      }
    }
    this.fallHeight = Number.isFinite(lowestSolidTop)
      ? lowestSolidTop - 3
      : -3 * layout.units.layerHeight;
    const radius = layout.agent.radius;
    this.capsule = new Capsule(new Vector3(0, radius, 0), new Vector3(0, layout.agent.height - radius, 0), radius);
    this.buildClimbRoutes();
  }

  public spawn(feet: Vector3): void {
    this.lastSafePoint.copy(feet);
    this.place(feet);
    this.respawnCount = 0;
    this.jumpHeld = false;
  }

  public update(deltaSeconds: number, input: MovementInput): void {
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
    const expansion = this.layout.agent.radius + 0.1;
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
      this.climbRoutes.push({
        cells,
        lowerHeight: endpoints.lower.y * this.layout.units.layerHeight,
        upperHeight: endpoints.upper.y * this.layout.units.layerHeight,
        upperTarget: this.landingTarget(connector, endpoints.upper),
      });
    }
  }

  private landingTarget(connector: Connector, endpoint: GridPoint): Vector3 | undefined {
    for (const zoneId of [connector.from, connector.to]) {
      const zone = this.layout.zones.find((candidate) => candidate.id === zoneId) as Zone | undefined;
      if (zone?.floorY !== endpoint.y) continue;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const cell = { x: endpoint.x + dx, y: endpoint.y, z: endpoint.z + dz };
        if (
          cell.x >= zone.aabb.min.x && cell.x < zone.aabb.max.x &&
          cell.z >= zone.aabb.min.z && cell.z < zone.aabb.max.z
        ) return markerFeetPosition(cell, this.layout);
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
    this.climbCooldown = 0;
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
        const towardLanding = route.upperTarget?.clone().sub(feet) ?? new Vector3();
        towardLanding.y = 0;
        const descendingFromUpper = nearUpper && towardLanding.lengthSq() > 1e-10 &&
          direction.dot(towardLanding.normalize()) > 0;
        if (!insideCell && !descendingFromUpper) continue;
        if (
          !descendingFromUpper && distance > 1e-6 &&
          direction.dot(toCenter.multiplyScalar(1 / distance)) <= 0
        ) continue;
        if (best === undefined || distance < best.distance) best = { route, distance };
      }
    }
    return best?.route;
  }

  private exitClimb(): void {
    this.climbRoute = undefined;
    this.climbDismounting = false;
  }

  private normalStep(delta: number, direction: Vector3): CollisionResult {
    const stepStart = this.capsule.clone();
    const detaching = this.climbCooldown > 0;
    this.velocity.x = detaching ? -this.climbUpDirection.x * CLIMB_SPEED : direction.x * this.speed;
    this.velocity.z = detaching ? -this.climbUpDirection.z * CLIMB_SPEED : direction.z * this.speed;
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
      this.velocity.copy(this.climbUpDirection).multiplyScalar(-CLIMB_SPEED);
      this.velocity.y = -this.gravity * delta;
      this.exitClimb();
      this.climbCooldown = 0.2;
      this.jumpBufferRemaining = 0;
      return this.moveAndCollide(delta, stepStart);
    }

    if (this.climbDismounting) {
      const toTarget = route.upperTarget?.clone().sub(this.feet) ?? new Vector3();
      toTarget.y = 0;
      if (toTarget.lengthSq() > 1e-10) toTarget.normalize().multiplyScalar(CLIMB_SPEED);
      this.velocity.x = toTarget.x;
      this.velocity.z = toTarget.z;
      this.velocity.y = Math.min(0, this.velocity.y) - this.gravity * delta;
      const collision = this.moveAndCollide(delta, stepStart);
      if (this.onFloor && this.feet.y >= route.upperHeight - 0.1) this.exitClimb();
      return collision;
    }

    const inputAmount = direction.dot(this.climbUpDirection);
    const vertical = inputAmount > 0.1 ? 1 : inputAmount < -0.1 ? -1 : 0;
    if (
      this.feet.y <= route.lowerHeight + 1e-4 &&
      (vertical < 0 || (vertical === 0 && this.onFloor))
    ) {
      this.exitClimb();
      return this.normalStep(delta, direction);
    }
    if (this.feet.y > route.upperHeight && vertical > 0) {
      this.climbDismounting = true;
      return this.climbingStep(delta, direction, false);
    }

    this.velocity.x = 0;
    this.velocity.z = 0;
    this.velocity.y = vertical * CLIMB_SPEED;
    const collision = this.moveAndCollide(delta, stepStart);
    if (this.feet.y <= route.lowerHeight + 1e-4 && vertical < 0) this.exitClimb();
    return collision;
  }

  private step(delta: number, input: MovementInput, jumpPressed: boolean): void {
    this.jumpBufferRemaining = Math.max(0, this.jumpBufferRemaining - delta);
    this.climbCooldown = Math.max(0, this.climbCooldown - delta);
    const direction = input.direction.clone();
    direction.y = 0;
    if (direction.lengthSq() > 1) direction.normalize();
    if (!this.climbing && this.climbCooldown <= 0) {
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

/** Pointer-lock session; physics remains in CapsuleController for deterministic acceptance probes. */
export class WalkSession {
  private readonly controller: CapsuleController;
  private readonly keys = new Set<string>();
  private readonly entrance: GridPoint;
  private active = false;
  private pointerLocked = false;
  private yaw = 0;
  private pitch = 0;
  private lastTime = 0;

  public constructor(
    private readonly preview: DioramaPreview,
    layout: DioramaLayout,
    private readonly onExit: () => void,
    private readonly onLookModeChange: (mode: WalkLookMode) => void,
  ) {
    const entrance = layout.markers.find((marker) => marker.kind === 'entrance');
    if (entrance === undefined) throw new Error('Walk mode requires an entrance marker.');
    this.entrance = entrance.position;
    this.controller = new CapsuleController(layout, preview.collisionMesh);
    const feet = markerFeetPosition(this.entrance, layout);
    const supportHeight = feet.y;
    feet.y = this.controller.surfaceHeight(feet.x, feet.z, supportHeight) ?? supportHeight;
    this.controller.spawn(feet);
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
      collisionTriangles: this.preview.collisionMesh.indices.length / 3,
    };
  }

  public place(feet: WorldPoint, yaw: number): void {
    if (!this.active) throw new Error('Walk mode is not active.');
    this.controller.spawn(new Vector3(feet.x, feet.y, feet.z));
    this.yaw = yaw;
    this.pitch = 0;
    this.preview.setWalkPose(this.controller.eye, this.yaw, this.pitch);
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
    this.preview.setWalkPose(this.controller.eye, this.yaw, this.pitch);
  };
}
