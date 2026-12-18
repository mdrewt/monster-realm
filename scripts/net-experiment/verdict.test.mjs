// verdict.mjs: the three-arm verdict over synthetic walk records (rules (a)-(d), the bound
// checks, pairing, flagged and lacking cells, Holm over the family).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seedOf } from './rng.mjs';
import { clusterBootstrap } from './stats.mjs';
import { familyFor, MEASURES, POOLS, RESAMPLES, verdict } from './verdict.mjs';

// ---------- fixtures ----------

const ARMS = ['O', 'W1', 'W2'];
const SEED = 7;
const cell = (row_key, link, rate_hz) => ({ row_key, link, rate_hz });
const cellKey = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;
const entry = (rule, measure, comparator, pool, rate_hz) => ({
  rule,
  measure,
  comparator,
  pool,
  rate_hz,
});

/** Sentinels a fixture override returns: keep the base value, or applies:false. */
const KEEP = Symbol('keep');
const OFF = Symbol('off');

function rowMeasures(row_key) {
  if (row_key === 'press') return ['first_px_ms', 'recoils_3px', 'compressed_share', 'off_tile'];
  if (row_key === 'x2.3') return ['recoils_3px', 'compressed_share', 'off_tile'];
  if (row_key === 'door-walk') {
    return ['excess_stand', 'recoils_3px', 'compressed_share', 'off_tile', 'lead_outside'];
  }
  if (row_key.startsWith('encounter:') || row_key.startsWith('door:')) {
    return ['recoils_3px', 'off_tile', 'lead_outside'];
  }
  if (['turn', 'switch', 'tap'].includes(row_key)) {
    return ['excess_stand', 'recoils_3px', 'compressed_share', 'off_tile'];
  }
  if (row_key.startsWith('stall:')) return ['excess_stand', 'withdraw_px', 'withdraw_start_ms'];
  if (row_key.startsWith('crowd:')) return ['excess_stand', 'recoils_3px'];
  throw new Error(`no fixture measures for ${row_key}`);
}

/** Values under which W2 is favoured: better or equal everywhere, every bound met. */
function baseValue(arm, measure, i) {
  switch (measure) {
    case 'excess_stand':
      return arm === 'W2' ? 0 : 1;
    case 'first_px_ms':
      return arm === 'W2' ? 50 + i : 55 + i;
    case 'withdraw_start_ms':
      return 100;
    default:
      return 0;
  }
}

/**
 * Records for every arm, cell and walk index, each carrying every measure: a measure its row does
 * not carry is applies:false. `set` overrides a row's measure, `drop` removes a record.
 */
function build(cells, { n = 4, set = () => KEEP, drop = () => false, clusterOf } = {}) {
  const out = [];
  for (const c of cells) {
    const key = cellKey(c);
    const count = typeof n === 'function' ? n(key) : n;
    const carried = rowMeasures(c.row_key);
    for (const arm of ARMS) {
      for (let i = 0; i < count; i += 1) {
        if (drop(arm, key, i)) continue;
        const measures = {};
        for (const m of MEASURES) {
          let v = carried.includes(m) ? set(arm, key, i, m) : OFF;
          if (v === KEEP) v = baseValue(arm, m, i);
          measures[m] = v === OFF ? { applies: false, value: null } : { applies: true, value: v };
        }
        out.push({
          arm,
          cell: { ...c },
          pair: `w${i}`,
          cluster: clusterOf ? clusterOf(arm, key, i) : `w${i}`,
          seed: 1000 + i,
          measures,
        });
      }
    }
  }
  return out;
}

const run = (cells, records) => verdict(records, familyFor(cells), cells, { seed: SEED });

function comparisonFor(out, rule, measure, comparator, pool, rate_hz) {
  const found = out.comparisons.filter(
    (c) =>
      c.rule === rule &&
      c.measure === measure &&
      c.comparator === comparator &&
      c.pool === pool &&
      c.rate_hz === rate_hz,
  );
  assert.equal(
    found.length,
    1,
    `one comparison ${rule} ${measure} ${comparator} ${pool} ${rate_hz}`,
  );
  return found[0];
}

function boundFor(out, measure, c) {
  const found = out.bounds.filter((b) => b.measure === measure && cellKey(b.cell) === cellKey(c));
  assert.equal(found.length, 1, `one bound ${measure} ${cellKey(c)}`);
  return found[0];
}

function zeroFlagged() {
  const per = () => Object.fromEntries(MEASURES.map((m) => [m, 0]));
  return { O: per(), W1: per(), W2: per() };
}

const TURN_U60 = cell('turn', 'u40-120', 60);
const TURN_U30 = cell('turn', 'u40-120', 30);
const TURN_L60 = cell('turn', 'local', 60);
const PRESS_L60 = cell('press', 'local', 60);
const PRESS_L30 = cell('press', 'local', 30);
const PRESS_U60 = cell('press', 'u20-140', 60);
const HELD1 = cell('stall:held1', 'local', 60);
const CROWD1 = cell('crowd:1', 'local', 60);
const FAV_CELLS = [TURN_U60, TURN_U30, TURN_L60, PRESS_L60, PRESS_L30, PRESS_U60, HELD1, CROWD1];

/** One override: `value` for (arm, cell, measure), every walk unless `only` names an index. */
const setOne = (arm, c, measure, value, only) => (a, key, i, m) =>
  a === arm && key === cellKey(c) && m === measure && (only === undefined || only === i)
    ? typeof value === 'function'
      ? value(i)
      : value
    : KEEP;

const ALL_HOLD = { a: true, b: true, c: true, d: true };

// ---------- constants and the family ----------

test('MEASURES, RESAMPLES and POOLS are the verdict table and its pools [wr261204-z1a.1]', () => {
  assert.deepEqual(MEASURES, [
    'excess_stand',
    'first_px_ms',
    'recoils_3px',
    'compressed_share',
    'off_tile',
    'lead_outside',
    'withdraw_px',
    'withdraw_start_ms',
  ]);
  assert.equal(RESAMPLES, 10000);
  assert.deepEqual(POOLS, {
    even: ['local', 'c100', 'c150'],
    uneven: ['u40-120', 'u20-140'],
    c250: ['c250'],
  });
});

test('familyFor lists every (c) and (d) entry a small cell list feeds, in family order [wr261204-z1a.1]', () => {
  const cells = [
    cell('door:portal', 'c250', 30),
    cell('x2.3', 'c100', 60),
    cell('stall:held25', 'local', 30),
    cell('tap', 'u20-140', 60),
    cell('press', 'c150', 30),
    cell('encounter:wild', 'local', 60),
  ];
  const sharedRows = (measure) => [
    entry('c', measure, 'O', 'even', 60),
    entry('c', measure, 'O', 'even', 30),
    entry('c', measure, 'O', 'uneven', 60),
    entry('c', measure, 'O', 'c250', 30),
    entry('c', measure, 'W1', 'even', 60),
    entry('c', measure, 'W1', 'even', 30),
    entry('c', measure, 'W1', 'uneven', 60),
    entry('c', measure, 'W1', 'c250', 30),
  ];
  assert.deepEqual(familyFor(cells), [
    ...sharedRows('recoils_3px'),
    entry('c', 'compressed_share', 'O', 'uneven', 60),
    entry('c', 'compressed_share', 'W1', 'uneven', 60),
    ...sharedRows('off_tile'),
    entry('c', 'lead_outside', 'O', 'even', 60),
    entry('c', 'lead_outside', 'O', 'c250', 30),
    entry('c', 'lead_outside', 'W1', 'even', 60),
    entry('c', 'lead_outside', 'W1', 'c250', 30),
    entry('d', 'compressed_share', 'W1', 'c100', 60),
    entry('d', 'compressed_share', 'W1', 'c150', 30),
    entry('d', 'withdraw_px', 'W1', 'local', 30),
    entry('d', 'withdraw_start_ms', 'W1', 'local', 30),
  ]);
});

// ---------- refusals ----------

test('verdict throws on a family missing an entry or with an extra one, and accepts any order [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  const family = familyFor(FAV_CELLS);
  assert.throws(() => verdict(records, family.slice(1), FAV_CELLS, { seed: SEED }), /family/);
  const extra = [...family, entry('c', 'lead_outside', 'O', 'even', 60)];
  assert.throws(() => verdict(records, extra, FAV_CELLS, { seed: SEED }), /family/);
  const reversed = [...family].reverse();
  assert.equal(verdict(records, reversed, FAV_CELLS, { seed: SEED }).favoured, true);
});

test('verdict throws on two records sharing arm, cell and pair [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  const twin = structuredClone(records.find((r) => r.arm === 'W2' && r.pair === 'w1'));
  assert.throws(() => run(FAV_CELLS, [...records, twin]), /share/);
});

test('the same arm and pair name in another scheduled cell is a different walk [wr261204-z1a.1]', () => {
  // TURN_L60 holds one walk per arm, so a W2 walk named w1 there is new to that cell.
  const records = build(FAV_CELLS, { n: (key) => (key === cellKey(TURN_L60) ? 1 : 4) });
  const elsewhere = build([TURN_L60], { n: 2 }).find((r) => r.arm === 'W2' && r.pair === 'w1');
  const out = run(FAV_CELLS, [...records, elsewhere]);
  const w2 = out.per_cell.find(
    (p) => cellKey(p.cell) === cellKey(TURN_L60) && p.measure === 'excess_stand' && p.arm === 'W2',
  );
  assert.equal(w2.n, 2);
});

test('verdict throws when one pair carries different seeds across arms [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  const w1 = records.find(
    (r) => r.arm === 'W1' && r.pair === 'w2' && cellKey(r.cell) === cellKey(PRESS_L60),
  );
  w1.seed += 1;
  assert.throws(() => run(FAV_CELLS, records), /seeds/);
});

test('one pair name with different seeds in two scheduled cells is accepted [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  for (const r of records) if (cellKey(r.cell) === cellKey(PRESS_L30)) r.seed += 500;
  assert.equal(run(FAV_CELLS, records).favoured, true);
});

test('verdict refuses a record whose arm is not O, W1 or W2 [wr261204-z1a.1]', () => {
  for (const arm of ['W3', 'o', '']) {
    const records = build(FAV_CELLS);
    records.find((r) => r.arm === 'W2' && cellKey(r.cell) === cellKey(PRESS_L60)).arm = arm;
    assert.throws(() => run(FAV_CELLS, records), /arm/, `arm ${JSON.stringify(arm)}`);
  }
});

test('verdict refuses a cell listed twice in cells [wr261204-z1a.1]', () => {
  const cells = [...FAV_CELLS, { ...PRESS_L60 }];
  assert.throws(() => verdict(build(FAV_CELLS), familyFor(cells), cells, { seed: SEED }), /twice/);
});

/** Press records at 60 Hz with W2's first walk carrying `measureEntry` for first_px_ms. */
function withFirstPx(measureEntry) {
  const records = build([PRESS_L60]);
  records.find((x) => x.arm === 'W2' && x.pair === 'w0').measures.first_px_ms = measureEntry;
  return records;
}

test('verdict refuses a measure whose applies is not a boolean or whose value is not finite or null [wr261204-z1a.1]', () => {
  // Each refusal names the field at fault.
  const refused = [
    [{ applies: 'yes', value: 3 }, /applies/],
    [{ applies: 1, value: 3 }, /applies/],
    [{ applies: null, value: null }, /applies/],
    [{ value: 3 }, /applies/],
    [{ applies: true, value: Number.NaN }, /value/],
    [{ applies: true, value: Number.POSITIVE_INFINITY }, /value/],
    [{ applies: true, value: Number.NEGATIVE_INFINITY }, /value/],
    [{ applies: true }, /value/],
    [{ applies: true, value: undefined }, /value/],
    [{ applies: true, value: '3' }, /value/],
  ];
  refused.forEach(([m, word], i) => {
    assert.throws(() => run([PRESS_L60], withFirstPx(m)), word, `refused entry ${i}`);
  });
});

