// against.mjs: the earlier night a run compares against, and its walks re-scored from their
// recorded frames with the current measures (the committed night excerpt: real recorded walks).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { againstNight, nightRows, parseAgainst, rescoreRow, rescoreRows } from './against.mjs';
import { measureScriptedWalk, measureWalk, offTile, withdrawal } from './measures.mjs';
import { toWalkRecords } from './records.mjs';
import { compareNights } from './verdict.mjs';
import { measuredWalk } from './walks.mjs';

const FIXTURE = JSON.parse(
  readFileSync(new URL('./night-excerpt.fixture.json', import.meta.url), 'utf8'),
);
const WALKS = FIXTURE.walks;
const DOOR_WALKS = WALKS.slice(0, 12);
const PRESS = WALKS[12];
const STALL = WALKS[14];
const DOOR = WALKS[15];
/** The door walk's columns the new count may change. */
const RECOUNTED = ['straight_moves', 'compressed_moves', 'excess_50', 'excess_100'];

const frameMsOf = (row) => (1000 / 60) * (row.rate_hz === 30 ? 2 : 1);
const labelOf = (row) => `${row.row_key} ${row.link} ${row.rate_hz} Hz walk ${row.walk_k}`;

/** Equal, numbers within 1e-9, arrays and objects item by item. */
function near(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return a === b || Math.abs(a - b) <= 1e-9;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => near(x, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const ka = Object.keys(a).sort();
    const kb = Object.keys(b).sort();
    return near(ka, kb) && ka.every((k) => near(a[k], b[k]));
  }
  return Object.is(a, b);
}

// ---------- parseAgainst ----------

/** An isRunDir that knows `dirs` and records every path it was asked about. */
function runDirs(...dirs) {
  const calls = [];
  return {
    calls,
    isRunDir: (path) => {
      calls.push(path);
      return dirs.includes(path);
    },
  };
}

test('parseAgainst takes a run directory whole, with no arm [wr261204-y10.1]', () => {
  const { isRunDir } = runDirs('/runs/20261220T032515-c3986e99');
  assert.deepEqual(parseAgainst('/runs/20261220T032515-c3986e99', isRunDir), {
    dir: '/runs/20261220T032515-c3986e99',
    arm: null,
  });
});

test('parseAgainst splits <dir>:<arm> at the last colon when the part before it is a run directory [wr261204-y10.1]', () => {
  const { isRunDir } = runDirs('/runs/n1', 'runs/n2');
  assert.deepEqual(parseAgainst('/runs/n1:W2', isRunDir), { dir: '/runs/n1', arm: 'W2' });
  assert.deepEqual(parseAgainst('runs/n2:O', isRunDir), { dir: 'runs/n2', arm: 'O' });
  assert.deepEqual(parseAgainst('/runs/n1:w1', isRunDir), { dir: '/runs/n1', arm: 'w1' });
});

test('parseAgainst takes a run directory whose own name holds a colon whole [wr261204-y10.1]', () => {
  const { isRunDir } = runDirs('/runs/a:b');
  assert.deepEqual(parseAgainst('/runs/a:b', isRunDir), { dir: '/runs/a:b', arm: null });
  assert.deepEqual(parseAgainst('/runs/a:b:W1', isRunDir), { dir: '/runs/a:b', arm: 'W1' });
});

test('parseAgainst refuses a suffix that is not an arm name, the message holding the text [wr261204-y10.1]', () => {
  const { isRunDir } = runDirs('/runs/n1');
  for (const text of [
    '/runs/n1:W-2',
    '/runs/n1:',
    '/runs/n1:W 2',
    '/runs/n1:W2/',
    '/runs/n1:W.2',
  ]) {
    assert.throws(
      () => parseAgainst(text, isRunDir),
      (e) => e instanceof Error && e.message.includes(text),
      text,
    );
  }
});

test('parseAgainst refuses text whose neither form is a run directory, the message holding the text [wr261204-y10.1]', () => {
  const { isRunDir } = runDirs('/runs/n1');
  for (const text of ['/runs/none', '/runs/none:W2', '/runs/n1x:W2', '/runs/n1/:W2', '']) {
    assert.throws(
      () => parseAgainst(text, isRunDir),
      (e) => e instanceof Error && e.message.includes(text),
      JSON.stringify(text),
    );
  }
});

