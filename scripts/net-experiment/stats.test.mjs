// stats.mjs: nearest-rank percentiles, exact one-sided bounds and the paired bootstrap the
// experiment's stage-2 rules and reports use.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mulberry32 } from './rng.mjs';
import {
  bootstrapPercentileDiff,
  clusterBootstrap,
  cpLower,
  cpUpper,
  holm,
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

// ---------- Holm ----------

/** Element-wise closeness of two arrays of the same length. */
const nearAll = (got, want, tol) => {
  assert.equal(got.length, want.length, `length of ${JSON.stringify(got)}`);
  want.forEach((w, i) => {
    near(got[i], w, tol, `index ${i}`);
  });
};

test('holm adjusts step-down with a running maximum and answers in input order [wr261204-z1a.1]', () => {
  // Sorted: 0.005×4 = 0.02, 0.01×3 = 0.03, 0.03×2 = 0.06, 0.04×1 = 0.04 raised to 0.06.
  nearAll(holm([0.01, 0.04, 0.03, 0.005]), [0.03, 0.06, 0.06, 0.02], 1e-12);
});

test('holm caps an adjusted p-value at 1 [wr261204-z1a.1]', () => {
  assert.deepEqual(holm([0.6, 0.7]), [1, 1]);
  nearAll(holm([0.5, 0.5]), [1, 1], 1e-12);
  // One step under the cap stays below it.
  nearAll(holm([0.4, 0.45]), [0.8, 0.8], 1e-12);
});

test('holm of one p-value is that p-value and of none is an empty list [wr261204-z1a.1]', () => {
  assert.deepEqual(holm([]), []);
  nearAll(holm([0.3]), [0.3], 1e-12);
});

test('holm gives tied p-values the same adjusted value [wr261204-z1a.1]', () => {
  // Sorted: 0.01×3 = 0.03, 0.02×2 = 0.04, 0.02×1 = 0.02 raised to 0.04.
  nearAll(holm([0.02, 0.01, 0.02]), [0.04, 0.03, 0.04], 1e-12);
});

test('holm leaves its input as it was [wr261204-z1a.1]', () => {
  const ps = [0.04, 0.01, 0.03];
  holm(ps);
  assert.deepEqual(ps, [0.04, 0.01, 0.03]);
});

// ---------- cluster bootstrap ----------

/** The resample statistics of the documented draw: one mulberry32 stream, strata in order. */
function clusterResampleStats(strata, resamples, seed) {
  const next = mulberry32(seed);
  const stats = [];
  for (let r = 0; r < resamples; r += 1) {
    let sum = 0;
    let size = 0;
    for (const stratum of strata) {
      const k = stratum.length;
      for (let i = 0; i < k; i += 1) {
        const cluster = stratum[Math.floor(next() * k)];
        sum += cluster.reduce((a, b) => a + b, 0);
        size += cluster.length;
      }
    }
    stats.push(sum / size);
  }
  return stats;
}

const nullShape = { diff: null, lo: null, hi: null, p: 1, n: 0 };

test('clusterBootstrap of no difference returns the null shape [wr261204-z1a.1]', () => {
  assert.deepEqual(clusterBootstrap([], { seed: 1 }), nullShape);
  assert.deepEqual(clusterBootstrap([[], []], { seed: 1 }), nullShape);
});

test('clusterBootstrap diff is the mean of every difference and n their count [wr261204-z1a.1]', () => {
  // 20 over 5 differences; the mean of stratum means would be 6.25, of cluster means 16/3.
  const got = clusterBootstrap([[[1, 2, 3], [4]], [[10]]], { seed: 5, resamples: 200 });
  near(got.diff, 4, 1e-12, 'diff');
  assert.equal(got.n, 5);
});

test('clusterBootstrap with one cluster per stratum has lo = hi = diff [wr261204-z1a.1]', () => {
  // Strata are kept apart: pooling the two clusters would spread the resamples from -1 to 3.
  const got = clusterBootstrap([[[2, 4]], [[-1]]], { seed: 3, resamples: 500 });
  near(got.diff, 5 / 3, 1e-12, 'diff');
  near(got.lo, 5 / 3, 1e-12, 'lo');
  near(got.hi, 5 / 3, 1e-12, 'hi');
  assert.equal(got.p, 0);
  assert.equal(got.n, 3);
});

test('clusterBootstrap draws whole clusters and weights them by size [wr261204-z1a.1]', () => {
  // Clusters [1,1,1] and [-1]: two of the first give 1, two of the second -1, one each 2/4.
  const got = clusterBootstrap([[[1, 1, 1], [-1]]], { seed: 21 });
  near(got.diff, 0.5, 1e-12, 'diff');
  assert.equal(got.n, 4);
  assert.equal(got.lo, -1);
  assert.equal(got.hi, 1);
  // Only two draws of [-1] reach zero or below: P = 0.25.
  near(got.p, 0.25, 0.02, 'p');
});

test('clusterBootstrap p counts a resample statistic of exactly zero [wr261204-z1a.1]', () => {
  // Clusters [1] and [-1]: P(both -1) + P(one each, statistic 0) = 0.25 + 0.5.
  const got = clusterBootstrap([[[1], [-1]]], { seed: 8, resamples: 10000 });
  near(got.p, 0.75, 0.02, 'p');
  near(got.diff, 0, 1e-12, 'diff');
});

test('clusterBootstrap p counts a resample statistic within 1e-9 of zero as at or below it [wr261204-z1a.1]', () => {
  assert.equal(clusterBootstrap([[[5e-10]]], { seed: 4, resamples: 50 }).p, 1);
  assert.equal(clusterBootstrap([[[1e-9]]], { seed: 4, resamples: 50 }).p, 1);
  assert.equal(clusterBootstrap([[[2e-9]]], { seed: 4, resamples: 50 }).p, 0);
  // One cluster whose differences sum to rounding error: every resample is ~4.7e-15.
  assert.equal(clusterBootstrap([[[50, 100 / 3, -500 / 6]]], { seed: 4, resamples: 50 }).p, 1);
});

test('clusterBootstrap p is 0 for all-positive and 1 for all-negative differences [wr261204-z1a.1]', () => {
  const pos = clusterBootstrap(
    [
      [[1, 2], [3]],
      [[0.5], [4, 1]],
    ],
    { seed: 2, resamples: 300 },
  );
  assert.equal(pos.p, 0);
  assert.ok(pos.lo > 0, JSON.stringify(pos));
  const neg = clusterBootstrap([[[-1, -2], [-3]], [[-0.5]]], { seed: 2, resamples: 300 });
  assert.equal(neg.p, 1);
  assert.ok(neg.hi < 0, JSON.stringify(neg));
});

/** Integer differences in three strata, a single-cluster stratum in the middle. */
const mixedStrata = [[[3, -1], [-4], [2, 2, -5], [1]], [[5]], [[-2, 6], [0], [-3]]];

test('clusterBootstrap lo, hi and p are the 2.5th, 97.5th percentiles and the share at or below 0 of the documented draws [wr261204-z1a.1]', () => {
  const resamples = 400;
  for (const seed of [9, 4294967295]) {
    const stats = clusterResampleStats(mixedStrata, resamples, seed);
    const got = clusterBootstrap(mixedStrata, { seed, resamples });
    assert.equal(got.lo, percentile(stats, 2.5), `lo, seed ${seed}`);
    assert.equal(got.hi, percentile(stats, 97.5), `hi, seed ${seed}`);
    assert.equal(got.p, stats.filter((s) => s <= 0).length / resamples, `p, seed ${seed}`);
    assert.ok(got.lo < got.hi, JSON.stringify(got));
    near(got.diff, 4 / 12, 1e-12, 'diff');
    assert.equal(got.n, 12);
  }
});

test('clusterBootstrap is reproducible from its seed and varies with it [wr261204-z1a.1]', () => {
  const a = clusterBootstrap(mixedStrata, { seed: 42, resamples: 500 });
  const b = clusterBootstrap(mixedStrata, { seed: 42, resamples: 500 });
  assert.deepEqual(a, b);
  const c = clusterBootstrap(mixedStrata, { seed: 43, resamples: 500 });
  assert.notDeepEqual(a, c);
});

test('clusterBootstrap resamples 10000 times by default [wr261204-z1a.1]', () => {
  const strata = [[[1], [-1]]];
  const byDefault = clusterBootstrap(strata, { seed: 17 });
  assert.deepEqual(byDefault, clusterBootstrap(strata, { seed: 17, resamples: 10000 }));
  assert.notDeepEqual(byDefault, clusterBootstrap(strata, { seed: 17, resamples: 9999 }));
  const stats = clusterResampleStats(strata, 10000, 17);
  assert.equal(byDefault.p, stats.filter((s) => s <= 0).length / 10000);
});

test('clusterBootstrap with zero resamples over a non-empty stratum throws, one resample does not [wr261204-z1a.1]', () => {
  const strata = [[[1, 2], [-1]]];
  assert.throws(() => clusterBootstrap(strata, { resamples: 0, seed: 1 }), /resample/);
  const one = clusterBootstrap(strata, { resamples: 1, seed: 1 });
  assert.equal(one.n, 3);
  assert.ok(Number.isFinite(one.lo) && Number.isFinite(one.hi), JSON.stringify(one));
});

test('clusterBootstrap refuses a resample count that is not an integer [wr261204-z1a.1]', () => {
  const strata = [[[1, 2], [-1]]];
  for (const resamples of [2.5, 1.5, 10000.5]) {
    assert.throws(
      () => clusterBootstrap(strata, { resamples, seed: 1 }),
      /resample/,
      `${resamples}`,
    );
  }
  assert.equal(clusterBootstrap(strata, { resamples: 2, seed: 1 }).n, 3);
});

test('clusterBootstrap refuses a seed that is not an integer [wr261204-z1a.1]', () => {
  const strata = [[[1, 2], [-1]]];
  for (const seed of [undefined, 1.5, Number.NaN, '7']) {
    assert.throws(() => clusterBootstrap(strata, { resamples: 10, seed }), /seed/, `${seed}`);
  }
  assert.throws(() => clusterBootstrap(strata, { resamples: 10 }), /seed/, 'no seed key');
  for (const seed of [0, 7, 4294967295]) {
    assert.equal(clusterBootstrap(strata, { resamples: 10, seed }).n, 3, `seed ${seed}`);
  }
});