test('verdict accepts applies:false with any value, and a finite or null value [wr261204-z1a.1]', () => {
  const accepted = [
    { applies: false, value: 'x' },
    { applies: false, value: Number.NaN },
    { applies: false },
    { applies: true, value: null },
    { applies: true, value: 0 },
  ];
  accepted.forEach((m, i) => {
    assert.doesNotThrow(() => run([PRESS_L60], withFirstPx(m)), `accepted entry ${i}`);
  });
});

// ---------- the favoured arms ----------

test('synthetic arms better or equal everywhere favour W2 with every rule holding [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  assert.equal(out.favoured, true);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.deepEqual(out.lacking, []);
  assert.deepEqual(out.unpaired, []);
  assert.deepEqual(out.flagged, zeroFlagged());
});

test('comparisons list (a), then (b), then the family, each only where a cell feeds it [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  const got = out.comparisons.map((c) => [c.rule, c.measure, c.comparator, c.pool, c.rate_hz]);
  const shared = (measure) => [
    ['c', measure, 'O', 'even', 60],
    ['c', measure, 'O', 'even', 30],
    ['c', measure, 'O', 'uneven', 60],
    ['c', measure, 'O', 'uneven', 30],
    ['c', measure, 'W1', 'even', 60],
    ['c', measure, 'W1', 'even', 30],
    ['c', measure, 'W1', 'uneven', 60],
    ['c', measure, 'W1', 'uneven', 30],
  ];
  assert.deepEqual(got, [
    ['a', 'excess_stand', 'O', 'uneven', 60],
    ['a', 'excess_stand', 'O', 'uneven', 30],
    ['a', 'excess_stand', 'W1', 'uneven', 60],
    ['a', 'excess_stand', 'W1', 'uneven', 30],
    ['b', 'first_px_ms', 'O', 'even', 60],
    ['b', 'first_px_ms', 'O', 'even', 30],
    ['b', 'first_px_ms', 'O', 'uneven', 60],
    ['b', 'first_px_ms', 'W1', 'even', 60],
    ['b', 'first_px_ms', 'W1', 'even', 30],
    ['b', 'first_px_ms', 'W1', 'uneven', 60],
    ...shared('recoils_3px'),
    ['c', 'compressed_share', 'O', 'uneven', 60],
    ['c', 'compressed_share', 'O', 'uneven', 30],
    ['c', 'compressed_share', 'W1', 'uneven', 60],
    ['c', 'compressed_share', 'W1', 'uneven', 30],
    ...shared('off_tile'),
    ['d', 'excess_stand', 'W1', 'local', 60],
    ['d', 'recoils_3px', 'W1', 'local', 60],
    ['d', 'compressed_share', 'W1', 'local', 60],
    ['d', 'compressed_share', 'W1', 'local', 30],
    ['d', 'withdraw_px', 'W1', 'local', 60],
    ['d', 'withdraw_start_ms', 'W1', 'local', 60],
  ]);
});

test('a comparison gives its pairs, W2-less-comparator diff, interval, p95 and adjusted p [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  const a = comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 60);
  assert.equal(a.n_pairs, 4);
  assert.equal(a.diff, -1);
  assert.deepEqual(a.interval, [-1, -1]);
  const b = comparisonFor(out, 'b', 'first_px_ms', 'O', 'even', 60);
  assert.equal(b.n_pairs, 4);
  assert.equal(b.diff, -5);
  assert.deepEqual(b.interval, [-5, -5]);
  // Nearest-rank 95th of W2's 50..53 and O's 55..58.
  assert.deepEqual(b.p95, { W2: 53, comparator: 58 });
  // Two even cells at 60 Hz feed the pooled recoil comparison.
  const c = comparisonFor(out, 'c', 'recoils_3px', 'O', 'even', 60);
  assert.equal(c.n_pairs, 8);
  assert.equal(c.p_adj, 1);
  assert.equal(c.worse, false);
  const d = comparisonFor(out, 'd', 'compressed_share', 'W1', 'local', 60);
  assert.equal(d.n_pairs, 8);
  assert.equal(d.worse, false);
});

test('bounds give one entry per scheduled cell of each check [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  const got = out.bounds.map((b) => `${b.rule}|${b.measure}|${cellKey(b.cell)}`).sort();
  assert.deepEqual(
    got,
    [
      'a|excess_stand|turn|local|60',
      'd|excess_stand|stall:held1|local|60',
      'd|withdraw_px|stall:held1|local|60',
      'd|compressed_share|turn|local|60',
      'd|compressed_share|press|local|60',
      'd|compressed_share|press|local|30',
      'd|excess_stand|crowd:1|local|60',
      'd|recoils_3px|crowd:1|local|60',
    ].sort(),
  );
  assert.ok(out.bounds.every((b) => b.met === true));
});

// ---------- each rule failing ----------

test('(a) fails when the uneven interval against O reaches zero [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_U60, 'excess_stand', 0) }));
  assert.deepEqual(comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 60).interval, [0, 0]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
  assert.equal(out.favoured, false);
});

test('(a) fails when the 30 Hz uneven interval against W1 reaches zero [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('W1', TURN_U30, 'excess_stand', 0) }));
  assert.deepEqual(comparisonFor(out, 'a', 'excess_stand', 'W1', 'uneven', 30).interval, [0, 0]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
  assert.equal(out.favoured, false);
});

test('(a) fails by its even-link bound while every interval lies below zero [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W2', TURN_L60, 'excess_stand', 1, 0) }),
  );
  assert.deepEqual(boundFor(out, 'excess_stand', TURN_L60), {
    rule: 'a',
    measure: 'excess_stand',
    cell: TURN_L60,
    value: 0.25,
    bound: 0.03,
    met: false,
  });
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
  assert.equal(out.favoured, false);
});

test('(a) with no pair on a pool has no interval and fails [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_U30, 'excess_stand', OFF) }));
  const a = comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 30);
  assert.equal(a.n_pairs, 0);
  assert.equal(a.interval, null);
  assert.deepEqual(out.unpaired, [{ cell: TURN_U30, measure: 'excess_stand' }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
});

test('(b) fails when the interval against O reaches zero [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('O', PRESS_U60, 'first_px_ms', (i) => 50 + i) }),
  );
  assert.deepEqual(comparisonFor(out, 'b', 'first_px_ms', 'O', 'uneven', 60).interval, [0, 0]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, b: false });
  assert.equal(out.favoured, false);
});

test('(b) fails when the interval against W1 starts above 10 ms [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W1', PRESS_L30, 'first_px_ms', (i) => 39 + i) }),
  );
  assert.deepEqual(comparisonFor(out, 'b', 'first_px_ms', 'W1', 'even', 30).interval, [11, 11]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, b: false });
  assert.equal(out.favoured, false);
});

test('(b) holds when the interval against W1 starts at exactly 10 ms [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W1', PRESS_L30, 'first_px_ms', (i) => 40 + i) }),
  );
  assert.deepEqual(comparisonFor(out, 'b', 'first_px_ms', 'W1', 'even', 30).interval, [10, 10]);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

test('(b) against W1 with no pair has no interval and holds [wr261204-z1a.1]', () => {
  const set = (a, _key, _i, m) => (a === 'W1' && m === 'first_px_ms' ? OFF : KEEP);
  const out = run(FAV_CELLS, build(FAV_CELLS, { set }));
  assert.equal(comparisonFor(out, 'b', 'first_px_ms', 'W1', 'even', 60).interval, null);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.deepEqual(out.unpaired, [
    { cell: PRESS_L60, measure: 'first_px_ms' },
    { cell: PRESS_L30, measure: 'first_px_ms' },
    { cell: PRESS_U60, measure: 'first_px_ms' },
  ]);
});

test('(c) fails when W2 recoils more on the uneven pool [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('W2', TURN_U60, 'recoils_3px', 10) }));
  const c = comparisonFor(out, 'c', 'recoils_3px', 'O', 'uneven', 60);
  assert.equal(c.worse, true);
  assert.equal(c.p_adj, 0);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
  assert.equal(out.favoured, false);
});

test('(d) fails by a worse compressed share against W1 with its bound met [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W2', PRESS_L30, 'compressed_share', 0.01) }),
  );
  assert.equal(comparisonFor(out, 'd', 'compressed_share', 'W1', 'local', 30).worse, true);
  assert.equal(boundFor(out, 'compressed_share', PRESS_L30).met, true);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
  assert.equal(out.favoured, false);
});

test('(d) fails by a bound with no comparison worse [wr261204-z1a.1]', () => {
  const set = (a, key, i, m) =>
    (a === 'W2' || a === 'W1') && key === cellKey(HELD1) && m === 'withdraw_px' && i === 0
      ? 3
      : KEEP;
  const out = run(FAV_CELLS, build(FAV_CELLS, { set }));
  assert.equal(comparisonFor(out, 'd', 'withdraw_px', 'W1', 'local', 60).worse, false);
  assert.equal(boundFor(out, 'withdraw_px', HELD1).met, false);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
  assert.equal(out.favoured, false);
});

// ---------- lacking cells ----------

test('an arm with no record in a cell lacks that cell and fails the rules reading it [wr261204-z1a.1]', () => {
  const drop = (a, key) => a === 'W1' && key === cellKey(TURN_U60);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: TURN_U60, measure: null, arms: ['W1'] }]);
  assert.deepEqual(out.unpaired, []);
  assert.deepEqual(out.rules, { a: false, b: true, c: false, d: true });
  assert.equal(out.favoured, false);
});

test('a cell missing in two arms names both in arm order [wr261204-z1a.1]', () => {
  const drop = (a, key) => (a === 'W2' || a === 'O') && key === cellKey(PRESS_U60);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: PRESS_U60, measure: null, arms: ['O', 'W2'] }]);
  assert.deepEqual(out.rules, { a: true, b: false, c: false, d: true });
});

test('a crowd cell missing only in O fails no rule [wr261204-z1a.1]', () => {
  const drop = (a, key) => a === 'O' && key === cellKey(CROWD1);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: null, arms: ['O'] }]);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

test('a crowd cell missing in W2 fails (d) [wr261204-z1a.1]', () => {
  const drop = (a, key) => a === 'W2' && key === cellKey(CROWD1);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: null, arms: ['W2'] }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
});

test('a cell flagged throughout in one arm lacks for that measure and fails its rule [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W1', TURN_U60, 'recoils_3px', null) }),
  );
  assert.deepEqual(out.lacking, [{ cell: TURN_U60, measure: 'recoils_3px', arms: ['W1'] }]);
  assert.equal(out.flagged.W1.recoils_3px, 4);
  assert.deepEqual(out.unpaired, []);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
  assert.equal(out.favoured, false);
});

test('a crowd measure flagged throughout in O lacks but fails no rule [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', CROWD1, 'excess_stand', null) }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: 'excess_stand', arms: ['O'] }]);
  assert.equal(out.flagged.O.excess_stand, 4);
  assert.equal(out.favoured, true);
});

// ---------- not applying, flagged, unpaired ----------

test('a measure not applying in one arm leaves that walk out of pairing, not flagged [wr261204-z1a.1]', () => {
  const set = (a, key, i, m) => {
    if (key !== cellKey(TURN_U60) || m !== 'compressed_share' || i !== 0) return KEEP;
    return a === 'O' ? OFF : 0.5;
  };
  const out = run(FAV_CELLS, build(FAV_CELLS, { set }));
  // Uneven 60 Hz reads the turn and press cells: 4 + 4 walks, less the one O does not apply to.
  const vsO = comparisonFor(out, 'c', 'compressed_share', 'O', 'uneven', 60);
  assert.equal(vsO.n_pairs, 7);
  assert.ok(vsO.diff === 0, `diff ${vsO.diff}`);
  const vsW1 = comparisonFor(out, 'c', 'compressed_share', 'W1', 'uneven', 60);
  assert.equal(vsW1.n_pairs, 8);
  assert.ok(vsW1.diff === 0, `diff ${vsW1.diff}`);
  assert.deepEqual(out.flagged, zeroFlagged());
  assert.deepEqual(out.lacking, []);
  assert.deepEqual(out.unpaired, []);
  assert.equal(out.favoured, true);
});