test('parseAgainst hands relative paths and a trailing slash to isRunDir untouched [wr261204-y10.1]', () => {
  const plain = runDirs('runs/n1/');
  assert.deepEqual(parseAgainst('runs/n1/', plain.isRunDir), { dir: 'runs/n1/', arm: null });
  assert.equal(plain.calls[0], 'runs/n1/');
  const withArm = runDirs('./runs/n1/');
  assert.deepEqual(parseAgainst('./runs/n1/:W1', withArm.isRunDir), {
    dir: './runs/n1/',
    arm: 'W1',
  });
  assert.ok(withArm.calls.includes('./runs/n1/'), JSON.stringify(withArm.calls));
  assert.ok(
    withArm.calls.every((p) => p === './runs/n1/:W1' || p === './runs/n1/'),
    JSON.stringify(withArm.calls),
  );
});

// ---------- againstNight ----------

const GROUPS = [
  {
    id: 'night.press.local.60.p1.tuning.nostall',
    stage: 'night',
    part: 'press',
    protocol: 'press',
    link: 'local',
    rateHz: 60,
    pass: 1,
    split: 'tuning',
    stall: null,
    switchAfterJoin: false,
    walks: 50,
    variants: ['P95'],
    row_key: 'press',
  },
  {
    id: 'night.door.c150.30.p1.tuning.nostall',
    stage: 'night',
    part: 'door',
    protocol: 'door',
    link: 'c150',
    rateHz: 30,
    pass: 1,
    split: 'tuning',
    stall: null,
    switchAfterJoin: false,
    walks: 64,
    variants: ['P95'],
    row_key: null,
    kinds: ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25', 'ends', 'burst'],
  },
];
const ARM_LIST = [
  { arm: 'O', build: 'head', watcher: 'off' },
  { arm: 'W1', build: 'db32b1a7', watcher: 'on' },
  { arm: 'W2', build: 'head', watcher: 'on' },
];
const threeArmManifest = () => ({
  runId: '20261220T032515-c3986e99',
  sha: 'c3986e99f7da0af1519cc119922a1924542e247b',
  arms: structuredClone(ARM_LIST),
  stages: {
    night: { lanes: 5, groups: GROUPS.map((g) => ({ ...g, arms: ['O', 'W1', 'W2'] })) },
  },
  nights: [],
});
const oneBuildManifest = () => ({
  runId: '20261222T010000-0123abcd',
  sha: '0123abcd0123abcd0123abcd0123abcd0123abcd',
  stages: { night: { lanes: 4, groups: structuredClone(GROUPS) } },
  nights: [],
});

test("againstNight gives a three-arm night's id, commit, arm and groups without their arms [wr261204-y10.1]", () => {
  const manifest = threeArmManifest();
  const before = structuredClone(manifest);
  for (const arm of ['O', 'W1', 'W2']) {
    assert.deepEqual(againstNight(manifest, arm), {
      runId: '20261220T032515-c3986e99',
      sha: 'c3986e99f7da0af1519cc119922a1924542e247b',
      arm,
      groups: GROUPS,
    });
  }
  assert.deepEqual(manifest, before);
});

test('againstNight refuses a three-arm night without one of its arms, naming them [wr261204-y10.1]', () => {
  for (const arm of [null, 'W3', 'w2', '']) {
    assert.throws(
      () => againstNight(threeArmManifest(), arm),
      (e) => e instanceof Error && ['O', 'W1', 'W2'].every((a) => e.message.includes(a)),
      String(arm),
    );
  }
});

test('againstNight takes a one-build night with no arm and refuses one given an arm [wr261204-y10.1]', () => {
  assert.deepEqual(againstNight(oneBuildManifest(), null), {
    runId: '20261222T010000-0123abcd',
    sha: '0123abcd0123abcd0123abcd0123abcd0123abcd',
    arm: null,
    groups: GROUPS,
  });
  assert.throws(() => againstNight(oneBuildManifest(), 'W2'), Error);
});

test('againstNight refuses a manifest with no night stage [wr261204-y10.1]', () => {
  const three = threeArmManifest();
  delete three.stages.night;
  assert.throws(() => againstNight(three, 'W2'), Error);
  const one = oneBuildManifest();
  one.stages = { calibration: {} };
  assert.throws(() => againstNight(one, null), Error);
});

// ---------- nightRows ----------

