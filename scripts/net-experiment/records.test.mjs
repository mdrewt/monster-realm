// records.mjs: the night's rows as the walk records the bound checks and the paired comparison read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { toWalkRecords } from './records.mjs';
import { ROW_SCHEMA } from './rows.mjs';
import { boundChecks, compareNights, MEASURES } from './verdict.mjs';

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
const RECORD_KEYS = ['cell', 'cluster', 'measures', 'pair', 'walk'];
const NOT_APPLIED = { applies: false, value: null };
const SAMPLE = { string: 'x', integer: 3, number: 2.5, boolean: false, json: [1, 2] };
/** The row columns a walk's identity is made of, in the identity's order. */
const WALK_FIELDS = [
  'seed',
  'trace_sha256_up',
  'trace_sha256_down',
  'cls',
  'planned_steps',
  'start_facing',
  'key_phases',
  'release_phase',
];
const walkOf = (row) => JSON.stringify(WALK_FIELDS.map((f) => row[f]));

/**
 * A counted, on-plan row of every schema column: a turn walk on the local link at 60 Hz,
 * counted for nothing, with every measure source null and no straight move.
 */
const walkRow = (over = {}) => ({
  ...Object.fromEntries(ROW_SCHEMA.map((c) => [c.name, SAMPLE[c.type]])),
  build_sha: 'head',
  row_key: 'turn',
  link: 'local',
  rate_hz: 60,
  walk_k: 0,
  seed: 11,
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
  walker: null,
  ...over,
});
/** The one measure of the one record of a row. */
const measureOf = (over, name) => {
  const records = toWalkRecords([walkRow(over)]);
  assert.equal(records.length, 1);
  return records[0].measures[name];
};

// ---------- the record's shape ----------

test('a record has exactly cell, pair, cluster, walk and measures, read from its row [wr261204-y10.1]', () => {
  const row = walkRow({
    row_key: 'press',
    link: 'c150',
    rate_hz: 30,
    walk_k: 7,
    seed: 4242,
    trace_sha256_up: 'up-sha',
    trace_sha256_down: null,
    cls: 'protocol',
    planned_steps: 1,
    start_facing: 'East',
    key_phases: [0.25, 0.5],
    release_phase: 0.75,
  });
  const [rec] = toWalkRecords([row]);
  assert.deepEqual(Object.keys(rec).sort(), RECORD_KEYS);
  assert.deepEqual(rec.cell, { row_key: 'press', link: 'c150', rate_hz: 30 });
  assert.equal(rec.pair, 'k7');
  assert.equal(rec.cluster, 'k7');
  assert.equal(
    rec.walk,
    JSON.stringify([4242, 'up-sha', null, 'protocol', 1, 'East', [0.25, 0.5], 0.75]),
  );
});

test("a record's walk changes with each identity column and with no other column [wr261204-y10.1]", () => {
  const base = walkRow({ key_phases: [0.1, 0.2], release_phase: 0.3, trace_sha256_up: 'a' });
  const [rec] = toWalkRecords([base]);
  const changed = {
    seed: 12,
    trace_sha256_up: 'b',
    trace_sha256_down: 'c',
    cls: 'bump',
    planned_steps: 9,
    start_facing: 'West',
    key_phases: [0.1, 0.25],
    release_phase: 0.35,
  };
  for (const [field, value] of Object.entries(changed)) {
    const [other] = toWalkRecords([{ ...base, [field]: value }]);
    assert.notEqual(other.walk, rec.walk, field);
    assert.equal(other.walk, walkOf({ ...base, [field]: value }), field);
  }
  for (const [field, value] of Object.entries({
    attempt: 4,
    off_tile: 1,
    build_sha: 'other',
    cell: 'another.cell',
    arm: 'O',
  })) {
    const [same] = toWalkRecords([{ ...base, [field]: value }]);
    assert.equal(same.walk, rec.walk, field);
  }
});

test("an older night's arm column is ignored: the record is the one the row gives without it [wr261204-y10.1]", () => {
  const row = walkRow({ c_standstill: true, excess_50: 1 });
  for (const arm of ['O', 'W1', 'W2']) {
    assert.deepEqual(toWalkRecords([{ ...row, arm }]), toWalkRecords([row]), arm);
  }
});

test("a record's measures are exactly verdict's eight, each an applies flag and a value [wr261204-z1b.1]", () => {
  assert.deepEqual([...MEASURES].sort(), [...MEASURE_NAMES].sort());
  const [rec] = toWalkRecords([walkRow({ c_standstill: true, excess_50: 1, off_tile: 2 })]);
  assert.deepEqual(Object.keys(rec.measures).sort(), [...MEASURE_NAMES].sort());
  assert.equal(Object.keys(rec.measures).length, 8);
  for (const [name, m] of Object.entries(rec.measures)) {
    assert.deepEqual(Object.keys(m).sort(), ['applies', 'value'], name);
    assert.equal(typeof m.applies, 'boolean', name);
    assert.ok(m.value === null || typeof m.value === 'number', name);
  }
});

