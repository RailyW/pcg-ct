import { describe, expect, it } from 'vitest';
import { createRng } from '../src/core';

function sequence(seed: string, count = 8): number[] {
  const rng = createRng(seed);
  return Array.from({ length: count }, () => rng.nextUint32());
}

describe('deterministic RNG', () => {
  it('repeats the same sequence for the same root seed', () => {
    expect(sequence('garden-001')).toEqual(sequence('garden-001'));
    expect(sequence('garden-001')).not.toEqual(sequence('garden-002'));
  });

  it('keeps fork streams independent of parent and sibling consumption', () => {
    const root = createRng('root-seed');
    const expected = sequenceFrom(root.fork('massing'));

    root.nextUint32();
    root.nextUint32();
    const sibling = root.fork('markers');
    sibling.nextUint32();
    const actual = sequenceFrom(root.fork('massing'));

    expect(actual).toEqual(expected);
    expect(sequenceFrom(root.fork('markers'))).not.toEqual(expected);
  });

  it('derives nested forks from the full path, independent of consumption', () => {
    const root = createRng('root-seed');
    const massing = root.fork('massing');
    const expected = sequenceFrom(massing.fork('zone_1'));

    massing.nextUint32();
    expect(sequenceFrom(massing.fork('zone_1'))).toEqual(expected);
    expect(sequenceFrom(root.fork('connect').fork('zone_1'))).not.toEqual(expected);
    expect(sequenceFrom(root.fork('zone_1'))).not.toEqual(expected);
    expect(sequenceFrom(root.fork('massing/zone_1'))).not.toEqual(expected);
  });

  it('produces floats in [0, 1) and integers in the requested range', () => {
    const rng = createRng('ranges');
    for (let index = 0; index < 100; index += 1) {
      expect(rng.next()).toBeGreaterThanOrEqual(0);
      expect(rng.next()).toBeLessThan(1);
      expect(rng.int(-3, 7)).toBeGreaterThanOrEqual(-3);
      expect(rng.int(-3, 7)).toBeLessThan(7);
    }
  });

  it('rejects invalid ranges and empty stream names', () => {
    const rng = createRng('root-seed');
    expect(() => rng.int(2, 2)).toThrow(/positive/);
    expect(() => rng.fork('')).toThrow(/must not be empty/);
  });
});

function sequenceFrom(rng: ReturnType<typeof createRng>): number[] {
  return Array.from({ length: 8 }, () => rng.nextUint32());
}
