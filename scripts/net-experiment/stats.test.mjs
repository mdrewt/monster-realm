// stats.mjs: nearest-rank percentiles, exact one-sided bounds and the paired bootstrap the
// experiment's stage-2 rules and reports use.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mulberry32 } from './rng.mjs';
import {
  bootstrapPercentileDiff,
  cpLower,
  cpUpper,
  median,
  pairedPoissonUpper,
  pairedRateUpper,
  percentile,
  poissonLower,
  poissonUpper,
} from './stats.mjs';

const near = (got, want, tol, msg) =>
  assert.ok(Math.abs(got - want) <= tol, `${msg ?? ''} got ${got}, want ${want} (± ${tol})`);

/** P(X ≤ x) for X ~ Binomial(n, p), summed term by term (small n only). */
function binomCdf(x, n, p) {
  if (x < 0) return 0;
  if (p <= 0) return 1;
  if (p >= 1) return x >= n ? 1 : 0;
  let pmf = (1 - p) ** n;
  let sum = pmf;
  for (let k = 0; k < x; k += 1) {
    pmf *= ((n - k) / (k + 1)) * (p / (1 - p));
    sum += pmf;
  }
  return sum;
}

/** P(X ≤ x) for X ~ Poisson(mu). */
function poissonCdf(x, mu) {
  if (x < 0) return 0;
  let term = Math.exp(-mu);
  let sum = term;
  for (let k = 1; k <= x; k += 1) {
    term *= mu / k;
    sum += term;
  }
  return sum;
}

// ---------- percentile and median ----------

test('wr261204-y4.4: percentile is the nearest rank of the sorted values, not an interpolation', () => {
  const values = [40, 15, 50, 35, 20];
  assert.equal(percentile(values, 0), 15);
  assert.equal(percentile(values, 5), 15);
  assert.equal(percentile(values, 30), 20);
  assert.equal(percentile(values, 40), 20);
  assert.equal(percentile(values, 50), 35);
  assert.equal(percentile(values, 100), 50);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([4, 3, 2, 1], 75), 3);
});

test('wr261204-y4.4: percentile 95 of 120 walks is the 114th value', () => {
  const values = Array.from({ length: 120 }, (_, i) => 1000 - i * 3);
  const sorted = [...values].sort((a, b) => a - b);
  assert.equal(percentile(values, 95), sorted[113]);
  assert.equal(percentile(values, 99), sorted[118]);
});

test('wr261204-y4.4: percentile sorts numerically and leaves its input as it was', () => {
  const values = [100, 9, 25, 3];
  const copy = [...values];
  assert.equal(percentile(values, 75), 25);
  assert.equal(percentile(values, 25), 3);
  assert.deepEqual(values, copy);
});

test('wr261204-y4.4: percentile and median refuse an empty list', () => {
  assert.throws(() => percentile([], 50));
  assert.throws(() => median([]));
  assert.equal(percentile([7], 95), 7);
  assert.equal(median([7]), 7);
});

test('wr261204-y4.4: median is the middle value or the mean of the two middle values', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([10, 100, 1, 1000]), 55);
});

// ---------- Clopper-Pearson ----------

test('wr261204-y4.4: cpUpper of no event matches the closed form at 800, 100 and 50', () => {
  near(cpUpper(0, 800, 0.975), 1 - 0.025 ** (1 / 800), 1e-9, '0 of 800');
  near(cpUpper(0, 800, 0.975), 0.0046005, 1e-7, '0 of 800 literal');
  near(cpUpper(0, 100, 0.975), 0.036217, 1e-6, '0 of 100');
  near(cpUpper(0, 50, 0.975), 0.071122, 1e-6, '0 of 50');
});

test('wr261204-y4.4: cpUpper of all events is 1 and cpLower of none is 0', () => {
  for (const n of [1, 7, 800]) {
    assert.equal(cpUpper(n, n, 0.975), 1, `n ${n}`);
    assert.equal(cpLower(0, n, 0.975), 0, `n ${n}`);
  }
});

test('wr261204-y4.4: cpLower of all events is 0.025 to the power 1/n', () => {
  for (const n of [1, 20, 100, 800]) near(cpLower(n, n, 0.975), 0.025 ** (1 / n), 1e-9, `n ${n}`);
});

test('wr261204-y4.4: cpUpper solves P(X <= x | n, p) = 1 - conf', () => {
  const cases = [
    [1, 20, 0.975],
    [3, 50, 0.975],
    [10, 40, 0.975],
    [19, 20, 0.975],
    [2, 30, 0.9],
  ];
  for (const [x, n, conf] of cases) {
    const p = cpUpper(x, n, conf);
    near(binomCdf(x, n, p), 1 - conf, 1e-7, `cpUpper(${x}, ${n}, ${conf})`);
    assert.ok(p > x / n, `cpUpper(${x}, ${n}) above the observed rate`);
  }
});

