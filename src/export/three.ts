import {
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  FrontSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
} from 'three';
import type { Material } from 'three';
import type { DioramaMesh, MeshData, MeshNode, SolidVoxelKind } from '../meshing';

export const VOXEL_COLORS: Record<SolidVoxelKind, number> = {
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

export function meshDataToGeometry(mesh: MeshData): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
  geometry.setAttribute('normal', new BufferAttribute(mesh.normals, 3));
  geometry.setIndex(new BufferAttribute(mesh.indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export type MeshMaterialFactory = (node: MeshNode) => Material;

export function meshNodeToObject3D(node: MeshNode, materialFor: MeshMaterialFactory): Object3D {
  const object = node.mesh === undefined
    ? new Group()
    : new Mesh(meshDataToGeometry(node.mesh), materialFor(node));
  object.name = node.name;
  object.userData = structuredClone(node.extras);
  if (node.position !== undefined) object.position.set(node.position.x, node.position.y, node.position.z);
  for (const child of node.children) object.add(meshNodeToObject3D(child, materialFor));
  return object;
}

export function createExportObject(bundle: DioramaMesh): Group {
  const materials = new Map<string, MeshStandardMaterial>();
  const materialFor = (node: MeshNode): Material => {
    if (node.kind === 'collision') {
      return new MeshStandardMaterial({ color: 0x777777, side: BackSide });
    }
    if (node.kind === 'navigation') {
      return new MeshStandardMaterial({ color: 0x38bdf8, side: FrontSide });
    }
    const kind = node.voxelKind;
    if (kind === undefined) throw new Error(`Mesh node ${node.name} has no voxel material.`);
    // Each lock paints its own door; other kinds reuse the shared palette.
    const color = kind === 'door' && typeof node.extras.color === 'number'
      ? node.extras.color
      : VOXEL_COLORS[kind];
    const key = `${kind}:${String(color)}`;
    let material = materials.get(key);
    if (material === undefined) {
      material = new MeshStandardMaterial({
        color: new Color(color),
        roughness: 0.78,
        metalness: 0.02,
        side: FrontSide,
      });
      materials.set(key, material);
    }
    return material;
  };
  const root = meshNodeToObject3D(bundle.root, materialFor) as Group;
  root.updateMatrixWorld(true);
  return root;
}

export function disposeObject3D(root: Object3D): void {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  root.traverse((object) => {
    if (!(object instanceof Mesh)) return;
    geometries.add(object.geometry);
    const values = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of values) materials.add(material);
  });
  for (const geometry of geometries) geometry.dispose();
  for (const material of materials) material.dispose();
}
