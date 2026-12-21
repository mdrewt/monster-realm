// measures.mjs: the per-walk measures of docs/remote-timeline.md "Measures on any path of the
// mix", on synthetic frame streams of A's own avatar and B's drawing of the walker.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import * as measures from './measures.mjs';
import { measureWalk, ownTileTimes, withdrawal } from './measures.mjs';
import { measuredWalk } from './walks.mjs';
import { pathTiles } from './zone-map.mjs';

// Synthetic frames every 20 ms (passed as frameMs). Tolerances: one frame for times, 0.5 px for
// distances, as frame sampling allows.
const FRAME = 20;
const T_TOL = 20;
const PX_TOL = 0.5;
const DIRV = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };
const OPPOSITE = { North: 'South', South: 'North', East: 'West', West: 'East' };
const OUTPUT_KEYS =
  `first_px_ms overshoot_px stop_recoil_runs_3px stop_recoil_runs_8px stop_recoil_max_px
  settle_back_px release_to_rest_ms a_release_to_rest_ms turns turn_overshoots turn_overshoot_max_px
  turn_recoils_3px turn_recoils_8px interior_stops interior_recoils_3px standstills_50 standstills_100
  a_standstills_50 a_standstills_100 excess_50 excess_100 standstill_max_ms window_tiles slews places
  straight_moves compressed_moves delta_keydown_ms delta_median_ms clock_err_max_ms long_frames_a
  long_frames_b frame_median_a_ms frame_median_b_ms`
    .trim()
    .split(/\s+/);
const STAND_KEYS = [
  'standstills_50',
  'standstills_100',
  'a_standstills_50',
  'a_standstills_100',
  'excess_50',
  'excess_100',
];

function mkWalk({ cls = 'straight', start, legs, pause = null, releasePhase = 0.5 }) {
  let end = start;
  for (const { dir, steps } of legs)
    end = { x: end.x + DIRV[dir][0] * steps, y: end.y + DIRV[dir][1] * steps };
  return {
    k: 0,
    warmup: false,
    seed: 1,
    cls,
    start,
    startFacing: legs[0].dir,
    legs,
    turnKinds: legs.slice(1).map((l, i) => (OPPOSITE[legs[i].dir] === l.dir ? 180 : 90)),
    bump: false,
    tapMs: null,
    pause,
    releasePhase,
    bumpHoldMs: null,
    restOffsetMs: 0,
    reposition: null,
    end,
    endFacing: legs[legs.length - 1].dir,
    steps: legs.reduce((s, l) => s + l.steps, 0),
  };
}

// Keyframes written 't x y, t x y, …'.
const kf = (s) => s.split(',').map((p) => p.trim().split(/\s+/).map(Number));

// Drawn position at t: linear between keyframes, held before the first and after the last.
function at(frames, t) {
  if (t <= frames[0][0]) return [frames[0][1], frames[0][2]];
  for (let i = 1; i < frames.length; i++) {
    const [t1, x1, y1] = frames[i];
    if (t === t1) return [x1, y1];
    if (t < t1) {
      const [t0, x0, y0] = frames[i - 1];
      const f = (t - t0) / (t1 - t0);
      return [x0 + (x1 - x0) * f, y0 + (y1 - y0) * f];
    }
  }
  const last = frames[frames.length - 1];
  return [last[1], last[2]];
}

function track(keys, { from = 400, to = 3400, drop = [] } = {}) {
  const rows = [];
  for (let t = from; t <= to; t += FRAME) if (!drop.includes(t)) rows.push([t, ...at(keys, t)]);
  return rows;
}

function trackB(keys, opts = {}, extra = () => ({})) {
  return track(keys, opts).map(([t, x, y], i) => {
    const e = { branch: 'interpolate', delayMs: 220, deltaMs: 230, clockErrMs: 1, ...extra(t, i) };
    return [t, x, y, e.branch, e.delayMs, e.deltaMs, e.clockErrMs];
  });
}

const measure = ({ walk, keys, a, b, frameMs = FRAME }) =>
  measureWalk({ walk, keys, framesA: a, framesB: b, stepMs: 200, tilePx: 32, frameMs });

function near(actual, want, tol, label) {
  assert.equal(typeof actual, 'number', `${label}: ${actual} is not a number`);
  assert.ok(Math.abs(actual - want) <= tol, `${label}: ${actual}, want ${want} +/- ${tol}`);
}

const down = (t, ...dirs) => ({ t, down: dirs, up: [] });
const up = (t, ...dirs) => ({ t, down: [], up: dirs });
const turn = (t, from, to) => ({ t, down: [to], up: [from] });

// A straight walk of 5 tiles East from (5, 7); A moves 5 ms after the keydown, B 165 ms after.
const STRAIGHT = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 5 }] });
const K_STRAIGHT = [down(1000, 'East'), up(1900, 'East')];
const A_STRAIGHT = kf('1005 5 7, 2005 10 7');
const B_STRAIGHT = '1165 5 7, 2165 10 7';
const straightWith = (b, a = A_STRAIGHT, keys = K_STRAIGHT) =>
  measure({ walk: STRAIGHT, keys, a: track(a), b: trackB(kf(b)) });

const ONE = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 1 }] });
const oneTile = () =>
  measure({
    walk: ONE,
    keys: [down(1000, 'East'), up(1100, 'East')],
    a: track(kf('1005 5 7, 1205 6 7')),
    b: trackB(kf('1165 5 7, 1365 6 7')),
  });

test('wr261204-y4.8: every output key is present, each a number or null', () => {
  for (const r of [straightWith(B_STRAIGHT), oneTile()]) {
    for (const key of OUTPUT_KEYS) {
      assert.ok(Object.hasOwn(r, key), `${key} is missing`);
      const v = r[key];
      assert.ok(v === null || (typeof v === 'number' && Number.isFinite(v)), `${key}: ${v}`);
    }
  }
});

test('wr261204-y4.8: a clean straight walk has no overshoot, recoil or stand-still, and its moves and rest', () => {
  const r = straightWith(B_STRAIGHT);
  near(r.first_px_ms, 180, T_TOL, 'first_px_ms');
  near(r.overshoot_px, 0, PX_TOL, 'overshoot_px');
  near(r.settle_back_px, 0, PX_TOL, 'settle_back_px');
  assert.equal(r.stop_recoil_runs_3px, 0);
  assert.equal(r.stop_recoil_runs_8px, 0);
  near(r.stop_recoil_max_px, 0, PX_TOL, 'stop_recoil_max_px');
  assert.equal(r.turns, 0);
  assert.equal(r.window_tiles, 4);
  for (const key of STAND_KEYS) assert.equal(r[key], 0, key);
  assert.equal(r.slews, 0);
  assert.equal(r.places, 0);
  // Moves 2 to 4 of 5 are straight, each drawn in 200 ms.
  assert.equal(r.straight_moves, 3);
  assert.equal(r.compressed_moves, 0);
  near(r.release_to_rest_ms, 280, T_TOL, 'release_to_rest_ms');
  near(r.a_release_to_rest_ms, 120, T_TOL, 'a_release_to_rest_ms');
  assert.equal(r.long_frames_a, 0);
  assert.equal(r.long_frames_b, 0);
  near(r.frame_median_a_ms, 20, 1e-9, 'frame_median_a_ms');
  near(r.frame_median_b_ms, 20, 1e-9, 'frame_median_b_ms');
  assert.equal(r.delta_keydown_ms, 230);
  assert.equal(r.clock_err_max_ms, 1);
});

test('wr261204-y4.8: the first pixel is the first B frame a whole pixel off the start tile', () => {
  // B creeps 0.75 px in its first 100 ms, then walks: any movement at all would read 180 ms.
  const r = straightWith('1165 5 7, 1265 5.0234375 7, 2265 10 7');
  near(r.first_px_ms, 280, T_TOL, 'first_px_ms');
});

test("wr261204-y4.8: a B frame at the keydown's own instant already 1 px off counts: first pixel 0 ms", () => {
  const r = straightWith('1000 5.03125 7, 2000 10 7');
  assert.equal(r.first_px_ms, 0);
});

test('wr261204-y4.8: a B frame exactly 1 px off is the first pixel; 0.5 px off before it is not', () => {
  // Frames: 1260 is 0.5 px off, 1280 exactly 1 px.
  const r = straightWith('1160 5 7, 1260 5.015625 7, 1280 5.03125 7, 2280 10 7');
  assert.equal(r.first_px_ms, 280);
});

test('wr261204-y4.8: the first pixel is null when B never moves', () => {
  assert.equal(straightWith('1165 5 7').first_px_ms, null);
});

test('wr261204-y4.8: an overshoot at the stop and its settle-back, one recoil run, and rest after it', () => {
  const r = straightWith(`${B_STRAIGHT}, 2280 10.5 7, 2480 10 7`);
  near(r.overshoot_px, 16, PX_TOL, 'overshoot_px');
  near(r.settle_back_px, 16, PX_TOL, 'settle_back_px');
  assert.equal(r.stop_recoil_runs_3px, 1);
  assert.equal(r.stop_recoil_runs_8px, 1);
  near(r.stop_recoil_max_px, 16, PX_TOL, 'stop_recoil_max_px');
  near(r.release_to_rest_ms, 580, T_TOL, 'release_to_rest_ms');
});

test('wr261204-y4.8: the overshoot is 0, never negative, when B stops short of the last tile', () => {
  const r = straightWith('1165 5 7, 2165 9.5 7');
  assert.equal(r.overshoot_px, 0);
});

test('wr261204-y4.8: settle-back is taken after the furthest point; each backward run is its own recoil', () => {
  const r = straightWith(`${B_STRAIGHT}, 2240 10.25 7, 2280 10.125 7, 2380 10.5 7, 2580 10 7`);
  near(r.overshoot_px, 16, PX_TOL, 'overshoot_px');
  near(r.settle_back_px, 16, PX_TOL, 'settle_back_px');
  assert.equal(r.stop_recoil_runs_3px, 2);
  assert.equal(r.stop_recoil_runs_8px, 1);
  near(r.stop_recoil_max_px, 16, PX_TOL, 'stop_recoil_max_px');
});

test('wr261204-y4.8: a stop recoil counts from 3 px and again from 8 px', () => {
  const sized = (px) => straightWith(`${B_STRAIGHT}, 2200 ${10 + px / 32} 7, 2400 10 7`);
  const r4 = sized(4);
  assert.equal(r4.stop_recoil_runs_3px, 1);
  assert.equal(r4.stop_recoil_runs_8px, 0);
  near(r4.stop_recoil_max_px, 4, PX_TOL, '4 px max');
  const r9 = sized(9);
  assert.equal(r9.stop_recoil_runs_3px, 1);
  assert.equal(r9.stop_recoil_runs_8px, 1);
  near(r9.stop_recoil_max_px, 9, PX_TOL, '9 px max');
  // A 2 px run is under both thresholds but is still the longest run ("Largest" holds sub-3 px runs).
  const r2 = sized(2);
  assert.equal(r2.stop_recoil_runs_3px, 0);
  assert.equal(r2.stop_recoil_runs_8px, 0);
  near(r2.stop_recoil_max_px, 2, PX_TOL, '2 px max');
  near(r2.overshoot_px, 2, PX_TOL, '2 px overshoot');
});

