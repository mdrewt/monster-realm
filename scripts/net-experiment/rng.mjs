// Seeded randomness for the overnight experiment (docs/net-experiment.md): one generator and
// one way to turn a walk's identity into its seed.

/** A stream of numbers in [0, 1) from a uint32 seed; the same seed gives the same stream. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A uint32 from an ordered list of strings and integers (FNV-1a over each part's type, length
 * and text, so ('a', 'bc') and ('ab', 'c') differ, as do 1 and '1').
 */
export function seedOf(...parts) {
  let h = 0x811c9dc5;
  const eat = (text) => {
    for (const byte of Buffer.from(text, 'utf8')) {
      h ^= byte;
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  };
  for (const part of parts) {
    if (typeof part === 'string') eat(`s${part.length}:${part}`);
    else if (Number.isSafeInteger(part)) eat(`i${String(part).length}:${part}`);
    else throw new Error(`a seed part is a string or a safe integer, got ${String(part)}`);
  }
  return h >>> 0;
}

/**
 * The frame phases, each in [0, 1), at which a walk's key changes fire: the first `n` draws of
 * the walk's own stream. The build is not an input, so a paired walk fires at the same phases on
 * every night.
 */
export function keyPhases({ row_key, link, rate_hz, k }, n) {
  const rnd = mulberry32(seedOf('phase', row_key, link, rate_hz, k));
  return Array.from({ length: n }, () => rnd());
}
