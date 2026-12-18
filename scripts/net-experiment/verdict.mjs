// The three-arm verdict (docs/net-experiment.md, "The three-arm verdict"): whether the night's
// walk records favour W2 (head, watcher on) over O (head, watcher off) and W1 (the first night's
// watcher), by rules (a)–(d), the bound checks B1–B8 and Holm's correction over the (c) and (d)
// comparisons. Pure: records in, verdict out.
import { seedOf } from './rng.mjs';
import { clusterBootstrap, holm, percentile, ROUNDING } from './stats.mjs';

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

const ARMS = ['O', 'W1', 'W2'];
const LINKS = ['local', 'c100', 'c150', 'u40-120', 'u20-140', 'c250'];
const ROW_KEY =
  /^(press|turn|switch|tap|door-walk|x2\.3|stall:(held1|rel1|turn1|held25|lostrel)|door:.+|encounter:.+|crowd:[13])$/;
/** The arms a rule compares: a gap in any of them, in a cell the rule reads, fails the rule. */
const armsCompared = (rule) => (rule === 'd' ? ['W1', 'W2'] : ARMS);
const EVEN = POOLS.even;
const POOL_ORDER = ['even', 'uneven', 'c250', 'local', 'c100', 'c150'];
const POOL_LINKS = { ...POOLS, local: ['local'], c100: ['c100'], c150: ['c150'] };
const WORSE_P = 0.05;
/** Room for floating-point rounding at a bound, at zero and at the 10 ms of (b). */
const EPS = ROUNDING;
const RATES = [60, 30];
const W1_SLOWER_MS = 10;

const MOVES = ['press', 'turn', 'switch', 'tap', 'door-walk', 'x2.3'];
const SHARED = [...MOVES, 'door:', 'encounter:'];
const STEPS = ['turn', 'switch', 'tap', 'door-walk'];

/** A row list entry ending in ':' matches every row_key it begins. */
const rowIn = (rows, row_key) =>
  rows.some((r) => (r.endsWith(':') ? row_key.startsWith(r) : row_key === r));

/** The comparisons of rules (a) and (b), against O and W1; (a) also has bound B1. */
const BELOW = [
  { rule: 'a', measure: 'excess_stand', rows: STEPS, pools: ['uneven'] },
  { rule: 'b', measure: 'first_px_ms', rows: ['press'], pools: ['even', 'uneven'] },
];

/** Rules (c) and (d): the Holm family. (d) compares W2 with W1 only. */
const FAMILY_SPECS = [
  { rule: 'c', measure: 'recoils_3px', rows: SHARED, pools: ['even', 'uneven', 'c250'] },
  { rule: 'c', measure: 'compressed_share', rows: MOVES, pools: ['uneven'] },
  { rule: 'c', measure: 'off_tile', rows: SHARED, pools: ['even', 'uneven', 'c250'] },
  {
    rule: 'c',
    measure: 'lead_outside',
    rows: ['door-walk', 'door:', 'encounter:'],
    pools: ['even', 'uneven', 'c250'],
  },
  { rule: 'd', measure: 'excess_stand', rows: ['crowd:'], pools: ['local'] },
  { rule: 'd', measure: 'recoils_3px', rows: ['crowd:'], pools: ['local'] },
  { rule: 'd', measure: 'compressed_share', rows: MOVES, pools: ['local', 'c100', 'c150'] },
  { rule: 'd', measure: 'withdraw_px', rows: ['stall:'], pools: ['local'] },
  { rule: 'd', measure: 'withdraw_start_ms', rows: ['stall:'], pools: ['local'] },
];
const comparatorsOf = (rule) => (rule === 'd' ? ['W1'] : ['O', 'W1']);

const mean = (vs) => vs.reduce((s, v) => s + v, 0) / vs.length;
const share = (test) => (vs) => vs.filter(test).length / vs.length;
const count = (test) => (vs) => vs.filter(test).length;
const max = (vs) => vs.reduce((m, v) => (v > m ? v : m), -Infinity);