test('wr261204-y4.8: a backward run before the last key release is not a stop recoil; after it, it is', () => {
  // B draws a 10 px backward run at 1500-1600 ms, mid-walk.
  const b = '1165 5 7, 1500 6.675 7, 1600 6.3625 7, 2327.5 10 7';
  const before = straightWith(b);
  assert.equal(before.stop_recoil_runs_3px, 0);
  assert.equal(before.stop_recoil_runs_8px, 0);
  const after = straightWith(b, A_STRAIGHT, [down(1000, 'East'), up(1400, 'East')]);
  assert.equal(after.stop_recoil_runs_3px, 1);
  assert.equal(after.stop_recoil_runs_8px, 1);
});

// B holds 7.5 for 140 ms: frames 1680-1800 unchanged.
const B_STAND = '1165 5 7, 1665 7.5 7, 1805 7.5 7, 2305 10 7';
const A_STAND = kf('1005 5 7, 1505 7.5 7, 1645 7.5 7, 2145 10 7');

test('wr261204-y4.8: a stand on B inside the window and none on A is an excess stand-still', () => {
  const r = straightWith(B_STAND);
  assert.equal(r.standstills_50, 1);
  assert.equal(r.standstills_100, 1);
  assert.equal(r.a_standstills_50, 0);
  assert.equal(r.a_standstills_100, 0);
  assert.equal(r.excess_50, 1);
  assert.equal(r.excess_100, 1);
  assert.equal(r.window_tiles, 4);
  // 120 ms first to last unchanged frame, 140 ms to the next change: allow a frame either side.
  assert.ok(
    r.standstill_max_ms >= 100 && r.standstill_max_ms <= 160,
    `standstill_max_ms ${r.standstill_max_ms}`,
  );
});

test('wr261204-y4.8: a stand of 50 to 100 ms counts at 50 ms only', () => {
  // Frames 1680-1740 unchanged: 60 ms first to last, 80 ms to the next change.
  const r = straightWith('1165 5 7, 1665 7.5 7, 1745 7.5 7, 2245 10 7');
  assert.equal(r.standstills_50, 1);
  assert.equal(r.standstills_100, 0);
  assert.equal(r.excess_50, 1);
  assert.equal(r.excess_100, 0);
});

test('wr261204-y4.8: the same stand on both pages is no excess', () => {
  const r = straightWith(B_STAND, A_STAND);
  assert.equal(r.standstills_50, 1);
  assert.equal(r.standstills_100, 1);
  assert.equal(r.a_standstills_50, 1);
  assert.equal(r.a_standstills_100, 1);
  assert.equal(r.excess_50, 0);
  assert.equal(r.excess_100, 0);
});

test("wr261204-y4.8: the excess is 0, never negative, where A's count is the greater", () => {
  const r = straightWith(B_STRAIGHT, A_STAND);
  assert.equal(r.standstills_50, 0);
  assert.equal(r.a_standstills_50, 1);
  assert.equal(r.excess_50, 0);
  assert.equal(r.excess_100, 0);
});

test('wr261204-y4.8: a stand before progress passes one tile, or the rest after the end, is not counted', () => {
  // B holds 0.6 tile along for 140 ms, then rests on the last tile for over a second.
  const r = straightWith('1165 5 7, 1285 5.6 7, 1425 5.6 7, 2305 10 7');
  assert.equal(r.standstills_50, 0);
  assert.equal(r.standstills_100, 0);
  assert.equal(r.excess_50, 0);
});

test('wr261204-y4.8: a position drawn for one frame only is not a stand-still, however long the frame', () => {
  // Frames 1720 and 1740 dropped: the 1700 position stays on screen 60 ms, in one frame.
  const b = trackB(kf(B_STRAIGHT), { drop: [1720, 1740] });
  const r = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: track(A_STRAIGHT), b });
  assert.equal(r.standstills_50, 0);
});

test('wr261204-y4.8: a walk of exactly 2 steps has a 1-tile stand-still window', () => {
  const two = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 2 }] });
  const r = measure({
    walk: two,
    keys: [down(1000, 'East'), up(1300, 'East')],
    a: track(kf('1005 5 7, 1405 7 7')),
    b: trackB(kf('1165 5 7, 1565 7 7')),
  });
  assert.equal(r.window_tiles, 1);
  for (const key of ['standstill_max_ms', ...STAND_KEYS])
    assert.equal(typeof r[key], 'number', `${key}: ${r[key]}`);
});

test('wr261204-y4.8: a walk of one tile has no stand-still window: those keys are null', () => {
  const r = oneTile();
  for (const key of ['window_tiles', 'standstill_max_ms', ...STAND_KEYS])
    assert.equal(r[key], null, key);
  near(r.first_px_ms, 180, T_TOL, 'first_px_ms still applies');
  near(r.overshoot_px, 0, PX_TOL, 'overshoot_px still applies');
});

// East 4 to the corner (9, 7), then North 3 to (9, 4).
const T90 = mkWalk({
  start: { x: 5, y: 7 },
  legs: [
    { dir: 'East', steps: 4 },
    { dir: 'North', steps: 3 },
  ],
});
const K_T90 = [down(1000, 'East'), turn(1805, 'East', 'North'), up(2400, 'North')];
const t90With = (b, keys = K_T90) =>
  measure({ walk: T90, keys, a: track(kf('1005 5 7, 1805 9 7, 2405 9 4')), b: trackB(kf(b)) });

test('wr261204-y4.8: a clean 90 degree turn has no turn overshoot or recoil', () => {
  const r = t90With('1165 5 7, 1965 9 7, 2565 9 4');
  assert.equal(r.turns, 1);
  assert.equal(r.turn_overshoots, 0);
  near(r.turn_overshoot_max_px, 0, PX_TOL, 'turn_overshoot_max_px');
  assert.equal(r.turn_recoils_3px, 0);
  assert.equal(r.turn_recoils_8px, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
  near(r.overshoot_px, 0, PX_TOL, 'overshoot_px');
});

test('wr261204-y4.8: B drawn 6 px past a 90 degree corner is one turn overshoot of 6 px, not a recoil', () => {
  const r = t90With('1165 5 7, 1965 9 7, 2000 9.1875 7, 2200 9 6, 2600 9 4');
  assert.equal(r.turns, 1);
  assert.equal(r.turn_overshoots, 1);
  near(r.turn_overshoot_max_px, 6, PX_TOL, 'turn_overshoot_max_px');
  assert.equal(r.turn_recoils_3px, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
});

test('wr261204-y4.8: a corner drawn exactly 1 px past is a turn overshoot; 0.5 px is not', () => {
  const past = (x) => t90With(`1165 5 7, 1960 9 7, 1980 ${x} 7, 2000 9 7, 2600 9 4`);
  assert.equal(past(9.03125).turn_overshoots, 1);
  assert.equal(past(9.015625).turn_overshoots, 0);
});

test("wr261204-y4.8: a backward run on the incoming leg after the turn's keydown is a turn recoil", () => {
  // 10 px backward at 1880-1980 ms, still on the first leg.
  const b = '1165 5 7, 1880 8.575 7, 1980 8.2625 7, 2120 9 7, 2720 9 4';
  const r = t90With(b);
  assert.equal(r.turn_recoils_3px, 1);
  assert.equal(r.turn_recoils_8px, 1);
  assert.equal(r.turn_overshoots, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
  // With the turn's keydown after that run, it is not a turn recoil.
  const later = t90With(b, [down(1000, 'East'), turn(1990, 'East', 'North'), up(2400, 'North')]);
  assert.equal(later.turn_recoils_3px, 0);
});

// East 4 to the corner (9, 7), then back West 3 to (6, 7).
const REV = mkWalk({
  start: { x: 5, y: 7 },
  legs: [
    { dir: 'East', steps: 4 },
    { dir: 'West', steps: 3 },
  ],
});
const revWith = (b) =>
  measure({
    walk: REV,
    keys: [down(1000, 'East'), turn(1805, 'East', 'West'), up(2400, 'West')],
    a: track(kf('1005 5 7, 1805 9 7, 2405 6 7')),
    b: trackB(kf(b)),
  });

test('wr261204-y4.8: a reversal drawn cleanly has no turn recoil and no stop recoil', () => {
  const r = revWith('1165 5 7, 1965 9 7, 2565 6 7');
  assert.equal(r.turns, 1);
  assert.equal(r.turn_recoils_3px, 0);
  assert.equal(r.turn_recoils_8px, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
  assert.equal(r.stop_recoil_runs_8px, 0);
  assert.equal(r.turn_overshoots, 0);
  near(r.overshoot_px, 0, PX_TOL, 'overshoot_px');
});

test('wr261204-y4.8: a reversal drawn 6 px past its corner is a turn overshoot; the way back is no recoil', () => {
  const r = revWith('1165 5 7, 1965 9 7, 2000 9.1875 7, 2600 6 7');
  assert.equal(r.turn_overshoots, 1);
  near(r.turn_overshoot_max_px, 6, PX_TOL, 'turn_overshoot_max_px');
  assert.equal(r.turn_recoils_3px, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
});

test("wr261204-y4.8: a reversal's turn recoils are the backward runs before its furthest point", () => {
  const r = revWith('1165 5 7, 1880 8.575 7, 1980 8.2625 7, 2120 9 7, 2720 6 7');
  assert.equal(r.turn_recoils_3px, 1);
  assert.equal(r.turn_recoils_8px, 1);
  assert.equal(r.stop_recoil_runs_3px, 0);
});

// stop-go-real: East 8 from (3, 7), the interior stop on (7, 7) after 4 steps.
const SG = mkWalk({
  cls: 'stop-go-real',
  start: { x: 3, y: 7 },
  legs: [{ dir: 'East', steps: 8 }],
  pause: { afterSteps: 4, regime: 'real', releasePhase: 0.3, repressAfterMs: 540 },
});
const K_SG = [down(1000, 'East'), up(1865, 'East'), down(2405, 'East'), up(3060, 'East')];
const A_SG = kf('1005 3 7, 1805 7 7, 2405 7 7, 3205 11 7');
const sgWith = (b) =>
  measure({ walk: SG, keys: K_SG, a: track(A_SG, { to: 4400 }), b: trackB(kf(b), { to: 4400 }) });

test("wr261204-y4.8: a stop-go walk's interior stand is left out on both pages", () => {
  const r = sgWith('1165 3 7, 1965 7 7, 2565 7 7, 3365 11 7');
  assert.equal(r.interior_stops, 1);
  assert.equal(r.window_tiles, 7);
  for (const key of STAND_KEYS) assert.equal(r[key], 0, key);
  assert.equal(r.interior_recoils_3px, 0);
  assert.equal(r.stop_recoil_runs_3px, 0);
});

test('wr261204-y4.8: a stand 2 px short of the interior stop tile is counted', () => {
  const r = sgWith('1165 3 7, 1952.5 6.9375 7, 2552.5 6.9375 7, 3365 11 7');
  assert.equal(r.standstills_50, 1);
  assert.equal(r.standstills_100, 1);
  assert.equal(r.a_standstills_50, 0);
  assert.equal(r.excess_50, 1);
});

test('wr261204-y4.8: a backward run at the interior stop is an interior recoil, not a stop recoil', () => {
  const r = sgWith('1165 3 7, 1965 7 7, 2000 7.1875 7, 2060 7 7, 2565 7 7, 3365 11 7');
  assert.equal(r.interior_stops, 1);
  assert.equal(r.interior_recoils_3px, 1);
  assert.equal(r.stop_recoil_runs_3px, 0);
  assert.equal(r.standstills_50, 0);
});

test("wr261204-y4.8: slews and places count B's changes to that branch from the first keydown", () => {
  const branchAt = (t) => {
    if ((t >= 600 && t < 700) || (t >= 1000 && t < 1100) || (t >= 1300 && t < 1400)) return 'slew';
    if ((t >= 1400 && t < 1500) || (t >= 1600 && t < 1700)) return 'place';
    return 'interpolate';
  };
  const b = trackB(kf(B_STRAIGHT), {}, (t) => ({ branch: branchAt(t) }));
  const r = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: track(A_STRAIGHT), b });
  assert.equal(r.slews, 2);
  assert.equal(r.places, 2);
});

test('wr261204-y4.8: a straight move drawn in 180 ms or less is compressed', () => {
  const r160 = straightWith('1165 5 7, 1565 7 7, 1725 8 7, 1965 9 7, 2165 10 7');
  assert.equal(r160.straight_moves, 3);
  assert.equal(r160.compressed_moves, 1);
  const r180 = straightWith('1165 5 7, 1565 7 7, 1745 8 7, 1965 9 7, 2165 10 7');
  assert.equal(r180.compressed_moves, 1);
});

test("wr261204-y4.8: the walk's first move is not a straight move, however short", () => {
  const r = straightWith('1165 5 7, 1325 6 7, 2165 10 7');
  assert.equal(r.straight_moves, 3);
  assert.equal(r.compressed_moves, 0);
});

test("wr261204-y4.8: Delta at the keydown is B's last frame at or before it", () => {
  const b = trackB(kf(B_STRAIGHT), {}, (t) => ({ deltaMs: t / 10 }));
  const a = track(A_STRAIGHT);
  const between = measure({ walk: STRAIGHT, keys: [down(1015, 'East'), up(1915, 'East')], a, b });
  assert.equal(between.delta_keydown_ms, 100);
  const onFrame = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b });
  assert.equal(onFrame.delta_keydown_ms, 100);
});

test("wr261204-y4.8: Delta's median skips frames without one", () => {
  const pattern = [230, 900, 900, null];
  const b = trackB(kf(B_STRAIGHT), {}, (_t, i) => ({ deltaMs: pattern[i % 4] }));
  const r = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: track(A_STRAIGHT), b });
  assert.equal(r.delta_median_ms, 900);
});

