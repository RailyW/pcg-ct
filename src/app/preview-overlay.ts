import {
  BoxGeometry,
  BufferGeometry,
  Color,
  ConeGeometry,
  Float32BufferAttribute,
  Group,
  InstancedMesh,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Matrix4,
  MeshBasicMaterial,
  OctahedronGeometry,
  Quaternion,
  Scene,
  Vector3,
} from 'three';
import type { Material } from 'three';
import { gridToWorld } from '../core';
import type { Connector, DioramaLayout, GridPoint, LayoutLock } from '../core';

export interface OverlayState {
  visible: boolean;
  pathSegments: number;
  doors: number;
  keys: number;
  shortcuts: number;
  drops: number;
}

const STAGE_COLORS = [
  0xffb000,
  0xff5d73,
  0x5ad2ff,
  0x8b5cf6,
  0x22c55e,
  0xf97316,
  0x14b8a6,
  0xec4899,
] as const;
const SHORTCUT_COLOR = 0x0ea5e9;
const DROP_COLOR = 0xf59e0b;

function colorForStage(stage: number): number {
  return STAGE_COLORS[((stage % STAGE_COLORS.length) + STAGE_COLORS.length) % STAGE_COLORS.length] as number;
}

function cellWorld(cell: GridPoint, layout: DioramaLayout, heightOffset = 0): Vector3 {
  const point = gridToWorld(
    { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 },
    layout.units,
  );
  return new Vector3(point.x, point.y + heightOffset, point.z);
}

function connectorEndpoints(
  connector: Connector,
  layout: DioramaLayout,
): { start: Vector3; end: Vector3 } | undefined {
  const first = connector.cells[0];
  const last = connector.cells.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
  const drop = connector.kind === 'drop';
  const height = (cell: GridPoint): number => {
    if (vertical || drop) return cell.y * layout.units.layerHeight + 0.12;
    return (cell.y + 1) * layout.units.layerHeight + 0.12;
  };
  const start = cellWorld(first, layout, height(first) - first.y * layout.units.layerHeight);
  const end = cellWorld(last, layout, height(last) - last.y * layout.units.layerHeight);
  return { start, end };
}

function lockColor(keyId: string | undefined, locks: readonly LayoutLock[]): number | undefined {
  if (keyId === undefined) return undefined;
  return locks.find((lock) => lock.keyId === keyId)?.color;
}

interface ArrowHead {
  start: Vector3;
  end: Vector3;
  color: number;
}

/** Optional 3D motion overlay: stage-coloured critical path, coloured keys/doors,
 * dashed shortcut arrows and short drop arrows. */
export class PreviewOverlay {
  private readonly group = new Group();
  private readonly geometries: BufferGeometry[] = [];
  private readonly materials: Material[] = [];
  private pathSegments = 0;
  private doorMeshes = 0;
  private keyMeshes = 0;
  private shortcutArrows = 0;
  private dropArrows = 0;
  private visible = true;

  public constructor(private readonly scene: Scene) {
    this.group.name = 'MissionOverlay';
    this.scene.add(this.group);
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.group.visible = visible;
  }

  public state(): OverlayState {
    return {
      visible: this.visible,
      pathSegments: this.pathSegments,
      doors: this.doorMeshes,
      keys: this.keyMeshes,
      shortcuts: this.shortcutArrows,
      drops: this.dropArrows,
    };
  }

  public update(layout: DioramaLayout): void {
    this.clear();
    this.drawCriticalPath(layout);
    this.drawLocksAndKeys(layout);
    this.drawShortcuts(layout);
    this.group.visible = this.visible;
  }

  public dispose(): void {
    this.clear();
    this.scene.remove(this.group);
    this.geometries.length = 0;
    this.materials.length = 0;
  }

