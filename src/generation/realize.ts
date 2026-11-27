import type { LayoutLock } from '../core';
import { computeEnclosures } from './isolation';
import { instantiatePlacedConnection } from './templates';
import type { GenContext, GenerationPass } from './types';

const LOCK_COLORS = [0xe74c3c, 0x3498db, 0xf1c40f, 0x9b59b6] as const;

export const realizePass: GenerationPass = {
  id: 'realize',
  run(ctx: GenContext): void {
    // Enclosure decisions change covered template geometry, so they must be
    // resolved before instantiation; the enclose pass only writes them out.
    computeEnclosures(ctx);
    ctx.connectors = [];
    ctx.locks = [];
    for (const edge of ctx.mission.edges) {
      const placed = ctx.connections.get(edge.id);
      if (placed === undefined) throw new Error(`Missing placed template for mission edge ${edge.id}.`);
      const connectors = instantiatePlacedConnection(placed, ctx.grid);
      ctx.connectors.push(...connectors);
      const primary = connectors.find((connector) => connector.lockId !== undefined);
      if (edge.kind === 'locked' && edge.keyId !== undefined && primary?.lockId !== undefined) {
        const lock: LayoutLock = {
          id: primary.lockId,
          keyId: edge.keyId,
          color: LOCK_COLORS[ctx.locks.length % LOCK_COLORS.length] as number,
          connectorId: primary.id,
          cells: placed.doorCells.map((cell) => ({ ...cell })),
        };
        ctx.locks.push(lock);
      }
    }
  },
};
