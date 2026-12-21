// rows.mjs: the per-walk row schema, its countable flags, the append-only line format a restart
// repairs, and the replay-lateness histogram.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  countable,
  encodeRow,
  LATE_EDGES_MS,
  lateHistogram,
  lateP99,
  parseRows,
  ROW_SCHEMA,
  rowProblems,
} from './rows.mjs';

const REQUIRED_COLUMNS = [
  'run_id',
  'stage',
  'part',
  'slot',
  'lane',
  'cell',
  'variant',
  'percentile',
  'link',
  'split',
  'trace_sha256_up',
  'trace_sha256_down',
  'pass',
  'rate_hz',
  'walk_k',
  'seed',
  'attempt',
  'warmup',
  'cls',
  'steps',
  'turn_kinds',
  'start_facing',
  'pause_regime',
  'off_plan',
  'aborted',
  'reposition_steps',
  'c_first_px',
  'c_stop',
  'c_standstill',
  'c_turns',
  'c_interior',
  'first_key_trace_ms',
  'stop_trace_ms',
  'carried_ms',
  'interior_stop_sent',
  'late_n',
  'late_max_ms',
  'late_hist',
  'clock_skew_a_ms',
  'clock_skew_b_ms',
  'page_reloads',
  'load1',
];
const MEASURE_KEYS = [
  'first_px_ms',
  'overshoot_px',
  'stop_recoil_runs_3px',
  'stop_recoil_runs_8px',
  'stop_recoil_max_px',
  'settle_back_px',
  'release_to_rest_ms',
  'a_release_to_rest_ms',
  'turns',
  'turn_overshoots',
  'turn_overshoot_max_px',
  'turn_recoils_3px',
  'turn_recoils_8px',
  'interior_stops',
  'interior_recoils_3px',
  'standstills_50',
  'standstills_100',
  'a_standstills_50',
  'a_standstills_100',
  'excess_50',
  'excess_100',
  'standstill_max_ms',
  'window_tiles',
  'slews',
  'places',
  'straight_moves',
  'compressed_moves',
  'delta_keydown_ms',
  'delta_median_ms',
  'clock_err_max_ms',
  'long_frames_a',
  'long_frames_b',
  'frame_median_a_ms',
  'frame_median_b_ms',
];
const FLAGS = ['c_first_px', 'c_stop', 'c_standstill', 'c_turns', 'c_interior'];

const SAMPLE = { string: 'x', integer: 3, number: 2.5, boolean: false, json: [1, 2] };
/** Columns whose sample value is held to a rule beyond its type. */
const VALID_VALUES = { encounter_kind: null, effect_kind: 'warp', refusals: {}, walker: null };
/** A row with a well-typed value in every column of the schema, non-null outside VALID_VALUES. */
const validRow = () =>
  Object.fromEntries(
    ROW_SCHEMA.map((c) => [
      c.name,
      Object.hasOwn(VALID_VALUES, c.name) ? VALID_VALUES[c.name] : SAMPLE[c.type],
    ]),
  );
const column = (pred, what) => {
  const c = ROW_SCHEMA.find(pred);
  assert.ok(c, `the schema has ${what}`);
  return c.name;
};
const withValue = (name, value) => ({ ...validRow(), [name]: value });

/** A walk of the plan's shape: one East leg of `steps` unless `legs` and `turnKinds` are given. */
const walk = (cls, over = {}) => ({
  k: 4,
  warmup: false,
  seed: 99,
  cls,
  steps: 5,
  turnKinds: [],
  legs: [{ dir: 'East', steps: over.steps ?? 5 }],
  bump: cls === 'bump',
  ...over,
});
const flags = (c) => FLAGS.map((f) => c[f]);

// ---------- the schema ----------

test('wr261204-y4.2: ROW_SCHEMA is frozen, typed, unique snake_case names with a meaning each', () => {
  assert.ok(Object.isFrozen(ROW_SCHEMA));
  const types = new Set(['string', 'integer', 'number', 'boolean', 'json']);
  for (const c of ROW_SCHEMA) {
    assert.match(c.name, /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/, c.name);
    assert.ok(types.has(c.type), `${c.name}: type ${c.type}`);
    assert.equal(typeof c.nullable, 'boolean', `${c.name}: nullable`);
    assert.ok('unit' in c, `${c.name}: unit`);
    assert.equal(typeof c.meaning, 'string', `${c.name}: meaning`);
    assert.ok(c.meaning.trim().length > 0, `${c.name}: meaning`);
  }
  const names = ROW_SCHEMA.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
});