test("nightRows keeps the night's rows, and only the arm's when an arm is given [wr261204-y10.1]", () => {
  const rows = [
    { stage: 'night', arm: 'O', walk_k: 0 },
    { stage: 'cal', arm: 'W2', walk_k: 1 },
    { stage: 'night', arm: 'W2', walk_k: 2 },
    { stage: 'night', walk_k: 3 },
    { stage: 'calibration', walk_k: 4 },
  ];
  assert.deepEqual(
    nightRows(rows, 'W2').map((r) => r.walk_k),
    [2],
  );
  assert.deepEqual(
    nightRows(rows, 'O').map((r) => r.walk_k),
    [0],
  );
  assert.deepEqual(
    nightRows(rows, null).map((r) => r.walk_k),
    [0, 2, 3],
  );
});

// ---------- rescoreRow on the recorded walks ----------

test('rescoreRow of each recorded walk is its row, the door walk recounted and arrival_stand_ms added [wr261204-y10.1]', () => {
  for (const { row, line } of WALKS) {
    const label = labelOf(row);
    const before = structuredClone({ row, line });
    const out = rescoreRow(row, line);
    assert.ok(near({ row, line }, before), `${label}: the inputs are not changed`);
    assert.deepEqual(
      Object.keys(out).sort(),
      [...Object.keys(row), 'arrival_stand_ms'].sort(),
      label,
    );
    const doorWalk = row.protocol === 'door-walk';
    for (const key of Object.keys(row)) {
      if (doorWalk && RECOUNTED.includes(key)) continue;
      assert.ok(near(out[key], row[key]), `${label} ${key}: ${out[key]}, recorded ${row[key]}`);
    }
    if (doorWalk) {
      assert.ok(Number.isFinite(out.arrival_stand_ms), `${label}: ${out.arrival_stand_ms}`);
    } else {
      assert.equal(out.arrival_stand_ms, null, label);
    }
  }
});

test('a door walk takes every key of measureWalk with entersAt its effect index [wr261204-y10.2]', () => {
  for (const { row, line } of DOOR_WALKS) {
    const measured = measuredWalk(line.walk, line.tiles, line.aborted);
    const m = measureWalk({
      walk: measured.walk,
      keys: line.fired,
      framesA: line.framesA,
      framesB: line.framesB,
      stepMs: 200,
      tilePx: 32,
      frameMs: frameMsOf(row),
      entersAt: line.walk.effectIndex,
    });
    const out = rescoreRow(row, line);
    for (const [key, value] of Object.entries(m)) {
      assert.deepEqual(out[key], value, `${labelOf(row)} ${key}`);
    }
  }
});

test("re-scored, the night's even-link door walks compress under 10 % of moves where the old count gave 62.5 % [wr261204-y10.2]", () => {
  const share = (rows) =>
    rows.reduce((s, r) => s + r.compressed_moves, 0) /
    rows.reduce((s, r) => s + r.straight_moves, 0);
  const even = DOOR_WALKS.slice(0, 6);
  assert.equal(share(even.map((w) => w.row)), 30 / 48);
  const rescored = even.map(({ row, line }) => rescoreRow(row, line));
  assert.ok(share(rescored) < 0.1, `share ${share(rescored)}`);
});

test("re-scored, each door walk counts B's two drawn moves, no excess and an arrival stand of 200 to 300 ms on the even links [wr261204-y10.2]", () => {
  const rescored = DOOR_WALKS.map(({ row, line }) => rescoreRow(row, line));
  rescored.forEach((r, i) => {
    const label = labelOf(r);
    assert.equal(r.straight_moves, 2, label);
    // The one compressed move is c250 at 30 Hz's.
    assert.equal(r.compressed_moves, i === 7 ? 1 : 0, label);
    assert.equal(r.excess_50, 0, label);
    if (i < 6) {
      assert.ok(
        r.arrival_stand_ms >= 200 && r.arrival_stand_ms <= 300,
        `${label}: ${r.arrival_stand_ms}`,
      );
    }
  });
  // The recorded count: excess_50 1 on c100 and u20-140 at 60 Hz.
  assert.deepEqual(
    DOOR_WALKS.map((w) => w.row.excess_50),
    [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0],
  );
});

