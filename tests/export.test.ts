import { createHash } from 'node:crypto';
import { Mesh } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { decodeVoxels, deserializeLayout, gridToWorld, shortcutDoorCells, serializeLayout } from '../src/core';
import type { DioramaLayout } from '../src/core';
import { createExportObject, exportDioramaGlb, exportLayoutJson, VOXEL_COLORS } from '../src/export';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';
import type { DioramaMesh } from '../src/meshing';

function padded(index: number): string {
  return String(index).padStart(2, '0');
}

class NodeFileReader {
  public result: ArrayBuffer | null = null;
  public onloadend: (() => void) | null = null;
  public onerror: ((error: unknown) => void) | null = null;

  public readAsArrayBuffer(blob: Blob): void {
    void blob.arrayBuffer().then((buffer) => {
      this.result = buffer;
      this.onloadend?.();
    }, (error: unknown) => this.onerror?.(error));
  }
}

beforeAll(() => {
  Object.defineProperty(globalThis, 'FileReader', { value: NodeFileReader, configurable: true });
});

describe('glTF and layout export', () => {
  let gardenLayout: DioramaLayout;
  let gardenBundle: DioramaMesh;

  beforeAll(() => {
    gardenLayout = generateDiorama('garden-001').layout;
    gardenBundle = buildDioramaMesh(gardenLayout);
  }, 60_000);

  it('round-trips Layout JSON with a byte-identical canonical hash', () => {
    const { layout } = generateDiorama('export-roundtrip');
    const json = exportLayoutJson(layout);
    const restored = deserializeLayout(json);
    expect(serializeLayout(restored)).toBe(json);
    const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
    expect(hash(exportLayoutJson(restored))).toBe(hash(json));
  }, 60000);

  it('reloads glb with the same semantic tree, names, metadata and marker positions', async () => {
    const layout = gardenLayout;
    const bundle = gardenBundle;
    const glb = await exportDioramaGlb(layout, bundle);
    expect(new TextDecoder().decode(glb.slice(0, 4))).toBe('glTF');
    const loaded = await new GLTFLoader().parseAsync(glb.buffer.slice(
      glb.byteOffset,
      glb.byteOffset + glb.byteLength,
    ) as ArrayBuffer, '');
    const root = loaded.scene.getObjectByName(`Diorama_${layout.seed}`);
    expect(root).toBeDefined();
    expect(root?.userData).toMatchObject({ kind: 'diorama', id: 'diorama', seed: layout.seed });
    for (const zone of layout.zones) {
      const node = root?.getObjectByName(zone.id.replace(/^zone_/, 'Zone_'));
      expect(node?.userData).toMatchObject({ kind: 'zone', id: zone.id, tier: zone.tier });
      expect(node?.children.some((child) => child.name.endsWith('_Floor'))).toBe(true);
    }
    for (const [index, connector] of layout.connectors.entries()) {
      const name = `${connector.kind[0]?.toUpperCase()}${connector.kind.slice(1)}_${String(index).padStart(2, '0')}`;
      const node = root?.getObjectByName(name);
      if (connector.kind === 'drop') {
        expect(node, `${connector.id} must not generate an entity`).toBeUndefined();
        continue;
      }
      expect(node?.userData).toMatchObject({
        kind: connector.kind,
        id: connector.id,
        from: connector.from,
        to: connector.to,
      });
      if (connector.kind === 'ladder' || connector.kind === 'shaft') {
        expect(node?.userData.endpoints).toHaveLength(2);
      }
    }
    const grid = decodeVoxels(layout.voxels, layout.dims);
    for (const [index, lock] of layout.locks.entries()) {
      const name = `Door_${padded(index + 1)}`;
      const door = root?.getObjectByName(name);
      expect(door?.userData).toMatchObject({
        kind: 'door',
        id: lock.id,
        lockId: lock.id,
        keyId: lock.keyId,
        color: lock.color,
        connectorId: lock.connectorId,
      });
      expect(door?.userData.gridCells).toEqual(lock.cells);
      const collision = root?.getObjectByName(`${name}-colonly`);
      expect(collision?.userData).toMatchObject({
        kind: 'collision',
        lockId: lock.id,
        keyId: lock.keyId,
        connectorId: lock.connectorId,
      });
    }
    let shortcutIndex = 0;
    for (const connector of layout.connectors) {
      if (connector.shortcut === undefined) continue;
      if (!shortcutDoorCells(connector, layout.zones, Math.ceil(layout.agent.stepHeight / layout.units.layerHeight), layout.connectors.filter((part) => part.edgeId === connector.edgeId)).some((cell) => grid.get(cell) === 'door')) continue;
      shortcutIndex += 1;
      const name = `Door_Shortcut_${padded(shortcutIndex)}`;
      expect(root?.getObjectByName(name)?.userData).toMatchObject({
        kind: 'door',
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
      });
      expect(root?.getObjectByName(`${name}-colonly`)?.userData).toMatchObject({
        kind: 'collision',
        connectorId: connector.id,
        opensFrom: connector.shortcut.opensFrom,
      });
    }
    const wallCells: string[] = [];
    for (let z = 0; z < layout.dims.z; z += 1) {
      for (let y = 0; y < layout.dims.y; y += 1) {
        for (let x = 0; x < layout.dims.x; x += 1) {
          if (grid.get({ x, y, z }) === 'wall') wallCells.push(`${x},${y},${z}`);
        }
      }
    }
    const wallNodes = (root?.children ?? []).filter((child) => child.name.startsWith('Wall_'));
    expect(wallNodes.flatMap((child) => child.userData.gridCells as { x: number; y: number; z: number }[])
      .map((cell) => `${cell.x},${cell.y},${cell.z}`).sort()).toEqual(wallCells.sort());
    for (const wall of wallNodes) {
      expect(wall.userData.kind).toBe('wall');
      expect(wall).toBeInstanceOf(Mesh);
    }
    const markers = root?.getObjectByName('Markers');
    expect(markers?.children).toHaveLength(layout.markers.length);
    expect(new Set(markers?.children.map((child) => child.name)).size).toBe(layout.markers.length);
    for (const marker of layout.markers) {
      const node = markers?.children.find((child) => child.userData.id === marker.id);
      expect(node?.userData).toMatchObject({ kind: marker.kind, id: marker.id, gridPosition: marker.position });
      if (marker.kind === 'key') expect(node?.userData.keyId).toBe(marker.keyId);
      const expected = gridToWorld(
        { x: marker.position.x + 0.5, y: marker.position.y, z: marker.position.z + 0.5 },
        layout.units,
      );
      expect(node?.position.x).toBeCloseTo(expected.x, 6);
      expect(node?.position.y).toBeCloseTo(expected.y, 6);
      expect(node?.position.z).toBeCloseTo(expected.z, 6);
    }
    expect(root?.getObjectByName('Collision-colonly')).toBeDefined();
    expect(root?.getObjectByName('NavMesh-navmesh')).toBeDefined();
  }, 60000);

  it('paints each door with its linked lock colour while keeping wall colours stable', () => {
    expect(VOXEL_COLORS.door).toBeTypeOf('number');
    expect(VOXEL_COLORS.wall).toBeTypeOf('number');
    const layout = gardenLayout;
    const object = createExportObject(gardenBundle);
    for (const [index, lock] of layout.locks.entries()) {
      const door = object.getObjectByName(`Door_${padded(index + 1)}`);
      expect(door).toBeInstanceOf(Mesh);
      const material = (door as Mesh).material;
      const selected = Array.isArray(material) ? material[0] : material;
      expect((selected as unknown as { color: { getHex(): number } }).color.getHex()).toBe(lock.color);
    }
    const wall = object.children.find((child) => child.name.startsWith('Wall_'));
    if (wall !== undefined) {
      const material = (wall as Mesh).material;
      const selected = Array.isArray(material) ? material[0] : material;
      expect((selected as unknown as { color: { getHex(): number } }).color.getHex()).toBe(VOXEL_COLORS.wall);
    }
  }, 60000);
});
