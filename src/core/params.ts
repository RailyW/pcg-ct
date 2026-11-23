import type { DioramaParams } from './layout';

interface ParameterDefinition {
  key: keyof DioramaParams;
  defaultValue: number;
  min: number;
  max: number;
  step: number;
}

export const PARAMETER_DEFINITIONS = [
  { key: 'width', defaultValue: 32, min: 24, max: 48, step: 1 },
  { key: 'depth', defaultValue: 32, min: 24, max: 48, step: 1 },
  { key: 'heightLayers', defaultValue: 24, min: 16, max: 32, step: 1 },
] as const satisfies readonly ParameterDefinition[];

export const MAX_VOXEL_CELLS = PARAMETER_DEFINITIONS.reduce(
  (maximum, definition) => maximum * definition.max,
  1,
);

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