test("wr261204-y4.8: the clock's error is the largest absolute clockErrMs; Delta and clock are null without data", () => {
  const errAt = (t) => (t === 1500 ? -7.5 : t === 2000 ? 6 : t === 2500 ? null : 1);
  const b = trackB(kf(B_STRAIGHT), {}, (t) => ({ clockErrMs: errAt(t) }));
  const r = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: track(A_STRAIGHT), b });
  assert.equal(r.clock_err_max_ms, 7.5);
  const bare = trackB(kf(B_STRAIGHT), {}, () => ({ deltaMs: null, clockErrMs: null }));
  const none = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: track(A_STRAIGHT), b: bare });
  assert.equal(none.delta_keydown_ms, null);
  assert.equal(none.delta_median_ms, null);
  assert.equal(none.clock_err_max_ms, null);
});

test('wr261204-y4.8: long frames are gaps above one and a half nominal frames; the median frame interval', () => {
  const a = track(A_STRAIGHT, { drop: [1500, 2500] });
  const b = trackB(kf(B_STRAIGHT), { drop: [2000] });
  const r = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b, frameMs: FRAME });
  assert.equal(r.long_frames_a, 2);
  assert.equal(r.long_frames_b, 1);
  near(r.frame_median_a_ms, 20, 1e-9, 'frame_median_a_ms');
  near(r.frame_median_b_ms, 20, 1e-9, 'frame_median_b_ms');
  // A 40 ms gap is not long against a 33.3 ms nominal frame.
  const slow = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b, frameMs: 1000 / 30 });
  assert.equal(slow.long_frames_a, 0);
  assert.equal(slow.long_frames_b, 0);
});

test('wr261204-y4.8: a frame gap of exactly 1.5 frames is not long; just above it is', () => {
  const moved = (to) => track(A_STRAIGHT).map((f) => (f[0] === 1500 ? [to, f[1], f[2]] : f));
  const b = trackB(kf(B_STRAIGHT));
  const at30 = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: moved(1510), b });
  assert.equal(at30.long_frames_a, 0);
  const at31 = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: moved(1511), b });
  assert.equal(at31.long_frames_a, 1);
});

test('wr261204-y4.8: measureWalk refuses empty frames or keys without a keydown', () => {
  const a = track(A_STRAIGHT);
  const b = trackB(kf(B_STRAIGHT));
  assert.throws(() => measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: [], b }));
  assert.throws(() => measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b: [] }));
  assert.throws(() => measure({ walk: STRAIGHT, keys: [], a, b }));
  assert.throws(() => measure({ walk: STRAIGHT, keys: [up(1900, 'East')], a, b }));
  assert.doesNotThrow(() => measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b }));
});

test('wr261204-y4.8: the 20-step walk with a turn gives the figures of its older definition', () => {
  // Out: East 16 to (18, 7), North 4 to (18, 3). Both pages stand 200 ms on the corner; B draws
  // the walker half a tile past (18, 3) and back.
  const walk = {
    ...mkWalk({
      cls: 'protocol',
      start: { x: 2, y: 7 },
      legs: [
        { dir: 'East', steps: 16 },
        { dir: 'North', steps: 4 },
      ],
      releasePhase: 0,
    }),
    seed: 0,
  };
  const r = measure({
    walk,
    keys: [down(1000, 'East'), turn(4205, 'East', 'North'), up(5010, 'North')],
    a: track(kf('1005 2 7, 4205 18 7, 4405 18 7, 5205 18 3'), { to: 6400 }),
    b: trackB(kf('1165 2 7, 4365 18 7, 4565 18 7, 5365 18 3, 5480 18 2.5, 5780 18 3'), {
      to: 6400,
    }),
  });
  near(r.first_px_ms, 180, T_TOL, 'first_px_ms');
  near(r.overshoot_px, 16, PX_TOL, 'overshoot_px');
  near(r.settle_back_px, 16, PX_TOL, 'settle_back_px');
  assert.equal(r.stop_recoil_runs_3px, 1);
  assert.equal(r.stop_recoil_runs_8px, 1);
  near(r.stop_recoil_max_px, 16, PX_TOL, 'stop_recoil_max_px');
  assert.equal(r.turns, 1);
  assert.equal(r.turn_overshoots, 0);
  assert.equal(r.turn_recoils_3px, 0);
  assert.equal(r.turn_recoils_8px, 0);
  assert.equal(r.window_tiles, 19);
  assert.equal(r.standstills_50, 1);
  assert.equal(r.standstills_100, 1);
  assert.equal(r.a_standstills_50, 1);
  assert.equal(r.a_standstills_100, 1);
  assert.equal(r.excess_50, 0);
  assert.equal(r.excess_100, 0);
  // The second step to the last but one, without the two at the corner.
  assert.equal(r.straight_moves, 16);
  assert.equal(r.compressed_moves, 0);
  near(r.release_to_rest_ms, 770, T_TOL, 'release_to_rest_ms');
  near(r.a_release_to_rest_ms, 210, T_TOL, 'a_release_to_rest_ms');
});

// ---------- withdrawal (a stall row's backward runs) ----------

// B's frames on STRAIGHT, written as [t, progress in px at 32 px a tile] (progress = x - 5).
const framesAt = (pts) =>
  pts.map(([t, px]) => [
    t,
    STRAIGHT.start.x + px / 32,
    STRAIGHT.start.y,
    'interpolate',
    220,
    230,
    1,
  ]);
const withdraw = (pts, fromT, opts = {}) =>
  withdrawal({ walk: STRAIGHT, keys: K_STRAIGHT, framesB: framesAt(pts), fromT, ...opts });
const EXACT = 1e-9;

test('wr261204-y4.8: withdrawal is 0 px and no start when B never moves back', () => {
  assert.deepEqual(
    withdraw(
      [
        [1000, 0],
        [1020, 10],
        [1040, 20],
        [1060, 20],
      ],
      1000,
    ),
    { maxPx: 0, startMs: null },
  );
});

test('wr261204-y4.8: withdrawal: a 2 px run alone is its maxPx and gives no start', () => {
  const got = withdraw(
    [
      [1000, 40],
      [1020, 40],
      [1040, 38],
      [1060, 38],
      [1080, 50],
    ],
    1000,
  );
  near(got.maxPx, 2, EXACT, 'maxPx');
  assert.equal(got.startMs, null);
});

test('wr261204-y4.8: withdrawal: a run of exactly 3 px starts at the frame before its fall', () => {
  const got = withdraw(
    [
      [1000, 40],
      [1020, 40],
      [1040, 37],
      [1060, 37],
    ],
    1000,
  );
  near(got.maxPx, 3, EXACT, 'maxPx');
  assert.equal(got.startMs, 20);
});

test('wr261204-y4.8: withdrawal ignores a run before fromT and counts from the frame at fromT', () => {
  const pts = [
    [1000, 40],
    [1020, 30],
    [1040, 30],
    [1060, 35],
    [1080, 40],
  ];
  assert.deepEqual(withdraw(pts, 1040), { maxPx: 0, startMs: null });
  // Positive control: the same frames from 1000 hold the 10 px run.
  const all = withdraw(pts, 1000);
  near(all.maxPx, 10, EXACT, 'maxPx from 1000');
  assert.equal(all.startMs, 0);
  // The frame at fromT itself is the one the fall is measured from.
  const edge = withdraw(
    [
      [1000, 40],
      [1020, 40],
      [1040, 30],
    ],
    1020,
  );
  near(edge.maxPx, 10, EXACT, 'maxPx from 1020');
  assert.equal(edge.startMs, 0);
});

