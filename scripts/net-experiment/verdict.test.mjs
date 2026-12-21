// verdict.mjs: the one build's bound checks and cell means, and the paired comparison of two
// nights, over synthetic walk records.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nightGroups, scheduledCells } from './plan.mjs';
import { mulberry32, seedOf } from './rng.mjs';
import { clusterBootstrap, holm } from './stats.mjs';
import {
  boundChecks,
  cellMeans,
  compareNights,
  HOLM_MEASURES,
  MEASURES,
  POOLS,
  RESAMPLES,
} from './verdict.mjs';

// ---------- fixtures ----------

const SEED = 7;
const cell = (row_key, link, rate_hz) => ({ row_key, link, rate_hz });
const cellKey = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;

/** Sentinels a fixture override returns: keep the base value, or applies:false. */
const KEEP = Symbol('keep');
const OFF = Symbol('off');

const MEASURE_NAMES = [
  'excess_stand',
  'first_px_ms',
  'recoils_3px',
  'compressed_share',
  'off_tile',
  'lead_outside',
  'withdraw_px',
  'withdraw_start_ms',
];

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

function baseValue(measure, i) {
  if (measure === 'first_px_ms') return 50 + i;
  if (measure === 'withdraw_start_ms') return 100;
  return 0;
}

/**
 * One night's records for every cell and walk index, each carrying every measure: a measure its
 * row does not carry is applies:false. `set(key, i, m)` overrides a measure, `drop` a record.
 */
function build(cells, { n = 4, set = () => KEEP, drop = () => false, clusterOf } = {}) {
  const out = [];
  for (const c of cells) {
    const key = cellKey(c);
    const count = typeof n === 'function' ? n(key) : n;
    const carried = rowMeasures(c.row_key);
    for (let i = 0; i < count; i += 1) {
      if (drop(key, i)) continue;
      const measures = {};
      for (const m of MEASURE_NAMES) {
        let v = carried.includes(m) ? set(key, i, m) : OFF;
        if (v === KEEP) v = baseValue(m, i);
        measures[m] = v === OFF ? { applies: false, value: null } : { applies: true, value: v };
      }
      out.push({
        cell: { ...c },
        pair: `w${i}`,
        cluster: clusterOf ? clusterOf(key, i) : `w${i}`,
        walk: `walk-${i}`,
        measures,
      });
    }
  }
  return out;
}

/** One override: `value` for (cell, measure), every walk unless `only` names an index. */
const setOne = (c, measure, value, only) => (key, i, m) =>
  key === cellKey(c) && m === measure && (only === undefined || only === i)
    ? typeof value === 'function'
      ? value(i)
      : value
    : KEEP;

function boundFor(out, check, c) {
  const found = out.filter((b) => b.check === check && cellKey(b.cell) === cellKey(c));
  assert.equal(found.length, 1, `one ${check} entry for ${cellKey(c)}`);
  return found[0];
}

function comparisonFor(out, measure, pool, rate_hz) {
  const found = out.comparisons.filter(
    (c) => c.measure === measure && c.pool === pool && c.rate_hz === rate_hz,
  );
  assert.equal(found.length, 1, `one comparison ${measure} ${pool} ${rate_hz}`);
  return found[0];
}

function perCellFor(out, c, measure) {
  const found = out.per_cell.filter((p) => cellKey(p.cell) === cellKey(c) && p.measure === measure);
  assert.equal(found.length, 1, `one per_cell ${cellKey(c)} ${measure}`);
  return found[0];
}

/** An Error, not a TypeError, whose message matches `word`. */
const refusedNaming = (word) => (e) =>
  e instanceof Error && !(e instanceof TypeError) && word.test(e.message);

const TURN_U60 = cell('turn', 'u40-120', 60);
const TURN_U2_60 = cell('turn', 'u20-140', 60);
const TURN_L60 = cell('turn', 'local', 60);
const TURN_L30 = cell('turn', 'local', 30);
const PRESS_L60 = cell('press', 'local', 60);
const PRESS_L30 = cell('press', 'local', 30);
const PRESS_U60 = cell('press', 'u20-140', 60);
const HELD1 = cell('stall:held1', 'local', 60);
const CROWD1 = cell('crowd:1', 'local', 60);
const CROWD3_L30 = cell('crowd:3', 'local', 30);
const ENC = cell('encounter:wild', 'local', 60);
const CELLS = [TURN_U60, TURN_L60, PRESS_L60, PRESS_L30, PRESS_U60, HELD1, CROWD1];
const STRAY = cell('tap', 'u40-120', 60);

const EVEN = ['local', 'c100', 'c150'];

/** The contract's bound checks: the rows and links each reads, its bound by rate. */
const CHECKS = [
  {
    check: 'B1',
    measure: 'excess_stand',
    rows: ['turn', 'switch', 'tap', 'door-walk'],
    links: EVEN,
    bound: () => 0.03,
  },
  {
    check: 'B2',
    measure: 'excess_stand',
    rows: ['stall:held1'],
    links: ['local'],
    bound: () => 0.3,
  },
  { check: 'B3', measure: 'withdraw_px', rows: ['stall:held1'], links: ['local'], bound: () => 0 },
  {
    check: 'B4',
    measure: 'withdraw_px',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    bound: () => 32,
  },
  {
    check: 'B5',
    measure: 'withdraw_start_ms',
    rows: ['stall:held25', 'stall:lostrel'],
    links: ['local'],
    bound: () => 2300,
  },
  {
    check: 'B6',
    measure: 'compressed_share',
    rows: ['press', 'turn', 'switch', 'tap', 'door-walk', 'x2.3'],
    links: EVEN,
    bound: (rate) => (rate === 30 ? 0.04 : 0.02),
  },
  {
    check: 'B7',
    measure: 'excess_stand',
    rows: ['crowd:1', 'crowd:3'],
    links: ['local'],
    bound: () => 0.03,
  },
  {
    check: 'B8',
    measure: 'recoils_3px',
    rows: ['crowd:1', 'crowd:3'],
    links: ['local'],
    bound: () => 0,
  },
];

// ---------- constants ----------

test('MEASURES, RESAMPLES, POOLS and HOLM_MEASURES are the record table, its pools and the Holm family [wr261204-y10.1]', () => {
  assert.deepEqual(MEASURES, MEASURE_NAMES);
  assert.equal(RESAMPLES, 10000);
  assert.deepEqual(POOLS, {
    even: ['local', 'c100', 'c150'],
    uneven: ['u40-120', 'u20-140'],
    c250: ['c250'],
  });
  assert.deepEqual(HOLM_MEASURES, ['excess_stand', 'recoils_3px']);
});

// ---------- boundChecks: each bound at its edge and one step over ----------

test('B1 meets 3 excess walks in 100 on an even link and fails 4 [wr261204-y10.1]', () => {
  const TURN_C100 = cell('turn', 'c100', 60);
  const withExcess = (k) =>
    boundChecks(
      build([TURN_C100], {
        n: 100,
        set: (_key, i, m) => (m === 'excess_stand' ? (i < k ? 1 : 0) : KEEP),
      }),
      [TURN_C100],
    );
  assert.deepEqual(boundFor(withExcess(3), 'B1', TURN_C100), {
    check: 'B1',
    measure: 'excess_stand',
    cell: TURN_C100,
    n: 100,
    value: 0.03,
    bound: 0.03,
    met: true,
  });
  const over = boundFor(withExcess(4), 'B1', TURN_C100);
  assert.equal(over.value, 0.04);
  assert.equal(over.met, false);
});

