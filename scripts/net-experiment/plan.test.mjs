// plan.mjs: the night's three arms, groups and interleaved cells, the lane rotation, pinning, the
// resume point, the calibration's lane choice and the runner's watchdog figures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ARMS,
  breaker,
  cellDeadlineMs,
  chooseLanes,
  nextWalk,
  nightCells,
  nightGroups,
  pendingCells,
  pinning,
  planHash,
  progressLine,
  projectMinutes,
  scheduledCells,
  slots,
  summariseCalibration,
} from './plan.mjs';
import { familyFor } from './verdict.mjs';

const TIMINGS = { walkS: { mix: 5, press: 4, turn: 8.5, stall: 10.5 }, setupS: 90 };
const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
const ARM_LIST = [
  { arm: 'O', build: 'head', watcher: 'off' },
  { arm: 'W1', build: 'db32b1a7', watcher: 'on' },
  { arm: 'W2', build: 'head', watcher: 'on' },
];
const ARM_NAMES = ['O', 'W1', 'W2'];
const GROUP_FIELDS = [
  'row_key',
  'link',
  'rateHz',
  'walks',
  'part',
  'protocol',
  'stall',
  'switchAfterJoin',
  'id',
];

const near = (got, want, tol, msg) =>
  assert.ok(Math.abs(got - want) <= tol, `${msg ?? ''} got ${got}, want ${want} (± ${tol})`);
const linkRates = (groups) => new Set(groups.map((g) => `${g.link}@${g.rateHz}`));
const cross = (links, rates) => new Set(links.flatMap((l) => rates.map((r) => `${l}@${r}`)));
const sortedNum = (xs) => [...xs].sort((a, b) => a - b);
const range = (n) => Array.from({ length: n }, (_, i) => i);
const byRowKey = (groups, rowKey) => groups.filter((g) => g.row_key === rowKey);
const stallGroups = (groups) => groups.filter((g) => g.row_key.startsWith('stall:'));
/** A three-variant calibration-like group; `i` sets its rate so every cell id differs. */
const variantGroup = (i) => ({
  id: `mix${i}`,
  stage: 'cal',
  part: 'calib',
  protocol: 'mix',
  link: 'c100',
  rateHz: 100 + i,
  pass: 1,
  split: 'tuning',
  stall: null,
  switchAfterJoin: false,
  walks: 120,
  variants: ['P75', 'P90', 'P95'],
});
/** n three-variant groups that differ in rate, so every cell id differs. */
const manyGroups = (n) => range(n).map(variantGroup);
/** One cell per variant of each group, group by group, each with a unique cellId. */
const variantCells = (groups) =>
  groups.flatMap((g) =>
    g.variants.map((variant) => ({ ...g, variant, cellId: `${g.id}.${variant}` })),
  );

// ---------- the arms ----------

test('ARMS is frozen and lists O on head off, W1 on db32b1a7 on, W2 on head on [wr261204-z1b.1]', () => {
  assert.ok(Object.isFrozen(ARMS));
  assert.deepEqual(ARMS, ARM_LIST);
});

// ---------- the night's groups ----------

test('nightGroups() has 42 groups, each carrying every group field and a unique id [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  assert.equal(groups.length, 42);
  for (const g of groups) {
    for (const f of GROUP_FIELDS) assert.ok(Object.hasOwn(g, f), `${g.id}: ${f}`);
  }
  assert.equal(new Set(groups.map((g) => g.id)).size, 42);
});

test('nightGroups() has only the press, turn, stall and switch rows, 12, 12, 10 and 8 [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  assert.equal(byRowKey(groups, 'press').length, 12);
  assert.equal(byRowKey(groups, 'turn').length, 12);
  assert.equal(stallGroups(groups).length, 10);
  assert.equal(byRowKey(groups, 'switch').length, 8);
  const known = new Set(['press', 'turn', 'switch', ...STALLS.map((k) => `stall:${k}`)]);
  for (const g of groups) assert.ok(known.has(g.row_key), `${g.id}: row_key ${g.row_key}`);
});

test('the press rows walk 50 on the press protocol on six links at 60 and 30 Hz [wr261204-z1b.1]', () => {
  const press = byRowKey(nightGroups(), 'press');
  assert.deepEqual(linkRates(press), cross(RIG_LINKS, [60, 30]));
  for (const g of press) {
    assert.equal(g.walks, 50, g.id);
    assert.equal(g.protocol, 'press', g.id);
  }
});