test('wr261204-y4.8: withdrawal: of a 4 px run then a 10 px run, maxPx is 10 and the start is the 4 px run', () => {
  const got = withdraw(
    [
      [1000, 50],
      [1020, 50],
      [1040, 46],
      [1060, 46],
      [1080, 60],
      [1100, 50],
      [1120, 50],
    ],
    1000,
  );
  near(got.maxPx, 10, EXACT, 'maxPx');
  assert.equal(got.startMs, 20);
});

test('wr261204-y4.8: withdrawal: the start skips a first run under 3 px', () => {
  const got = withdraw(
    [
      [1000, 50],
      [1020, 48],
      [1040, 48],
      [1060, 43],
    ],
    1000,
  );
  near(got.maxPx, 5, EXACT, 'maxPx');
  assert.equal(got.startMs, 40);
});

test('wr261204-y4.8: withdrawal: two consecutive falls are one run whose extents add', () => {
  const got = withdraw(
    [
      [1000, 50],
      [1020, 48],
      [1040, 46],
      [1060, 46],
    ],
    1000,
  );
  near(got.maxPx, 4, EXACT, 'maxPx');
  assert.equal(got.startMs, 0);
});

test('wr261204-y4.8: withdrawal: tilePx scales the extent', () => {
  // A fall of 1/8 tile: 4 px at 32, 2 px at 16, 8 px at 64.
  const pts = [
    [1000, 40],
    [1020, 40],
    [1040, 36],
  ];
  near(withdraw(pts, 1000).maxPx, 4, EXACT, 'default tilePx');
  const half = withdraw(pts, 1000, { tilePx: 16 });
  near(half.maxPx, 2, EXACT, 'tilePx 16');
  assert.equal(half.startMs, null);
  near(withdraw(pts, 1000, { tilePx: 64 }).maxPx, 8, EXACT, 'tilePx 64');
});

// A's frames at 60 Hz, 5 ms after each 200 ms grid point, so no frame lands on a tile boundary.
const FRAME_60 = 1000 / 60;
function sampled60(keys, { from = 405, to } = {}) {
  const rows = [];
  for (let i = 0; from + i * FRAME_60 <= to; i += 1) {
    const t = from + i * FRAME_60;
    rows.push([t, ...at(keys, t)]);
  }
  return rows;
}

const FIVE = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 5 }] });

test('ownTileTimes: a steady walk at 200 ms a tile times every tile within a frame of 200 ms [wr261204-z1b.4]', () => {
  const framesA = sampled60(kf('1000 5 7, 2000 10 7'), { to: 2600 });
  const got = ownTileTimes({ walk: FIVE, framesA, stepMs: 200 });
  assert.equal(got.tileMs.length, 5);
  for (const [n, ms] of got.tileMs.entries()) near(ms, 200, FRAME_60, `tile ${n}`);
  assert.equal(got.fastTiles, 0);
  near(got.minMs, 200, FRAME_60, 'minMs');
});

test('ownTileTimes: one tile drawn in 150 ms is one fast tile and the least time [wr261204-z1b.4]', () => {
  const keys = kf('1000 5 7, 1200 6 7, 1400 7 7, 1550 8 7, 1750 9 7, 1950 10 7');
  const got = ownTileTimes({ walk: FIVE, framesA: sampled60(keys, { to: 2600 }), stepMs: 200 });
  assert.equal(got.tileMs.length, 5);
  near(got.tileMs[2], 150, FRAME_60, 'tile 2');
  for (const n of [0, 1, 3, 4]) near(got.tileMs[n], 200, FRAME_60, `tile ${n}`);
  assert.equal(got.fastTiles, 1);
  near(got.minMs, 150, FRAME_60, 'minMs');
});

// Two tiles East from (5, 7): tile 0 runs from the frame at 10 to the frame at 190 (180 ms),
// tile 1 from the frame at 200 to the frame at 381 (181 ms).
const TWO = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 2 }] });
const EDGE_FRAMES = [
  [0, 5, 7],
  [10, 5.5, 7],
  [190, 6, 7],
  [200, 6.5, 7],
  [381, 7, 7],
  [400, 7, 7],
];

test('ownTileTimes: a tile runs from the first frame past it to the first frame on the next [wr261204-z1b.4]', () => {
  const got = ownTileTimes({ walk: TWO, framesA: EDGE_FRAMES, stepMs: 200 });
  assert.deepEqual(got.tileMs, [180, 181]);
  assert.equal(got.minMs, 180);
});

test('ownTileTimes: at stepMs 200 a tile of 180 ms is fast and one of 181 ms is not [wr261204-z1b.4]', () => {
  assert.equal(ownTileTimes({ walk: TWO, framesA: EDGE_FRAMES, stepMs: 200 }).fastTiles, 1);
  assert.equal(ownTileTimes({ walk: TWO, framesA: EDGE_FRAMES }).fastTiles, 1);
});

test('ownTileTimes: the fast bound is 0.9 of stepMs [wr261204-z1b.4]', () => {
  // 0.9 x 202 = 181.8: both tiles are fast. 0.9 x 100 = 90: neither is.
  assert.equal(ownTileTimes({ walk: TWO, framesA: EDGE_FRAMES, stepMs: 202 }).fastTiles, 2);
  assert.equal(ownTileTimes({ walk: TWO, framesA: EDGE_FRAMES, stepMs: 100 }).fastTiles, 0);
});

test('ownTileTimes: a tile A never reaches is null and is not counted [wr261204-z1b.4]', () => {
  // A stops halfway through tile 2 and never reaches tile 3.
  const framesA = sampled60(kf('1000 5 7, 1500 7.5 7'), { to: 2600 });
  const got = ownTileTimes({ walk: FIVE, framesA, stepMs: 200 });
  assert.equal(got.tileMs.length, 5);
  near(got.tileMs[0], 200, FRAME_60, 'tile 0');
  near(got.tileMs[1], 200, FRAME_60, 'tile 1');
  assert.deepEqual(got.tileMs.slice(2), [null, null, null]);
  assert.equal(got.fastTiles, 0);
  near(got.minMs, 200, FRAME_60, 'minMs');
});

test('ownTileTimes: when A never moves every tile is null, none is fast and minMs is null [wr261204-z1b.4]', () => {
  const framesA = sampled60(kf('1000 5 7'), { to: 2600 });
  const got = ownTileTimes({ walk: FIVE, framesA, stepMs: 200 });
  assert.deepEqual(got.tileMs, [null, null, null, null, null]);
  assert.equal(got.fastTiles, 0);
  assert.equal(got.minMs, null);
});

test('ownTileTimes: a walk with a turn times all 20 tiles, the corner like any other [wr261204-z1b.4]', () => {
  const walk = mkWalk({
    cls: 'protocol',
    start: { x: 2, y: 7 },
    legs: [
      { dir: 'East', steps: 16 },
      { dir: 'North', steps: 4 },
    ],
  });
  const framesA = sampled60(kf('1000 2 7, 4200 18 7, 5000 18 3'), { to: 5600 });
  const got = ownTileTimes({ walk, framesA, stepMs: 200 });
  assert.equal(got.tileMs.length, 20);
  // The leg changes one pixel past the corner: 1/32 of a 200 ms tile is 6.25 ms.
  for (const [n, ms] of got.tileMs.entries()) near(ms, 200, FRAME_60 + 6.25, `tile ${n}`);
  assert.equal(got.fastTiles, 0);
});

// ---------- standsList (each of B's counted stands, with the tile after it) ----------

const standsOf = (walk, keys, framesB) => measures.standsList({ walk, keys, framesB, tilePx: 32 });
const atLeast = (list, ms) => list.filter((s) => s.ms >= ms - 1e-9);

// standsList against measureWalk on the same frames: the 50 ms and 100 ms counts, the longest
// stand, and time order.
function agreesWithMeasureWalk(walk, keys, a, b) {
  const r = measure({ walk, keys, a, b });
  const list = standsOf(walk, keys, b);
  assert.ok(Array.isArray(list), `standsList gave ${list}`);
  assert.equal(atLeast(list, 50).length, r.standstills_50, 'stands of 50 ms or more');
  assert.equal(atLeast(list, 100).length, r.standstills_100, 'stands of 100 ms or more');
  const longest = list.reduce((m, s) => Math.max(m, s.ms), 0);
  near(longest, r.standstill_max_ms, 1e-9, 'longest stand');
  for (let i = 1; i < list.length; i += 1)
    assert.ok(list[i - 1].endT < list[i].endT, `stand ${i} ends before stand ${i - 1}`);
  return list;
}

const tileAt = (walk, index) => {
  const t = pathTiles(walk)[index];
  return [t.x, t.y];
};

const PROTOCOL = mkWalk({
  cls: 'protocol',
  start: { x: 2, y: 7 },
  legs: [
    { dir: 'East', steps: 16 },
    { dir: 'North', steps: 4 },
  ],
  releasePhase: 0,
});
const K_PROTOCOL = [down(1000, 'East'), turn(4205, 'East', 'North'), up(5010, 'North')];
const A_PROTOCOL = track(kf('1005 2 7, 4205 18 7, 4405 18 7, 5205 18 3'), { to: 6400 });
const B_PROTOCOL = trackB(kf('1165 2 7, 4365 18 7, 4565 18 7, 5365 18 3, 5480 18 2.5, 5780 18 3'), {
  to: 6400,
});

test('standsList counts the stands measureWalk counts on straight walks [wr261204-z1b.3]', () => {
  const a = track(A_STRAIGHT);
  for (const b of [
    B_STRAIGHT,
    B_STAND,
    // A stand of 50 to 100 ms.
    '1165 5 7, 1665 7.5 7, 1745 7.5 7, 2245 10 7',
    // A stand before progress passes one tile, then the rest after the end.
    '1165 5 7, 1285 5.6 7, 1425 5.6 7, 2305 10 7',
    // Two stands, at 6.5 and 7.5.
    '1165 5 7, 1465 6.5 7, 1605 6.5 7, 1805 7.5 7, 1945 7.5 7, 2445 10 7',
  ])
    agreesWithMeasureWalk(STRAIGHT, K_STRAIGHT, a, trackB(kf(b)));
});

