// The statistics of the overnight experiment (docs/net-experiment.md, "Stage 2" and "The three-arm
// verdict"): nearest-rank percentiles, exact one-sided bounds for a count, the upper end of a
// paired difference, Holm's adjustment and the paired cluster bootstrap.
import { mulberry32 } from './rng.mjs';

/** Nearest rank: the value at rank ceil(p / 100 × n) of the ascending list (the smallest at 0). */
export function percentile(values, p) {
  if (values.length === 0) throw new Error('a percentile needs at least one value');
  return ofSorted(
    [...values].sort((a, b) => a - b),
    p,
  );
}

/** `percentile` of a list already in ascending order. */
function ofSorted(sorted, p) {
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export function median(values) {
  if (values.length === 0) throw new Error('a median needs at least one value');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** ln(n!) by summing; the experiment's n stays in the thousands. */
const logFactorials = [0];
function logFactorial(n) {
  for (let i = logFactorials.length; i <= n; i += 1) {
    logFactorials.push(logFactorials[i - 1] + Math.log(i));
  }
  return logFactorials[n];
}

/** P(X ≤ x) for X ~ Binomial(n, p). */
function binomialCdf(x, n, p) {
  if (p <= 0) return 1;
  if (p >= 1) return x >= n ? 1 : 0;
  const lp = Math.log(p);
  const lq = Math.log1p(-p);
  let sum = 0;
  for (let i = 0; i <= x; i += 1) {
    sum += Math.exp(
      logFactorial(n) - logFactorial(i) - logFactorial(n - i) + i * lp + (n - i) * lq,
    );
  }
  return Math.min(1, sum);
}

/** P(X ≤ x) for X ~ Poisson(mu). */
function poissonCdf(x, mu) {
  if (mu <= 0) return 1;
  let sum = 0;
  for (let i = 0; i <= x; i += 1) sum += Math.exp(-mu + i * Math.log(mu) - logFactorial(i));
  return Math.min(1, sum);
}

/** The root of a decreasing function `f` on [lo, hi], by bisection. */
function solveDecreasing(f, target, lo, hi) {
  let a = lo;
  let b = hi;
  for (let i = 0; i < 200; i += 1) {
    const mid = (a + b) / 2;
    if (f(mid) > target) a = mid;
    else b = mid;
  }
  return (a + b) / 2;
}

function checkCount(x, n, conf) {
  if (!(Number.isInteger(x) && Number.isInteger(n) && n >= 1 && x >= 0 && x <= n)) {
    throw new Error(`a count needs integers 0 <= x <= n and n >= 1, got ${x} of ${n}`);
  }
  checkConf(conf);
}

function checkConf(conf) {
  if (!(conf > 0 && conf < 1)) throw new Error(`a confidence lies between 0 and 1, got ${conf}`);
}

/** One-sided Clopper–Pearson upper bound: the p with P(X ≤ x | n, p) = 1 − conf. */
export function cpUpper(x, n, conf) {
  checkCount(x, n, conf);
  if (x === n) return 1;
  return solveDecreasing((p) => binomialCdf(x, n, p), 1 - conf, 0, 1);
}

/** One-sided Clopper–Pearson lower bound: the p with P(X ≥ x | n, p) = 1 − conf. */
export function cpLower(x, n, conf) {
  checkCount(x, n, conf);
  if (x === 0) return 0;
  // P(X ≥ x) = 1 − P(X ≤ x − 1) rises with p, so P(X ≤ x − 1) falls to conf.
  return solveDecreasing((p) => binomialCdf(x - 1, n, p), conf, 0, 1);
}

function checkEvents(x, conf) {
  if (!(Number.isInteger(x) && x >= 0)) throw new Error(`an event count is an integer >= 0`);
  checkConf(conf);
}

/** Exact Poisson upper bound: the mean with P(X ≤ x) = 1 − conf. */
export function poissonUpper(x, conf) {
  checkEvents(x, conf);
  return solveDecreasing((mu) => poissonCdf(x, mu), 1 - conf, 0, x + 50 + 10 * Math.sqrt(x + 1));
}

/** Exact Poisson lower bound: the mean with P(X ≥ x) = 1 − conf; 0 for no event. */
export function poissonLower(x, conf) {
  checkEvents(x, conf);
  if (x === 0) return 0;
  return solveDecreasing((mu) => poissonCdf(x - 1, mu), conf, 0, x + 50 + 10 * Math.sqrt(x + 1));
}

/**
 * The upper end of the difference of two paired event rates over n pairs: b pairs where only
 * the variant has the event, c where only the baseline has it. Two one-sided bounds at `conf`.
 */
export function pairedRateUpper({ b, c, n, conf = 0.975 }) {
  return cpUpper(b, n, conf) - cpLower(c, n, conf);
}

/** The same for two event totals over one exposure. */
export function pairedPoissonUpper({ x, y, exposure, conf = 0.975 }) {
  if (!(exposure > 0)) throw new Error('an exposure is above 0');
  return (poissonUpper(x, conf) - poissonLower(y, conf)) / exposure;
}

/**
 * The difference of two columns' nearest-rank percentiles over paired values, with the 2.5th
 * and 97.5th percentiles of the same difference over seeded resamples of the pairs.
 */
export function bootstrapPercentileDiff(pairs, { p = 95, resamples = 2000, seed }) {
  if (pairs.length === 0) throw new Error('a bootstrap needs at least one pair');
  const stat = (rows) =>
    percentile(
      rows.map((r) => r[0]),
      p,
    ) -
    percentile(
      rows.map((r) => r[1]),
      p,
    );
  const next = mulberry32(seed);
  const diffs = [];
  for (let i = 0; i < resamples; i += 1) {
    const sample = pairs.map(() => pairs[Math.floor(next() * pairs.length)]);
    diffs.push(stat(sample));
  }
  return { diff: stat(pairs), lo: percentile(diffs, 2.5), hi: percentile(diffs, 97.5) };
}

/**
 * Holm's step-down adjustment, in the input's order: the j-th smallest of m p-values becomes the
 * running maximum of (m − i + 1) · p over the i-th smallest up to it, capped at 1.
 */
export function holm(ps) {
  const m = ps.length;
  const order = ps.map((p, i) => [p, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const adjusted = new Array(m);
  let running = 0;
  order.forEach(([p, i], j) => {
    running = Math.max(running, (m - j) * p);
    adjusted[i] = Math.min(1, running);
  });
  return adjusted;
}

/** Room for floating-point rounding: a resample statistic within it of zero counts as at or
 * below it. */
export const ROUNDING = 1e-9;

/**
 * The mean of paired differences, with the 2.5th and 97.5th percentiles of seeded resamples that
 * draw whole clusters with replacement within each stratum, and the share of resamples within
 * `ROUNDING` of 0 or below it. `strata` is a list of strata, each a list of clusters, each a list
 * of differences.
 */
export function clusterBootstrap(strata, { resamples = 10000, seed }) {
  if (!Number.isInteger(resamples) || resamples < 1) {
    throw new Error('a bootstrap needs a whole number of resamples, at least one');
  }
  if (!Number.isInteger(seed)) throw new Error('a bootstrap needs an integer seed');
  const sums = strata.map((clusters) =>
    clusters.map((c) => [c.reduce((s, d) => s + d, 0), c.length]),
  );
  const all = sums.flat();
  const n = all.reduce((s, [, k]) => s + k, 0);
  if (n === 0) return { diff: null, lo: null, hi: null, p: 1, n: 0 };
  const diff = all.reduce((s, [sum]) => s + sum, 0) / n;
  const next = mulberry32(seed);
  const stats = new Float64Array(resamples);
  let atOrBelow = 0;
  for (let r = 0; r < resamples; r += 1) {
    let total = 0;
    let size = 0;
    for (const clusters of sums) {
      for (let j = 0; j < clusters.length; j += 1) {
        const [sum, k] = clusters[Math.floor(next() * clusters.length)];
        total += sum;
        size += k;
      }
    }
    const stat = total / size;
    stats[r] = stat;
    if (stat <= ROUNDING) atOrBelow += 1;
  }
  stats.sort();
  return {
    diff,
    lo: ofSorted(stats, 2.5),
    hi: ofSorted(stats, 97.5),
    p: atOrBelow / resamples,
    n,
  };
}
