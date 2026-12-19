// patterns.mjs: the seeded walk-pattern mix, the page's key script for a walk, and the rig rows'
// fixed protocol walks, on the real zone 1.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixedWalk, keyPlan, MIX, planWalks } from './patterns.mjs';
import { mulberry32, seedOf } from './rng.mjs';
import { loadZone, pathProblems, pathTiles } from './zone-map.mjs';

const zone = loadZone(1, { watcher: { x: 2, y: 5 }, anchor: { x: 10, y: 7 } });
const ANCHOR = { x: 10, y: 7 };
const DIRS = ['North', 'South', 'East', 'West'];
const DIRV = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };
const OPPOSITE = { North: 'South', South: 'North', East: 'West', West: 'East' };
const ONE_LEG = new Set(['straight', 'tap', 'turn-walk', 'stop-go-quick', 'stop-go-real', 'bump']);
const EPS = 1e-9;

const PARTS = ['u40-120', 60, 1, 'tuning'];
let bigPlan;
// 4,000 counted walks on one seed, shared by the tests that look at the mix as a whole.
const big = () =>
  (bigPlan ??= planWalks({ zone, seedParts: ['u20-140', 30, 2, 'heldOut'], count: 4000 }));

const along = (tile, dir, n) => ({ x: tile.x + DIRV[dir][0] * n, y: tile.y + DIRV[dir][1] * n });
const inRange = (v, lo, hi) => typeof v === 'number' && v >= lo - EPS && v <= hi + EPS;
const corners = (w) => {
  const out = [];
  let t = w.start;
  for (let i = 0; i < w.legs.length - 1; i++) {
    t = along(t, w.legs[i].dir, w.legs[i].steps);
    out.push(t);
  }
  return out;
};
const withoutSeed = (plan) => plan.map(({ seed: _seed, ...rest }) => rest);

test('wr261204-y4.7: MIX is the frozen list of classes and shares in the plan order', () => {
  assert.ok(Object.isFrozen(MIX));
  assert.deepEqual(
    MIX.map(({ cls, share }) => ({ cls, share })),
    [
      { cls: 'straight', share: 28 },
      { cls: 'turns', share: 18 },
      { cls: 'reversal', share: 10 },
      { cls: 'tap', share: 10 },
      { cls: 'turn-walk', share: 10 },
      { cls: 'stop-go-quick', share: 8 },
      { cls: 'stop-go-real', share: 8 },
      { cls: 'bump', share: 8 },
    ],
  );
});

test('wr261204-y4.7: planWalks is reproducible, numbers walks from -warmups, seeds walk k from (seedParts, k)', () => {
  const a = planWalks({ zone, seedParts: PARTS, count: 40 });
  const b = planWalks({ zone, seedParts: PARTS, count: 40 });
  assert.deepEqual(a, b);
  assert.equal(a.length, 43);
  a.forEach((w, i) => {
    assert.equal(w.k, i - 3);
    assert.equal(w.warmup, w.k < 0);
    assert.equal(w.seed, seedOf(...PARTS, w.k));
  });
  assert.deepEqual(a[0].start, ANCHOR);
  const none = planWalks({ zone, seedParts: PARTS, count: 5, warmups: 0 });
  assert.deepEqual(
    none.map((w) => w.k),
    [0, 1, 2, 3, 4],
  );
  assert.deepEqual(none[0].start, ANCHOR);
});

test('wr261204-y4.7: a longer plan on the same seed parts has the shorter one as its prefix', () => {
  const short = planWalks({ zone, seedParts: PARTS, count: 30 });
  const long = planWalks({ zone, seedParts: PARTS, count: 90 });
  assert.deepEqual(long.slice(0, short.length), short);
});

test('wr261204-y4.7: the plan depends on seedParts alone: two variants pair, another link, rate, pass or split differs', () => {
  const p95 = planWalks({ zone, seedParts: PARTS, count: 30 });
  // Planning another cell in between leaves no state behind.
  planWalks({ zone, seedParts: ['c150', 30, 2, 'heldOut'], count: 30 });
  const p75 = planWalks({ zone, seedParts: PARTS, count: 30 });
  assert.deepEqual(p75, p95);
  const others = [
    ['u20-140', 60, 1, 'tuning'],
    ['u40-120', 30, 1, 'tuning'],
    ['u40-120', 60, 2, 'tuning'],
    ['u40-120', 60, 1, 'heldOut'],
  ];
  for (const parts of others) {
    const other = planWalks({ zone, seedParts: parts, count: 30 });
    assert.notDeepEqual(
      withoutSeed(other),
      withoutSeed(p95),
      `${parts.join('/')} walks the same patterns`,
    );
  }
});