test('the turn rows walk 200 on the turn protocol on six links at 60 and 30 Hz [wr261204-z1b.1]', () => {
  const turn = byRowKey(nightGroups(), 'turn');
  assert.deepEqual(linkRates(turn), cross(RIG_LINKS, [60, 30]));
  for (const g of turn) {
    assert.equal(g.walks, 200, g.id);
    assert.equal(g.protocol, 'turn', g.id);
  }
});

test('the stall rows walk 100 on the local link, one per kind and rate, keyed stall:<kind> [wr261204-z1b.1]', () => {
  const stalls = stallGroups(nightGroups());
  assert.deepEqual(new Set(stalls.map((g) => `${g.stall}@${g.rateHz}`)), cross(STALLS, [60, 30]));
  for (const g of stalls) {
    assert.equal(g.row_key, `stall:${g.stall}`, g.id);
    assert.equal(g.link, 'local', g.id);
    assert.equal(g.walks, 100, g.id);
    assert.equal(g.protocol, 'turn', g.id);
  }
});

test('the switch rows walk 20 on the turn protocol, switching after the join, on four links [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  const sw = byRowKey(groups, 'switch');
  assert.deepEqual(linkRates(sw), cross(SWITCH_LINKS, [60, 30]));
  for (const g of sw) {
    assert.equal(g.walks, 20, g.id);
    assert.equal(g.protocol, 'turn', g.id);
    assert.equal(g.switchAfterJoin, true, g.id);
  }
  assert.equal(groups.filter((g) => g.switchAfterJoin === true).length, 8);
});

test('nightGroups() has no pilot, agreement, mix or calibration group and no mix protocol [wr261204-z1b.1]', () => {
  for (const g of nightGroups()) {
    assert.ok(!['pilot', 'agree', 'mix', 'calib'].includes(g.part), `${g.id}: part ${g.part}`);
    assert.notEqual(g.protocol, 'mix', g.id);
  }
});

// ---------- the night's cells ----------

test('nightCells(nightGroups()) is 126 cells with unique ids [wr261204-z1b.1]', () => {
  const cells = nightCells(nightGroups());
  assert.equal(cells.length, 126);
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 126);
});

test("a night cell id is safe characters, its group's id, a dot and its arm [wr261204-z1b.1]", () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  assert.equal(cells.length, 126);
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 126);
  for (const [n, c] of cells.entries()) {
    assert.match(c.cellId, /^[A-Za-z0-9._-]+$/);
    const groupPart = c.cellId.slice(0, c.cellId.lastIndexOf('.'));
    assert.equal(c.cellId, `${groupPart}.${c.arm}`, c.cellId);
    assert.equal(groupPart, groups[Math.floor(n / 3)].id, c.cellId);
  }
  for (const i of range(groups.length)) {
    const parts = cells
      .slice(3 * i, 3 * i + 3)
      .map((c) => c.cellId.slice(0, c.cellId.lastIndexOf('.')));
    assert.equal(new Set(parts).size, 1, `group ${i}`);
  }
  assert.equal(new Set(groups.map((g) => g.id)).size, 42);
});

test('every group runs its three cells in ARMS order, O, W1, W2, group by group [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  const arms = (i) => cells.slice(3 * i, 3 * i + 3).map((c) => c.arm);
  for (const i of range(groups.length)) {
    assert.deepEqual(arms(i), ['O', 'W1', 'W2'], `group ${i}`);
    for (const c of cells.slice(3 * i, 3 * i + 3)) assert.equal(c.id, groups[i].id, `group ${i}`);
  }
});

test("nightGroups' groups each carry the arms O, W1 and W2 [wr261204-z1b.1]", () => {
  for (const g of nightGroups()) assert.deepEqual(g.arms, ['O', 'W1', 'W2'], g.id);
});

test("a cell is its group's fields with its arm, build, watcher and the P95 variant [wr261204-z1b.1]", () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  for (const [n, c] of cells.entries()) {
    const g = groups[Math.floor(n / 3)];
    for (const [k, v] of Object.entries(g)) assert.deepEqual(c[k], v, `${c.cellId}: ${k}`);
    const arm = ARM_LIST.find((a) => a.arm === c.arm);
    assert.ok(arm, `${c.cellId}: arm ${c.arm}`);
    assert.equal(c.build, arm.build, c.cellId);
    assert.equal(c.watcher, arm.watcher, c.cellId);
    assert.equal(c.variant, 'P95', c.cellId);
    assert.equal(c.percentile, 95, c.cellId);
    assert.ok(c.cellId.endsWith(`.${c.arm}`), c.cellId);
  }
});

