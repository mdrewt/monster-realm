// The one build's record (docs/net-experiment.md, "The record"): each scheduled cell's figure
// beside its bound (B1–B8), each cell's mean of every measure, and the paired comparison of a
// night with an earlier one walked on the same plans. Pure: records in, figures out.
import { seedOf } from './rng.mjs';
import { clusterBootstrap, holm, ROUNDING } from './stats.mjs';

export const MEASURES = [
  'excess_stand',
  'first_px_ms',
  'recoils_3px',
  'compressed_share',
  'off_tile',
  'lead_outside',
  'withdraw_px',
  'withdraw_start_ms',
];
export const RESAMPLES = 10000;
export const POOLS = {
  even: ['local', 'c100', 'c150'],
  uneven: ['u40-120', 'u20-140'],
  c250: ['c250'],
};
/** The measures whose comparisons with an earlier night share one Holm adjustment. */
export const HOLM_MEASURES = ['excess_stand', 'recoils_3px'];

const LINKS = ['local', 'c100', 'c150', 'u40-120', 'u20-140', 'c250'];
const ROW_KEY =
  /^(press|turn|switch|tap|door-walk|x2\.3|stall:(held1|rel1|turn1|held25|lostrel)|door:.+|encounter:.+|crowd:[13])$/;
const EVEN = POOLS.even;
/** Room for floating-point rounding at a bound and between two nights' values. */
const EPS = ROUNDING;
const RATES = [60, 30];

const MOVES = ['press', 'turn', 'switch', 'tap', 'door-walk', 'x2.3'];
const STEPS = ['turn', 'switch', 'tap', 'door-walk'];

/** A row list entry ending in ':' matches every row_key it begins. */
const rowIn = (rows, row_key) =>
  rows.some((r) => (r.endsWith(':') ? row_key.startsWith(r) : row_key === r));

const mean = (vs) => vs.reduce((s, v) => s + v, 0) / vs.length;
const share = (test) => (vs) => vs.filter(test).length / vs.length;
const count = (test) => (vs) => vs.filter(test).length;
const max = (vs) => vs.reduce((m, v) => (v > m ? v : m), -Infinity);

/** B1–B8: each reads every value of one cell; `met` compares the statistic with the bound. */
const BOUNDS = [
  {
    check: 'B1',
    measure: 'excess_stand',
    rows: STEPS,
    links: EVEN,
    stat: share((v) => v > 0),
    bound: () => 0.03,
  },
  {
    check: 'B2',
    measure: 'excess_stand',
    rows: ['stall:held1'],
    links: ['local'],
    stat: mean,
    bound: () => 0.3,
  },
  {
    check: 'B3',
    measure: 'withdraw_px',
    rows: ['stall:held1'],
    links: ['local'],
    stat: count((v) => v >= 3),
    bound: () => 0,
  },
  {
    check: 'B4',
    measure: 'withdraw_px',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    stat: max,
    bound: () => 32,
  },
  {
    check: 'B5',
    measure: 'withdraw_start_ms',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    stat: max,
    bound: () => 2300,
  },
  {
    check: 'B6',
    measure: 'compressed_share',
    rows: MOVES,
    links: EVEN,
    stat: mean,
    bound: (rate) => (rate <= 30 ? 0.04 : 0.02),
  },
  {
    check: 'B7',
    measure: 'excess_stand',
    rows: ['crowd:'],
    links: ['local'],
    stat: share((v) => v > 0),
    bound: () => 0.03,
  },
  {
    check: 'B8',
    measure: 'recoils_3px',
    rows: ['crowd:'],
    links: ['local'],
    stat: count((v) => v > 0),
    bound: () => 0,
  },
];

const keyOf = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;

const valueIn = (record, measure) => {
  const m = record.measures[measure];
  return m.applies === true && Number.isFinite(m.value) ? m.value : undefined;
};