test('each counted row gives one record [wr261204-y10.1]', () => {
  const rows = [
    walkRow({ walk_k: 2 }),
    walkRow({ walk_k: 0, row_key: 'press' }),
    walkRow({ walk_k: 1 }),
  ];
  assert.deepEqual(
    toWalkRecords(rows)
      .map((r) => `${r.cell.row_key}.${r.pair}`)
      .sort(),
    ['press.k0', 'turn.k1', 'turn.k2'],
  );
});

// ---------- rows left out and duplicates ----------

test('a warm-up row and an off-plan row give no record; the same rows counted and on plan do [wr261204-z1b.1]', () => {
  const rows = [
    walkRow({ walk_k: -1, warmup: true }),
    walkRow({ walk_k: 3, off_plan: true }),
    walkRow({ walk_k: 4 }),
  ];
  assert.deepEqual(
    toWalkRecords(rows).map((r) => r.pair),
    ['k4'],
  );
  const control = [walkRow({ walk_k: -1 }), walkRow({ walk_k: 3 }), walkRow({ walk_k: 4 })];
  assert.deepEqual(
    toWalkRecords(control).map((r) => r.pair),
    ['k-1', 'k3', 'k4'],
  );
});

test('two rows of one row, link, rate and walk with the same attempt throw an error naming them [wr261204-y10.1]', () => {
  const dup = { row_key: 'stall:held25', link: 'c150', rate_hz: 30, walk_k: 7, attempt: 2 };
  assert.throws(
    () => toWalkRecords([walkRow(dup), walkRow({ ...dup, seed: 12 })]),
    (err) =>
      err instanceof Error &&
      err.message.includes('stall:held25') &&
      err.message.includes('c150') &&
      err.message.includes('30') &&
      err.message.includes('7'),
  );
});

test("two rows of one walk differing only in an older night's arm are duplicates [wr261204-y10.1]", () => {
  const dup = { row_key: 'turn', walk_k: 4, attempt: 1 };
  assert.throws(
    () => toWalkRecords([walkRow({ ...dup, arm: 'O' }), walkRow({ ...dup, arm: 'W2' })]),
    (err) => err instanceof Error && err.message.includes('turn'),
  );
});

test("the row with the higher attempt is the walk's record, in either order [wr261204-y10.1]", () => {
  const first = walkRow({ walk_k: 5, attempt: 1, c_standstill: true, excess_50: 3 });
  const second = walkRow({ walk_k: 5, attempt: 2, c_standstill: true, excess_50: 0 });
  for (const rows of [
    [first, second],
    [second, first],
  ]) {
    const records = toWalkRecords(rows);
    assert.equal(records.length, 1);
    assert.equal(records[0].pair, 'k5');
    assert.deepEqual(records[0].measures.excess_stand, { applies: true, value: 0 });
  }
  const third = walkRow({ walk_k: 5, attempt: 3, c_standstill: true, excess_50: 2 });
  assert.deepEqual(toWalkRecords([second, third, first])[0].measures.excess_stand, {
    applies: true,
    value: 2,
  });
});

test('a repeated attempt throws wherever it comes: attempt 1, 2, 1 as attempt 1, 1 [wr261204-y10.1]', () => {
  const key = { row_key: 'stall:held25', link: 'c150', rate_hz: 30, walk_k: 7 };
  const one = walkRow({ ...key, attempt: 1, c_standstill: true, excess_50: 3 });
  const two = walkRow({ ...key, attempt: 2, c_standstill: true, excess_50: 0 });
  const naming = (err) =>
    err instanceof Error &&
    err.message.includes('stall:held25') &&
    err.message.includes('c150') &&
    err.message.includes('30') &&
    err.message.includes('7');
  assert.throws(() => toWalkRecords([one, two, { ...one, excess_50: 4 }]), naming, '1, 2, 1');
  assert.throws(() => toWalkRecords([one, { ...one, excess_50: 4 }]), naming, '1, 1');
  // Positive controls: 1, 2 and 2, 1 give the attempt-2 row's record.
  const want = toWalkRecords([two]);
  assert.deepEqual(toWalkRecords([one, two]), want, '1, 2');
  assert.deepEqual(toWalkRecords([two, one]), want, '2, 1');
});

test("a crowd walker's row with the higher attempt is its record; the same attempt twice throws [wr261204-y10.1]", () => {
  const crowd = (over) =>
    walkRow({ row_key: 'crowd:1', walker: 'w4', walk_k: 3, c_standstill: true, ...over });
  const records = toWalkRecords([
    crowd({ attempt: 2, excess_50: 1 }),
    crowd({ attempt: 1, excess_50: 5 }),
    crowd({ attempt: 1, walker: 'w5', excess_50: 4 }),
  ]);
  assert.deepEqual(records.map((r) => [r.pair, r.measures.excess_stand.value]).sort(), [
    ['k3.w4', 1],
    ['k3.w5', 4],
  ]);
  assert.throws(
    () => toWalkRecords([crowd({ attempt: 2 }), crowd({ attempt: 2, seed: 12 })]),
    (err) => err instanceof Error && err.message.includes('crowd:1'),
  );
});

