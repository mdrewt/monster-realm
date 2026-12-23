// effects.mjs: the door and encounter rows' walks, their effect steps and stalls, the burst's
// effect step, and the watcher of the door walk's destination zone, on the real zones 1 and 0.
import assert from 'node:assert/strict';
import { test } from 'node:test';
// Read through the namespace so a missing export reds only the tests that call it.
import * as effectsModule from './effects.mjs';
import {
  burstEffectStep,
  DOOR_WALK_WATCHER,
  doorRoute,
  effectAt,
  effectDeferred,
  effectLead,
  effectStall,
  effectWalk,
  encounterCost,
  encounterLabel,
  kindCounts,
  leadOutside,
  primeDone,
  stepsAfterStall,
} from './effects.mjs';
import { fixedWalk } from './patterns.mjs';
import { mulberry32, seedOf } from './rng.mjs';
import { loadZoneMap, pathTiles } from './zone-map.mjs';

const ZONE1 = loadZoneMap(1);
const ZONE0 = loadZoneMap(0);
/** game-core's walkable glyphs: floor, tall grass, path, sand and shallow water. */
const WALKABLE = '.~=:w';
/** Walkable tiles that start no encounter: floor and path. */
const QUIET = '.=';
const PARTS = ['u40-120', 60, 'door'];
const DOOR_KIND_LIST = ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25', 'ends', 'burst'];
const ENCOUNTER_KIND_LIST = ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25', 'burst'];
const BURST_WALKS = [0, 1, 2, 3, 4, 5, 6, 7];

const glyph = (zoneMap, t) => zoneMap.rows[t.y]?.[t.x];
const isWarp = (zoneMap, t) => zoneMap.warps.some((w) => w.x === t.x && w.y === t.y);
const releaseDraw = (parts, k) => mulberry32(seedOf('release', ...parts, k))();
const walkOf = (family, kind, extra = {}) =>
  effectWalk({ family, kind, k: 0, seedParts: PARTS, ...extra });
/** Every walk of both families: each honest kind once, the burst at i = 0..7. */
const everyWalk = () =>
  [
    ['door', DOOR_KIND_LIST],
    ['encounter', ENCOUNTER_KIND_LIST],
  ].flatMap(([family, kinds]) =>
    kinds.flatMap((kind) =>
      kind === 'burst'
        ? BURST_WALKS.map((i) => walkOf(family, kind, { i }))
        : [walkOf(family, kind)],
    ),
  );
const label = (w) => `${w.family}:${w.kind}`;

// ---------- the burst's effect step ----------

test('burstEffectStep is 2, 3, 4, 2, 3, 4, 2, 3 over the eight burst walks [wr261204-z1c.1]', () => {
  assert.deepEqual(
    BURST_WALKS.map((i) => burstEffectStep(i)),
    [2, 3, 4, 2, 3, 4, 2, 3],
  );
  assert.equal(burstEffectStep(8), 4);
  assert.equal(burstEffectStep(10), 3);
});

test('burstEffectStep refuses a negative or non-integer walk [wr261204-z1c.1]', () => {
  for (const bad of [-1, -3, 1.5, Number.NaN, '1']) {
    assert.throws(() => burstEffectStep(bad), String(bad));
  }
  assert.equal(burstEffectStep(0), 2);
});

// ---------- the door walks ----------

test('a door afterN walk starts N tiles further south, walks 4 + N North, stalls on step 4 and reaches the door on step 4 + N [wr261204-z1c.1]', () => {
  for (const [kind, n] of [
    ['after1', 1],
    ['after2', 2],
    ['after3', 3],
    ['after6', 6],
  ]) {
    const w = walkOf('door', kind);
    assert.equal(w.family, 'door', kind);
    assert.equal(w.kind, kind, kind);
    assert.deepEqual(w.start, { x: 1, y: 9 + n }, kind);
    assert.deepEqual(w.legs, [{ dir: 'North', steps: 4 + n }], kind);
    assert.equal(w.startFacing, 'North', kind);
    assert.deepEqual(w.stall, { ms: 1000, signalIndex: 4 }, kind);
    assert.equal(w.effectIndex, 4 + n, kind);
    assert.equal(w.effectIndex - w.stall.signalIndex, n, kind);
    assert.deepEqual(w.effectTile, { x: 1, y: 5 }, kind);
    assert.equal(w.burst, false, kind);
    assert.equal(w.zoneAfter, 0, kind);
  }
});

test('the door turn walk goes West 5 from (6, 1), stalls on step 3, turns South and reaches the door on step 9 [wr261204-z1c.1]', () => {
  const w = walkOf('door', 'turn');
  assert.deepEqual(w.start, { x: 6, y: 1 });
  assert.deepEqual(w.legs, [
    { dir: 'West', steps: 5 },
    { dir: 'South', steps: 4 },
  ]);
  assert.equal(w.startFacing, 'West');
  assert.deepEqual(w.stall, { ms: 1000, signalIndex: 3 });
  assert.equal(w.effectIndex, 9);
  assert.deepEqual(w.effectTile, { x: 1, y: 5 });
  // The door is the 4th step after the turn at (1, 1).
  assert.deepEqual(pathTiles(w)[5], { x: 1, y: 1 });
  assert.equal(w.effectIndex - 5, 4);
});

test('the door stall25 walk stalls 2,500 ms on step 4 of 5 North from (1, 10) [wr261204-z1c.1]', () => {
  const w = walkOf('door', 'stall25');
  assert.deepEqual(w.start, { x: 1, y: 10 });
  assert.deepEqual(w.legs, [{ dir: 'North', steps: 5 }]);
  assert.deepEqual(w.stall, { ms: 2500, signalIndex: 4 });
  assert.equal(w.effectIndex, 5);
  assert.deepEqual(w.effectTile, { x: 1, y: 5 });
});

test('the door ends walk walks 7 North from (1, 12) with no stall and ends on the door [wr261204-z1c.1]', () => {
  const w = walkOf('door', 'ends');
  assert.deepEqual(w.start, { x: 1, y: 12 });
  assert.deepEqual(w.legs, [{ dir: 'North', steps: 7 }]);
  assert.equal(w.stall, null);
  assert.equal(w.effectIndex, 7);
  assert.deepEqual(w.effectTile, { x: 1, y: 5 });
  assert.deepEqual(w.end, { x: 1, y: 5 });
});

test('a door burst walk starts e tiles south of the door, walks 8 North and reaches it on step e [wr261204-z1c.1]', () => {
  for (const i of BURST_WALKS) {
    const e = [2, 3, 4, 2, 3, 4, 2, 3][i];
    const w = walkOf('door', 'burst', { i });
    assert.deepEqual(w.start, { x: 1, y: 5 + e }, `i ${i}`);
    assert.deepEqual(w.legs, [{ dir: 'North', steps: 8 }], `i ${i}`);
    assert.equal(w.effectIndex, e, `i ${i}`);
    assert.deepEqual(w.effectTile, { x: 1, y: 5 }, `i ${i}`);
    assert.equal(w.burst, true, `i ${i}`);
    assert.equal(w.stall, null, `i ${i}`);
    assert.equal(w.releasePhase, null, `i ${i}`);
    assert.equal(w.zoneAfter, 0, `i ${i}`);
  }
});

// ---------- the encounter walks ----------

test('an encounter afterN walk starts N tiles further east, walks 4 + N West, stalls on step 4 and reaches the grass on step 4 + N [wr261204-z1c.1]', () => {
  for (const [kind, n] of [
    ['after1', 1],
    ['after2', 2],
    ['after3', 3],
    ['after6', 6],
  ]) {
    const w = walkOf('encounter', kind);
    assert.equal(w.family, 'encounter', kind);
    assert.equal(w.kind, kind, kind);
    assert.deepEqual(w.start, { x: 8 + n, y: 9 }, kind);
    assert.deepEqual(w.legs, [{ dir: 'West', steps: 4 + n }], kind);
    assert.equal(w.startFacing, 'West', kind);
    assert.deepEqual(w.stall, { ms: 1000, signalIndex: 4 }, kind);
    assert.equal(w.effectIndex, 4 + n, kind);
    assert.equal(w.effectIndex - w.stall.signalIndex, n, kind);
    assert.deepEqual(w.effectTile, { x: 4, y: 9 }, kind);
    assert.equal(w.burst, false, kind);
    assert.equal(w.zoneAfter, 1, kind);
  }
});

test('the encounter turn walk goes West 6 from (15, 7), stalls on step 4, turns North onto the grass at (9, 6) on step 7 [wr261204-z1c.1]', () => {
  const w = walkOf('encounter', 'turn');
  assert.deepEqual(w.start, { x: 15, y: 7 });
  assert.deepEqual(w.legs, [
    { dir: 'West', steps: 6 },
    { dir: 'North', steps: 1 },
  ]);
  assert.equal(w.startFacing, 'West');
  assert.deepEqual(w.stall, { ms: 1000, signalIndex: 4 });
  assert.equal(w.effectIndex, 7);
  assert.deepEqual(w.effectTile, { x: 9, y: 6 });
});

test('the encounter stall25 walk stalls 2,500 ms on step 4 of 5 West from (9, 9) [wr261204-z1c.1]', () => {
  const w = walkOf('encounter', 'stall25');
  assert.deepEqual(w.start, { x: 9, y: 9 });
  assert.deepEqual(w.legs, [{ dir: 'West', steps: 5 }]);
  assert.deepEqual(w.stall, { ms: 2500, signalIndex: 4 });
  assert.equal(w.effectIndex, 5);
  assert.deepEqual(w.effectTile, { x: 4, y: 9 });
});

test('an encounter burst walk starts e tiles east of the grass, walks 8 West and reaches it on step e [wr261204-z1c.1]', () => {
  for (const i of BURST_WALKS) {
    const e = [2, 3, 4, 2, 3, 4, 2, 3][i];
    const w = walkOf('encounter', 'burst', { i });
    assert.deepEqual(w.start, { x: 4 + e, y: 9 }, `i ${i}`);
    assert.deepEqual(w.legs, [{ dir: 'West', steps: 8 }], `i ${i}`);
    assert.equal(w.effectIndex, e, `i ${i}`);
    assert.deepEqual(w.effectTile, { x: 4, y: 9 }, `i ${i}`);
    assert.equal(w.burst, true, `i ${i}`);
    assert.equal(w.stall, null, `i ${i}`);
    assert.equal(w.releasePhase, null, `i ${i}`);
    assert.equal(w.zoneAfter, 1, `i ${i}`);
  }
});

// ---------- the walks' common shape ----------

test("every effect walk's effectTile is its path tile at effectIndex, and it ends where its path ends [wr261204-z1c.1]", () => {
  for (const w of everyWalk()) {
    const tiles = pathTiles(w);
    assert.deepEqual(tiles[w.effectIndex], w.effectTile, label(w));
    assert.deepEqual(w.end, tiles[tiles.length - 1], label(w));
    assert.equal(w.steps, tiles.length - 1, label(w));
    assert.equal(w.startFacing, w.legs[0].dir, label(w));
  }
});

test('an honest effect walk draws its release phase from seedParts as the turn walk does [wr261204-z1c.1]', () => {
  for (const [family, kinds] of [
    ['door', DOOR_KIND_LIST],
    ['encounter', ENCOUNTER_KIND_LIST],
  ]) {
    for (const kind of kinds.filter((x) => x !== 'burst')) {
      for (const k of [0, 3]) {
        const w = effectWalk({ family, kind, k, seedParts: PARTS });
        assert.equal(w.k, k, `${family}:${kind}`);
        assert.equal(w.releasePhase, releaseDraw(PARTS, k), `${family}:${kind} k ${k}`);
        assert.equal(w.burst, false, `${family}:${kind}`);
      }
    }
  }
});

