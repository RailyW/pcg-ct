import { gridToWorld } from '../core';
import type { LayoutUnits, WorldPoint } from '../core';
import type { MeshData } from './types';

type Point = readonly [number, number, number];

function subtract(left: WorldPoint, right: WorldPoint): Point {
  return [left.x - right.x, left.y - right.y, left.z - right.z];
}

function cross(left: Point, right: Point): Point {
  return [
    left[1] * right[2] - left[2] * right[1],
    left[2] * right[0] - left[0] * right[2],
    left[0] * right[1] - left[1] * right[0],
  ];
}

function dot(left: Point, right: Point): number {
  return left[0] * right[0] + left[1] * right[1] + left[2] * right[2];
}

function normalized(value: Point): Point {
  const length = Math.hypot(...value);
  if (length <= 1e-10) throw new Error('Degenerate mesh face.');
  return [value[0] / length, value[1] / length, value[2] / length];
}

/** Indexed triangle builder with flat semantic-face normals and optional position welding. */
export class MeshBuilder {
  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly indices: number[] = [];
  private readonly welded = new Map<string, number>();

  public constructor(private readonly weldPositions = false) {}

  public addQuad(
    vertices: readonly [WorldPoint, WorldPoint, WorldPoint, WorldPoint],
    outward: Point,
    minimizeSlope = false,
  ): void {
    const firstCross = cross(subtract(vertices[1], vertices[0]), subtract(vertices[2], vertices[0]));
    const secondCross = cross(subtract(vertices[2], vertices[0]), subtract(vertices[3], vertices[0]));
    const faceCross: Point = [
      firstCross[0] + secondCross[0],
      firstCross[1] + secondCross[1],
      firstCross[2] + secondCross[2],
    ];
    if (Math.hypot(...faceCross) <= 1e-10) {
      throw new Error(`Degenerate mesh face: ${JSON.stringify(vertices)}`);
    }
    const normal = normalized(faceCross);
    const ordered = dot(normal, outward) < 0
      ? [vertices[0], vertices[3], vertices[2], vertices[1]] as const
      : vertices;
    const orientedNormal: Point = dot(normal, outward) < 0
      ? [-normal[0], -normal[1], -normal[2]]
      : normal;
    const offsets = ordered.map((vertex) => this.vertex(vertex, orientedNormal)) as [number, number, number, number];
    const forward: readonly [readonly [number, number, number], readonly [number, number, number]] = [[0, 1, 2], [0, 2, 3]];
    const alternate: readonly [readonly [number, number, number], readonly [number, number, number]] = [[0, 1, 3], [1, 2, 3]];
    const triangles = minimizeSlope && this.slope(ordered, forward) > this.slope(ordered, alternate)
      ? alternate
      : forward;
    for (const [first, second, third] of triangles) {
      this.addTriangle(offsets[first] as number, offsets[second] as number, offsets[third] as number, outward, ordered);
    }
  }

  public addAxisBox(
    units: LayoutUnits,
    min: { x: number; y: number; z: number },
    max: { x: number; y: number; z: number },
  ): void {
    const point = (x: number, y: number, z: number): WorldPoint => gridToWorld({ x, y, z }, units);
    const northwest = point(min.x, max.y, min.z);
    const southwest = point(min.x, max.y, max.z);
    const southeast = point(max.x, max.y, max.z);
    const northeast = point(max.x, max.y, min.z);
    this.addQuad([northwest, southwest, southeast, northeast], [0, 1, 0]);
    this.addQuad(
      [point(min.x, min.y, min.z), point(max.x, min.y, min.z), point(max.x, min.y, max.z), point(min.x, min.y, max.z)],
      [0, -1, 0],
    );
    this.addQuad(
      [point(min.x, min.y, min.z), northwest, northeast, point(max.x, min.y, min.z)],
      [0, 0, -1],
    );
    this.addQuad(
      [point(max.x, min.y, min.z), northeast, southeast, point(max.x, min.y, max.z)],
      [1, 0, 0],
    );
    this.addQuad(
      [point(max.x, min.y, max.z), southeast, southwest, point(min.x, min.y, max.z)],
      [0, 0, 1],
    );
    this.addQuad(
      [point(min.x, min.y, max.z), southwest, northwest, point(min.x, min.y, min.z)],
      [-1, 0, 0],
    );
  }

  public get isEmpty(): boolean {
    return this.indices.length === 0;
  }