test('a flagged walk is counted for its arm and measure and left out of pairing [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('O', PRESS_L60, 'first_px_ms', null, 0) }),
  );
  const want = zeroFlagged();
  want.O.first_px_ms = 1;
  assert.deepEqual(out.flagged, want);
  const b = comparisonFor(out, 'b', 'first_px_ms', 'O', 'even', 60);
  assert.equal(b.n_pairs, 3);
  assert.equal(b.diff, -5);
  assert.deepEqual(out.lacking, []);
  assert.equal(out.favoured, true);
});

test('a cell with no pair for a measure is named in unpaired and the verdict stands [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_L60, 'off_tile', OFF) }));
  assert.deepEqual(out.unpaired, [{ cell: TURN_L60, measure: 'off_tile' }]);
  assert.equal(comparisonFor(out, 'c', 'off_tile', 'O', 'even', 60).n_pairs, 4);
  assert.equal(comparisonFor(out, 'c', 'off_tile', 'W1', 'even', 60).n_pairs, 8);
  assert.deepEqual(out.lacking, []);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

test('unpaired names a cell and measure once when both comparators lack a pair [wr261204-z1a.1]', () => {
  const set = (a, key, _i, m) =>
    (a === 'O' || a === 'W1') && key === cellKey(TURN_L60) && m === 'off_tile' ? OFF : KEEP;
  const out = run(FAV_CELLS, build(FAV_CELLS, { set }));
  assert.deepEqual(out.unpaired, [{ cell: TURN_L60, measure: 'off_tile' }]);
  assert.equal(out.favoured, true);
});

test('records in unscheduled cells are left out [wr261204-z1a.1]', () => {
  const stray = cell('tap', 'u40-120', 60);
  const set = (a, _key, _i, m) => {
    if (a !== 'W2') return KEEP;
    if (m === 'recoils_3px') return 10;
    if (m === 'excess_stand') return null;
    return KEEP;
  };
  const records = [...build(FAV_CELLS), ...build([stray], { set })];
  const out = run(FAV_CELLS, records);
  assert.equal(out.favoured, true);
  assert.deepEqual(out.flagged, zeroFlagged());
  assert.ok(out.per_cell.every((p) => cellKey(p.cell) !== cellKey(stray)));
});

test('per_cell gives each measure mean per arm over walks with a value [wr261204-z1a.1]', () => {
  const cells = [CROWD1];
  const set = (a, _key, i, m) => {
    if (m !== 'excess_stand') return KEEP;
    if (a === 'O') return i === 0 ? 4 : 6;
    if (a === 'W1') return i === 0 ? 2 : OFF;
    return i === 0 ? 0 : null;
  };
  const out = run(cells, build(cells, { n: 2, set }));
  assert.deepEqual(out.per_cell, [
    { cell: CROWD1, measure: 'excess_stand', arm: 'O', n: 2, mean: 5 },
    { cell: CROWD1, measure: 'excess_stand', arm: 'W1', n: 1, mean: 2 },
    { cell: CROWD1, measure: 'excess_stand', arm: 'W2', n: 1, mean: 0 },
    { cell: CROWD1, measure: 'recoils_3px', arm: 'O', n: 2, mean: 0 },
    { cell: CROWD1, measure: 'recoils_3px', arm: 'W1', n: 2, mean: 0 },
    { cell: CROWD1, measure: 'recoils_3px', arm: 'W2', n: 2, mean: 0 },
  ]);
});

// ---------- pools and clusters ----------

test('c250 feeds (c) only: no even-link bound or (d) comparison reads it [wr261204-z1a.1]', () => {
  const C250 = cell('turn', 'c250', 60);
  const cells = [C250];
  assert.deepEqual(familyFor(cells), [
    entry('c', 'recoils_3px', 'O', 'c250', 60),
    entry('c', 'recoils_3px', 'W1', 'c250', 60),
    entry('c', 'off_tile', 'O', 'c250', 60),
    entry('c', 'off_tile', 'W1', 'c250', 60),
  ]);
  // W2 stands still in every walk and compresses half its moves: B1 or (d) would fail it.
  const loose = (a, _key, _i, m) => {
    if (a === 'W2' && m === 'excess_stand') return 1;
    if (m === 'compressed_share') return a === 'W1' ? 0 : 0.5;
    return KEEP;
  };
  const out = run(cells, build(cells, { set: loose }));
  assert.deepEqual(out.bounds, []);
  assert.deepEqual(
    out.comparisons.map((c) => [c.rule, c.measure, c.comparator, c.pool]),
    [
      ['c', 'recoils_3px', 'O', 'c250'],
      ['c', 'recoils_3px', 'W1', 'c250'],
      ['c', 'off_tile', 'O', 'c250'],
      ['c', 'off_tile', 'W1', 'c250'],
    ],
  );
  assert.deepEqual(out.rules, ALL_HOLD);
  // A worse off-tile share on c250 fails (c).
  const worse = (a, key, i, m) => (m === 'off_tile' && a === 'W2' ? 1 : loose(a, key, i, m));
  const failed = run(cells, build(cells, { set: worse }));
  assert.equal(failed.rules.c, false);
});

test('crowd walkers sharing a cluster resample together [wr261204-z1a.1]', () => {
  const cells = [CROWD1];
  // Ten walkers of one walk 1 better for W1, one walker of another walk 1 better for W2.
  const set = (a, _key, i, m) => (a === 'W1' && m === 'excess_stand' ? (i < 10 ? -1 : 1) : KEEP);
  const walkOf = (a, _key, i) => (a === 'W2' ? (i < 10 ? 'walk-a' : 'walk-b') : `w${i}`);
  const clustered = run(cells, build(cells, { n: 11, set, clusterOf: walkOf }));
  const c = comparisonFor(clustered, 'd', 'excess_stand', 'W1', 'local', 60);
  assert.equal(c.n_pairs, 11);
  assert.ok(Math.abs(c.diff - 9 / 11) < 1e-12);
  // Two clusters: both draws of the lone walker (P = 0.25) reach zero or below.
  assert.ok(c.p_adj > 0.1, `p_adj ${c.p_adj}`);
  assert.equal(c.worse, false);
  assert.equal(clustered.rules.d, true);
  // Each walker its own cluster: a draw of six lone-walker records out of eleven is rare.
  const apart = run(cells, build(cells, { n: 11, set }));
  assert.equal(comparisonFor(apart, 'd', 'excess_stand', 'W1', 'local', 60).worse, true);
  assert.equal(apart.rules.d, false);
});

// ---------- Holm over the family ----------

/** 14 walks +1 and 2 walks -2.5: a resample reaches zero when it draws 5+ of the two (P ~ 0.041). */
const marginal = (i) => (i < 14 ? { w2: 1, other: 0 } : { w2: 0, other: 2.5 });

test('Holm: two marginal (d) comparisons are worse alone and neither worse together [wr261204-z1a.1]', () => {
  const cells = [HELD1];
  const build16 = (pxMarginal) =>
    build(cells, {
      n: 16,
      set: (a, _key, i, m) => {
        if (a === 'O') return KEEP;
        const side = a === 'W2' ? 'w2' : 'other';
        if (m === 'withdraw_start_ms') return 100 + marginal(i)[side];
        if (m === 'withdraw_px') return pxMarginal ? marginal(i)[side] : a === 'W2' ? 1 : 0;
        return KEEP;
      },
    });
  // withdraw_px constantly 1 worse (p = 0): Holm judges withdraw_start_ms at the full 5 %.
  const alone = run(cells, build16(false));
  const start = comparisonFor(alone, 'd', 'withdraw_start_ms', 'W1', 'local', 60);
  assert.equal(comparisonFor(alone, 'd', 'withdraw_px', 'W1', 'local', 60).worse, true);
  assert.ok(start.p_adj > 0.025 && start.p_adj < 0.05, `p_adj ${start.p_adj}`);
  assert.equal(start.worse, true);
  // Both marginal: the smaller is doubled past 0.05 and the larger is raised to it.
  const together = run(cells, build16(true));
  for (const measure of ['withdraw_px', 'withdraw_start_ms']) {
    const c = comparisonFor(together, 'd', measure, 'W1', 'local', 60);
    assert.ok(c.p_adj >= 0.05, `${measure} p_adj ${c.p_adj}`);
    assert.equal(c.worse, false);
  }
  assert.equal(together.rules.d, true);
});

test('Holm: two marginal (c) recoil comparisons are worse alone and neither worse together [wr261204-z1a.1]', () => {
  const PRESS_U = cell('press', 'u40-120', 60);
  const cells = [PRESS_U];
  const build16 = (bothMarginal) =>
    build(cells, {
      n: 16,
      set: (a, _key, i, m) => {
        if (m === 'compressed_share') return a === 'W2' ? 0.5 : 0;
        if (m === 'off_tile') return a === 'W2' ? 1 : 0;
        if (m !== 'recoils_3px') return KEEP;
        if (a === 'W2') return marginal(i).w2;
        if (a === 'O' || bothMarginal) return marginal(i).other;
        return marginal(i).w2 - 1;
      },
    });
  // Four comparisons at p = 0 and one marginal: the marginal one is worse.
  const alone = run(cells, build16(false));
  const vsO = comparisonFor(alone, 'c', 'recoils_3px', 'O', 'uneven', 60);
  assert.ok(vsO.p_adj > 0.025 && vsO.p_adj < 0.05, `p_adj ${vsO.p_adj}`);
  assert.equal(vsO.worse, true);
  assert.equal(comparisonFor(alone, 'c', 'recoils_3px', 'W1', 'uneven', 60).worse, true);
  // Two marginal: neither is worse.
  const together = run(cells, build16(true));
  for (const comparator of ['O', 'W1']) {
    const c = comparisonFor(together, 'c', 'recoils_3px', comparator, 'uneven', 60);
    assert.ok(c.p_adj >= 0.05, `${comparator} p_adj ${c.p_adj}`);
    assert.equal(c.worse, false);
  }
});

// ---------- each bound at its edge and one step over ----------

test('B1 meets 3 excess walks in 100 on an even link and fails 4 [wr261204-z1a.1]', () => {
  const TURN_C100 = cell('turn', 'c100', 60);
  const cells = [TURN_C100];
  const withExcess = (k) =>
    run(
      cells,
      build(cells, {
        n: 100,
        set: (a, _key, i, m) => (m !== 'excess_stand' ? OFF : a === 'W2' ? (i < k ? 1 : 0) : KEEP),
      }),
    );
  const at = withExcess(3);
  assert.deepEqual(boundFor(at, 'excess_stand', TURN_C100), {
    rule: 'a',
    measure: 'excess_stand',
    cell: TURN_C100,
    value: 0.03,
    bound: 0.03,
    met: true,
  });
  assert.equal(at.rules.a, true);
  const over = withExcess(4);
  const b = boundFor(over, 'excess_stand', TURN_C100);
  assert.equal(b.value, 0.04);
  assert.equal(b.met, false);
  assert.equal(over.rules.a, false);
});

test('B2 meets a mean excess of 0.30 in the held1 stall and fails 0.31 [wr261204-z1a.1]', () => {
  const cells = [HELD1];
  const withValues = (valueAt) =>
    run(
      cells,
      build(cells, {
        n: 10,
        set: (a, _key, i, m) => (a === 'W2' && m === 'excess_stand' ? valueAt(i) : KEEP),
      }),
    );
  const at = withValues((i) => (i < 3 ? 1 : 0));
  assert.deepEqual(boundFor(at, 'excess_stand', HELD1), {
    rule: 'd',
    measure: 'excess_stand',
    cell: HELD1,
    value: 0.3,
    bound: 0.3,
    met: true,
  });
  assert.equal(at.rules.d, true);
  const over = withValues((i) => (i === 0 ? 3.1 : 0));
  const b = boundFor(over, 'excess_stand', HELD1);
  assert.ok(Math.abs(b.value - 0.31) < 1e-12, `value ${b.value}`);
  assert.equal(b.met, false);
  assert.equal(over.rules.d, false);
});

test('B3 meets a held1 withdrawal of 2.9 px and fails one of 3 px [wr261204-z1a.1]', () => {
  const cells = [HELD1];
  const withPx = (px) =>
    run(
      cells,
      build(cells, {
        set: (a, _key, i, m) => (a !== 'O' && m === 'withdraw_px' && i === 0 ? px : KEEP),
      }),
    );
  const at = withPx(2.9);
  assert.deepEqual(boundFor(at, 'withdraw_px', HELD1), {
    rule: 'd',
    measure: 'withdraw_px',
    cell: HELD1,
    value: 0,
    bound: 0,
    met: true,
  });
  assert.equal(at.rules.d, true);
  const over = withPx(3);
  const b = boundFor(over, 'withdraw_px', HELD1);
  assert.equal(b.value, 1);
  assert.equal(b.met, false);
  assert.equal(over.rules.d, false);
});

test('B4 meets a longest withdrawal of 32 px in held25 and lostrel and fails 33 [wr261204-z1a.1]', () => {
  const HELD25 = cell('stall:held25', 'local', 60);
  const LOSTREL = cell('stall:lostrel', 'local', 30);
  const cells = [HELD25, LOSTREL];
  const withPx = (lostrelPx) =>
    run(
      cells,
      build(cells, {
        set: (a, key, i, m) => {
          if (a === 'O' || m !== 'withdraw_px' || i !== 0) return KEEP;
          return key === cellKey(LOSTREL) ? lostrelPx : 32;
        },
      }),
    );
  const at = withPx(32);
  for (const c of cells) {
    assert.deepEqual(boundFor(at, 'withdraw_px', c), {
      rule: 'd',
      measure: 'withdraw_px',
      cell: c,
      value: 32,
      bound: 32,
      met: true,
    });
  }
  // One withdraw_px and one withdraw_start_ms check per cell; the held1 checks read neither.
  assert.equal(at.bounds.length, 4);
  assert.equal(at.rules.d, true);
  const over = withPx(33);
  const b = boundFor(over, 'withdraw_px', LOSTREL);
  assert.equal(b.value, 33);
  assert.equal(b.met, false);
  assert.equal(boundFor(over, 'withdraw_px', HELD25).met, true);
  assert.equal(over.rules.d, false);
});

test('B5 meets a latest withdrawal start of 2300 ms and fails 2300.1 [wr261204-z1a.1]', () => {
  const LOSTREL = cell('stall:lostrel', 'local', 60);
  const cells = [LOSTREL];
  const withStart = (ms) =>
    run(
      cells,
      build(cells, {
        n: 2,
        set: (a, _key, i, m) => (a !== 'O' && m === 'withdraw_start_ms' && i === 0 ? ms : KEEP),
      }),
    );
  const at = withStart(2300);
  assert.deepEqual(boundFor(at, 'withdraw_start_ms', LOSTREL), {
    rule: 'd',
    measure: 'withdraw_start_ms',
    cell: LOSTREL,
    value: 2300,
    bound: 2300,
    met: true,
  });
  assert.equal(at.rules.d, true);
  const over = withStart(2300.1);
  const b = boundFor(over, 'withdraw_start_ms', LOSTREL);
  assert.equal(b.value, 2300.1);
  assert.equal(b.met, false);
  assert.equal(over.rules.d, false);
});

test('B6 meets 0.02 at 60 Hz and 0.04 at 30 Hz; 0.03 fails at 60 and passes at 30 [wr261204-z1a.1]', () => {
  const P60 = cell('press', 'local', 60);
  const P30 = cell('press', 'c150', 30);
  const cells = [P60, P30];
  const withShares = (at60, at30) =>
    run(
      cells,
      build(cells, {
        n: 1,
        set: (a, key, _i, m) =>
          a !== 'O' && m === 'compressed_share' ? (key === cellKey(P60) ? at60 : at30) : KEEP,
      }),
    );
  const edge = withShares(0.02, 0.04);
  assert.deepEqual(boundFor(edge, 'compressed_share', P60), {
    rule: 'd',
    measure: 'compressed_share',
    cell: P60,
    value: 0.02,
    bound: 0.02,
    met: true,
  });
  assert.deepEqual(boundFor(edge, 'compressed_share', P30), {
    rule: 'd',
    measure: 'compressed_share',
    cell: P30,
    value: 0.04,
    bound: 0.04,
    met: true,
  });
  assert.equal(edge.rules.d, true);
  const over = withShares(0.021, 0.041);
  assert.equal(boundFor(over, 'compressed_share', P60).met, false);
  assert.equal(boundFor(over, 'compressed_share', P30).met, false);
  assert.equal(over.rules.d, false);
  const mid = withShares(0.03, 0.03);
  assert.equal(boundFor(mid, 'compressed_share', P60).met, false);
  assert.equal(boundFor(mid, 'compressed_share', P30).met, true);
  assert.equal(mid.rules.d, false);
});

test('B7 meets 3 excess crowd records in 100 and fails 4 [wr261204-z1a.1]', () => {
  const CROWD3 = cell('crowd:3', 'local', 30);
  const cells = [CROWD1, CROWD3];
  const withExcess = (k3) =>
    run(
      cells,
      build(cells, {
        n: 100,
        set: (a, key, i, m) => {
          if (a !== 'W2' || m !== 'excess_stand') return KEEP;
          return i < (key === cellKey(CROWD3) ? k3 : 3) ? 1 : 0;
        },
      }),
    );
  const at = withExcess(3);
  for (const c of cells) {
    assert.deepEqual(boundFor(at, 'excess_stand', c), {
      rule: 'd',
      measure: 'excess_stand',
      cell: c,
      value: 0.03,
      bound: 0.03,
      met: true,
    });
  }
  assert.equal(at.rules.d, true);
  const over = withExcess(4);
  const b = boundFor(over, 'excess_stand', CROWD3);
  assert.equal(b.value, 0.04);
  assert.equal(b.met, false);
  assert.equal(over.rules.d, false);
});

test('B8 meets a crowd with no recoil record and fails one [wr261204-z1a.1]', () => {
  const CROWD3 = cell('crowd:3', 'local', 60);
  const cells = [CROWD3];
  const withRecoil = (r) =>
    run(
      cells,
      build(cells, {
        set: (a, _key, i, m) => (a !== 'O' && m === 'recoils_3px' && i === 0 ? r : KEEP),
      }),
    );
  const at = withRecoil(0);
  assert.deepEqual(boundFor(at, 'recoils_3px', CROWD3), {
    rule: 'd',
    measure: 'recoils_3px',
    cell: CROWD3,
    value: 0,
    bound: 0,
    met: true,
  });
  assert.equal(at.rules.d, true);
  const over = withRecoil(1);
  const b = boundFor(over, 'recoils_3px', CROWD3);
  assert.equal(b.value, 1);
  assert.equal(b.met, false);
  assert.equal(over.rules.d, false);
});

test('a bound with no W2 value is met with value null [wr261204-z1a.1]', () => {
  const cells = [HELD1];
  const out = run(
    cells,
    build(cells, { set: (a, _key, _i, m) => (a === 'W2' && m === 'excess_stand' ? OFF : KEEP) }),
  );
  assert.deepEqual(boundFor(out, 'excess_stand', HELD1), {
    rule: 'd',
    measure: 'excess_stand',
    cell: HELD1,
    value: null,
    bound: 0.3,
    met: true,
  });
  assert.equal(out.rules.d, true);
});

test('B1 counts walks with an excess, not stand-stills, when walks have several [wr261204-z1a.1]', () => {
  const TURN_C100 = cell('turn', 'c100', 60);
  const cells = [TURN_C100];
  const out = run(
    cells,
    build(cells, {
      n: 100,
      set: (a, _key, i, m) => (m !== 'excess_stand' ? OFF : a === 'W2' ? (i < 3 ? 5 : 0) : KEEP),
    }),
  );
  const b = boundFor(out, 'excess_stand', TURN_C100);
  assert.equal(b.value, 0.03);
  assert.equal(b.met, true);
  assert.equal(out.rules.a, true);
});

test('B6 on c100 is the mean of walks with different shares [wr261204-z1a.1]', () => {
  const P100 = cell('press', 'c100', 60);
  const cells = [P100];
  const withShares = (shares) =>
    run(
      cells,
      build(cells, {
        set: (_a, _key, i, m) => (m === 'compressed_share' ? shares[i] : KEEP),
      }),
    );
  const at = withShares([0.01, 0.03, 0.02, 0.02]);
  const met = boundFor(at, 'compressed_share', P100);
  assert.ok(Math.abs(met.value - 0.02) < 1e-12, `value ${met.value}`);
  assert.equal(met.bound, 0.02);
  assert.equal(met.met, true);
  assert.equal(at.rules.d, true);
  const over = withShares([0.01, 0.03, 0.02, 0.03]);
  const failed = boundFor(over, 'compressed_share', P100);
  assert.ok(Math.abs(failed.value - 0.0225) < 1e-12, `value ${failed.value}`);
  assert.equal(failed.met, false);
  assert.equal(over.rules.d, false);
});

// ---------- lacking reads through the arms a rule compares ----------

test('O flagged throughout for a measure only B1 reads lacks and fails (a) [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('O', TURN_L60, 'excess_stand', null) }),
  );
  assert.deepEqual(out.lacking, [{ cell: TURN_L60, measure: 'excess_stand', arms: ['O'] }]);
  assert.deepEqual(out.unpaired, []);
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
  assert.equal(out.favoured, false);
});