test('an honest effect walk ignores i [wr261204-z1c.1]', () => {
  for (const kind of ['after2', 'turn', 'stall25']) {
    assert.deepEqual(walkOf('door', kind, { i: 5 }), walkOf('door', kind), kind);
    assert.deepEqual(walkOf('encounter', kind, { i: 1 }), walkOf('encounter', kind), kind);
  }
});

test('effectWalk refuses a burst without i, an unknown family and an unknown kind [wr261204-z1c.1]', () => {
  assert.throws(() => walkOf('door', 'burst'));
  assert.throws(() => walkOf('encounter', 'burst'));
  assert.equal(walkOf('door', 'burst', { i: 0 }).effectIndex, 2);
  assert.throws(() => walkOf('warp', 'after1'));
  assert.throws(() => walkOf('door', 'after4'));
  // The encounter family has no ends kind.
  assert.throws(() => walkOf('encounter', 'ends'));
  assert.equal(walkOf('door', 'ends').effectIndex, 7);
});

// ---------- the geometry ----------

test('every effect walk reaches its effect step over floor and path of zone 1, past no warp [wr261204-z1c.1]', () => {
  for (const w of everyWalk()) {
    const before = pathTiles(w).slice(0, w.effectIndex);
    assert.ok(before.length > 0, label(w));
    for (const t of before) {
      const g = glyph(ZONE1, t);
      assert.ok(g !== undefined && QUIET.includes(g), `${label(w)}: (${t.x}, ${t.y}) is '${g}'`);
      assert.ok(!isWarp(ZONE1, t), `${label(w)}: (${t.x}, ${t.y}) is a warp`);
    }
  }
});

test("the door walks' effect tile is zone 1's warp tile; the encounter walks' is tall grass [wr261204-z1c.1]", () => {
  for (const w of everyWalk()) {
    if (w.family === 'door') {
      assert.ok(isWarp(ZONE1, w.effectTile), label(w));
    } else {
      assert.equal(glyph(ZONE1, w.effectTile), '~', label(w));
      assert.ok(!isWarp(ZONE1, w.effectTile), label(w));
    }
  }
});

// ---------- the door walk's watcher ----------

test('DOOR_WALK_WATCHER stands on (3, 3) in zone 0 [wr261204-z1c.1]', () => {
  assert.deepEqual(DOOR_WALK_WATCHER, { zoneId: 0, tile: { x: 3, y: 3 } });
});

test("the door walk's tiles after the door are (1, 4), (1, 3) and (1, 2), walkable in zone 0, none of them the watcher's [wr261204-z1c.1]", () => {
  const w = fixedWalk('door-walk', { k: 0 });
  const after = pathTiles(w).slice(w.effectIndex + 1);
  assert.deepEqual(after, [
    { x: 1, y: 4 },
    { x: 1, y: 3 },
    { x: 1, y: 2 },
  ]);
  const watcher = DOOR_WALK_WATCHER.tile;
  for (const t of after) {
    assert.ok(WALKABLE.includes(glyph(ZONE0, t)), `(${t.x}, ${t.y}) is '${glyph(ZONE0, t)}'`);
    assert.ok(t.x !== watcher.x || t.y !== watcher.y, `(${t.x}, ${t.y}) is the watcher's`);
  }
});

test("the door walk's watcher tile is walkable in zone 0 and not a warp [wr261204-z1c.1]", () => {
  const t = DOOR_WALK_WATCHER.tile;
  const g = glyph(ZONE0, t);
  assert.ok(g !== undefined && WALKABLE.includes(g), `(${t.x}, ${t.y}) is '${g}'`);
  assert.ok(!isWarp(ZONE0, t));
});

// ---------- the stall of an effect walk ----------

const stallStart = (row_key, rateHz, k) => mulberry32(seedOf('stall', row_key, rateHz, k))() * 200;

test('effectStall is null for a walk without a stall [wr261204-z1c.1]', () => {
  assert.equal(effectStall(walkOf('door', 'ends'), { row_key: 'door:ends', rateHz: 60 }), null);
  assert.equal(
    effectStall(walkOf('encounter', 'burst', { i: 2 }), { row_key: 'encounter:burst', rateHz: 30 }),
    null,
  );
  assert.notEqual(
    effectStall(walkOf('door', 'after1'), { row_key: 'door:after1', rateHz: 60 }),
    null,
  );
});

test("effectStall signals a stall on the path tile at the stall's signal index, for its ms [wr261204-z1c.1]", () => {
  const cases = [
    ['door', 'after1', { x: 1, y: 6 }, 1000],
    ['door', 'after6', { x: 1, y: 11 }, 1000],
    ['door', 'turn', { x: 3, y: 1 }, 1000],
    ['door', 'stall25', { x: 1, y: 6 }, 2500],
    ['encounter', 'after3', { x: 7, y: 9 }, 1000],
    ['encounter', 'turn', { x: 11, y: 7 }, 1000],
    ['encounter', 'stall25', { x: 5, y: 9 }, 2500],
  ];
  for (const [family, kind, tile, ms] of cases) {
    const row_key = `${family}:${kind}`;
    const got = effectStall(walkOf(family, kind), { row_key, rateHz: 60 });
    assert.deepEqual(got.signals, [{ ...tile, name: 'stall' }], row_key);
    assert.equal(got.ms, ms, row_key);
  }
});

test("effectStall's startIn is the stall seed's first draw of (row_key, rateHz, k) times a 200 ms step [wr261204-z1c.1]", () => {
  for (const k of [0, 1, 5]) {
    const w = effectWalk({ family: 'door', kind: 'after2', k, seedParts: PARTS });
    const got = effectStall(w, { row_key: 'door:after2', rateHz: 30 });
    assert.equal(got.startIn, stallStart('door:after2', 30, k), `k ${k}`);
    assert.ok(got.startIn >= 0 && got.startIn < 200, `k ${k}: ${got.startIn}`);
  }
  const enc = effectWalk({ family: 'encounter', kind: 'turn', k: 2, seedParts: PARTS });
  assert.equal(
    effectStall(enc, { row_key: 'encounter:turn', rateHz: 60 }).startIn,
    stallStart('encounter:turn', 60, 2),
  );
});

test("effectStall's startIn is the same for the same row, rate and k, and differs for another k [wr261204-z1c.1]", () => {
  const at = (k) =>
    effectStall(effectWalk({ family: 'door', kind: 'after3', k, seedParts: PARTS }), {
      row_key: 'door:after3',
      rateHz: 60,
    }).startIn;
  assert.equal(at(4), at(4));
  assert.notEqual(at(4), at(5));
  assert.notEqual(at(0), at(1));
});

// ---------- the effect lead ----------

test('effectLead of a door stop is its slot start less the time the door acted [wr261204-z1c.1]', () => {
  const ev = { kind: 'StopWarp', from_slot_ms: 1400, accepted_at_ms: 1150 };
  assert.equal(effectLead(ev), 50);
  assert.equal(effectLead(ev, { stepMs: 200 }), 50);
  assert.equal(effectLead(ev, { stepMs: 100 }), 150);
});

test('effectLead of an encounter stop may be negative [wr261204-z1c.1]', () => {
  const ev = { kind: 'StopEncounter', from_slot_ms: 2000, accepted_at_ms: 1900 };
  assert.equal(effectLead(ev), -100);
});

test('effectLead is null for a null event [wr261204-z1c.1]', () => {
  assert.equal(effectLead(null), null);
});

test('effectLead refuses an event that is not a door or encounter stop [wr261204-z1c.1]', () => {
  for (const kind of ['Step', 'Stop', 'Ack', 'stopwarp', undefined]) {
    assert.throws(
      () => effectLead({ kind, from_slot_ms: 1400, accepted_at_ms: 1150 }),
      Error,
      String(kind),
    );
  }
  assert.equal(effectLead({ kind: 'StopWarp', from_slot_ms: 1400, accepted_at_ms: 1150 }), 50);
});

test('leadOutside is 0 from -60 to 150 ms, both bounds inside, and 1 just past either [wr261204-z1c.1]', () => {
  const cases = [
    [-60.001, 1],
    [-60, 0],
    [0, 0],
    [150, 0],
    [150.001, 1],
    [-500, 1],
    [900, 1],
  ];
  for (const [lead, want] of cases) assert.equal(leadOutside(lead), want, String(lead));
});

test('leadOutside is null for a null lead [wr261204-z1c.1]', () => {
  assert.equal(leadOutside(null), null);
});

// ---------- the stall's place on the path ----------

/** A frame of A: time, drawn tile position, predicted tile and zone. */
const frameA = (t, x, y, px, py, zone = 1) => [t, x, y, px, py, zone];
const NORTH5 = { start: { x: 1, y: 10 }, legs: [{ dir: 'North', steps: 5 }] };
/** A on NORTH5, predicting one tile ahead every 200 ms from t = 0. */
const north5Frames = () =>
  Array.from({ length: 30 }, (_, i) => {
    const t = i * 40;
    const along = Math.min(5, t / 200);
    const ahead = Math.min(5, Math.floor(t / 200) + 1);
    return frameA(t, 1, 10 - along, 1, 10 - ahead);
  });

test("stepsAfterStall is the path index of A's predicted tile in the last frame at or before the stall [wr261204-z1c.2]", () => {
  const framesA = north5Frames();
  // At t = 760 A predicts (1, 6), index 4; at 800 it predicts (1, 5), index 5.
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 760, walk: NORTH5 }), 4);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 799, walk: NORTH5 }), 4);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 800, walk: NORTH5 }), 5);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 0, walk: NORTH5 }), 1);
});

test('stepsAfterStall is null without a stall or a frame at or before it [wr261204-z1c.2]', () => {
  const framesA = north5Frames().filter((f) => f[0] >= 100);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: null, walk: NORTH5 }), null);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 99, walk: NORTH5 }), null);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 120, walk: NORTH5 }), 1);
});

test("stepsAfterStall is null when A's predicted tile is off the path [wr261204-z1c.2]", () => {
  const framesA = [frameA(0, 1, 10, 1, 10), frameA(40, 1, 10, 2, 9)];
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 40, walk: NORTH5 }), null);
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 39, walk: NORTH5 }), 0);
});

test('stepsAfterStall matches a tile the path revisits at its first index [wr261204-z1c.2]', () => {
  const there = {
    start: { x: 0, y: 0 },
    legs: [
      { dir: 'East', steps: 2 },
      { dir: 'West', steps: 2 },
    ],
  };
  const framesA = [frameA(0, 0, 0, 1, 0), frameA(500, 1.5, 0, 1, 0)];
  assert.equal(stepsAfterStall({ framesA, stallAtMs: 500, walk: there }), 1);
});

// ---------- the encounter walk's label ----------

/** A one-leg walk West with a stall of `ms`, not a burst. */
const westWalk = (steps, ms = 1000) => ({
  start: { x: 4 + steps, y: 9 },
  legs: [{ dir: 'West', steps }],
  stall: { ms, signalIndex: 4 },
  burst: false,
});
/** The encounter turn walk's shape: West 6, North 1, a stall of `ms`. */
const cornerWalk = (ms = 1000) => ({
  start: { x: 15, y: 7 },
  legs: [
    { dir: 'West', steps: 6 },
    { dir: 'North', steps: 1 },
  ],
  stall: { ms, signalIndex: 4 },
  burst: false,
});
const burstWalk = {
  start: { x: 12, y: 9 },
  legs: [{ dir: 'West', steps: 8 }],
  stall: null,
  burst: true,
};