test('wr261204-y4.2: ROW_SCHEMA holds the row columns and every measure', () => {
  const names = new Set(ROW_SCHEMA.map((c) => c.name));
  for (const n of [...REQUIRED_COLUMNS, ...MEASURE_KEYS]) assert.ok(names.has(n), `missing ${n}`);
});

test('wr261204-y4.2: every measure column is nullable, so a measure that does not apply is null', () => {
  const byName = new Map(ROW_SCHEMA.map((c) => [c.name, c]));
  for (const n of MEASURE_KEYS) assert.equal(byName.get(n).nullable, true, n);
});

test('wr261204-y4.2: the countable flags are booleans and the walk index an integer', () => {
  const byName = new Map(ROW_SCHEMA.map((c) => [c.name, c]));
  for (const n of [...FLAGS, 'warmup', 'off_plan']) assert.equal(byName.get(n).type, 'boolean', n);
  assert.equal(byName.get('walk_k').type, 'integer');
});

// ---------- the runner's columns ----------

/** [name, type, nullable] of the columns that name a walk's build, row and tile. */
const RUN_COLUMNS = [
  ['build_sha', 'string', false],
  ['row_key', 'string', false],
  ['encounter_kind', 'string', true],
  ['off_tile', 'integer', true],
];
/** The columns of a walk's key phase. */
const KEY_COLUMNS = [
  ['planned_steps', 'integer', false],
  ['key_phases', 'json', true],
  ['key_fire_err_ms', 'number', true],
];
/** The columns of B's message log and the Delta replay. */
const REPLAY_COLUMNS = [
  ['delta_raw_keydown_ms', 'number', true],
  ['delta_raw_median_ms', 'number', true],
  ['delta_replay_err_max_ms', 'number', true],
  ['delta_replay_ok', 'boolean', true],
  ['stands50_dating', 'integer', true],
  ['stands50_late', 'integer', true],
  ['stands50_unattributed', 'integer', true],
  ['ws_updates', 'integer', true],
];
/** The columns of A's drawn time per tile. */
const TILE_COLUMNS = [
  ['a_tile_ms', 'json', true],
  ['a_fast_tiles', 'integer', true],
  ['a_tile_min_ms', 'number', true],
];
const WRONG_TYPE = { string: 3, integer: 1.5, number: '1', boolean: 0, json: 'x' };
const problemsOf = (row, name) => rowProblems(row).filter((p) => p.startsWith(`${name}:`));

function assertSchemaHas(columns) {
  for (const [name, type, nullable] of columns) {
    const c = ROW_SCHEMA.find((x) => x.name === name);
    assert.ok(c, `the schema has ${name}`);
    assert.equal(c.type, type, name);
    assert.equal(c.nullable, nullable, name);
  }
}
function assertMissingFlagged(columns) {
  for (const [name] of columns) {
    const row = validRow();
    assert.ok(Object.hasOwn(row, name), `the full row carries ${name}`);
    delete row[name];
    assert.deepEqual(rowProblems(row), [`${name}: missing`], name);
  }
}
function assertNullAndTypeChecked(columns) {
  for (const [name, type, nullable] of columns) {
    assert.ok(
      ROW_SCHEMA.some((x) => x.name === name),
      `the schema has ${name}`,
    );
    if (nullable) assert.deepEqual(rowProblems(withValue(name, null)), [], `${name} = null`);
    else assert.equal(problemsOf(withValue(name, null), name).length, 1, `${name} = null`);
    assert.equal(problemsOf(withValue(name, WRONG_TYPE[type]), name).length, 1, `${name} type`);
  }
}

test('the schema has build_sha and row_key never null, encounter_kind and off_tile nullable, and no arm [wr261204-y10.1]', () => {
  assertSchemaHas(RUN_COLUMNS);
  assertSchemaHas([
    ['variant', 'string', false],
    ['percentile', 'integer', false],
  ]);
  assert.ok(!ROW_SCHEMA.some((c) => c.name === 'arm'), 'the schema has no arm column');
});

test('a row missing build_sha, row_key, encounter_kind or off_tile is flagged missing [wr261204-y10.1]', () => {
  assertMissingFlagged(RUN_COLUMNS);
});