test('wr261204-y4.4: cpLower solves P(X >= x | n, p) = 1 - conf', () => {
  const cases = [
    [1, 20, 0.975],
    [3, 50, 0.975],
    [10, 40, 0.975],
    [19, 20, 0.975],
    [2, 30, 0.9],
  ];
  for (const [x, n, conf] of cases) {
    const p = cpLower(x, n, conf);
    near(1 - binomCdf(x - 1, n, p), 1 - conf, 1e-7, `cpLower(${x}, ${n}, ${conf})`);
    assert.ok(p < x / n, `cpLower(${x}, ${n}) below the observed rate`);
  }
});

test('wr261204-y4.4: cpUpper and cpLower refuse a count outside 0..n, n below 1 or conf outside (0, 1)', () => {
  const bad = [
    [-1, 10, 0.975],
    [11, 10, 0.975],
    [1.5, 10, 0.975],
    [0, 0, 0.975],
    [0, 2.5, 0.975],
    [0, 10, 0],
    [0, 10, 1],
    [0, 10, 1.2],
    [0, 10, Number.NaN],
  ];
  for (const args of bad) {
    assert.throws(() => cpUpper(...args), `cpUpper(${args})`);
    assert.throws(() => cpLower(...args), `cpLower(${args})`);
  }
  assert.doesNotThrow(() => cpUpper(10, 10, 0.5));
  assert.doesNotThrow(() => cpLower(0, 1, 0.975));
});

// ---------- Poisson ----------

test('wr261204-y4.4: poissonUpper and poissonLower match their known values', () => {
  near(poissonUpper(0, 0.975), -Math.log(0.025), 1e-9, 'upper 0');
  near(poissonUpper(0, 0.975), 3.688879, 1e-6, 'upper 0 literal');
  near(poissonUpper(1, 0.975), 5.571643, 1e-6, 'upper 1');
  near(poissonLower(1, 0.975), -Math.log(0.975), 1e-9, 'lower 1');
  near(poissonLower(1, 0.975), 0.025318, 1e-6, 'lower 1 literal');
  assert.equal(poissonLower(0, 0.975), 0);
});

test('wr261204-y4.4: poissonUpper and poissonLower solve their defining tail equations', () => {
  for (const [x, conf] of [
    [2, 0.975],
    [5, 0.975],
    [12, 0.975],
    [3, 0.9],
  ]) {
    const hi = poissonUpper(x, conf);
    const lo = poissonLower(x, conf);
    near(poissonCdf(x, hi), 1 - conf, 1e-7, `upper ${x}`);
    near(1 - poissonCdf(x - 1, lo), 1 - conf, 1e-7, `lower ${x}`);
    assert.ok(lo < x && x < hi, `x ${x} between ${lo} and ${hi}`);
  }
});

// ---------- paired differences ----------

test('wr261204-y4.4: pairedRateUpper with no discordant walk in 800 is about 0.46 per 100', () => {
  near(pairedRateUpper({ b: 0, c: 0, n: 800 }), 1 - 0.025 ** (1 / 800), 1e-9);
  near(pairedRateUpper({ b: 0, c: 0, n: 800, conf: 0.975 }), 0.0046, 1e-4);
});

test('wr261204-y4.4: pairedRateUpper is the upper bound of b less the lower bound of c', () => {
  const got = pairedRateUpper({ b: 2, c: 5, n: 100 });
  near(got, cpUpper(2, 100, 0.975) - cpLower(5, 100, 0.975), 1e-12);
  // Swapping who had the events lowers the upper end: the variant's own events count against it.
  assert.ok(pairedRateUpper({ b: 5, c: 2, n: 100 }) > got);
  near(
    pairedRateUpper({ b: 1, c: 0, n: 50, conf: 0.9 }),
    cpUpper(1, 50, 0.9) - cpLower(0, 50, 0.9),
    1e-12,
  );
});

test('wr261204-y4.4: pairedPoissonUpper with no events over 1403 tiles is 0.263 per 100 tiles', () => {
  near(pairedPoissonUpper({ x: 0, y: 0, exposure: 1403 }), -Math.log(0.025) / 1403, 1e-12);
  near(pairedPoissonUpper({ x: 0, y: 0, exposure: 1403 }) * 100, 0.263, 5e-4);
});

test('wr261204-y4.4: pairedPoissonUpper divides the difference of the two bounds by the exposure', () => {
  near(
    pairedPoissonUpper({ x: 3, y: 1, exposure: 500 }),
    (poissonUpper(3, 0.975) - poissonLower(1, 0.975)) / 500,
    1e-12,
  );
  near(
    pairedPoissonUpper({ x: 2, y: 4, exposure: 250, conf: 0.9 }),
    (poissonUpper(2, 0.9) - poissonLower(4, 0.9)) / 250,
    1e-12,
  );
});