test('standsList counts the stands measureWalk counts on walks with a turn [wr261204-z1b.3]', () => {
  const a90 = track(kf('1005 5 7, 1805 9 7, 2405 9 4'));
  for (const b of [
    '1165 5 7, 1965 9 7, 2565 9 4',
    '1165 5 7, 1965 9 7, 2165 9 5.5, 2465 9 5.5, 2765 9 4',
  ])
    agreesWithMeasureWalk(T90, K_T90, a90, trackB(kf(b)));
  const list = agreesWithMeasureWalk(PROTOCOL, K_PROTOCOL, A_PROTOCOL, B_PROTOCOL);
  assert.equal(atLeast(list, 50).length, 1);
});

test('standsList counts the stands measureWalk counts on a walk with a pause [wr261204-z1b.3]', () => {
  const a = track(A_SG, { to: 4400 });
  const onStop = trackB(kf('1165 3 7, 1965 7 7, 2565 7 7, 3365 11 7'), { to: 4400 });
  const short = trackB(kf('1165 3 7, 1952.5 6.9375 7, 2552.5 6.9375 7, 3365 11 7'), { to: 4400 });
  // The interior stand on the stop tile is left out; one 2 px short of it is counted.
  assert.equal(atLeast(agreesWithMeasureWalk(SG, K_SG, a, onStop), 50).length, 0);
  assert.equal(atLeast(agreesWithMeasureWalk(SG, K_SG, a, short), 50).length, 1);
});

// Start (0, 0), East 3. B walks a tile per 200 ms at 60 Hz, 5 ms off the 200 ms grid, holding
// x = hold for 300 ms.
const EAST3 = mkWalk({ start: { x: 0, y: 0 }, legs: [{ dir: 'East', steps: 3 }] });
const K_EAST3 = [down(0, 'East'), up(500, 'East')];
const A_EAST3 = sampled60(kf('0 0 0, 600 3 0'), { from: 5, to: 1400 });
function heldB(hold) {
  const holdFrom = 200 * hold;
  const holdTo = holdFrom + 300;
  const frames = sampled60(
    kf(`0 0 0, ${holdFrom} ${hold} 0, ${holdTo} ${hold} 0, ${holdTo + 200 * (3 - hold)} 3 0`),
    { from: 5, to: 1400 },
  ).map(([t, x, y]) => [t, x, y, 'interpolate', 220, 230, 1]);
  return { frames, holdTo };
}

test('standsList: a 300 ms hold at x 1.5 is one stand of 300 ms, ended by the next frame, before tile [2, 0] [wr261204-z1b.3]', () => {
  const { frames, holdTo } = heldB(1.5);
  const long = atLeast(agreesWithMeasureWalk(EAST3, K_EAST3, A_EAST3, frames), 50);
  assert.equal(long.length, 1);
  near(long[0].ms, 300, FRAME_60, 'ms');
  assert.equal(long[0].endT, frames.find((f) => f[0] > holdTo)[0]);
  assert.deepEqual(long[0].nextTile, [2, 0]);
});

test('standsList: a hold exactly on tile 2 has nextTile [3, 0] [wr261204-z1b.3]', () => {
  const { frames } = heldB(2);
  const long = atLeast(agreesWithMeasureWalk(EAST3, K_EAST3, A_EAST3, frames), 50);
  assert.equal(long.length, 1);
  near(long[0].ms, 300, FRAME_60, 'ms');
  assert.deepEqual(long[0].nextTile, [3, 0]);
});

test('standsList: a hold exactly on tile 1 is counted as measureWalk counts it [wr261204-z1b.3]', () => {
  const { frames } = heldB(1);
  const long = atLeast(agreesWithMeasureWalk(EAST3, K_EAST3, A_EAST3, frames), 50);
  for (const s of long) assert.deepEqual(s.nextTile, [2, 0]);
});

test("standsList: nextTile follows the path's progress, not x, on a walk with a turn [wr261204-z1b.3]", () => {
  // (9, 5.5) is 5.5 tiles along East 4, North 3 from (5, 7).
  const b = trackB(kf('1165 5 7, 1965 9 7, 2165 9 5.5, 2465 9 5.5, 2765 9 4'));
  const long = atLeast(standsOf(T90, K_T90, b), 50);
  assert.equal(long.length, 1);
  near(long[0].ms, 300, T_TOL, 'ms');
  assert.deepEqual(long[0].nextTile, tileAt(T90, 6));
  assert.deepEqual(long[0].nextTile, [9, 5]);
});

test("standsList: a stand on a 90 degree corner's tile is followed by the next leg's first tile [wr261204-z1b.3]", () => {
  const long = atLeast(standsOf(PROTOCOL, K_PROTOCOL, B_PROTOCOL), 50);
  assert.equal(long.length, 1);
  near(long[0].ms, 200, T_TOL, 'ms');
  assert.deepEqual(long[0].nextTile, [18, 6]);
});

test('standsList: a stand 2 px short of the interior stop is followed by the stop tile [wr261204-z1b.3]', () => {
  const b = trackB(kf('1165 3 7, 1952.5 6.9375 7, 2552.5 6.9375 7, 3365 11 7'), { to: 4400 });
  const long = atLeast(standsOf(SG, K_SG, b), 50);
  assert.equal(long.length, 1);
  assert.deepEqual(long[0].nextTile, [7, 7]);
});

test('standsList: two stands come in time order, each with its own next tile [wr261204-z1b.3]', () => {
  const b = trackB(kf('1165 5 7, 1465 6.5 7, 1605 6.5 7, 1805 7.5 7, 1945 7.5 7, 2445 10 7'));
  const long = atLeast(standsOf(STRAIGHT, K_STRAIGHT, b), 50);
  assert.equal(long.length, 2);
  assert.deepEqual(
    long.map((s) => s.nextTile),
    [
      [7, 7],
      [8, 7],
    ],
  );
  assert.equal(long[0].endT, 1620);
  assert.equal(long[1].endT, 1960);
});

test('standsList: a walk shorter than 2 steps gives an empty list [wr261204-z1b.3]', () => {
  const b = trackB(kf('1165 5 7, 1365 6 7'));
  assert.deepEqual(standsOf(ONE, [down(1000, 'East'), up(1100, 'East')], b), []);
  // Positive control: a 2-step walk gives a list.
  const two = mkWalk({ start: { x: 5, y: 7 }, legs: [{ dir: 'East', steps: 2 }] });
  const twoB = trackB(kf('1165 5 7, 1365 6 7, 1505 6.5 7, 1645 6.5 7, 1845 7 7'));
  const list = standsOf(two, [down(1000, 'East'), up(1300, 'East')], twoB);
  assert.equal(atLeast(list, 100).length, 1);
});

// ---------- offTile (B's final rest after the last key change, against the end tile) ----------

const END = { x: 10, y: 7 };
const offOf = (b, keys = K_STRAIGHT, opts = {}, trackOpts = {}) =>
  measures.offTile({ keys, framesB: trackB(kf(b), trackOpts), end: END, ...opts });

test('offTile: B resting exactly on the end tile is 0 [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 2165 10 7'), 0);
});

test('offTile: a rest 0.5 px off is 0; 1 px off, either way on either axis, is 1 [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 2165 10.015625 7'), 0);
  assert.equal(offOf('1165 5 7, 2165 10.03125 7'), 1);
  assert.equal(offOf('1165 5 7, 2165 9.96875 7'), 1);
  assert.equal(offOf('1165 5 7, 2165 10 7, 2185 10 7.03125'), 1);
  assert.equal(offOf('1165 5 7, 2165 10 7, 2185 10 7.015625'), 0);
});

test('offTile: 1 px is 1 / tilePx tiles [wr261204-z1b.1]', () => {
  // 1/32 tile is 0.5 px at 16 px a tile and 2 px at 64.
  assert.equal(offOf('1165 5 7, 2165 10.03125 7', K_STRAIGHT, { tilePx: 16 }), 0);
  assert.equal(offOf('1165 5 7, 2165 10.0625 7', K_STRAIGHT, { tilePx: 16 }), 1);
  assert.equal(offOf('1165 5 7, 2165 10.015625 7', K_STRAIGHT, { tilePx: 64 }), 1);
});

test('offTile: one tile short for 400 ms, then on to the end and resting there, is 0 [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 1965 9 7, 2365 9 7, 2565 10 7'), 0);
});

test('offTile: B coming to rest one tile short and staying there to the last frame is 1 [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 1965 9 7'), 1);
});

test('offTile: a final hold of 100 ms at the last frame is null at stepMs 200 [wr261204-z1b.1]', () => {
  // B reaches the end at 2160 and the recording stops at 2260.
  assert.equal(offOf('1160 5 7, 2160 10 7', K_STRAIGHT, {}, { to: 2260 }), null);
  assert.equal(offOf('1160 5 7, 2160 10 7', K_STRAIGHT, { stepMs: 200 }, { to: 2260 }), null);
});

test('offTile: the same 100 ms final hold at stepMs 50 gives a value by position [wr261204-z1b.1]', () => {
  assert.equal(offOf('1160 5 7, 2160 10 7', K_STRAIGHT, { stepMs: 50 }, { to: 2260 }), 0);
  assert.equal(offOf('1160 5 7, 2160 9 7', K_STRAIGHT, { stepMs: 50 }, { to: 2260 }), 1);
});

test('offTile: a final hold of exactly 200 ms is a rest; 180 ms is not [wr261204-z1b.1]', () => {
  // The hold runs from the first frame of the unchanged run to the last frame.
  assert.equal(offOf('1160 5 7, 2160 10 7', K_STRAIGHT, {}, { to: 2360 }), 0);
  assert.equal(offOf('1160 5 7, 2160 10 7', K_STRAIGHT, {}, { to: 2340 }), null);
});

test('offTile is null when B keeps moving to the last frame [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 3400 10 7'), null);
});

test('offTile is null when B rests one tile short, then is moving again at the last frame [wr261204-z1b.1]', () => {
  assert.equal(offOf('1165 5 7, 1965 9 7, 2965 9 7, 3400 10 7'), null);
});

test('offTile: a last frame 1e-6 tiles from the one before ends the run; 1e-12 does not [wr261204-z1b.1]', () => {
  assert.equal(offOf('1160 5 7, 2160 10 7, 3380 10 7, 3400 10.000001 7'), null);
  assert.equal(offOf('1160 5 7, 2160 10 7, 3380 10 7, 3400 10 7.000001'), null);
  assert.equal(offOf('1160 5 7, 2160 10 7, 3380 10 7, 3400 10.000000000001 7'), 0);
});

test('offTile: the hold counts only from the last key change [wr261204-z1b.1]', () => {
  // B is on the end from 2180 to the last frame at 3400.
  const b = '1165 5 7, 2165 10 7';
  assert.equal(offOf(b, [down(1000, 'East'), up(3300, 'East')]), null);
  assert.equal(offOf(b, [down(1000, 'East'), up(3210, 'East')]), null);
  assert.equal(offOf(b, [down(1000, 'East'), up(3200, 'East')]), 0);
  assert.equal(offOf(b, [down(1000, 'East'), up(3000, 'East')]), 0);
});