function checkCells(cells) {
  if (new Set(cells.map(keyOf)).size !== cells.length)
    throw new Error('a cell is listed twice in the cells');
  for (const c of cells) {
    if (!ROW_KEY.test(c.row_key)) throw new Error(`a cell's row_key ${c.row_key} is not a row`);
    if (!LINKS.includes(c.link)) throw new Error(`a cell's link ${c.link} is not one of the six`);
    if (!RATES.includes(c.rate_hz)) throw new Error(`a cell's rate ${c.rate_hz} is not 60 or 30`);
  }
}

function checkRecord(r) {
  if (typeof r.cell?.row_key !== 'string') throw new Error('a record has no cell with a row_key');
  if (typeof r.measures !== 'object' || r.measures === null || Array.isArray(r.measures)) {
    throw new Error("a record's measures are not an object");
  }
  if (typeof r.pair !== 'string') throw new Error("a record's pair is not a string");
  if (typeof r.walk !== 'string') {
    throw new Error(`the walk of a record of pair ${r.pair} is not a string`);
  }
  if (r.cluster === undefined || r.cluster === null) {
    throw new Error(`a record of pair ${r.pair} has no cluster`);
  }
  if (!r.cell.row_key.startsWith('crowd:') && r.cluster !== r.pair) {
    throw new Error(
      `a record of pair ${r.pair} outside the crowd has a cluster other than its pair`,
    );
  }
  const names = Object.keys(r.measures);
  if (names.length !== MEASURES.length || MEASURES.some((m) => !names.includes(m))) {
    throw new Error(`a record's measures are not exactly ${MEASURES.join(', ')}`);
  }
  if (r.cell.row_key.startsWith('stall:') && r.measures.withdraw_px?.applies !== true) {
    throw new Error("a stall record's withdraw_px does not apply");
  }
  for (const [name, m] of Object.entries(r.measures)) {
    if (typeof m?.applies !== 'boolean') {
      throw new Error(`measure ${name} of a record has no boolean applies`);
    }
    if (m.applies && m.value !== null && !Number.isFinite(m.value)) {
      throw new Error(`measure ${name} of a record applies with a value neither finite nor null`);
    }
  }
}

/**
 * One night's records by scheduled cell, each pair once; throws on cells or records it cannot
 * trust. A record of a cell that is not scheduled is left out.
 */
function byCellOf(records, cells) {
  checkCells(cells);
  const byCell = new Map(cells.map((c) => [keyOf(c), new Map()]));
  for (const r of records) {
    checkRecord(r);
    const k = keyOf(r.cell);
    const pairs = byCell.get(k);
    if (pairs === undefined) continue;
    if (pairs.has(r.pair)) throw new Error(`two records share cell ${k} and pair ${r.pair}`);
    pairs.set(r.pair, r);
  }
  return byCell;
}

const valuesOf = (pairs, measure) =>
  [...pairs.values()].map((r) => valueIn(r, measure)).filter((v) => v !== undefined);

/**
 * The bound checks: one entry for each scheduled cell a check reads, in the cells' order and B1
 * to B8 within a cell. `n` is the cell's walks with a value; with none, `value` and `met` are null.
 */
export function boundChecks(records, cells) {
  const byCell = byCellOf(records, cells);
  const out = [];
  for (const c of cells) {
    for (const b of BOUNDS) {
      if (!b.links.includes(c.link) || !rowIn(b.rows, c.row_key)) continue;
      const values = valuesOf(byCell.get(keyOf(c)), b.measure);
      const bound = b.bound(c.rate_hz);
      const value = values.length === 0 ? null : b.stat(values);
      out.push({
        check: b.check,
        measure: b.measure,
        cell: c,
        n: values.length,
        value,
        bound,
        met: value === null ? null : value <= bound + EPS,
      });
    }
  }
  return out;
}

/** Each scheduled cell's mean of each measure over its walks with a value, where it has one. */
export function cellMeans(records, cells) {
  const byCell = byCellOf(records, cells);
  const out = [];
  for (const c of cells) {
    for (const measure of MEASURES) {
      const values = valuesOf(byCell.get(keyOf(c)), measure);
      if (values.length > 0) out.push({ cell: c, measure, n: values.length, mean: mean(values) });
    }
  }
  return out;
}