test('B1 counts walks with an excess, not stand-stills, when walks have several [wr261204-y10.1]', () => {
  const TURN_C100 = cell('turn', 'c100', 60);
  const out = boundChecks(
    build([TURN_C100], {
      n: 100,
      set: (_key, i, m) => (m === 'excess_stand' ? (i < 3 ? 5 : 0) : KEEP),
    }),
    [TURN_C100],
  );
  const b = boundFor(out, 'B1', TURN_C100);
  assert.equal(b.value, 0.03);
  assert.equal(b.met, true);
});

test('B2 meets a mean excess of 0.30 in the held1 stall and fails 0.31 [wr261204-y10.1]', () => {
  const withValues = (valueAt) =>
    boundChecks(
      build([HELD1], {
        n: 10,
        set: (_key, i, m) => (m === 'excess_stand' ? valueAt(i) : KEEP),
      }),
      [HELD1],
    );
  assert.deepEqual(
    boundFor(
      withValues((i) => (i < 3 ? 1 : 0)),
      'B2',
      HELD1,
    ),
    {
      check: 'B2',
      measure: 'excess_stand',
      cell: HELD1,
      n: 10,
      value: 0.3,
      bound: 0.3,
      met: true,
    },
  );
  const over = boundFor(
    withValues((i) => (i === 0 ? 3.1 : 0)),
    'B2',
    HELD1,
  );
  assert.ok(Math.abs(over.value - 0.31) < 1e-12, `value ${over.value}`);
  assert.equal(over.met, false);
});

test('B3 meets a held1 withdrawal of 2.9 px and fails one of 3 px [wr261204-y10.1]', () => {
  const withPx = (px) =>
    boundChecks(build([HELD1], { set: setOne(HELD1, 'withdraw_px', px, 0) }), [HELD1]);
  assert.deepEqual(boundFor(withPx(2.9), 'B3', HELD1), {
    check: 'B3',
    measure: 'withdraw_px',
    cell: HELD1,
    n: 4,
    value: 0,
    bound: 0,
    met: true,
  });
  const over = boundFor(withPx(3), 'B3', HELD1);
  assert.equal(over.value, 1);
  assert.equal(over.met, false);
});

test('B4 meets a longest withdrawal of 32 px in held25 and lostrel and fails 33 [wr261204-y10.1]', () => {
  const HELD25 = cell('stall:held25', 'local', 60);
  const LOSTREL = cell('stall:lostrel', 'local', 30);
  const cells = [HELD25, LOSTREL];
  const withPx = (lostrelPx) =>
    boundChecks(
      build(cells, {
        set: (key, i, m) => {
          if (m !== 'withdraw_px' || i !== 0) return KEEP;
          return key === cellKey(LOSTREL) ? lostrelPx : 32;
        },
      }),
      cells,
    );
  const at = withPx(32);
  for (const c of cells) {
    assert.deepEqual(boundFor(at, 'B4', c), {
      check: 'B4',
      measure: 'withdraw_px',
      cell: c,
      n: 4,
      value: 32,
      bound: 32,
      met: true,
    });
  }
  // B4 then B5 in each cell, the cells in their order; the held1 checks read neither.
  assert.deepEqual(
    at.map((b) => `${b.check}|${cellKey(b.cell)}`),
    [
      `B4|${cellKey(HELD25)}`,
      `B5|${cellKey(HELD25)}`,
      `B4|${cellKey(LOSTREL)}`,
      `B5|${cellKey(LOSTREL)}`,
    ],
  );
  const over = withPx(33);
  assert.equal(boundFor(over, 'B4', LOSTREL).value, 33);
  assert.equal(boundFor(over, 'B4', LOSTREL).met, false);
  assert.equal(boundFor(over, 'B4', HELD25).met, true);
});

test('B5 meets a latest withdrawal start of 2300 ms and fails 2300.1 [wr261204-y10.1]', () => {
  const LOSTREL = cell('stall:lostrel', 'local', 60);
  const withStart = (ms) =>
    boundChecks(build([LOSTREL], { n: 2, set: setOne(LOSTREL, 'withdraw_start_ms', ms, 0) }), [
      LOSTREL,
    ]);
  assert.deepEqual(boundFor(withStart(2300), 'B5', LOSTREL), {
    check: 'B5',
    measure: 'withdraw_start_ms',
    cell: LOSTREL,
    n: 2,
    value: 2300,
    bound: 2300,
    met: true,
  });
  const over = boundFor(withStart(2300.1), 'B5', LOSTREL);
  assert.equal(over.value, 2300.1);
  assert.equal(over.met, false);
});

test('B6 meets 0.02 at 60 Hz and 0.04 at 30 Hz; 0.03 fails at 60 and passes at 30 [wr261204-y10.1]', () => {
  const P60 = cell('press', 'local', 60);
  const P30 = cell('press', 'c150', 30);
  const cells = [P60, P30];
  const withShares = (at60, at30) =>
    boundChecks(
      build(cells, {
        n: 1,
        set: (key, _i, m) =>
          m === 'compressed_share' ? (key === cellKey(P60) ? at60 : at30) : KEEP,
      }),
      cells,
    );
  const edge = withShares(0.02, 0.04);
  assert.deepEqual(boundFor(edge, 'B6', P60), {
    check: 'B6',
    measure: 'compressed_share',
    cell: P60,
    n: 1,
    value: 0.02,
    bound: 0.02,
    met: true,
  });
  assert.deepEqual(boundFor(edge, 'B6', P30), {
    check: 'B6',
    measure: 'compressed_share',
    cell: P30,
    n: 1,
    value: 0.04,
    bound: 0.04,
    met: true,
  });
  const over = withShares(0.021, 0.041);
  assert.equal(boundFor(over, 'B6', P60).met, false);
  assert.equal(boundFor(over, 'B6', P30).met, false);
  const mid = withShares(0.03, 0.03);
  assert.equal(boundFor(mid, 'B6', P60).met, false);
  assert.equal(boundFor(mid, 'B6', P30).met, true);
});

test('B6 on c100 is the mean of walks with different shares [wr261204-y10.1]', () => {
  const P100 = cell('press', 'c100', 60);
  const withShares = (shares) =>
    boundFor(
      boundChecks(
        build([P100], { set: (_key, i, m) => (m === 'compressed_share' ? shares[i] : KEEP) }),
        [P100],
      ),
      'B6',
      P100,
    );
  const met = withShares([0.01, 0.03, 0.02, 0.02]);
  assert.ok(Math.abs(met.value - 0.02) < 1e-12, `value ${met.value}`);
  assert.equal(met.bound, 0.02);
  assert.equal(met.met, true);
  const failed = withShares([0.01, 0.03, 0.02, 0.03]);
  assert.ok(Math.abs(failed.value - 0.0225) < 1e-12, `value ${failed.value}`);
  assert.equal(failed.met, false);
});