test('offTile: the last key change may be a keydown [wr261204-z1b.1]', () => {
  const b = '1165 5 7, 2165 10 7';
  assert.equal(offOf(b, [down(1000, 'East'), up(1900, 'East'), down(3300, 'East')]), null);
  assert.equal(offOf(b, [down(1000, 'East'), up(1900, 'East'), down(3000, 'East')]), 0);
});

test('offTile is null when no B frame lies at or after the last key change [wr261204-z1b.1]', () => {
  const b = '1165 5 7, 2165 10 7';
  assert.equal(offOf(b, [down(1000, 'East'), up(3500, 'East')]), null);
  // A key change at the last frame leaves that one frame: a hold of 0 ms.
  assert.equal(offOf(b, [down(1000, 'East'), up(3400, 'East')]), null);
  // Positive control: a key change 200 ms before the last frame leaves a rest.
  assert.equal(offOf(b, [down(1000, 'East'), up(3200, 'East')]), 0);
});

// ---------- A's frames with its predicted tile and zone ----------

/** A's frames with a predicted tile and a zone appended to each row. */
const withPrediction = (frames) =>
  frames.map(([t, x, y]) => [t, x, y, Math.round(x), Math.round(y), 1]);

test("measureWalk gives the same measures when A's frames carry a predicted tile and a zone [wr261204-z1c.1]", () => {
  const a = track(A_STAND);
  const b = trackB(kf(B_STAND));
  const plain = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a, b });
  const wide = measure({ walk: STRAIGHT, keys: K_STRAIGHT, a: withPrediction(a), b });
  assert.deepEqual(wide, plain);
  assert.equal(plain.a_standstills_50, 1);
});

test("ownTileTimes gives the same tiles when A's frames carry a predicted tile and a zone [wr261204-z1c.1]", () => {
  const framesA = EDGE_FRAMES;
  assert.deepEqual(
    ownTileTimes({ walk: TWO, framesA: withPrediction(framesA), stepMs: 200 }),
    ownTileTimes({ walk: TWO, framesA, stepMs: 200 }),
  );
});

// ---------- offTileAtExit (B's last frame against the exit tile) ----------

const EXIT = { x: 1, y: 5 };
const bAt = (x, y, t = 3000) => [t, x, y, 'interpolate', 220, 230, 1];
const exitOf = (framesB, opts = {}) => measures.offTileAtExit({ framesB, exitTile: EXIT, ...opts });

test('offTileAtExit: a last frame 1 px off the exit tile on either axis is 1; 0.99 px is 0 [wr261204-z1c.1]', () => {
  assert.equal(exitOf([bAt(1, 5)]), 0);
  assert.equal(exitOf([bAt(1, 5 + 1 / 32)]), 1);
  assert.equal(exitOf([bAt(1, 5 - 1 / 32)]), 1);
  assert.equal(exitOf([bAt(1 + 1 / 32, 5)]), 1);
  assert.equal(exitOf([bAt(1, 5 + 0.99 / 32)]), 0);
  assert.equal(exitOf([bAt(1 - 0.99 / 32, 5)]), 0);
});

test('offTileAtExit reads only the last frame [wr261204-z1c.1]', () => {
  assert.equal(exitOf([bAt(1, 6, 2900), bAt(1, 5, 3000)]), 0);
  assert.equal(exitOf([bAt(1, 5, 2900), bAt(1, 6, 3000)]), 1);
});

test('offTileAtExit: 1 px is 1 / tilePx tiles [wr261204-z1c.1]', () => {
  assert.equal(exitOf([bAt(1, 5 + 1 / 32)], { tilePx: 16 }), 0);
  assert.equal(exitOf([bAt(1, 5 + 1 / 16)], { tilePx: 16 }), 1);
  assert.equal(exitOf([bAt(1, 5 + 1 / 64)], { tilePx: 64 }), 1);
});

test('offTileAtExit is null with no frames of B [wr261204-z1c.1]', () => {
  assert.equal(exitOf([]), null);
});

// ---------- A's own frames around the effect step ----------

/** North 5 from (1, 10): the door is step 5, (1, 6) the tile before it. */
const DOOR_NORTH5 = mkWalk({ start: { x: 1, y: 10 }, legs: [{ dir: 'North', steps: 5 }] });
const aRow = (t, x, y, zone = 1) => [t, x, y, Math.round(x), Math.round(y), zone];
const pauseOf = (framesA, effectIdx = 5) =>
  measures.ownPauseBefore({ framesA, walk: DOOR_NORTH5, effectIdx });

test('ownPauseBefore runs from the first frame on the tile before the effect to the first frame off it [wr261204-z1c.1]', () => {
  const framesA = [
    aRow(700, 1, 6.1),
    aRow(720, 1, 6),
    aRow(740, 1, 6),
    aRow(900, 1, 6),
    aRow(920, 1, 5.95),
    aRow(940, 1, 6),
  ];
  assert.equal(pauseOf(framesA), 200);
});

test('ownPauseBefore: on the tile is within 1e-9 on both axes [wr261204-z1c.1]', () => {
  const tail = [aRow(740, 1, 6), aRow(900, 1, 6), aRow(920, 1, 5.95)];
  assert.equal(pauseOf([aRow(720, 1, 6 + 1e-10), ...tail]), 200);
  assert.equal(pauseOf([aRow(720, 1, 6 + 1e-6), ...tail]), 180);
  assert.equal(pauseOf([aRow(720, 1.03125, 6), ...tail]), 180);
});

test('ownPauseBefore takes the tile before effectIdx on the path [wr261204-z1c.1]', () => {
  // (1, 7) is the tile before step 4.
  const framesA = [aRow(500, 1, 7), aRow(640, 1, 7), aRow(660, 1, 6.9), aRow(720, 1, 6)];
  assert.equal(pauseOf(framesA, 4), 160);
  assert.equal(pauseOf(framesA, 5), null);
});

test('ownPauseBefore is null when A never reaches the tile or never leaves it [wr261204-z1c.1]', () => {
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 6.2)]), null);
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 6 + 1e-6)]), null);
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 6), aRow(900, 1, 6)]), null);
});

test('ownPauseBefore is 0 when A slides through the tile before the effect without being drawn on it [wr261204-z1c.1]', () => {
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 5.5)]), 0);
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 5.75), aRow(740, 1, 5)]), 0);
  // Just past the tile along the effect step, off it by more than 1e-9.
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 1, 6 - 1e-6)]), 0);
});

test('ownPauseBefore is 0 when a frame without the tile is drawn in another zone than the first [wr261204-z1c.1]', () => {
  // (3, 7) is behind (1, 6) on the North step: only the zone says A got past.
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 3, 7, 0)]), 0);
  assert.equal(pauseOf([aRow(700, 1, 6.5), aRow(720, 3, 7)]), null);
});

test('ownPauseBefore still times the pause on the tile when later frames are past it [wr261204-z1c.1]', () => {
  const framesA = [aRow(700, 1, 6.5), aRow(720, 1, 6), aRow(860, 1, 6), aRow(880, 1, 5.5)];
  assert.equal(pauseOf(framesA), 160);
});

/** West 2 from (3, 6), then North onto (1, 5): the walk turns on (1, 6), the tile before step 3. */
const TURN_NORTH = mkWalk({
  start: { x: 3, y: 6 },
  legs: [
    { dir: 'West', steps: 2 },
    { dir: 'North', steps: 1 },
  ],
});
const turnPauseOf = (framesA) =>
  measures.ownPauseBefore({ framesA, walk: TURN_NORTH, effectIdx: 3 });

test('ownPauseBefore: a frame approaching the turn tile from the side is not past it [wr261204-z1c.1]', () => {
  assert.equal(turnPauseOf([aRow(700, 1.5, 6), aRow(720, 1.2, 6)]), null);
  assert.equal(turnPauseOf([aRow(700, 1.5, 6), aRow(720, 1.2, 6), aRow(740, 1, 5.6)]), 0);
});

const swapOf = (framesA, walk = DOOR_NORTH5, effectIdx = 5) =>
  measures.slideBeforeSwap({ framesA, walk, effectIdx });

test("slideBeforeSwap is how far A's last frame before the zone swap was along the effect step [wr261204-z1c.1]", () => {
  const framesA = [aRow(900, 1, 6), aRow(920, 1, 5.5), aRow(940, 1, 5.25), aRow(960, 1, 5, 0)];
  assert.equal(swapOf(framesA), 0.75);
});

test('slideBeforeSwap clamps to 0 behind the step and to 1 past it [wr261204-z1c.1]', () => {
  assert.equal(swapOf([aRow(900, 1, 6.3), aRow(920, 1, 5, 0)]), 0);
  assert.equal(swapOf([aRow(900, 1, 6), aRow(920, 1, 5, 0)]), 0);
  assert.equal(swapOf([aRow(900, 1, 4.9), aRow(920, 1, 5, 0)]), 1);
  assert.equal(swapOf([aRow(900, 1, 5), aRow(920, 1, 5, 0)]), 1);
});

test("slideBeforeSwap reads the step's own axis and direction [wr261204-z1c.1]", () => {
  const east = mkWalk({ start: { x: 0, y: 0 }, legs: [{ dir: 'East', steps: 3 }] });
  assert.equal(swapOf([aRow(0, 1, 0), aRow(20, 1.375, 0), aRow(40, 2, 0, 0)], east, 2), 0.375);
});

test("slideBeforeSwap swaps at the first frame whose zone differs from the first frame's [wr261204-z1c.1]", () => {
  const framesA = [
    aRow(900, 1, 5.5, 0),
    aRow(920, 1, 5.75, 0),
    aRow(940, 1, 5, 1),
    aRow(960, 1, 5.25, 0),
  ];
  assert.equal(swapOf(framesA), 0.25);
});

test('slideBeforeSwap is null when the zone never changes [wr261204-z1c.1]', () => {
  assert.equal(swapOf([aRow(900, 1, 6), aRow(920, 1, 5.5), aRow(940, 1, 5)]), null);
});

const TURN_START = { x: 6, y: 1 };
const waitOf = (framesA, keys = [down(1000, 'West')], opts = {}) =>
  measures.turnWaitMs({ framesA, keys, start: TURN_START, ...opts });

test("turnWaitMs is A's first frame 1 px off the start less the first keydown; 0.99 px is not off [wr261204-z1c.1]", () => {
  const framesA = [
    aRow(1000, 6, 1),
    aRow(1060, 6, 1),
    aRow(1080, 6 - 0.99 / 32, 1),
    aRow(1100, 6 - 1 / 32, 1),
    aRow(1200, 5.5, 1),
  ];
  assert.equal(waitOf(framesA), 100);
});