test('two warm-up rows or two off-plan rows with the same key are left out without a throw [wr261204-y10.1]', () => {
  const dup = { row_key: 'stall:held25', walk_k: 7 };
  const counted = walkRow({ ...dup, walk_k: 8 });
  const warm = [walkRow({ ...dup, warmup: true }), walkRow({ ...dup, warmup: true, seed: 12 })];
  assert.deepEqual(
    toWalkRecords([...warm, counted]).map((r) => r.pair),
    ['k8'],
  );
  const off = [walkRow({ ...dup, off_plan: true }), walkRow({ ...dup, off_plan: true, seed: 12 })];
  assert.deepEqual(
    toWalkRecords([...off, counted]).map((r) => r.pair),
    ['k8'],
  );
});

test('rows differing in any one of row, link, rate or walk are not duplicates [wr261204-y10.1]', () => {
  const base = { row_key: 'turn', link: 'c100', rate_hz: 60, walk_k: 7 };
  for (const other of [{ row_key: 'press' }, { link: 'c150' }, { rate_hz: 30 }, { walk_k: 8 }]) {
    const rows = [walkRow(base), walkRow({ ...base, ...other })];
    assert.equal(toWalkRecords(rows).length, 2, JSON.stringify(other));
  }
});

// ---------- the measures ----------

test('excess_stand applies when the walk counts for stand-stills and is its excess_50 [wr261204-z1b.1]', () => {
  assert.deepEqual(measureOf({ c_standstill: true, excess_50: 2 }, 'excess_stand'), {
    applies: true,
    value: 2,
  });
  assert.deepEqual(measureOf({ c_standstill: false, excess_50: 2 }, 'excess_stand'), NOT_APPLIED);
  assert.deepEqual(measureOf({ c_standstill: true, excess_50: null }, 'excess_stand'), {
    applies: true,
    value: null,
  });
});

test('first_px_ms applies when the walk counts for the first pixel and is its first_px_ms [wr261204-z1b.1]', () => {
  assert.deepEqual(measureOf({ c_first_px: true, first_px_ms: 87.5 }, 'first_px_ms'), {
    applies: true,
    value: 87.5,
  });
  assert.deepEqual(measureOf({ c_first_px: false, first_px_ms: 87.5 }, 'first_px_ms'), NOT_APPLIED);
  assert.deepEqual(measureOf({ c_first_px: true, first_px_ms: null }, 'first_px_ms'), {
    applies: true,
    value: null,
  });
});

test('recoils_3px over a stop and one turn with one stop recoil is 50 per 100 [wr261204-z1b.1]', () => {
  const row = {
    c_stop: true,
    c_turns: true,
    c_interior: false,
    stop_recoil_runs_3px: 1,
    turn_recoils_3px: 0,
    turns: 1,
  };
  assert.deepEqual(measureOf(row, 'recoils_3px'), { applies: true, value: 50 });
});

test('recoils_3px sums every counted term: 0 + 1 + 2 recoils over 1 + 3 + 1 places is 60 [wr261204-z1b.1]', () => {
  const row = {
    c_stop: true,
    c_turns: true,
    c_interior: true,
    stop_recoil_runs_3px: 0,
    turn_recoils_3px: 1,
    turns: 3,
    interior_recoils_3px: 2,
    interior_stops: 1,
  };
  assert.deepEqual(measureOf(row, 'recoils_3px'), { applies: true, value: 60 });
});

test('recoils_3px applies on any one of its flags alone [wr261204-z1b.1]', () => {
  const values = {
    stop_recoil_runs_3px: 1,
    turn_recoils_3px: 1,
    turns: 4,
    interior_recoils_3px: 1,
    interior_stops: 1,
  };
  const only = (flag) => ({
    c_stop: false,
    c_turns: false,
    c_interior: false,
    ...values,
    [flag]: true,
  });
  assert.deepEqual(measureOf(only('c_stop'), 'recoils_3px'), { applies: true, value: 100 });
  assert.deepEqual(measureOf(only('c_turns'), 'recoils_3px'), { applies: true, value: 25 });
  assert.deepEqual(measureOf(only('c_interior'), 'recoils_3px'), { applies: true, value: 100 });
  assert.deepEqual(
    measureOf({ c_stop: false, c_turns: false, c_interior: false, ...values }, 'recoils_3px'),
    NOT_APPLIED,
  );
});

test("recoils_3px drops a false flag's terms, null or not, and is null when a counted term is null [wr261204-z1b.1]", () => {
  const dropped = {
    c_stop: true,
    c_turns: false,
    c_interior: false,
    stop_recoil_runs_3px: 1,
    turn_recoils_3px: 5,
    turns: 3,
    interior_recoils_3px: null,
    interior_stops: null,
  };
  assert.deepEqual(measureOf(dropped, 'recoils_3px'), { applies: true, value: 100 });
  const counted = { ...dropped, c_turns: true, turn_recoils_3px: null };
  assert.deepEqual(measureOf(counted, 'recoils_3px'), { applies: true, value: null });
  const countedTurns = { ...dropped, c_turns: true, turns: null };
  assert.deepEqual(measureOf(countedTurns, 'recoils_3px'), { applies: true, value: null });
});