test('B7 meets 3 excess crowd records in 100 and fails 4 [wr261204-y10.1]', () => {
  const cells = [CROWD1, CROWD3_L30];
  const withExcess = (k3) =>
    boundChecks(
      build(cells, {
        n: 100,
        set: (key, i, m) => {
          if (m !== 'excess_stand') return KEEP;
          return i < (key === cellKey(CROWD3_L30) ? k3 : 3) ? 1 : 0;
        },
      }),
      cells,
    );
  const at = withExcess(3);
  for (const c of cells) {
    assert.deepEqual(boundFor(at, 'B7', c), {
      check: 'B7',
      measure: 'excess_stand',
      cell: c,
      n: 100,
      value: 0.03,
      bound: 0.03,
      met: true,
    });
  }
  const over = boundFor(withExcess(4), 'B7', CROWD3_L30);
  assert.equal(over.value, 0.04);
  assert.equal(over.met, false);
});

test('B8 meets a crowd with no recoil record and fails one [wr261204-y10.1]', () => {
  const CROWD3 = cell('crowd:3', 'local', 60);
  const withRecoil = (r) =>
    boundChecks(build([CROWD3], { set: setOne(CROWD3, 'recoils_3px', r, 0) }), [CROWD3]);
  assert.deepEqual(boundFor(withRecoil(0), 'B8', CROWD3), {
    check: 'B8',
    measure: 'recoils_3px',
    cell: CROWD3,
    n: 4,
    value: 0,
    bound: 0,
    met: true,
  });
  const over = boundFor(withRecoil(1), 'B8', CROWD3);
  assert.equal(over.value, 1);
  assert.equal(over.met, false);
});

test('B4 reads the longest withdrawal of 150,000 walks in a held25 cell [wr261204-y10.1]', () => {
  const HELD25 = cell('stall:held25', 'local', 60);
  const records = build([HELD25], {
    n: 150000,
    set: (_key, i, m) => (m === 'withdraw_px' ? (i === 140000 ? 33 : 2) : KEEP),
  });
  const out = boundChecks(records, [HELD25]);
  const b4 = boundFor(out, 'B4', HELD25);
  assert.deepEqual([b4.n, b4.value, b4.bound, b4.met], [150000, 33, 32, false]);
  assert.equal(boundFor(out, 'B5', HELD25).value, 100);
});

// ---------- the 1e-9 room at a bound ----------

test('B6 is met by a mean that rounds just above 0.02 and fails one 1e-8 above [wr261204-y10.1]', () => {
  const shares = [2 / 50, 0, 7 / 50, 0, 0, 0, 0, 0, 0];
  const rounded = boundFor(
    boundChecks(
      build([PRESS_L60], {
        n: 9,
        set: (_key, i, m) => (m === 'compressed_share' ? shares[i] : KEEP),
      }),
      [PRESS_L60],
    ),
    'B6',
    PRESS_L60,
  );
  assert.ok(Math.abs(rounded.value - 0.02) < 1e-12, `value ${rounded.value}`);
  assert.equal(rounded.met, true);
  const above = boundFor(
    boundChecks(
      build([PRESS_L60], { n: 1, set: setOne(PRESS_L60, 'compressed_share', 0.02000001) }),
      [PRESS_L60],
    ),
    'B6',
    PRESS_L60,
  );
  assert.equal(above.met, false);
});

test('B2, B4 and B5 are met half of 1e-9 past their bound and fail 2e-9 past it [wr261204-y10.1]', () => {
  const HELD25 = cell('stall:held25', 'local', 60);
  const cases = [
    ['B2', HELD1, 'excess_stand', 0.3],
    ['B4', HELD25, 'withdraw_px', 32],
    ['B5', HELD25, 'withdraw_start_ms', 2300],
  ];
  for (const [check, c, measure, bound] of cases) {
    const at = (v) =>
      boundFor(boundChecks(build([c], { n: 1, set: setOne(c, measure, v) }), [c]), check, c);
    assert.equal(at(bound).met, true, `${check} at the bound`);
    assert.equal(at(bound + 5e-10).met, true, `${check} 5e-10 past`);
    assert.equal(at(bound + 2e-9).met, false, `${check} 2e-9 past`);
  }
});

// ---------- boundChecks: n, a value and no value ----------

test('a check with no record holding a value has n 0, value null and met null [wr261204-y10.1]', () => {
  for (const v of [OFF, null]) {
    const out = boundChecks(
      build([HELD1], { set: (_key, _i, m) => (m === 'excess_stand' ? v : KEEP) }),
      [HELD1],
    );
    assert.deepEqual(boundFor(out, 'B2', HELD1), {
      check: 'B2',
      measure: 'excess_stand',
      cell: HELD1,
      n: 0,
      value: null,
      bound: 0.3,
      met: null,
    });
  }
  const none = boundFor(boundChecks([], [HELD1]), 'B3', HELD1);
  assert.deepEqual([none.n, none.value, none.met], [0, null, null]);
});

test('n counts the records with a value: flagged, not applying and a number under applies:false left out [wr261204-y10.1]', () => {
  const records = build([TURN_L60], {
    n: 5,
    set: (_key, i, m) => {
      if (m !== 'compressed_share') return KEEP;
      if (i === 0) return null;
      if (i === 1) return OFF;
      return 0.01;
    },
  });
  records.find((r) => r.pair === 'w2').measures.compressed_share = { applies: false, value: 5 };
  const b6 = boundFor(boundChecks(records, [TURN_L60]), 'B6', TURN_L60);
  assert.equal(b6.n, 2);
  assert.ok(Math.abs(b6.value - 0.01) < 1e-12, `value ${b6.value}`);
  assert.equal(b6.met, true);
});

// ---------- boundChecks: which cells each check reads, in order ----------

test('boundChecks lists a cell its checks in order B1 to B8, the cells in their order [wr261204-y10.1]', () => {
  const out = boundChecks([], [HELD1, TURN_L60, PRESS_U60, CROWD1]);
  assert.deepEqual(
    out.map((b) => [b.check, b.measure, cellKey(b.cell)]),
    [
      ['B2', 'excess_stand', cellKey(HELD1)],
      ['B3', 'withdraw_px', cellKey(HELD1)],
      ['B1', 'excess_stand', cellKey(TURN_L60)],
      ['B6', 'compressed_share', cellKey(TURN_L60)],
      ['B7', 'excess_stand', cellKey(CROWD1)],
      ['B8', 'recoils_3px', cellKey(CROWD1)],
    ],
  );
});

test("boundChecks over the night's plan gives one entry per scheduled cell each check reads [wr261204-y10.1]", () => {
  const cells = scheduledCells(nightGroups());
  const want = [];
  for (const c of cells) {
    for (const ch of CHECKS) {
      if (ch.rows.includes(c.row_key) && ch.links.includes(c.link)) {
        want.push([ch.check, ch.measure, cellKey(c), ch.bound(c.rate_hz)]);
      }
    }
  }
  const out = boundChecks([], cells);
  assert.deepEqual(
    out.map((b) => [b.check, b.measure, cellKey(b.cell), b.bound]),
    want,
  );
  // Per check: B1 turn 6 + switch 4 + tap 6 + door walk 6; B6 adds press 6 and x2.3 6.
  const counts = {};
  for (const b of out) counts[b.check] = (counts[b.check] ?? 0) + 1;
  assert.deepEqual(counts, { B1: 22, B2: 2, B3: 2, B4: 4, B5: 4, B6: 34, B7: 4, B8: 4 });
  assert.ok(out.every((b) => b.n === 0 && b.value === null && b.met === null));
});

