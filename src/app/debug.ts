import type { WorldPoint } from '../core';
import type { DoorGroupState } from './collision-world';
import type { OverlayState } from './preview-overlay';
import type { PreviewResourceStats } from './preview';
import type { WalkerState } from './walker';

export interface CameraDebugState {
  fov: number;
  position: WorldPoint;
  forward: WorldPoint;
}

export interface OverlayDebugState extends OverlayState {
  panelVisible: boolean;
}

export interface PreviewDebugSummary {
  seed: string;
  reachable: boolean;
  deadZones: string[];
  zones: number;
  connectors: number;
  visualTriangles: number;
  voxelBoxTriangles: number;
  locks: number;
  keys: number;
  shortcuts: number;
  overlay: OverlayState;
  panelVisible: boolean;
}

declare global {
  interface Window {
    __DIORAMA_DEBUG__?: {
      rebuild: () => void;
      ready?: () => Promise<void>;
      setSeed: (seed: string) => void;
      stats: () => PreviewResourceStats;
      summary: () => PreviewDebugSummary;
      startWalk: () => void;
      stopWalk: () => void;
      walkState: () => WalkerState;
      inventory: () => string[];
      doors: () => DoorGroupState[];
      overlay: () => OverlayDebugState;
      setOverlay: (visible: boolean) => void;
      setLockPanel: (visible: boolean) => void;
      placeWalker: (feet: WorldPoint, yaw: number) => void;
      cameraState: () => CameraDebugState;
      layoutJson: () => string;
      importLayout: (json: string) => void;
    };
  }
}

export {};
