import { createHash } from 'node:crypto';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { deserializeLayout, gridToWorld, serializeLayout } from '../src/core';
import { exportDioramaGlb, exportLayoutJson } from '../src/export';
import { generateDiorama } from '../src/generation';
import { buildDioramaMesh } from '../src/meshing';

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
  it('round-trips Layout JSON with a byte-identical canonical hash', () => {
    const { layout } = generateDiorama('export-roundtrip');
    const json = exportLayoutJson(layout);
    const restored = deserializeLayout(json);
    expect(serializeLayout(restored)).toBe(json);
    const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
    expect(hash(exportLayoutJson(restored))).toBe(hash(json));
  });

  it('reloads glb with the same semantic tree, names, metadata and marker positions', async () => {
    const { layout } = generateDiorama('garden-001');
    const bundle = buildDioramaMesh(layout);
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
    const markers = root?.getObjectByName('Markers');
    expect(markers?.children).toHaveLength(layout.markers.length);
    for (const marker of layout.markers) {
      const node = markers?.children.find((child) => child.userData.id === marker.id);
      expect(node?.userData).toMatchObject({ kind: marker.kind, id: marker.id, gridPosition: marker.position });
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
  });
});
