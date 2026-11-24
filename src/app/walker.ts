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
import type { DioramaLayout, GridPoint, WorldPoint } from '../core';
import { meshDataToGeometry } from '../export';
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
  respawns: number;
  collisionTriangles: number;
}

export type WalkLookMode = 'pointer' | 'drag';

/** Capsule physics against exactly the MeshData exported as Collision-colonly. */
export class CapsuleController {
  public readonly capsule: Capsule;
  public readonly onFloorChanged: (() => void) | undefined;
  private readonly collisionObject: Mesh;
  private readonly triangles: Triangle[] = [];
  private readonly triangleTester = new Octree();
  private readonly velocity = new Vector3();
  private readonly spawnPoint = new Vector3();
  private readonly gravity: number;
  private readonly speed: number;
  private onFloor = false;
  private respawnCount = 0;

  public constructor(
    private readonly layout: DioramaLayout,
    collision: MeshData,
    options: { gravity?: number; speed?: number } = {},
  ) {
    this.gravity = options.gravity ?? 30;
    this.speed = options.speed ?? 4.5;
    this.collisionObject = new Mesh(
      meshDataToGeometry(collision),
      new MeshBasicMaterial({ side: DoubleSide }),
    );
    this.collisionObject.updateMatrixWorld(true);
    // Greedy quads can span several Octree leaves. The blockouts are small enough that a
    // flat triangle list is fast and keeps every exported triangle in the collision set.
    for (let index = 0; index < collision.indices.length; index += 3) {
      const points = [0, 1, 2].map((corner) => {
        const offset = (collision.indices[index + corner] as number) * 3;
        return new Vector3(
          collision.positions[offset] as number,
          collision.positions[offset + 1] as number,
          collision.positions[offset + 2] as number,
        );
      });
      this.triangles.push(new Triangle(points[0], points[1], points[2]));
    }
    const radius = layout.agent.radius;
    this.capsule = new Capsule(new Vector3(0, radius, 0), new Vector3(0, layout.agent.height - radius, 0), radius);
  }

  public spawn(feet: Vector3): void {
    this.spawnPoint.copy(feet);
    this.place(feet);
    this.respawnCount = 0;
  }

  public update(deltaSeconds: number, input: MovementInput): void {
    const delta = Math.min(Math.max(deltaSeconds, 0), 0.1);
    const steps = Math.max(1, Math.ceil(delta / (1 / 120)));
    const step = delta / steps;
    for (let index = 0; index < steps; index += 1) this.step(step, input);
    if (this.feet.y < -5) {
      this.respawnCount += 1;
      this.place(this.spawnPoint);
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

  public get respawns(): number {
    return this.respawnCount;
  }

  public surfaceHeight(x: number, z: number): number | undefined {
    const origin = new Vector3(x, (this.layout.dims.y + 4) * this.layout.units.layerHeight, z);
    const ray = new Raycaster(origin, new Vector3(0, -1, 0));
    return ray.intersectObject(this.collisionObject, false)[0]?.point.y;
  }

  public dispose(): void {
    this.collisionObject.geometry.dispose();
    const materials = Array.isArray(this.collisionObject.material)
      ? this.collisionObject.material
      : [this.collisionObject.material];
    for (const material of materials) material.dispose();
  }

  private place(feet: Vector3): void {
    const lift = 0.025;
    this.capsule.start.set(feet.x, feet.y + this.capsule.radius + lift, feet.z);
    this.capsule.end.set(feet.x, feet.y + this.layout.agent.height - this.capsule.radius + lift, feet.z);
    this.velocity.set(0, 0, 0);
    this.onFloor = false;
  }

  private capsuleCollision(): { normal: Vector3; depth: number } | false {
    const corrected = this.capsule.clone();
    let hit = false;
    for (const triangle of this.triangles) {
      const result = this.triangleTester.triangleCapsuleIntersect(corrected, triangle) as
        | { normal: Vector3; depth: number }
        | false;
      if (result === false) continue;
      hit = true;
      corrected.translate(result.normal.multiplyScalar(result.depth));
    }
    if (!hit) return false;
    const displacement = corrected.getCenter(new Vector3()).sub(this.capsule.getCenter(new Vector3()));
    const depth = displacement.length();
    if (depth <= 1e-10) return { normal: new Vector3(0, 1, 0), depth: 0 };
    return { normal: displacement.normalize(), depth };
  }

  private step(delta: number, input: MovementInput): void {
    const direction = input.direction.clone();
    direction.y = 0;
    if (direction.lengthSq() > 1) direction.normalize();
    this.velocity.x = direction.x * this.speed;
    this.velocity.z = direction.z * this.speed;
    if (input.jump && this.onFloor) {
      this.velocity.y = 8;
      this.onFloor = false;
    } else if (this.onFloor && this.velocity.y < 0) {
      this.velocity.y = -0.5;
    }
    this.velocity.y -= this.gravity * delta;
    this.capsule.translate(this.velocity.clone().multiplyScalar(delta));

    const collision = this.capsuleCollision();
    this.onFloor = false;
    if (collision !== false) {
      this.onFloor = collision.normal.y > 0.1;
      if (this.onFloor) {
        if (this.velocity.y < 0) this.velocity.y = 0;
      } else {
        const intoSurface = collision.normal.dot(this.velocity);
        if (intoSurface < 0) this.velocity.addScaledVector(collision.normal, -intoSurface);
      }
      if (collision.depth > 1e-10) {
        this.capsule.translate(collision.normal.clone().multiplyScalar(collision.depth));
      }
    }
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
    feet.y = this.controller.surfaceHeight(feet.x, feet.z) ?? feet.y;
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