  public build(): MeshData {
    return {
      positions: new Float32Array(this.positions),
      normals: new Float32Array(this.normals),
      indices: new Uint32Array(this.indices),
    };
  }

  private slope(
    vertices: readonly [WorldPoint, WorldPoint, WorldPoint, WorldPoint],
    triangles: readonly (readonly [number, number, number])[],
  ): number {
    let maximum = 0;
    for (const [a, b, c] of triangles) {
      const normal = cross(
        subtract(vertices[b] as WorldPoint, vertices[a] as WorldPoint),
        subtract(vertices[c] as WorldPoint, vertices[a] as WorldPoint),
      );
      maximum = Math.max(maximum, Math.hypot(normal[0], normal[2]) / Math.max(Math.abs(normal[1]), 1e-10));
    }
    return maximum;
  }

  private vertex(point: WorldPoint, normal: Point): number {
    let key: string | undefined;
    if (this.weldPositions) {
      key = `${point.x.toFixed(6)},${point.y.toFixed(6)},${point.z.toFixed(6)}`;
      const existing = this.welded.get(key);
      if (existing !== undefined) return existing;
    }
    const index = this.positions.length / 3;
    this.positions.push(point.x, point.y, point.z);
    this.normals.push(...normal);
    if (key !== undefined) this.welded.set(key, index);
    return index;
  }

  private addTriangle(
    first: number,
    second: number,
    third: number,
    outward: Point,
    quad: readonly [WorldPoint, WorldPoint, WorldPoint, WorldPoint],
  ): void {
    if (first === second || first === third || second === third) {
      throw new Error('Degenerate mesh triangle: repeated vertex.');
    }
    const firstOffset = first * 3;
    const secondOffset = second * 3;
    const thirdOffset = third * 3;
    const ax = (this.positions[secondOffset] as number) - (this.positions[firstOffset] as number);
    const ay = (this.positions[secondOffset + 1] as number) - (this.positions[firstOffset + 1] as number);
    const az = (this.positions[secondOffset + 2] as number) - (this.positions[firstOffset + 2] as number);
    const bx = (this.positions[thirdOffset] as number) - (this.positions[firstOffset] as number);
    const by = (this.positions[thirdOffset + 1] as number) - (this.positions[firstOffset + 1] as number);
    const bz = (this.positions[thirdOffset + 2] as number) - (this.positions[firstOffset + 2] as number);
    const areaX = ay * bz - az * by;
    const areaY = az * bx - ax * bz;
    const areaZ = ax * by - ay * bx;
    if (Math.hypot(areaX, areaY, areaZ) <= 1e-9) {
      const points: [WorldPoint, WorldPoint, WorldPoint] = [
        {
          x: this.positions[firstOffset] as number,
          y: this.positions[firstOffset + 1] as number,
          z: this.positions[firstOffset + 2] as number,
        },
        {
          x: this.positions[secondOffset] as number,
          y: this.positions[secondOffset + 1] as number,
          z: this.positions[secondOffset + 2] as number,
        },
        {
          x: this.positions[thirdOffset] as number,
          y: this.positions[thirdOffset + 1] as number,
          z: this.positions[thirdOffset + 2] as number,
        },
      ];
      throw new Error(`Degenerate mesh triangle: ${JSON.stringify(points)}; quad near ${JSON.stringify(quad[0])}.`);
    }
    if (areaX * outward[0] + areaY * outward[1] + areaZ * outward[2] < 0) {
      this.indices.push(first, third, second);
    } else {
      this.indices.push(first, second, third);
    }
  }
}

export function mergeMeshData(meshes: readonly MeshData[]): MeshData {
  let positionCount = 0;
  let normalCount = 0;
  let indexCount = 0;
  for (const mesh of meshes) {
    positionCount += mesh.positions.length;
    normalCount += mesh.normals.length;
    indexCount += mesh.indices.length;
  }
  const positions = new Float32Array(positionCount);
  const normals = new Float32Array(normalCount);
  const indices = new Uint32Array(indexCount);
  let positionOffset = 0;
  let normalOffset = 0;
  let indexOffset = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, positionOffset);
    normals.set(mesh.normals, normalOffset);
    const vertexOffset = positionOffset / 3;
    for (let index = 0; index < mesh.indices.length; index += 1) {
      indices[indexOffset + index] = (mesh.indices[index] as number) + vertexOffset;
    }
    positionOffset += mesh.positions.length;
    normalOffset += mesh.normals.length;
    indexOffset += mesh.indices.length;
  }
  return { positions, normals, indices };
}