/** B1–B8: each reads every W2 value of one cell; `met` compares the statistic with the bound. */
const BOUNDS = [
  {
    rule: 'a',
    measure: 'excess_stand',
    rows: STEPS,
    links: EVEN,
    stat: share((v) => v > 0),
    bound: () => 0.03,
  },
  {
    rule: 'd',
    measure: 'excess_stand',
    rows: ['stall:held1'],
    links: ['local'],
    stat: mean,
    bound: () => 0.3,
  },
  {
    rule: 'd',
    measure: 'withdraw_px',
    rows: ['stall:held1'],
    links: ['local'],
    stat: count((v) => v >= 3),
    bound: () => 0,
  },
  {
    rule: 'd',
    measure: 'withdraw_px',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    stat: max,
    bound: () => 32,
  },
  {
    rule: 'd',
    measure: 'withdraw_start_ms',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    stat: max,
    bound: () => 2300,
  },
  {
    rule: 'd',
    measure: 'compressed_share',
    rows: MOVES,
    links: EVEN,
    stat: mean,
    bound: (rate) => (rate <= 30 ? 0.04 : 0.02),
  },
  {
    rule: 'd',
    measure: 'excess_stand',
    rows: ['crowd:'],
    links: ['local'],
    stat: share((v) => v > 0),
    bound: () => 0.03,
  },
  {
    rule: 'd',
    measure: 'recoils_3px',
    rows: ['crowd:'],
    links: ['local'],
    stat: count((v) => v > 0),
    bound: () => 0,
  },
];

const keyOf = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;
const entryKey = (e) => `${e.rule}|${e.measure}|${e.comparator}|${e.pool}|${e.rate_hz}`;
const ratesOf = (cells) => [...new Set(cells.map((c) => c.rate_hz))].sort((x, y) => y - x);

/** The scheduled cells a spec reads in one pool at one rate. */
const cellsFor = (cells, spec, pool, rate_hz) =>
  cells.filter(
    (c) =>
      c.rate_hz === rate_hz && POOL_LINKS[pool].includes(c.link) && rowIn(spec.rows, c.row_key),
  );

/** Every (c) and (d) comparison the cells feed, in family order. */
export function familyFor(cells) {
  const out = [];
  for (const rule of ['c', 'd']) {
    for (const measure of MEASURES) {
      const spec = FAMILY_SPECS.find((s) => s.rule === rule && s.measure === measure);
      if (!spec) continue;
      for (const comparator of comparatorsOf(rule)) {
        for (const pool of POOL_ORDER.filter((p) => spec.pools.includes(p))) {
          for (const rate_hz of ratesOf(cells)) {
            if (cellsFor(cells, spec, pool, rate_hz).length > 0) {
              out.push({ rule, measure, comparator, pool, rate_hz });
            }
          }
        }
      }
    }
  }
  return out;
}

const valueIn = (record, measure) => {
  const m = record.measures[measure];
  return m?.applies === true && Number.isFinite(m.value) ? m.value : undefined;
};
const isFlagged = (record, measure) => {
  const m = record.measures[measure];
  return m?.applies === true && m.value === null;
};

