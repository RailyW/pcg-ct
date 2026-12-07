import type { DioramaParams } from '../core';
import { generateDiorama } from '../generation';
import type { GenerationResult } from '../generation';
import type { MeshData, MeshNode } from '../meshing';
import { buildPreviewScene } from './preview-scene';
import type { PreviewSceneModel } from './preview-scene';

export interface GenerationWorkerRequest {
  jobId: number;
  seed: string;
  params: DioramaParams;
}

export type GenerationWorkerResponse =
  | { jobId: number; result: GenerationResult; scene: PreviewSceneModel }
  | { jobId: number; error: string };

interface WorkerScope {
  onmessage: ((event: MessageEvent<GenerationWorkerRequest>) => void) | null;
  postMessage(message: GenerationWorkerResponse, transfer?: Transferable[]): void;
}

const scope = self as unknown as WorkerScope;

function collectMeshBuffers(mesh: MeshData, buffers: Set<ArrayBuffer>): void {
  for (const array of [mesh.positions, mesh.normals, mesh.indices]) {
    if (array.buffer instanceof ArrayBuffer) buffers.add(array.buffer);
  }
}

function collectNodeBuffers(node: MeshNode, buffers: Set<ArrayBuffer>): void {
  if (node.mesh !== undefined) collectMeshBuffers(node.mesh, buffers);
  for (const child of node.children) collectNodeBuffers(child, buffers);
}

scope.onmessage = (event): void => {
  const { jobId, seed, params } = event.data;
  try {
    const result = generateDiorama(seed, params);
    const scene = buildPreviewScene(result.layout);
    const buffers = new Set<ArrayBuffer>();
    collectMeshBuffers(scene.bundle.collision, buffers);
    collectMeshBuffers(scene.bundle.navigation, buffers);
    collectNodeBuffers(scene.bundle.root, buffers);
    scope.postMessage({ jobId, result, scene }, [...buffers]);
  } catch (error) {
    scope.postMessage({ jobId, error: error instanceof Error ? error.message : String(error) });
  }
};