test('recoils_3px does not apply when its counted places sum to 0, and does at 1 [wr261204-z1b.1]', () => {
  const turnsOnly = {
    c_stop: false,
    c_turns: true,
    c_interior: false,
    turn_recoils_3px: 0,
    turns: 0,
  };
  assert.deepEqual(measureOf(turnsOnly, 'recoils_3px'), NOT_APPLIED);
  const interiorOnly = {
    c_stop: false,
    c_turns: false,
    c_interior: true,
    interior_recoils_3px: 0,
    interior_stops: 0,
  };
  assert.deepEqual(measureOf(interiorOnly, 'recoils_3px'), NOT_APPLIED);
  assert.deepEqual(measureOf({ ...turnsOnly, turns: 1 }, 'recoils_3px'), {
    applies: true,
    value: 0,
  });
});

test('compressed_share is flagged when a non-stall row has straight_moves null [wr261204-z1b.1]', () => {
  assert.deepEqual(measureOf({ straight_moves: null, compressed_moves: 0 }, 'compressed_share'), {
    applies: true,
    value: null,
  });
  assert.deepEqual(
    measureOf(
      { row_key: 'stall:held1', straight_moves: null, compressed_moves: 0 },
      'compressed_share',
    ),
    NOT_APPLIED,
  );
});

test('withdraw_start_ms is flagged on a stall row whose withdraw_px is null [wr261204-z1b.1]', () => {
  assert.deepEqual(
    measureOf(
      { row_key: 'stall:held25', withdraw_px: null, withdraw_start_ms: 1200 },
      'withdraw_start_ms',
    ),
    { applies: true, value: null },
  );
  assert.deepEqual(
    measureOf({ row_key: 'turn', withdraw_px: null, withdraw_start_ms: 1200 }, 'withdraw_start_ms'),
    NOT_APPLIED,
  );
});

test('compressed_share is compressed over straight moves when there is one, outside the stalls [wr261204-z1b.1]', () => {
  assert.deepEqual(measureOf({ straight_moves: 16, compressed_moves: 2 }, 'compressed_share'), {
    applies: true,
    value: 0.125,
  });
  assert.deepEqual(measureOf({ straight_moves: 1, compressed_moves: 0 }, 'compressed_share'), {
    applies: true,
    value: 0,
  });
  assert.deepEqual(
    measureOf({ straight_moves: 0, compressed_moves: 0 }, 'compressed_share'),
    NOT_APPLIED,
  );
  assert.deepEqual(
    measureOf(
      { row_key: 'stall:held1', straight_moves: 16, compressed_moves: 2 },
      'compressed_share',
    ),
    NOT_APPLIED,
  );
});

test("off_tile always applies and is the row's off_tile [wr261204-z1b.1]", () => {
  assert.deepEqual(measureOf({ off_tile: 3 }, 'off_tile'), { applies: true, value: 3 });
  assert.deepEqual(measureOf({ off_tile: 0, row_key: 'press' }, 'off_tile'), {
    applies: true,
    value: 0,
  });
  assert.deepEqual(measureOf({ off_tile: 1, row_key: 'stall:rel1' }, 'off_tile'), {
    applies: true,
    value: 1,
  });
  assert.deepEqual(measureOf({ off_tile: null }, 'off_tile'), { applies: true, value: null });
});

test('lead_outside applies on none of these rows [wr261204-z1b.1]', () => {
  for (const row_key of ['press', 'turn', 'switch', 'stall:held1']) {
    assert.deepEqual(measureOf({ row_key, withdraw_px: 0 }, 'lead_outside'), NOT_APPLIED, row_key);
  }
});

test("withdraw_px applies on a stall row only and is the row's withdraw_px [wr261204-z1b.1]", () => {
  assert.deepEqual(measureOf({ row_key: 'stall:held25', withdraw_px: 5 }, 'withdraw_px'), {
    applies: true,
    value: 5,
  });
  assert.deepEqual(measureOf({ row_key: 'turn', withdraw_px: 5 }, 'withdraw_px'), NOT_APPLIED);
  assert.deepEqual(measureOf({ row_key: 'stall:lostrel', withdraw_px: null }, 'withdraw_px'), {
    applies: true,
    value: null,
  });
});

test('withdraw_start_ms applies on a stall row whose withdrawal is 3 px or more, not 2 [wr261204-z1b.1]', () => {
  const stall = { row_key: 'stall:held25', withdraw_start_ms: 1200 };
  assert.deepEqual(measureOf({ ...stall, withdraw_px: 3 }, 'withdraw_start_ms'), {
    applies: true,
    value: 1200,
  });
  assert.deepEqual(measureOf({ ...stall, withdraw_px: 2 }, 'withdraw_start_ms'), NOT_APPLIED);
  assert.deepEqual(
    measureOf({ ...stall, row_key: 'turn', withdraw_px: 5 }, 'withdraw_start_ms'),
    NOT_APPLIED,
  );
  assert.deepEqual(
    measureOf({ ...stall, withdraw_px: 3, withdraw_start_ms: null }, 'withdraw_start_ms'),
    {
      applies: true,
      value: null,
    },
  );
});

// ---------- end to end ----------

