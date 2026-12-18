// effects.mjs: the door and encounter rows' walks, their effect steps and stalls, the burst's
// effect step, and the watcher of the door walk's destination zone, on the real zones 1 and 0.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  assert.equal(burstEffectStep(8), 2);
  assert.equal(burstEffectStep(10), 4);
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

const CALLS = [
  { request_id: 'r1', seq: '41' },
  { request_id: 'r2', seq: '42' },
  { request_id: 'r3', seq: '42' },
];
const result = (request_id, timestamp_ms, outcome = 'ok') => ({
  request_id,
  timestamp_ms,
  outcome,
});

test('effectDeferred is true past 0.5 ms after the step that caused it, false at 0.5 [wr261204-z1c.1]', () => {
  const results = [result('r1', 500), result('r3', 1000)];
  const at = (accepted_at_ms) =>
    effectDeferred({ event: { seq: '42', accepted_at_ms }, calls: CALLS, results });
  assert.equal(at(1000.5), false);
  assert.equal(at(1000.501), true);
  assert.equal(at(1000), false);
  assert.equal(at(1400), true);
});

test("effectDeferred reads the last call of the event's seq [wr261204-z1c.1]", () => {
  // r2 would read as deferred, r3 as not.
  const results = [result('r2', 900), result('r3', 1000)];
  const event = { seq: '42', accepted_at_ms: 1000.5 };
  assert.equal(effectDeferred({ event, calls: CALLS, results }), false);
  assert.equal(effectDeferred({ event, calls: CALLS.slice(0, 2), results }), true);
});

test("effectDeferred is null without an event, a call of its seq or an 'ok' result [wr261204-z1c.1]", () => {
  const results = [result('r1', 500), result('r3', 1000)];
  assert.equal(effectDeferred({ event: null, calls: CALLS, results }), null);
  const lost = { seq: '43', accepted_at_ms: 1400 };
  assert.equal(effectDeferred({ event: lost, calls: CALLS, results }), null);
  const event = { seq: '42', accepted_at_ms: 1400 };
  assert.equal(effectDeferred({ event, calls: CALLS, results: [result('r1', 500)] }), null);
  const refused = [result('r3', 1000, 'refused')];
  assert.equal(effectDeferred({ event, calls: CALLS, results: refused }), null);
  assert.equal(effectDeferred({ event, calls: CALLS, results: [result('r3', 1000)] }), true);
});
