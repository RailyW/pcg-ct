import { decodeVoxels } from '../core';
import type {
  Connector,
  Diagnostic,
  DioramaLayout,
  GridDimensions,
  GridPoint,
  Marker,
  VoxelGrid,
  Zone,
} from '../core';

const LAYER_HEIGHT = 0.5;
const CARDINAL_DIRECTIONS = [
  { x: 1, z: 0 },
  { x: -1, z: 0 },
  { x: 0, z: 1 },
  { x: 0, z: -1 },
] as const;

export interface ValidationScene {
  dims: GridDimensions;
  grid: VoxelGrid;
  zones: Zone[];
  connectors: Connector[];
  markers: Marker[];
  agent: DioramaLayout['agent'];
}

export interface ValidationReport {
  reachable: boolean;
  deadZones: string[];
  deadMarkers: string[];
  deadCells: GridPoint[];
  reachableCells: GridPoint[];
  orphanCells: GridPoint[];
  reachableZoneIds: string[];
  standableZoneIds: string[];
  diagnostics: Diagnostic[];
}

function cellKey(point: GridPoint): string {
  return `${point.x},${point.y},${point.z}`;
}

function insideGrid(point: GridPoint, dims: GridDimensions): boolean {
  return (
    point.x >= 0 &&
    point.y >= 0 &&
    point.z >= 0 &&
    point.x < dims.x &&
    point.y < dims.y &&
    point.z < dims.z
  );
}

function isSupportingKind(kind: ReturnType<VoxelGrid['get']>): boolean {
  return kind !== 'empty' && kind !== 'ladder' && kind !== 'shaft';
}

function hasHeadroom(scene: ValidationScene, point: GridPoint, layers: number): boolean {
  if (point.y + layers > scene.dims.y) return false;
  for (let offset = 0; offset < layers; offset += 1) {
    if (scene.grid.get({ x: point.x, y: point.y + offset, z: point.z }) !== 'empty') return false;
  }
  return true;
}

function insideZoneFloor(point: GridPoint, zone: Zone): boolean {
  return (
    point.y === zone.floorY &&
    point.x >= zone.aabb.min.x &&
    point.x < zone.aabb.max.x &&
    point.z >= zone.aabb.min.z &&
    point.z < zone.aabb.max.z
  );
}

function horizontalDistance(left: GridPoint, right: GridPoint): number {
  return Math.abs(left.x - right.x) + Math.abs(left.z - right.z);
}