test("encounterLabel is 'none' when no battle fired, on any walk [wr261204-z1c.2]", () => {
  assert.equal(encounterLabel({ walk: westWalk(8), fireIdx: null, stallIdx: 4 }), 'none');
  assert.equal(encounterLabel({ walk: burstWalk, fireIdx: null, stallIdx: null }), 'none');
  assert.equal(encounterLabel({ walk: westWalk(8), fireIdx: 5, stallIdx: 4 }), 'after1');
});

test("encounterLabel of a burst is 'burst' on step 2, 3 or 4 and 'other' on 1 or 5 [wr261204-z1c.2]", () => {
  for (const fireIdx of [2, 3, 4]) {
    assert.equal(
      encounterLabel({ walk: burstWalk, fireIdx, stallIdx: null }),
      'burst',
      `${fireIdx}`,
    );
  }
  for (const fireIdx of [0, 1, 5, 8]) {
    assert.equal(
      encounterLabel({ walk: burstWalk, fireIdx, stallIdx: null }),
      'other',
      `${fireIdx}`,
    );
  }
});

test("encounterLabel is 'other' for a walk with a stall but no stall index [wr261204-z1c.2]", () => {
  assert.equal(encounterLabel({ walk: westWalk(5), fireIdx: 5, stallIdx: null }), 'other');
  assert.equal(encounterLabel({ walk: westWalk(5), fireIdx: 5, stallIdx: 4 }), 'after1');
});

test('encounterLabel is afterN for a battle 1, 2, 3 or 6 steps after the stall [wr261204-z1c.2]', () => {
  const walk = westWalk(10);
  for (const [n, want] of [
    [1, 'after1'],
    [2, 'after2'],
    [3, 'after3'],
    [6, 'after6'],
  ]) {
    assert.equal(encounterLabel({ walk, fireIdx: 4 + n, stallIdx: 4 }), want, `n ${n}`);
  }
});

test("encounterLabel is 'other' for a battle 0 or fewer, 4, 5 or 7 steps after the stall [wr261204-z1c.2]", () => {
  const walk = westWalk(12);
  for (const n of [-2, -1, 0, 4, 5, 7, 8]) {
    assert.equal(encounterLabel({ walk, fireIdx: 4 + n, stallIdx: 4 }), 'other', `n ${n}`);
  }
});

test("encounterLabel of a 2,500 ms stall is 'stall25' one step after it and 'other' otherwise [wr261204-z1c.2]", () => {
  const walk = westWalk(10, 2500);
  assert.equal(encounterLabel({ walk, fireIdx: 5, stallIdx: 4 }), 'stall25');
  for (const n of [0, 2, 3, 6]) {
    assert.equal(encounterLabel({ walk, fireIdx: 4 + n, stallIdx: 4 }), 'other', `n ${n}`);
  }
  // A 1,000 ms stall one step before is after1, not stall25.
  assert.equal(encounterLabel({ walk: westWalk(10, 1000), fireIdx: 5, stallIdx: 4 }), 'after1');
});

test("encounterLabel is 'turn' for a battle on the first step after a two-leg walk's corner [wr261204-z1c.2]", () => {
  // Corner after 6 steps: step 7 is the first after it, 3 steps after the stall.
  assert.equal(encounterLabel({ walk: cornerWalk(), fireIdx: 7, stallIdx: 4 }), 'turn');
  assert.equal(encounterLabel({ walk: cornerWalk(), fireIdx: 7, stallIdx: 6 }), 'turn');
  // The corner's own step and a one-leg walk's step 7 follow the afterN rule.
  assert.equal(encounterLabel({ walk: cornerWalk(), fireIdx: 6, stallIdx: 4 }), 'after2');
  assert.equal(encounterLabel({ walk: westWalk(8), fireIdx: 7, stallIdx: 4 }), 'after3');
});

test('encounterLabel takes a 2,500 ms stall before the turn rule [wr261204-z1c.2]', () => {
  assert.equal(encounterLabel({ walk: cornerWalk(2500), fireIdx: 7, stallIdx: 6 }), 'stall25');
  assert.equal(encounterLabel({ walk: cornerWalk(2500), fireIdx: 7, stallIdx: 4 }), 'other');
});

test("each encounter kind's walk fired on its effect step after its stall step is labelled its kind [wr261204-z1c.2]", () => {
  for (const kind of ENCOUNTER_KIND_LIST) {
    const walks =
      kind === 'burst'
        ? BURST_WALKS.map((i) => walkOf('encounter', kind, { i }))
        : [walkOf('encounter', kind)];
    for (const w of walks) {
      const stallIdx = w.stall === null ? null : w.stall.signalIndex;
      assert.equal(encounterLabel({ walk: w, fireIdx: w.effectIndex, stallIdx }), kind, kind);
    }
  }
});

// ---------- the encounter kinds as found ----------

const countRow = (row_key, encounter_kind, over = {}) => ({
  row_key,
  encounter_kind,
  warmup: false,
  off_plan: false,
  ...over,
});

test('kindCounts counts each encounter row_key by its labels, as found [wr261204-z1c.2]', () => {
  const rows = [
    countRow('encounter:after2', 'after2'),
    countRow('encounter:after2', 'after2'),
    countRow('encounter:after2', 'other'),
    countRow('encounter:after2', 'none'),
    countRow('encounter:turn', 'after3'),
  ];
  assert.deepEqual(kindCounts(rows), {
    'encounter:after2': { after2: 2, other: 1, none: 1 },
    'encounter:turn': { after3: 1 },
  });
});

test('kindCounts leaves out warm-ups, off-plan walks and rows that are not encounter rows [wr261204-z1c.2]', () => {
  const rows = [
    countRow('encounter:turn', 'turn'),
    countRow('encounter:turn', 'turn', { warmup: true }),
    countRow('encounter:stall25', 'stall25', { off_plan: true }),
    countRow('encounter:after6', 'after6', { warmup: true }),
    countRow('door:after2', 'after2'),
    countRow('encounterx:after1', 'after1'),
    countRow('turn', null),
  ];
  assert.deepEqual(kindCounts(rows), { 'encounter:turn': { turn: 1 } });
});

test('kindCounts of no counted rows is empty [wr261204-z1c.2]', () => {
  assert.deepEqual(kindCounts([]), {});
  assert.deepEqual(kindCounts([countRow('encounter:turn', 'turn', { warmup: true })]), {});
});

// ---------- the encounter countdown's prime ----------

test('encounterCost at 150, 200 and 60 is 10651, 14624 and 4055 [wr261204-z1c.2]', () => {
  assert.equal(encounterCost(150), 10651);
  assert.equal(encounterCost(200), 14624);
  assert.equal(encounterCost(60), 4055);
});

test('encounterCost is 0 at rate 0 and 4294967295 at 1000 or more [wr261204-z1c.2]', () => {
  assert.equal(encounterCost(0), 0);
  assert.equal(encounterCost(1000), 4294967295);
  assert.equal(encounterCost(1500), 4294967295);
  const below = encounterCost(999);
  assert.equal(below, Math.round(-Math.log1p(-999 / 1000) * 65536));
  assert.ok(below < 4294967295, String(below));
});

test('primeDone holds while the countdown left is at most the cost [wr261204-z1c.2]', () => {
  assert.equal(
    primeDone({ hint: { left: 10651, grace: 0 }, cost: 10651, inputsBeforeEffect: 0 }),
    true,
  );
  assert.equal(
    primeDone({ hint: { left: 10652, grace: 0 }, cost: 10651, inputsBeforeEffect: 0 }),
    false,
  );
  assert.equal(
    primeDone({ hint: { left: 0, grace: 0 }, cost: 10651, inputsBeforeEffect: 0 }),
    true,
  );
});

test('primeDone holds while the grace is at most the inputs before the effect plus one [wr261204-z1c.2]', () => {
  assert.equal(
    primeDone({ hint: { left: 100, grace: 5 }, cost: 200, inputsBeforeEffect: 4 }),
    true,
  );
  assert.equal(
    primeDone({ hint: { left: 100, grace: 6 }, cost: 200, inputsBeforeEffect: 4 }),
    false,
  );
  assert.equal(
    primeDone({ hint: { left: 100, grace: 0 }, cost: 200, inputsBeforeEffect: 4 }),
    true,
  );
});

test('primeDone is false without a hint [wr261204-z1c.2]', () => {
  assert.equal(primeDone({ hint: null, cost: 200, inputsBeforeEffect: 4 }), false);
});

// ---------- routing A back to a walk's start ----------

const route = (zoneId, at, targetZoneId, target) => doorRoute({ at, zoneId, target, targetZoneId });

test('doorRoute in one zone steps along x first, then y [wr261204-z1c.1]', () => {
  assert.equal(route(1, { x: 3, y: 7 }, 1, { x: 2, y: 7 }), 'West');
  assert.equal(route(1, { x: 1, y: 7 }, 1, { x: 3, y: 7 }), 'East');
  assert.equal(route(1, { x: 3, y: 7 }, 1, { x: 1, y: 9 }), 'West');
  assert.equal(route(1, { x: 1, y: 7 }, 1, { x: 1, y: 9 }), 'South');
  assert.equal(route(1, { x: 1, y: 9 }, 1, { x: 1, y: 7 }), 'North');
});

test('doorRoute is null on the target in its zone [wr261204-z1c.1]', () => {
  assert.equal(route(1, { x: 2, y: 7 }, 1, { x: 2, y: 7 }), null);
  assert.equal(route(0, { x: 3, y: 3 }, 0, { x: 3, y: 3 }), null);
  // The same tile in the other zone is not the target.
  assert.notEqual(route(0, { x: 2, y: 7 }, 1, { x: 2, y: 7 }), null);
});

test('doorRoute from zone 0 to a zone 1 target routes to the door, stepping off it first [wr261204-z1c.1]', () => {
  assert.equal(route(0, { x: 1, y: 5 }, 1, { x: 1, y: 10 }), 'North');
  assert.equal(route(0, { x: 1, y: 4 }, 1, { x: 1, y: 10 }), 'South');
  assert.equal(route(0, { x: 1, y: 2 }, 1, { x: 1, y: 10 }), 'South');
  assert.equal(route(0, { x: 3, y: 3 }, 1, { x: 1, y: 10 }), 'West');
});

test('doorRoute from zone 1 to a zone 0 target routes to the door, stepping off it first [wr261204-z1c.1]', () => {
  assert.equal(route(1, { x: 1, y: 6 }, 0, { x: 3, y: 3 }), 'North');
  assert.equal(route(1, { x: 1, y: 5 }, 0, { x: 3, y: 3 }), 'South');
  assert.equal(route(1, { x: 3, y: 7 }, 0, { x: 3, y: 3 }), 'West');
});

test("doorRoute's door (1, 5) is a floor warp in zones 0 and 1, the tiles it steps off onto floor or path [wr261204-z1c.1]", () => {
  const door = { x: 1, y: 5 };
  for (const [name, zoneMap] of [
    ['zone 0', ZONE0],
    ['zone 1', ZONE1],
  ]) {
    assert.ok(isWarp(zoneMap, door), `${name} (1, 5) is not a warp`);
    assert.equal(glyph(zoneMap, door), '.', name);
  }
  assert.ok(QUIET.includes(glyph(ZONE1, { x: 1, y: 6 })), 'zone 1 (1, 6)');
  assert.ok(QUIET.includes(glyph(ZONE0, { x: 1, y: 4 })), 'zone 0 (1, 4)');
  // A tile off the door is no warp.
  assert.ok(!isWarp(ZONE0, { x: 1, y: 4 }));
});