/**
 * Two nights walked on the same plans, measure by measure: `current`'s walks paired with
 * `baseline`'s of the same cell and trace position. `comparisons` gives, per measure, pool of
 * links and frame rate, the mean paired difference (current − baseline), its 95 % interval and
 * the one-sided p (the share of resamples at or below zero) from the cluster bootstrap stratified
 * by cell, and `p_holm`, Holm's adjustment over the `HOLM_MEASURES` comparisons that have a pair.
 * `per_cell` gives each cell's mean paired difference, how many pairs differ, and the walks with a
 * value in one night only. Throws when a pair's two walks are not the same walk.
 */
export function compareNights(current, baseline, cells, { seed }) {
  const cur = byCellOf(current, cells);
  const base = byCellOf(baseline, cells);
  for (const [k, pairs] of cur) {
    for (const [pair, r] of pairs) {
      const other = base.get(k).get(pair);
      if (other !== undefined && other.walk !== r.walk) {
        throw new Error(`pair ${pair} of cell ${k} is not the same walk in the two nights`);
      }
      if (other !== undefined && other.cluster !== r.cluster) {
        throw new Error(`pair ${pair} of cell ${k} is in another cluster in each night`);
      }
    }
  }
  /** The pairs of one cell with a value in both nights, in the current night's order. */
  const pairsIn = (k, measure) => {
    const out = [];
    for (const [pair, r] of cur.get(k)) {
      const other = base.get(k).get(pair);
      const v = valueIn(r, measure);
      const w = other === undefined ? undefined : valueIn(other, measure);
      if (v !== undefined && w !== undefined) out.push({ cluster: r.cluster, diff: v - w });
    }
    return out;
  };

  const comparisons = [];
  for (const measure of MEASURES) {
    for (const [pool, links] of Object.entries(POOLS)) {
      for (const rate_hz of RATES) {
        const keys = cells
          .filter((c) => c.rate_hz === rate_hz && links.includes(c.link))
          .map(keyOf)
          .sort();
        if (keys.length === 0) continue;
        const strata = [];
        for (const k of keys) {
          const clusters = new Map();
          for (const p of pairsIn(k, measure)) {
            if (!clusters.has(p.cluster)) clusters.set(p.cluster, []);
            clusters.get(p.cluster).push(p.diff);
          }
          if (clusters.size > 0)
            strata.push([...clusters.keys()].sort().map((c) => clusters.get(c)));
        }
        const boot = clusterBootstrap(strata, {
          resamples: RESAMPLES,
          seed: seedOf(seed, measure, pool, rate_hz),
        });
        const paired = boot.n > 0;
        comparisons.push({
          measure,
          pool,
          rate_hz,
          n_pairs: boot.n,
          diff: paired ? boot.diff : null,
          interval: paired ? [boot.lo, boot.hi] : null,
          p: paired ? boot.p : null,
          p_holm: null,
        });
      }
    }
  }
  const family = comparisons.filter((x) => HOLM_MEASURES.includes(x.measure) && x.n_pairs > 0);
  const adjusted = holm(family.map((x) => x.p));
  family.forEach((x, i) => {
    x.p_holm = adjusted[i];
  });

  const per_cell = [];
  for (const c of cells) {
    const k = keyOf(c);
    for (const measure of MEASURES) {
      const inCur = valuesOf(cur.get(k), measure).length;
      const inBase = valuesOf(base.get(k), measure).length;
      if (inCur === 0 && inBase === 0) continue;
      const diffs = pairsIn(k, measure).map((p) => p.diff);
      per_cell.push({
        cell: c,
        measure,
        n_pairs: diffs.length,
        diff: diffs.length === 0 ? null : mean(diffs),
        differing: diffs.filter((d) => Math.abs(d) > EPS).length,
        only_current: inCur - diffs.length,
        only_baseline: inBase - diffs.length,
      });
    }
  }
  return { comparisons, per_cell };
}