test('a null build_sha or row_key and a wrong type in any run column are flagged [wr261204-y10.1]', () => {
  assertNullAndTypeChecked(RUN_COLUMNS);
});

test('encodeRow writes the build, row and tile of a walk and parses back [wr261204-y10.1]', () => {
  const row = {
    ...validRow(),
    build_sha: 'c3986e99',
    row_key: 'stall:held1',
    encounter_kind: null,
    off_tile: 0,
  };
  const back = JSON.parse(encodeRow(row));
  assert.equal(back.build_sha, 'c3986e99');
  assert.equal(back.row_key, 'stall:held1');
  assert.equal(back.encounter_kind, null);
  assert.equal(back.off_tile, 0);
  assert.ok(!Object.hasOwn(back, 'arm'), 'the line has no arm');
});

test('a row carrying arm has arm as a column not of the schema, and encodeRow refuses it [wr261204-y10.1]', () => {
  const withArm = { ...validRow(), arm: 'W2' };
  assert.deepEqual(rowProblems(withArm), ['arm: not a column of the schema']);
  assert.throws(() => encodeRow(withArm), /arm/);
  // The control: the same row without arm is no problem.
  assert.deepEqual(rowProblems(validRow()), []);
});

test('the schema has arrival_stand_ms: a nullable number in ms with a meaning [wr261204-y10.2]', () => {
  assertSchemaHas([['arrival_stand_ms', 'number', true]]);
  const c = ROW_SCHEMA.find((x) => x.name === 'arrival_stand_ms');
  assert.equal(c.unit, 'ms');
});

test('a row missing arrival_stand_ms is flagged missing; null and a negative number are no problem; a string is one [wr261204-y10.2]', () => {
  assertMissingFlagged([['arrival_stand_ms', 'number', true]]);
  assertNullAndTypeChecked([['arrival_stand_ms', 'number', true]]);
  assert.deepEqual(rowProblems(withValue('arrival_stand_ms', -33.3)), []);
  assert.deepEqual(rowProblems(withValue('arrival_stand_ms', 250)), []);
});

test('the schema has planned_steps never null and key_phases and key_fire_err_ms nullable [wr261204-z1b.2]', () => {
  assertSchemaHas(KEY_COLUMNS);
});

test('a row missing a key-phase column is flagged missing [wr261204-z1b.2]', () => {
  assertMissingFlagged(KEY_COLUMNS);
});

test('a null planned_steps and a wrong type in any key-phase column are flagged [wr261204-z1b.2]', () => {
  assertNullAndTypeChecked(KEY_COLUMNS);
});

test('the schema has the Delta replay and stand-still attribution columns, all nullable [wr261204-z1b.3]', () => {
  assertSchemaHas(REPLAY_COLUMNS);
});

test('a row missing a Delta replay or attribution column is flagged missing [wr261204-z1b.3]', () => {
  assertMissingFlagged(REPLAY_COLUMNS);
});

test('a wrong type in any Delta replay or attribution column is flagged; a null is not [wr261204-z1b.3]', () => {
  assertNullAndTypeChecked(REPLAY_COLUMNS);
});

test('the schema has a_tile_ms, a_fast_tiles and a_tile_min_ms, all nullable [wr261204-z1b.4]', () => {
  assertSchemaHas(TILE_COLUMNS);
});

test("a row missing a column of A's drawn time per tile is flagged missing [wr261204-z1b.4]", () => {
  assertMissingFlagged(TILE_COLUMNS);
});

test("a wrong type in a column of A's drawn time per tile is flagged; a null is not [wr261204-z1b.4]", () => {
  assertNullAndTypeChecked(TILE_COLUMNS);
});

// ---------- countable ----------

test('wr261204-y4.2: a warm-up walk and an off-plan walk are in no countable set', () => {
  const none = [false, false, false, false, false];
  const rich = walk('stop-go-real', { steps: 6 });
  assert.deepEqual(flags(countable({ ...rich, k: -1, warmup: true }, { offPlan: false })), none);
  assert.deepEqual(flags(countable(rich, { offPlan: true })), none);
  // The control: the same walk counted and on plan is in the sets its class allows.
  assert.deepEqual(flags(countable(rich, { offPlan: false })), [true, true, true, false, true]);
});