test('c250 cells, uneven cells and a crowd off local feed no bound check [wr261204-y10.1]', () => {
  const cells = [
    cell('turn', 'c250', 60),
    cell('press', 'c250', 30),
    cell('door-walk', 'u40-120', 60),
    cell('crowd:1', 'c100', 60),
    cell('stall:held1', 'c150', 30),
    ENC,
  ];
  assert.deepEqual(boundChecks(build(cells), cells), []);
});

test('records in unscheduled cells are left out of the bound checks [wr261204-y10.1]', () => {
  const stray = build([STRAY], { set: (_key, _i, m) => (m === 'excess_stand' ? 1 : KEEP) });
  const out = boundChecks([...build([TURN_L60]), ...stray], [TURN_L60]);
  assert.deepEqual(
    out.map((b) => cellKey(b.cell)),
    [cellKey(TURN_L60), cellKey(TURN_L60)],
  );
  const b1 = boundFor(out, 'B1', TURN_L60);
  assert.equal(b1.n, 4);
  assert.equal(b1.value, 0);
});

/** An unscheduled cell's records with its first record repeated: same cell, pair and cluster. */
const strayTwins = (options) => {
  const records = build([STRAY], options);
  return [...records, structuredClone(records[0])];
};

test('two records sharing a pair in an unscheduled cell are left out of boundChecks and cellMeans [wr261204-y10.1]', () => {
  const set = (_key, i, m) => (m === 'excess_stand' ? i % 2 : KEEP);
  const scheduled = build([TURN_L60], { set });
  const records = [...scheduled, ...strayTwins()];
  assert.deepEqual(boundChecks(records, [TURN_L60]), boundChecks(scheduled, [TURN_L60]));
  assert.deepEqual(cellMeans(records, [TURN_L60]), cellMeans(scheduled, [TURN_L60]));
  assert.equal(boundFor(boundChecks(records, [TURN_L60]), 'B1', TURN_L60).value, 0.5);
});

test('a record whose unscheduled cell has an unknown row, link and rate is left out [wr261204-y10.1]', () => {
  const records = build([TURN_L60]);
  const stray = structuredClone(records[0]);
  stray.cell = { row_key: 'walk', link: 'c999', rate_hz: 45 };
  stray.pair = 'w9';
  stray.cluster = 'w9';
  const out = boundChecks([...records, stray], [TURN_L60]);
  assert.equal(boundFor(out, 'B1', TURN_L60).n, 4);
});

// ---------- cellMeans ----------

test('cellMeans gives each cell and measure its mean over walks with a value, cells then measures in order [wr261204-y10.1]', () => {
  const cells = [CROWD3_L30, CROWD1];
  const set = (key, i, m) => {
    if (m !== 'excess_stand') return KEEP;
    if (key === cellKey(CROWD1)) return i === 0 ? 4 : 6;
    return i === 0 ? 2 : null;
  };
  assert.deepEqual(cellMeans(build(cells, { n: 2, set }), cells), [
    { cell: CROWD3_L30, measure: 'excess_stand', n: 1, mean: 2 },
    { cell: CROWD3_L30, measure: 'recoils_3px', n: 2, mean: 0 },
    { cell: CROWD1, measure: 'excess_stand', n: 2, mean: 5 },
    { cell: CROWD1, measure: 'recoils_3px', n: 2, mean: 0 },
  ]);
});

test('cellMeans leaves out a measure no record of the cell has a value for, and unscheduled cells [wr261204-y10.1]', () => {
  const set = (_key, _i, m) => (m === 'recoils_3px' ? null : m === 'excess_stand' ? OFF : KEEP);
  const records = [...build([CROWD1], { set }), ...build([STRAY])];
  assert.deepEqual(cellMeans(records, [CROWD1]), []);
});

test('cellMeans does not count a number under applies:false [wr261204-y10.1]', () => {
  const records = build([CROWD1], { n: 2 });
  records[0].measures.recoils_3px = { applies: false, value: 9 };
  const out = cellMeans(records, [CROWD1]);
  assert.deepEqual(
    out.find((e) => e.measure === 'recoils_3px'),
    { cell: CROWD1, measure: 'recoils_3px', n: 1, mean: 0 },
  );
});

test('the same pair name in another scheduled cell is a different walk [wr261204-y10.1]', () => {
  const records = build([TURN_L60, PRESS_L60], {
    n: (key) => (key === cellKey(TURN_L60) ? 1 : 4),
  });
  const elsewhere = build([TURN_L60], { n: 2 }).find((r) => r.pair === 'w1');
  const out = cellMeans([...records, elsewhere], [TURN_L60, PRESS_L60]);
  const turn = out.find((e) => cellKey(e.cell) === cellKey(TURN_L60) && e.measure === 'off_tile');
  assert.equal(turn.n, 2);
});

// ---------- refusals ----------

const run = (records, cells) => boundChecks(records, cells);

test('the record functions refuse a cell listed twice [wr261204-y10.1]', () => {
  const cells = [TURN_L60, PRESS_L60, { ...TURN_L60 }];
  assert.throws(() => boundChecks([], cells), /twice/);
  assert.throws(() => cellMeans([], cells), /twice/);
  assert.throws(() => compareNights([], [], cells, { seed: SEED }), /twice/);
});

const STALL_KINDS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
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

test('the record functions accept every scheduled row, link and rate the plan names [wr261204-y10.1]', () => {
  const rows = VALID_ROWS.map((row_key) => cell(row_key, 'local', 60));
  const links = LINKS.flatMap((link) => [cell('turn', link, 60), cell('turn', link, 30)]);
  for (const cells of [rows, links, scheduledCells(nightGroups())]) {
    assert.doesNotThrow(() => boundChecks([], cells));
    assert.doesNotThrow(() => cellMeans([], cells));
  }
});

test('the record functions refuse a scheduled cell whose row_key is not a row [wr261204-y10.1]', () => {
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
    assert.throws(() => run([], [cell(row_key, 'local', 60)]), /row_key/, JSON.stringify(row_key));
  }
});

test('the record functions refuse a scheduled cell whose link is not one of the six [wr261204-y10.1]', () => {
  for (const link of ['c200', 'LOCAL', 'c25', 'u40-121', 'u20-140 ', '', undefined]) {
    assert.throws(() => run([], [cell('turn', link, 60)]), /link/, JSON.stringify(link));
  }
});

test('the record functions refuse a scheduled cell whose rate is not 60 or 30 [wr261204-y10.1]', () => {
  for (const rate_hz of [59, 61, 31, 120, 0, '60', '30', undefined]) {
    assert.throws(() => run([], [cell('turn', 'local', rate_hz)]), /rate/, JSON.stringify(rate_hz));
  }
});

/** Records of `cells` with the first walk of cell `c` changed by `edit`. */
const withRecord = (cells, c, edit) => {
  const records = build(cells);
  edit(records.find((r) => r.pair === 'w0' && cellKey(r.cell) === cellKey(c)));
  return records;
};

/** Press records at 60 Hz with the first walk carrying `measureEntry` for first_px_ms. */
const withFirstPx = (measureEntry) =>
  withRecord([PRESS_L60], PRESS_L60, (r) => {
    r.measures.first_px_ms = measureEntry;
  });

