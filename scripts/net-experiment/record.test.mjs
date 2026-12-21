// record.mjs: the one build's record assembled from a night's rows, and from an earlier night's.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { rescoreRow } from './against.mjs';
import { compareToModel, modelFigure } from './model.mjs';
import { nightRecord } from './record.mjs';
import { toWalkRecords } from './records.mjs';
import { ROW_SCHEMA } from './rows.mjs';
import { boundChecks, cellMeans, compareNights, MEASURES } from './verdict.mjs';

// ---------- fixtures ----------

const SEED = 7;
const SAMPLE = { string: 'x', integer: 3, number: 2.5, boolean: false, json: [1, 2] };
const cell = (row_key, link, rate_hz) => ({ row_key, link, rate_hz });
const cellKey = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;

const TURN_L60 = cell('turn', 'local', 60);
const TURN_U40 = cell('turn', 'u40-120', 60);
const PRESS_L60 = cell('press', 'local', 60);
const PRESS_L30 = cell('press', 'local', 30);
const PRESS_C100 = cell('press', 'c100', 60);
const PRESS_C150 = cell('press', 'c150', 60);
const DW_L60 = cell('door-walk', 'local', 60);
const DW_C100_30 = cell('door-walk', 'c100', 30);
const DW_C150 = cell('door-walk', 'c150', 60);

/**
 * A counted, on-plan, first-attempt row of every schema column, in cell `c` at walk `walk_k`:
 * every measure source null or not counted, off_tile 0, no straight move, no effect, no
 * arrival stand.
 */
const rowOf = (c, walk_k, over = {}) => ({
  ...Object.fromEntries(ROW_SCHEMA.map((col) => [col.name, SAMPLE[col.type]])),
  build_sha: 'head',
  stage: 'night',
  row_key: c.row_key,
  link: c.link,
  rate_hz: c.rate_hz,
  walk_k,
  attempt: 1,
  seed: 100 + walk_k,
  warmup: false,
  off_plan: false,
  c_first_px: false,
  c_stop: false,
  c_standstill: false,
  c_turns: false,
  c_interior: false,
  excess_50: null,
  first_px_ms: null,
  stop_recoil_runs_3px: null,
  turn_recoils_3px: null,
  turns: null,
  interior_recoils_3px: null,
  interior_stops: null,
  straight_moves: 0,
  compressed_moves: 0,
  off_tile: 0,
  withdraw_px: null,
  withdraw_start_ms: null,
  effect_kind: null,
  effect_lead_ms: null,
  encounter_kind: null,
  arrival_stand_ms: null,
  walker: null,
  ...over,
});

/** Door-walk rows of cell `c`, walk k carrying `values[k]` as its arrival stand. */
const arrivals = (c, values) => values.map((v, k) => rowOf(c, k, { arrival_stand_ms: v }));

const arrivalFor = (out, c) => {
  const found = out.arrival_stand.filter((e) => cellKey(e.cell) === cellKey(c));
  assert.equal(found.length, 1, `one arrival_stand entry for ${cellKey(c)}`);
  return found[0];
};

const perCellFor = (out, c, measure) => {
  const found = out.per_cell.filter((e) => cellKey(e.cell) === cellKey(c) && e.measure === measure);
  assert.equal(found.length, 1, `one per_cell entry for ${cellKey(c)} ${measure}`);
  return found[0];
};

/** A mixed night over a few cells: turns with stands and compressed moves, presses, door walks. */
const MIXED_CELLS = [TURN_L60, PRESS_C100, DW_L60, PRESS_L30];
const mixedRows = (shift = 0) => [
  rowOf(TURN_L60, 0, { c_standstill: true, excess_50: 0, straight_moves: 4, compressed_moves: 1 }),
  rowOf(TURN_L60, 1, {
    c_standstill: true,
    excess_50: 1 + shift,
    straight_moves: 4,
    compressed_moves: 0,
  }),
  rowOf(PRESS_C100, 0, { c_first_px: true, first_px_ms: 240 + shift }),
  rowOf(PRESS_C100, 1, { c_first_px: true, first_px_ms: 260 }),
  rowOf(DW_L60, 0, { c_standstill: true, excess_50: shift, arrival_stand_ms: 220 + shift }),
  rowOf(DW_L60, 1, { c_standstill: true, excess_50: 0, arrival_stand_ms: 30 }),
];

