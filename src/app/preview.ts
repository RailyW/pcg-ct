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
import type { Material } from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { gridToWorld } from '../core';
import type { DioramaLayout } from '../core';
import { meshNodeToObject3D } from '../export';
import type { DioramaMesh, MeshData, MeshNode } from '../meshing';
import type { ValidationReport } from '../validation';
import { PreviewOverlay, type OverlayState } from './preview-overlay';
import { PreviewResources } from './preview-resources';
import { buildPreviewScene, type PreviewSceneModel } from './preview-scene';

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
  private readonly overlay: PreviewOverlay;
  private readonly grid = new GridHelper(64, 64, 0x8394a4, 0xaab6c1);
  private readonly resizeObserver: ResizeObserver;
  private content = new Group();
  private currentLayout: DioramaLayout | undefined;
  private currentBundle: DioramaMesh | undefined;
  private currentScene: PreviewSceneModel | undefined;
  private readonly doorVisuals = new Map<string, Mesh[]>();
  private readonly transientMaterials = new Set<Material>();
  private readonly openDoorKeys = new Set<string>();
  private readonly previousCameraPosition = new Vector3();
  private readonly previousControlTarget = new Vector3();
  private frameId: number | undefined;
  private rebuilds = 0;
  private cameraMode: 'orbit' | 'walk' = 'orbit';
  private walkFrame: ((time: number) => void) | undefined;
  private updatingControls = false;
  private disposed = false;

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
    this.overlay = new PreviewOverlay(this.scene);

    this.controls = new OrbitControls(this.viewCamera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.controls.minDistance = 2;
    this.controls.maxDistance = 110;
    this.controls.addEventListener('change', this.controlsChanged);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.requestRender();
  }

  public rebuild(
    layout: DioramaLayout,
    report?: ValidationReport,
    scene: PreviewSceneModel = buildPreviewScene(layout),
  ): void {
    this.clearContent();
    this.currentLayout = layout;
    this.currentScene = scene;
    this.currentBundle = scene.bundle;
    this.openDoorKeys.clear();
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
    this.collectNativeDoorVisuals(layout);
    this.addMarkers(layout);
    this.overlay.update(layout);
    this.rebuilds += 1;
    this.resetCamera();
    this.requestRender();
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
    this.requestRender();
  }

  public setWalkMode(active: boolean, frame?: (time: number) => void): void {
    this.cameraMode = active ? 'walk' : 'orbit';
    this.walkFrame = active ? frame : undefined;
    this.controls.enabled = !active;
    this.viewCamera.fov = active ? 72 : 42;
    this.viewCamera.updateProjectionMatrix();
    if (!active && this.frameId !== undefined) {
      cancelAnimationFrame(this.frameId);
      this.frameId = undefined;
    }
    this.requestRender();
  }

  public setWalkPose(position: Vector3, yaw: number, pitch: number): void {
    this.viewCamera.position.copy(position);
    this.viewCamera.rotation.order = 'YXZ';
    this.viewCamera.rotation.set(pitch, yaw, 0);
    this.requestRender();
  }

  public requestRender(): void {
    if (this.disposed || this.frameId !== undefined) return;
    this.frameId = requestAnimationFrame(this.animate);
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

  public get meshBundle(): DioramaMesh {
    if (this.currentBundle === undefined) throw new Error('No mesh bundle is available.');
    return this.currentBundle;
  }

  public get sceneModel(): PreviewSceneModel {
    if (this.currentScene === undefined) throw new Error('No preview scene is available.');
    return this.currentScene;
  }

  public setOverlayVisible(visible: boolean): void {
    this.overlay.setVisible(visible);
    this.requestRender();
  }

  public getOverlayState(): OverlayState {
    return this.overlay.state();
  }

  public setDoorOpen(key: string, open: boolean): void {
    if (open) this.openDoorKeys.add(key);
    else this.openDoorKeys.delete(key);
    this.applyDoorVisual(key, open);
    this.requestRender();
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
    this.disposed = true;
    if (this.frameId !== undefined) cancelAnimationFrame(this.frameId);
    this.frameId = undefined;
    this.resizeObserver.disconnect();
    this.controls.removeEventListener('change', this.controlsChanged);
    this.controls.dispose();
    this.clearContent();
    this.overlay.dispose();
    this.grid.geometry.dispose();
    const gridMaterials = Array.isArray(this.grid.material) ? this.grid.material : [this.grid.material];
    for (const material of gridMaterials) material.dispose();
    this.resources.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private collectNativeDoorVisuals(layout: DioramaLayout): void {
    this.content.traverse((object) => {
      if (!(object instanceof Mesh)) return;
      const { userData } = object;
      const name = object.name;
      const looksLikeDoor = name.startsWith('Door_') || userData.kind === 'door' || userData.kind === 'door_collision';
      if (!looksLikeDoor) return;
      if (typeof userData.lockId === 'string') {
        this.addDoorVisual(`lock:${userData.lockId}`, object);
        return;
      }
      if (typeof userData.connectorId === 'string') {
        this.addDoorVisual(`shortcut:${userData.connectorId}`, object);
      }
    });
    // Pair native door nodes with their layout lock colours when the mesh omits extras.
    for (const lock of layout.locks) {
      const key = `lock:${lock.id}`;
      for (const mesh of this.doorVisuals.get(key) ?? []) {
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) {
          if ('color' in material) (material as { color: Color }).color.setHex(lock.color);
        }
      }
    }
  }

  private addDoorVisual(key: string, mesh: Mesh): void {
    const meshes = this.doorVisuals.get(key) ?? [];
    meshes.push(mesh);
    this.doorVisuals.set(key, meshes);
    if (this.openDoorKeys.has(key)) this.applyDoorVisual(key, true);
  }

  private applyDoorVisual(key: string, open: boolean): void {
    for (const mesh of this.doorVisuals.get(key) ?? []) {
      if (mesh.userData.doorOpen === open) continue;
      const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const next: Material[] = [];
      for (const material of materials) {
        if (!open) {
          material.transparent = false;
          material.opacity = 1;
          material.depthWrite = true;
          next.push(material);
          continue;
        }
        const clone = material.clone();
        clone.transparent = true;
        clone.opacity = 0.28;
        clone.depthWrite = false;
        this.transientMaterials.add(clone);
        next.push(clone);
      }
      mesh.material = Array.isArray(mesh.material) ? next : (next[0] as Material);
      mesh.userData.doorOpen = open;
    }
  }

  private addMarkers(layout: DioramaLayout): void {
    const markers = this.currentBundle?.root.children.find((node) => node.kind === 'markers');
    for (const marker of markers?.children ?? []) {
      if (marker.position === undefined) continue;
      const source = layout.markers.find((candidate) => candidate.id === marker.extras.id);
      if (source === undefined) continue;
      const lock = source.kind === 'key'
        ? layout.locks.find((candidate) => candidate.keyId === source.keyId)
        : undefined;
      const material = lock !== undefined
        ? this.resources.keyMaterial(lock.color)
        : this.resources.markerMaterial(source.kind);
      const mesh = new Mesh(this.resources.markerGeometry, material);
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
      if (object instanceof InstancedMesh) {
        object.dispose();
        return;
      }
      if (object instanceof Mesh && object.userData.sharedGeometry !== true) object.geometry.dispose();
    });
    for (const material of this.transientMaterials) material.dispose();
    this.transientMaterials.clear();
    this.doorVisuals.clear();
    this.resources.resetDoorMaterials();
    this.content.clear();
  }

  private resize(): void {
    const width = Math.max(this.container.clientWidth, 1);
    const height = Math.max(this.container.clientHeight, 1);
    this.viewCamera.aspect = width / height;
    this.viewCamera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.requestRender();
  }

  private readonly controlsChanged = (): void => {
    if (!this.updatingControls) this.requestRender();
  };

  private readonly animate = (time: number): void => {
    this.frameId = undefined;
    if (this.disposed) return;
    let dampingChanged = false;
    if (this.cameraMode === 'walk') {
      this.walkFrame?.(time);
    } else {
      this.previousCameraPosition.copy(this.viewCamera.position);
      this.previousControlTarget.copy(this.controls.target);
      this.updatingControls = true;
      try {
        this.controls.update();
      } finally {
        this.updatingControls = false;
      }
      dampingChanged = this.previousCameraPosition.distanceToSquared(this.viewCamera.position) > 1e-10 ||
        this.previousControlTarget.distanceToSquared(this.controls.target) > 1e-10;
    }
    this.renderer.render(this.scene, this.viewCamera);
    if (this.cameraMode === 'walk' || dampingChanged) this.requestRender();
  };
}