test("two nights' rows over a few cells become records the bound checks and the comparison read [wr261204-y10.1]", () => {
  const cells = [
    { row_key: 'turn', link: 'u40-120', rate_hz: 60 },
    { row_key: 'press', link: 'local', rate_hz: 30 },
    { row_key: 'stall:held1', link: 'local', rate_hz: 60 },
  ];
  /** One night's rows: a warm-up and four counted walks a cell, `excess` in each. */
  const night = (excess) => {
    const rows = [];
    for (const c of cells) {
      rows.push(walkRow({ ...c, walk_k: -1, warmup: true }));
      for (let k = 0; k < 4; k += 1) {
        rows.push(
          walkRow({
            ...c,
            walk_k: k,
            seed: 500 + k,
            c_first_px: c.row_key === 'press',
            first_px_ms: 60 + k,
            c_stop: true,
            stop_recoil_runs_3px: 0,
            c_standstill: c.row_key !== 'press',
            excess_50: excess,
            straight_moves: 8,
            compressed_moves: 0,
            withdraw_px: k,
            withdraw_start_ms: 400,
          }),
        );
      }
    }
    return toWalkRecords(rows);
  };
  const current = night(0);
  assert.equal(current.length, 12);
  const held1 = (check) =>
    boundChecks(current, cells).find((b) => b.check === check && b.cell.row_key === 'stall:held1');
  assert.deepEqual([held1('B2').n, held1('B2').value], [4, 0]);
  // withdraw_px 0, 1, 2, 3: one walk withdrew 3 px or more.
  assert.deepEqual([held1('B3').n, held1('B3').value, held1('B3').met], [4, 1, false]);
  const out = compareNights(current, night(1), cells, { seed: 7 });
  const excess = (pool) =>
    out.comparisons.find(
      (c) => c.measure === 'excess_stand' && c.pool === pool && c.rate_hz === 60,
    );
  assert.deepEqual([excess('uneven').n_pairs, excess('uneven').diff], [4, -1]);
  assert.deepEqual([excess('even').n_pairs, excess('even').diff], [4, -1]);
});

// ---------- the door, encounter and burst rows ----------

/** A counted row with no effect acted and no encounter label unless `over` sets them. */
const effectRow = (over = {}) =>
  walkRow({ effect_kind: null, encounter_kind: null, effect_lead_ms: null, ...over });
const APPLIES = (value) => ({ applies: true, value });

test('lead_outside on a door walk is 0 for a lead from -60 to 150 ms and 1 outside [wr261204-z1c.1]', () => {
  const cases = [
    [-61, 1],
    [-60.5, 1],
    [-60, 0],
    [0, 0],
    [150, 0],
    [150.5, 1],
    [151, 1],
    [900, 1],
  ];
  for (const [lead, want] of cases) {
    const row = { row_key: 'door-walk', effect_kind: 'warp', effect_lead_ms: lead };
    assert.deepEqual(measureOf(effectRow(row), 'lead_outside'), APPLIES(want), String(lead));
  }
});

test('lead_outside applies on door: and encounter: rows when effect_kind is set [wr261204-z1c.1]', () => {
  const rows = [
    { row_key: 'door:after2', effect_kind: 'warp' },
    { row_key: 'door:turn', effect_kind: 'warp' },
    { row_key: 'encounter:after1', effect_kind: 'encounter', encounter_kind: 'after1' },
  ];
  for (const r of rows) {
    assert.deepEqual(
      measureOf(effectRow({ ...r, effect_lead_ms: 151 }), 'lead_outside'),
      APPLIES(1),
      r.row_key,
    );
    assert.deepEqual(
      measureOf(effectRow({ ...r, effect_lead_ms: 150 }), 'lead_outside'),
      APPLIES(0),
      r.row_key,
    );
  }
});

test('lead_outside does not apply on a door row when no effect acted [wr261204-z1c.1]', () => {
  for (const row_key of ['door-walk', 'door:after2']) {
    const quiet = effectRow({ row_key, effect_kind: null, effect_lead_ms: 400 });
    assert.deepEqual(measureOf(quiet, 'lead_outside'), NOT_APPLIED, row_key);
    const acted = { ...quiet, effect_kind: 'warp' };
    assert.deepEqual(measureOf(acted, 'lead_outside'), APPLIES(1), `${row_key} acted`);
  }
});

test('lead_outside applies on an encounter row labelled with a battle though effect_kind is null [wr261204-z1c.1]', () => {
  for (const label of ['after3', 'other', 'stall25']) {
    const row = effectRow({
      row_key: 'encounter:after3',
      encounter_kind: label,
      effect_kind: null,
      effect_lead_ms: -100,
    });
    assert.deepEqual(measureOf(row, 'lead_outside'), APPLIES(1), label);
  }
  const unlabelled = effectRow({ row_key: 'encounter:after3', effect_lead_ms: -100 });
  assert.deepEqual(measureOf(unlabelled, 'lead_outside'), NOT_APPLIED);
});

test('lead_outside applies with value null when the effect acted and its lead is null [wr261204-z1c.1]', () => {
  const door = effectRow({ row_key: 'door:after1', effect_kind: 'warp', effect_lead_ms: null });
  assert.deepEqual(measureOf(door, 'lead_outside'), APPLIES(null));
  const encounter = effectRow({ row_key: 'encounter:turn', encounter_kind: 'turn' });
  assert.deepEqual(measureOf(encounter, 'lead_outside'), APPLIES(null));
});