test("wr261204-y4.7: a walk's class comes from its own seed, whatever its start", () => {
  // With no warm-ups walk 0 starts on the anchor instead of where walk -1 ended; its seed is the same.
  const warm = planWalks({ zone, seedParts: PARTS, count: 60 }).filter((w) => w.k >= 0);
  const cold = planWalks({ zone, seedParts: PARTS, count: 60, warmups: 0 });
  assert.deepEqual(
    cold.map((w) => w.cls),
    warm.map((w) => w.cls),
  );
});

test('wr261204-y4.7: every planned walk is fit to walk, at most 24 steps, and ends where its path ends', () => {
  const plans = [
    big(),
    planWalks({ zone, seedParts: ['local', 60, 1, 'tuning'], count: 300 }),
    planWalks({ zone, seedParts: ['loss-stall', 30, 2, 'heldOut'], count: 300 }),
  ];
  for (const plan of plans) {
    for (const w of plan) {
      assert.deepEqual(pathProblems(zone, w), [], `walk ${w.k} (${w.cls})`);
      const total = w.legs.reduce((s, l) => s + l.steps, 0);
      assert.equal(w.steps, total, `walk ${w.k}: steps is not the legs' total`);
      assert.ok(w.steps >= 1 && w.steps <= 24, `walk ${w.k}: ${w.steps} steps`);
      const tiles = pathTiles(w);
      assert.deepEqual(w.end, tiles[tiles.length - 1], `walk ${w.k}: end`);
      assert.equal(w.endFacing, w.legs[w.legs.length - 1].dir, `walk ${w.k}: endFacing`);
    }
  }
});

test('wr261204-y4.7: each walk starts where the one before ended, or records its repositioning to the anchor', () => {
  for (const plan of [
    big(),
    planWalks({ zone, seedParts: ['ramp', 60, 2, 'tuning'], count: 400 }),
  ]) {
    assert.deepEqual(plan[0].start, ANCHOR);
    for (let i = 1; i < plan.length; i++) {
      const w = plan[i];
      const prev = plan[i - 1];
      if (w.reposition === null) {
        assert.deepEqual(
          w.start,
          prev.end,
          `walk ${w.k} does not start where walk ${prev.k} ended`,
        );
      } else {
        assert.deepEqual(w.reposition, { from: prev.end, to: ANCHOR }, `walk ${w.k}: reposition`);
        assert.deepEqual(w.start, ANCHOR, `walk ${w.k}: a repositioned walk starts on the anchor`);
      }
    }
  }
});

test('wr261204-y4.7: the class shares over 4,000 walks are within 3 percentage points of the mix', () => {
  const counted = big().filter((w) => w.k >= 0);
  assert.equal(counted.length, 4000);
  const want = {
    straight: 28,
    turns: 18,
    reversal: 10,
    tap: 10,
    'turn-walk': 10,
    'stop-go-quick': 8,
    'stop-go-real': 8,
    bump: 8,
  };
  const got = {};
  for (const w of counted) got[w.cls] = (got[w.cls] ?? 0) + 1;
  assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
  for (const [cls, share] of Object.entries(want)) {
    const pct = (got[cls] / 4000) * 100;
    assert.ok(Math.abs(pct - share) <= 3, `${cls}: ${pct.toFixed(2)} % against ${share} %`);
  }
});