export function validateScene(scene: ValidationScene): ValidationReport {
  const headroomLayers = Math.ceil(scene.agent.height / LAYER_HEIGHT);
  const stepLayers = Math.ceil(scene.agent.stepHeight / LAYER_HEIGHT);
  const standable = new Map<string, GridPoint>();
  const points = new Map<string, GridPoint>();
  const graph = new Map<string, Set<string>>();
  const zoneNodes = new Map<string, Set<string>>();
  const nodeZones = new Map<string, string>();
  const connectorNodes = new Set<string>();
  const diagnostics: Diagnostic[] = [];

  const addNode = (point: GridPoint): string => {
    const key = cellKey(point);
    points.set(key, point);
    if (!graph.has(key)) graph.set(key, new Set());
    return key;
  };
  const addEdge = (left: string, right: string): void => {
    if (left === right || !graph.has(left) || !graph.has(right)) return;
    (graph.get(left) as Set<string>).add(right);
    (graph.get(right) as Set<string>).add(left);
  };

  for (let z = 0; z < scene.dims.z; z += 1) {
    for (let y = 1; y < scene.dims.y; y += 1) {
      for (let x = 0; x < scene.dims.x; x += 1) {
        const point = { x, y, z };
        if (scene.grid.get(point) !== 'empty') continue;
        if (!isSupportingKind(scene.grid.get({ x, y: y - 1, z }))) continue;
        if (!hasHeadroom(scene, point, headroomLayers)) continue;
        standable.set(addNode(point), point);
      }
    }
  }

  for (const zone of scene.zones) zoneNodes.set(zone.id, new Set());
  for (const [key, point] of standable) {
    const zone = scene.zones.find((candidate) => insideZoneFloor(point, candidate));
    if (zone === undefined) continue;
    (zoneNodes.get(zone.id) as Set<string>).add(key);
    nodeZones.set(key, zone.id);
  }

  for (const [key, point] of standable) {
    for (const direction of CARDINAL_DIRECTIONS) {
      for (let heightOffset = -stepLayers; heightOffset <= stepLayers; heightOffset += 1) {
        const neighbor = {
          x: point.x + direction.x,
          y: point.y + heightOffset,
          z: point.z + direction.z,
        };
        const neighborKey = cellKey(neighbor);
        if (standable.has(neighborKey)) addEdge(key, neighborKey);
      }
    }
  }

  for (const connector of scene.connectors) {
    const vertical = connector.kind === 'ladder' || connector.kind === 'shaft';
    const validConnectorNodes: string[] = [];
    let invalidCells = 0;

    for (const cell of connector.cells) {
      const point = vertical ? cell : { x: cell.x, y: cell.y + 1, z: cell.z };
      const valid =
        scene.grid.get(cell) === connector.kind &&
        insideGrid(point, scene.dims) &&
        (vertical || standable.has(cellKey(point)));
      if (!valid) {
        invalidCells += 1;
        continue;
      }
      const key = addNode(point);
      validConnectorNodes.push(key);
      connectorNodes.add(key);
    }

    for (const left of validConnectorNodes) {
      const leftPoint = points.get(left) as GridPoint;
      for (const right of validConnectorNodes) {
        const rightPoint = points.get(right) as GridPoint;
        if (
          vertical
            ? leftPoint.x === rightPoint.x &&
              leftPoint.z === rightPoint.z &&
              Math.abs(leftPoint.y - rightPoint.y) === 1
            : horizontalDistance(leftPoint, rightPoint) === 1 &&
              Math.abs(leftPoint.y - rightPoint.y) <= stepLayers
        ) {
          addEdge(left, right);
        }
      }
    }

    if (vertical) {
      for (const zoneId of [connector.from, connector.to]) {
        for (const zoneNode of zoneNodes.get(zoneId) ?? []) {
          const zonePoint = points.get(zoneNode) as GridPoint;
          for (const climbNode of validConnectorNodes) {
            const climbPoint = points.get(climbNode) as GridPoint;
            if (zonePoint.y === climbPoint.y && horizontalDistance(zonePoint, climbPoint) === 1) {
              addEdge(zoneNode, climbNode);
            }
          }
        }
      }
    } else {
      for (const zoneId of [connector.from, connector.to]) {
        const touchesDeclaredZone = validConnectorNodes.some((connectorNode) => {
          const connectorPoint = points.get(connectorNode) as GridPoint;
          return [...(zoneNodes.get(zoneId) ?? [])].some((zoneNode) => {
            const zonePoint = points.get(zoneNode) as GridPoint;
            return (
              horizontalDistance(connectorPoint, zonePoint) === 1 &&
              Math.abs(connectorPoint.y - zonePoint.y) <= stepLayers
            );
          });
        });
        if (!touchesDeclaredZone) {
          diagnostics.push({
            code: 'connector-endpoint',
            severity: 'warning',
            message: `Connector ${connector.id} 的端点与声明的 Zone ${zoneId} 不相邻。`,
            zoneId,
          });
        }
      }
    }

    if (invalidCells > 0) {
      diagnostics.push({
        code: 'broken-connector',
        severity: 'error',
        message: `Connector ${connector.id} 有 ${invalidCells} 个体素缺失、类型不符或净空不足。`,
      });
    }
  }

  const entrance = scene.markers.find((marker) => marker.kind === 'entrance');
  const entranceKey = entrance === undefined ? undefined : cellKey(entrance.position);
  const reached = new Set<string>();
  if (entrance === undefined) {
    diagnostics.push({ code: 'missing-entrance', severity: 'error', message: '缺少入口标记。' });
  } else if (entranceKey === undefined || !standable.has(entranceKey)) {
    diagnostics.push({
      code: 'blocked-entrance',
      severity: 'error',
      message: '入口没有脚下支撑或头顶净空不足。',
      cell: entrance.position,
    });
  } else {
    reached.add(entranceKey);
    const queue = [entranceKey];
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index] as string;
      for (const neighbor of graph.get(current) ?? []) {
        if (reached.has(neighbor)) continue;
        reached.add(neighbor);
        queue.push(neighbor);
      }
    }
  }

  const deadZones: string[] = [];
  const deadCells: GridPoint[] = [];
  const reachableZoneIds: string[] = [];
  const standableZoneIds: string[] = [];
  for (const zone of scene.zones) {
    const nodes = [...(zoneNodes.get(zone.id) ?? [])];
    const unreachable = nodes.filter((key) => !reached.has(key));
    if (nodes.length > 0) standableZoneIds.push(zone.id);
    if (nodes.some((key) => reached.has(key))) reachableZoneIds.push(zone.id);
    if (nodes.length === 0 || unreachable.length > 0) {
      deadZones.push(zone.id);
      for (const key of unreachable) deadCells.push(points.get(key) as GridPoint);
      diagnostics.push({
        code: 'unreachable-zone',
        severity: 'error',
        message: nodes.length === 0
          ? `Zone ${zone.id} 没有满足支撑与净空要求的可站立格。`
          : `Zone ${zone.id} 有 ${unreachable.length} 个可站立格从入口不可达。`,
        zoneId: zone.id,
      });
    }
  }

  const deadMarkers = scene.markers
    .filter((marker) => !reached.has(cellKey(marker.position)))
    .map((marker) => marker.id);
  for (const markerId of deadMarkers) {
    diagnostics.push({
      code: 'unreachable-marker',
      severity: 'error',
      message: `标记点 ${markerId} 从入口不可达或净空不足。`,
    });
  }

  const orphanCells = [...standable.entries()]
    .filter(([key]) => !reached.has(key) && !nodeZones.has(key) && !connectorNodes.has(key))
    .map(([, point]) => point);
  if (orphanCells.length > 0) {
    diagnostics.push({
      code: 'orphan-surfaces',
      severity: 'warning',
      message: `${orphanCells.length} 个不属于 Zone 或 Connector 的可站立格未从入口连通。`,
    });
  }

  return {
    reachable: deadZones.length === 0 && deadMarkers.length === 0 && entrance !== undefined,
    deadZones,
    deadMarkers,
    deadCells,
    reachableCells: [...reached].map((key) => points.get(key) as GridPoint),
    orphanCells,
    reachableZoneIds,
    standableZoneIds,
    diagnostics,
  };
}

export function validateAccessibility(layout: DioramaLayout): ValidationReport {
  return validateScene({
    dims: layout.dims,
    grid: decodeVoxels(layout.voxels, layout.dims),
    zones: layout.zones,
    connectors: layout.connectors,
    markers: layout.markers,
    agent: layout.agent,
  });
}