test('lead_outside does not apply on press, turn, switch, stall, tap or x2.3 rows with an effect [wr261204-z1c.1]', () => {
  for (const row_key of ['press', 'turn', 'switch', 'stall:held1', 'tap', 'x2.3']) {
    const row = effectRow({ row_key, effect_kind: 'warp', effect_lead_ms: 500 });
    assert.deepEqual(measureOf(row, 'lead_outside'), NOT_APPLIED, row_key);
  }
});

/** A burst row counted for everything, with every measure source set. */
const burstRow = (over) =>
  effectRow({
    c_first_px: true,
    c_stop: true,
    c_standstill: true,
    c_turns: true,
    c_interior: true,
    first_px_ms: 70,
    excess_50: 1,
    stop_recoil_runs_3px: 1,
    turn_recoils_3px: 1,
    turns: 1,
    interior_recoils_3px: 0,
    interior_stops: 1,
    straight_moves: 8,
    compressed_moves: 2,
    off_tile: 1,
    withdraw_px: 5,
    withdraw_start_ms: 300,
    ...over,
  });

test('a burst row carries lead_outside alone, off_tile included in what does not apply [wr261204-z1c.1]', () => {
  const rows = [
    burstRow({ row_key: 'door:burst', effect_kind: 'warp', effect_lead_ms: 200 }),
    burstRow({
      row_key: 'encounter:burst',
      encounter_kind: 'burst',
      effect_kind: 'encounter',
      effect_lead_ms: 200,
    }),
  ];
  for (const row of rows) {
    const [rec] = toWalkRecords([row]);
    for (const name of MEASURE_NAMES.filter((n) => n !== 'lead_outside')) {
      assert.deepEqual(rec.measures[name], NOT_APPLIED, `${row.row_key} ${name}`);
    }
    assert.deepEqual(rec.measures.lead_outside, APPLIES(1), row.row_key);
  }
});

test('a burst row inside the lead window is 0; the same row not a burst has its other measures [wr261204-z1c.1]', () => {
  const burst = burstRow({ row_key: 'door:burst', effect_kind: 'warp', effect_lead_ms: 20 });
  assert.deepEqual(toWalkRecords([burst])[0].measures.lead_outside, APPLIES(0));
  const [rec] = toWalkRecords([{ ...burst, row_key: 'door:after2' }]);
  assert.deepEqual(rec.measures.off_tile, APPLIES(1));
  assert.deepEqual(rec.measures.excess_stand, APPLIES(1));
  assert.deepEqual(rec.measures.first_px_ms, APPLIES(70));
  // door:after2 bears a stall; door:ends does not.
  assert.deepEqual(rec.measures.compressed_share, NOT_APPLIED);
  assert.deepEqual(rec.measures.lead_outside, APPLIES(0));
  const [ends] = toWalkRecords([{ ...burst, row_key: 'door:ends' }]);
  assert.deepEqual(ends.measures.compressed_share, APPLIES(0.25));
  assert.deepEqual(ends.measures.off_tile, APPLIES(1));
});

test("an encounter row with no battle has no lead_outside and the rest of its kind's measures [wr261204-z1c.2]", () => {
  const over = {
    row_key: 'encounter:after2',
    encounter_kind: 'none',
    effect_kind: null,
    effect_lead_ms: 500,
    c_standstill: true,
    excess_50: 2,
    c_stop: true,
    stop_recoil_runs_3px: 1,
    straight_moves: 16,
    compressed_moves: 2,
    off_tile: 0,
  };
  const [rec] = toWalkRecords([effectRow(over)]);
  assert.deepEqual(rec.measures, {
    excess_stand: APPLIES(2),
    first_px_ms: NOT_APPLIED,
    recoils_3px: APPLIES(100),
    compressed_share: NOT_APPLIED,
    off_tile: APPLIES(0),
    lead_outside: NOT_APPLIED,
    withdraw_px: NOT_APPLIED,
    withdraw_start_ms: NOT_APPLIED,
  });
  const battle = effectRow({ ...over, encounter_kind: 'after2' });
  assert.deepEqual(toWalkRecords([battle])[0].measures.lead_outside, APPLIES(1));
});

test("an encounter row's cell is its row_key, whatever its encounter_kind label [wr261204-z1c.2]", () => {
  const rows = [
    effectRow({ row_key: 'encounter:after2', encounter_kind: 'after2', walk_k: 0 }),
    effectRow({ row_key: 'encounter:after2', encounter_kind: 'other', walk_k: 1 }),
  ];
  const records = toWalkRecords(rows);
  assert.equal(records.length, 2);
  for (const rec of records) {
    assert.deepEqual(rec.cell, { row_key: 'encounter:after2', link: 'local', rate_hz: 60 });
  }
});

test('two rows of one encounter kind and walk labelled differently are still duplicates [wr261204-z1c.2]', () => {
  const rows = [
    effectRow({ row_key: 'encounter:after2', encounter_kind: 'after2', walk_k: 3 }),
    effectRow({ row_key: 'encounter:after2', encounter_kind: 'other', walk_k: 3 }),
  ];
  assert.throws(
    () => toWalkRecords(rows),
    (err) => err instanceof Error && err.message.includes('encounter:after2'),
  );
});