test('wr261204-y4.7: corners, turn kinds and start facing follow each class', () => {
  for (const w of big()) {
    const n = w.legs.length - 1;
    assert.equal(w.turnKinds.length, n, `walk ${w.k}: one turn kind per corner`);
    w.turnKinds.forEach((kind, i) => {
      const want = OPPOSITE[w.legs[i].dir] === w.legs[i + 1].dir ? 180 : 90;
      assert.equal(kind, want, `walk ${w.k}: corner ${i} kind`);
    });
    if (ONE_LEG.has(w.cls)) assert.equal(n, 0, `walk ${w.k} (${w.cls}) has a corner`);
    if (w.cls === 'turns') {
      assert.ok(n >= 1 && n <= 3, `walk ${w.k}: ${n} turns`);
      assert.ok(
        w.turnKinds.every((k) => k === 90),
        `walk ${w.k}: a turns walk reverses`,
      );
    }
    if (w.cls === 'reversal') {
      assert.ok(n >= 1 && n <= 3, `walk ${w.k}: ${n} turns`);
      assert.equal(
        w.turnKinds.filter((k) => k === 180).length,
        1,
        `walk ${w.k}: not exactly one reversal`,
      );
    }
    assert.ok(DIRS.includes(w.startFacing));
    if (w.cls === 'turn-walk') assert.notEqual(w.startFacing, w.legs[0].dir, `walk ${w.k}`);
    else assert.equal(w.startFacing, w.legs[0].dir, `walk ${w.k} (${w.cls})`);
  }
});

test('wr261204-y4.7: turns and reversal walks reach 3 corners and never more', () => {
  const cornered = big().filter((w) => w.cls === 'turns' || w.cls === 'reversal');
  const most = Math.max(...cornered.map((w) => w.legs.length - 1));
  assert.equal(most, 3);
});

test('wr261204-y4.7: a bump walk is at most 18 steps and bumps of 9 steps or more occur', () => {
  const bumps = big().filter((w) => w.cls === 'bump');
  assert.ok(
    bumps.every((w) => w.steps <= 18),
    `${Math.max(...bumps.map((w) => w.steps))} steps`,
  );
  assert.ok(
    bumps.some((w) => w.steps >= 9),
    `longest bump ${Math.max(...bumps.map((w) => w.steps))}`,
  );
});

test('wr261204-y4.7: tap, bump and release parameters are in their ranges and null elsewhere', () => {
  for (const w of big()) {
    const id = `walk ${w.k} (${w.cls})`;
    if (w.cls === 'tap') {
      assert.equal(w.steps, 1, id);
      assert.ok(inRange(w.tapMs, 40, 180), `${id}: tapMs ${w.tapMs}`);
    } else {
      assert.equal(w.tapMs, null, id);
    }
    if (w.cls === 'tap' || w.cls === 'bump') assert.equal(w.releasePhase, null, id);
    else assert.ok(inRange(w.releasePhase, 0.05, 0.75), `${id}: releasePhase ${w.releasePhase}`);
    if (w.cls === 'bump') {
      assert.equal(w.bump, true, id);
      // A bump runs to the tile before the nearest blocker; a leg is at most 18 steps.
      assert.ok(w.steps >= 1 && w.steps <= 18, `${id}: ${w.steps} steps`);
      assert.ok(inRange(w.bumpHoldMs, 200, 500), `${id}: bumpHoldMs ${w.bumpHoldMs}`);
    } else {
      assert.equal(w.bump, false, id);
      assert.equal(w.bumpHoldMs, null, id);
    }
    assert.ok(
      Math.abs(w.restOffsetMs - ((Math.abs(w.k) * 0.618) % 1) * 200) < 1e-6,
      `${id}: restOffsetMs`,
    );
  }
});

test('wr261204-y4.7: a stop-go walk has one pause in its regime; other walks have none', () => {
  let quick = 0;
  let real = 0;
  for (const w of big()) {
    const id = `walk ${w.k} (${w.cls})`;
    if (w.cls !== 'stop-go-quick' && w.cls !== 'stop-go-real') {
      assert.equal(w.pause, null, id);
      continue;
    }
    const p = w.pause;
    assert.ok(p && typeof p === 'object', id);
    assert.ok(
      Number.isInteger(p.afterSteps) && p.afterSteps >= 1 && p.afterSteps <= 8,
      `${id}: afterSteps`,
    );
    assert.ok(w.steps - p.afterSteps >= 1 && w.steps - p.afterSteps <= 8, `${id}: second part`);
    if (w.cls === 'stop-go-quick') {
      quick += 1;
      assert.equal(p.regime, 'quick', id);
      assert.ok(inRange(p.releasePhase, 0.1, 0.4), `${id}: pause.releasePhase ${p.releasePhase}`);
      assert.ok(inRange(p.repressAfterMs, 20, 60), `${id}: repressAfterMs ${p.repressAfterMs}`);
    } else {
      real += 1;
      assert.equal(p.regime, 'real', id);
      assert.ok(inRange(p.releasePhase, 0.05, 0.75), `${id}: pause.releasePhase ${p.releasePhase}`);
      const stand = p.repressAfterMs - (1 - p.releasePhase) * 200;
      assert.ok(inRange(stand, 200, 500), `${id}: stand ${stand} ms`);
    }
  }
  assert.ok(quick > 0 && real > 0);
});