test("rescoreRow recomputes the stall walk's withdrawal rather than copying it [wr261204-y10.1]", () => {
  const { row, line } = STALL;
  assert.equal(row.withdraw_px, 32);
  const out = rescoreRow({ ...row, withdraw_px: 5, withdraw_start_ms: 1 }, line);
  assert.ok(near(out.withdraw_px, row.withdraw_px), `withdraw_px ${out.withdraw_px}`);
  assert.ok(
    near(out.withdraw_start_ms, row.withdraw_start_ms),
    `withdraw_start_ms ${out.withdraw_start_ms}`,
  );
});

test("rescoreRow recomputes a door row's off_tile at its exit tile, whatever end the line holds [wr261204-y10.1]", () => {
  const { row, line } = DOOR;
  assert.equal(row.off_tile, 1);
  assert.equal(rescoreRow({ ...row, off_tile: 0 }, line).off_tile, 1);
  // An end on B's last drawn tile would give 0 by the final rest: the exit tile still rules.
  const last = line.framesB.at(-1);
  const withEnd = { ...line, end: { x: last[1], y: last[2] } };
  assert.equal(rescoreRow({ ...row, off_tile: 0 }, withEnd).off_tile, 1);
});

test("a line with an end re-scores off_tile from it; a line without keeps the row's own [wr261204-y10.1]", () => {
  const { row, line } = PRESS;
  assert.equal(line.end, undefined);
  assert.equal(rescoreRow({ ...row, off_tile: 7 }, line).off_tile, 7);
  const last = line.framesB.at(-1);
  for (const end of [
    { x: last[1], y: last[2] },
    { x: last[1] + 3, y: last[2] },
  ]) {
    const want = offTile({ keys: line.fired, framesB: line.framesB, end, stepMs: 200, tilePx: 32 });
    const out = rescoreRow({ ...row, off_tile: 7 }, { ...line, end });
    assert.equal(out.off_tile, want, JSON.stringify(end));
  }
});

/** The measure columns a re-score must recompute, not copy from the row. */
const RECOMPUTED = [
  'first_px_ms',
  'stop_recoil_runs_3px',
  'turn_recoils_3px',
  'interior_recoils_3px',
  'turns',
  'interior_stops',
  'overshoot_px',
  'standstills_50',
  'excess_50',
  'straight_moves',
  'compressed_moves',
];

for (const [name, walk] of [
  ['press', WALKS[12]],
  ['turn', WALKS[13]],
]) {
  test(`rescoreRow recomputes every measure column of the ${name} walk from its frames, not the row [wr261204-y10.1]`, () => {
    const { row, line } = walk;
    const doctored = { ...row };
    for (const key of RECOMPUTED) {
      doctored[key] = typeof row[key] === 'number' ? row[key] + 7 : 999;
    }
    const out = rescoreRow(doctored, line);
    for (const key of RECOMPUTED) {
      assert.ok(
        near(out[key], row[key]),
        `${labelOf(row)} ${key}: ${out[key]}, recorded ${row[key]}`,
      );
    }
  });
}

test("rescoreRow's first_px_ms follows the frames: B's frames 40 ms later give 40 ms more [wr261204-y10.1]", () => {
  const { row, line } = PRESS;
  assert.ok(Number.isFinite(row.first_px_ms), `recorded ${row.first_px_ms}`);
  const later = { ...line, framesB: line.framesB.map((f) => [f[0] + 40, ...f.slice(1)]) };
  const out = rescoreRow(row, later);
  assert.ok(
    Math.abs(out.first_px_ms - (row.first_px_ms + 40)) <= 1e-6,
    `${out.first_px_ms}, recorded ${row.first_px_ms}`,
  );
});

test("a line whose end is not a tile keeps the row's own off_tile; a tile end recomputes it [wr261204-y10.1]", () => {
  const { row, line } = PRESS;
  const last = line.framesB.at(-1);
  const tileEnd = { x: last[1], y: last[2] };
  const want = offTile({
    keys: line.fired,
    framesB: line.framesB,
    end: tileEnd,
    stepMs: 200,
    tilePx: 32,
  });
  assert.notEqual(want, 1);
  assert.equal(rescoreRow({ ...row, off_tile: 1 }, { ...line, end: tileEnd }).off_tile, want);
  for (const end of [{}, [], { x: 3 }]) {
    const out = rescoreRow({ ...row, off_tile: 1 }, { ...line, end });
    assert.equal(out.off_tile, 1, JSON.stringify(end));
  }
});