test('wr261204-y4.2: a straight walk of 5 counts for first pixel, stop and stand-still only', () => {
  assert.deepEqual(flags(countable(walk('straight'), { offPlan: false })), [
    true,
    true,
    true,
    false,
    false,
  ]);
});

test('wr261204-y4.2: a one-step walk has no stand-still window to count', () => {
  const tap = walk('tap', { steps: 1, legs: [{ dir: 'East', steps: 1 }] });
  assert.deepEqual(flags(countable(tap, { offPlan: false })), [true, true, false, false, false]);
  const two = walk('straight', { steps: 2, legs: [{ dir: 'East', steps: 2 }] });
  assert.equal(countable(two, { offPlan: false }).c_standstill, true);
});

test('wr261204-y4.2: a turn-walk is left out of the first pixel only', () => {
  assert.deepEqual(flags(countable(walk('turn-walk'), { offPlan: false })), [
    false,
    true,
    true,
    false,
    false,
  ]);
});

test('wr261204-y4.2: a bump leaves every gated denominator', () => {
  assert.deepEqual(flags(countable(walk('bump', { steps: 4 }), { offPlan: false })), [
    false,
    false,
    false,
    false,
    false,
  ]);
});

test('wr261204-y4.2: a walk with a corner counts its turns', () => {
  const turns = walk('turns', {
    steps: 6,
    turnKinds: [90, 90],
    legs: [
      { dir: 'East', steps: 2 },
      { dir: 'North', steps: 2 },
      { dir: 'East', steps: 2 },
    ],
  });
  assert.deepEqual(flags(countable(turns, { offPlan: false })), [true, true, true, true, false]);
  const reversal = walk('reversal', {
    steps: 4,
    turnKinds: [180],
    legs: [
      { dir: 'East', steps: 3 },
      { dir: 'West', steps: 1 },
    ],
  });
  assert.equal(countable(reversal, { offPlan: false }).c_turns, true);
});

test('wr261204-y4.2: only a real stop-and-go counts its interior stop', () => {
  const real = walk('stop-go-real', { steps: 6 });
  const quick = walk('stop-go-quick', { steps: 6 });
  assert.equal(countable(real, { offPlan: false }).c_interior, true);
  assert.equal(countable(quick, { offPlan: false }).c_interior, false);
  assert.equal(countable(quick, { offPlan: false }).c_stop, true);
});

test('wr261204-y4.2: a protocol walk counts as its shape allows', () => {
  const press = walk('protocol', { seed: 0, steps: 4, legs: [{ dir: 'East', steps: 4 }] });
  assert.deepEqual(flags(countable(press, { offPlan: false })), [true, true, true, false, false]);
  const turn = walk('protocol', {
    seed: 0,
    steps: 20,
    turnKinds: [90],
    legs: [
      { dir: 'East', steps: 16 },
      { dir: 'North', steps: 4 },
    ],
  });
  assert.deepEqual(flags(countable(turn, { offPlan: false })), [true, true, true, true, false]);
});

// ---------- rowProblems and the line format ----------

test('wr261204-y4.2: a row with every column well typed has no problem', () => {
  assert.deepEqual(rowProblems(validRow()), []);
  const nullable = column((c) => c.nullable, 'a nullable column');
  assert.deepEqual(rowProblems(withValue(nullable, null)), []);
});

test('wr261204-y4.2: a missing column and a column not in the schema are problems', () => {
  const row = validRow();
  delete row.walk_k;
  assert.ok(rowProblems(row).length > 0, 'missing walk_k');
  assert.ok(rowProblems({ ...validRow(), not_a_column: 1 }).length > 0, 'extra column');
});

test('wr261204-y4.2: a wrong type, an unsafe integer or null where not allowed is a problem', () => {
  const int = column((c) => c.type === 'integer' && !c.nullable, 'a non-null integer');
  const num = column((c) => c.type === 'number', 'a number');
  const str = column((c) => c.type === 'string' && !c.nullable, 'a non-null string');
  const bool = column((c) => c.type === 'boolean' && !c.nullable, 'a non-null boolean');
  const bad = [
    [int, 1.5],
    [int, 2 ** 53],
    [int, '3'],
    [str, 3],
    [bool, 'true'],
    [bool, 0],
    [int, null],
    [str, null],
    [bool, null],
  ];
  for (const [name, value] of bad) {
    assert.ok(rowProblems(withValue(name, value)).length > 0, `${name} = ${String(value)}`);
  }
  assert.deepEqual(rowProblems(withValue(int, Number.MAX_SAFE_INTEGER)), []);
  assert.deepEqual(rowProblems(withValue(num, 7)), []);
});