const record = (rows, cells, against) =>
  nightRecord(
    against === undefined ? { rows, cells, seed: SEED } : { rows, cells, seed: SEED, against },
  );

// ---------- bounds and per_cell ----------

test("bounds are the bound checks of the night's walk records over the scheduled cells [wr261204-y10.1]", () => {
  const rows = mixedRows();
  const out = record(rows, MIXED_CELLS);
  assert.deepEqual(out.bounds, boundChecks(toWalkRecords(rows), MIXED_CELLS));
  assert.ok(out.bounds.length > 0);
});

test('the record has exactly bounds, per_cell, arrival_stand, flagged, missing and against [wr261204-y10.1]', () => {
  const out = record(mixedRows(), MIXED_CELLS);
  assert.deepEqual(Object.keys(out).sort(), [
    'against',
    'arrival_stand',
    'bounds',
    'flagged',
    'missing',
    'per_cell',
  ]);
});

test('per_cell is cellMeans in its order, each with its model figure and the mean against it [wr261204-y10.1]', () => {
  const rows = mixedRows();
  const want = cellMeans(toWalkRecords(rows), MIXED_CELLS).map((e) => {
    const model = modelFigure({ ...e.cell, measure: e.measure });
    return { ...e, model, vs_model: compareToModel(e.mean, model) };
  });
  const out = record(rows, MIXED_CELLS);
  assert.deepEqual(out.per_cell, want);
  for (const e of out.per_cell) {
    assert.deepEqual(Object.keys(e).sort(), ['cell', 'mean', 'measure', 'model', 'n', 'vs_model']);
  }
});

test("a press on c100 at 60 Hz with a 250 ms mean first pixel is 11 ms over the model's 239 [wr261204-y10.1]", () => {
  const rows = [240, 260].map((v, k) => rowOf(PRESS_C100, k, { c_first_px: true, first_px_ms: v }));
  const e = perCellFor(record(rows, [PRESS_C100]), PRESS_C100, 'first_px_ms');
  assert.equal(e.mean, 250);
  assert.deepEqual(e.model, modelFigure({ ...PRESS_C100, measure: 'first_px_ms' }));
  assert.equal(e.model.figure, 239);
  assert.equal(e.vs_model, 11);
});

test("a turn on u40-120 is set against the model's excess stand-still figure as a ratio [wr261204-y10.1]", () => {
  const rows = [0, 1].map((v, k) => rowOf(TURN_U40, k, { c_standstill: true, excess_50: v }));
  const e = perCellFor(record(rows, [TURN_U40]), TURN_U40, 'excess_stand');
  assert.equal(e.mean, 0.5);
  assert.equal(e.model.kind, 'ratio');
  assert.equal(e.model.figure, 0.12);
  assert.ok(Math.abs(e.vs_model - 0.5 / 0.12) < 1e-9, `vs_model ${e.vs_model}`);
});

test("a press at 30 Hz is set against both ends of the model's first-pixel range [wr261204-y10.1]", () => {
  const rows = [70, 90].map((v, k) => rowOf(PRESS_L30, k, { c_first_px: true, first_px_ms: v }));
  const e = perCellFor(record(rows, [PRESS_L30]), PRESS_L30, 'first_px_ms');
  const model = modelFigure({ ...PRESS_L30, measure: 'first_px_ms' });
  assert.ok(Array.isArray(model.range));
  assert.deepEqual(e.model, model);
  assert.deepEqual(
    e.vs_model,
    model.range.map((f) => 80 - f),
  );
});

test('a measure the model has no figure for gives not_modelled and a null vs_model [wr261204-y10.1]', () => {
  const rows = [0, 1].map((v, k) => rowOf(DW_L60, k, { c_standstill: true, excess_50: v }));
  const e = perCellFor(record(rows, [DW_L60]), DW_L60, 'excess_stand');
  assert.equal(e.mean, 0.5);
  assert.equal(e.model.kind, 'not_modelled');
  assert.equal(e.vs_model, null);
});

// ---------- arrival_stand ----------