test('the record functions refuse a measure whose applies is not a boolean or whose value is not finite or null [wr261204-y10.1]', () => {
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
    assert.throws(() => run(withFirstPx(m), [PRESS_L60]), word, `refused entry ${i}`);
  });
});

test('the record functions accept applies:false with any value, and a finite or null value [wr261204-y10.1]', () => {
  const accepted = [
    { applies: false, value: 'x' },
    { applies: false, value: Number.NaN },
    { applies: false },
    { applies: true, value: null },
    { applies: true, value: 0 },
  ];
  accepted.forEach((m, i) => {
    assert.doesNotThrow(() => run(withFirstPx(m), [PRESS_L60]), `accepted entry ${i}`);
  });
});

test('the record functions refuse a record whose pair is not a string [wr261204-y10.1]', () => {
  // A crowd record, whose cluster may differ from its pair, so only the pair is at fault.
  for (const pair of [0, 1, null, undefined, ['w0'], {}]) {
    const records = withRecord(CELLS, CROWD1, (r) => {
      r.pair = pair;
    });
    assert.throws(() => run(records, CELLS), /pair/, `pair ${JSON.stringify(pair)}`);
  }
});

test('the record functions refuse a record whose walk is not a string [wr261204-y10.1]', () => {
  for (const walk of ['deleted', 0, 11, null, undefined, ['walk-0'], {}]) {
    const records = withRecord(CELLS, PRESS_L60, (r) => {
      if (walk === 'deleted') delete r.walk;
      else r.walk = walk;
    });
    assert.throws(() => run(records, CELLS), refusedNaming(/walk/), `walk ${JSON.stringify(walk)}`);
  }
});

test('the record functions refuse a record with no cluster [wr261204-y10.1]', () => {
  for (const c of [PRESS_L60, CROWD1]) {
    for (const cluster of [undefined, null]) {
      const records = withRecord(CELLS, c, (r) => {
        r.cluster = cluster;
      });
      assert.throws(() => run(records, CELLS), /cluster/, `${cellKey(c)} ${cluster}`);
    }
  }
  const records = withRecord(CELLS, PRESS_L60, (r) => {
    delete r.cluster;
  });
  assert.throws(() => run(records, CELLS), /cluster/, 'cluster key removed');
});

const DOOR_L60 = cell('door:portal', 'local', 60);
const OUTSIDE_CROWD = [PRESS_L60, TURN_U60, HELD1, ENC, DOOR_L60, cell('x2.3', 'c100', 60)];

test('the record functions refuse a record outside crowd rows whose cluster differs from its pair [wr261204-y10.1]', () => {
  for (const c of OUTSIDE_CROWD) {
    const records = withRecord(OUTSIDE_CROWD, c, (r) => {
      r.cluster = 'walk-a';
    });
    assert.throws(() => run(records, OUTSIDE_CROWD), /cluster/, cellKey(c));
  }
  assert.doesNotThrow(() => run(build(OUTSIDE_CROWD), OUTSIDE_CROWD));
});

test('a crowd record whose cluster differs from its pair is accepted [wr261204-y10.1]', () => {
  const records = withRecord(CELLS, CROWD1, (r) => {
    r.cluster = 'walk-a';
  });
  assert.doesNotThrow(() => run(records, CELLS));
});

test('the record functions refuse measures missing a key of MEASURES, swapping one or holding an extra [wr261204-y10.1]', () => {
  for (const m of MEASURE_NAMES) {
    const missing = withRecord(CELLS, PRESS_L60, (r) => {
      delete r.measures[m];
    });
    assert.throws(() => run(missing, CELLS), /measure/, `without ${m}`);
    // Eight keys, one of them not in MEASURES: the count alone does not reveal the swap.
    const swapped = withRecord(CELLS, PRESS_L60, (r) => {
      delete r.measures[m];
      r.measures.excess_50 = { applies: false, value: null };
    });
    assert.throws(() => run(swapped, CELLS), refusedNaming(/measure/), `${m} swapped`);
  }
  for (const extra of [
    { applies: true, value: 1 },
    { applies: false, value: null },
  ]) {
    const records = withRecord(CELLS, PRESS_L60, (r) => {
      r.measures.excess_50 = extra;
    });
    assert.throws(() => run(records, CELLS), /measure/, JSON.stringify(extra));
  }
});

test('the record functions refuse a record whose measures are not an object [wr261204-y10.1]', () => {
  for (const measures of ['deleted', null, undefined, []]) {
    const records = withRecord(CELLS, PRESS_L60, (r) => {
      if (measures === 'deleted') delete r.measures;
      else r.measures = measures;
    });
    assert.throws(
      () => run(records, CELLS),
      refusedNaming(/measure/),
      `measures ${JSON.stringify(measures)}`,
    );
  }
});

test('the record functions refuse a record with no cell or a row_key not a string, naming the cell [wr261204-y10.1]', () => {
  for (const missing of ['deleted', null, undefined]) {
    const records = withRecord(CELLS, PRESS_L60, (r) => {
      if (missing === 'deleted') delete r.cell;
      else r.cell = missing;
    });
    assert.throws(() => run(records, CELLS), refusedNaming(/cell/), String(missing));
  }
  for (const row_key of [5, null, undefined, ['press'], {}]) {
    const records = withRecord(CELLS, PRESS_L60, (r) => {
      r.cell = { ...r.cell, row_key };
    });
    assert.throws(
      () => run(records, CELLS),
      refusedNaming(/cell/),
      `row_key ${JSON.stringify(row_key)}`,
    );
  }
});

test('the record functions refuse a stall record whose withdraw_px does not apply [wr261204-y10.1]', () => {
  for (const kind of STALL_KINDS) {
    const stall = cell(`stall:${kind}`, 'local', 60);
    const records = build([stall], { set: setOne(stall, 'withdraw_px', OFF, 1) });
    assert.throws(() => run(records, [stall]), /withdraw_px/, kind);
  }
});

test('a stall record with withdraw_px flagged or withdraw_start_ms not applying is accepted [wr261204-y10.1]', () => {
  for (const kind of STALL_KINDS) {
    const stall = cell(`stall:${kind}`, 'local', 60);
    const set = (_key, i, m) => {
      if (i !== 1) return KEEP;
      if (m === 'withdraw_px') return null;
      if (m === 'withdraw_start_ms') return OFF;
      return KEEP;
    };
    assert.doesNotThrow(() => run(build([stall], { set }), [stall]), kind);
  }
});

test('the record functions refuse two records sharing a cell and pair [wr261204-y10.1]', () => {
  const records = build(CELLS);
  const twin = structuredClone(records.find((r) => r.pair === 'w1'));
  assert.throws(() => run([...records, twin], CELLS), /share/);
});

test('a record in an unscheduled cell is still refused for its pair, measures or row_key [wr261204-y10.1]', () => {
  const edits = [
    [(r) => (r.pair = 3), /pair/],
    [(r) => delete r.measures.off_tile, /measure/],
    [(r) => (r.measures = null), /measure/],
    [(r) => (r.cell = { ...r.cell, row_key: 7 }), /cell/],
    [(r) => (r.walk = 5), /walk/],
  ];
  edits.forEach(([edit, word], i) => {
    const stray = build([STRAY]);
    edit(stray[0]);
    assert.throws(() => run([...build(CELLS), ...stray], CELLS), refusedNaming(word), `edit ${i}`);
  });
});