test('each row, link and rate is run exactly once in every arm [wr261204-z1b.1]', () => {
  const cells = nightCells(nightGroups());
  for (const arm of ARM_NAMES) {
    const mine = cells
      .filter((c) => c.arm === arm)
      .map((c) => `${c.row_key}|${c.link}|${c.rateHz}`);
    assert.equal(mine.length, 42, arm);
    assert.equal(new Set(mine).size, 42, arm);
  }
});

/** Every night cell appears once in the slots, and every slot's arm counts differ by at most 1. */
function assertArmBalanced(lanes) {
  const cells = nightCells(nightGroups());
  const got = slots(cells, lanes);
  const placed = got.flat().map((c) => c.cellId);
  assert.equal(placed.length, 126, `lanes ${lanes}`);
  assert.deepEqual(new Set(placed), new Set(cells.map((c) => c.cellId)), `lanes ${lanes}`);
  for (const [s, slot] of got.entries()) {
    const counts = ARM_NAMES.map((a) => slot.filter((c) => c.arm === a).length);
    assert.ok(
      Math.max(...counts) - Math.min(...counts) <= 1,
      `lanes ${lanes} slot ${s}: ${counts}`,
    );
  }
}

test("slots of the night's cells at 2, 3 and 8 lanes keep every slot's arms within one [wr261204-z1b.1]", () => {
  for (const lanes of [2, 3, 8]) assertArmBalanced(lanes);
});

test("slots of the night's cells at 4 lanes keep every slot's arms within one [wr261204-z1b.1]", () => {
  assertArmBalanced(4);
});

// ---------- the scheduled cells ----------

test('scheduledCells gives one row_key, link and rate_hz per group, 42 unique [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  const got = scheduledCells(groups);
  assert.equal(got.length, 42);
  for (const c of got) assert.deepEqual(Object.keys(c).sort(), ['link', 'rate_hz', 'row_key']);
  const keyOf = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;
  const want = new Set(groups.map((g) => `${g.row_key}|${g.link}|${g.rateHz}`));
  assert.equal(new Set(got.map(keyOf)).size, 42);
  assert.deepEqual(new Set(got.map(keyOf)), want);
});

test("the night's scheduled cells feed verdict's familyFor without a throw [wr261204-z1b.1]", () => {
  const family = familyFor(scheduledCells(nightGroups()));
  assert.ok(Array.isArray(family));
  assert.ok(family.length > 0);
});

// ---------- slots and lane rotation ----------

test('wr261204-y4.2: slot s takes the next cells and place p runs in lane (p + s) mod lanes', () => {
  const cells = variantCells(manyGroups(4));
  const got = slots(cells, 4);
  assert.deepEqual(
    got.map((s) => s.length),
    [4, 4, 4],
  );
  assert.deepEqual(
    got.map((s) => s.map((c) => c.lane)),
    [
      [0, 1, 2, 3],
      [1, 2, 3, 0],
      [2, 3, 0, 1],
    ],
  );
  assert.deepEqual(
    got.map((s) => s.map((c) => c.slot)),
    [
      [0, 0, 0, 0],
      [1, 1, 1, 1],
      [2, 2, 2, 2],
    ],
  );
  const short = slots(variantCells(manyGroups(3)).slice(0, 7), 3);
  assert.deepEqual(
    short.map((s) => s.map((c) => c.lane)),
    [[0, 1, 2], [1, 2, 0], [2]],
  );
});

test('wr261204-y4.2: every cell is placed once, in order, with no lane twice in a slot', () => {
  const cells = variantCells(manyGroups(10));
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const got = slots(cells, lanes);
    assert.deepEqual(
      got.flat().map((c) => c.cellId),
      cells.map((c) => c.cellId),
      `lanes ${lanes}`,
    );
    for (const s of got) {
      assert.ok(s.length <= lanes);
      assert.equal(new Set(s.map((c) => c.lane)).size, s.length, `lanes ${lanes}`);
      assert.ok(s.every((c) => c.lane >= 0 && c.lane < lanes));
    }
  }
});