test("arrival_stand has one entry for each scheduled door-walk cell, in the cells' order [wr261204-y10.2]", () => {
  const cells = [TURN_L60, DW_C100_30, PRESS_L60, DW_L60];
  const rows = [
    ...arrivals(DW_L60, [10, 20, 30]),
    ...arrivals(DW_C100_30, [400]),
    // An unscheduled door-walk cell and a turn with the column: neither is listed.
    ...arrivals(DW_C150, [5]),
    rowOf(TURN_L60, 0, { arrival_stand_ms: 7 }),
  ];
  const out = record(rows, cells);
  assert.deepEqual(out.arrival_stand, [
    { cell: DW_C100_30, n: 1, under_50: 0, median_ms: 400 },
    { cell: DW_L60, n: 3, under_50: 3, median_ms: 20 },
  ]);
});

test("under_50 counts 49.999 and a negative stand but not 50; an even count's median is its middle two's mean [wr261204-y10.2]", () => {
  const out = record(arrivals(DW_L60, [50, 120, -20, 49.999]), [DW_L60]);
  const e = arrivalFor(out, DW_L60);
  assert.equal(e.n, 4);
  assert.equal(e.under_50, 2);
  assert.ok(Math.abs(e.median_ms - (49.999 + 50) / 2) < 1e-9, `median ${e.median_ms}`);
});

test("an odd count's median is its middle value [wr261204-y10.2]", () => {
  const e = arrivalFor(record(arrivals(DW_L60, [300, 10, 200]), [DW_L60]), DW_L60);
  assert.deepEqual(e, { cell: DW_L60, n: 3, under_50: 1, median_ms: 200 });
});

test('warm-ups and off-plan walks are left out of the arrival stand [wr261204-y10.2]', () => {
  const rows = [
    rowOf(DW_L60, 0, { arrival_stand_ms: 100 }),
    rowOf(DW_L60, 1, { arrival_stand_ms: 1, warmup: true }),
    rowOf(DW_L60, 2, { arrival_stand_ms: 2, off_plan: true }),
  ];
  const e = arrivalFor(record(rows, [DW_L60]), DW_L60);
  assert.deepEqual(e, { cell: DW_L60, n: 1, under_50: 0, median_ms: 100 });
});

test('a walk with the column null or absent is left out of the arrival stand [wr261204-y10.2]', () => {
  const absent = rowOf(DW_L60, 2);
  delete absent.arrival_stand_ms;
  const rows = [
    rowOf(DW_L60, 0, { arrival_stand_ms: 80 }),
    rowOf(DW_L60, 1, { arrival_stand_ms: null }),
    absent,
  ];
  const e = arrivalFor(record(rows, [DW_L60]), DW_L60);
  assert.deepEqual(e, { cell: DW_L60, n: 1, under_50: 0, median_ms: 80 });
});

test("of a walk walked twice the higher attempt's arrival stand is the one counted [wr261204-y10.2]", () => {
  for (const order of [
    [2, 1],
    [1, 2],
  ]) {
    const value = { 1: 10, 2: 90 };
    const rows = order.map((attempt) =>
      rowOf(DW_L60, 0, { attempt, arrival_stand_ms: value[attempt] }),
    );
    const e = arrivalFor(record(rows, [DW_L60]), DW_L60);
    assert.deepEqual(e, { cell: DW_L60, n: 1, under_50: 0, median_ms: 90 }, `order ${order}`);
  }
});

test('a scheduled door-walk cell with no rows has n 0, under_50 0 and a null median [wr261204-y10.2]', () => {
  const out = record(arrivals(DW_L60, [10]), [DW_L60, DW_C100_30]);
  assert.deepEqual(arrivalFor(out, DW_C100_30), {
    cell: DW_C100_30,
    n: 0,
    under_50: 0,
    median_ms: null,
  });
});

// ---------- flagged ----------

test('flagged has exactly the eight measures as keys, in order, all 0 on a night with every value [wr261204-y10.1]', () => {
  const out = record(mixedRows(), MIXED_CELLS);
  assert.deepEqual(Object.keys(out.flagged), MEASURES);
  assert.deepEqual(
    Object.values(out.flagged),
    MEASURES.map(() => 0),
  );
});