test('cellMeans and compareNights refuse a bad record as boundChecks does, in either night [wr261204-y10.1]', () => {
  const bad = withRecord(CELLS, PRESS_L60, (r) => {
    r.walk = 4;
  });
  const good = build(CELLS);
  assert.throws(() => cellMeans(bad, CELLS), /walk/);
  assert.throws(() => compareNights(bad, good, CELLS, { seed: SEED }), /walk/);
  assert.throws(() => compareNights(good, bad, CELLS, { seed: SEED }), /walk/);
  const noCluster = withRecord(CELLS, TURN_L60, (r) => {
    delete r.cluster;
  });
  assert.throws(() => cellMeans(noCluster, CELLS), /cluster/);
  assert.throws(() => compareNights(good, noCluster, CELLS, { seed: SEED }), /cluster/);
  assert.doesNotThrow(() => compareNights(good, build(CELLS), CELLS, { seed: SEED }));
});

// ---------- compareNights: which comparisons ----------

const RATES = [60, 30];
const POOL_ORDER = ['even', 'uneven', 'c250'];

test("compareNights over the night's plan gives 48 comparisons in measure, pool, rate order, all null with no records [wr261204-y10.1]", () => {
  const cells = scheduledCells(nightGroups());
  const out = compareNights([], [], cells, { seed: SEED });
  const want = MEASURE_NAMES.flatMap((measure) =>
    POOL_ORDER.flatMap((pool) => RATES.map((rate_hz) => [measure, pool, rate_hz])),
  );
  assert.equal(want.length, 48);
  assert.deepEqual(
    out.comparisons.map((c) => [c.measure, c.pool, c.rate_hz]),
    want,
  );
  for (const c of out.comparisons) {
    assert.deepEqual(
      { n_pairs: c.n_pairs, diff: c.diff, interval: c.interval, p: c.p, p_holm: c.p_holm },
      { n_pairs: 0, diff: null, interval: null, p: null, p_holm: null },
      `${c.measure} ${c.pool} ${c.rate_hz}`,
    );
  }
  assert.deepEqual(out.per_cell, []);
});

test('a comparison exists for each pool and rate with a scheduled cell on its links, whatever its row [wr261204-y10.1]', () => {
  const small = compareNights([], [], [TURN_L60, PRESS_U60, TURN_L30], { seed: SEED });
  assert.deepEqual(
    small.comparisons.map((c) => [c.measure, c.pool, c.rate_hz]),
    MEASURE_NAMES.flatMap((m) => [
      [m, 'even', 60],
      [m, 'even', 30],
      [m, 'uneven', 60],
    ]),
  );
  // A crowd row carries two measures; its pool still holds a comparison of each of the eight.
  const crowd = compareNights([], [], [CROWD3_L30], { seed: SEED });
  assert.deepEqual(
    crowd.comparisons.map((c) => [c.measure, c.pool, c.rate_hz]),
    MEASURE_NAMES.map((m) => [m, 'even', 30]),
  );
  const c250 = compareNights([], [], [cell('door:after1', 'c250', 60)], { seed: SEED });
  assert.deepEqual(
    c250.comparisons.map((c) => [c.measure, c.pool, c.rate_hz]),
    MEASURE_NAMES.map((m) => [m, 'c250', 60]),
  );
});

// ---------- compareNights: the paired difference and its resampling ----------

const SPREAD_BY_CELL = {
  [cellKey(TURN_U60)]: [0.5, 0.1, 0.8, 0.3],
  [cellKey(TURN_U2_60)]: [0, 0.6, 0.2, 0.9],
};
const spreadCells = [TURN_U60, TURN_U2_60];
const spreadCurrent = () =>
  build(spreadCells, {
    set: (key, i, m) => (m === 'excess_stand' ? SPREAD_BY_CELL[key][i] : KEEP),
  }).reverse();
const spreadBaseline = () =>
  build(spreadCells, { set: (_key, _i, m) => (m === 'excess_stand' ? 1 : KEEP) });
const spreadDiffs = (c) => SPREAD_BY_CELL[cellKey(c)].map((v) => v - 1);

test('a comparison is clusterBootstrap over its cells as strata, cells and clusters in key order [wr261204-y10.1]', () => {
  const out = compareNights(spreadCurrent(), spreadBaseline(), spreadCells, { seed: SEED });
  const got = comparisonFor(out, 'excess_stand', 'uneven', 60);
  const opts = { resamples: RESAMPLES, seed: seedOf(SEED, 'excess_stand', 'uneven', 60) };
  // 'turn|u20-140|60' sorts before 'turn|u40-120|60'; clusters w0..w3 in each.
  const want = clusterBootstrap(
    [spreadDiffs(TURN_U2_60).map((d) => [d]), spreadDiffs(TURN_U60).map((d) => [d])],
    opts,
  );
  assert.equal(got.n_pairs, 8);
  assert.equal(got.diff, want.diff);
  assert.deepEqual(got.interval, [want.lo, want.hi]);
  assert.equal(got.p, want.p);
  const merged = clusterBootstrap(
    [spreadDiffs(TURN_U2_60).map((d, i) => [d, spreadDiffs(TURN_U60)[i]])],
    opts,
  );
  assert.notDeepEqual([merged.lo, merged.hi], got.interval);
});

test('the resampling is the same for one seed, changes with another and takes a string seed [wr261204-y10.1]', () => {
  const at = (seed) =>
    comparisonFor(
      compareNights(spreadCurrent(), spreadBaseline(), spreadCells, { seed }),
      'excess_stand',
      'uneven',
      60,
    );
  assert.deepEqual(at(SEED), at(SEED));
  assert.notDeepEqual(at(SEED + 1).interval, at(SEED).interval);
  const strata = [spreadDiffs(TURN_U2_60).map((d) => [d]), spreadDiffs(TURN_U60).map((d) => [d])];
  const named = clusterBootstrap(strata, {
    resamples: RESAMPLES,
    seed: seedOf('night-a', 'excess_stand', 'uneven', 60),
  });
  const got = at('night-a');
  assert.deepEqual(got.interval, [named.lo, named.hi]);
  assert.equal(got.p, named.p);
});

test('a pool pools every row on its links: a stall row and a press row on local both feed excess_stand [wr261204-y10.1]', () => {
  const cells = [HELD1, PRESS_L60];
  const pressExcess = [1, 2, 0, 3];
  const stallExcess = [0.5, 0, 0.25, 0];
  const night = (scale) => {
    const records = build(cells, {
      set: (key, i, m) =>
        m === 'excess_stand' && key === cellKey(HELD1) ? scale * stallExcess[i] : KEEP,
    });
    for (const r of records) {
      if (cellKey(r.cell) === cellKey(PRESS_L60)) {
        r.measures.excess_stand = { applies: true, value: scale * pressExcess[r.pair.at(-1)] };
      }
    }
    return records;
  };
  const out = compareNights(night(1), night(0), cells, { seed: SEED });
  const got = comparisonFor(out, 'excess_stand', 'even', 60);
  // 'press|local|60' sorts before 'stall:held1|local|60'.
  const want = clusterBootstrap([pressExcess.map((d) => [d]), stallExcess.map((d) => [d])], {
    resamples: RESAMPLES,
    seed: seedOf(SEED, 'excess_stand', 'even', 60),
  });
  assert.equal(got.n_pairs, 8);
  assert.equal(got.diff, want.diff);
  assert.deepEqual(got.interval, [want.lo, want.hi]);
  assert.equal(got.p, want.p);
});