test('W1 flagged throughout for the held1 stand-still B2 reads lacks and fails (d) [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('W1', HELD1, 'excess_stand', null) }));
  assert.deepEqual(out.lacking, [{ cell: HELD1, measure: 'excess_stand', arms: ['W1'] }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
  assert.equal(out.favoured, false);
});

test('O flagged throughout for the held1 stand-still B2 reads lacks and leaves (d) holding [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', HELD1, 'excess_stand', null) }));
  assert.deepEqual(out.lacking, [{ cell: HELD1, measure: 'excess_stand', arms: ['O'] }]);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

test('O missing an even turn cell that (a) reads only through B1 fails (a) [wr261204-z1a.1]', () => {
  const drop = (a, key) => a === 'O' && key === cellKey(TURN_L60);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: TURN_L60, measure: null, arms: ['O'] }]);
  // (c) compares the cell's recoils and off-tile share with O as well.
  assert.deepEqual(out.rules, { a: false, b: true, c: false, d: true });
});

test('O flagged throughout for recoils on an even turn cell fails (c) and leaves (a) holding [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_L60, 'recoils_3px', null) }));
  assert.deepEqual(out.lacking, [{ cell: TURN_L60, measure: 'recoils_3px', arms: ['O'] }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
});

test('W2 flagged throughout for the held1 stand-still fails (d) with B2 met at value null [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('W2', HELD1, 'excess_stand', null) }));
  assert.deepEqual(out.lacking, [{ cell: HELD1, measure: 'excess_stand', arms: ['W2'] }]);
  const b2 = boundFor(out, 'excess_stand', HELD1);
  assert.equal(b2.value, null);
  assert.equal(b2.met, true);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
  assert.equal(out.favoured, false);
});