// ---------- finding the effect's event ----------

const stopEvent = (entity_id, kind, seq) => ({ entity_id, kind, seq });

test('effectAt is the first event of that entity and kind [wr261204-z1c.1]', () => {
  const events = [
    stopEvent('120', 'StopWarp', '1'),
    stopEvent('12', 'StopEncounter', '2'),
    stopEvent('12', 'StopWarp', '3'),
    stopEvent('12', 'StopWarp', '4'),
  ];
  assert.equal(effectAt({ events, entityId: '12', kind: 'StopWarp' }), events[2]);
  assert.equal(effectAt({ events, entityId: '12', kind: 'StopEncounter' }), events[1]);
  assert.equal(effectAt({ events, entityId: '120', kind: 'StopWarp' }), events[0]);
});

test('effectAt is null when no event has that entity and kind [wr261204-z1c.1]', () => {
  const events = [stopEvent('120', 'StopWarp', '1'), stopEvent('12', 'StopEncounter', '2')];
  assert.equal(effectAt({ events, entityId: '120', kind: 'StopEncounter' }), null);
  assert.equal(effectAt({ events, entityId: '7', kind: 'StopWarp' }), null);
  assert.equal(effectAt({ events: [], entityId: '12', kind: 'StopWarp' }), null);
});

test('effectAt compares entity ids as strings [wr261204-z1c.1]', () => {
  const events = [stopEvent('12', 'StopWarp', '1')];
  assert.equal(effectAt({ events, entityId: 12, kind: 'StopWarp' }), events[0]);
  assert.equal(effectAt({ events, entityId: 12n, kind: 'StopWarp' }), events[0]);
});

// ---------- whether the effect waited past its step ----------

/** One of A's `enqueue_move` calls; `input` is the move input's tag, `dir` null for a Jump. */
const call = (request_id, seq, input = 'Step', dir = input === 'Jump' ? null : 'North') => ({
  request_id,
  seq,
  input,
  dir,
});
const result = (request_id, timestamp_ms, outcome = 'ok') => ({
  request_id,
  timestamp_ms,
  outcome,
});
/** Two accepted Steps North from facing North: the effect step is the 2nd, seq 42, at 1000. */
const CALLS = [call('r1', '41'), call('r2', '42')];
const RESULTS = [result('r1', 500), result('r2', 1000)];

test('effectDeferred is true past 0.5 ms after the effect step was accepted, false at 0.5 [wr261204-z1c.1]', () => {
  const at = (accepted_at_ms) =>
    effectDeferred({
      event: { seq: '42', accepted_at_ms },
      calls: CALLS,
      results: RESULTS,
      fireIdx: 2,
      startFacing: 'North',
    });
  // Acted at its own accept.
  assert.equal(at(1000), false);
  assert.equal(at(1000.5), false);
  assert.equal(at(1000.501), true);
  // Acted in a tick.
  assert.equal(at(1400), true);
});

test('effectDeferred is true when a later accepted input took the effect, its stop carrying that seq [wr261204-z1c.1]', () => {
  const calls = [...CALLS, call('r3', '43'), call('r4', '44', 'Face'), call('r5', '45')];
  // Results out of send order: matched by request id.
  const results = [
    result('r5', 1200),
    result('r4', 1100, 'err'),
    result('r3', 1050, 'err'),
    ...RESULTS,
  ];
  const event = { seq: '45', accepted_at_ms: 1200 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 2, startFacing: 'North' }), true);
});

test('effectDeferred is true on the seq alone: a later input took the effect 0.2 ms after its step [wr261204-z1c.1]', () => {
  const calls = [...CALLS, call('r3', '43')];
  const results = [...RESULTS, result('r3', 1000.2)];
  // The effect step r2 (seq 42) was accepted at 1000; within 0.5 ms, but the stop carries seq 43.
  const event = { seq: '43', accepted_at_ms: 1000.2 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 2, startFacing: 'North' }), true);
});

/** A's held walk as logged: a Face North from facing North, then 5 Steps North, all accepted. */
const LOG_CALLS = [
  call('r79', '42', 'Face'),
  call('r80', '43'),
  call('r81', '44'),
  call('r82', '45'),
  call('r83', '46'),
  call('r84', '47'),
];
const LOG_RESULTS = LOG_CALLS.map((c, i) => result(c.request_id, 5000 + 200 * i));

test('effectDeferred counts a Face toward the facing as a step: the logged walk acted at its own accept [wr261204-z1c.1]', () => {
  const event = { seq: '47', accepted_at_ms: 6000 };
  const got = effectDeferred({
    event,
    calls: LOG_CALLS,
    results: LOG_RESULTS,
    fireIdx: 6,
    startFacing: 'North',
  });
  assert.equal(got, false);
});

test('effectDeferred of the logged walk is true when its stop came more than 0.5 ms after r84 [wr261204-z1c.1]', () => {
  const event = { seq: '47', accepted_at_ms: 6000.6 };
  const got = effectDeferred({
    event,
    calls: LOG_CALLS,
    results: LOG_RESULTS,
    fireIdx: 6,
    startFacing: 'North',
  });
  assert.equal(got, true);
});

test('effectDeferred does not count a Face toward another direction: it turns A in place [wr261204-z1c.1]', () => {
  const calls = [
    call('r1', '41', 'Face', 'East'),
    call('r2', '42', 'Step', 'East'),
    call('r3', '43', 'Step', 'East'),
  ];
  const results = [result('r1', 500), result('r2', 700), result('r3', 900)];
  const of = (event, fireIdx) =>
    effectDeferred({ event, calls, results, fireIdx, startFacing: 'North' });
  // The 2nd moving call is r3 (seq 43), acted at its own accept.
  assert.equal(of({ seq: '43', accepted_at_ms: 900 }, 2), false);
  // Two moving calls, not three.
  assert.equal(of({ seq: '43', accepted_at_ms: 900 }, 3), null);
});

test('effectDeferred: a turn sets the facing, so a second Face that way moves A [wr261204-z1c.1]', () => {
  const calls = [
    call('r1', '41', 'Face', 'East'),
    call('r2', '42', 'Face', 'East'),
    call('r3', '43', 'Step', 'East'),
  ];
  const results = [result('r1', 500), result('r2', 700), result('r3', 900)];
  // r1 turns; r2 is the 1st moving call.
  const event = { seq: '42', accepted_at_ms: 700 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 1, startFacing: 'North' }), false);
});

test('effectDeferred: a Step sets the facing, so a Face its way after it moves A [wr261204-z1c.1]', () => {
  const calls = [call('r1', '41', 'Step', 'East'), call('r2', '42', 'Face', 'East')];
  const results = [result('r1', 500), result('r2', 700)];
  const event = { seq: '42', accepted_at_ms: 700 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 2, startFacing: 'North' }), false);
});

test('effectDeferred does not count a refused Face toward the facing [wr261204-z1c.1]', () => {
  const calls = [call('r1', '41', 'Face'), call('r2', '42'), call('r3', '43', 'Face')];
  const results = [result('r1', 500, 'err'), result('r2', 700), result('r3', 900)];
  // Moving calls: r2, then r3 (a Face North from facing North).
  const event = { seq: '43', accepted_at_ms: 900 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 2, startFacing: 'North' }), false);
});

test('effectDeferred: a refused turn leaves the facing, so a Face toward the start facing moves A [wr261204-z1c.1]', () => {
  const calls = [
    call('r1', '41', 'Face', 'East'),
    call('r2', '42', 'Face', 'North'),
    call('r3', '43'),
  ];
  const results = [result('r1', 500, 'err'), result('r2', 700), result('r3', 900)];
  // Still facing North: r2 is the 1st moving call.
  const event = { seq: '42', accepted_at_ms: 700 };
  assert.equal(effectDeferred({ event, calls, results, fireIdx: 1, startFacing: 'North' }), false);
});

test('effectDeferred: a Jump moves nothing and leaves the facing [wr261204-z1c.1]', () => {
  const calls = [call('r1', '41', 'Jump'), call('r2', '42', 'Face', 'North')];
  const results = [result('r1', 500), result('r2', 700)];
  const event = { seq: '42', accepted_at_ms: 700 };
  const of = (fireIdx) => effectDeferred({ event, calls, results, fireIdx, startFacing: 'North' });
  assert.equal(of(1), false);
  assert.equal(of(2), null);
});

test('effectDeferred is null with fewer moving calls than fireIdx [wr261204-z1c.1]', () => {
  const event = { seq: '42', accepted_at_ms: 1000 };
  const of = (results, fireIdx) =>
    effectDeferred({ event, calls: CALLS, results, fireIdx, startFacing: 'North' });
  assert.equal(of(RESULTS, 3), null);
  // r2 refused: one moving call.
  const refused = [result('r1', 500), result('r2', 1000, 'err')];
  assert.equal(of(refused, 2), null);
  assert.equal(of(RESULTS, 2), false);
});

test('effectDeferred is null without an event or a fireIdx of 1 or more [wr261204-z1c.1]', () => {
  const event = { seq: '42', accepted_at_ms: 1000 };
  const of = (over) =>
    effectDeferred({
      event,
      calls: CALLS,
      results: RESULTS,
      fireIdx: 2,
      startFacing: 'North',
      ...over,
    });
  assert.equal(of({ event: null }), null);
  assert.equal(of({ fireIdx: null }), null);
  assert.equal(of({ fireIdx: 0 }), null);
  assert.equal(of({}), false);
  // fireIdx 1: r1 (seq 41) is the effect step, so a stop of seq 42 was taken later.
  assert.equal(of({ fireIdx: 1 }), true);
});

// ---------- the effect columns of a walk A's page drove ----------

const OWN = '12';
/** A move event as moveEvents gives it, on tile (x, y). */
const effectEvent = (entity_id, kind, x, y, over = {}) => ({
  entity_id,
  zone_id: 1,
  seq: '42',
  kind,
  dir: 'North',
  from_x: x,
  from_y: y,
  from_slot_ms: 2400,
  prev_dir: 'North',
  accepted_at_ms: 2150,
  recv_ms: 2200,
  ...over,
});
/**
 * A's Step calls along `walk`'s legs up to its effect step, the `fireIdx`-th: requests
 * 9 - fireIdx to 8, each of seq 34 + its request id, so the effect step is request 8, seq 42.
 */
const ownCalls = (fireIdx, walk) => {
  const dirs = walk.legs.flatMap(({ dir, steps }) => Array.from({ length: steps }, () => dir));
  return Array.from({ length: fireIdx }, (_, i) => {
    const request_id = 9 - fireIdx + i;
    return { request_id, seq: String(34 + request_id), input: 'Step', dir: dirs[i] };
  });
};
/** `ownCalls` with its first Step a Face the same way, as A's page starts a held walk. */
const faceFirst = (fireIdx, walk) =>
  ownCalls(fireIdx, walk).map((c, i) => (i === 0 ? { ...c, input: 'Face' } : c));
/** A's reducer results, all 'ok': request 8 at `timestamp_ms`, request r 200 ms per step before. */
const ownResult = (timestamp_ms) =>
  Array.from({ length: 8 }, (_, i) => ({
    request_id: i + 1,
    timestamp_ms: timestamp_ms - 200 * (7 - i),
    outcome: 'ok',
    error: null,
  }));
/** Events of other entities and of A's other stop kind, before A's own stop. */
const bystanders = (x, y) => [
  effectEvent('120', 'StopWarp', x, y),
  effectEvent('120', 'StopEncounter', x, y),
];