/** The verdict over the night's walk records; throws on a family or records it cannot trust. */
export function verdict(records, family, cells, { seed }) {
  const scheduled = new Map(cells.map((c) => [keyOf(c), c]));
  if (scheduled.size !== cells.length) throw new Error('a cell is listed twice in the cells');
  for (const c of cells) {
    if (!ROW_KEY.test(c.row_key)) throw new Error(`a cell's row_key ${c.row_key} is not a row`);
    if (!LINKS.includes(c.link)) throw new Error(`a cell's link ${c.link} is not one of the six`);
    if (!RATES.includes(c.rate_hz)) throw new Error(`a cell's rate ${c.rate_hz} is not 60 or 30`);
  }
  for (const r of records) {
    if (!ARMS.includes(r.arm)) throw new Error(`a record's arm ${r.arm} is not O, W1 or W2`);
    if (typeof r.cell?.row_key !== 'string') {
      throw new Error(`a ${r.arm} record has no cell with a row_key`);
    }
    if (typeof r.measures !== 'object' || r.measures === null || Array.isArray(r.measures)) {
      throw new Error(`a ${r.arm} record's measures are not an object`);
    }
    if (typeof r.pair !== 'string') throw new Error(`a ${r.arm} record's pair is not a string`);
    if (r.cluster === undefined || r.cluster === null) {
      throw new Error(`a ${r.arm} record of pair ${r.pair} has no cluster`);
    }
    if (!r.cell.row_key.startsWith('crowd:') && r.cluster !== r.pair) {
      throw new Error(
        `a ${r.arm} record of pair ${r.pair} outside the crowd has a cluster other than its pair`,
      );
    }
    const names = Object.keys(r.measures);
    if (names.length !== MEASURES.length || MEASURES.some((m) => !names.includes(m))) {
      throw new Error(`a ${r.arm} record's measures are not exactly ${MEASURES.join(', ')}`);
    }
    if (r.cell.row_key.startsWith('stall:') && r.measures.withdraw_px?.applies !== true) {
      throw new Error(`a ${r.arm} stall record's withdraw_px does not apply`);
    }
    for (const [name, m] of Object.entries(r.measures)) {
      if (typeof m?.applies !== 'boolean') {
        throw new Error(`measure ${name} of a ${r.arm} record has no boolean applies`);
      }
      if (m.applies && m.value !== null && !Number.isFinite(m.value)) {
        throw new Error(
          `measure ${name} of a ${r.arm} record applies with a value neither finite nor null`,
        );
      }
    }
  }
  const expected = familyFor(cells);
  const given = new Set(family.map(entryKey));
  if (
    given.size !== family.length ||
    given.size !== expected.length ||
    expected.some((e) => !given.has(entryKey(e)))
  ) {
    throw new Error('the family is not the one the scheduled cells feed');
  }

  // Records by cell and arm, each pair once, and a pair's seed the same in every arm.
  const byCell = new Map([...scheduled.keys()].map((k) => [k, { O: [], W1: [], W2: [] }]));
  const seen = new Set();
  const seedOfPair = new Map();
  for (const r of records) {
    const k = keyOf(r.cell);
    if (!scheduled.has(k)) continue;
    const id = `${r.arm}|${k}|${r.pair}`;
    if (seen.has(id))
      throw new Error(`two records of arm ${r.arm} share cell ${k} and pair ${r.pair}`);
    seen.add(id);
    const pairId = `${k}|${r.pair}`;
    if (seedOfPair.has(pairId) && seedOfPair.get(pairId) !== r.seed) {
      throw new Error(`pair ${r.pair} of cell ${k} carries different seeds across arms`);
    }
    seedOfPair.set(pairId, r.seed);
    byCell.get(k)[r.arm].push(r);
  }

  /** The pairs of one cell with a value in both W2 and the comparator, sorted by pair. */
  const pairsIn = (k, measure, comparator) => {
    const other = new Map();
    for (const r of byCell.get(k)[comparator]) {
      const v = valueIn(r, measure);
      if (v !== undefined) other.set(r.pair, v);
    }
    const out = [];
    for (const r of byCell.get(k).W2) {
      const v = valueIn(r, measure);
      if (v !== undefined && other.has(r.pair)) {
        out.push({ pair: r.pair, cluster: r.cluster, w2: v, other: other.get(r.pair) });
      }
    }
    return out;
  };

  const compare = (spec, comparator, pool, rate_hz) => {
    const { rule, measure } = spec;
    const keys = cellsFor(cells, spec, pool, rate_hz).map(keyOf).sort();
    const strata = [];
    const paired = [];
    for (const k of keys) {
      const pairs = pairsIn(k, measure, comparator);
      for (const p of pairs) paired.push(p);
      const clusters = new Map();
      for (const p of pairs) {
        if (!clusters.has(p.cluster)) clusters.set(p.cluster, []);
        clusters.get(p.cluster).push(p.w2 - p.other);
      }
      const sorted = [...clusters.keys()].sort().map((c) => clusters.get(c));
      if (sorted.length > 0) strata.push(sorted);
    }
    const boot = clusterBootstrap(strata, {
      resamples: RESAMPLES,
      seed: seedOf(seed, rule, measure, comparator, pool, rate_hz),
    });
    const out = { rule, measure, comparator, pool, rate_hz, n_pairs: boot.n, diff: boot.diff };
    if (rule === 'a' || rule === 'b') out.interval = boot.n === 0 ? null : [boot.lo, boot.hi];
    if (rule === 'b') {
      out.p95 =
        paired.length === 0
          ? null
          : {
              W2: percentile(
                paired.map((p) => p.w2),
                95,
              ),
              comparator: percentile(
                paired.map((p) => p.other),
                95,
              ),
            };
    }
    return { out, p: boot.p, keys };
  };

  // Comparisons: (a) and (b), then the family in family order.
  const comparisons = [];
  const reads = []; // [rule, measure, cell key, comparator] a comparison reads
  for (const spec of BELOW) {
    for (const comparator of ['O', 'W1']) {
      for (const pool of spec.pools) {
        for (const rate_hz of ratesOf(cells)) {
          if (cellsFor(cells, spec, pool, rate_hz).length === 0) continue;
          const { out, keys } = compare(spec, comparator, pool, rate_hz);
          comparisons.push(out);
          for (const k of keys) reads.push([spec.rule, spec.measure, k, comparator]);
        }
      }
    }
  }
  const familyResults = expected.map((e) => {
    const spec = FAMILY_SPECS.find((s) => s.rule === e.rule && s.measure === e.measure);
    const res = compare(spec, e.comparator, e.pool, e.rate_hz);
    for (const k of res.keys) reads.push([e.rule, e.measure, k, e.comparator]);
    return res;
  });
  const adjusted = holm(familyResults.map((r) => r.p));
  familyResults.forEach((r, i) => {
    r.out.p_adj = adjusted[i];
    r.out.worse = adjusted[i] < WORSE_P;
    comparisons.push(r.out);
  });

  // Bounds: one entry per scheduled cell of each check.
  const bounds = [];
  const boundReads = []; // [rule, measure, cell key]
  for (const c of cells) {
    for (const b of BOUNDS) {
      if (!b.links.includes(c.link) || !rowIn(b.rows, c.row_key)) continue;
      const values = byCell
        .get(keyOf(c))
        .W2.map((r) => valueIn(r, b.measure))
        .filter((v) => v !== undefined);
      const bound = b.bound(c.rate_hz);
      const value = values.length === 0 ? null : b.stat(values);
      bounds.push({
        rule: b.rule,
        measure: b.measure,
        cell: c,
        value,
        bound,
        met: value === null || value <= bound + EPS,
      });
      boundReads.push([b.rule, b.measure, keyOf(c)]);
    }
  }

  // Flagged walks per arm and measure.
  const flagged = Object.fromEntries(
    ARMS.map((a) => [a, Object.fromEntries(MEASURES.map((m) => [m, 0]))]),
  );
  for (const arms of byCell.values()) {
    for (const a of ARMS) {
      for (const r of arms[a]) {
        for (const m of MEASURES) if (isFlagged(r, m)) flagged[a][m] += 1;
      }
    }
  }

  // Lacking: a whole cell missing in an arm; a measure a rule reads flagged in every walk of an
  // arm it applies to; or a measure a comparator's walks apply that none of W2's do (save
  // withdraw_start_ms).
  const lacking = [];
  const applies = (r, m) => r.measures[m].applies === true;
  for (const c of cells) {
    const k = keyOf(c);
    const arms = byCell.get(k);
    const missing = ARMS.filter((a) => arms[a].length === 0);
    if (missing.length > 0) lacking.push({ cell: c, measure: null, arms: missing });
    const measuresRead = new Set(
      [...reads, ...boundReads].filter((x) => x[2] === k).map(([, measure]) => measure),
    );
    for (const m of MEASURES.filter((x) => measuresRead.has(x))) {
      const comparators = new Set(reads.filter((x) => x[2] === k && x[1] === m).map((x) => x[3]));
      // The withdrawal's start is left out: its absence (no withdrawal to time) is the good outcome.
      const w2Absent =
        m !== 'withdraw_start_ms' &&
        arms.W2.length > 0 &&
        !arms.W2.some((r) => applies(r, m)) &&
        [...comparators].some((cmp) => arms[cmp].some((r) => applies(r, m)));
      const lackingArms = ARMS.filter((a) => {
        if (a === 'W2' && w2Absent) return true;
        const applying = arms[a].filter((r) => applies(r, m));
        return applying.length > 0 && applying.every((r) => isFlagged(r, m));
      });
      if (lackingArms.length > 0) lacking.push({ cell: c, measure: m, arms: lackingArms });
    }
  }
  /** Whether a rule reads a cell (and, for a measure, that measure there). */
  const ruleReads = (rule, k, measure) =>
    [...reads, ...boundReads].some(
      (x) => x[0] === rule && x[2] === k && (measure === null || x[1] === measure),
    );
  const failsByLacking = (rule) =>
    lacking.some(
      (l) =>
        ruleReads(rule, keyOf(l.cell), l.measure) &&
        l.arms.some((a) => armsCompared(rule).includes(a)),
    );

  // Unpaired: a cell and measure a comparison reads with no pair against one of its comparators.
  const unpaired = [];
  for (const c of cells) {
    const k = keyOf(c);
    for (const m of MEASURES) {
      const comparators = [
        ...new Set(reads.filter((x) => x[2] === k && x[1] === m).map((x) => x[3])),
      ];
      if (comparators.length === 0) continue;
      const used = new Set(['W2', ...comparators]);
      const hidden = lacking.some(
        (l) =>
          keyOf(l.cell) === k &&
          (l.measure === null || l.measure === m) &&
          l.arms.some((a) => used.has(a)),
      );
      if (hidden) continue;
      if (comparators.some((cmp) => pairsIn(k, m, cmp).length === 0))
        unpaired.push({ cell: c, measure: m });
    }
  }

  // Each arm's mean per cell and measure, over walks with a value.
  const per_cell = [];
  for (const c of cells) {
    for (const m of MEASURES) {
      for (const a of ARMS) {
        const values = byCell
          .get(keyOf(c))
          [a].map((r) => valueIn(r, m))
          .filter((v) => v !== undefined);
        if (values.length > 0)
          per_cell.push({ cell: c, measure: m, arm: a, n: values.length, mean: mean(values) });
      }
    }
  }

  const of = (rule) => comparisons.filter((x) => x.rule === rule);
  const boundsMet = (rule) => bounds.filter((b) => b.rule === rule).every((b) => b.met);
  const rules = {
    a:
      of('a').every((x) => x.interval !== null && x.interval[1] < -EPS) &&
      boundsMet('a') &&
      !failsByLacking('a'),
    b:
      of('b').every((x) =>
        x.comparator === 'O'
          ? x.interval !== null && x.interval[1] < -EPS
          : x.interval === null || x.interval[0] <= W1_SLOWER_MS + EPS,
      ) && !failsByLacking('b'),
    c: of('c').every((x) => !x.worse) && !failsByLacking('c'),
    d: of('d').every((x) => !x.worse) && boundsMet('d') && !failsByLacking('d'),
  };
  // A rule and rate with nothing to read: W2 is favoured only when every rule reads both rates.
  const uncovered = [];
  for (const rule of ['a', 'b', 'c', 'd']) {
    for (const rate_hz of RATES) {
      const read =
        comparisons.some((x) => x.rule === rule && x.rate_hz === rate_hz && x.n_pairs > 0) ||
        bounds.some((b) => b.rule === rule && b.cell.rate_hz === rate_hz && b.value !== null);
      if (!read) uncovered.push({ rule, rate_hz });
    }
  }
  // A scheduled cell no comparison and no bound reads: W2 is favoured only when there is none.
  const readCells = new Set([...reads, ...boundReads].map((x) => x[2]));
  const unread = cells.filter((c) => !readCells.has(keyOf(c)));
  return {
    favoured:
      rules.a && rules.b && rules.c && rules.d && uncovered.length === 0 && unread.length === 0,
    rules,
    uncovered,
    unread,
    comparisons,
    bounds,
    per_cell,
    flagged,
    lacking,
    unpaired,
  };
}
