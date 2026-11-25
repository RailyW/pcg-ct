import {
  BoxGeometry,
  Color,
  MeshStandardMaterial,
  OctahedronGeometry,
  type Material,
} from 'three';
import type { MarkerKind, VoxelKind } from '../core';

export type SolidVoxelKind = Exclude<VoxelKind, 'empty'>;

const VOXEL_COLORS: Record<SolidVoxelKind, number> = {
  base: 0x8b98a5,
  platform: 0x72b890,
  cliff: 0xa77c5b,
  ramp: 0xe8a855,
  stair: 0xe77c62,
  bridge: 0x5ea4c9,
  ladder: 0xe3ce62,
  shaft: 0xa68bd4,
  door: 0x8e6bd6,
  wall: 0x6c7883,
};

const MARKER_COLORS: Record<MarkerKind, number> = {
  entrance: 0x54d6a2,
  goal: 0xef6f86,
  poi: 0xf2c14e,
  key: 0xf1c40f,
};

export class PreviewResources {
  public readonly boxGeometry = new BoxGeometry(1, 1, 1);
  public readonly markerGeometry = new OctahedronGeometry(0.38, 0);
  private readonly voxelMaterials = new Map<SolidVoxelKind, MeshStandardMaterial>();
  private readonly markerMaterials = new Map<MarkerKind, MeshStandardMaterial>();
  private readonly keyMaterials = new Map<number, MeshStandardMaterial>();
  private readonly doorMaterials = new Map<string, MeshStandardMaterial>();
  private readonly unreachableMaterial = new MeshStandardMaterial({
    color: 0xe43f4f,
    emissive: 0x8b1220,
    emissiveIntensity: 0.35,
    roughness: 0.68,
  });

  public constructor() {
    for (const [kind, color] of Object.entries(VOXEL_COLORS) as [SolidVoxelKind, number][]) {
      this.voxelMaterials.set(
        kind,
        new MeshStandardMaterial({ color: new Color(color), roughness: 0.78, metalness: 0.02 }),
      );
    }
    for (const [kind, color] of Object.entries(MARKER_COLORS) as [MarkerKind, number][]) {
      this.markerMaterials.set(
        kind,
        new MeshStandardMaterial({
          color: new Color(color),
          emissive: new Color(color),
          emissiveIntensity: 0.22,
          roughness: 0.5,
        }),
      );
    }
  }

  public voxelMaterial(kind: SolidVoxelKind): MeshStandardMaterial {
    const material = this.voxelMaterials.get(kind);
    if (material === undefined) throw new Error(`No preview material for ${kind}.`);
    return material;
  }

  public markerMaterial(kind: MarkerKind): MeshStandardMaterial {
    const material = this.markerMaterials.get(kind);
    if (material === undefined) throw new Error(`No preview material for ${kind}.`);
    return material;
  }

  public deadZoneMaterial(): MeshStandardMaterial {
    return this.unreachableMaterial;
  }

  /** Key gizmos share the paired lock colour. */
  public keyMaterial(color: number): MeshStandardMaterial {
    const existing = this.keyMaterials.get(color);
    if (existing !== undefined) return existing;
    const material = new MeshStandardMaterial({
      color: new Color(color),
      emissive: new Color(color),
      emissiveIntensity: 0.32,
      roughness: 0.42,
    });
    this.keyMaterials.set(color, material);
    return material;
  }

  /** One material per door owner so opening a door only fades that door. */
  public doorMaterial(ownerKey: string, color: number): MeshStandardMaterial {
    const existing = this.doorMaterials.get(ownerKey);
    if (existing !== undefined) return existing;
    const material = new MeshStandardMaterial({
      color: new Color(color),
      emissive: new Color(color),
      emissiveIntensity: 0.16,
      roughness: 0.55,
      transparent: true,
      opacity: 0.92,
    });
    this.doorMaterials.set(ownerKey, material);
    return material;
  }

  /** Rebuilt content starts fully opaque; opening fades a cloned material. */
  public resetDoorMaterials(): void {
    for (const material of this.doorMaterials.values()) {
      material.transparent = true;
      material.opacity = 0.92;
      material.depthWrite = true;
    }
  }

  public get materialCount(): number {
    return this.voxelMaterials.size + this.markerMaterials.size + 1 +
      this.keyMaterials.size + this.doorMaterials.size;
  }

  public dispose(): void {
    this.boxGeometry.dispose();
    this.markerGeometry.dispose();
    this.unreachableMaterial.dispose();
    const materials: Material[] = [
      ...this.voxelMaterials.values(),
      ...this.markerMaterials.values(),
      ...this.keyMaterials.values(),
      ...this.doorMaterials.values(),
    ];
    for (const material of materials) material.dispose();
  }
}