test('only pairs with a value in both nights are paired: flagged and not-applying walks left out [wr261204-y10.1]', () => {
  const cur = build([TURN_U60], { set: setOne(TURN_U60, 'recoils_3px', null, 0) });
  const base = build([TURN_U60], { set: setOne(TURN_U60, 'recoils_3px', OFF, 1) });
  base.find((r) => r.pair === 'w2').measures.recoils_3px = { applies: false, value: 0 };
  const got = comparisonFor(
    compareNights(cur, base, [TURN_U60], { seed: SEED }),
    'recoils_3px',
    'uneven',
    60,
  );
  assert.equal(got.n_pairs, 1);
  assert.equal(got.diff, 0);
});

test('crowd walkers sharing a cluster resample together [wr261204-y10.1]', () => {
  // Ten walkers of one walk 1 worse in the current night, one walker of another walk 1 better.
  const cur = (clusterOf) => build([CROWD1], { n: 11, clusterOf });
  const base = (clusterOf) =>
    build([CROWD1], {
      n: 11,
      clusterOf,
      set: (_key, i, m) => (m === 'excess_stand' ? (i < 10 ? -1 : 1) : KEEP),
    });
  const walkOf = (_key, i) => (i < 10 ? 'walk-a' : 'walk-b');
  const clustered = comparisonFor(
    compareNights(cur(walkOf), base(walkOf), [CROWD1], { seed: SEED }),
    'excess_stand',
    'even',
    60,
  );
  assert.equal(clustered.n_pairs, 11);
  assert.ok(Math.abs(clustered.diff - 9 / 11) < 1e-12);
  const want = clusterBootstrap([[Array(10).fill(1), [-1]]], {
    resamples: RESAMPLES,
    seed: seedOf(SEED, 'excess_stand', 'even', 60),
  });
  assert.equal(clustered.p, want.p);
  // Two clusters: both draws of the lone walker (P = 0.25) reach zero or below.
  assert.ok(clustered.p > 0.1, `p ${clustered.p}`);
  // Each walker its own cluster: a draw of six lone-walker records out of eleven is rare.
  const apart = comparisonFor(
    compareNights(cur(), base(), [CROWD1], { seed: SEED }),
    'excess_stand',
    'even',
    60,
  );
  assert.ok(apart.p < 0.05, `p ${apart.p}`);
});

// ---------- compareNights: Holm over the stand-still and recoil comparisons ----------

/** 14 walks +1 and 2 walks -2.5: a resample reaches zero when it draws 5+ of the two (P ~ 0.041). */
const marginal = (i) => (i < 14 ? { cur: 1, base: 0 } : { cur: 0, base: 2.5 });

test('p_holm is Holm over the HOLM_MEASURES comparisons that have a pair, null on every other [wr261204-y10.1]', () => {
  const cells = [TURN_L60, PRESS_U60, TURN_L30];
  const night = (side) =>
    build(cells, {
      n: 16,
      drop: (key) => key === cellKey(TURN_L30),
      set: (key, i, m) => {
        if (m !== 'recoils_3px') return KEEP;
        if (key === cellKey(TURN_L60)) return marginal(i)[side];
        return side === 'cur' ? 1 : 0;
      },
    });
  const out = compareNights(night('cur'), night('base'), cells, { seed: SEED });
  const family = out.comparisons.filter((c) => HOLM_MEASURES.includes(c.measure) && c.n_pairs > 0);
  assert.deepEqual(
    family.map((c) => [c.measure, c.pool, c.rate_hz]),
    [
      ['excess_stand', 'even', 60],
      ['recoils_3px', 'even', 60],
      ['recoils_3px', 'uneven', 60],
    ],
  );
  const adjusted = holm(family.map((c) => c.p));
  family.forEach((c, i) => {
    assert.equal(c.p_holm, adjusted[i], `${c.measure} ${c.pool} ${c.rate_hz}`);
  });
  const marginalOne = family[1];
  assert.ok(marginalOne.p > 0 && marginalOne.p < 0.1, `p ${marginalOne.p}`);
  assert.ok(marginalOne.p_holm > marginalOne.p, `p_holm ${marginalOne.p_holm}`);
  for (const c of out.comparisons.filter((x) => !family.includes(x))) {
    assert.equal(c.p_holm, null, `${c.measure} ${c.pool} ${c.rate_hz}`);
  }
  // Compressed share and off-tile comparisons have pairs, yet stay out of the family.
  assert.equal(comparisonFor(out, 'compressed_share', 'even', 60).n_pairs, 16);
  assert.equal(comparisonFor(out, 'excess_stand', 'even', 30).n_pairs, 0);
});

// ---------- compareNights: pairing ----------

test('a pair whose walk differs between the nights throws, naming the cell and pair [wr261204-y10.1]', () => {
  const base = build([TURN_U60, PRESS_L60]);
  base.find((r) => r.pair === 'w2' && cellKey(r.cell) === cellKey(TURN_U60)).walk = 'walk-other';
  assert.throws(
    () => compareNights(build([TURN_U60, PRESS_L60]), base, [TURN_U60, PRESS_L60], { seed: SEED }),
    (e) =>
      e instanceof Error &&
      e.message.includes('turn') &&
      e.message.includes('u40-120') &&
      e.message.includes('w2'),
  );
});

test('one pair name walking different walks in two cells is accepted [wr261204-y10.1]', () => {
  const night = () => {
    const records = build([TURN_U60, PRESS_L60]);
    for (const r of records) if (cellKey(r.cell) === cellKey(PRESS_L60)) r.walk = `press-${r.pair}`;
    return records;
  };
  assert.doesNotThrow(() => compareNights(night(), night(), [TURN_U60, PRESS_L60], { seed: SEED }));
});

test('two records of one night sharing a cell and pair throw, in either night [wr261204-y10.1]', () => {
  const twin = (records) => [...records, structuredClone(records[1])];
  assert.throws(
    () => compareNights(twin(build(CELLS)), build(CELLS), CELLS, { seed: SEED }),
    /share/,
  );
  assert.throws(
    () => compareNights(build(CELLS), twin(build(CELLS)), CELLS, { seed: SEED }),
    /share/,
  );
});

test('a crowd pair in a different cluster in the two nights throws; the same cluster does not [wr261204-y10.1]', () => {
  const night = (cluster) =>
    build([CROWD1], { n: 1 }).map((r) => ({ ...r, pair: 'k0.w3', cluster, walk: 'walk-k0' }));
  assert.throws(
    () => compareNights(night('k0'), night('k1'), [CROWD1], { seed: SEED }),
    refusedNaming(/cluster/),
  );
  assert.doesNotThrow(() => compareNights(night('k0'), night('k0'), [CROWD1], { seed: SEED }));
});

// ---------- compareNights: per_cell ----------