test("wr261204-y4.2: in every slot the variants' counts differ by at most one", () => {
  const cells = variantCells(manyGroups(48));
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    for (const [s, slot] of slots(cells, lanes).entries()) {
      const counts = ['P75', 'P90', 'P95'].map((v) => slot.filter((c) => c.variant === v).length);
      assert.ok(
        Math.max(...counts) - Math.min(...counts) <= 1,
        `lanes ${lanes} slot ${s}: ${counts}`,
      );
    }
  }
});

test('wr261204-y4.2: over the stage every variant runs in every lane', () => {
  const cells = variantCells(manyGroups(48));
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const placed = slots(cells, lanes).flat();
    for (const v of ['P75', 'P90', 'P95']) {
      const lanesOf = new Set(placed.filter((c) => c.variant === v).map((c) => c.lane));
      assert.deepEqual(sortedNum(lanesOf), range(lanes), `lanes ${lanes}, ${v}`);
    }
  }
});

test('wr261204-y4.2: slots refuses a lane count that is not an integer of at least 1', () => {
  const cells = variantCells(manyGroups(2));
  for (const bad of [0, -1, 1.5, Number.NaN, '2'])
    assert.throws(() => slots(cells, bad), String(bad));
  assert.equal(slots(cells, 1).length, 6);
});

// ---------- resume ----------

test('wr261204-y4.2: pendingCells drops finished cells and empty slots and keeps the order', () => {
  const list = slots(variantCells(manyGroups(4)), 4);
  const finished = new Set([...list[0].map((c) => c.cellId), list[1][2].cellId]);
  assert.deepEqual(pendingCells(list, finished), [list[1].filter((_, i) => i !== 2), list[2]]);
  assert.deepEqual(pendingCells(list, new Set()), list);
  assert.deepEqual(pendingCells(list, new Set(list.flat().map((c) => c.cellId))), []);
});

test('wr261204-y4.2: nextWalk is the first counted walk without a row, null when all are done', () => {
  assert.equal(nextWalk(5, new Set([0, 1, 3])), 2);
  assert.equal(nextWalk(5, new Set([1, 2])), 0);
  assert.equal(nextWalk(3, new Set([-3, -2, -1])), 0);
  assert.equal(nextWalk(3, new Set([0, 1, 2])), null);
  assert.equal(nextWalk(3, new Set([0, 1, 2, 3, 4])), null);
  assert.equal(nextWalk(120, new Set(range(119))), 119);
});

// ---------- pinning and the plan hash ----------

test('wr261204-y4.2: pinning gives lane i three CPUs from the top down, the same at every lane count', () => {
  const cpus = range(32);
  const two = pinning(2, cpus);
  assert.deepEqual(two.lanes.map(sortedNum), [
    [29, 30, 31],
    [26, 27, 28],
  ]);
  assert.deepEqual(two.rest, range(26));
  const eight = pinning(8, cpus);
  assert.deepEqual(eight.lanes.map(sortedNum).slice(0, 2), two.lanes.map(sortedNum));
  assert.deepEqual(sortedNum(eight.lanes[7]), [8, 9, 10]);
  assert.deepEqual(eight.rest, range(8));
});

test('wr261204-y4.2: pinning keeps at least two CPUs for the rest and refuses when it cannot', () => {
  assert.deepEqual(pinning(10, range(32)).rest, [0, 1]);
  assert.throws(() => pinning(10, range(31)));
  assert.throws(() => pinning(11, range(32)));
  const odd = pinning(2, [0, 1, 2, 3, 8, 9, 10, 11, 12]);
  assert.deepEqual(odd.lanes.map(sortedNum), [
    [10, 11, 12],
    [3, 8, 9],
  ]);
  assert.deepEqual(odd.rest, [0, 1, 2]);
  assert.throws(() => pinning(3, [0, 1, 2, 3, 8, 9, 10, 11, 12]));
  const pairs = pinning(3, range(8), { perLane: 2 });
  assert.deepEqual(pairs.lanes.map(sortedNum), [
    [6, 7],
    [4, 5],
    [2, 3],
  ]);
  assert.deepEqual(pairs.rest, [0, 1]);
});

test("wr261204-y4.2: pinning lists each lane's CPUs and the rest in ascending order", () => {
  const got = pinning(2, [7, 3, 9, 0, 5, 1, 8, 2, 6, 4]);
  assert.deepEqual(got.lanes, [
    [7, 8, 9],
    [4, 5, 6],
  ]);
  assert.deepEqual(got.rest, [0, 1, 2, 3]);
});

