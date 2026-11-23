import type { GridPoint } from './layout';

export interface Diagnostic {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  zoneId?: string;
  cell?: GridPoint;
}
