import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { serializeLayout } from '../core';
import type { DioramaLayout } from '../core';
import { buildDioramaMesh } from '../meshing';
import type { DioramaMesh } from '../meshing';
import { createExportObject, disposeObject3D } from './three';

export * from './three';

export function exportLayoutJson(layout: DioramaLayout): string {
  return serializeLayout(layout);
}

export async function exportDioramaGlb(
  layout: DioramaLayout,
  bundle: DioramaMesh = buildDioramaMesh(layout),
): Promise<Uint8Array> {
  const root = createExportObject(bundle);
  try {
    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(root, {
      binary: true,
      onlyVisible: false,
      trs: true,
    });
    if (!(result instanceof ArrayBuffer)) throw new Error('GLTFExporter did not return binary data.');
    return new Uint8Array(result);
  } finally {
    disposeObject3D(root);
  }
}