/** A on the door after2 walk, (1, 11) North to the door (1, 5); in zone 0 from t = 2200. */
const doorAfter2Frames = () => [
  frameA(0, 1, 11, 1, 10),
  frameA(100, 1, 10.5, 1, 10),
  frameA(200, 1, 10, 1, 9),
  frameA(400, 1, 9, 1, 8),
  frameA(600, 1, 8, 1, 7),
  frameA(800, 1, 7, 1, 7),
  frameA(1800, 1, 7, 1, 6),
  frameA(2000, 1, 6, 1, 5),
  frameA(2100, 1, 6, 1, 5),
  frameA(2150, 1, 5.75, 1, 5),
  frameA(2200, 1, 5, 1, 5, 0),
];
const DOOR_AFTER2 = walkOf('door', 'after2');
const doorColumns = (events, over = {}) =>
  effectsModule.effectColumns({
    family: 'door',
    walk: DOOR_AFTER2,
    entityId: OWN,
    events,
    calls: ownCalls(6, DOOR_AFTER2),
    results: ownResult(2100),
    framesA: doorAfter2Frames(),
    stallAtMs: 900,
    ...over,
  });

test("effectColumns of a door after2 walk: A's warp on the door, 2 steps after the stall [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopWarp', 1, 5);
  const events = [...bystanders(1, 9), effectEvent(OWN, 'StopEncounter', 1, 8), own];
  const got = doorColumns(events);
  assert.equal(got.event, own);
  assert.equal(got.effect_kind, 'warp');
  // 2400 - 200 - 2150
  assert.equal(got.effect_lead_ms, 50);
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_after_stall, 2);
  assert.equal(got.effect_deferred, true);
  // On (1, 6) from 2000 until 2150.
  assert.equal(got.own_pause_ms, 150);
  // The last frame before zone 0 is a quarter of the way from (1, 6) to (1, 5).
  assert.equal(got.slide_before_swap, 0.25);
  assert.equal(got.encounter_kind, null);
});

test("effectColumns reads effect_deferred from the stop and A's result of its effect step [wr261204-z1c.1]", () => {
  const events = [effectEvent(OWN, 'StopWarp', 1, 5)];
  assert.equal(doorColumns(events, { results: ownResult(2149.5) }).effect_deferred, false);
  assert.equal(doorColumns(events, { results: ownResult(2149.4) }).effect_deferred, true);
  assert.equal(doorColumns(events, { results: [] }).effect_deferred, null);
});

test('effectColumns of a door walk whose warp a later accepted input took is deferred [wr261204-z1c.1]', () => {
  // The 6th accepted Step (seq 42) reached the door; seq 43 was refused, seq 44 took the warp.
  const calls = [
    ...ownCalls(6, DOOR_AFTER2),
    { request_id: 9, seq: '43', input: 'Step', dir: 'North' },
    { request_id: 10, seq: '44', input: 'Step', dir: 'North' },
  ];
  const results = [
    ...ownResult(2100),
    { request_id: 9, timestamp_ms: 2150, outcome: 'err', error: 'effect pending' },
    { request_id: 10, timestamp_ms: 2400, outcome: 'ok', error: null },
  ];
  const own = effectEvent(OWN, 'StopWarp', 1, 5, { seq: '44', accepted_at_ms: 2400 });
  const got = doorColumns([own], { calls, results });
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_deferred, true);
});

test("effectColumns of a door walk whose warp acted at its own step's accept is not deferred [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopWarp', 1, 5, { seq: '42', accepted_at_ms: 2100 });
  const got = doorColumns([own]);
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_deferred, false);
});

test("effectColumns counts a held walk's first Face toward the walk's start facing as its first step [wr261204-z1c.1]", () => {
  // As logged: Face North from facing North, then 5 Steps; the 6th moving call is seq 42.
  const own = effectEvent(OWN, 'StopWarp', 1, 5, { seq: '42', accepted_at_ms: 2100 });
  const got = doorColumns([own], { calls: faceFirst(6, DOOR_AFTER2) });
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_deferred, false);
});

test("effectColumns of a door walk without A's warp is null in every effect column [wr261204-z1c.1]", () => {
  const got = doorColumns(bystanders(1, 5));
  assert.equal(got.event, null);
  assert.equal(got.effect_kind, null);
  assert.equal(got.effect_lead_ms, null);
  assert.equal(got.fire_idx, null);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.effect_deferred, null);
  assert.equal(got.own_pause_ms, null);
  assert.equal(got.slide_before_swap, null);
  assert.equal(got.encounter_kind, null);
});

test("effectColumns with A's warp on a tile off the path has no fire_idx and no columns that need it [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopWarp', 3, 3);
  const got = doorColumns([own]);
  assert.equal(got.event, own);
  assert.equal(got.effect_kind, 'warp');
  assert.equal(got.effect_lead_ms, 50);
  assert.equal(got.fire_idx, null);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.effect_deferred, null);
  assert.equal(got.own_pause_ms, null);
  assert.equal(got.slide_before_swap, null);
  assert.equal(got.encounter_kind, null);
});

test('effectColumns leaves own_pause_ms and slide_before_swap null at fire_idx 0 and fills them at 1 [wr261204-z1c.1]', () => {
  const atStart = doorColumns([effectEvent(OWN, 'StopWarp', 1, 11)]);
  assert.equal(atStart.fire_idx, 0);
  assert.equal(atStart.effect_after_stall, -4);
  assert.equal(atStart.own_pause_ms, null);
  assert.equal(atStart.slide_before_swap, null);
  const firstStep = doorColumns([effectEvent(OWN, 'StopWarp', 1, 10)]);
  assert.equal(firstStep.fire_idx, 1);
  assert.equal(firstStep.effect_after_stall, -3);
  // On (1, 11) from 0 until 100.
  assert.equal(firstStep.own_pause_ms, 100);
  // The last frame before the swap is past (1, 10): clamped to 1.
  assert.equal(firstStep.slide_before_swap, 1);
});

test('effectColumns without a stall has no effect_after_stall [wr261204-z1c.1]', () => {
  const got = doorColumns([effectEvent(OWN, 'StopWarp', 1, 5)], { stallAtMs: null });
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.own_pause_ms, 150);
});

test('effectColumns of the door walk: the warp on its 7th step, no stall [wr261204-z1c.1]', () => {
  const walk = fixedWalk('door-walk', { k: 0 });
  assert.equal(walk.effectIndex, 7);
  const framesA = [
    frameA(0, 1, 12, 1, 11),
    frameA(1000, 1, 6, 1, 5),
    frameA(1160, 1, 5.5, 1, 5),
    frameA(1200, 1, 5, 1, 4, 0),
  ];
  const own = effectEvent(OWN, 'StopWarp', 1, 5, { from_slot_ms: 1400, accepted_at_ms: 1100 });
  const got = effectsModule.effectColumns({
    family: 'door',
    walk,
    entityId: OWN,
    events: [effectEvent('120', 'StopWarp', 1, 8), own],
    calls: ownCalls(7, walk),
    results: ownResult(1100),
    framesA,
    stallAtMs: null,
  });
  assert.equal(got.event, own);
  assert.equal(got.effect_kind, 'warp');
  assert.equal(got.effect_lead_ms, 100);
  assert.equal(got.fire_idx, 7);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.effect_deferred, false);
  assert.equal(got.own_pause_ms, 160);
  assert.equal(got.slide_before_swap, 0.5);
  assert.equal(got.encounter_kind, null);
});

/** A on the encounter turn walk, (15, 7) West to (9, 7), North onto the grass at (9, 6). */
const encounterTurnFrames = () => [
  frameA(0, 15, 7, 14, 7),
  frameA(200, 14, 7, 13, 7),
  frameA(400, 13, 7, 12, 7),
  frameA(600, 12, 7, 11, 7),
  frameA(800, 11, 7, 11, 7),
  frameA(1800, 11, 7, 10, 7),
  frameA(2000, 10, 7, 9, 7),
  frameA(2200, 9, 7, 9, 6),
  frameA(2330, 9, 6.6, 9, 6),
  frameA(2400, 9, 6, 9, 6),
  frameA(2600, 9, 6, 9, 6, 2),
];
const ENCOUNTER_TURN = walkOf('encounter', 'turn');
const encounterTurnColumns = (events, over = {}) =>
  effectsModule.effectColumns({
    family: 'encounter',
    walk: ENCOUNTER_TURN,
    entityId: OWN,
    events,
    calls: ownCalls(7, ENCOUNTER_TURN),
    results: ownResult(2380),
    framesA: encounterTurnFrames(),
    stallAtMs: 900,
    ...over,
  });

test("effectColumns of an encounter turn walk: A's battle on the grass after the turn [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopEncounter', 9, 6, { from_slot_ms: 2600, accepted_at_ms: 2380 });
  const events = [...bystanders(9, 7), effectEvent(OWN, 'StopWarp', 10, 7), own];
  const got = encounterTurnColumns(events);
  assert.equal(got.event, own);
  assert.equal(got.effect_kind, 'encounter');
  assert.equal(got.effect_lead_ms, 20);
  assert.equal(got.fire_idx, 7);
  assert.equal(got.effect_after_stall, 3);
  assert.equal(got.effect_deferred, false);
  // On (9, 7) from 2200 until 2330.
  assert.equal(got.own_pause_ms, 130);
  // An encounter walk has no slide, even when a later frame is in another zone.
  assert.equal(got.slide_before_swap, null);
  assert.equal(got.encounter_kind, 'turn');
});

test("effectColumns of an encounter walk without A's battle labels it 'none' and nulls the rest [wr261204-z1c.1]", () => {
  const got = encounterTurnColumns(bystanders(9, 6));
  assert.equal(got.event, null);
  assert.equal(got.effect_kind, null);
  assert.equal(got.effect_lead_ms, null);
  assert.equal(got.fire_idx, null);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.effect_deferred, null);
  assert.equal(got.own_pause_ms, null);
  assert.equal(got.slide_before_swap, null);
  assert.equal(got.encounter_kind, 'none');
});

test("effectColumns of an encounter battle on a tile off the path labels it 'none' [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopEncounter', 4, 9, { from_slot_ms: 2600, accepted_at_ms: 2380 });
  const got = encounterTurnColumns([own]);
  assert.equal(got.effect_kind, 'encounter');
  assert.equal(got.effect_lead_ms, 20);
  assert.equal(got.fire_idx, null);
  assert.equal(got.effect_after_stall, null);
  assert.equal(got.own_pause_ms, null);
  assert.equal(got.encounter_kind, 'none');
});

/** A on the encounter after2 walk, (10, 9) West onto the grass at (4, 9). */
const encounterAfter2Frames = () => [
  frameA(0, 10, 9, 9, 9),
  frameA(200, 9, 9, 8, 9),
  frameA(400, 8, 9, 7, 9),
  frameA(600, 7, 9, 6, 9),
  frameA(800, 6, 9, 6, 9),
  frameA(1800, 6, 9, 5, 9),
  frameA(2000, 5, 9, 4, 9),
  frameA(2200, 4, 9, 4, 9),
];
const ENCOUNTER_AFTER2 = walkOf('encounter', 'after2');
const encounterAfter2Kind = (stallAtMs) =>
  effectsModule.effectColumns({
    family: 'encounter',
    walk: ENCOUNTER_AFTER2,
    entityId: OWN,
    events: [effectEvent(OWN, 'StopEncounter', 4, 9)],
    calls: ownCalls(6, ENCOUNTER_AFTER2),
    results: ownResult(2100),
    framesA: encounterAfter2Frames(),
    stallAtMs,
  });