test('flagged counts the walks whose measure applies with a null value [wr261204-y10.1]', () => {
  const rows = [
    rowOf(PRESS_L60, 0, { c_first_px: true, first_px_ms: null }),
    rowOf(PRESS_L60, 1, { c_first_px: true, first_px_ms: 120 }),
    rowOf(PRESS_C100, 0, { c_first_px: true, first_px_ms: null }),
    // Not counted for the first pixel: the measure does not apply.
    rowOf(PRESS_C100, 1, { c_first_px: false, first_px_ms: null }),
    rowOf(TURN_L60, 0, { c_standstill: true, excess_50: null }),
  ];
  const out = record(rows, [PRESS_L60, PRESS_C100, TURN_L60]);
  assert.deepEqual(out.flagged, {
    excess_stand: 1,
    first_px_ms: 2,
    recoils_3px: 0,
    compressed_share: 0,
    off_tile: 0,
    lead_outside: 0,
    withdraw_px: 0,
    withdraw_start_ms: 0,
  });
});

test('a flagged walk of an unscheduled cell is not counted [wr261204-y10.1]', () => {
  const rows = [
    rowOf(PRESS_L60, 0, { c_first_px: true, first_px_ms: 120 }),
    rowOf(PRESS_C150, 0, { c_first_px: true, first_px_ms: null }),
  ];
  assert.equal(record(rows, [PRESS_L60]).flagged.first_px_ms, 0);
  assert.equal(record(rows, [PRESS_L60, PRESS_C150]).flagged.first_px_ms, 1);
});

// ---------- missing ----------

test("missing lists the scheduled cells with no walk record, in the cells' order [wr261204-y10.1]", () => {
  const cells = [PRESS_C100, TURN_L60, DW_L60, PRESS_L60];
  const rows = [
    rowOf(TURN_L60, 0),
    // A cell whose only row is a warm-up has no walk record.
    rowOf(PRESS_L60, 0, { warmup: true }),
  ];
  assert.deepEqual(record(rows, cells).missing, [PRESS_C100, DW_L60, PRESS_L60]);
});

test('missing is empty when every scheduled cell has a walk record [wr261204-y10.1]', () => {
  assert.deepEqual(record(mixedRows(), MIXED_CELLS.slice(0, 3)).missing, []);
});

// ---------- against ----------

test('against is null when no earlier night is given [wr261204-y10.1]', () => {
  assert.equal(record(mixedRows(), MIXED_CELLS).against, null);
  assert.equal(record(mixedRows(), MIXED_CELLS, null).against, null);
});

test("against holds the earlier night's own record figures [wr261204-y10.1]", () => {
  const rows = mixedRows();
  const earlier = mixedRows(1).filter((r) => !(r.row_key === 'press' && r.walk_k === 1));
  const out = record(rows, MIXED_CELLS, { rows: earlier });
  assert.deepEqual(Object.keys(out.against).sort(), [
    'arrival_stand',
    'bounds',
    'comparisons',
    'flagged',
    'missing',
    'per_cell',
    'per_cell_paired',
  ]);
  const own = record(earlier, MIXED_CELLS);
  for (const key of ['bounds', 'per_cell', 'arrival_stand', 'flagged', 'missing']) {
    assert.deepEqual(out.against[key], own[key], key);
  }
  assert.deepEqual(out.against.bounds, boundChecks(toWalkRecords(earlier), MIXED_CELLS));
  // The two nights differ, so the earlier night's figures are not the current night's.
  assert.notDeepEqual(out.against.per_cell, out.per_cell);
  assert.notDeepEqual(out.against.arrival_stand, out.arrival_stand);
});

test("against's comparisons and per_cell_paired are compareNights of the two nights with the seed [wr261204-y10.1]", () => {
  const rows = mixedRows();
  const earlier = mixedRows(1);
  const want = compareNights(toWalkRecords(rows), toWalkRecords(earlier), MIXED_CELLS, {
    seed: SEED,
  });
  const out = record(rows, MIXED_CELLS, { rows: earlier });
  assert.deepEqual(out.against.comparisons, want.comparisons);
  assert.deepEqual(out.against.per_cell_paired, want.per_cell);
});

