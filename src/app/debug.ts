import type { PreviewResourceStats } from './preview';

export interface PreviewDebugSummary {
  seed: string;
  reachable: boolean;
  deadZones: string[];
  zones: number;
  connectors: number;
}

declare global {
  interface Window {
    __DIORAMA_DEBUG__?: {
      rebuild: () => void;
      setSeed: (seed: string) => void;
      stats: () => PreviewResourceStats;
      summary: () => PreviewDebugSummary;
    };
  }
}

export {};