test('O missing an even x2.3 cell fails (c) alone [wr261204-z1a.1]', () => {
  const X23 = cell('x2.3', 'c100', 60);
  const cells = [...FAV_CELLS, X23];
  const drop = (a, key) => a === 'O' && key === cellKey(X23);
  const out = run(cells, build(cells, { drop }));
  assert.deepEqual(out.lacking, [{ cell: X23, measure: null, arms: ['O'] }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
});

test('W1 missing a press cell fails (b) [wr261204-z1a.1]', () => {
  const drop = (a, key) => a === 'W1' && key === cellKey(PRESS_L60);
  const out = run(FAV_CELLS, build(FAV_CELLS, { drop }));
  assert.deepEqual(out.lacking, [{ cell: PRESS_L60, measure: null, arms: ['W1'] }]);
  assert.equal(out.rules.b, false);
});

test('W1 missing the held1 cell fails (d) and O missing it does not [wr261204-z1a.1]', () => {
  const missingIn = (arm) =>
    run(FAV_CELLS, build(FAV_CELLS, { drop: (a, key) => a === arm && key === cellKey(HELD1) }));
  const w1 = missingIn('W1');
  assert.deepEqual(w1.lacking, [{ cell: HELD1, measure: null, arms: ['W1'] }]);
  assert.equal(w1.rules.d, false);
  const o = missingIn('O');
  assert.deepEqual(o.lacking, [{ cell: HELD1, measure: null, arms: ['O'] }]);
  assert.deepEqual(o.rules, ALL_HOLD);
});

const ENC = cell('encounter:wild', 'local', 60);

test('a measure lacks when every walk it applies to is flagged, not-applying walks left out [wr261204-z1a.1]', () => {
  const lead = (i) => (i < 2 ? OFF : null);
  const out = run([ENC], build([ENC], { set: setOne('W1', ENC, 'lead_outside', lead) }));
  assert.deepEqual(out.lacking, [{ cell: ENC, measure: 'lead_outside', arms: ['W1'] }]);
  assert.equal(out.flagged.W1.lead_outside, 2);
  assert.deepEqual(out.rules, { a: true, b: true, c: false, d: true });
});

test('a measure with one valued walk among those it applies to does not lack [wr261204-z1a.1]', () => {
  const lead = (i) => (i === 0 ? OFF : i === 1 ? 0 : null);
  const out = run([ENC], build([ENC], { set: setOne('W1', ENC, 'lead_outside', lead) }));
  assert.deepEqual(out.lacking, []);
  assert.equal(out.rules.c, true);
});

test('a measure applying to no walk of an arm does not lack and leaves the cell unpaired [wr261204-z1a.1]', () => {
  const out = run([ENC], build([ENC], { set: setOne('W1', ENC, 'lead_outside', OFF) }));
  assert.deepEqual(out.lacking, []);
  assert.deepEqual(out.unpaired, [{ cell: ENC, measure: 'lead_outside' }]);
});

test('unpaired names a crowd cell with no W2-W1 pair while O, which (d) does not compare, lacks it [wr261204-z1a.1]', () => {
  const set = (a, _key, _i, m) => {
    if (m !== 'recoils_3px') return KEEP;
    if (a === 'O') return null;
    if (a === 'W1') return OFF;
    return KEEP;
  };
  const out = run([CROWD1], build([CROWD1], { set }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: 'recoils_3px', arms: ['O'] }]);
  assert.deepEqual(out.unpaired, [{ cell: CROWD1, measure: 'recoils_3px' }]);
  assert.equal(out.rules.d, true);
});

test('unpaired names a crowd cell missing in O when W1 has no recoil to pair [wr261204-z1a.1]', () => {
  const out = run(
    [CROWD1],
    build([CROWD1], {
      drop: (a) => a === 'O',
      set: (a, _key, _i, m) => (a === 'W1' && m === 'recoils_3px' ? OFF : KEEP),
    }),
  );
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: null, arms: ['O'] }]);
  assert.deepEqual(out.unpaired, [{ cell: CROWD1, measure: 'recoils_3px' }]);
});

test('unpaired leaves out a crowd measure W1, the (d) comparator, lacks [wr261204-z1a.1]', () => {
  const out = run([CROWD1], build([CROWD1], { set: setOne('W1', CROWD1, 'recoils_3px', null) }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: 'recoils_3px', arms: ['W1'] }]);
  assert.deepEqual(out.unpaired, []);
});

test('unpaired leaves out a crowd measure W2 lacks [wr261204-z1a.1]', () => {
  const out = run([CROWD1], build([CROWD1], { set: setOne('W2', CROWD1, 'recoils_3px', null) }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: 'recoils_3px', arms: ['W2'] }]);
  assert.deepEqual(out.unpaired, []);
});

test('unpaired names a measure with no pair when the arm lacks only another measure of the cell [wr261204-z1a.1]', () => {
  const set = (a, _key, _i, m) => {
    if (a !== 'W1') return KEEP;
    if (m === 'excess_stand') return null;
    if (m === 'recoils_3px') return OFF;
    return KEEP;
  };
  const out = run([CROWD1], build([CROWD1], { set }));
  assert.deepEqual(out.lacking, [{ cell: CROWD1, measure: 'excess_stand', arms: ['W1'] }]);
  assert.deepEqual(out.unpaired, [{ cell: CROWD1, measure: 'recoils_3px' }]);
});

test('unpaired leaves out an even turn recoil O lacks, since (c) compares O [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_L60, 'recoils_3px', null) }));
  assert.deepEqual(out.lacking, [{ cell: TURN_L60, measure: 'recoils_3px', arms: ['O'] }]);
  assert.deepEqual(out.unpaired, []);
});

// ---------- coverage at both rates ----------

const ALL_UNCOVERED = [
  { rule: 'a', rate_hz: 60 },
  { rule: 'a', rate_hz: 30 },
  { rule: 'b', rate_hz: 60 },
  { rule: 'b', rate_hz: 30 },
  { rule: 'c', rate_hz: 60 },
  { rule: 'c', rate_hz: 30 },
  { rule: 'd', rate_hz: 60 },
  { rule: 'd', rate_hz: 30 },
];

test('no cells leave every rule uncovered at both rates and W2 not favoured [wr261204-z1a.1]', () => {
  const out = verdict([], [], [], { seed: 1 });
  assert.deepEqual(out.uncovered, ALL_UNCOVERED);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, false);
});

test('cells feeding every rule at 60 and 30 Hz leave nothing uncovered [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  assert.deepEqual(out.uncovered, []);
  assert.equal(out.favoured, true);
});

test('only 60 Hz cells leave each rule uncovered at 30 Hz and W2 not favoured [wr261204-z1a.1]', () => {
  const cells = FAV_CELLS.filter((c) => c.rate_hz === 60);
  const out = run(cells, build(cells));
  assert.deepEqual(
    out.uncovered,
    ALL_UNCOVERED.filter((u) => u.rate_hz === 30),
  );
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, false);
});

test('a bound alone covers its rule at a rate [wr261204-z1a.1]', () => {
  const TURN_L30 = cell('turn', 'local', 30);
  const cells = [TURN_L60, TURN_L30];
  const out = run(cells, build(cells));
  // (a) reads B1 only on even links; nothing feeds (b).
  assert.deepEqual(out.uncovered, [
    { rule: 'b', rate_hz: 60 },
    { rule: 'b', rate_hz: 30 },
  ]);
  assert.equal(out.favoured, false);
});

// ---------- the 1e-9 tolerance ----------

test('B6 is met by a mean that rounds just above 0.02 [wr261204-z1a.1]', () => {
  const shares = [2 / 50, 0, 7 / 50, 0, 0, 0, 0, 0, 0];
  const cells = [PRESS_L60];
  const out = run(
    cells,
    build(cells, { n: 9, set: (_a, _key, i, m) => (m === 'compressed_share' ? shares[i] : KEEP) }),
  );
  const b = boundFor(out, 'compressed_share', PRESS_L60);
  assert.ok(Math.abs(b.value - 0.02) < 1e-12, `value ${b.value}`);
  assert.equal(b.met, true);
  assert.equal(out.rules.d, true);
});

test('B6 fails a mean 1e-8 above 0.02 [wr261204-z1a.1]', () => {
  const cells = [PRESS_L60];
  const out = run(
    cells,
    build(cells, {
      n: 1,
      set: (_a, _key, _i, m) => (m === 'compressed_share' ? 0.02000001 : KEEP),
    }),
  );
  assert.equal(boundFor(out, 'compressed_share', PRESS_L60).met, false);
  assert.equal(out.rules.d, false);
});

/** (b) on the 60 Hz press cell with W2 at 16.1 ms, O at 30 ms and W1 at `w1` in every walk. */
const firstPxAgainstW1 = (w1) => {
  const cells = [PRESS_L60];
  const values = { O: 30, W1: w1, W2: 16.1 };
  return run(
    cells,
    build(cells, { set: (a, _key, _i, m) => (m === 'first_px_ms' ? values[a] : KEEP) }),
  );
};

test('(b) holds when W2 is 16.1 ms against W1 at 6.1 ms [wr261204-z1a.1]', () => {
  const out = firstPxAgainstW1(6.1);
  const vsW1 = comparisonFor(out, 'b', 'first_px_ms', 'W1', 'even', 60);
  assert.ok(Math.abs(vsW1.interval[0] - 10) < 1e-12, `interval ${vsW1.interval}`);
  assert.equal(out.rules.b, true);
});

test('(b) fails when W2 is 1e-6 ms more than 10 ms slower than W1 [wr261204-z1a.1]', () => {
  const out = firstPxAgainstW1(6.1 - 1e-6);
  assert.equal(out.rules.b, false);
});

test('(a) holds with the interval against O at -1e-6 and fails at -1e-12 [wr261204-z1a.1]', () => {
  const withO = (v) =>
    run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', TURN_U60, 'excess_stand', v) }));
  const below = withO(1e-6);
  const hiBelow = comparisonFor(below, 'a', 'excess_stand', 'O', 'uneven', 60).interval[1];
  assert.ok(Math.abs(hiBelow + 1e-6) < 1e-15, `hi ${hiBelow}`);
  assert.deepEqual(below.rules, ALL_HOLD);
  const atZero = withO(1e-12);
  assert.deepEqual(atZero.rules, { ...ALL_HOLD, a: false });
});

test('(b) against O holds at -1e-6 ms and fails at -1e-12 ms [wr261204-z1a.1]', () => {
  const withGap = (gap) =>
    run(
      FAV_CELLS,
      build(FAV_CELLS, { set: setOne('O', PRESS_U60, 'first_px_ms', (i) => 50 + i + gap) }),
    );
  assert.deepEqual(withGap(1e-6).rules, ALL_HOLD);
  assert.deepEqual(withGap(1e-12).rules, { ...ALL_HOLD, b: false });
});

const CROWD3_L60 = cell('crowd:3', 'local', 60);

/** One crowd walk of three walkers, every walker in one cluster, recoils per arm. */
const crowdRecoils = (recoils) =>
  run(
    [CROWD3_L60],
    build([CROWD3_L60], {
      n: 3,
      set: (a, _key, i, m) => (m === 'recoils_3px' && a !== 'O' ? recoils[a][i] : KEEP),
      clusterOf: () => 'walk-a',
    }),
  );

test('a difference that sums to rounding error is not worse against W1 [wr261204-z1a.1]', () => {
  const out = crowdRecoils({ W2: [50, 100 / 3, 0], W1: [0, 0, 500 / 6] });
  const c = comparisonFor(out, 'd', 'recoils_3px', 'W1', 'local', 60);
  assert.equal(c.n_pairs, 3);
  assert.equal(c.p_adj, 1);
  assert.equal(c.worse, false);
});

