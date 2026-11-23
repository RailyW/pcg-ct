import {
  ACESFilmicToneMapping,
  AmbientLight,
  Color,
  DirectionalLight,
  Euler,
  GridHelper,
  Group,
  HemisphereLight,
  InstancedMesh,
  Matrix4,
  Mesh,
  PCFSoftShadowMap,
  PerspectiveCamera,
  Quaternion,
  Scene,
  SRGBColorSpace,
  Vector3,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { cellCenterToWorld, decodeVoxels, gridToWorld } from '../core';
import type { Connector, DioramaLayout, GridPoint } from '../core';
import type { ValidationReport } from '../validation';
import { PreviewResources, type SolidVoxelKind } from './preview-resources';

export interface PreviewResourceStats {
  geometries: number;
  materials: number;
  programs: number;
  instancedMeshes: number;
  rebuilds: number;
}

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function rampRise(connector: Connector, cell: GridPoint): number {
  const direction = connector.dir === 'east'
    ? { x: 1, z: 0 }
    : connector.dir === 'west'
      ? { x: -1, z: 0 }
      : connector.dir === 'south'
        ? { x: 0, z: 1 }
        : { x: 0, z: -1 };
  const next = connector.cells.find(
    (candidate) => candidate.x === cell.x + direction.x && candidate.z === cell.z + direction.z,
  );
  if (next !== undefined) return next.y - cell.y;
  const previous = connector.cells.find(
    (candidate) => candidate.x === cell.x - direction.x && candidate.z === cell.z - direction.z,
  );
  return previous === undefined ? 0 : cell.y - previous.y;
}

function insideZoneBody(cell: GridPoint, layout: DioramaLayout, zoneId: string): boolean {
  const zone = layout.zones.find((candidate) => candidate.id === zoneId);
  if (zone === undefined) return false;
  return (
    cell.x >= zone.aabb.min.x &&
    cell.x < zone.aabb.max.x &&
    cell.y >= zone.aabb.min.y &&
    cell.y < zone.aabb.max.y &&
    cell.z >= zone.aabb.min.z &&
    cell.z < zone.aabb.max.z
  );
}

export class DioramaPreview {
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(42, 1, 0.1, 500);
  private readonly renderer: WebGLRenderer;
  private readonly controls: OrbitControls;
  private readonly resources = new PreviewResources();
  private readonly grid = new GridHelper(64, 64, 0x8394a4, 0xaab6c1);
  private readonly resizeObserver: ResizeObserver;
  private content = new Group();
  private currentLayout: DioramaLayout | undefined;
  private frameId = 0;
  private rebuilds = 0;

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

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = Math.PI * 0.48;
    this.controls.minDistance = 8;
    this.controls.maxDistance = 110;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
    this.animate();
  }

  public rebuild(layout: DioramaLayout, report?: ValidationReport): void {
    this.clearContent();
    this.currentLayout = layout;
    this.content = new Group();
    this.content.name = `Diorama_${layout.seed}`;
    this.scene.add(this.content);
    const deadZones = report?.deadZones ?? layout.validation.deadZones;
    const deadCells: GridPoint[] = [];

    const connectorCells = new Map<string, Connector>();
    for (const connector of layout.connectors) {
      for (const cell of connector.cells) connectorCells.set(cellKey(cell), connector);
    }

    const grid = decodeVoxels(layout.voxels, layout.dims);
    const buckets = new Map<SolidVoxelKind, GridPoint[]>();
    for (let z = 0; z < grid.dims.z; z += 1) {
      for (let y = 0; y < grid.dims.y; y += 1) {
        for (let x = 0; x < grid.dims.x; x += 1) {
          const cell = { x, y, z };
          const kind = grid.get(cell);
          if (kind === 'empty') continue;
          if (deadZones.some((zoneId) => insideZoneBody(cell, layout, zoneId))) {
            deadCells.push(cell);
            continue;
          }
          const cells = buckets.get(kind) ?? [];
          cells.push(cell);
          buckets.set(kind, cells);
        }
      }
    }

    for (const [kind, cells] of buckets) {
      const mesh = new InstancedMesh(
        this.resources.boxGeometry,
        this.resources.voxelMaterial(kind),
        cells.length,
      );
      mesh.name = `Voxels_${kind}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const matrix = new Matrix4();
      cells.forEach((cell, index) => {
        const position = cellCenterToWorld(cell, layout.units);
        const scale = new Vector3(
          layout.units.cellSize,
          layout.units.layerHeight,
          layout.units.cellSize,
        );
        const rotation = new Quaternion();
        const connector = connectorCells.get(cellKey(cell));

        if (kind === 'ramp' && connector !== undefined) {
          const rise = rampRise(connector, cell);
          const angle = Math.atan2(rise * layout.units.layerHeight, layout.units.cellSize);
          const slopeLength = Math.hypot(layout.units.cellSize, rise * layout.units.layerHeight);
          if (connector.dir === 'east' || connector.dir === 'west') {
            rotation.setFromEuler(new Euler(0, 0, connector.dir === 'east' ? angle : -angle));
            scale.set(slopeLength, layout.units.layerHeight * 0.35, layout.units.cellSize);
          } else {
            rotation.setFromEuler(new Euler(connector.dir === 'north' ? angle : -angle, 0, 0));
            scale.set(layout.units.cellSize, layout.units.layerHeight * 0.35, slopeLength);
          }
        } else if (kind === 'ladder' || kind === 'shaft') {
          scale.set(layout.units.cellSize * 0.68, 0.09, layout.units.cellSize * 0.16);
        }

        matrix.compose(new Vector3(position.x, position.y, position.z), rotation, scale);
        mesh.setMatrixAt(index, matrix);
      });
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      this.content.add(mesh);
    }

    this.addDeadCells(layout, deadCells);
    this.addLadderRails(layout);
    this.addMarkers(layout);
    this.rebuilds += 1;
    this.resetCamera();
    this.renderer.render(this.scene, this.camera);
  }

  public resetCamera(): void {
    const layout = this.currentLayout;
    if (layout === undefined) return;
    const center = gridToWorld(
      { x: layout.dims.x / 2, y: 5, z: layout.dims.z / 2 },
      layout.units,
    );
    const span = Math.max(layout.dims.x, layout.dims.z) * layout.units.cellSize;
    this.camera.position.set(center.x + span * 0.68, center.y + span * 0.68, center.z + span * 0.9);
    this.controls.target.set(center.x, center.y, center.z);
    this.controls.update();
    this.grid.position.x = center.x;
    this.grid.position.z = center.z;
  }

  public getResourceStats(): PreviewResourceStats {
    let instancedMeshes = 0;
    this.content.traverse((object) => {
      if (object instanceof InstancedMesh) instancedMeshes += 1;
    });
    return {
      geometries: this.renderer.info.memory.geometries,
      materials: this.resources.materialCount,
      programs: this.renderer.info.programs?.length ?? 0,
      instancedMeshes,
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

  private addDeadCells(layout: DioramaLayout, cells: GridPoint[]): void {
    if (cells.length === 0) return;
    const mesh = new InstancedMesh(
      this.resources.boxGeometry,
      this.resources.deadZoneMaterial(),
      cells.length,
    );
    mesh.name = 'Voxels_unreachable';
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const matrix = new Matrix4();
    const rotation = new Quaternion();
    const scale = new Vector3(layout.units.cellSize, layout.units.layerHeight, layout.units.cellSize);
    cells.forEach((cell, index) => {
      const position = cellCenterToWorld(cell, layout.units);
      matrix.compose(new Vector3(position.x, position.y, position.z), rotation, scale);
      mesh.setMatrixAt(index, matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    this.content.add(mesh);
  }

  private addLadderRails(layout: DioramaLayout): void {
    for (const connector of layout.connectors) {
      if (connector.kind !== 'ladder' && connector.kind !== 'shaft') continue;
      const first = connector.cells[0];
      if (first === undefined) continue;
      const minY = Math.min(...connector.cells.map((cell) => cell.y));
      const maxY = Math.max(...connector.cells.map((cell) => cell.y));
      const center = cellCenterToWorld(first, layout.units);
      center.y = gridToWorld(
        { x: 0, y: (minY + maxY + 1) / 2, z: 0 },
        layout.units,
      ).y;
      for (const side of [-1, 1]) {
        const rail = new Mesh(this.resources.boxGeometry, this.resources.voxelMaterial(connector.kind));
        rail.name = `${connector.id}_rail`;
        rail.position.set(center.x + side * layout.units.cellSize * 0.28, center.y, center.z);
        rail.scale.set(0.08, (maxY - minY + 1) * layout.units.layerHeight, 0.08);
        rail.castShadow = true;
        this.content.add(rail);
      }
    }
  }

  private addMarkers(layout: DioramaLayout): void {
    for (const marker of layout.markers) {
      const position = cellCenterToWorld(marker.position, layout.units);
      const mesh = new Mesh(this.resources.markerGeometry, this.resources.markerMaterial(marker.kind));
      mesh.name = marker.id;
      mesh.position.set(position.x, position.y + 0.3, position.z);
      mesh.userData = { id: marker.id, kind: marker.kind };
      mesh.castShadow = true;
      this.content.add(mesh);
    }
  }

  private clearContent(): void {
    this.scene.remove(this.content);
    this.content.traverse((object) => {
      if (object instanceof InstancedMesh) object.dispose();
    });
    this.content.clear();
  }

  private resize(): void {
    const width = Math.max(this.container.clientWidth, 1);
    const height = Math.max(this.container.clientHeight, 1);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private readonly animate = (): void => {
    this.frameId = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };
}