test('wr261204-y4.2: planHash is a SHA-256 hex that ignores key order and nothing else', () => {
  const a = { cells: [{ id: 'x', walks: 120 }], lanes: 4, meta: { b: 1, a: [1, 2] } };
  const b = { meta: { a: [1, 2], b: 1 }, lanes: 4, cells: [{ walks: 120, id: 'x' }] };
  assert.match(planHash(a), /^[0-9a-f]{64}$/);
  assert.equal(planHash(a), planHash(b));
  assert.notEqual(planHash(a), planHash({ ...a, lanes: 5 }));
  assert.notEqual(planHash(a), planHash({ ...a, meta: { b: 1, a: [2, 1] } }));
  assert.notEqual(planHash(a), planHash({ ...a, cells: [{ id: 'x', walks: 121 }] }));
});

// ---------- the night's length ----------

/** The night's groups without their arms, each run on the one variant P95. */
const onP95 = () => nightGroups().map(({ arms: _arms, ...g }) => ({ ...g, variants: ['P95'] }));

test("wr261204-y4.2: projectMinutes of the night's groups on one variant is 640.667 lane-minutes, part by part", () => {
  const groups = onP95();
  near(projectMinutes(groups, 1, TIMINGS), 640.667, 0.01, 'night');
  near(projectMinutes(byRowKey(groups, 'press'), 1, TIMINGS), 58, 0.01, 'press');
  near(projectMinutes(byRowKey(groups, 'turn'), 1, TIMINGS), 358, 0.01, 'turn');
  near(projectMinutes(stallGroups(groups), 1, TIMINGS), 190, 0.01, 'stall');
  near(projectMinutes(byRowKey(groups, 'switch'), 1, TIMINGS), 34.667, 0.01, 'switch');
  near(projectMinutes(groups, 4, TIMINGS), projectMinutes(groups, 1, TIMINGS) / 4, 1e-9, '4 lanes');
});

test("projectMinutes of the night's groups on their three arms is 1922 lane-minutes, a quarter of that on 4 lanes [wr261204-z1b.1]", () => {
  const groups = nightGroups();
  near(projectMinutes(groups, 1, TIMINGS), 1922, 0.01, 'night');
  near(projectMinutes(groups, 4, TIMINGS), 1922 / 4, 0.01, '4 lanes');
});

test('projectMinutes counts a group once per arm when it has arms, whatever its variants [wr261204-z1b.1]', () => {
  const base = { ...stallGroups(nightGroups())[0], walks: 10 };
  const once = (10 * 10.5 + 90) / 60;
  near(
    projectMinutes([{ ...base, arms: ['O', 'W1', 'W2'], variants: ['P95'] }], 1, TIMINGS),
    3 * once,
    1e-9,
    'three arms',
  );
  near(
    projectMinutes([{ ...base, arms: ['O', 'W1'], variants: ['P75', 'P90', 'P95'] }], 1, TIMINGS),
    2 * once,
    1e-9,
    'two arms',
  );
  const { arms: _arms, ...noArms } = base;
  near(
    projectMinutes([{ ...noArms, variants: ['P75', 'P90', 'P95'] }], 1, TIMINGS),
    3 * once,
    1e-9,
    'no arms',
  );
});

test('wr261204-y4.2: projectMinutes times a stall group by the stall walk, whatever its protocol', () => {
  const mix = { ...variantGroup(0), walks: 10, variants: ['P75', 'P95'] };
  near(projectMinutes([mix], 1, TIMINGS), (2 * (10 * 5 + 90)) / 60, 1e-9, 'mix');
  const stall = { ...stallGroups(onP95())[0], walks: 10 };
  assert.equal(stall.protocol, 'turn');
  near(projectMinutes([stall], 1, TIMINGS), (10 * 10.5 + 90) / 60, 1e-9, 'stall');
});

// ---------- the calibration (y4.3) ----------

const hist13 = (bins) => {
  const h = new Array(13).fill(0);
  for (const [i, n] of bins) h[i] = n;
  return h;
};
const calRow = (over) => ({
  warmup: false,
  long_frames_a: 0,
  long_frames_b: 0,
  c_first_px: true,
  first_px_ms: 100,
  late_hist: hist13([]),
  ...over,
});