test('per_cell counts the pairs, those differing by more than 1e-9, and walks with a value in one night only [wr261204-y10.1]', () => {
  const curValues = [0, 1, 0.5, null, 1e-10, 2e-9, 3];
  const baseValues = [0, 0, OFF, 2, 0, 0, 'dropped'];
  const cur = build([TURN_L60], {
    n: 7,
    set: (_key, i, m) => (m === 'excess_stand' ? curValues[i] : KEEP),
  });
  const base = build([TURN_L60], {
    n: 7,
    drop: (_key, i) => baseValues[i] === 'dropped',
    set: (_key, i, m) => (m === 'excess_stand' ? baseValues[i] : KEEP),
  });
  const out = compareNights(cur, base, [TURN_L60], { seed: SEED });
  const got = perCellFor(out, TURN_L60, 'excess_stand');
  assert.deepEqual(
    {
      cell: got.cell,
      measure: got.measure,
      n_pairs: got.n_pairs,
      differing: got.differing,
      only_current: got.only_current,
      only_baseline: got.only_baseline,
    },
    {
      cell: TURN_L60,
      measure: 'excess_stand',
      n_pairs: 4,
      differing: 2,
      only_current: 2,
      only_baseline: 1,
    },
  );
  assert.ok(Math.abs(got.diff - (1 + 1e-10 + 2e-9) / 4) < 1e-15, `diff ${got.diff}`);
});

test('per_cell lists cells then measures in order, a measure with a value in one night only with diff null [wr261204-y10.1]', () => {
  const cells = [CROWD3_L30, CROWD1];
  const cur = build(cells, { n: 2 });
  const base = build(cells, {
    n: 2,
    set: (key, _i, m) => (key === cellKey(CROWD1) && m === 'recoils_3px' ? OFF : KEEP),
  });
  const out = compareNights(cur, base, cells, { seed: SEED });
  assert.deepEqual(out.per_cell, [
    {
      cell: CROWD3_L30,
      measure: 'excess_stand',
      n_pairs: 2,
      diff: 0,
      differing: 0,
      only_current: 0,
      only_baseline: 0,
    },
    {
      cell: CROWD3_L30,
      measure: 'recoils_3px',
      n_pairs: 2,
      diff: 0,
      differing: 0,
      only_current: 0,
      only_baseline: 0,
    },
    {
      cell: CROWD1,
      measure: 'excess_stand',
      n_pairs: 2,
      diff: 0,
      differing: 0,
      only_current: 0,
      only_baseline: 0,
    },
    {
      cell: CROWD1,
      measure: 'recoils_3px',
      n_pairs: 0,
      diff: null,
      differing: 0,
      only_current: 2,
      only_baseline: 0,
    },
  ]);
});

test('records in unscheduled cells are left out of the comparisons and per_cell [wr261204-y10.1]', () => {
  const stray = (v) => build([STRAY], { set: (_key, _i, m) => (m === 'recoils_3px' ? v : KEEP) });
  const out = compareNights(
    [...build([TURN_U60]), ...stray(10)],
    [...build([TURN_U60]), ...stray(0)],
    [TURN_U60],
    { seed: SEED },
  );
  const got = comparisonFor(out, 'recoils_3px', 'uneven', 60);
  assert.equal(got.n_pairs, 4);
  assert.equal(got.diff, 0);
  assert.ok(out.per_cell.every((p) => cellKey(p.cell) === cellKey(TURN_U60)));
});

/** Two nights of TURN_U60 whose excess_stand differs walk by walk. */
const unevenCurrent = () =>
  build([TURN_U60], { set: (_key, i, m) => (m === 'excess_stand' ? i + 1 : KEEP) });
const unevenBaseline = () =>
  build([TURN_U60], { set: (_key, _i, m) => (m === 'excess_stand' ? 0 : KEEP) });

test('two records sharing a pair in an unscheduled cell of both nights are left out of compareNights [wr261204-y10.1]', () => {
  const strays = (v) => strayTwins({ set: (_key, _i, m) => (m === 'recoils_3px' ? v : KEEP) });
  const out = compareNights(
    [...unevenCurrent(), ...strays(10)],
    [...unevenBaseline(), ...strays(0)],
    [TURN_U60],
    { seed: SEED },
  );
  assert.deepEqual(
    out,
    compareNights(unevenCurrent(), unevenBaseline(), [TURN_U60], { seed: SEED }),
  );
  assert.equal(comparisonFor(out, 'excess_stand', 'uneven', 60).diff, 2.5);
});

test("an unscheduled cell's records in only one night are left out of compareNights, either night [wr261204-y10.1]", () => {
  const strays = build([STRAY], { set: (_key, _i, m) => (m === 'recoils_3px' ? 10 : KEEP) });
  const without = compareNights(unevenCurrent(), unevenBaseline(), [TURN_U60], { seed: SEED });
  assert.equal(comparisonFor(without, 'excess_stand', 'uneven', 60).diff, 2.5);
  const onlyCurrent = compareNights([...unevenCurrent(), ...strays], unevenBaseline(), [TURN_U60], {
    seed: SEED,
  });
  assert.deepEqual(onlyCurrent, without);
  const onlyBaseline = compareNights(
    unevenCurrent(),
    [...unevenBaseline(), ...structuredClone(strays)],
    [TURN_U60],
    { seed: SEED },
  );
  assert.deepEqual(onlyBaseline, without);
});

// ---------- a night compared with itself ----------

/** A deterministic value per cell, walk and measure: some flagged, some not applying. */
const spreadValue = (key, i, m) => {
  const r = mulberry32(seedOf(key, i, m))();
  if (r < 0.1) return null;
  if (r < 0.2 && !(key.startsWith('stall:') && m === 'withdraw_px')) return OFF;
  return Math.round(r * 1e6) / 7;
};

test("a night compared with itself gives diff 0, p 1 and nothing differing over the night's plan [wr261204-y10.1]", () => {
  const cells = scheduledCells(nightGroups());
  const night = () =>
    build(cells, {
      n: 2,
      set: spreadValue,
      clusterOf: (key, i) => (key.startsWith('crowd:') ? 'k0' : `w${i}`),
    });
  const out = compareNights(night(), night(), cells, { seed: 'self' });
  assert.equal(out.comparisons.length, 48);
  const paired = out.comparisons.filter((c) => c.n_pairs > 0);
  assert.ok(paired.length > 0);
  for (const c of paired) {
    const label = `${c.measure} ${c.pool} ${c.rate_hz}`;
    assert.ok(c.diff === 0, `${label} diff ${c.diff}`);
    assert.ok(c.interval[0] === 0 && c.interval[1] === 0, `${label} interval ${c.interval}`);
    assert.equal(c.p, 1, label);
    assert.equal(c.p_holm, HOLM_MEASURES.includes(c.measure) ? 1 : null, label);
  }
  assert.ok(out.per_cell.length > 0);
  for (const p of out.per_cell) {
    const label = `${cellKey(p.cell)} ${p.measure}`;
    assert.equal(p.differing, 0, label);
    assert.equal(p.only_current, 0, label);
    assert.equal(p.only_baseline, 0, label);
    if (p.n_pairs > 0) assert.ok(p.diff === 0, `${label} diff ${p.diff}`);
    else assert.equal(p.diff, null, label);
  }
});