test('a different seed gives a different interval where the pairs differ [wr261204-y10.1]', () => {
  const cells = [PRESS_L60];
  const rows = Array.from({ length: 20 }, (_, k) =>
    rowOf(PRESS_L60, k, { c_first_px: true, first_px_ms: 50 + ((k * k * 1.37) % 17.3) }),
  );
  const earlier = rows.map((r) => ({ ...r, first_px_ms: 60 }));
  const interval = (seed) => {
    const out = nightRecord({ rows, cells, seed, against: { rows: earlier } });
    const want = compareNights(toWalkRecords(rows), toWalkRecords(earlier), cells, { seed });
    assert.deepEqual(out.against.comparisons, want.comparisons, `seed ${seed}`);
    const c = out.against.comparisons.find((x) => x.measure === 'first_px_ms');
    assert.equal(c.n_pairs, 20);
    return c.interval;
  };
  assert.notDeepEqual(interval('seed-a'), interval('seed-b'));
});

test('a night against itself differs nowhere [wr261204-y10.1]', () => {
  const rows = mixedRows();
  const out = record(rows, MIXED_CELLS, { rows: mixedRows() });
  assert.ok(out.against.per_cell_paired.length > 0);
  for (const e of out.against.per_cell_paired) {
    const label = `${cellKey(e.cell)} ${e.measure}`;
    assert.equal(e.differing, 0, label);
    assert.equal(e.only_current, 0, label);
    assert.equal(e.only_baseline, 0, label);
  }
});

test('a pair that is not the same walk in the two nights is refused [wr261204-y10.1]', () => {
  const rows = mixedRows();
  const other = mixedRows().map((r) =>
    r.row_key === 'turn' && r.walk_k === 1 ? { ...r, seed: 999 } : r,
  );
  assert.doesNotThrow(() => record(rows, MIXED_CELLS, { rows: mixedRows() }));
  assert.throws(() => record(rows, MIXED_CELLS, { rows: other }), /k1/);
});

// ---------- the recorded night ----------

const FIXTURE = JSON.parse(
  readFileSync(new URL('./night-excerpt.fixture.json', import.meta.url), 'utf8'),
);
const RECORDED = FIXTURE.walks.map((w) => w.row);
const RESCORED = FIXTURE.walks.map((w) => rescoreRow(w.row, w.line));
const RECORDED_CELLS = [
  ...new Map(
    RECORDED.map((r) => {
      const c = cell(r.row_key, r.link, r.rate_hz);
      return [cellKey(c), c];
    }),
  ).values(),
];
const DOOR_WALK_CELLS = RECORDED_CELLS.filter((c) => c.row_key === 'door-walk');
const RECOUNTED_MEASURES = ['excess_stand', 'compressed_share'];

test("the recorded night against its re-scored self differs only in the door walk's excess and compressed share [wr261204-y10.1]", () => {
  assert.equal(RECORDED_CELLS.length, 16);
  const out = record(RECORDED, RECORDED_CELLS, { rows: RESCORED });
  for (const e of out.against.per_cell_paired) {
    if (e.cell.row_key === 'door-walk' && RECOUNTED_MEASURES.includes(e.measure)) continue;
    const label = `${cellKey(e.cell)} ${e.measure}`;
    assert.equal(e.differing, 0, label);
    assert.equal(e.only_current, 0, label);
    assert.equal(e.only_baseline, 0, label);
  }
  // The old count's compressed share (5 or 6 of 8) is not the new one's (0 or 1 of 2) anywhere.
  for (const c of DOOR_WALK_CELLS) {
    const found = out.against.per_cell_paired.filter(
      (e) => cellKey(e.cell) === cellKey(c) && e.measure === 'compressed_share',
    );
    assert.equal(found.length, 1, cellKey(c));
    assert.equal(found[0].differing, 1, cellKey(c));
  }
});

test('the re-scored night has an arrival stand on each of the twelve door walks; the recorded rows have none [wr261204-y10.2]', () => {
  assert.equal(DOOR_WALK_CELLS.length, 12);
  const out = record(RECORDED, RECORDED_CELLS, { rows: RESCORED });
  assert.deepEqual(
    out.against.arrival_stand.map((e) => [cellKey(e.cell), e.n]),
    DOOR_WALK_CELLS.map((c) => [cellKey(c), 1]),
  );
  assert.deepEqual(
    out.arrival_stand.map((e) => [cellKey(e.cell), e.n, e.median_ms]),
    DOOR_WALK_CELLS.map((c) => [cellKey(c), 0, null]),
  );
});