test('wr261204-y4.3: summariseCalibration reads the counted walks and leaves the warm-ups out', () => {
  const rows = [
    calRow({ warmup: true, long_frames_a: 9, first_px_ms: 5, late_hist: hist13([[12, 1000]]) }),
    calRow({ first_px_ms: 100, late_hist: hist13([[0, 60]]) }),
    calRow({ long_frames_a: 1, first_px_ms: 120, late_hist: hist13([[0, 38]]) }),
    calRow({ long_frames_b: 2, first_px_ms: 140, late_hist: hist13([[2, 1]]) }),
    calRow({ c_first_px: false, first_px_ms: 10, late_hist: hist13([[6, 1]]) }),
  ];
  const got = summariseCalibration(rows);
  assert.equal(got.walks, 4);
  assert.equal(got.longFrameShare, 0.5);
  assert.equal(got.firstPxMedian, 120);
  assert.equal(got.firstPxP95, 140);
  assert.equal(got.lateP99, 1);
  assert.ok('longFramesPer1000' in got);
});

test('wr261204-y4.3: summariseCalibration takes the nearest-rank p95 and the median of the first pixels', () => {
  const rows = range(100).map((i) => calRow({ first_px_ms: i + 1 }));
  const got = summariseCalibration(rows);
  assert.equal(got.firstPxP95, 95);
  assert.equal(got.firstPxMedian, 50.5);
});

const summary = (over = {}) => ({
  walks: 120,
  longFrameShare: 0.1,
  firstPxMedian: 100,
  firstPxP95: 150,
  lateP99: 1,
  longFramesPer1000: 2,
  ...over,
});
const STEADY_RUNS = [summary(), summary({ firstPxMedian: 102 })];
const choose = (counts, extra = {}) =>
  chooseLanes({ baseline: summary(), baselineRuns: STEADY_RUNS, counts, ...extra });
const at = (lanes, over) => ({ lanes, summary: summary(over) });

test('wr261204-y4.3: chooseLanes takes the largest count when every count passes', () => {
  const got = choose([at(2), at(4), at(6), at(8)]);
  assert.equal(got.lanes, 8);
  assert.equal(got.reason, 'ok');
});

test('wr261204-y4.3: chooseLanes never takes a count above one that failed', () => {
  const got = choose([at(8), at(2), at(6, { firstPxMedian: 106 }), at(4)]);
  assert.equal(got.lanes, 4);
  assert.equal(got.reason, 'ok');
});

test('wr261204-y4.3: chooseLanes goes on with 1 lane when 2 lanes fail', () => {
  const got = choose([at(2, { lateP99: 3.5 }), at(4), at(6), at(8)]);
  assert.equal(got.lanes, 1);
  assert.equal(got.reason, 'none-passed');
});

test('wr261204-y4.3: chooseLanes goes on with 1 lane when the two 1-lane runs disagree', () => {
  const got = choose([at(2), at(4)], {
    baselineRuns: [summary(), summary({ firstPxMedian: 106 })],
  });
  assert.equal(got.lanes, 1);
  assert.equal(got.reason, 'baseline-unstable');
  const p95 = choose([at(2)], { baselineRuns: [summary(), summary({ firstPxP95: 143 })] });
  assert.equal(p95.reason, 'baseline-unstable');
});

test('wr261204-y4.3: each tolerance holds at its edge and fails just past it', () => {
  const passes = [
    { longFrameShare: 0.11 },
    { firstPxMedian: 105 },
    { firstPxMedian: 95 },
    { firstPxP95: 155 },
    { firstPxP95: 145 },
    { lateP99: 3 },
    { lateP99: 0.25 },
  ];
  const fails = [
    { longFrameShare: 0.1101 },
    { longFrameShare: 0.0899 },
    { firstPxMedian: 105.01 },
    { firstPxMedian: 94.99 },
    { firstPxP95: 155.01 },
    { firstPxP95: 144.99 },
    { lateP99: 3.01 },
    { lateP99: Number.POSITIVE_INFINITY },
  ];
  for (const over of passes) assert.equal(choose([at(2, over)]).lanes, 2, JSON.stringify(over));
  for (const over of fails) assert.equal(choose([at(2, over)]).lanes, 1, JSON.stringify(over));
});

test("wr261204-y4.3: a count's lateness far below the baseline's still passes: the bound is one-sided", () => {
  const got = choose([at(2, { lateP99: 2 })], { baseline: summary({ lateP99: 12 }) });
  assert.equal(got.lanes, 2);
  assert.equal(got.reason, 'ok');
});