test('a difference of 1e-6 in every walker is worse against W1 [wr261204-z1a.1]', () => {
  const out = crowdRecoils({ W2: [1e-6, 1e-6, 1e-6], W1: [0, 0, 0] });
  const c = comparisonFor(out, 'd', 'recoils_3px', 'W1', 'local', 60);
  assert.equal(c.p_adj, 0);
  assert.equal(c.worse, true);
});

// ---------- intervals with spread ----------

test('(a) fails on an interval against O that starts below zero and ends at or above it [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('O', TURN_U60, 'excess_stand', (i) => (i === 3 ? -0.5 : 1)) }),
  );
  const [lo, hi] = comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 60).interval;
  assert.ok(lo < 0 && hi >= 0, `interval ${lo}, ${hi}`);
  assert.deepEqual(out.rules, { ...ALL_HOLD, a: false });
});

test('(b) fails on an interval against O that starts below zero and ends at or above it [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, {
      set: setOne('O', PRESS_U60, 'first_px_ms', (i) => (i === 3 ? 37 : 55 + i)),
    }),
  );
  const [lo, hi] = comparisonFor(out, 'b', 'first_px_ms', 'O', 'uneven', 60).interval;
  assert.ok(lo < 0 && hi >= 0, `interval ${lo}, ${hi}`);
  assert.deepEqual(out.rules, { ...ALL_HOLD, b: false });
});

test('(b) holds on an interval against W1 that starts at or below 10 ms and ends above it [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, {
      set: setOne('W1', PRESS_L30, 'first_px_ms', (i) => (i === 3 ? 33 : 42 + i)),
    }),
  );
  const [lo, hi] = comparisonFor(out, 'b', 'first_px_ms', 'W1', 'even', 30).interval;
  assert.ok(lo <= 10 && hi > 10, `interval ${lo}, ${hi}`);
  assert.deepEqual(out.rules, ALL_HOLD);
});

test('(b) against O with no pair has no interval and fails [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: setOne('O', PRESS_U60, 'first_px_ms', OFF) }));
  assert.equal(comparisonFor(out, 'b', 'first_px_ms', 'O', 'uneven', 60).interval, null);
  assert.deepEqual(out.rules, { ...ALL_HOLD, b: false });
});

test('(b) p95 is the nearest-rank 95th percentile of each column [wr261204-z1a.1]', () => {
  const cells = [PRESS_L60];
  const out = run(cells, build(cells, { n: 20 }));
  // W2 is 50..69 and O 55..74: rank 19 of 20 (the 90th percentile is rank 18).
  assert.deepEqual(comparisonFor(out, 'b', 'first_px_ms', 'O', 'even', 60).p95, {
    W2: 68,
    comparator: 73,
  });
});

// ---------- the seed and the family ----------

const SPREAD_W2 = [0, 0.3, 0.1, 0.7, 0.2, 0.9, 0.4, 0.05];

/** The uneven turn cell alone, W2's stand-stills spread and O's at 1 in each of eight walks. */
const spreadRecords = () =>
  build([TURN_U60], {
    n: 8,
    set: (a, _key, i, m) => (m === 'excess_stand' && a === 'W2' ? SPREAD_W2[i] : KEEP),
  });

test('the verdict seed reaches the resampling of each comparison [wr261204-z1a.1]', () => {
  const cells = [TURN_U60];
  const records = spreadRecords();
  const out = verdict(records, familyFor(cells), cells, { seed: SEED });
  const got = comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 60);
  const strata = [SPREAD_W2.map((v) => [v - 1])];
  const want = clusterBootstrap(strata, {
    resamples: 10000,
    seed: seedOf(SEED, 'a', 'excess_stand', 'O', 'uneven', 60),
  });
  assert.equal(got.n_pairs, 8);
  assert.equal(got.diff, want.diff);
  assert.deepEqual(got.interval, [want.lo, want.hi]);
  const other = verdict(records, familyFor(cells), cells, { seed: SEED + 1 });
  assert.notDeepEqual(
    comparisonFor(other, 'a', 'excess_stand', 'O', 'uneven', 60).interval,
    got.interval,
  );
});

test('familyFor and comparisons cover switch, door-walk, encounter and uneven lead_outside cells [wr261204-z1a.1]', () => {
  const SW = cell('switch', 'u40-120', 60);
  const DW = cell('door-walk', 'u20-140', 30);
  const cells = [SW, DW, ENC];
  const shared = (measure, comparator) => [
    entry('c', measure, comparator, 'even', 60),
    entry('c', measure, comparator, 'uneven', 60),
    entry('c', measure, comparator, 'uneven', 30),
  ];
  assert.deepEqual(familyFor(cells), [
    ...shared('recoils_3px', 'O'),
    ...shared('recoils_3px', 'W1'),
    entry('c', 'compressed_share', 'O', 'uneven', 60),
    entry('c', 'compressed_share', 'O', 'uneven', 30),
    entry('c', 'compressed_share', 'W1', 'uneven', 60),
    entry('c', 'compressed_share', 'W1', 'uneven', 30),
    ...shared('off_tile', 'O'),
    ...shared('off_tile', 'W1'),
    entry('c', 'lead_outside', 'O', 'even', 60),
    entry('c', 'lead_outside', 'O', 'uneven', 30),
    entry('c', 'lead_outside', 'W1', 'even', 60),
    entry('c', 'lead_outside', 'W1', 'uneven', 30),
  ]);
  const out = run(cells, build(cells));
  const aRows = out.comparisons
    .filter((c) => c.rule === 'a')
    .map((c) => [c.comparator, c.pool, c.rate_hz, c.n_pairs]);
  assert.deepEqual(aRows, [
    ['O', 'uneven', 60, 4],
    ['O', 'uneven', 30, 4],
    ['W1', 'uneven', 60, 4],
    ['W1', 'uneven', 30, 4],
  ]);
  assert.equal(comparisonFor(out, 'c', 'lead_outside', 'O', 'uneven', 30).n_pairs, 4);
  assert.equal(comparisonFor(out, 'c', 'lead_outside', 'W1', 'even', 60).n_pairs, 4);
  assert.deepEqual(out.rules, ALL_HOLD);
});

test('Holm: one family spans (c) and (d), so a (d) comparison raises a marginal (c) one past 5 % [wr261204-z1a.1]', () => {
  const cells = [PRESS_L60];
  const out = run(
    cells,
    build(cells, {
      n: 16,
      set: (a, _key, i, m) => {
        if (m === 'off_tile') return a === 'W2' ? 1 : 0;
        if (m !== 'recoils_3px') return KEEP;
        if (a === 'W2') return marginal(i).w2;
        if (a === 'O') return marginal(i).other;
        return marginal(i).w2 - 1;
      },
    }),
  );
  // Family: four (c) entries (three at p = 0, one marginal) and (d)'s compressed share at p = 1.
  const d = comparisonFor(out, 'd', 'compressed_share', 'W1', 'local', 60);
  assert.equal(d.p_adj, 1);
  const vsO = comparisonFor(out, 'c', 'recoils_3px', 'O', 'even', 60);
  assert.ok(vsO.p_adj > 0.05 && vsO.p_adj < 0.1, `p_adj ${vsO.p_adj}`);
  assert.equal(vsO.worse, false);
});

// ---------- lacking cells fail a rule on their own ----------

const TURN_U2_60 = cell('turn', 'u20-140', 60);

test('(a) fails by a lacking uneven cell while its interval against W1 lies below zero [wr261204-z1a.1]', () => {
  const cells = [TURN_U60, TURN_U2_60, TURN_U30];
  const drop = (a, key) => a === 'W1' && key === cellKey(TURN_U2_60);
  const out = run(cells, build(cells, { drop }));
  assert.deepEqual(out.lacking, [{ cell: TURN_U2_60, measure: null, arms: ['W1'] }]);
  const vsW1 = comparisonFor(out, 'a', 'excess_stand', 'W1', 'uneven', 60);
  assert.equal(vsW1.n_pairs, 4);
  assert.deepEqual(vsW1.interval, [-1, -1]);
  assert.deepEqual(out.bounds, []);
  assert.deepEqual(out.rules, { a: false, b: true, c: false, d: true });
});

test('W2 flagged throughout for an uneven recoil only (c) reads lacks and fails (c) [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W2', TURN_U60, 'recoils_3px', null) }),
  );
  assert.deepEqual(out.lacking, [{ cell: TURN_U60, measure: 'recoils_3px', arms: ['W2'] }]);
  assert.equal(out.flagged.W2.recoils_3px, 4);
  // The press cell keeps the pooled comparison paired and not worse.
  const vsO = comparisonFor(out, 'c', 'recoils_3px', 'O', 'uneven', 60);
  assert.equal(vsO.n_pairs, 4);
  assert.equal(vsO.worse, false);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
  assert.equal(out.favoured, false);
});

// ---------- a value under applies:false ----------

test('a number under applies:false is not paired, counted in per_cell or flagged [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  const w2 = records.find(
    (r) => r.arm === 'W2' && r.pair === 'w0' && cellKey(r.cell) === cellKey(TURN_U60),
  );
  w2.measures.compressed_share = { applies: false, value: 5 };
  const out = run(FAV_CELLS, records);
  // Uneven 60 Hz reads the turn and press cells: 4 + 4 walks, less the one W2 does not apply to.
  const vsO = comparisonFor(out, 'c', 'compressed_share', 'O', 'uneven', 60);
  assert.equal(vsO.n_pairs, 7);
  assert.ok(vsO.diff === 0, `diff ${vsO.diff}`);
  const mine = out.per_cell.find(
    (p) =>
      cellKey(p.cell) === cellKey(TURN_U60) && p.measure === 'compressed_share' && p.arm === 'W2',
  );
  assert.deepEqual({ n: mine.n, mean: mine.mean }, { n: 3, mean: 0 });
  assert.deepEqual(out.flagged, zeroFlagged());
  assert.deepEqual(out.lacking, []);
});

// ---------- rows and pools each rule reads ----------

test('(b) reads press on even and uneven links only: not press on c250, not tap [wr261204-z1a.1]', () => {
  const cells = [cell('press', 'c250', 60), cell('tap', 'local', 60), PRESS_L30];
  const out = run(cells, build(cells));
  const bRows = out.comparisons
    .filter((c) => c.rule === 'b')
    .map((c) => [c.comparator, c.pool, c.rate_hz]);
  assert.deepEqual(bRows, [
    ['O', 'even', 30],
    ['W1', 'even', 30],
  ]);
});

test('(c) compressed share reads no door or encounter cell [wr261204-z1a.1]', () => {
  const cells = [cell('door:portal', 'u40-120', 60), cell('encounter:wild', 'u40-120', 60)];
  assert.deepEqual(familyFor(cells), [
    entry('c', 'recoils_3px', 'O', 'uneven', 60),
    entry('c', 'recoils_3px', 'W1', 'uneven', 60),
    entry('c', 'off_tile', 'O', 'uneven', 60),
    entry('c', 'off_tile', 'W1', 'uneven', 60),
    entry('c', 'lead_outside', 'O', 'uneven', 60),
    entry('c', 'lead_outside', 'W1', 'uneven', 60),
  ]);
});

test('a crowd cell on c100 feeds no (d) comparison and no bound [wr261204-z1a.1]', () => {
  const cells = [cell('crowd:1', 'c100', 60)];
  assert.deepEqual(familyFor(cells), []);
  const out = run(cells, build(cells));
  assert.deepEqual(out.comparisons, []);
  assert.deepEqual(out.bounds, []);
});

// ---------- the family's membership ----------

test('verdict throws on a family of the right size with one entry substituted [wr261204-z1a.1]', () => {
  const family = familyFor(FAV_CELLS);
  const at = family.findIndex((e) => e.rule === 'd' && e.measure === 'excess_stand');
  const swapped = family.map((e, i) => (i === at ? { ...e, comparator: 'O' } : e));
  assert.equal(swapped.length, family.length);
  assert.throws(() => verdict(build(FAV_CELLS), swapped, FAV_CELLS, { seed: SEED }), /family/);
});

