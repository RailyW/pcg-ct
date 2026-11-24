import {
  ACESFilmicToneMapping,
  AmbientLight,
  Color,
  DirectionalLight,
  GridHelper,
  Group,
  HemisphereLight,
  InstancedMesh,
  Mesh,
  PCFSoftShadowMap,
  PerspectiveCamera,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { gridToWorld } from '../core';
import type { DioramaLayout } from '../core';
import { meshNodeToObject3D } from '../export';
import { buildDioramaMesh } from '../meshing';
import type { DioramaMesh, MeshData, MeshNode } from '../meshing';
import type { ValidationReport } from '../validation';
import { PreviewResources } from './preview-resources';

export interface PreviewResourceStats {
  geometries: number;
  materials: number;
  programs: number;
  instancedMeshes: number;
  semanticMeshes: number;
  triangles: number;
  rebuilds: number;
}

export class DioramaPreview {
  private readonly scene = new Scene();
  private readonly viewCamera = new PerspectiveCamera(42, 1, 0.05, 500);
  private readonly renderer: WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly resources = new PreviewResources();
  private readonly grid = new GridHelper(64, 64, 0x8394a4, 0xaab6c1);
  private readonly resizeObserver: ResizeObserver;
  private content = new Group();
  private currentLayout: DioramaLayout | undefined;
  private currentBundle: DioramaMesh | undefined;
  private frameId = 0;
  private rebuilds = 0;
  private cameraMode: 'orbit' | 'walk' = 'orbit';
  private walkFrame: ((time: number) => void) | undefined;

  public constructor(private readonly container: HTMLElement) {
    this.renderer = new WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = SRGBColorSpace;
    this.renderer.toneMapping = ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFSoftShadowMap;
    this.container.appendChild(this.renderer.domElement);

    this.scene.background = new Color(0xe8eef3);
    this.scene.add(new HemisphereLight(0xe9f4ff, 0x6e7569, 2.2));
    this.scene.add(new AmbientLight(0xffffff, 0.35));
    const sun = new DirectionalLight(0xfff4dd, 3.1);
    sun.position.set(-18, 32, 22);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -36;
    sun.shadow.camera.right = 36;
    sun.shadow.camera.top = 36;
    sun.shadow.camera.bottom = -36;
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 100;
    this.scene.add(sun);

    this.grid.position.y = -0.02;
    const gridMaterials = Array.isArray(this.grid.material) ? this.grid.material : [this.grid.material];
    for (const material of gridMaterials) {
      material.transparent = true;
      material.opacity = 0.32;
      material.depthWrite = false;
    }
    this.scene.add(this.grid);
    this.scene.add(this.content);

    this.controls = new OrbitControls(this.viewCamera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.controls.minDistance = 2;
    this.controls.maxDistance = 110;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.animate();
  }

  public rebuild(layout: DioramaLayout, report?: ValidationReport, bundle = buildDioramaMesh(layout)): void {
    this.clearContent();
    this.currentLayout = layout;
    this.currentBundle = bundle;
    const deadZones = new Set(report?.deadZones ?? layout.validation.deadZones);
    const visualRoot: MeshNode = {
      ...this.currentBundle.root,
      children: this.currentBundle.root.children.filter(
        (node) => node.kind !== 'collision' && node.kind !== 'navigation',
      ),
    };
    this.content = meshNodeToObject3D(visualRoot, (node) => {
      const zoneId = node.extras.zoneId;
      if (typeof zoneId === 'string' && deadZones.has(zoneId)) return this.resources.deadZoneMaterial();
      if (node.voxelKind === undefined) throw new Error(`Preview node ${node.name} has no material kind.`);
      return this.resources.voxelMaterial(node.voxelKind);
    }) as Group;
    this.content.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      object.castShadow = true;
      object.receiveShadow = true;
    });
    this.scene.add(this.content);
    this.addMarkers(layout);
    this.rebuilds += 1;
    this.resetCamera();
    this.renderer.render(this.scene, this.viewCamera);
  }

  public resetCamera(): void {
    const layout = this.currentLayout;
    this.setWalkMode(false);
    if (layout === undefined) return;
    const center = gridToWorld(
      { x: layout.dims.x / 2, y: 5, z: layout.dims.z / 2 },
      layout.units,
    );
    const span = Math.max(layout.dims.x, layout.dims.z) * layout.units.cellSize;
    this.viewCamera.position.set(center.x + span * 0.68, center.y + span * 0.68, center.z + span * 0.9);
    this.controls.target.set(center.x, center.y, center.z);
    this.controls.update();
    this.grid.position.x = center.x;
    this.grid.position.z = center.z;
  }

  public setWalkMode(active: boolean, frame?: (time: number) => void): void {
    this.cameraMode = active ? 'walk' : 'orbit';
    this.walkFrame = active ? frame : undefined;
    this.controls.enabled = !active;
    this.viewCamera.fov = active ? 72 : 42;
    this.viewCamera.updateProjectionMatrix();
  }

  public setWalkPose(position: Vector3, yaw: number, pitch: number): void {
    this.viewCamera.position.copy(position);
    this.viewCamera.rotation.order = 'YXZ';
    this.viewCamera.rotation.set(pitch, yaw, 0);
  }

  public get camera(): PerspectiveCamera {
    return this.viewCamera;
  }

  public get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  public get collisionMesh(): MeshData {
    if (this.currentBundle === undefined) throw new Error('No collision mesh is available.');
    return this.currentBundle.collision;
  }

  public getResourceStats(): PreviewResourceStats {
    let instancedMeshes = 0;
    let semanticMeshes = 0;
    let triangles = 0;
    this.content.traverse((object) => {
      if (object instanceof InstancedMesh) instancedMeshes += 1;
      if (object instanceof Mesh) {
        semanticMeshes += 1;
        const index = object.geometry.getIndex();
        triangles += (index?.count ?? object.geometry.getAttribute('position').count) / 3;
      }
    });
    return {
      geometries: this.renderer.info.memory.geometries,
      materials: this.resources.materialCount,
      programs: this.renderer.info.programs?.length ?? 0,
      instancedMeshes,
      semanticMeshes,
      triangles,
      rebuilds: this.rebuilds,
    };
  }

  public dispose(): void {
    cancelAnimationFrame(this.frameId);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.clearContent();
    this.grid.geometry.dispose();
    const gridMaterials = Array.isArray(this.grid.material) ? this.grid.material : [this.grid.material];
    for (const material of gridMaterials) material.dispose();
    this.resources.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private addMarkers(layout: DioramaLayout): void {
    const markers = this.currentBundle?.root.children.find((node) => node.kind === 'markers');
    for (const marker of markers?.children ?? []) {
      if (marker.position === undefined) continue;
      const source = layout.markers.find((candidate) => candidate.id === marker.extras.id);
      if (source === undefined) continue;
      const mesh = new Mesh(this.resources.markerGeometry, this.resources.markerMaterial(source.kind));
      mesh.name = `${marker.name}_Gizmo`;
      mesh.position.set(marker.position.x, marker.position.y + 0.55, marker.position.z);
      mesh.userData = { ...marker.extras, sharedGeometry: true };
      mesh.castShadow = true;
      this.content.add(mesh);
    }
  }

  private clearContent(): void {
    this.scene.remove(this.content);
    this.content.traverse((object) => {
      if (object instanceof Mesh && object.userData.sharedGeometry !== true) object.geometry.dispose();
    });
    this.content.clear();
  }

  private resize(): void {
    const width = Math.max(this.container.clientWidth, 1);
    const height = Math.max(this.container.clientHeight, 1);
    this.viewCamera.aspect = width / height;
    this.viewCamera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private readonly animate = (): void => {
    this.frameId = requestAnimationFrame(this.animate);
    if (this.cameraMode === 'walk') {
      this.walkFrame?.(performance.now());
    } else {
      this.controls.update();
    }
    this.renderer.render(this.scene, this.viewCamera);
  };
}
