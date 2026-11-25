import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PARAMS,
  PARAMETER_DEFINITIONS,
  createDioramaParams,
  validateDioramaParams,
} from '../src/core';

describe('diorama parameters', () => {
  it('builds defaults from the single parameter definition table', () => {
    expect(DEFAULT_PARAMS).toEqual({
      width: 32,
      depth: 32,
      heightLayers: 24,
      edgeRoughness: 1,
      cycleCount: 3,
      lockCount: 2,
      shortcutCount: 2,
      verticality: 2,
      tierCount: 4,
      heightStepLayers: 2,
      cliffInset: 0,
      connectorWidth: 2,
      poiCount: 2,
      maxRepairConnections: 4,
    });
    for (const definition of PARAMETER_DEFINITIONS) {
      expect(DEFAULT_PARAMS[definition.key]).toBe(definition.defaultValue);
    }
  });

  it('accepts valid overrides without mutating the defaults', () => {
    const params = createDioramaParams({ width: 40, heightLayers: 20 });
    expect(params).toMatchObject({ width: 40, depth: 32, heightLayers: 20, cycleCount: 3 });
    expect(DEFAULT_PARAMS.width).toBe(32);
  });

  it.each([
    [{ width: 23 }, /Parameter width/],
    [{ depth: 49 }, /Parameter depth/],
    [{ heightLayers: 15 }, /Parameter heightLayers/],
    [{ width: 32.5 }, /Parameter width/],
    [{ width: Number.NaN }, /Parameter width/],
    [{ width: '32' }, /Parameter width/],
  ])('rejects invalid values: %j', (overrides, message) => {
    expect(() => validateDioramaParams({ ...DEFAULT_PARAMS, ...overrides })).toThrow(message);
  });

  it('rejects missing parameters and non-object input', () => {
    expect(() => validateDioramaParams({ width: 32 })).toThrow(/Parameter depth/);
    expect(() => validateDioramaParams(null)).toThrow(/must be an object/);
    expect(() => validateDioramaParams([])).toThrow(/must be an object/);
  });

  it('rejects unknown parameter fields', () => {
    expect(() => validateDioramaParams({ ...DEFAULT_PARAMS, mysterious: 1 })).toThrow(
      /Unknown parameter mysterious/,
    );
  });
});