test('compressed_share on the door-walk and door:ends rows follows the straight-move rule [wr261204-z1c.1]', () => {
  for (const row_key of ['door-walk', 'door:ends']) {
    const base = { row_key, effect_kind: 'warp', effect_lead_ms: 0 };
    assert.deepEqual(
      measureOf(
        effectRow({ ...base, straight_moves: 16, compressed_moves: 2 }),
        'compressed_share',
      ),
      APPLIES(0.125),
      row_key,
    );
    assert.deepEqual(
      measureOf(effectRow({ ...base, straight_moves: 0, compressed_moves: 0 }), 'compressed_share'),
      NOT_APPLIED,
      `${row_key} no straight move`,
    );
    assert.deepEqual(
      measureOf(
        effectRow({ ...base, straight_moves: null, compressed_moves: 0 }),
        'compressed_share',
      ),
      APPLIES(null),
      `${row_key} null`,
    );
  }
});

test('withdraw_px and withdraw_start_ms do not apply on a door or encounter kind with a stall [wr261204-z1c.1]', () => {
  for (const row_key of ['door:stall25', 'encounter:stall25', 'door-walk']) {
    const row = effectRow({
      row_key,
      effect_kind: 'warp',
      effect_lead_ms: 0,
      withdraw_px: 5,
      withdraw_start_ms: 300,
    });
    assert.deepEqual(measureOf(row, 'withdraw_px'), NOT_APPLIED, row_key);
    assert.deepEqual(measureOf(row, 'withdraw_start_ms'), NOT_APPLIED, row_key);
  }
});

test('a press row gives exactly the record it gives without the effect columns [wr261204-y10.1]', () => {
  const row = walkRow({
    row_key: 'press',
    effect_kind: 'warp',
    effect_lead_ms: 400,
    encounter_kind: null,
    c_first_px: true,
    first_px_ms: 72,
    c_stop: true,
    stop_recoil_runs_3px: 1,
    c_standstill: true,
    excess_50: 0,
    straight_moves: 4,
    compressed_moves: 1,
    off_tile: 0,
    withdraw_px: 6,
    withdraw_start_ms: 300,
  });
  assert.deepEqual(toWalkRecords([row]), [
    {
      cell: { row_key: 'press', link: 'local', rate_hz: 60 },
      pair: 'k0',
      cluster: 'k0',
      walk: walkOf(row),
      measures: {
        excess_stand: APPLIES(0),
        first_px_ms: APPLIES(72),
        recoils_3px: APPLIES(100),
        compressed_share: APPLIES(0.25),
        off_tile: APPLIES(0),
        lead_outside: NOT_APPLIED,
        withdraw_px: NOT_APPLIED,
        withdraw_start_ms: NOT_APPLIED,
      },
    },
  ]);
});

test('a turn row gives exactly the record it gives without the effect columns [wr261204-y10.1]', () => {
  const row = walkRow({
    row_key: 'turn',
    walk_k: 5,
    effect_kind: 'encounter',
    effect_lead_ms: -200,
    encounter_kind: null,
    c_stop: true,
    stop_recoil_runs_3px: 0,
    c_turns: true,
    turns: 3,
    turn_recoils_3px: 1,
    c_standstill: true,
    excess_50: 1,
    straight_moves: 8,
    compressed_moves: 2,
    off_tile: 1,
  });
  assert.deepEqual(toWalkRecords([row]), [
    {
      cell: { row_key: 'turn', link: 'local', rate_hz: 60 },
      pair: 'k5',
      cluster: 'k5',
      walk: walkOf(row),
      measures: {
        excess_stand: APPLIES(1),
        first_px_ms: NOT_APPLIED,
        recoils_3px: APPLIES(25),
        compressed_share: APPLIES(0.25),
        off_tile: APPLIES(1),
        lead_outside: NOT_APPLIED,
        withdraw_px: NOT_APPLIED,
        withdraw_start_ms: NOT_APPLIED,
      },
    },
  ]);
});

const STALL_BEARING_KINDS = ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25'];

test('compressed_share does not apply on a door or encounter kind with a stall, whatever its straight moves [wr261204-z1c.1]', () => {
  for (const family of ['door', 'encounter']) {
    for (const kind of STALL_BEARING_KINDS) {
      const row_key = `${family}:${kind}`;
      const base = {
        row_key,
        effect_kind: family === 'door' ? 'warp' : 'encounter',
        encounter_kind: family === 'encounter' ? kind : null,
        effect_lead_ms: 0,
      };
      for (const [straight_moves, compressed_moves] of [
        [16, 2],
        [1, 0],
        [0, 0],
        [null, 0],
      ]) {
        assert.deepEqual(
          measureOf(effectRow({ ...base, straight_moves, compressed_moves }), 'compressed_share'),
          NOT_APPLIED,
          `${row_key} ${straight_moves}`,
        );
      }
    }
  }
});