test('turnWaitMs counts a move off the start on either axis [wr261204-z1c.1]', () => {
  const framesA = [aRow(1000, 6, 1), aRow(1040, 6, 1 + 1 / 32), aRow(1100, 5.5, 1)];
  assert.equal(waitOf(framesA), 40);
});

test("turnWaitMs reads the first keydown of the walk's keys [wr261204-z1c.1]", () => {
  const framesA = [aRow(1000, 6, 1), aRow(1100, 6 - 1 / 32, 1)];
  assert.equal(waitOf(framesA, [up(900, 'East'), down(1020, 'West'), down(1060, 'South')]), 80);
});

test('turnWaitMs: 1 px is 1 / tilePx tiles [wr261204-z1c.1]', () => {
  const framesA = [aRow(1000, 6, 1), aRow(1040, 6 - 1 / 32, 1), aRow(1080, 6 - 1 / 16, 1)];
  assert.equal(waitOf(framesA, [down(1000, 'West')], { tilePx: 16 }), 80);
  assert.equal(waitOf(framesA, [down(1000, 'West')], { tilePx: 32 }), 40);
});

test('turnWaitMs is null when A never leaves the start or there is no keydown [wr261204-z1c.1]', () => {
  const still = [aRow(1000, 6, 1), aRow(1200, 6 - 0.5 / 32, 1)];
  assert.equal(waitOf(still), null);
  const moved = [aRow(1000, 6, 1), aRow(1100, 5.5, 1)];
  assert.equal(waitOf(moved, [up(900, 'West')]), null);
  assert.equal(waitOf(moved, []), null);
  assert.equal(waitOf(moved), 100);
});

// ---------- measureScriptedWalk: a scripted crowd walker on B, against its own send log ----------

/** A step send whose predicted slide had ended `gapMs` before it went. */
const ownStep = (at_ms, gapMs) => ({
  at_ms,
  kind: 'step',
  dir: 'East',
  seq: 1,
  slide_end_ms: at_ms - gapMs,
});
const scripted = (b, sends) =>
  measures.measureScriptedWalk({
    walk: STRAIGHT,
    keys: K_STRAIGHT,
    framesB: trackB(kf(b)),
    sends,
    stepMs: 200,
    tilePx: 32,
    frameMs: FRAME,
  });

test('a stand on B with no own gap is one stand-still and one excess, with no A frames [wr261204-z1d.1]', () => {
  const r = scripted(B_STAND, [ownStep(1200, 0), ownStep(1400, 0), ownStep(1600, 0)]);
  assert.equal(r.standstills_50, 1);
  assert.equal(r.excess_50, 1);
});

test('an own gap of 50 ms or more takes a stand off the excess; 49.9 ms does not [wr261204-z1d.1]', () => {
  assert.equal(scripted(B_STAND, [ownStep(1600, 60)]).excess_50, 0);
  assert.equal(scripted(B_STAND, [ownStep(1600, 50)]).excess_50, 0);
  const short = scripted(B_STAND, [ownStep(1600, 49.9)]);
  assert.equal(short.excess_50, 1);
  assert.equal(short.standstills_50, 1);
});

test('own gaps with no stand on B leave the excess at 0, never negative [wr261204-z1d.1]', () => {
  const r = scripted(B_STRAIGHT, [ownStep(1400, 100), ownStep(1800, 70)]);
  assert.equal(r.standstills_50, 0);
  assert.equal(r.excess_50, 0);
});

test("a turn's or release's gap is not an own gap [wr261204-z1d.1]", () => {
  const sends = [
    { at_ms: 1500, kind: 'turn', dir: 'East', seq: 1, slide_end_ms: 1000 },
    { at_ms: 1900, kind: 'release', dir: 'East', seq: 2, slide_end_ms: 1000 },
  ];
  assert.equal(scripted(B_STAND, sends).excess_50, 1);
});

test("measureScriptedWalk's recoil counts are measureWalk's on the same B frames [wr261204-z1d.1]", () => {
  const recoilKeys = [
    'stop_recoil_runs_3px',
    'stop_recoil_runs_8px',
    'stop_recoil_max_px',
    'turn_recoils_3px',
    'turn_recoils_8px',
    'interior_recoils_3px',
  ];
  for (const b of [`${B_STRAIGHT}, 2280 10.5 7, 2480 10 7`, B_STRAIGHT]) {
    const walked = straightWith(b);
    const r = scripted(b, []);
    for (const key of recoilKeys) assert.deepEqual(r[key], walked[key], `${b}: ${key}`);
  }
  assert.equal(scripted(`${B_STRAIGHT}, 2280 10.5 7, 2480 10 7`, []).stop_recoil_runs_3px, 1);
});

// ---------- the door walk: counted from B's first frame of the walker (y10.2) ----------

// East 8 from (0, 0); the walker enters B's zone on path index 3, the tile (3, 0).
const W8 = mkWalk({ start: { x: 0, y: 0 }, legs: [{ dir: 'East', steps: 8 }] });
const K8 = [down(1000, 'East'), up(2400, 'East')];
const ENTERS = 3;
const door = ({ a, b, entersAt = ENTERS, walk = W8, keys = K8 }) =>
  measureWalk({
    walk,
    keys,
    framesA: a,
    framesB: b,
    stepMs: 200,
    tilePx: 32,
    frameMs: FRAME,
    entersAt,
  });
// A walks the path at 200 ms a tile, never drawn exactly on (3, 0): 1600 is 2.975, 1620 3.075.
const A_PASS = track(kf('1005 0 0, 2605 8 0'));
// A drawn on (3, 0) from 1600 to 1700, off it at 1720: a stand of 120 ms on the arrival tile.
const A_ON_ARRIVAL = track(kf('1000 0 0, 1600 3 0, 1700 3 0, 2700 8 0'));
// B's first frame (1600) on (3, 0), drawn there to 2200 and off it at 2220: a stand of 620 ms.
const B_ARRIVAL_STAND = trackB(kf('1600 3 0, 2200 3 0, 3200 8 0'), { from: 1600 });

test("a door walk leaves B's stand on the arrival tile out of the excess; without entersAt it counts [wr261204-y10.2]", () => {
  const r = door({ a: A_PASS, b: B_ARRIVAL_STAND });
  assert.equal(r.excess_50, 0);
  assert.equal(r.excess_100, 0);
  // The raw counts are each page's own, unchanged.
  assert.equal(r.standstills_50, 1);
  assert.equal(r.a_standstills_50, 0);
  // The control: the same frames scored with no entersAt count the stand as an excess.
  const plain = door({ a: A_PASS, b: B_ARRIVAL_STAND, entersAt: null });
  assert.equal(plain.excess_50, 1);
  assert.equal(plain.excess_100, 1);
});

test("arrival_stand_ms is B's stand on the arrival tile when A is drawn past it but never on it [wr261204-y10.2]", () => {
  const r = door({ a: A_PASS, b: B_ARRIVAL_STAND });
  near(r.arrival_stand_ms, 620, 1e-9, 'arrival_stand_ms');
});

test("arrival_stand_ms is B's stand on the arrival tile less A's own stand on it [wr261204-y10.2]", () => {
  const r = door({ a: A_ON_ARRIVAL, b: B_ARRIVAL_STAND });
  near(r.arrival_stand_ms, 620 - 120, 1e-9, 'arrival_stand_ms');
  assert.equal(r.excess_50, 0);
});

test('a second stand of B two tiles past the arrival, with none on A, is one excess [wr261204-y10.2]', () => {
  // B also stands on (5, 0) from 2600 to 2820: 220 ms.
  const b = trackB(kf('1600 3 0, 2200 3 0, 2600 5 0, 2800 5 0, 3400 8 0'), {
    from: 1600,
    to: 3600,
  });
  const r = door({ a: A_PASS, b });
  assert.equal(r.standstills_50, 2);
  assert.equal(r.excess_50, 1);
  assert.equal(r.excess_100, 1);
});

test("A's stand on a tile before the arrival does not cancel B's later stand [wr261204-y10.2]", () => {
  // B is on (3, 0) for one frame only, then stands on (5, 0) from 2000 to 2220.
  const b = trackB(kf('1600 3 0, 2000 5 0, 2200 5 0, 2800 8 0'), { from: 1600 });
  // A stands on (2, 0) from 1400 to 1620, a tile before B can draw the walker.
  const a = track(kf('1000 0 0, 1400 2 0, 1600 2 0, 1800 3 0, 2800 8 0'));
  const r = door({ a, b });
  assert.equal(r.standstills_50, 1);
  assert.equal(r.a_standstills_50, 1);
  assert.equal(r.excess_50, 1);
  // The control: with no entersAt A's stand cancels B's.
  assert.equal(door({ a, b, entersAt: null }).excess_50, 0);
});

test('a stand of B exactly one pixel past the arrival is left out; two pixels past is counted [wr261204-y10.2]', () => {
  // B is on (3, 0) at 1600 and stands 200 ms at 1 px (or 2 px) past it from 1620.
  const standAt = (x) => trackB(kf(`1600 3 0, 1610 ${x} 0, 1810 ${x} 0, 2810 8 0`), { from: 1600 });
  assert.equal(door({ a: A_PASS, b: standAt(3 + 1 / 32) }).excess_50, 0);
  assert.equal(door({ a: A_PASS, b: standAt(3 + 2 / 32) }).excess_50, 1);
});

// B's first frame (1600) at x 3.4, mid-move past the arrival tile: B is never drawn on (3, 0).
const B_PAST_ARRIVAL = trackB(kf('1610 3.4 0, 2530 8 0'), { from: 1600 });

test("B's first frame past the arrival tile: B's stand on it is 0, so arrival_stand_ms is minus A's stand [wr261204-y10.2]", () => {
  const r = door({ a: A_ON_ARRIVAL, b: B_PAST_ARRIVAL });
  near(r.arrival_stand_ms, -120, 1e-9, 'arrival_stand_ms');
});

test("B's first frame at entersAt + 0.4: the moves start at the next whole tile [wr261204-y10.2]", () => {
  // Moves 4, 5 and 6 (of n < steps - 1), each drawn in 200 ms.
  const r = door({ a: A_ON_ARRIVAL, b: B_PAST_ARRIVAL });
  assert.equal(r.straight_moves, 3);
  assert.equal(r.compressed_moves, 0);
  // The control: with no entersAt the moves before B's first frame are counted, compressed.
  const plain = door({ a: A_ON_ARRIVAL, b: B_PAST_ARRIVAL, entersAt: null });
  assert.equal(plain.straight_moves, 6);
});

test("B's first frame on the arrival tile: the moves from entersAt on are counted [wr261204-y10.2]", () => {
  // Moves 3 to 6, each drawn in 200 ms.
  const r = door({ a: A_PASS, b: B_ARRIVAL_STAND });
  assert.equal(r.straight_moves, 4);
  assert.equal(r.compressed_moves, 0);
});