test("a line whose end has one finite coordinate keeps the row's own off_tile [wr261204-y10.1]", () => {
  const { row, line } = PRESS;
  // off_tile is 0, 1 or null from the frames: 7 is the row's own.
  const last = line.framesB.at(-1);
  const tileEnd = { x: last[1], y: last[2] };
  assert.notEqual(rescoreRow({ ...row, off_tile: 7 }, { ...line, end: tileEnd }).off_tile, 7);
  for (const end of [{ x: 1 }, { y: 1 }, { x: 1, y: null }, { x: Number.NaN, y: 1 }]) {
    const out = rescoreRow({ ...row, off_tile: 7 }, { ...line, end });
    assert.equal(out.off_tile, 7, String([end.x, end.y]));
  }
});

test('a row with stall_start_ms absent or null keeps its own withdraw_px and withdraw_start_ms [wr261204-y10.1]', () => {
  const { row, line } = STALL;
  const absent = { ...row, withdraw_px: 5, withdraw_start_ms: 1 };
  delete absent.stall_start_ms;
  const nulled = { ...row, stall_start_ms: null, withdraw_px: 5, withdraw_start_ms: 1 };
  for (const [label, doctored] of [
    ['absent', absent],
    ['null', nulled],
  ]) {
    const out = rescoreRow(doctored, line);
    assert.equal(out.withdraw_px, 5, label);
    assert.equal(out.withdraw_start_ms, 1, label);
  }
});

test('a row whose stall starts at its keydown has its withdrawal measured from the keydown [wr261204-y10.1]', () => {
  const { row, line } = STALL;
  // From the stall start the frames give a 32 px run starting 2109.8 ms in.
  assert.equal(row.withdraw_px, 32);
  assert.ok(row.stall_start_ms > 0, `recorded stall_start_ms ${row.stall_start_ms}`);
  const atKeydown = { ...row, stall_start_ms: 0, withdraw_px: 5, withdraw_start_ms: 1 };
  const out = rescoreRow(atKeydown, line);
  // The window from the keydown holds the stall's window, so its longest run is at least 32 px
  // and its first 3 px run starts no later than that run, measured from the keydown.
  assert.ok(out.withdraw_px >= 32, `withdraw_px ${out.withdraw_px}`);
  assert.ok(Number.isFinite(out.withdraw_start_ms), `withdraw_start_ms ${out.withdraw_start_ms}`);
  assert.ok(
    out.withdraw_start_ms <= row.stall_start_ms + row.withdraw_start_ms + 1e-6,
    `withdraw_start_ms ${out.withdraw_start_ms}`,
  );
  const want = withdrawal({
    walk: measuredWalk(line.walk, line.tiles, line.aborted).walk,
    keys: line.fired,
    framesB: line.framesB,
    fromT: row.keydown_epoch_ms,
    tilePx: 32,
  });
  assert.notDeepEqual([want.maxPx, want.startMs], [5, 1]);
  assert.deepEqual([out.withdraw_px, out.withdraw_start_ms], [want.maxPx, want.startMs]);
});

test('a door-walk row whose line has no integer effectIndex is refused [wr261204-y10.1]', () => {
  const { row, line } = DOOR_WALKS[0];
  for (const effectIndex of ['deleted', null, 7.5, '7']) {
    const walk = { ...line.walk };
    if (effectIndex === 'deleted') delete walk.effectIndex;
    else walk.effectIndex = effectIndex;
    assert.throws(() => rescoreRow(row, { ...line, walk }), Error, String(effectIndex));
  }
});

/** A door burst row: its line holds no frames. */
const burstRow = () => ({
  ...structuredClone(DOOR.row),
  row_key: 'door:burst',
  walk_k: 7,
  off_tile: 3,
  excess_50: 4,
});
const burstLine = () => ({ cell: DOOR.row.cell, walk_k: 7, attempt: 1, warmup: false });

test('a burst row comes back as it is [wr261204-y10.1]', () => {
  const row = burstRow();
  assert.deepEqual(rescoreRow(row, burstLine()), burstRow());
});

// ---------- rescoreRow on a crowd row ----------

const DIRV = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };

function mkWalk({ start, legs }) {
  let end = start;
  for (const { dir, steps } of legs)
    end = { x: end.x + DIRV[dir][0] * steps, y: end.y + DIRV[dir][1] * steps };
  return {
    k: 0,
    warmup: false,
    seed: 1,
    cls: 'straight',
    start,
    startFacing: legs[0].dir,
    legs,
    turnKinds: [],
    bump: false,
    tapMs: null,
    pause: null,
    releasePhase: 0.5,
    bumpHoldMs: null,
    restOffsetMs: 0,
    reposition: null,
    end,
    endFacing: legs[legs.length - 1].dir,
    steps: legs.reduce((s, l) => s + l.steps, 0),
  };
}

/** B's frames every 20 ms from 400 to 3400 ms, linear between keyframes 't x y, …'. */
function framesB(spec) {
  const keys = spec.split(',').map((p) => p.trim().split(/\s+/).map(Number));
  const at = (t) => {
    if (t <= keys[0][0]) return [keys[0][1], keys[0][2]];
    for (let i = 1; i < keys.length; i += 1) {
      if (t <= keys[i][0]) {
        const [t0, x0, y0] = keys[i - 1];
        const [t1, x1, y1] = keys[i];
        const f = (t - t0) / (t1 - t0);
        return [x0 + (x1 - x0) * f, y0 + (y1 - y0) * f];
      }
    }
    const last = keys[keys.length - 1];
    return [last[1], last[2]];
  };
  const rows = [];
  for (let t = 400; t <= 3400; t += 20) rows.push([t, ...at(t), 'interpolate', 220, 230, 1]);
  return rows;
}

const STRAIGHT = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 5 }] });
const KEYS = [
  { t: 1000, down: ['East'], up: [] },
  { t: 1900, down: [], up: ['East'] },
];
const ownStep = (at_ms, gapMs) => ({
  at_ms,
  kind: 'step',
  dir: 'East',
  seq: 1,
  slide_end_ms: at_ms - gapMs,
});
const crowdLine = (w4FramesB = framesB('1165 5 7, 1665 7.5 7, 1805 7.5 7, 2305 10 7')) => ({
  cell: 'night.crowd.local.30.p1.tuning.nostall.j3',
  walk_k: 2,
  attempt: 1,
  warmup: false,
  walkers: [
    {
      walker: 'w3',
      walk: STRAIGHT,
      keys: KEYS,
      sends: [],
      frames_b: framesB('1165 5 7, 2165 10 7'),
      end: { x: 10, y: 7 },
    },
    {
      walker: 'w4',
      walk: STRAIGHT,
      keys: KEYS,
      sends: [ownStep(1600, 10)],
      frames_b: w4FramesB,
      end: { x: 9, y: 7 },
    },
  ],
});
const crowdRow = (over = {}) => ({
  stage: 'night',
  cell: 'night.crowd.local.30.p1.tuning.nostall.j3',
  row_key: 'crowd:3',
  protocol: 'crowd',
  link: 'local',
  rate_hz: 30,
  walk_k: 2,
  attempt: 1,
  warmup: false,
  seed: 0,
  walker: 'w4',
  stall_start_ms: null,
  keydown_epoch_ms: 1000,
  off_tile: 5,
  excess_50: 9,
  standstills_50: 9,
  straight_moves: 99,
  ...over,
});
const scriptedOf = (w, row) => ({
  ...row,
  ...measureScriptedWalk({
    walk: w.walk,
    keys: w.keys,
    framesB: w.frames_b,
    sends: w.sends,
    stepMs: 200,
    tilePx: 32,
    frameMs: frameMsOf(row),
  }),
  off_tile: offTile({ keys: w.keys, framesB: w.frames_b, end: w.end, stepMs: 200, tilePx: 32 }),
});

test("a crowd row takes its own walker's scripted measures and off_tile from the line [wr261204-y10.1]", () => {
  const line = crowdLine();
  const row = crowdRow();
  const want = scriptedOf(line.walkers[1], row);
  assert.deepEqual(rescoreRow(row, line), want);
  assert.notDeepEqual(scriptedOf(line.walkers[0], row), want);
});

test('a crowd row whose walker the line lacks is refused; one with no frames of B comes back as it is [wr261204-y10.1]', () => {
  assert.throws(() => rescoreRow(crowdRow({ walker: 'w9' }), crowdLine()), Error);
  const row = crowdRow();
  assert.deepEqual(rescoreRow(row, crowdLine([])), crowdRow());
});