test("effectColumns labels an encounter battle by the stall's place on the path [wr261204-z1c.1]", () => {
  const atStep4 = encounterAfter2Kind(900);
  assert.equal(atStep4.fire_idx, 6);
  assert.equal(atStep4.effect_after_stall, 2);
  assert.equal(atStep4.encounter_kind, 'after2');
  const atStep3 = encounterAfter2Kind(500);
  assert.equal(atStep3.effect_after_stall, 3);
  assert.equal(atStep3.encounter_kind, 'after3');
  const noStall = encounterAfter2Kind(null);
  assert.equal(noStall.effect_after_stall, null);
  assert.equal(noStall.encounter_kind, 'other');
});

test("effectColumns reads the first Face against the walk's own start facing [wr261204-z1c.1]", () => {
  const walk = ENCOUNTER_AFTER2;
  const own = effectEvent(OWN, 'StopEncounter', 4, 9, { seq: '42', accepted_at_ms: 2100 });
  const of = (calls) =>
    effectsModule.effectColumns({
      family: 'encounter',
      walk,
      entityId: OWN,
      events: [own],
      calls,
      results: ownResult(2100),
      framesA: encounterAfter2Frames(),
      stallAtMs: 900,
    });
  // Face West from the start facing West moves A: 6 moving calls.
  assert.equal(of(faceFirst(6, walk)).effect_deferred, false);
  // Face North from facing West turns A: 5 moving calls, short of fire_idx 6.
  const turnFirst = faceFirst(6, walk).map((c, i) => (i === 0 ? { ...c, dir: 'North' } : c));
  assert.equal(of(turnFirst).fire_idx, 6);
  assert.equal(of(turnFirst).effect_deferred, null);
});

// ---------- when A's warp or battle acted, from A's own messages ----------

/** A `character` row's bytes in the module's column order: no queued moves, no encounter hint. */
function characterBytes({ entity, zone, written }) {
  const bytes = new Uint8Array(56);
  const v = new DataView(bytes.buffer);
  v.setBigUint64(0, BigInt(entity), true);
  v.setUint32(8, zone, true);
  v.setInt32(12, 1, true); // tile_x
  v.setInt32(16, 5, true); // tile_y
  v.setUint8(20, 0); // facing North
  v.setUint8(21, 0); // action Idle
  v.setBigInt64(22, BigInt(written - 50), true); // move_started_at_ms
  v.setUint32(30, 1, true); // sprite_id
  v.setUint32(34, 0, true); // an empty move_queue
  v.setBigUint64(38, 7n, true); // acked_seq
  v.setBigInt64(46, BigInt(written), true); // written_at_ms
  v.setUint8(54, 0); // held false
  v.setUint8(55, 1); // encounter_hint None
  return bytes;
}
const ownAt = (zone, written) => characterBytes({ entity: OWN, zone, written });
const otherAt = (zone, written) => characterBytes({ entity: '120', zone, written });
/** A decoded server message carrying the given tables' rows. */
const txOf = (...tables) => ({ kind: 'TransactionUpdate', tables });
const charTable = (inserts, deletes = []) => ({ table: 'character', inserts, deletes });
const battleTable = (inserts, deletes = []) => ({ table: 'my_battle', inserts, deletes });
const BATTLE_ROW = Uint8Array.from([9, 0, 0, 0]);
const atFrame = (atMs, ...messages) => ({ atMs, messages });
const actedAt = (family, frames, over = {}) =>
  effectsModule.effectActedAt({ family, frames, entityId: OWN, zoneId: 1, ...over });

test("effectActedAt of a door walk is the written_at_ms of A's first own row outside the walk's zone [wr261204-z1c.1]", () => {
  const frames = [
    atFrame(1000, txOf(charTable([ownAt(1, 1000)]))),
    atFrame(2250, txOf(charTable([ownAt(0, 2200)], [ownAt(1, 2000)]))),
    atFrame(2450, txOf(charTable([ownAt(0, 2400)], [ownAt(0, 2200)]))),
  ];
  assert.equal(actedAt('door', frames), 2200);
  // Read against the zone given: from zone 0, the first row outside it is the zone 1 insert.
  assert.equal(actedAt('door', frames, { zoneId: 0 }), 1000);
  // A lone insert in another zone counts as well as an update.
  assert.equal(actedAt('door', [atFrame(2250, txOf(charTable([ownAt(0, 2210)])))]), 2210);
});

test("effectActedAt of a door walk ignores another entity's row in another zone [wr261204-z1c.1]", () => {
  const bystander = atFrame(2100, txOf(charTable([otherAt(0, 2100)], [otherAt(1, 1900)])));
  assert.equal(actedAt('door', [bystander]), null);
  const own = atFrame(2300, txOf(charTable([ownAt(0, 2300)], [ownAt(1, 2000)])));
  assert.equal(actedAt('door', [bystander, own]), 2300);
});

test("effectActedAt of a door walk ignores A's own rows in the walk's zone [wr261204-z1c.1]", () => {
  const frames = [
    atFrame(1000, txOf(charTable([ownAt(1, 1000)]))),
    atFrame(1200, txOf(charTable([ownAt(1, 1200)], [ownAt(1, 1000)]))),
  ];
  assert.equal(actedAt('door', frames), null);
  assert.equal(actedAt('door', []), null);
});

test("effectActedAt of a door walk ignores A's own row deletes [wr261204-z1c.1]", () => {
  const lone = atFrame(1500, txOf(charTable([], [ownAt(0, 1500)])));
  assert.equal(actedAt('door', [lone]), null);
  const moved = atFrame(2250, txOf(charTable([ownAt(0, 2200)], [ownAt(1, 2000)])));
  assert.equal(actedAt('door', [lone, moved]), 2200);
});

test('effectActedAt compares entity ids as strings [wr261204-z1c.1]', () => {
  const door = [atFrame(2250, txOf(charTable([ownAt(0, 2200)], [ownAt(1, 2000)])))];
  assert.equal(actedAt('door', door, { entityId: 12 }), 2200);
  assert.equal(actedAt('door', door, { entityId: 12n }), 2200);
  const battle = [atFrame(2400, txOf(battleTable([BATTLE_ROW]), charTable([ownAt(1, 2380)])))];
  assert.equal(actedAt('encounter', battle, { entityId: 12 }), 2380);
  assert.equal(actedAt('encounter', battle, { entityId: 12n }), 2380);
});

test("effectActedAt of an encounter walk is A's own row's written_at_ms in the first frame that inserts a my_battle row [wr261204-z1c.1]", () => {
  const frames = [
    atFrame(2000, txOf(charTable([ownAt(1, 2000)], [ownAt(1, 1800)]))),
    atFrame(
      2400,
      txOf(battleTable([BATTLE_ROW])),
      txOf(charTable([otherAt(1, 2370)])),
      txOf(charTable([ownAt(1, 2380)], [ownAt(1, 2000)])),
      txOf(charTable([ownAt(1, 2390)], [ownAt(1, 2380)])),
    ),
    atFrame(2600, txOf(charTable([ownAt(1, 2600)], [ownAt(1, 2390)]))),
  ];
  assert.equal(actedAt('encounter', frames), 2380);
  // The battle row may come in a later message of the frame than A's own row.
  const ownFirst = atFrame(
    2400,
    txOf(charTable([ownAt(1, 2380)], [ownAt(1, 2000)])),
    txOf(battleTable([BATTLE_ROW])),
  );
  assert.equal(actedAt('encounter', [ownFirst]), 2380);
});

test("effectActedAt of an encounter walk is null when the battle's frame has no own row, even with one later [wr261204-z1c.1]", () => {
  const battle = atFrame(2400, txOf(battleTable([BATTLE_ROW]), charTable([otherAt(1, 2380)])));
  const later = atFrame(2600, txOf(charTable([ownAt(1, 2600)], [ownAt(1, 2000)])));
  assert.equal(actedAt('encounter', [battle, later]), null);
  // Only the first battle frame is read.
  const laterBattle = atFrame(2600, txOf(battleTable([BATTLE_ROW]), charTable([ownAt(1, 2600)])));
  assert.equal(actedAt('encounter', [battle, laterBattle]), null);
  assert.equal(actedAt('encounter', [laterBattle]), 2600);
});

test("effectActedAt of an encounter walk ignores A's own row deletes in the battle's frame [wr261204-z1c.1]", () => {
  const deleted = atFrame(2400, txOf(battleTable([BATTLE_ROW]), charTable([], [ownAt(1, 2380)])));
  assert.equal(actedAt('encounter', [deleted]), null);
});

test('effectActedAt of an encounter walk does not count a my_battle delete as a battle [wr261204-z1c.1]', () => {
  const own = charTable([ownAt(1, 2380)], [ownAt(1, 2000)]);
  assert.equal(
    actedAt('encounter', [atFrame(2400, txOf(battleTable([], [BATTLE_ROW]), own))]),
    null,
  );
  assert.equal(actedAt('encounter', [atFrame(2400, txOf(battleTable([], []), own))]), null);
  assert.equal(actedAt('encounter', [atFrame(2400, txOf(battleTable([BATTLE_ROW]), own))]), 2380);
  const ended = atFrame(2400, txOf(battleTable([], [BATTLE_ROW]), own));
  const began = atFrame(2600, txOf(battleTable([BATTLE_ROW]), charTable([ownAt(1, 2600)])));
  assert.equal(actedAt('encounter', [ended, began]), 2600);
});

test('effectActedAt of an encounter walk with no battle is null [wr261204-z1c.1]', () => {
  const frames = [
    atFrame(2000, txOf(charTable([ownAt(1, 2000)]))),
    atFrame(2400, txOf(charTable([ownAt(1, 2380)], [ownAt(1, 2000)]))),
  ];
  assert.equal(actedAt('encounter', frames), null);
  assert.equal(actedAt('encounter', []), null);
});

test('effectActedAt refuses a family that is not door or encounter [wr261204-z1c.1]', () => {
  const frames = [atFrame(2250, txOf(charTable([ownAt(0, 2200)])))];
  for (const family of ['warp', 'burst', 'Door', undefined]) {
    assert.throws(() => actedAt(family, frames), Error, String(family));
  }
  assert.equal(actedAt('door', frames), 2200);
});

// ---------- the effect's event: its own stop, or the release before it acted ----------

const pickEvent = (events, over = {}) =>
  effectsModule.effectEvent({ family: 'door', events, entityId: OWN, actedAtMs: 2300, ...over });
const releaseOf = (entity_id, x, y, over = {}) =>
  effectEvent(entity_id, 'StopReleased', x, y, { accepted_at_ms: 2050, ...over });

test("effectEvent is the effect's own stop, the same object, over a release [wr261204-z1c.1]", () => {
  const warp = effectEvent(OWN, 'StopWarp', 1, 5);
  const doorEvents = [releaseOf(OWN, 1, 5), effectEvent('120', 'StopWarp', 1, 5), warp];
  assert.equal(pickEvent(doorEvents), warp);
  assert.equal(pickEvent(doorEvents, { actedAtMs: null }), warp);
  assert.deepEqual(warp, effectEvent(OWN, 'StopWarp', 1, 5));
  const battle = effectEvent(OWN, 'StopEncounter', 4, 9);
  const encounterEvents = [releaseOf(OWN, 4, 9), effectEvent(OWN, 'StopWarp', 4, 9), battle];
  assert.equal(pickEvent(encounterEvents, { family: 'encounter' }), battle);
});

