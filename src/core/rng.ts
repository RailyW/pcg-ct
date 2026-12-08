export interface Rng {
  next(): number;
  nextUint32(): number;
  int(minInclusive: number, maxExclusive: number): number;
  fork(name: string): Rng;
}

function hashSeed(value: string): number {
  let hash = 0x811c9dc5;

  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    hash = Math.imul(hash ^ (code & 0xff), 0x01000193);
    hash = Math.imul(hash ^ (code >>> 8), 0x01000193);
  }

  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

class DeterministicRng implements Rng {
  private state: number;
  private childSeeds: Map<string, number> | undefined;

  public constructor(
    private readonly rootSeed: string,
    initialState: number,
    private readonly path: readonly string[] = [],
  ) {
    this.state = initialState >>> 0;
  }

  public nextUint32(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let value = this.state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (value ^ (value >>> 14)) >>> 0;
  }

  public next(): number {
    return this.nextUint32() / 0x1_0000_0000;
  }

  public int(minInclusive: number, maxExclusive: number): number {
    if (!Number.isSafeInteger(minInclusive) || !Number.isSafeInteger(maxExclusive)) {
      throw new RangeError('RNG integer bounds must be safe integers.');
    }
    const range = maxExclusive - minInclusive;
    if (range <= 0 || range > 0x1_0000_0000) {
      throw new RangeError('RNG integer range must be positive and at most 2^32.');
    }
    return minInclusive + Math.floor(this.next() * range);
  }

  public fork(name: string): Rng {
    if (name.length === 0) {
      throw new Error('RNG fork name must not be empty.');
    }
    if (name.includes('/')) {
      throw new Error('RNG fork name must not contain the path separator "/".');
    }
    const path = [...this.path, name];
    // The seed of a child stream is a pure function of (rootSeed, path), so the
    // expensive stringify+hash is memoized per parent for identical fork names.
    let seed = this.childSeeds?.get(name);
    if (seed === undefined) {
      seed = hashSeed(JSON.stringify([this.rootSeed, path]));
      this.childSeeds ??= new Map();
      this.childSeeds.set(name, seed);
    }
    return new DeterministicRng(this.rootSeed, seed, path);
  }
}

export function createRng(seed: string): Rng {
  if (seed.length === 0) {
    throw new Error('RNG root seed must not be empty.');
  }
  return new DeterministicRng(seed, hashSeed(`${seed.length}:${seed}`));
}

export function hashInts(...values: number[]): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < values.length; index += 1) {
    hash = Math.imul(hash ^ ((values[index] as number) | 0), 0x01000193);
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  return (hash ^ (hash >>> 16)) >>> 0;
}

export function hashIntsToUnit(...values: number[]): number {
  return hashInts(...values) / 0x1_0000_0000;
}