test('arrival_stand_ms is null when B is on the arrival tile in its last frame [wr261204-y10.2]', () => {
  const b = trackB(kf('1600 3 0'), { from: 1600, to: 2000 });
  assert.equal(door({ a: A_PASS, b }).arrival_stand_ms, null);
});

test('arrival_stand_ms is null when A is on the arrival tile in its last frame [wr261204-y10.2]', () => {
  const a = track(kf('1000 0 0, 1600 3 0'), { to: 2000 });
  assert.equal(door({ a, b: B_ARRIVAL_STAND }).arrival_stand_ms, null);
});

test('arrival_stand_ms is null when A never reaches the arrival tile [wr261204-y10.2]', () => {
  const a = track(kf('1000 0 0, 1400 2 0'), { to: 2000 });
  assert.equal(door({ a, b: B_ARRIVAL_STAND }).arrival_stand_ms, null);
});

test('measureWalk refuses an entersAt that is not a non-negative integer [wr261204-y10.2]', () => {
  for (const bad of [2.5, -1, '3', Number.NaN, Number.POSITIVE_INFINITY, true]) {
    assert.throws(() => door({ a: A_PASS, b: B_ARRIVAL_STAND, entersAt: bad }), String(bad));
  }
  // The control: null, 0 and a path index are taken.
  for (const ok of [null, 0, ENTERS]) {
    assert.doesNotThrow(() => door({ a: A_PASS, b: B_ARRIVAL_STAND, entersAt: ok }), String(ok));
  }
});

test("B's first frame 1e-12 tiles past the arrival tile still counts move entersAt [wr261204-y10.2]", () => {
  // B's first frame at 1600 is (3 + 1e-12, 0); it crosses each tile 10 ms before a frame.
  const b = trackB(kf('1610 3 0, 2610 8 0'), { from: 1600 }).map((f, i) =>
    i === 0 ? [f[0], 3 + 1e-12, ...f.slice(2)] : f,
  );
  const r = door({ a: A_PASS, b });
  assert.equal(r.straight_moves, 4);
});

test('a door walk with no move left to count has straight_moves 0 and compressed_moves null [wr261204-y10.2]', () => {
  // B's first frame is on path index 7 of 8: no move n >= 7 with n < 7.
  const b = trackB(kf('1610 7 0, 1810 8 0'), { from: 1600 });
  const r = door({ a: A_PASS, b, entersAt: 7 });
  assert.equal(r.straight_moves, 0);
  assert.equal(r.compressed_moves, null);
});

test('a compressed move drawn after the arrival is counted: 1 of 2 [wr261204-y10.2]', () => {
  // East 5, arrival on path index 2: moves 2 (200 ms) and 3 (160 ms).
  const w5 = mkWalk({ start: { x: 0, y: 0 }, legs: [{ dir: 'East', steps: 5 }] });
  const b = trackB(kf('1610 2 0, 1810 3 0, 1970 4 0, 2170 5 0'), { from: 1600 });
  const r = door({
    walk: w5,
    keys: [down(1000, 'East'), up(1900, 'East')],
    a: track(kf('1005 0 0, 2005 5 0')),
    b,
    entersAt: 2,
  });
  assert.equal(r.straight_moves, 2);
  assert.equal(r.compressed_moves, 1);
});

test('measureWalk without entersAt has arrival_stand_ms null [wr261204-y10.2]', () => {
  const r = straightWith(B_STAND);
  assert.ok(Object.hasOwn(r, 'arrival_stand_ms'), 'the result has arrival_stand_ms');
  assert.equal(r.arrival_stand_ms, null);
});

test('measureScriptedWalk has no arrival_stand_ms [wr261204-y10.2]', () => {
  const r = scripted(B_STAND, []);
  assert.ok(!Object.hasOwn(r, 'arrival_stand_ms'));
  assert.equal(r.standstills_50, 1);
});

// ---------- the door walk on the night's recorded frames (y10.2) ----------

const NIGHT = JSON.parse(
  readFileSync(new URL('./night-excerpt.fixture.json', import.meta.url), 'utf8'),
);
/** Walk 0 of the twelve door-walk cells: local, c100, c150, c250, u40-120, u20-140, 60 then 30 Hz. */
const DOOR_WALKS = NIGHT.walks.slice(0, 12);
/** The even links' six: local, c100 and c150. */
const EVEN_DOOR_WALKS = DOOR_WALKS.slice(0, 6);
/** The keys a door walk's new count may change from the recorded row. */
const DOOR_CHANGED = new Set([
  'straight_moves',
  'compressed_moves',
  'excess_50',
  'excess_100',
  'arrival_stand_ms',
]);

/** A fixture walk re-scored as its cell scored it, with `entersAt` when it is given. */
function rescored({ row, line }, entersAt) {
  const frameMs = (1000 / 60) * (row.rate_hz === 30 ? 2 : 1);
  const measured = measuredWalk(line.walk, line.tiles, line.aborted);
  return measureWalk({
    walk: measured.walk,
    keys: line.fired,
    framesA: line.framesA,
    framesB: line.framesB,
    stepMs: 200,
    tilePx: 32,
    frameMs,
    ...(entersAt === undefined ? {} : { entersAt }),
  });
}
const doorScored = (w) => rescored(w, w.line.walk.effectIndex);
const labelOf = ({ row }) => `${row.row_key} ${row.link} ${row.rate_hz} Hz`;
function sameValue(got, want, label) {
  if (typeof got === 'number' && typeof want === 'number')
    assert.ok(Math.abs(got - want) <= 1e-9, `${label}: ${got}, recorded ${want}`);
  else assert.deepEqual(got, want, label);
}
const sum = (xs) => xs.reduce((s, x) => s + x, 0);

test("the fixture holds the twelve door walks, each entering B's zone on path index 7 [wr261204-y10.2]", () => {
  assert.equal(NIGHT.walks.length, 16);
  for (const w of DOOR_WALKS) {
    assert.equal(w.row.row_key, 'door-walk', labelOf(w));
    assert.equal(w.row.protocol, 'door-walk', labelOf(w));
    assert.equal(w.line.walk.effectIndex, 7, labelOf(w));
  }
  assert.deepEqual(
    EVEN_DOOR_WALKS.map((w) => w.row.link),
    ['local', 'local', 'c100', 'c100', 'c150', 'c150'],
  );
});

test('every fixture walk scored with no entersAt gives its recorded row and arrival_stand_ms null [wr261204-y10.2]', () => {
  for (const w of NIGHT.walks) {
    const m = rescored(w);
    assert.ok(Object.hasOwn(m, 'arrival_stand_ms'), `${labelOf(w)}: arrival_stand_ms`);
    assert.equal(m.arrival_stand_ms, null, labelOf(w));
    for (const key of Object.keys(m)) {
      if (Object.hasOwn(w.row, key)) sameValue(m[key], w.row[key], `${labelOf(w)}: ${key}`);
    }
  }
});

test('each recorded door walk re-scored counts 2 straight moves, the moves from the arrival tile on [wr261204-y10.2]', () => {
  for (const w of DOOR_WALKS) {
    assert.equal(w.row.straight_moves, 8, `${labelOf(w)}: recorded`);
    assert.equal(doorScored(w).straight_moves, 2, labelOf(w));
  }
});

test("the recorded door walks' compressed share re-scored is under 10 %, where the old count gave 61 of 96 [wr261204-y10.2]", () => {
  // The old count, from the recorded rows.
  assert.equal(sum(DOOR_WALKS.map((w) => w.row.compressed_moves)), 61);
  assert.equal(sum(DOOR_WALKS.map((w) => w.row.straight_moves)), 96);
  const scored = DOOR_WALKS.map(doorScored);
  const share =
    sum(scored.map((m) => m.compressed_moves)) / sum(scored.map((m) => m.straight_moves));
  assert.ok(share < 0.1, `pooled share ${share}`);
  const mean = sum(scored.map((m) => m.compressed_moves / m.straight_moves)) / scored.length;
  assert.ok(mean < 0.1, `mean share ${mean}`);
});

test("the even links' recorded door walks re-scored are under 10 %, where each recorded walk gave 62-63 % [wr261204-y10.2]", () => {
  const rows = EVEN_DOOR_WALKS.map((w) => w.row);
  assert.equal(
    sum(rows.map((r) => r.compressed_moves)) / sum(rows.map((r) => r.straight_moves)),
    0.625,
  );
  for (const r of rows) {
    const old = r.compressed_moves / r.straight_moves;
    assert.ok(old >= 0.62 && old <= 0.63, `${r.link} ${r.rate_hz} Hz recorded ${old}`);
  }
  const scored = EVEN_DOOR_WALKS.map(doorScored);
  const share =
    sum(scored.map((m) => m.compressed_moves)) / sum(scored.map((m) => m.straight_moves));
  assert.ok(share < 0.1, `even-link share ${share}`);
});

test('the recorded door walks re-scored have excess_50 0, though two recorded rows have 1 [wr261204-y10.2]', () => {
  assert.equal(DOOR_WALKS.filter((w) => w.row.excess_50 === 1).length, 2);
  for (const w of DOOR_WALKS) assert.equal(doorScored(w).excess_50, 0, labelOf(w));
});

test("the recorded door walks' arrival_stand_ms is 200-300 ms on the even links and positive on all twelve [wr261204-y10.2]", () => {
  for (const [i, w] of DOOR_WALKS.entries()) {
    const v = doorScored(w).arrival_stand_ms;
    assert.equal(typeof v, 'number', `${labelOf(w)}: ${v}`);
    assert.ok(Number.isFinite(v) && v > 0, `${labelOf(w)}: ${v}`);
    if (i < 6) assert.ok(v >= 200 && v <= 300, `${labelOf(w)}: ${v}`);
  }
});

test("the recorded door walks re-scored keep each page's raw stand-still counts [wr261204-y10.2]", () => {
  for (const w of DOOR_WALKS) {
    const m = doorScored(w);
    assert.equal(m.standstills_50, w.row.standstills_50, labelOf(w));
    assert.equal(m.a_standstills_50, w.row.a_standstills_50, labelOf(w));
  }
});

test('the recorded door walks re-scored differ from their rows only in the moves, the excess and arrival_stand_ms [wr261204-y10.2]', () => {
  for (const w of DOOR_WALKS) {
    const m = doorScored(w);
    for (const key of Object.keys(m)) {
      if (DOOR_CHANGED.has(key)) continue;
      assert.ok(Object.hasOwn(w.row, key), `${labelOf(w)}: the row has ${key}`);
      sameValue(m[key], w.row[key], `${labelOf(w)}: ${key}`);
    }
  }
});