test("effectEvent without the stop is A's release copied as the family's stop at the time it acted [wr261204-z1c.1]", () => {
  const release = releaseOf(OWN, 1, 5, { seq: '44', from_slot_ms: 2400 });
  const events = [releaseOf('120', 1, 5), effectEvent(OWN, 'StopEncounter', 1, 7), release];
  const got = pickEvent(events);
  assert.deepEqual(got, {
    ...effectEvent(OWN, 'StopWarp', 1, 5, { seq: '44', from_slot_ms: 2400 }),
    accepted_at_ms: 2300,
    released_first: true,
  });
  assert.notEqual(got, release);
  assert.deepEqual(release, releaseOf(OWN, 1, 5, { seq: '44', from_slot_ms: 2400 }));
  const battle = pickEvent([releaseOf(OWN, 4, 9)], { family: 'encounter', actedAtMs: 2450 });
  assert.deepEqual(battle, {
    ...effectEvent(OWN, 'StopEncounter', 4, 9),
    accepted_at_ms: 2450,
    released_first: true,
  });
});

test('effectEvent takes the last release of A at or before the time the effect acted [wr261204-z1c.1]', () => {
  const events = [
    releaseOf(OWN, 1, 8, { seq: '40', accepted_at_ms: 1000 }),
    releaseOf(OWN, 1, 6, { seq: '42', accepted_at_ms: 2000 }),
    releaseOf(OWN, 1, 5, { seq: '43', accepted_at_ms: 2300 }),
    releaseOf(OWN, 1, 4, { seq: '45', accepted_at_ms: 2500 }),
  ];
  assert.equal(pickEvent(events, { actedAtMs: 2300 }).seq, '43');
  assert.equal(pickEvent(events, { actedAtMs: 2299 }).seq, '42');
  assert.equal(pickEvent(events, { actedAtMs: 2299 }).from_y, 6);
  // Last in the events' order, not the latest accepted.
  const unordered = [
    releaseOf(OWN, 1, 5, { seq: '43', accepted_at_ms: 2000 }),
    releaseOf(OWN, 1, 8, { seq: '40', accepted_at_ms: 1000 }),
  ];
  assert.equal(pickEvent(unordered).seq, '40');
});

test('effectEvent ignores a release accepted after the effect acted [wr261204-z1c.1]', () => {
  const events = [releaseOf(OWN, 1, 5, { accepted_at_ms: 2400 })];
  assert.equal(pickEvent(events, { actedAtMs: 2300 }), null);
  assert.equal(pickEvent(events, { actedAtMs: 2400 }).accepted_at_ms, 2400);
});

test("effectEvent ignores another entity's release and A's other stops [wr261204-z1c.1]", () => {
  const others = [
    releaseOf('120', 1, 5),
    releaseOf('1', 1, 5),
    effectEvent(OWN, 'Stop', 1, 5, { accepted_at_ms: 2050 }),
    effectEvent(OWN, 'StopLock', 1, 5, { accepted_at_ms: 2050 }),
    effectEvent(OWN, 'Move', 1, 5, { accepted_at_ms: 2050 }),
  ];
  assert.equal(pickEvent(others), null);
  assert.equal(pickEvent([...others, releaseOf(OWN, 1, 5)]).from_y, 5);
});

test('effectEvent with no stop and no time the effect acted is null [wr261204-z1c.1]', () => {
  assert.equal(pickEvent([releaseOf(OWN, 1, 5)], { actedAtMs: null }), null);
  assert.equal(pickEvent([], { actedAtMs: 2300 }), null);
});

// ---------- the effect columns of a walk released before its effect acted ----------

/** A's release from the door at (1, 5), its step's slot ending at 2400. */
const doorRelease = () => releaseOf(OWN, 1, 5, { from_slot_ms: 2400, accepted_at_ms: 2050 });

test('effectColumns of a door after2 walk released before its warp acted reads the warp from the release [wr261204-z1c.1]', () => {
  const release = doorRelease();
  const got = doorColumns([...bystanders(1, 9), release], { actedAtMs: 2350 });
  assert.deepEqual(got.event, {
    ...release,
    kind: 'StopWarp',
    accepted_at_ms: 2350,
    released_first: true,
  });
  assert.equal(got.effect_kind, 'warp');
  // 2400 - 200 - 2350
  assert.equal(got.effect_lead_ms, -150);
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_after_stall, 2);
  // Seq 42's call succeeded at 2100, before 2350.
  assert.equal(got.effect_deferred, true);
  assert.equal(got.own_pause_ms, 150);
  assert.equal(got.slide_before_swap, 0.25);
  assert.equal(got.encounter_kind, null);
});

test('effectColumns of a released walk reads effect_deferred against the time the effect acted [wr261204-z1c.1]', () => {
  const events = [doorRelease()];
  const at = (stamp) => doorColumns(events, { actedAtMs: 2350, results: ownResult(stamp) });
  assert.equal(at(2349.5).effect_deferred, false);
  assert.equal(at(2349.4).effect_deferred, true);
});

test('effectColumns of an encounter after2 walk released before its battle acted [wr261204-z1c.1]', () => {
  const got = effectsModule.effectColumns({
    family: 'encounter',
    walk: ENCOUNTER_AFTER2,
    entityId: OWN,
    events: [effectEvent('120', 'StopEncounter', 4, 9), releaseOf(OWN, 4, 9)],
    calls: ownCalls(6, ENCOUNTER_AFTER2),
    results: ownResult(2100),
    framesA: encounterAfter2Frames(),
    stallAtMs: 900,
    actedAtMs: 2450,
  });
  assert.equal(got.event.kind, 'StopEncounter');
  assert.equal(got.event.released_first, true);
  assert.equal(got.effect_kind, 'encounter');
  // 2400 - 200 - 2450
  assert.equal(got.effect_lead_ms, -250);
  assert.equal(got.fire_idx, 6);
  assert.equal(got.effect_after_stall, 2);
  assert.equal(got.effect_deferred, true);
  assert.equal(got.slide_before_swap, null);
  assert.equal(got.encounter_kind, 'after2');
});

test('effectColumns of an encounter turn walk released before its battle acted labels it turn [wr261204-z1c.1]', () => {
  const release = releaseOf(OWN, 9, 6, { from_slot_ms: 2600, accepted_at_ms: 2300 });
  const got = encounterTurnColumns([release], { actedAtMs: 2420 });
  assert.equal(got.effect_kind, 'encounter');
  // 2600 - 200 - 2420
  assert.equal(got.effect_lead_ms, -20);
  assert.equal(got.fire_idx, 7);
  assert.equal(got.effect_after_stall, 3);
  // Seq 42's call succeeded at 2380, 40 ms before.
  assert.equal(got.effect_deferred, true);
  assert.equal(got.own_pause_ms, 130);
  assert.equal(got.encounter_kind, 'turn');
});

test("effectColumns with the time the effect acted still takes the effect's own stop first [wr261204-z1c.1]", () => {
  const own = effectEvent(OWN, 'StopWarp', 1, 5);
  const got = doorColumns([doorRelease(), own], { actedAtMs: 2350 });
  assert.equal(got.event, own);
  assert.equal(got.effect_lead_ms, 50);
  assert.equal(got.fire_idx, 6);
});

test('effectColumns without the time the effect acted records no effect for a walk with only a release [wr261204-z1c.1]', () => {
  for (const got of [
    doorColumns([doorRelease()]),
    doorColumns([doorRelease()], { actedAtMs: null }),
  ]) {
    assert.equal(got.event, null);
    assert.equal(got.effect_kind, null);
    assert.equal(got.effect_lead_ms, null);
    assert.equal(got.fire_idx, null);
    assert.equal(got.effect_after_stall, null);
    assert.equal(got.effect_deferred, null);
    assert.equal(got.own_pause_ms, null);
    assert.equal(got.slide_before_swap, null);
    assert.equal(got.encounter_kind, null);
  }
  const battle = encounterTurnColumns([releaseOf(OWN, 9, 6)]);
  assert.equal(battle.effect_kind, null);
  assert.equal(battle.fire_idx, null);
  assert.equal(battle.encounter_kind, 'none');
});

// ---------- the label of where a walk's effect was read from ----------

const sourceOf = (effect, actedAtMs) => effectsModule.effectSource({ effect, actedAtMs });

test('effectSource is null without effect columns [wr261204-z1c.1]', () => {
  assert.equal(sourceOf(null, 2350), null);
  assert.equal(sourceOf(null, null), null);
});

test("effectSource is 'release' for an effect read from A's release [wr261204-z1c.1]", () => {
  const effect = doorColumns([doorRelease()], { actedAtMs: 2350 });
  assert.equal(effect.event.released_first, true);
  assert.equal(sourceOf(effect, 2350), 'release');
});

test("effectSource is 'event' for an effect with its own stop [wr261204-z1c.1]", () => {
  const effect = doorColumns([effectEvent(OWN, 'StopWarp', 1, 5)], { actedAtMs: 2350 });
  assert.equal(sourceOf(effect, 2350), 'event');
  assert.equal(sourceOf(effect, null), 'event');
  const notReleased = { ...effect, event: { ...effect.event, released_first: false } };
  assert.equal(sourceOf(notReleased, 2350), 'event');
});

test("effectSource is 'rows only' when A's rows show the effect but no stop names it [wr261204-z1c.1]", () => {
  const effect = doorColumns(bystanders(1, 5));
  assert.equal(effect.event, null);
  assert.equal(sourceOf(effect, 2350), 'rows only');
  assert.equal(sourceOf(effect, 0), 'rows only');
  assert.equal(sourceOf(effect, null), null);
});

// ---------- the effect columns of a scripted burst ----------

const WALKER = '33';
const BURST_SENDS = [
  { at_ms: 0, kind: 'step' },
  { at_ms: 20, kind: 'step' },
  { at_ms: 40, kind: 'turn' },
  { at_ms: 60, kind: 'step' },
  { at_ms: 80, kind: 'release' },
];
const encounterBurst = (events, over = {}) =>
  effectsModule.burstColumns({
    family: 'encounter',
    walk: walkOf('encounter', 'burst', { i: 0 }),
    entityId: WALKER,
    events,
    sends: BURST_SENDS,
    refusals: { blocked: 2, 'stale seq': 1 },
    ...over,
  });
const walkerBattle = (x, y) =>
  effectEvent(WALKER, 'StopEncounter', x, y, { from_slot_ms: 1000, accepted_at_ms: 760 });

test("burstColumns of an encounter burst: the walker's battle on step 2, its step sends and refusals [wr261204-z1c.3]", () => {
  const events = [effectEvent(OWN, 'StopEncounter', 5, 9), walkerBattle(4, 9)];
  const got = encounterBurst(events);
  assert.equal(got.effect_kind, 'encounter');
  // 1000 - 200 - 760
  assert.equal(got.effect_lead_ms, 40);
  assert.equal(got.fire_idx, 2);
  assert.equal(got.burst_step, 2);
  assert.equal(got.sends_n, 3);
  assert.deepEqual(got.refusals, { blocked: 2, 'stale seq': 1 });
  assert.equal(got.encounter_kind, 'burst');
});

test('burstColumns copies the refusal counts [wr261204-z1c.3]', () => {
  const refusals = { blocked: 2 };
  const got = encounterBurst([walkerBattle(4, 9)], { refusals });
  assert.deepEqual(got.refusals, { blocked: 2 });
  assert.notEqual(got.refusals, refusals);
  got.refusals.blocked = 9;
  assert.deepEqual(refusals, { blocked: 2 });
});

test("burstColumns labels an encounter burst 'burst' on steps 2 to 4 and 'other' on 1 and 5 [wr261204-z1c.3]", () => {
  for (const [x, idx, want] of [
    [5, 1, 'other'],
    [4, 2, 'burst'],
    [3, 3, 'burst'],
    [2, 4, 'burst'],
    [1, 5, 'other'],
  ]) {
    const got = encounterBurst([walkerBattle(x, 9)]);
    assert.equal(got.fire_idx, idx, `x ${x}`);
    assert.equal(got.burst_step, idx, `x ${x}`);
    assert.equal(got.encounter_kind, want, `x ${x}`);
  }
});