test('wr261204-y4.2: a NaN or infinite number is a problem', () => {
  const num = column((c) => c.type === 'number', 'a number');
  for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.ok(rowProblems(withValue(num, v)).length > 0, `${num} = ${v}`);
  }
});

test('wr261204-y4.2: encodeRow writes one JSON line that parses back to the row', () => {
  const row = validRow();
  const line = encodeRow(row);
  assert.ok(line.endsWith('\n'));
  assert.equal(line.indexOf('\n'), line.length - 1);
  assert.deepEqual(JSON.parse(line), row);
});

test("wr261204-y4.2: encodeRow writes the columns in ROW_SCHEMA order whatever the row's key order", () => {
  const reversed = Object.fromEntries(Object.entries(validRow()).reverse());
  assert.deepEqual(
    Object.keys(JSON.parse(encodeRow(reversed))),
    ROW_SCHEMA.map((c) => c.name),
  );
});

test('wr261204-y4.2: encodeRow refuses a row with a problem', () => {
  const row = validRow();
  delete row.cell;
  assert.throws(() => encodeRow(row));
  assert.throws(() => encodeRow({ ...validRow(), extra: true }));
});

test('wr261204-y4.2: parseRows returns every complete line and no tail for a whole file', () => {
  const a = withValue('walk_k', 0);
  const b = withValue('walk_k', 1);
  assert.deepEqual(parseRows(encodeRow(a) + encodeRow(b)), { rows: [a, b], tail: '' });
  assert.deepEqual(parseRows(''), { rows: [], tail: '' });
});

test('wr261204-y4.2: parseRows leaves a torn last line as the tail and the rest is the repaired file', () => {
  const a = withValue('walk_k', 0);
  const whole = encodeRow(a);
  const torn = encodeRow(withValue('walk_k', 1)).slice(0, 25);
  const text = whole + torn;
  const got = parseRows(text);
  assert.deepEqual(got, { rows: [a], tail: torn });
  assert.equal(text.slice(0, text.length - got.tail.length), whole);
});

test('wr261204-y4.2: a last line with no newline is the tail even when it is valid JSON', () => {
  const a = withValue('walk_k', 0);
  const unterminated = encodeRow(withValue('walk_k', 1)).trimEnd();
  const got = parseRows(encodeRow(a) + unterminated);
  assert.deepEqual(got.rows, [a]);
  assert.equal(got.tail, unterminated);
});

// ---------- replay lateness ----------

test('wr261204-y4.2: LATE_EDGES_MS are the twelve ascending bin edges of the plan', () => {
  assert.deepEqual([...LATE_EDGES_MS], [0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 32]);
});

test('wr261204-y4.2: lateHistogram puts a value in the first bin whose edge is at or above it', () => {
  const got = lateHistogram([0, 0.25, 0.26, 0.5, 1, 2.5, 32, 32.01, 100]);
  //                 0.25 0.5 1  1.5 2  3  4  6  8  12 16 32 >32
  assert.deepEqual(got, [2, 2, 1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 2]);
  assert.deepEqual(lateHistogram([]), new Array(13).fill(0));
});

test('wr261204-y4.2: histograms of two message sets add to the histogram of both', () => {
  let s = 12345;
  const next = () => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s / 2 ** 32) * 40;
  };
  for (let round = 0; round < 20; round += 1) {
    const a = Array.from({ length: 30 }, next);
    const b = Array.from({ length: 17 }, next);
    const sum = lateHistogram(a).map((v, i) => v + lateHistogram(b)[i]);
    assert.deepEqual(lateHistogram([...a, ...b]), sum, `round ${round}`);
  }
});

test('wr261204-y4.2: lateP99 is the upper edge of the bin holding the 99th-percentile message', () => {
  const hist = (bins) => {
    const h = new Array(13).fill(0);
    for (const [i, n] of bins) h[i] = n;
    return h;
  };
  assert.equal(
    lateP99(
      hist([
        [0, 99],
        [12, 1],
      ]),
    ),
    0.25,
  );
  assert.equal(
    lateP99(
      hist([
        [0, 98],
        [12, 2],
      ]),
    ),
    Number.POSITIVE_INFINITY,
  );
  assert.equal(
    lateP99(
      hist([
        [0, 98],
        [2, 1],
        [6, 1],
      ]),
    ),
    1,
  );
  assert.equal(lateP99(hist([[5, 100]])), 3);
  assert.equal(lateP99(hist([])), null);
});

