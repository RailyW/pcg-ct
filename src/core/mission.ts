export const MISSION_NODE_ROLES = [
  'entrance',
  'goal',
  'key',
  'lock',
  'vista',
  'hub',
  'normal',
] as const;
export type MissionNodeRole = (typeof MISSION_NODE_ROLES)[number];

export const MISSION_EDGE_KINDS = ['open', 'locked', 'oneWay', 'shortcut'] as const;
export type MissionEdgeKind = (typeof MISSION_EDGE_KINDS)[number];

export interface MissionNode {
  id: string;
  role: MissionNodeRole;
  progress: number;
  tier: number;
}

export interface MissionEdge {
  id: string;
  from: string;
  to: string;
  kind: MissionEdgeKind;
  keyId?: string;
  opensFrom?: string;
}

export interface MissionGraph {
  nodes: MissionNode[];
  edges: MissionEdge[];
}