test('compressed_share on door:ends, door-walk, tap and x2.3 rows is compressed over straight moves [wr261204-z1c.1]', () => {
  for (const row_key of ['door:ends', 'door-walk', 'tap', 'x2.3']) {
    const base = { row_key, effect_kind: 'warp', effect_lead_ms: 0 };
    assert.deepEqual(
      measureOf(
        effectRow({ ...base, straight_moves: 16, compressed_moves: 2 }),
        'compressed_share',
      ),
      APPLIES(0.125),
      row_key,
    );
    assert.deepEqual(
      measureOf(effectRow({ ...base, straight_moves: 1, compressed_moves: 1 }), 'compressed_share'),
      APPLIES(1),
      `${row_key} one move`,
    );
    assert.deepEqual(
      measureOf(effectRow({ ...base, straight_moves: 0, compressed_moves: 0 }), 'compressed_share'),
      NOT_APPLIED,
      `${row_key} no straight move`,
    );
    assert.deepEqual(
      measureOf(
        effectRow({ ...base, straight_moves: null, compressed_moves: 0 }),
        'compressed_share',
      ),
      APPLIES(null),
      `${row_key} null`,
    );
  }
});

test("an encounter row labelled 'none' has no lead_outside though effect_kind is 'encounter' [wr261204-z1c.2]", () => {
  const over = {
    row_key: 'encounter:after1',
    effect_kind: 'encounter',
    effect_lead_ms: 400,
  };
  assert.deepEqual(
    measureOf(effectRow({ ...over, encounter_kind: 'none' }), 'lead_outside'),
    NOT_APPLIED,
  );
  assert.deepEqual(
    measureOf(effectRow({ ...over, encounter_kind: 'after1' }), 'lead_outside'),
    APPLIES(1),
  );
});

// ---------- the crowd rows ----------

/** A counted crowd row of walker `walker` in walk `walk_k`, counted for everything. */
const crowdRow = (over = {}) =>
  effectRow({
    row_key: 'crowd:1',
    link: 'local',
    walker: 'w4',
    walk_k: 3,
    c_first_px: true,
    c_stop: true,
    c_standstill: true,
    c_turns: false,
    c_interior: false,
    first_px_ms: 70,
    excess_50: 2,
    stop_recoil_runs_3px: 1,
    straight_moves: 8,
    compressed_moves: 2,
    off_tile: 1,
    withdraw_px: 5,
    withdraw_start_ms: 300,
    ...over,
  });

test('a crowd record pairs on its walk and walker and clusters on its walk [wr261204-z1d.1]', () => {
  for (const row_key of ['crowd:1', 'crowd:3']) {
    const [rec] = toWalkRecords([crowdRow({ row_key })]);
    assert.equal(rec.pair, 'k3.w4', row_key);
    assert.equal(rec.cluster, 'k3', row_key);
    assert.deepEqual(rec.cell, { row_key, link: 'local', rate_hz: 60 }, row_key);
  }
});

test('a crowd record carries excess_stand and recoils_3px alone [wr261204-z1d.1]', () => {
  const [rec] = toWalkRecords([crowdRow()]);
  assert.deepEqual(rec.measures, {
    excess_stand: APPLIES(2),
    first_px_ms: NOT_APPLIED,
    recoils_3px: APPLIES(100),
    compressed_share: NOT_APPLIED,
    off_tile: NOT_APPLIED,
    lead_outside: NOT_APPLIED,
    withdraw_px: NOT_APPLIED,
    withdraw_start_ms: NOT_APPLIED,
  });
});

test('the same walker twice in one crowd walk throws; another walker or walk does not [wr261204-z1d.1]', () => {
  assert.throws(
    () => toWalkRecords([crowdRow(), crowdRow({ seed: 12 })]),
    (err) => err instanceof Error && err.message.includes('crowd:1'),
  );
  const fine = [crowdRow(), crowdRow({ walker: 'w5' }), crowdRow({ walk_k: 4 })];
  assert.deepEqual(
    toWalkRecords(fine).map((r) => r.pair),
    ['k3.w4', 'k3.w5', 'k4.w4'],
  );
});

test("one night's crowd records for crowd:1 and crowd:3 are records B7, B8 and the comparison read [wr261204-y10.1]", () => {
  const cells = [
    { row_key: 'crowd:1', link: 'local', rate_hz: 60 },
    { row_key: 'crowd:3', link: 'local', rate_hz: 30 },
  ];
  const night = (excess) => {
    const rows = [];
    for (const c of cells) {
      for (let k = 0; k < 4; k += 1) {
        for (const walker of ['w0', 'w1', 'w2', 'w3']) {
          rows.push(
            crowdRow({
              ...c,
              walk_k: k,
              walker,
              seed: 500 + k,
              excess_50: excess,
              stop_recoil_runs_3px: 0,
            }),
          );
        }
      }
    }
    return toWalkRecords(rows);
  };
  const current = night(0);
  assert.equal(current.length, 32);
  const checks = boundChecks(current, cells);
  assert.deepEqual(
    checks.map((b) => [b.check, b.cell.row_key, b.n, b.value, b.met]),
    [
      ['B7', 'crowd:1', 16, 0, true],
      ['B8', 'crowd:1', 16, 0, true],
      ['B7', 'crowd:3', 16, 0, true],
      ['B8', 'crowd:3', 16, 0, true],
    ],
  );
  const out = compareNights(current, night(1), cells, { seed: 7 });
  const at60 = out.comparisons.find(
    (c) => c.measure === 'excess_stand' && c.pool === 'even' && c.rate_hz === 60,
  );
  assert.deepEqual([at60.n_pairs, at60.diff], [16, -1]);
});