test('verdict throws on a family holding every entry with one of them listed twice [wr261204-z1a.1]', () => {
  const family = familyFor(FAV_CELLS);
  assert.ok(family.length > 0);
  const repeated = [...family, { ...family[0] }];
  assert.throws(() => verdict(build(FAV_CELLS), repeated, FAV_CELLS, { seed: SEED }), /family/);
});

// ---------- strata are cells ----------

const SPREAD_BY_CELL = {
  [cellKey(TURN_U60)]: [0.5, 0.1, 0.8, 0.3],
  [cellKey(TURN_U2_60)]: [0, 0.6, 0.2, 0.9],
};

test('a pooled comparison resamples each cell as its own stratum, cells and clusters in key order [wr261204-z1a.1]', () => {
  const cells = [TURN_U60, TURN_U2_60];
  const records = build(cells, {
    set: (a, key, i, m) => (m === 'excess_stand' && a === 'W2' ? SPREAD_BY_CELL[key][i] : KEEP),
  }).reverse();
  const out = verdict(records, familyFor(cells), cells, { seed: SEED });
  const got = comparisonFor(out, 'a', 'excess_stand', 'O', 'uneven', 60);
  const diffs = (c) => SPREAD_BY_CELL[cellKey(c)].map((v) => v - 1);
  const opts = { resamples: 10000, seed: seedOf(SEED, 'a', 'excess_stand', 'O', 'uneven', 60) };
  // 'turn|u20-140|60' sorts before 'turn|u40-120|60'; clusters w0..w3 in each.
  const perCell = clusterBootstrap(
    [diffs(TURN_U2_60).map((d) => [d]), diffs(TURN_U60).map((d) => [d])],
    opts,
  );
  const merged = clusterBootstrap([diffs(TURN_U2_60).map((d, i) => [d, diffs(TURN_U60)[i]])], opts);
  assert.equal(got.n_pairs, 8);
  assert.deepEqual(got.interval, [perCell.lo, perCell.hi]);
  assert.notDeepEqual([merged.lo, merged.hi], got.interval);
});

// ---------- lacking reads only what a rule reads ----------

test('a measure no rule reads in a cell, flagged throughout, does not lack [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  for (const r of records) {
    if (r.arm === 'W1' && cellKey(r.cell) === cellKey(TURN_U60)) {
      r.measures.first_px_ms = { applies: true, value: null };
    }
  }
  const out = run(FAV_CELLS, records);
  assert.deepEqual(out.lacking, []);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

// ---------- records in unscheduled cells ----------

const STRAY = cell('tap', 'u40-120', 60);

test('two records sharing arm and pair in an unscheduled cell do not throw [wr261204-z1a.1]', () => {
  const stray = build([STRAY]);
  const twin = structuredClone(stray.find((r) => r.arm === 'W2' && r.pair === 'w1'));
  const out = run(FAV_CELLS, [...build(FAV_CELLS), ...stray, twin]);
  assert.equal(out.favoured, true);
});

test('one pair with different seeds across arms in an unscheduled cell does not throw [wr261204-z1a.1]', () => {
  const stray = build([STRAY]);
  stray.find((r) => r.arm === 'W1' && r.pair === 'w2').seed += 1;
  const out = run(FAV_CELLS, [...build(FAV_CELLS), ...stray]);
  assert.equal(out.favoured, true);
});

test('a record in an unscheduled cell with arm W3 is refused [wr261204-z1a.1]', () => {
  const stray = build([STRAY]);
  stray.find((r) => r.arm === 'W2').arm = 'W3';
  assert.throws(() => run(FAV_CELLS, [...build(FAV_CELLS), ...stray]), /arm/);
});

// ---------- coverage reads a rate only through pairs or a valued bound ----------

const AT_30 = new Set(FAV_CELLS.filter((c) => c.rate_hz === 30).map(cellKey));

test('comparisons with no pair at 30 Hz leave their rules uncovered there [wr261204-z1a.1]', () => {
  const set = (a, key) => ((a === 'O' || a === 'W1') && AT_30.has(key) ? OFF : KEEP);
  const out = run(FAV_CELLS, build(FAV_CELLS, { set }));
  assert.equal(comparisonFor(out, 'c', 'recoils_3px', 'O', 'uneven', 30).n_pairs, 0);
  // (d) at 30 Hz reads B6 on the 30 Hz press cell, whose W2 values remain.
  assert.deepEqual(out.uncovered, [
    { rule: 'a', rate_hz: 30 },
    { rule: 'b', rate_hz: 30 },
    { rule: 'c', rate_hz: 30 },
  ]);
  assert.equal(out.favoured, false);
});

/** At 30 Hz O and W1 carry no recoil, off-tile or compressed share; `w2Share` keeps W2's share. */
const unpairedCAt30 = (w2Share) => {
  const gone = ['recoils_3px', 'off_tile', 'compressed_share'];
  const set = (a, key, _i, m) => {
    if (!AT_30.has(key) || !gone.includes(m)) return KEEP;
    if (a === 'W2') return m === 'compressed_share' && !w2Share ? OFF : KEEP;
    return OFF;
  };
  return run(FAV_CELLS, build(FAV_CELLS, { set }));
};

test('(c) with every 30 Hz comparison unpaired is uncovered at 30 Hz with every rule holding [wr261204-z1a.1]', () => {
  const out = unpairedCAt30(true);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(boundFor(out, 'compressed_share', PRESS_L30).value, 0);
  assert.deepEqual(out.uncovered, [{ rule: 'c', rate_hz: 30 }]);
  assert.equal(out.favoured, false);
});

test('a bound with value null does not cover its rule at a rate [wr261204-z1a.1]', () => {
  const out = unpairedCAt30(false);
  assert.equal(boundFor(out, 'compressed_share', PRESS_L30).value, null);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.deepEqual(out.uncovered, [
    { rule: 'c', rate_hz: 30 },
    { rule: 'd', rate_hz: 30 },
  ]);
  assert.equal(out.favoured, false);
});

// ---------- a record's pair, cluster and measures ----------

/** Records of `cells` with the first W2 walk of cell `c` changed by `edit`. */
const withRecord = (cells, c, edit) => {
  const records = build(cells);
  edit(records.find((r) => r.arm === 'W2' && r.pair === 'w0' && cellKey(r.cell) === cellKey(c)));
  return records;
};

test('verdict refuses a record whose pair is not a string [wr261204-z1a.1]', () => {
  // A crowd record, whose cluster may differ from its pair, so only the pair is at fault.
  for (const pair of [0, 1, null, undefined, ['w0'], {}]) {
    const records = withRecord(FAV_CELLS, CROWD1, (r) => {
      r.pair = pair;
    });
    assert.throws(() => run(FAV_CELLS, records), /pair/, `pair ${JSON.stringify(pair)}`);
  }
});

test('verdict refuses a record in an unscheduled cell whose pair is not a string [wr261204-z1a.1]', () => {
  const strayCrowd = cell('crowd:3', 'c150', 30);
  const stray = build([strayCrowd]);
  stray.find((r) => r.arm === 'O').pair = 3;
  assert.throws(() => run(FAV_CELLS, [...build(FAV_CELLS), ...stray]), /pair/);
});

test('verdict refuses a record with no cluster [wr261204-z1a.1]', () => {
  for (const c of [PRESS_L60, CROWD1]) {
    for (const cluster of [undefined, null]) {
      const records = withRecord(FAV_CELLS, c, (r) => {
        r.cluster = cluster;
      });
      assert.throws(() => run(FAV_CELLS, records), /cluster/, `${cellKey(c)} ${cluster}`);
    }
  }
  const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
    delete r.cluster;
  });
  assert.throws(() => run(FAV_CELLS, records), /cluster/, 'cluster key removed');
});

const DOOR_L60 = cell('door:portal', 'local', 60);
const OUTSIDE_CROWD = [PRESS_L60, TURN_U60, HELD1, ENC, DOOR_L60, cell('x2.3', 'c100', 60)];

test('verdict refuses a record outside crowd rows whose cluster differs from its pair [wr261204-z1a.1]', () => {
  for (const c of OUTSIDE_CROWD) {
    const records = withRecord(OUTSIDE_CROWD, c, (r) => {
      r.cluster = 'walk-a';
    });
    assert.throws(() => run(OUTSIDE_CROWD, records), /cluster/, cellKey(c));
  }
});

test('records outside crowd rows whose cluster is their pair are accepted [wr261204-z1a.1]', () => {
  assert.doesNotThrow(() => run(OUTSIDE_CROWD, build(OUTSIDE_CROWD)));
});

test('a crowd record whose cluster differs from its pair is accepted [wr261204-z1a.1]', () => {
  const records = withRecord(FAV_CELLS, CROWD1, (r) => {
    r.cluster = 'walk-a';
  });
  assert.equal(run(FAV_CELLS, records).favoured, true);
});

test('verdict refuses a record whose measures lack a key of MEASURES [wr261204-z1a.1]', () => {
  for (const m of MEASURES) {
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      delete r.measures[m];
    });
    assert.throws(() => run(FAV_CELLS, records), /measure/, `without ${m}`);
  }
});

test('verdict refuses a record whose measures swap a key of MEASURES for a stray key [wr261204-z1a.1]', () => {
  // Eight keys, one of them not in MEASURES: the count alone does not reveal the swap.
  for (const m of MEASURES) {
    let keyCount;
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      delete r.measures[m];
      r.measures.excess_50 = { applies: false, value: null };
      keyCount = Object.keys(r.measures).length;
    });
    assert.equal(keyCount, 8, `${m} swapped keeps eight keys`);
    assert.throws(() => run(FAV_CELLS, records), refusedNaming(/measure/), `${m} swapped`);
  }
});

test('verdict refuses a record whose measures hold a key outside MEASURES [wr261204-z1a.1]', () => {
  for (const extra of [
    { applies: true, value: 1 },
    { applies: false, value: null },
  ]) {
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      r.measures.excess_50 = extra;
    });
    assert.throws(() => run(FAV_CELLS, records), /measure/, JSON.stringify(extra));
  }
});

test('verdict refuses a record in an unscheduled cell whose measures lack a key [wr261204-z1a.1]', () => {
  const stray = build([STRAY]);
  delete stray.find((r) => r.arm === 'W1').measures.off_tile;
  assert.throws(() => run(FAV_CELLS, [...build(FAV_CELLS), ...stray]), /measure/);
});

/** An Error, not a TypeError, whose message matches `word`. */
const refusedNaming = (word) => (e) =>
  e instanceof Error && !(e instanceof TypeError) && word.test(e.message);

test('verdict refuses a record with no cell by a message naming the cell [wr261204-z1a.1]', () => {
  for (const missing of ['deleted', null, undefined]) {
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      if (missing === 'deleted') delete r.cell;
      else r.cell = missing;
    });
    assert.throws(() => run(FAV_CELLS, records), refusedNaming(/cell/), String(missing));
  }
});

test('verdict refuses a record whose row_key is not a string by a message naming the cell [wr261204-z1a.1]', () => {
  for (const row_key of [5, null, undefined, ['press'], {}]) {
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      r.cell = { ...r.cell, row_key };
    });
    assert.throws(
      () => run(FAV_CELLS, records),
      refusedNaming(/cell/),
      `row_key ${JSON.stringify(row_key)}`,
    );
  }
});

test('verdict refuses a record in an unscheduled cell whose row_key is not a string [wr261204-z1a.1]', () => {
  const stray = build([STRAY]);
  const r = stray.find((x) => x.arm === 'O');
  r.cell = { ...r.cell, row_key: 7 };
  assert.throws(() => run(FAV_CELLS, [...build(FAV_CELLS), ...stray]), refusedNaming(/cell/));
});