test('wr261204-y4.2: lateP99 ranks at ceil(0.99 x total): of 150, message 149', () => {
  const h = new Array(LATE_EDGES_MS.length + 1).fill(0);
  h[0] = 148;
  h[3] = 2;
  assert.equal(lateP99(h), LATE_EDGES_MS[3]);
});

// ---------- the effect, pause, burst and refusal columns ----------

/** [name, type, nullable] of the columns appended for the door, encounter and burst rows, in order. */
const EFFECT_COLUMNS = [
  ['effect_kind', 'string', true],
  ['effect_lead_ms', 'number', true],
  ['effect_after_stall', 'integer', true],
  ['effect_deferred', 'boolean', true],
  ['own_pause_ms', 'number', true],
  ['slide_before_swap', 'number', true],
  ['burst_step', 'integer', true],
  ['sends_n', 'integer', true],
  ['turn_wait_ms', 'number', true],
  ['primed', 'boolean', true],
  ['refusals', 'json', false],
];
const NULLABLE_EFFECT_COLUMNS = EFFECT_COLUMNS.filter(([, , nullable]) => nullable);
const ENCOUNTER_LABELS = [
  'none',
  'burst',
  'stall25',
  'turn',
  'after1',
  'after2',
  'after3',
  'after6',
  'other',
];
const encounterRow = (label) => ({
  ...validRow(),
  row_key: 'encounter:after2',
  encounter_kind: label,
});

test('the schema ends with the eleven effect columns in order, then the crowd walker, typed, refusals never null [wr261204-z1c.1]', () => {
  assertSchemaHas(EFFECT_COLUMNS);
  const names = ROW_SCHEMA.map((c) => c.name);
  // wr261204-z1d.1 appends the crowd's walker column after them.
  assert.deepEqual(
    names.slice(-12, -1),
    EFFECT_COLUMNS.map(([name]) => name),
  );
  for (const [name] of EFFECT_COLUMNS) {
    const c = ROW_SCHEMA.find((x) => x.name === name);
    assert.ok(c.meaning.trim().length > 0, `${name}: meaning`);
  }
});

test('the columns before the effect columns keep their order: run_id first, wall_ms last [wr261204-z1c.1]', () => {
  const names = ROW_SCHEMA.map((c) => c.name);
  assert.equal(names[0], 'run_id');
  assert.equal(names.at(-13), 'wall_ms');
  // 109 columns before the effect columns, the eleven of them, then wr261204-z1d.1's walker.
  assert.equal(names.length, 121);
});

test('a row missing any effect column is flagged missing [wr261204-z1c.1]', () => {
  assertMissingFlagged(EFFECT_COLUMNS);
});

test('a null in a nullable effect column is no problem and a wrong type is one [wr261204-z1c.1]', () => {
  assertNullAndTypeChecked(NULLABLE_EFFECT_COLUMNS);
});

test('a row with every nullable effect column null and refusals {} has no problem [wr261204-z1c.1]', () => {
  const row = validRow();
  for (const [name] of NULLABLE_EFFECT_COLUMNS) row[name] = null;
  row.refusals = {};
  assert.deepEqual(rowProblems(row), []);
});

test('refusals null, an array or a string is a problem; an object of counts is not [wr261204-z1c.1]', () => {
  for (const bad of [null, [], [1, 2], 'x', 3]) {
    assert.ok(problemsOf(withValue('refusals', bad), 'refusals').length > 0, JSON.stringify(bad));
  }
  assert.deepEqual(rowProblems(withValue('refusals', {})), []);
  assert.deepEqual(rowProblems(withValue('refusals', { stale_step: 0, too_far: 4 })), []);
});

