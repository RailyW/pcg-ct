import type { DioramaParams } from './layout';

export type ParameterGroup =
  | 'map'
  | 'footprint'
  | 'massing'
  | 'solidify'
  | 'connect'
  | 'realize'
  | 'markers'
  | 'validate';

interface ParameterDefinition {
  key: keyof DioramaParams;
  group: ParameterGroup;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
}

export const PARAMETER_DEFINITIONS = [
  { key: 'width', group: 'map', defaultValue: 32, min: 24, max: 48, step: 1 },
  { key: 'depth', group: 'map', defaultValue: 32, min: 24, max: 48, step: 1 },
  { key: 'heightLayers', group: 'map', defaultValue: 24, min: 16, max: 32, step: 1 },
  { key: 'edgeRoughness', group: 'footprint', defaultValue: 1, min: 0, max: 2, step: 1 },
  { key: 'zoneCount', group: 'massing', defaultValue: 8, min: 6, max: 9, step: 1 },
  { key: 'tierCount', group: 'massing', defaultValue: 4, min: 3, max: 6, step: 1 },
  { key: 'heightStepLayers', group: 'massing', defaultValue: 2, min: 1, max: 3, step: 1 },
  { key: 'cliffInset', group: 'solidify', defaultValue: 0, min: 0, max: 1, step: 1 },
  { key: 'bridgeCount', group: 'connect', defaultValue: 2, min: 1, max: 2, step: 1 },
  { key: 'connectorWidth', group: 'realize', defaultValue: 2, min: 1, max: 2, step: 1 },
  { key: 'poiCount', group: 'markers', defaultValue: 2, min: 1, max: 3, step: 1 },
  { key: 'maxRepairConnections', group: 'validate', defaultValue: 4, min: 0, max: 8, step: 1 },
] as const satisfies readonly ParameterDefinition[];

export const MAX_VOXEL_CELLS = PARAMETER_DEFINITIONS.filter(
  (definition) => definition.group === 'map',
).reduce((maximum, definition) => maximum * definition.max, 1);

export const DEFAULT_PARAMS: Readonly<DioramaParams> = Object.freeze(
  Object.fromEntries(
    PARAMETER_DEFINITIONS.map((definition) => [definition.key, definition.defaultValue]),
  ) as unknown as DioramaParams,
);

export function validateDioramaParams(input: unknown): DioramaParams {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('Diorama parameters must be an object.');
  }

  const source = input as Record<string, unknown>;
  const result = {} as DioramaParams;

  for (const key of Object.keys(source)) {
    if (!PARAMETER_DEFINITIONS.some((definition) => definition.key === key)) {
      throw new Error(`Unknown parameter ${key}; expected ${PARAMETER_DEFINITIONS.map((definition) => definition.key).join(', ')}.`);
    }
  }

  for (const definition of PARAMETER_DEFINITIONS) {
    const value = source[definition.key];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isInteger(value) ||
      value < definition.min ||
      value > definition.max ||
      (value - definition.min) % definition.step !== 0
    ) {
      throw new Error(
        `Parameter ${definition.key} must be an integer in [${definition.min}, ${definition.max}] with step ${definition.step}; received ${String(value)}.`,
      );
    }
    result[definition.key] = value;
  }

  return result;
}

export function createDioramaParams(overrides: Partial<DioramaParams> = {}): DioramaParams {
  return validateDioramaParams({ ...DEFAULT_PARAMS, ...overrides });
}