test('wr261204-y4.7: walk lengths are skewed short and reach from one tile to long legs', () => {
  const straight = big().filter((w) => w.cls === 'straight');
  const short = straight.filter((w) => w.steps <= 4).length;
  const long = straight.filter((w) => w.steps >= 9).length;
  assert.ok(short > long, `${short} straight walks of 1-4 tiles against ${long} of 9 or more`);
  assert.ok(
    straight.some((w) => w.steps === 1),
    'no one-tile straight walk',
  );
  assert.ok(
    Math.max(...straight.map((w) => w.steps)) >= 10,
    'no straight walk of 10 tiles or more',
  );
});

test('wr261204-y4.7: planWalks refuses a count that is not a positive integer, or an anchor outside the region', () => {
  for (const count of [0, -1, 1.5, '3', undefined, Number.NaN]) {
    assert.throws(
      () => planWalks({ zone, seedParts: PARTS, count }),
      undefined,
      `count ${String(count)}`,
    );
  }
  // (2, 2) is tall grass: not in the region.
  const offAnchor = Object.create(zone, { anchor: { value: { x: 2, y: 2 }, enumerable: true } });
  assert.throws(() => planWalks({ zone: offAnchor, seedParts: PARTS, count: 3 }));
  assert.equal(planWalks({ zone, seedParts: PARTS, count: 1 }).length, 4);
});

// afterMs is a product of floats: compare it to 1e-6 ms.
const norm = (plan) =>
  plan.map((a) => ({
    ...a,
    on: 'afterMs' in a.on ? { ...a.on, afterMs: Math.round(a.on.afterMs * 1e6) / 1e6 } : a.on,
  }));

// Every action of a plan made without phases carries phase null.
const expectedKeys = (w, stepMs) => scriptOf(w, stepMs).map((a) => ({ ...a, phase: null }));

function scriptOf(w, stepMs) {
  const first = w.legs[0].dir;
  const last = w.legs[w.legs.length - 1].dir;
  const out = [{ on: { type: 'start' }, down: [first], up: [] }];
  if (w.cls === 'tap')
    return [...out, { on: { type: 'after', afterMs: w.tapMs }, down: [], up: [first] }];
  if (w.cls === 'bump') {
    out.push({
      on: { type: 'tile', ...w.end, afterMs: stepMs + w.bumpHoldMs },
      down: [],
      up: [first],
    });
    return out;
  }
  if (w.pause) {
    const stop = along(w.start, first, w.pause.afterSteps);
    out.push({
      on: { type: 'tile', ...stop, afterMs: w.pause.releasePhase * stepMs },
      down: [],
      up: [first],
    });
    out.push({ on: { type: 'after', afterMs: w.pause.repressAfterMs }, down: [first], up: [] });
  }
  corners(w).forEach((c, i) => {
    out.push({
      on: { type: 'tile', ...c, afterMs: 0 },
      down: [w.legs[i + 1].dir],
      up: [w.legs[i].dir],
    });
  });
  out.push({
    on: { type: 'tile', ...w.end, afterMs: w.releasePhase * stepMs },
    down: [],
    up: [last],
  });
  return out;
}

function heldAfter(plan) {
  const held = new Set();
  for (const a of plan) {
    for (const d of a.up) {
      assert.ok(held.has(d), `${d} goes up while not held`);
      held.delete(d);
    }
    for (const d of a.down) held.add(d);
  }
  return held;
}

test('wr261204-y4.7: keyPlan gives every class its key script, and leaves no key held', () => {
  const seen = new Set();
  for (const w of big().slice(0, 800)) {
    seen.add(w.cls);
    const plan = keyPlan(w, { stepMs: 200 });
    assert.deepEqual(norm(plan), norm(expectedKeys(w, 200)), `walk ${w.k} (${w.cls})`);
    assert.equal(heldAfter(plan).size, 0, `walk ${w.k}: a key is left down`);
  }
  assert.equal(seen.size, 8, 'the first 800 walks do not cover every class');
});