// ---------- rescoreRows ----------

const linesFrom = (map) => (cellId) => map[cellId] ?? [];

test("rescoreRows re-scores each row from its cell's line, in order [wr261204-y10.1]", () => {
  const rows = [PRESS.row, DOOR_WALKS[0].row, STALL.row];
  const out = rescoreRows(
    rows,
    linesFrom({
      [PRESS.row.cell]: [PRESS.line],
      [DOOR_WALKS[0].row.cell]: [DOOR_WALKS[0].line],
      [STALL.row.cell]: [STALL.line],
    }),
  );
  assert.deepEqual(out, [
    rescoreRow(PRESS.row, PRESS.line),
    rescoreRow(DOOR_WALKS[0].row, DOOR_WALKS[0].line),
    rescoreRow(STALL.row, STALL.line),
  ]);
});

test("a row's line is the last of its cell's lines with its walk_k, attempt and warmup [wr261204-y10.1]", () => {
  const { row, line } = DOOR_WALKS[0];
  // Another cell's recorded walk, relabelled as this walk's line.
  const other = { ...DOOR_WALKS[2].line, cell: line.cell, walk_k: 0, attempt: 1, warmup: false };
  const fromLine = rescoreRow(row, line);
  const fromOther = rescoreRow(row, other);
  assert.notDeepEqual(fromLine, fromOther);
  const pick = (lines) => rescoreRows([row], linesFrom({ [row.cell]: lines }))[0];
  assert.deepEqual(pick([other, line]), fromLine);
  assert.deepEqual(pick([line, other]), fromOther);
  assert.deepEqual(pick([line, { ...other, warmup: true }]), fromLine, 'a warm-up line');
  assert.deepEqual(pick([line, { ...other, attempt: 2 }]), fromLine, "another attempt's line");
  assert.deepEqual(pick([line, { ...other, walk_k: 1 }]), fromLine, "another walk's line");
});

test('rescoreRows refuses a row with no line, naming its cell and walk [wr261204-y10.1]', () => {
  const row = { ...DOOR.row, walk_k: 37 };
  const line = { ...DOOR.line, walk_k: 37 };
  assert.doesNotThrow(() => rescoreRows([row], linesFrom({ [row.cell]: [line] })));
  for (const lines of [[], [{ ...line, walk_k: 38 }], [{ ...line, warmup: true }]]) {
    assert.throws(
      () => rescoreRows([row], linesFrom({ [row.cell]: lines })),
      (e) => e instanceof Error && e.message.includes(row.cell) && e.message.includes('37'),
    );
  }
});

test('a burst row needs no line [wr261204-y10.1]', () => {
  const out = rescoreRows([burstRow(), PRESS.row], linesFrom({ [PRESS.row.cell]: [PRESS.line] }));
  assert.deepEqual(out, [burstRow(), rescoreRow(PRESS.row, PRESS.line)]);
});

// ---------- the night compared with itself re-scored ----------

test("the excerpt re-scored differs from its record only in the door walk's excess and compressed share [wr261204-y10.2]", () => {
  const recorded = WALKS.map((w) => w.row);
  const rescored = WALKS.map(({ row, line }) => rescoreRow(row, line));
  const cells = recorded.map((r) => ({ row_key: r.row_key, link: r.link, rate_hz: r.rate_hz }));
  const out = compareNights(toWalkRecords(recorded), toWalkRecords(rescored), cells, {
    seed: 'x',
  });
  const recounted = ['excess_stand', 'compressed_share'];
  for (const p of out.per_cell) {
    if (p.cell.row_key === 'door-walk' && recounted.includes(p.measure)) continue;
    assert.deepEqual(
      [p.differing, p.only_current, p.only_baseline],
      [0, 0, 0],
      `${p.cell.row_key} ${p.cell.link} ${p.cell.rate_hz} ${p.measure}`,
    );
  }
  const shares = out.per_cell.filter(
    (p) => p.cell.row_key === 'door-walk' && p.measure === 'compressed_share',
  );
  assert.equal(shares.length, 12);
  assert.ok(shares.every((p) => p.n_pairs === 1 && p.differing === 1));
  assert.ok(
    out.per_cell.some((p) => p.cell.row_key === 'stall:held25' && p.measure === 'withdraw_px'),
  );
});