test('wr261204-y4.3: the two 1-lane runs compare their lateness both ways', () => {
  const runs = (second) => [summary({ lateP99: 5 }), summary({ lateP99: second })];
  assert.equal(choose([at(2)], { baselineRuns: runs(2.99) }).reason, 'baseline-unstable');
  // Positive control: exactly 2 ms below is within the tolerance.
  const edge = choose([at(2)], { baselineRuns: runs(3) });
  assert.equal(edge.reason, 'ok');
  assert.equal(edge.lanes, 2);
});

test('wr261204-y4.3: chooseLanes uses the tolerances it is given, the share in percentage points', () => {
  const loose = { longFrameSharePp: 3, firstPxMedianMs: 5, firstPxP95Ms: 5, lateP99Ms: 2 };
  assert.equal(choose([at(2, { longFrameShare: 0.125 })]).lanes, 1);
  assert.equal(choose([at(2, { longFrameShare: 0.125 })], { tolerances: loose }).lanes, 2);
  const tight = { longFrameSharePp: 1, firstPxMedianMs: 1, firstPxP95Ms: 5, lateP99Ms: 2 };
  assert.equal(choose([at(2, { firstPxMedian: 103 })]).lanes, 2);
  assert.equal(
    choose([at(2, { firstPxMedian: 103 })], {
      tolerances: tight,
      baselineRuns: [summary(), summary()],
    }).lanes,
    1,
  );
});

// ---------- the watchdog (y4.5) ----------

test("wr261204-y4.5: a cell's deadline is twice its planned walks and setup", () => {
  const cells = nightCells(nightGroups());
  const first = (pred) => cells.find(pred);
  assert.equal(
    cellDeadlineMs(variantCells([variantGroup(0)])[0], TIMINGS),
    2 * (120 * 5 + 90) * 1000,
  );
  assert.equal(
    cellDeadlineMs(
      first((c) => c.row_key === 'press'),
      TIMINGS,
    ),
    580000,
  );
  assert.equal(
    cellDeadlineMs(
      first((c) => c.row_key === 'turn'),
      TIMINGS,
    ),
    3580000,
  );
  assert.equal(
    cellDeadlineMs(
      first((c) => c.row_key.startsWith('stall:')),
      TIMINGS,
    ),
    2280000,
  );
  assert.equal(
    cellDeadlineMs(
      first((c) => c.row_key === 'switch'),
      TIMINGS,
    ),
    520000,
  );
});

test('wr261204-y4.5: progressLine holds done of total, the failed count, h:mm elapsed and an ISO end', () => {
  const end = Date.UTC(2026, 11, 14, 6, 30);
  const line = progressLine({
    done: 12,
    failed: 7,
    total: 64,
    walksDone: 900,
    elapsedMs: (2 * 60 + 5) * 60000,
    projectedEndMs: end,
    now: end - 3 * 3600000,
  });
  assert.equal(typeof line, 'string');
  assert.ok(!line.trimEnd().includes('\n'), line);
  assert.ok(line.includes('12/64'), line);
  assert.match(line, /(^|\D)7(\D|$)/);
  assert.match(line, /(^|\D)2:05(\D|$)/);
  assert.ok(line.includes('2026-12-14T06:30'), line);
});

test('wr261204-y4.5: progressLine pads minutes and lets hours grow', () => {
  const base = { done: 1, failed: 0, total: 2, walksDone: 0, projectedEndMs: 0, now: 0 };
  assert.match(progressLine({ ...base, elapsedMs: 59 * 60000 }), /(^|\D)0:59(\D|$)/);
  assert.match(progressLine({ ...base, elapsedMs: (10 * 60 + 3) * 60000 }), /(^|\D)10:03(\D|$)/);
});

/** A breaker history from [lane, state, arm] triples. */
const laneHistory = (...xs) => xs.map(([lane, state, arm]) => ({ lane, arm, state }));

test("wr261204-y4.5: breaker trips on a lane's last three cells failed or stalled, and only that lane", () => {
  const h = laneHistory;
  const tripped = h(
    [0, 'failed', 'O'],
    [1, 'done', 'O'],
    [0, 'stalled', 'W1'],
    [1, 'failed', 'W1'],
    [0, 'failed', 'W2'],
  );
  assert.equal(breaker(tripped, 0), true);
  assert.equal(breaker(tripped, 1), false);
  assert.equal(
    breaker(h([0, 'failed', 'O'], [0, 'done', 'W1'], [0, 'failed', 'W2'], [0, 'failed', 'O']), 0),
    false,
  );
  assert.equal(breaker(h([0, 'failed', 'O'], [0, 'stalled', 'W1']), 0), false);
  assert.equal(
    breaker(h([0, 'failed', 'O'], [1, 'failed', 'W1'], [0, 'failed', 'W2'], [1, 'failed', 'O']), 0),
    false,
  );
  assert.equal(breaker([], 0), false);
});