test('wr261204-y4.7: keyPlan scales its tile triggers by stepMs and defaults it to 200', () => {
  const plan = big();
  for (const cls of ['straight', 'bump', 'stop-go-real']) {
    const w = plan.find((x) => x.cls === cls);
    assert.deepEqual(norm(keyPlan(w, { stepMs: 100 })), norm(expectedKeys(w, 100)), cls);
    assert.deepEqual(norm(keyPlan(w, {})), norm(expectedKeys(w, 200)), cls);
  }
});

test("wr261204-y4.7: fixedWalk('press') is the 650 ms press East from (2, 7) on every walk", () => {
  for (const k of [0, 1, 7]) {
    const w = fixedWalk('press', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.equal(w.k, k);
    assert.equal(w.seed, 0);
    assert.equal(w.pause, null);
    assert.equal(w.releasePhase, null);
    assert.deepEqual(w.start, { x: 2, y: 7 });
    assert.deepEqual(w.legs, [{ dir: 'East', steps: 4 }]);
    assert.equal(w.steps, 4);
    assert.deepEqual(w.end, { x: 6, y: 7 });
    assert.deepEqual(w.turnKinds, []);
    assert.equal(w.startFacing, 'East');
    assert.deepEqual(keyPlan(w, { stepMs: 200 }), [
      { on: { type: 'start' }, down: ['East'], up: [], phase: null },
      { on: { type: 'after', afterMs: 650 }, down: [], up: ['East'], phase: null },
    ]);
  }
});

test("wr261204-y4.7: fixedWalk('turn') alternates the out and back walks with a turn", () => {
  for (const k of [0, 2, 10]) {
    const w = fixedWalk('turn', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.equal(w.seed, 0);
    assert.equal(w.pause, null);
    assert.equal(w.releasePhase, 0);
    assert.deepEqual(w.start, { x: 2, y: 7 });
    assert.deepEqual(w.legs, [
      { dir: 'East', steps: 16 },
      { dir: 'North', steps: 4 },
    ]);
    assert.equal(w.steps, 20);
    assert.deepEqual(w.end, { x: 18, y: 3 });
    assert.deepEqual(w.turnKinds, [90]);
    assert.equal(w.startFacing, 'East');
    assert.equal(w.endFacing, 'North');
    assert.deepEqual(norm(keyPlan(w, { stepMs: 200 })), [
      { on: { type: 'start' }, down: ['East'], up: [], phase: null },
      {
        on: { type: 'tile', x: 18, y: 7, afterMs: 0 },
        down: ['North'],
        up: ['East'],
        phase: null,
      },
      { on: { type: 'tile', x: 18, y: 3, afterMs: 0 }, down: [], up: ['North'], phase: null },
    ]);
  }
  for (const k of [1, 3, 11]) {
    const w = fixedWalk('turn', { zone, k });
    assert.deepEqual(w.start, { x: 18, y: 2 });
    assert.deepEqual(w.legs, [
      { dir: 'South', steps: 5 },
      { dir: 'West', steps: 15 },
    ]);
    assert.equal(w.steps, 20);
    assert.deepEqual(w.end, { x: 3, y: 7 });
    assert.equal(w.startFacing, 'South');
    assert.deepEqual(norm(keyPlan(w, { stepMs: 200 })), [
      { on: { type: 'start' }, down: ['South'], up: [], phase: null },
      {
        on: { type: 'tile', x: 18, y: 7, afterMs: 0 },
        down: ['West'],
        up: ['South'],
        phase: null,
      },
      { on: { type: 'tile', x: 3, y: 7, afterMs: 0 }, down: [], up: ['West'], phase: null },
    ]);
  }
});

test('wr261204-y4.7: fixedWalk refuses another name', () => {
  assert.throws(() => fixedWalk('stall', { zone, k: 0 }));
  assert.throws(() => fixedWalk('', { zone, k: 0 }));
});

const RELEASE_PARTS = ['c100', 60, 'turn'];
const releaseDraw = (parts, k) => mulberry32(seedOf('release', ...parts, k))();

test("fixedWalk('turn') with seedParts takes its release phase from the release seed of (seedParts, k) [wr261204-z1b.2]", () => {
  for (const k of [0, 1, 2, 5]) {
    const w = fixedWalk('turn', { zone, k, seedParts: RELEASE_PARTS });
    assert.equal(w.releasePhase, releaseDraw(RELEASE_PARTS, k), `walk ${k}`);
    assert.ok(w.releasePhase >= 0 && w.releasePhase < 1, `walk ${k}: ${w.releasePhase}`);
    assert.equal(
      fixedWalk('turn', { zone, k, seedParts: RELEASE_PARTS }).releasePhase,
      w.releasePhase,
    );
  }
  const another = ['u40-120', 30, 'turn'];
  assert.equal(
    fixedWalk('turn', { zone, k: 0, seedParts: another }).releasePhase,
    releaseDraw(another, 0),
  );
});

test("fixedWalk('turn'): walks of another k draw another release phase [wr261204-z1b.2]", () => {
  const phases = [0, 1, 2, 3, 4, 5].map(
    (k) => fixedWalk('turn', { zone, k, seedParts: RELEASE_PARTS }).releasePhase,
  );
  assert.equal(new Set(phases).size, phases.length, `phases ${phases.join(', ')}`);
});

test("fixedWalk('turn') without seedParts keeps release phase 0 [wr261204-z1b.2]", () => {
  for (const k of [0, 1, 4]) assert.equal(fixedWalk('turn', { zone, k }).releasePhase, 0);
});

test("fixedWalk('press') is a 650 ms tap with no release phase, with or without seedParts [wr261204-z1b.2]", () => {
  for (const opts of [
    { zone, k: 0 },
    { zone, k: 3, seedParts: RELEASE_PARTS },
  ]) {
    const w = fixedWalk('press', opts);
    assert.equal(w.tapMs, 650);
    assert.equal(w.releasePhase, null);
  }
});

test('keyPlan with phases gives action i the phase phases[i] [wr261204-z1b.2]', () => {
  const w = fixedWalk('turn', { zone, k: 0 });
  const phases = [0.11, 0.52, 0.93];
  const plan = keyPlan(w, { stepMs: 200, phases });
  assert.equal(plan.length, 3);
  assert.deepEqual(
    plan.map((a) => a.phase),
    phases,
  );
  // The phases leave the triggers and keys as they are.
  assert.deepEqual(
    norm(plan.map(({ phase: _p, ...a }) => a)),
    norm(keyPlan(w, { stepMs: 200 }).map(({ phase: _p, ...a }) => a)),
  );
});

test('keyPlan takes a phases array longer than the plan and uses its first entries [wr261204-z1b.2]', () => {
  const w = fixedWalk('press', { zone, k: 0 });
  const plan = keyPlan(w, { stepMs: 200, phases: [0.25, 0.75, 0.5, 0.1] });
  assert.deepEqual(
    plan.map((a) => a.phase),
    [0.25, 0.75],
  );
});

test('keyPlan refuses a phases array one shorter than the plan [wr261204-z1b.2]', () => {
  const w = fixedWalk('turn', { zone, k: 0 });
  assert.throws(() => keyPlan(w, { stepMs: 200, phases: [0.1, 0.2] }));
  assert.throws(() => keyPlan(w, { stepMs: 200, phases: [] }));
  assert.equal(keyPlan(w, { stepMs: 200, phases: [0.1, 0.2, 0.3] }).length, 3);
});

test('keyPlan without phases gives every action phase null [wr261204-z1b.2]', () => {
  for (const w of big().slice(0, 200)) {
    for (const a of keyPlan(w, { stepMs: 200 })) assert.equal(a.phase, null, `walk ${w.k}`);
  }
});

test('keyPlan releases a turn walk of release phase 0.37 74 ms after its end tile at stepMs 200 [wr261204-z1b.2]', () => {
  const w = { ...fixedWalk('turn', { zone, k: 0 }), releasePhase: 0.37 };
  const plan = keyPlan(w, { stepMs: 200 });
  const last = plan[plan.length - 1];
  assert.equal(last.on.type, 'tile');
  assert.equal(last.on.x, 18);
  assert.equal(last.on.y, 3);
  assert.ok(Math.abs(last.on.afterMs - 74) < 1e-6, `afterMs ${last.on.afterMs}`);
  assert.deepEqual(last.up, ['North']);
});

test('keyPlan: a turn walk with a drawn release phase fires its release that fraction of a step after the end tile [wr261204-z1b.2]', () => {
  for (const k of [0, 1]) {
    const w = fixedWalk('turn', { zone, k, seedParts: RELEASE_PARTS });
    assert.equal(w.releasePhase, releaseDraw(RELEASE_PARTS, k));
    const plan = keyPlan(w, { stepMs: 200 });
    const last = plan[plan.length - 1];
    assert.deepEqual({ x: last.on.x, y: last.on.y }, w.end);
    assert.ok(Math.abs(last.on.afterMs - w.releasePhase * 200) < 1e-6, `walk ${k}`);
  }
});

// ---------- the deletion rows' walks: turn-tap, tap and door-walk ----------

const DOOR_PARTS = ['c150', 30, 'door-walk'];

test("fixedWalk('turn-tap') on even k faces West at (2, 7) and taps one step East [wr261204-z1c.1]", () => {
  for (const k of [0, 2, 48]) {
    const w = fixedWalk('turn-tap', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.equal(w.k, k);
    assert.deepEqual(w.start, { x: 2, y: 7 });
    assert.equal(w.startFacing, 'West');
    assert.deepEqual(w.legs, [{ dir: 'East', steps: 1 }]);
    assert.deepEqual(w.end, { x: 3, y: 7 });
    assert.equal(w.steps, 1);
    assert.equal(w.turnTap, true);
    assert.equal(w.tapMs, 60);
    assert.equal(w.releasePhase, null);
  }
});

test("fixedWalk('turn-tap') on odd k faces East at (3, 7) and taps one step West [wr261204-z1c.1]", () => {
  for (const k of [1, 3, 49]) {
    const w = fixedWalk('turn-tap', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.deepEqual(w.start, { x: 3, y: 7 });
    assert.equal(w.startFacing, 'East');
    assert.deepEqual(w.legs, [{ dir: 'West', steps: 1 }]);
    assert.deepEqual(w.end, { x: 2, y: 7 });
    assert.equal(w.turnTap, true);
    assert.equal(w.tapMs, 60);
    assert.equal(w.releasePhase, null);
  }
});

test("fixedWalk('turn-tap') has no release phase with seedParts either [wr261204-z1c.1]", () => {
  for (const k of [0, 1]) {
    const w = fixedWalk('turn-tap', { zone, k, seedParts: RELEASE_PARTS });
    assert.equal(w.releasePhase, null, `walk ${k}`);
    assert.equal(w.tapMs, 60, `walk ${k}`);
  }
});

test('keyPlan of a turn-tap walk is a tap, then a tap at once: down, up 60 ms later, down 0 ms later, up 60 ms later [wr261204-z1c.1]', () => {
  assert.deepEqual(keyPlan(fixedWalk('turn-tap', { zone, k: 0 }), { stepMs: 200 }), [
    { on: { type: 'start' }, down: ['East'], up: [], phase: null },
    { on: { type: 'after', afterMs: 60 }, down: [], up: ['East'], phase: null },
    { on: { type: 'after', afterMs: 0 }, down: ['East'], up: [], phase: null },
    { on: { type: 'after', afterMs: 60 }, down: [], up: ['East'], phase: null },
  ]);
  assert.deepEqual(keyPlan(fixedWalk('turn-tap', { zone, k: 1 }), { stepMs: 200 }), [
    { on: { type: 'start' }, down: ['West'], up: [], phase: null },
    { on: { type: 'after', afterMs: 60 }, down: [], up: ['West'], phase: null },
    { on: { type: 'after', afterMs: 0 }, down: ['West'], up: [], phase: null },
    { on: { type: 'after', afterMs: 60 }, down: [], up: ['West'], phase: null },
  ]);
});

test('keyPlan of a turn-tap walk needs 4 phases and refuses 3 [wr261204-z1c.1]', () => {
  const w = fixedWalk('turn-tap', { zone, k: 0 });
  const plan = keyPlan(w, { stepMs: 200, phases: [0.1, 0.2, 0.3, 0.4] });
  assert.deepEqual(
    plan.map((a) => a.phase),
    [0.1, 0.2, 0.3, 0.4],
  );
  assert.throws(() => keyPlan(w, { stepMs: 200, phases: [0.1, 0.2, 0.3] }));
});

test("fixedWalk('tap') on even k is 8 taps East from (2, 7); on odd k 8 taps West from (10, 7) [wr261204-z1c.1]", () => {
  for (const k of [0, 4, 198]) {
    const w = fixedWalk('tap', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.deepEqual(w.start, { x: 2, y: 7 });
    assert.deepEqual(w.legs, [{ dir: 'East', steps: 8 }]);
    assert.equal(w.startFacing, 'East');
    assert.deepEqual(w.end, { x: 10, y: 7 });
    assert.equal(w.taps, 8);
    assert.equal(w.tapMs, 60);
    assert.equal(w.releasePhase, null);
  }
  for (const k of [1, 5, 199]) {
    const w = fixedWalk('tap', { zone, k });
    assert.deepEqual(w.start, { x: 10, y: 7 });
    assert.deepEqual(w.legs, [{ dir: 'West', steps: 8 }]);
    assert.equal(w.startFacing, 'West');
    assert.deepEqual(w.end, { x: 2, y: 7 });
    assert.equal(w.taps, 8);
    assert.equal(w.tapMs, 60);
    assert.equal(w.releasePhase, null);
  }
});

/** The key plan of n taps along a straight path: tap i presses on path tile i, 200 ms after it. */
function tapScript(start, dir, n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const on =
      i === 0 ? { type: 'start' } : { type: 'tile', ...along(start, dir, i), afterMs: 200 };
    out.push({ on, down: [dir], up: [], phase: null });
    out.push({ on: { type: 'after', afterMs: 60 }, down: [], up: [dir], phase: null });
  }
  return out;
}

test('keyPlan of a tap walk presses tap i on path tile i a step after it, each release 60 ms after its press [wr261204-z1c.1]', () => {
  const east = keyPlan(fixedWalk('tap', { zone, k: 0 }), { stepMs: 200 });
  assert.equal(east.length, 16);
  assert.deepEqual(east, tapScript({ x: 2, y: 7 }, 'East', 8));
  assert.deepEqual(east[2].on, { type: 'tile', x: 3, y: 7, afterMs: 200 });
  assert.deepEqual(east[14].on, { type: 'tile', x: 9, y: 7, afterMs: 200 });
  const west = keyPlan(fixedWalk('tap', { zone, k: 1 }), { stepMs: 200 });
  assert.deepEqual(west, tapScript({ x: 10, y: 7 }, 'West', 8));
  assert.deepEqual(west[14].on, { type: 'tile', x: 3, y: 7, afterMs: 200 });
  assert.equal(heldAfter(east).size, 0);
});

test('keyPlan of a tap walk needs 16 phases and refuses 15 [wr261204-z1c.1]', () => {
  const w = fixedWalk('tap', { zone, k: 0 });
  const phases = Array.from({ length: 16 }, (_, i) => i / 16);
  assert.deepEqual(
    keyPlan(w, { stepMs: 200, phases }).map((a) => a.phase),
    phases,
  );
  assert.throws(() => keyPlan(w, { stepMs: 200, phases: phases.slice(0, 15) }));
});

test("fixedWalk('door-walk') walks 10 North from (1, 12) on every k, the door step at path index 7 [wr261204-z1c.1]", () => {
  for (const k of [0, 1, 7, 199]) {
    const w = fixedWalk('door-walk', { zone, k });
    assert.equal(w.cls, 'protocol');
    assert.deepEqual(w.start, { x: 1, y: 12 });
    assert.deepEqual(w.legs, [{ dir: 'North', steps: 10 }]);
    assert.equal(w.startFacing, 'North');
    assert.equal(w.effectIndex, 7);
    assert.deepEqual(pathTiles(w)[7], { x: 1, y: 5 });
    assert.deepEqual(w.end, { x: 1, y: 2 });
  }
});

test("fixedWalk('door-walk') draws its release phase from seedParts as the turn walk does, 0 without [wr261204-z1c.1]", () => {
  for (const k of [0, 1, 3]) {
    const w = fixedWalk('door-walk', { zone, k, seedParts: DOOR_PARTS });
    assert.equal(w.releasePhase, releaseDraw(DOOR_PARTS, k), `walk ${k}`);
    assert.equal(fixedWalk('door-walk', { zone, k }).releasePhase, 0, `walk ${k}`);
  }
  assert.notEqual(
    fixedWalk('door-walk', { zone, k: 0, seedParts: DOOR_PARTS }).releasePhase,
    fixedWalk('door-walk', { zone, k: 1, seedParts: DOOR_PARTS }).releasePhase,
  );
});
