import { decodeVoxels } from '../core';
import type { DioramaLayout } from '../core';
import { checkInvariants } from './invariants';
import { solveProgression } from './progression';
import { buildTraversalGraph, findLockBreachesLazy } from './walk-graph';
import type { ValidationReport, ValidationScene } from './types';

export function validateScene(scene: ValidationScene): ValidationReport {
  const strict = buildTraversalGraph(scene, 'strict');
  const solve = solveProgression(strict, scene);
  const lazy = findLockBreachesLazy(scene, strict.diagnostics);
  return checkInvariants(scene, strict, undefined, solve, lazy);
}

export function validateAccessibility(layout: DioramaLayout): ValidationReport {
  return validateScene(validationSceneFromLayout(layout));
}

export function validationSceneFromLayout(layout: DioramaLayout): ValidationScene {
  return {
    dims: layout.dims,
    grid: decodeVoxels(layout.voxels, layout.dims),
    zones: layout.zones,
    connectors: layout.connectors,
    locks: layout.locks,
    markers: layout.markers,
    agent: layout.agent,
    mission: layout.mission,
  };
}

export { cellKey, buildTraversalGraph, findLockBreachesLazy, jumpTrajectoryHeight, supercoverColumns } from './walk-graph';
export { reach, headroomLayers, stackGapLayers } from './physics';
export { solveProgression, solveMissionStages } from './progression';
export { flood, shortestPath, walkingDistance, walkingPathBetweenZones, zoneAnchorCell } from './search';
export { findLockBreaches } from './invariants';
export { zoneStandingFace } from './coarse';
export type { LockBreach, ProgressionSolve, TraversalGraph, ValidationReport, ValidationScene } from './types';