test('breaker does not trip on three failures of one arm in a lane [wr261204-z1b.1]', () => {
  const h = laneHistory;
  for (const arm of ARM_NAMES) {
    assert.equal(
      breaker(h([0, 'failed', arm], [0, 'stalled', arm], [0, 'failed', arm]), 0),
      false,
      arm,
    );
  }
});

test('breaker trips when a failure of another arm follows three of one arm [wr261204-z1b.1]', () => {
  const h = laneHistory;
  const three = [
    [2, 'failed', 'W1'],
    [2, 'failed', 'W1'],
    [2, 'failed', 'W1'],
  ];
  assert.equal(breaker(h(...three), 2), false);
  assert.equal(breaker(h(...three, [2, 'stalled', 'W2']), 2), true);
  assert.equal(breaker(h(...three, [2, 'failed', 'O']), 2), true);
});

test('breaker looks at the arms of only the last three finished cells of the lane [wr261204-z1b.1]', () => {
  const h = laneHistory;
  // An older failure of another arm before three of one arm leaves the last three one arm.
  assert.equal(
    breaker(h([0, 'failed', 'W2'], [0, 'failed', 'O'], [0, 'failed', 'O'], [0, 'failed', 'O']), 0),
    false,
  );
  // An older done before three failures of three arms does not count.
  assert.equal(
    breaker(h([0, 'done', 'O'], [0, 'failed', 'O'], [0, 'failed', 'W1'], [0, 'failed', 'W2']), 0),
    true,
  );
});

test('breaker trips on three failures of three arms and of two arms [wr261204-z1b.1]', () => {
  const h = laneHistory;
  assert.equal(breaker(h([1, 'failed', 'O'], [1, 'failed', 'W1'], [1, 'failed', 'W2']), 1), true);
  assert.equal(breaker(h([1, 'failed', 'O'], [1, 'stalled', 'O'], [1, 'failed', 'W1']), 1), true);
  assert.equal(breaker(h([1, 'stalled', 'W2'], [1, 'failed', 'O'], [1, 'failed', 'O']), 1), true);
  assert.equal(breaker(h([1, 'failed', 'W1'], [1, 'failed', 'W2'], [1, 'failed', 'W1']), 1), true);
});

test('breaker does not trip with a done among the last three, mixed arms or not [wr261204-z1b.1]', () => {
  const h = laneHistory;
  for (const at of [0, 1, 2]) {
    const entries = [
      [0, 'failed', 'O'],
      [0, 'failed', 'W1'],
      [0, 'failed', 'W2'],
    ];
    entries[at] = [0, 'done', entries[at][2]];
    assert.equal(breaker(h(...entries), 0), false, `done at ${at}`);
  }
});

test('breaker does not trip on fewer than three entries of the lane [wr261204-z1b.1]', () => {
  const h = laneHistory;
  assert.equal(breaker(h([3, 'failed', 'O'], [3, 'failed', 'W1']), 3), false);
  assert.equal(breaker(h([3, 'failed', 'O']), 3), false);
  assert.equal(breaker([], 3), false);
});

test("breaker never counts another lane's entries or arms [wr261204-z1b.1]", () => {
  const h = laneHistory;
  // Lane 0 failed three times on arm O; lane 1's failures of other arms sit between them.
  const oneArmHere = h(
    [0, 'failed', 'O'],
    [1, 'failed', 'W1'],
    [0, 'failed', 'O'],
    [1, 'failed', 'W2'],
    [0, 'failed', 'O'],
  );
  assert.equal(breaker(oneArmHere, 0), false);
  assert.equal(breaker(oneArmHere, 1), false);
  // Lane 1's failures of three arms trip lane 1 and not lane 0, whose last cell is done.
  const otherLaneFails = h(
    [1, 'failed', 'O'],
    [0, 'failed', 'O'],
    [1, 'failed', 'W1'],
    [0, 'failed', 'W1'],
    [1, 'failed', 'W2'],
    [0, 'done', 'W2'],
  );
  assert.equal(breaker(otherLaneFails, 1), true);
  assert.equal(breaker(otherLaneFails, 0), false);
});