test("burstColumns without the walker's battle labels it 'none' with null effect columns [wr261204-z1c.3]", () => {
  const got = encounterBurst([effectEvent(OWN, 'StopEncounter', 4, 9)]);
  assert.equal(got.effect_kind, null);
  assert.equal(got.effect_lead_ms, null);
  assert.equal(got.fire_idx, null);
  assert.equal(got.burst_step, null);
  assert.equal(got.sends_n, 3);
  assert.deepEqual(got.refusals, { blocked: 2, 'stale seq': 1 });
  assert.equal(got.encounter_kind, 'none');
});

test("burstColumns counts only the sends of kind 'step' [wr261204-z1c.3]", () => {
  const events = [walkerBattle(4, 9)];
  assert.equal(encounterBurst(events, { sends: [] }).sends_n, 0);
  const turns = [
    { at_ms: 0, kind: 'turn' },
    { at_ms: 20, kind: 'release' },
  ];
  assert.equal(encounterBurst(events, { sends: turns }).sends_n, 0);
  assert.equal(
    encounterBurst(events, { sends: [...turns, { at_ms: 40, kind: 'step' }] }).sends_n,
    1,
  );
});

test("burstColumns of a door burst: the walker's warp on the door, step 3, no encounter label [wr261204-z1c.3]", () => {
  const walk = walkOf('door', 'burst', { i: 1 });
  const events = [
    effectEvent(WALKER, 'StopEncounter', 1, 7),
    effectEvent(OWN, 'StopWarp', 1, 6),
    effectEvent(WALKER, 'StopWarp', 1, 5, { from_slot_ms: 900, accepted_at_ms: 800 }),
  ];
  const got = effectsModule.burstColumns({
    family: 'door',
    walk,
    entityId: WALKER,
    events,
    sends: BURST_SENDS,
    refusals: {},
  });
  assert.equal(got.effect_kind, 'warp');
  assert.equal(got.effect_lead_ms, -100);
  assert.equal(got.fire_idx, 3);
  assert.equal(got.burst_step, 3);
  assert.equal(got.sends_n, 3);
  assert.deepEqual(got.refusals, {});
  assert.equal(got.encounter_kind, null);
});

// ---------- a Leave is never a walk's stop ----------

/** A character's Leave of the zone on (x, y), dated later than the walk's own events. */
const leaveOf = (entity_id, x, y, over = {}) =>
  effectEvent(entity_id, 'Leave', x, y, {
    seq: '47',
    from_slot_ms: 2900,
    accepted_at_ms: 2900,
    ...over,
  });
const withoutLeaves = (events) => events.filter((e) => e.kind !== 'Leave');

test("effectAt finds the walker's stop of the kind and never its Leave, before or after the stop [wr261204-y14]", () => {
  for (const kind of ['StopWarp', 'StopEncounter']) {
    const stop = effectEvent(OWN, kind, 1, 5);
    const at = (events) => effectAt({ events, entityId: OWN, kind });
    assert.equal(at([leaveOf('120', 1, 6), stop, leaveOf(OWN, 1, 5)]), stop, kind);
    const earlierLeave = leaveOf(OWN, 1, 8, { seq: '30', accepted_at_ms: 1000 });
    assert.equal(at([earlierLeave, stop]), stop, kind);
  }
});

test('effectAt is null for a walker whose only event of note is a Leave [wr261204-y14]', () => {
  for (const kind of ['StopWarp', 'StopEncounter']) {
    const events = [leaveOf('120', 1, 6), leaveOf(OWN, 1, 5, { accepted_at_ms: 2250 })];
    assert.equal(effectAt({ events, entityId: OWN, kind }), null, kind);
    // Positive control: the same list with the walker's stop finds it.
    const stop = effectEvent(OWN, kind, 1, 5);
    assert.equal(effectAt({ events: [...events, stop], entityId: OWN, kind }), stop, kind);
  }
});

test("effectEvent is the walker's own stop with the walker's Leave as its newest event [wr261204-y14]", () => {
  const warp = effectEvent(OWN, 'StopWarp', 1, 5);
  const doorEvents = [releaseOf(OWN, 1, 5), leaveOf('120', 1, 6), warp, leaveOf(OWN, 1, 5)];
  assert.equal(pickEvent(doorEvents), warp);
  assert.equal(pickEvent(doorEvents, { actedAtMs: null }), warp);
  const battle = effectEvent(OWN, 'StopEncounter', 4, 9);
  const encounterEvents = [releaseOf(OWN, 4, 9), battle, leaveOf('120', 5, 9), leaveOf(OWN, 4, 9)];
  assert.equal(pickEvent(encounterEvents, { family: 'encounter' }), battle);
  assert.equal(pickEvent(encounterEvents, { family: 'encounter', actedAtMs: null }), battle);
});

test("effectEvent without the stop takes the walker's release, not a Leave after it in the list [wr261204-y14]", () => {
  const release = releaseOf(OWN, 1, 5, { seq: '44', from_slot_ms: 2400 });
  const want = (family, actedAtMs) => ({
    ...release,
    kind: family === 'door' ? 'StopWarp' : 'StopEncounter',
    accepted_at_ms: actedAtMs,
    released_first: true,
  });
  // A Leave of the walker at or before the time the effect acted, and one after it.
  for (const leaveAt of [2250, 2300, 2900]) {
    const events = [
      leaveOf('120', 1, 6, { accepted_at_ms: 2100 }),
      release,
      leaveOf(OWN, 1, 7, { accepted_at_ms: leaveAt, from_slot_ms: leaveAt }),
    ];
    assert.deepEqual(pickEvent(events), want('door', 2300), `door, Leave at ${leaveAt}`);
    assert.deepEqual(
      pickEvent(events, { family: 'encounter', actedAtMs: 2950 }),
      want('encounter', 2950),
      `encounter, Leave at ${leaveAt}`,
    );
  }
});

test("effectEvent without the stop takes the walker's release, not a Leave before it in the list [wr261204-y14]", () => {
  const release = releaseOf(OWN, 1, 5, { seq: '44', from_slot_ms: 2400 });
  const events = [leaveOf(OWN, 1, 8, { seq: '30', accepted_at_ms: 1000 }), release];
  assert.deepEqual(pickEvent(events), {
    ...release,
    kind: 'StopWarp',
    accepted_at_ms: 2300,
    released_first: true,
  });
});

test('effectEvent with only a Leave of the walker, no stop and no release, is null [wr261204-y14]', () => {
  const events = [leaveOf('120', 1, 6), leaveOf(OWN, 1, 5, { accepted_at_ms: 2250 })];
  for (const family of ['door', 'encounter']) {
    assert.equal(pickEvent(events, { family }), null, family);
    assert.equal(pickEvent(events, { family, actedAtMs: null }), null, family);
  }
  // Positive control: a release of the walker before the Leave is taken.
  assert.equal(pickEvent([releaseOf(OWN, 1, 5), ...events]).released_first, true);
});

test('effectLead refuses a Leave, naming its kind [wr261204-y14]', () => {
  assert.throws(() => effectLead(leaveOf(OWN, 1, 5)), /Leave/);
});

test('effectColumns of a door walk give the same columns with Leaves in the list as without [wr261204-y14]', () => {
  const own = effectEvent(OWN, 'StopWarp', 1, 5);
  const withStop = [...bystanders(1, 9), leaveOf('120', 1, 7), own, leaveOf(OWN, 1, 4)];
  const got = doorColumns(withStop);
  assert.deepEqual(got, doorColumns(withoutLeaves(withStop)));
  assert.equal(got.event, own);
  assert.equal(got.fire_idx, 6);
  const noStop = [...bystanders(1, 5), leaveOf(OWN, 1, 5, { accepted_at_ms: 2250 })];
  for (const over of [{}, { actedAtMs: 2350 }]) {
    const none = doorColumns(noStop, over);
    assert.deepEqual(none, doorColumns(withoutLeaves(noStop), over));
    assert.equal(none.event, null);
  }
  const released = [
    doorRelease(),
    leaveOf('120', 1, 7),
    leaveOf(OWN, 1, 5, { accepted_at_ms: 2250 }),
  ];
  const fromRelease = doorColumns(released, { actedAtMs: 2350 });
  assert.deepEqual(fromRelease, doorColumns(withoutLeaves(released), { actedAtMs: 2350 }));
  assert.equal(fromRelease.event.released_first, true);
  assert.equal(fromRelease.effect_lead_ms, -150);
});

test('effectColumns of an encounter walk whose walker left after its battle give the columns without the Leave [wr261204-y14]', () => {
  const own = effectEvent(OWN, 'StopEncounter', 9, 6, { from_slot_ms: 2600, accepted_at_ms: 2380 });
  const withStop = [...bystanders(9, 7), leaveOf('120', 10, 7), own, leaveOf(OWN, 9, 6)];
  const got = encounterTurnColumns(withStop);
  assert.deepEqual(got, encounterTurnColumns(withoutLeaves(withStop)));
  assert.equal(got.event, own);
  assert.equal(got.encounter_kind, 'turn');
  const release = releaseOf(OWN, 9, 6, { from_slot_ms: 2600, accepted_at_ms: 2300 });
  const released = [release, leaveOf(OWN, 9, 6, { accepted_at_ms: 2400, from_slot_ms: 2400 })];
  const fromRelease = encounterTurnColumns(released, { actedAtMs: 2420 });
  assert.deepEqual(fromRelease, encounterTurnColumns([release], { actedAtMs: 2420 }));
  assert.equal(fromRelease.effect_lead_ms, -20);
  const onlyLeave = [leaveOf(OWN, 9, 6, { accepted_at_ms: 2400 })];
  for (const over of [{}, { actedAtMs: 2420 }]) {
    const none = encounterTurnColumns(onlyLeave, over);
    assert.deepEqual(none, encounterTurnColumns([], over));
    assert.equal(none.encounter_kind, 'none');
  }
});

test('burstColumns give the same columns with Leaves in the list as without [wr261204-y14]', () => {
  const withBattle = [
    leaveOf(OWN, 5, 9),
    walkerBattle(4, 9),
    leaveOf(WALKER, 4, 9, { accepted_at_ms: 900 }),
  ];
  const got = encounterBurst(withBattle);
  assert.deepEqual(got, encounterBurst(withoutLeaves(withBattle)));
  assert.equal(got.fire_idx, 2);
  assert.equal(got.encounter_kind, 'burst');
  const onlyLeave = [leaveOf(WALKER, 4, 9, { accepted_at_ms: 700 })];
  const none = encounterBurst(onlyLeave);
  assert.deepEqual(none, encounterBurst([]));
  assert.equal(none.encounter_kind, 'none');
  const door = (events) =>
    effectsModule.burstColumns({
      family: 'door',
      walk: walkOf('door', 'burst', { i: 1 }),
      entityId: WALKER,
      events,
      sends: BURST_SENDS,
      refusals: {},
    });
  const doorEvents = [
    leaveOf(WALKER, 1, 7, { seq: '30', accepted_at_ms: 500 }),
    effectEvent(WALKER, 'StopWarp', 1, 5, { from_slot_ms: 900, accepted_at_ms: 800 }),
    leaveOf(WALKER, 1, 5),
  ];
  assert.deepEqual(door(doorEvents), door(withoutLeaves(doorEvents)));
  assert.equal(door(doorEvents).fire_idx, 3);
});