test('verdict refuses a record whose measures are not an object by a message naming the measures [wr261204-z1a.1]', () => {
  for (const measures of ['deleted', null, undefined, []]) {
    const records = withRecord(FAV_CELLS, PRESS_L60, (r) => {
      if (measures === 'deleted') delete r.measures;
      else r.measures = measures;
    });
    assert.throws(
      () => run(FAV_CELLS, records),
      refusedNaming(/measure/),
      `measures ${JSON.stringify(measures)}`,
    );
  }
});

test('verdict refuses a record in an unscheduled cell whose measures are not an object [wr261204-z1a.1]', () => {
  for (const measures of ['deleted', null, []]) {
    const stray = build([STRAY]);
    const r = stray.find((x) => x.arm === 'W1');
    if (measures === 'deleted') delete r.measures;
    else r.measures = measures;
    assert.throws(
      () => run(FAV_CELLS, [...build(FAV_CELLS), ...stray]),
      refusedNaming(/measure/),
      `measures ${JSON.stringify(measures)}`,
    );
  }
});

const STALL_KINDS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];

test('verdict refuses a stall record whose withdraw_px does not apply [wr261204-z1a.1]', () => {
  STALL_KINDS.forEach((kind, k) => {
    const stall = cell(`stall:${kind}`, 'local', 60);
    const arm = ARMS[k % ARMS.length];
    const records = build([stall], {
      set: (a, _key, i, m) => (a === arm && i === 1 && m === 'withdraw_px' ? OFF : KEEP),
    });
    assert.throws(() => run([stall], records), /withdraw_px/, `${kind} ${arm}`);
  });
});

test('a stall record with withdraw_px flagged or withdraw_start_ms not applying is accepted [wr261204-z1a.1]', () => {
  for (const kind of STALL_KINDS) {
    const stall = cell(`stall:${kind}`, 'local', 60);
    const set = (a, _key, i, m) => {
      if (a !== 'W1' || i !== 1) return KEEP;
      if (m === 'withdraw_px') return null;
      if (m === 'withdraw_start_ms') return OFF;
      return KEEP;
    };
    assert.doesNotThrow(() => run([stall], build([stall], { set })), kind);
  }
});

// ---------- a scheduled cell's row, link and rate ----------

const LINKS = ['local', 'c100', 'c150', 'u40-120', 'u20-140', 'c250'];
const VALID_ROWS = [
  'press',
  'turn',
  'switch',
  'tap',
  'door-walk',
  'x2.3',
  ...STALL_KINDS.map((k) => `stall:${k}`),
  'door:portal',
  'door:x',
  'encounter:wild',
  'encounter:trainer',
  'crowd:1',
  'crowd:3',
];

/** The verdict over no records for `cells`. */
const runEmpty = (cells) => verdict([], familyFor(cells), cells, { seed: SEED });

test('verdict accepts every scheduled row, link and rate the plan names [wr261204-z1a.1]', () => {
  assert.doesNotThrow(() => runEmpty(VALID_ROWS.map((row_key) => cell(row_key, 'local', 60))));
  const links = LINKS.flatMap((link) => [cell('turn', link, 60), cell('turn', link, 30)]);
  assert.doesNotThrow(() => runEmpty(links));
});

test('verdict refuses a scheduled cell whose row_key is not a scheduled row [wr261204-z1a.1]', () => {
  const refused = [
    'walk',
    'Press',
    'press:',
    'door',
    'door:',
    'encounter:',
    'encounter',
    'stall:',
    'stall:held2',
    'stall:held1x',
    'crowd:',
    'crowd:2',
    'crowd:13',
    'x2.4',
    '',
  ];
  for (const row_key of refused) {
    assert.throws(() => runEmpty([cell(row_key, 'local', 60)]), /row_key/, JSON.stringify(row_key));
  }
});

test('verdict refuses a scheduled cell whose link is not one of the six links [wr261204-z1a.1]', () => {
  for (const link of ['c200', 'LOCAL', 'c25', 'u40-121', 'u20-140 ', '', undefined]) {
    assert.throws(() => runEmpty([cell('turn', link, 60)]), /link/, JSON.stringify(link));
  }
});

test('verdict refuses a scheduled cell whose rate is not 60 or 30 [wr261204-z1a.1]', () => {
  for (const rate_hz of [59, 61, 31, 120, 0, '60', '30', undefined]) {
    assert.throws(
      () => runEmpty([cell('turn', 'local', rate_hz)]),
      /rate/,
      JSON.stringify(rate_hz),
    );
  }
});

test('a record whose unscheduled cell has an unknown row, link and rate is left out [wr261204-z1a.1]', () => {
  const records = build(FAV_CELLS);
  const stray = structuredClone(records.find((r) => r.arm === 'W2'));
  stray.cell = { row_key: 'walk', link: 'c999', rate_hz: 45 };
  const out = run(FAV_CELLS, [...records, stray]);
  assert.equal(out.favoured, true);
});

// ---------- unread cells ----------

const CROWD1_C100 = cell('crowd:1', 'c100', 60);
const HELD1_C150_30 = cell('stall:held1', 'c150', 30);

test('every scheduled cell of FAV_CELLS is read, so unread is empty [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS));
  assert.deepEqual(out.unread, []);
  assert.equal(out.favoured, true);
});

test('a crowd cell on c100 is unread and W2 is not favoured with every rule holding [wr261204-z1a.1]', () => {
  const cells = [...FAV_CELLS, CROWD1_C100];
  const out = run(cells, build(cells));
  assert.deepEqual(out.unread, [CROWD1_C100]);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.deepEqual(out.uncovered, []);
  assert.deepEqual(out.lacking, []);
  assert.equal(out.favoured, false);
});

test('unread lists the unread cells in cells order [wr261204-z1a.1]', () => {
  const cells = [HELD1_C150_30, ...FAV_CELLS, CROWD1_C100];
  const out = run(cells, build(cells));
  assert.deepEqual(out.unread, [HELD1_C150_30, CROWD1_C100]);
  assert.equal(out.favoured, false);
});

// ---------- W2 with no walk a measure applies to ----------

const DOOR_U60 = cell('door:portal', 'u40-120', 60);

/** The uneven door cell with lead_outside per arm: `OFF`, or applying at 0 in every walk. */
const doorLead = (offIn) =>
  run(
    [DOOR_U60],
    build([DOOR_U60], {
      set: (a, _key, _i, m) => (m === 'lead_outside' && offIn.includes(a) ? OFF : KEEP),
    }),
  );

test('W2 not applying a measure its comparators apply lacks it and fails (c) [wr261204-z1a.1]', () => {
  const out = doorLead(['W2']);
  assert.deepEqual(out.lacking, [{ cell: DOOR_U60, measure: 'lead_outside', arms: ['W2'] }]);
  assert.deepEqual(out.unpaired, []);
  assert.deepEqual(out.rules, { ...ALL_HOLD, c: false });
});

test('W2 lacks a measure that one comparator applies and the other does not [wr261204-z1a.1]', () => {
  const out = doorLead(['O', 'W2']);
  assert.deepEqual(out.lacking, [{ cell: DOOR_U60, measure: 'lead_outside', arms: ['W2'] }]);
  assert.equal(out.rules.c, false);
});

test('a measure no arm applies does not lack [wr261204-z1a.1]', () => {
  const out = doorLead(['O', 'W1', 'W2']);
  assert.deepEqual(out.lacking, []);
  assert.equal(out.rules.c, true);
});

test('W2 applying a measure in one walk of the cell does not lack it [wr261204-z1a.1]', () => {
  const set = (a, _key, i, m) => (a === 'W2' && m === 'lead_outside' && i > 0 ? OFF : KEEP);
  const out = run([DOOR_U60], build([DOOR_U60], { set }));
  assert.deepEqual(out.lacking, []);
  assert.equal(out.rules.c, true);
});

test('W2 with no record in the cell lacks the cell, not each measure [wr261204-z1a.1]', () => {
  const out = run([DOOR_U60], build([DOOR_U60], { drop: (a) => a === 'W2' }));
  assert.deepEqual(out.lacking, [{ cell: DOOR_U60, measure: null, arms: ['W2'] }]);
  assert.equal(out.rules.c, false);
});

test('W2 not applying a measure only a bound reads in the cell does not lack [wr261204-z1a.1]', () => {
  // In the held1 stall no comparison reads excess_stand; B2 does.
  const out = run(
    [HELD1],
    build([HELD1], { set: (a, _key, _i, m) => (a === 'W2' && m === 'excess_stand' ? OFF : KEEP) }),
  );
  assert.deepEqual(out.lacking, []);
  assert.equal(out.rules.d, true);
});

test('W2 not applying a crowd measure only O applies does not lack: (d) compares W1 alone [wr261204-z1a.1]', () => {
  const set = (a, _key, _i, m) => (m === 'recoils_3px' && a !== 'O' ? OFF : KEEP);
  const out = run([CROWD1], build([CROWD1], { set }));
  assert.deepEqual(out.lacking, []);
  assert.equal(out.rules.d, true);
});

/** The held1 stall where one W1 walk withdraws 5 px from 900 ms and every other walk withdraws 0 px with no start. */
const oneW1Withdrawal = (a, key, i, m) => {
  if (key !== cellKey(HELD1)) return KEEP;
  const withdraws = a === 'W1' && i === 0;
  if (m === 'withdraw_px') return withdraws ? 5 : 0;
  if (m === 'withdraw_start_ms') return withdraws ? 900 : OFF;
  return KEEP;
};

test('W2 with no withdrawal start where a W1 walk has one does not lack withdraw_start_ms and (d) holds [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: oneW1Withdrawal }));
  assert.deepEqual(
    out.lacking.filter((l) => l.measure === 'withdraw_start_ms'),
    [],
  );
  assert.deepEqual(out.lacking, []);
  const b2 = boundFor(out, 'excess_stand', HELD1);
  assert.equal(b2.met, true);
  const b3 = boundFor(out, 'withdraw_px', HELD1);
  assert.equal(b3.value, 0);
  assert.equal(b3.met, true);
  assert.deepEqual(out.rules, ALL_HOLD);
  assert.equal(out.favoured, true);
});

test('W2 with no withdrawal start where a W1 walk has one leaves the held1 start unpaired [wr261204-z1a.1]', () => {
  const out = run(FAV_CELLS, build(FAV_CELLS, { set: oneW1Withdrawal }));
  assert.deepEqual(out.unpaired, [{ cell: HELD1, measure: 'withdraw_start_ms' }]);
});

test('W2 flagged throughout for the held1 withdrawal start still lacks it and fails (d) [wr261204-z1a.1]', () => {
  const out = run(
    FAV_CELLS,
    build(FAV_CELLS, { set: setOne('W2', HELD1, 'withdraw_start_ms', null) }),
  );
  assert.deepEqual(out.lacking, [{ cell: HELD1, measure: 'withdraw_start_ms', arms: ['W2'] }]);
  assert.deepEqual(out.rules, { ...ALL_HOLD, d: false });
});

// ---------- scale ----------

test('B4 reads the longest withdrawal of 150,000 W2 walks in a held25 cell [wr261204-z1a.1]', () => {
  const HELD25 = cell('stall:held25', 'local', 60);
  const walks = 150000;
  // W1 walks are flagged for withdraw_px and carry no start, so no comparison has a pair to resample.
  const set = (a, _key, i, m) => {
    if (m === 'withdraw_px') return a === 'W2' ? (i === 140000 ? 33 : 2) : null;
    if (m === 'withdraw_start_ms' && a === 'W1') return OFF;
    return KEEP;
  };
  const records = build([HELD25], { n: walks, set, drop: (a) => a === 'O' });
  const out = run([HELD25], records);
  const b4 = boundFor(out, 'withdraw_px', HELD25);
  assert.equal(b4.value, 33);
  assert.equal(b4.bound, 32);
  assert.equal(b4.met, false);
  assert.equal(boundFor(out, 'withdraw_start_ms', HELD25).value, 100);
});