// ---------- bootstrap ----------

/** Pairs [a, b] where a varies widely and b is a fixed shift of it. */
const shifted = (shift) =>
  Array.from({ length: 60 }, (_, i) => [(i * 37) % 101, ((i * 37) % 101) - shift]);

test('wr261204-y4.4: bootstrapPercentileDiff of identical columns is zero with a zero interval', () => {
  assert.deepEqual(bootstrapPercentileDiff(shifted(0), { seed: 11 }), { diff: 0, lo: 0, hi: 0 });
});

test('wr261204-y4.4: bootstrapPercentileDiff of a column shifted by 10 is exactly 10 in every resample', () => {
  assert.deepEqual(bootstrapPercentileDiff(shifted(10), { seed: 3 }), { diff: 10, lo: 10, hi: 10 });
  assert.deepEqual(bootstrapPercentileDiff(shifted(-4), { seed: 3, p: 50 }), {
    diff: -4,
    lo: -4,
    hi: -4,
  });
});

test('wr261204-y4.4: bootstrapPercentileDiff diff is the nearest-rank difference at p', () => {
  // a = 1..20, b = 2a in another order: p95 is the 19th value, p50 the 10th.
  const pairs = Array.from({ length: 20 }, (_, i) => [i + 1, 2 * (((i * 7) % 20) + 1)]);
  assert.equal(bootstrapPercentileDiff(pairs, { seed: 1 }).diff, 19 - 38);
  assert.equal(bootstrapPercentileDiff(pairs, { seed: 1, p: 50 }).diff, 10 - 20);
});

test('wr261204-y4.4: bootstrapPercentileDiff resamples: the interval spreads around a varied p95', () => {
  // a = 1..100 against a zero column: p95 is 95; resampled p95s vary within 1..100.
  const pairs = Array.from({ length: 100 }, (_, i) => [i + 1, 0]);
  const got = bootstrapPercentileDiff(pairs, { seed: 7 });
  assert.equal(got.diff, 95);
  assert.ok(got.lo < got.hi, JSON.stringify(got));
  assert.ok(got.lo <= 95 && got.hi >= 95, JSON.stringify(got));
  assert.ok(got.lo >= 1 && got.hi <= 100, JSON.stringify(got));
});

test('wr261204-y4.4: bootstrapPercentileDiff is reproducible from its seed and orders lo before hi', () => {
  const pairs = Array.from({ length: 80 }, (_, i) => [(i * 53) % 97, (i * 29) % 89]);
  for (const seed of [0, 1, 42, 4294967295]) {
    const a = bootstrapPercentileDiff(pairs, { seed, resamples: 500 });
    const b = bootstrapPercentileDiff(pairs, { seed, resamples: 500 });
    assert.deepEqual(a, b, `seed ${seed}`);
    assert.ok(a.lo <= a.hi, `seed ${seed}: ${JSON.stringify(a)}`);
  }
});

test('wr261204-y4.4: bootstrapPercentileDiff lo and hi are the 2.5th and 97.5th percentiles of the resampled differences', () => {
  const pairs = Array.from({ length: 80 }, (_, i) => [((i * 37) % 101) * 3, (i * 53) % 97]);
  const seed = 9;
  const resamples = 400;
  // The documented resampling: sample[i] = pairs[floor(next() * n)] from mulberry32(seed).
  const next = mulberry32(seed);
  const diffs = [];
  for (let r = 0; r < resamples; r += 1) {
    const sample = pairs.map(() => pairs[Math.floor(next() * pairs.length)]);
    diffs.push(
      percentile(
        sample.map((x) => x[0]),
        95,
      ) -
        percentile(
          sample.map((x) => x[1]),
          95,
        ),
    );
  }
  // The data must tell the 97.5th from the 95th and the 2.5th from the 5th.
  assert.notEqual(percentile(diffs, 97.5), percentile(diffs, 95));
  assert.notEqual(percentile(diffs, 2.5), percentile(diffs, 5));
  const got = bootstrapPercentileDiff(pairs, { seed, resamples });
  assert.equal(got.lo, percentile(diffs, 2.5));
  assert.equal(got.hi, percentile(diffs, 97.5));
  assert.ok(got.lo < got.hi, JSON.stringify(got));
});

test('wr261204-y4.4: bootstrapPercentileDiff refuses no pairs', () => {
  assert.throws(() => bootstrapPercentileDiff([], { seed: 1 }));
  assert.deepEqual(bootstrapPercentileDiff([[5, 2]], { seed: 1 }), { diff: 3, lo: 3, hi: 3 });
});
