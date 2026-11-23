import type { PreviewResourceStats } from './preview';

declare global {
  interface Window {
    __DIORAMA_DEBUG__?: {
      rebuild: () => void;
      stats: () => PreviewResourceStats;
    };
  }
}

export {};
