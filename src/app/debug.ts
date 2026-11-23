import type { PreviewResourceStats } from './preview';
import type { WalkerState } from './walker';

export interface PreviewDebugSummary {
  seed: string;
  reachable: boolean;
  deadZones: string[];
  zones: number;
  connectors: number;
  visualTriangles: number;
  voxelBoxTriangles: number;
}

declare global {
  interface Window {
    __DIORAMA_DEBUG__?: {
      rebuild: () => void;
      setSeed: (seed: string) => void;
      stats: () => PreviewResourceStats;
      summary: () => PreviewDebugSummary;
      startWalk: () => void;
      stopWalk: () => void;
      walkState: () => WalkerState;
      layoutJson: () => string;
      importLayout: (json: string) => void;
    };
  }
}

export {};