test('a refusals count that is negative, fractional, a string or null is a problem; 0 and 1 are not [wr261204-z1c.1]', () => {
  for (const bad of [-1, 1.5, '2', null, Number.NaN, 2 ** 53]) {
    const row = withValue('refusals', { stale_step: 1, other: bad });
    assert.ok(problemsOf(row, 'refusals').length > 0, String(bad));
  }
  for (const ok of [0, 1, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(rowProblems(withValue('refusals', { stale_step: ok })), [], String(ok));
  }
});

test('encodeRow and parseRows round-trip a row with every effect column set [wr261204-z1c.1]', () => {
  const row = {
    ...validRow(),
    row_key: 'encounter:after6',
    encounter_kind: 'after6',
    effect_kind: 'encounter',
    effect_lead_ms: -12.5,
    effect_after_stall: 6,
    effect_deferred: true,
    own_pause_ms: 40.5,
    slide_before_swap: 0.5,
    burst_step: 3,
    sends_n: 8,
    turn_wait_ms: 120,
    primed: true,
    refusals: { stale_step: 2, too_far: 0 },
  };
  const back = parseRows(encodeRow(row));
  assert.deepEqual(back, { rows: [row], tail: '' });
  const door = { ...row, row_key: 'door:after2', encounter_kind: null, effect_kind: 'warp' };
  assert.deepEqual(parseRows(encodeRow(door)).rows, [door]);
});

test('every encounter label on an encounter row is no problem [wr261204-z1c.1]', () => {
  for (const label of ENCOUNTER_LABELS) {
    assert.deepEqual(rowProblems(encounterRow(label)), [], label);
  }
});

test('an encounter_kind outside the nine labels is a problem on an encounter row [wr261204-z1c.1]', () => {
  for (const bad of ['after4', 'after5', 'stall', 'None', 'encounter:after2', '', 'x']) {
    assert.ok(rowProblems(encounterRow(bad)).length > 0, JSON.stringify(bad));
  }
});

test('a non-null encounter_kind on a row whose row_key does not start encounter: is a problem [wr261204-z1c.1]', () => {
  for (const rowKey of [
    'door:after2',
    'door-walk',
    'press',
    'stall:held1',
    'encounter',
    'xencounter:after2',
  ]) {
    const labelled = { ...validRow(), row_key: rowKey, encounter_kind: 'after2' };
    assert.ok(rowProblems(labelled).length > 0, rowKey);
    assert.deepEqual(rowProblems({ ...labelled, encounter_kind: null }), [], `${rowKey} null`);
  }
});

// ---------- the crowd's walker column ----------

const crowdRow = (row_key, walker) => ({ ...validRow(), row_key, link: 'local', walker });

test('the schema has a nullable string column walker, last [wr261204-z1d.1]', () => {
  assertSchemaHas([['walker', 'string', true]]);
  assert.equal(ROW_SCHEMA.at(-1).name, 'walker');
});

test('a row missing walker is flagged missing [wr261204-z1d.1]', () => {
  assertMissingFlagged([['walker', 'string', true]]);
});

test('a row outside the crowd with walker null has no problem; a wrong type is one [wr261204-z1d.1]', () => {
  for (const row_key of ['press', 'turn', 'stall:held1', 'door:after2']) {
    assert.deepEqual(rowProblems({ ...validRow(), row_key, walker: null }), [], row_key);
  }
  assert.equal(problemsOf(withValue('walker', 4), 'walker').length, 1);
});

test('a crowd:1 or crowd:3 row on the local link naming its walker has no problem [wr261204-z1d.1]', () => {
  for (const row_key of ['crowd:1', 'crowd:3']) {
    for (const walker of ['w0', 'w4', 'w14']) {
      assert.deepEqual(rowProblems(crowdRow(row_key, walker)), [], `${row_key} ${walker}`);
    }
  }
});

test('a crowd row with walker null is a problem of its walker column [wr261204-z1d.1]', () => {
  for (const row_key of ['crowd:1', 'crowd:3']) {
    assert.ok(problemsOf(crowdRow(row_key, null), 'walker').length > 0, row_key);
    assert.throws(() => encodeRow(crowdRow(row_key, null)), row_key);
    // The control: the same row naming a walker has none.
    assert.deepEqual(rowProblems(crowdRow(row_key, 'w0')), [], `${row_key} w0`);
  }
});

test('encodeRow and parseRows round-trip a crowd row with its walker [wr261204-z1d.1]', () => {
  const row = crowdRow('crowd:3', 'w7');
  assert.deepEqual(parseRows(encodeRow(row)), { rows: [row], tail: '' });
});