  private clear(): void {
    for (const child of [...this.group.children]) {
      this.group.remove(child);
      if (child instanceof InstancedMesh) child.dispose();
    }
    for (const geometry of this.geometries) geometry.dispose();
    for (const material of this.materials) material.dispose();
    this.geometries.length = 0;
    this.materials.length = 0;
    this.pathSegments = 0;
    this.doorMeshes = 0;
    this.keyMeshes = 0;
    this.shortcutArrows = 0;
    this.dropArrows = 0;
  }

  private track<T extends BufferGeometry>(geometry: T): T {
    this.geometries.push(geometry);
    return geometry;
  }

  private trackMaterial<T extends Material>(material: T): T {
    this.materials.push(material);
    return material;
  }

  private drawCriticalPath(layout: DioramaLayout): void {
    const progression = layout.validation.progression;
    const path = progression.criticalPath;
    if (path.length < 2) return;
    const stageByCell = new Map<string, number>();
    for (const entry of progression.cellStages) {
      stageByCell.set(`${entry.cell.x},${entry.cell.y},${entry.cell.z}`, entry.stage);
    }
    const positions: number[] = [];
    const colors: number[] = [];
    for (let index = 1; index < path.length; index += 1) {
      const from = path[index - 1] as GridPoint;
      const to = path[index] as GridPoint;
      const key = `${from.x},${from.y},${from.z}`;
      const color = new Color(colorForStage(stageByCell.get(key) ?? 0));
      const start = cellWorld(from, layout, 0.18);
      const end = cellWorld(to, layout, 0.18);
      positions.push(start.x, start.y, start.z, end.x, end.y, end.z);
      colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
      this.pathSegments += 1;
    }
    const geometry = this.track(new BufferGeometry());
    geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
    const material = this.trackMaterial(new LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      toneMapped: false,
    }));
    const lines = new LineSegments(geometry, material);
    lines.name = 'Overlay_CriticalPath';
    lines.renderOrder = 20;
    this.group.add(lines);
  }

  private drawLocksAndKeys(layout: DioramaLayout): void {
    const doorCount = layout.locks.reduce((count, lock) => count + lock.cells.length, 0);
    const keyCount = layout.markers.filter((marker) => marker.kind === 'key').length;
    if (doorCount + keyCount === 0) return;
    const material = this.trackMaterial(new MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.6,
      depthWrite: false,
      toneMapped: false,
    }));
    const matrix = new Matrix4();
    const position = new Vector3();
    const scale = new Vector3(1, layout.units.layerHeight, 1);
    const rotation = new Quaternion();
    const color = new Color();

    if (doorCount > 0) {
      const geometry = this.track(new BoxGeometry(1, 1, 1));
      const doors = new InstancedMesh(geometry, material, doorCount);
      doors.name = 'Overlay_Doors';
      doors.renderOrder = 15;
      let instance = 0;
      for (const lock of layout.locks) {
        color.setHex(lock.color);
        for (const cell of lock.cells) {
          const center = gridToWorld(
            { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 },
            layout.units,
          );
          position.set(center.x, center.y, center.z);
          matrix.compose(position, rotation, scale);
          doors.setMatrixAt(instance, matrix);
          doors.setColorAt(instance, color);
          instance += 1;
          this.doorMeshes += 1;
        }
      }
      doors.instanceMatrix.needsUpdate = true;
      if (doors.instanceColor !== null) doors.instanceColor.needsUpdate = true;
      this.group.add(doors);
    }

    if (keyCount > 0) {
      const geometry = this.track(new OctahedronGeometry(0.3, 0));
      const keys = new InstancedMesh(geometry, material, keyCount);
      keys.name = 'Overlay_Keys';
      keys.renderOrder = 16;
      let instance = 0;
      for (const marker of layout.markers) {
        if (marker.kind !== 'key') continue;
        const center = cellWorld(marker.position, layout, 0.75);
        matrix.makeTranslation(center.x, center.y, center.z);
        keys.setMatrixAt(instance, matrix);
        color.setHex(lockColor(marker.keyId, layout.locks) ?? 0xf1c40f);
        keys.setColorAt(instance, color);
        instance += 1;
        this.keyMeshes += 1;
      }
      keys.instanceMatrix.needsUpdate = true;
      if (keys.instanceColor !== null) keys.instanceColor.needsUpdate = true;
      this.group.add(keys);
    }
  }

  private drawShortcuts(layout: DioramaLayout): void {
    const shortcutPositions: number[] = [];
    const shortcutDistances: number[] = [];
    const dropPositions: number[] = [];
    const arrowHeads: ArrowHead[] = [];
    for (const connector of layout.connectors) {
      const endpoints = connectorEndpoints(connector, layout);
      if (endpoints === undefined) continue;
      if (connector.shortcut !== undefined) {
        const reversed = connector.shortcut.opensFrom === connector.to;
        const start = reversed ? endpoints.end : endpoints.start;
        const end = reversed ? endpoints.start : endpoints.end;
        if (start.distanceTo(end) < 0.2) continue;
        shortcutPositions.push(start.x, start.y, start.z, end.x, end.y, end.z);
        shortcutDistances.push(0, start.distanceTo(end));
        arrowHeads.push({ start, end, color: SHORTCUT_COLOR });
        this.shortcutArrows += 1;
      } else if (connector.kind === 'drop') {
        const { start, end } = endpoints;
        dropPositions.push(start.x, start.y, start.z, end.x, end.y, end.z);
        if (start.distanceToSquared(end) >= 1e-8) arrowHeads.push({ start, end, color: DROP_COLOR });
        this.dropArrows += 1;
      }
    }

    if (shortcutPositions.length > 0) {
      const geometry = this.track(new BufferGeometry());
      geometry.setAttribute('position', new Float32BufferAttribute(shortcutPositions, 3));
      geometry.setAttribute('lineDistance', new Float32BufferAttribute(shortcutDistances, 1));
      geometry.computeBoundingSphere();
      const material = this.trackMaterial(new LineDashedMaterial({
        color: SHORTCUT_COLOR,
        dashSize: 0.35,
        gapSize: 0.22,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        toneMapped: false,
      }));
      const lines = new LineSegments(geometry, material);
      lines.name = 'Overlay_Shortcuts';
      lines.renderOrder = 21;
      this.group.add(lines);
    }

    if (dropPositions.length > 0) {
      const geometry = this.track(new BufferGeometry());
      geometry.setAttribute('position', new Float32BufferAttribute(dropPositions, 3));
      const material = this.trackMaterial(new LineBasicMaterial({
        color: DROP_COLOR,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
        toneMapped: false,
      }));
      const lines = new LineSegments(geometry, material);
      lines.name = 'Overlay_Drops';
      lines.renderOrder = 21;
      this.group.add(lines);
    }

    this.drawArrowHeads(arrowHeads);
  }

  private drawArrowHeads(heads: readonly ArrowHead[]): void {
    if (heads.length === 0) return;
    const geometry = this.track(new ConeGeometry(0.14, 0.36, 8));
    const material = this.trackMaterial(new MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      depthTest: false,
      toneMapped: false,
    }));
    const mesh = new InstancedMesh(geometry, material, heads.length);
    mesh.name = 'Overlay_ArrowHeads';
    mesh.renderOrder = 22;
    const up = new Vector3(0, 1, 0);
    const direction = new Vector3();
    const position = new Vector3();
    const scale = new Vector3(1, 1, 1);
    const quaternion = new Quaternion();
    const matrix = new Matrix4();
    const color = new Color();
    for (const [instance, head] of heads.entries()) {
      direction.subVectors(head.end, head.start).normalize();
      position.copy(head.end).addScaledVector(direction, -0.14);
      quaternion.setFromUnitVectors(up, direction);
      matrix.compose(position, quaternion, scale);
      mesh.setMatrixAt(instance, matrix);
      color.setHex(head.color);
      mesh.setColorAt(instance, color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor !== null) mesh.instanceColor.needsUpdate = true;
    this.group.add(mesh);
  }
}
