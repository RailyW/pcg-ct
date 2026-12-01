import { describe, expect, it } from 'vitest';
import { CapsuleController } from '../../src/app/walker';
import type { Connector } from '../../src/core';
import { generateDiorama } from '../../src/generation';
import { verticalEndpoints } from '../../src/meshing';
import {
  approachZoneEndpoint,
  buildWorld,
  climbBothWays,
  followPath,
  templateWalkKind,
  traverseDrop,
} from '../helpers/walker';
import type { TemplateWalkKind } from '../helpers/walker';

describe('capsule roaming seed sweep (scale)', () => {
  // Moved from tests/walker.test.ts to keep the fast suite inside its budget;
  // assertions and the 120s timeout are unchanged.
  it('walks every connector on five fixed seeds and covers every template', () => {
    const required: TemplateWalkKind[] = [
      'bridge',
      'straightStair',
      'sideLadder',
      'stackLadder',
      'dropLedge',
      'stackDrop',
    ];
    const covered = new Set<TemplateWalkKind>();
    let tested = 0;
    for (let seedIndex = 0; seedIndex < 5; seedIndex += 1) {
      const { layout } = generateDiorama(`exp-${seedIndex}`);
      const groups = new Map<string, Connector[]>();
      for (const connector of layout.connectors) {
        const parts = groups.get(connector.edgeId) ?? [];
        parts.push(connector);
        groups.set(connector.edgeId, parts);
      }
      for (const parts of groups.values()) {
        const kind = templateWalkKind(layout, parts);
        covered.add(kind);
        tested += 1;
        for (const drop of parts.filter((part) => part.kind === 'drop')) traverseDrop(layout, drop);
        for (const vertical of parts.filter((part) => part.kind === 'ladder' || part.kind === 'shaft')) {
          const endpoints = verticalEndpoints(vertical);
          const lower = kind === 'sideLadder' && endpoints !== undefined
            ? approachZoneEndpoint(layout, vertical, endpoints.lower)
            : undefined;
          const upper = kind === 'sideLadder' && endpoints !== undefined
            ? approachZoneEndpoint(layout, vertical, endpoints.upper)
            : undefined;
          climbBothWays(layout, vertical, lower, false, upper);
        }
        for (const horizontal of parts.filter((part) =>
          part.kind === 'bridge' || part.kind === 'ramp' || part.kind === 'stair')) {
          const laneLength = horizontal.cells.length / layout.params.connectorWidth;
          expect(Number.isInteger(laneLength), `${layout.seed} ${horizontal.id} lane count`).toBe(true);
          for (let lane = 0; lane < layout.params.connectorWidth; lane += 1) {
            const cells = horizontal.cells.slice(lane * laneLength, (lane + 1) * laneLength);
            const controller = new CapsuleController(layout, buildWorld(layout, true));
            followPath(controller, layout, cells, `${layout.seed} ${horizontal.id} lane ${lane} forward`);
            followPath(controller, layout, [...cells].reverse(), `${layout.seed} ${horizontal.id} lane ${lane} reverse`);
            controller.dispose();
          }
        }
      }
    }
    expect(tested).toBeGreaterThan(0);
    expect([...covered].sort(), 'five-seed template coverage').toEqual([...required].sort());
  }, 120000);
});
