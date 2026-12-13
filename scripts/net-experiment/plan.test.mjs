// plan.mjs: the night's cells, lane rotation, pinning, resume point, the night's length and cuts,
// the calibration's lane choice, stage 2's rules and the runner's watchdog figures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  breaker,
  cellDeadlineMs,
  cellsOf,
  chooseLanes,
  fitNight,
  J,
  leaveEarly,
  leaveEarlyRate,
  nextWalk,
  pairedCounts,
  pendingCells,
  pinning,
  planHash,
  progressLine,
  projectMinutes,
  slots,
  stage1Groups,
  stage2Groups,
  stage2Plan,
  summariseCalibration,
  VARIANTS,
} from './plan.mjs';

const TIMINGS = { walkS: { mix: 5, press: 4, turn: 8.5, stall: 10.5 }, setupS: 90 };
const J_LINKS = ['u40-120', 'u20-140', 'heavy-tail', 'bursty', 'ramp', 'loss-stall'];
const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
const AGREE_LINKS = ['local', 'c100', 'c150', 'step'];
const ALL_CUTS = ['no-agree', 'turn-100', 'stall-50', 'turn-60'];
const KIND_ORDER = ['press', 'turn', 'stall', 'switch', 'pilot', 'agree'];

const near = (got, want, tol, msg) =>
  assert.ok(Math.abs(got - want) <= tol, `${msg ?? ''} got ${got}, want ${want} (± ${tol})`);
/** Which row of the plan a group is, read from its own fields. */
function kindOf(g) {
  if (g.switchAfterJoin === true) return 'switch';
  if (g.stall !== null && g.stall !== undefined) return 'stall';
  if (g.protocol === 'press') return 'press';
  if (g.protocol === 'turn') return 'turn';
  return AGREE_LINKS.includes(g.link) ? 'agree' : 'pilot';
}
const ofKind = (groups, kind) => groups.filter((g) => kindOf(g) === kind);
const collapse = (xs) => xs.filter((x, i) => i === 0 || xs[i - 1] !== x);
const linkRates = (groups) => new Set(groups.map((g) => `${g.link}@${g.rateHz}`));
const cross = (links, rates) => new Set(links.flatMap((l) => rates.map((r) => `${l}@${r}`)));
const sortedNum = (xs) => [...xs].sort((a, b) => a - b);
const range = (n) => Array.from({ length: n }, (_, i) => i);
/** n three-variant groups that differ in rate, so every cell id differs. */
const manyGroups = (n) => {
  const pilot = ofKind(stage1Groups({}), 'pilot')[0];
  return range(n).map((i) => ({ ...pilot, id: `m${i}`, rateHz: 100 + i }));
};

// ---------- variants and stage 1's groups ----------

test("wr261204-y4.2: VARIANTS and J are the plan's three builds and six jittery links", () => {
  assert.deepEqual(VARIANTS, [
    { name: 'P75', percentile: 75 },
    { name: 'P90', percentile: 90 },
    { name: 'P95', percentile: 95 },
  ]);
  assert.deepEqual(J, J_LINKS);
});

test('wr261204-y4.2: stage1Groups lists the rig rows, then the pilot, then the agreement cells', () => {
  const groups = stage1Groups({});
  assert.deepEqual(collapse(groups.map(kindOf)), KIND_ORDER);
  assert.deepEqual(
    KIND_ORDER.map((k) => ofKind(groups, k).length),
    [12, 12, 10, 8, 6, 4],
  );
  assert.ok(groups.every((g) => g.stage === 's1'));
  assert.equal(new Set(groups.map((g) => g.id)).size, groups.length);
  const partOf = new Map(KIND_ORDER.map((k) => [k, new Set(ofKind(groups, k).map((g) => g.part))]));
  for (const [k, parts] of partOf) assert.equal(parts.size, 1, `${k} has one part`);
  assert.equal(new Set([...partOf.values()].map((s) => [...s][0])).size, 6);
});

test('wr261204-y4.2: the rig rows run P95 at 60 and 30 Hz on their links and walk counts', () => {
  const groups = stage1Groups({});
  const want = {
    press: [RIG_LINKS, 50],
    turn: [RIG_LINKS, 200],
    stall: [['local'], 100],
    switch: [SWITCH_LINKS, 20],
  };
  for (const [kind, [links, walks]] of Object.entries(want)) {
    const gs = ofKind(groups, kind);
    assert.deepEqual(linkRates(gs), cross(links, [60, 30]), kind);
    for (const g of gs) {
      assert.equal(g.walks, walks, `${kind} ${g.id}`);
      assert.deepEqual(g.variants, ['P95'], `${kind} ${g.id}`);
    }
  }
  assert.ok(ofKind(groups, 'press').every((g) => g.protocol === 'press' && g.stall === null));
  assert.ok(ofKind(groups, 'switch').every((g) => g.protocol === 'turn'));
  const stalls = ofKind(groups, 'stall');
  assert.deepEqual(new Set(stalls.map((g) => `${g.stall}@${g.rateHz}`)), cross(STALLS, [60, 30]));
});

test('wr261204-y4.2: the pilot and agreement cells run three variants at 60 Hz', () => {
  const groups = stage1Groups({});
  const pilot = ofKind(groups, 'pilot');
  assert.deepEqual(linkRates(pilot), cross(J_LINKS, [60]));
  for (const g of pilot) {
    assert.equal(g.walks, 120);
    assert.equal(g.split, 'tuning');
    assert.equal(g.pass, 1);
    assert.equal(g.protocol, 'mix');
    assert.deepEqual(g.variants, ['P75', 'P90', 'P95']);
  }
  const agree = ofKind(groups, 'agree');
  assert.deepEqual(linkRates(agree), cross(AGREE_LINKS, [60]));
  for (const g of agree) {
    assert.equal(g.walks, 50);
    assert.deepEqual(g.variants, ['P75', 'P90', 'P95']);
  }
});

test('wr261204-y4.2: each cut changes only its own groups, and turn-60 wins over turn-100', () => {
  const walksOf = (cuts, kind) => [
    ...new Set(ofKind(stage1Groups({ cuts }), kind).map((g) => g.walks)),
  ];
  assert.equal(ofKind(stage1Groups({ cuts: ['no-agree'] }), 'agree').length, 0);
  assert.equal(stage1Groups({ cuts: ['no-agree'] }).length, 48);
  assert.deepEqual(walksOf(['turn-100'], 'turn'), [100]);
  assert.deepEqual(walksOf(['stall-50'], 'stall'), [50]);
  assert.deepEqual(walksOf(['turn-60'], 'turn'), [60]);
  assert.deepEqual(walksOf(['turn-100', 'turn-60'], 'turn'), [60]);
  assert.deepEqual(walksOf(['turn-60', 'turn-100'], 'turn'), [60]);
  // Bystanders: the switch rows walk a turn too and keep 20; press, pilot and stall keep theirs.
  assert.deepEqual(walksOf(ALL_CUTS, 'switch'), [20]);
  assert.deepEqual(walksOf(ALL_CUTS, 'press'), [50]);
  assert.deepEqual(walksOf(ALL_CUTS, 'pilot'), [120]);
  assert.deepEqual(walksOf(['turn-60'], 'stall'), [100]);
  assert.equal(ofKind(stage1Groups({ cuts: ['turn-60'] }), 'agree').length, 4);
});

// ---------- cells ----------

test("wr261204-y4.2: cellsOf lists each group's variants in order, group by group: 72 in stage 1", () => {
  const groups = stage1Groups({});
  const cells = cellsOf(groups);
  assert.equal(cells.length, 72);
  assert.deepEqual(
    collapse(cells.map((c) => c.id)),
    groups.map((g) => g.id),
  );
  for (const g of groups) {
    const mine = cells.filter((c) => c.id === g.id);
    assert.deepEqual(
      mine.map((c) => c.variant),
      g.variants,
      g.id,
    );
    for (const c of mine) {
      assert.equal(c.percentile, Number(c.variant.slice(1)), c.cellId);
      assert.equal(c.link, g.link);
      assert.equal(c.walks, g.walks);
    }
  }
});

test("wr261204-y4.2: pass 2 runs a group's variants in the reverse order", () => {
  const pilot = ofKind(stage1Groups({}), 'pilot')[0];
  assert.deepEqual(
    cellsOf([pilot]).map((c) => c.variant),
    ['P75', 'P90', 'P95'],
  );
  assert.deepEqual(
    cellsOf([{ ...pilot, pass: 2 }]).map((c) => c.variant),
    ['P95', 'P90', 'P75'],
  );
});

test('wr261204-y4.2: a cell id joins its fields, is unique in the stage and uses a safe alphabet', () => {
  const cells = cellsOf(stage1Groups({}));
  for (const c of cells) {
    const want = [
      c.stage,
      c.part,
      c.link,
      c.rateHz,
      `p${c.pass}`,
      c.split,
      c.stall ?? 'nostall',
      c.variant,
    ];
    assert.equal(c.cellId, want.join('.'));
    assert.match(c.cellId, /^[A-Za-z0-9._-]+$/);
  }
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 72);
});

// ---------- slots and lane rotation ----------

test('wr261204-y4.2: slot s takes the next cells and place p runs in lane (p + s) mod lanes', () => {
  const cells = cellsOf(manyGroups(4));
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
  const short = slots(cellsOf(manyGroups(3)).slice(0, 7), 3);
  assert.deepEqual(
    short.map((s) => s.map((c) => c.lane)),
    [[0, 1, 2], [1, 2, 0], [2]],
  );
});

test('wr261204-y4.2: every cell is placed once, in order, with no lane twice in a slot', () => {
  const cells = cellsOf(manyGroups(10));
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
  const cells = cellsOf(manyGroups(48));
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
  const cells = cellsOf(manyGroups(48));
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const placed = slots(cells, lanes).flat();
    for (const v of ['P75', 'P90', 'P95']) {
      const lanesOf = new Set(placed.filter((c) => c.variant === v).map((c) => c.lane));
      assert.deepEqual(sortedNum(lanesOf), range(lanes), `lanes ${lanes}, ${v}`);
    }
  }
});

test('wr261204-y4.2: slots refuses a lane count that is not an integer of at least 1', () => {
  const cells = cellsOf(manyGroups(2));
  for (const bad of [0, -1, 1.5, Number.NaN, '2'])
    assert.throws(() => slots(cells, bad), String(bad));
  assert.equal(slots(cells, 1).length, 6);
});

// ---------- resume ----------

test('wr261204-y4.2: pendingCells drops finished cells and empty slots and keeps the order', () => {
  const list = slots(cellsOf(manyGroups(4)), 4);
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

test('wr261204-y4.2: projectMinutes of the uncut stage 1 is 916 lane-minutes, part by part', () => {
  const groups = stage1Groups({});
  near(projectMinutes(groups, 1, TIMINGS), 916, 1, 'stage 1');
  const want = { press: 58, turn: 358, stall: 190, switch: 34.667, pilot: 207, agree: 68 };
  for (const [kind, minutes] of Object.entries(want)) {
    near(projectMinutes(ofKind(groups, kind), 1, TIMINGS), minutes, 0.01, kind);
  }
  near(projectMinutes(groups, 4, TIMINGS), projectMinutes(groups, 1, TIMINGS) / 4, 1e-9, '4 lanes');
});

test('wr261204-y4.2: projectMinutes times a stall group by the stall walk, whatever its protocol', () => {
  const pilot = ofKind(stage1Groups({}), 'pilot')[0];
  const mix = { ...pilot, walks: 10, variants: ['P75', 'P95'] };
  near(projectMinutes([mix], 1, TIMINGS), (2 * (10 * 5 + 90)) / 60, 1e-9, 'mix');
  const stall = ofKind(stage1Groups({}), 'stall')[0];
  const turnStall = { ...stall, protocol: 'turn', walks: 10 };
  near(projectMinutes([turnStall], 1, TIMINGS), (10 * 10.5 + 90) / 60, 1e-9, 'stall');
});

test('wr261204-y4.2: fitNight makes no cut at 2 lanes or more', () => {
  for (const lanes of [2, 4, 8]) {
    const got = fitNight({ lanes, timings: TIMINGS });
    assert.deepEqual(got.cuts, [], `lanes ${lanes}`);
    assert.deepEqual(got.groups, stage1Groups({ cuts: [] }), `lanes ${lanes}`);
  }
  near(fitNight({ lanes: 2, timings: TIMINGS }).minutes, 47 + 915.667 / 2, 1, '2 lanes');
});

test('wr261204-y4.2: fitNight at 1 lane applies all four cuts in order and leaves 569 minutes', () => {
  const got = fitNight({ lanes: 1, timings: TIMINGS });
  assert.deepEqual(got.cuts, ALL_CUTS);
  near(got.minutes, 569, 1);
  assert.deepEqual(got.groups, stage1Groups({ cuts: ALL_CUTS }));
});

test('wr261204-y4.2: fitNight stops cutting once the projection fits', () => {
  const one = fitNight({ lanes: 1, timings: TIMINGS, maxHours: 15 });
  assert.deepEqual(one.cuts, ['no-agree']);
  near(one.minutes, 894.667, 1);
  const three = fitNight({ lanes: 1, timings: TIMINGS, maxHours: 12 });
  assert.deepEqual(three.cuts, ['no-agree', 'turn-100', 'stall-50']);
  near(three.minutes, 637.167, 1);
});

test('wr261204-y4.2: fitNight counts the calibration in the projection', () => {
  assert.deepEqual(
    fitNight({ lanes: 1, timings: TIMINGS, maxHours: 15.5, calibrationMin: 0 }).cuts,
    [],
  );
  assert.deepEqual(fitNight({ lanes: 1, timings: TIMINGS, maxHours: 15.5 }).cuts, ['no-agree']);
});

test('wr261204-y4.2: fitNight cuts nothing at exactly maxHours and the first cut one minute above', () => {
  // Every cell is a whole number of minutes at these timings, so the projection is exact.
  const whole = { walkS: { mix: 6, press: 6, turn: 6, stall: 6 }, setupS: 60 };
  const p = projectMinutes(stage1Groups({}), 1, whole);
  assert.ok(Number.isInteger(p), `projection ${p}`);
  const calibrationMin = 60 - (p % 60);
  const maxHours = (calibrationMin + p) / 60;
  assert.deepEqual(fitNight({ lanes: 1, timings: whole, calibrationMin, maxHours }).cuts, []);
  assert.deepEqual(
    fitNight({ lanes: 1, timings: whole, calibrationMin: calibrationMin + 1, maxHours }).cuts,
    ['no-agree'],
  );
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

// ---------- stage 2 (y4.4) ----------

const PILOT_CELLS = cellsOf(stage1Groups({})).filter(
  (c) => c.protocol === 'mix' && J_LINKS.includes(c.link),
);
const EXPECTED = PILOT_CELLS.map((c) => c.cellId);
/**
 * One pilot cell's rows: `n` first-pixel walks at `base` ms with a tail of `base + 50` above the
 * 92nd percentile (so the p95 is base + 50, the median and p90 base), `extraRows` turn-walks
 * outside the first pixel, and three warm-ups.
 */
function cellRows(cell, base, { n = 64, extraRows = 2, row = () => ({}) } = {}) {
  const common = {
    cell: cell.cellId,
    link: cell.link,
    variant: cell.variant,
    percentile: cell.percentile,
  };
  const walks = range(n).map((i) => ({
    ...common,
    walk_k: i,
    warmup: false,
    c_first_px: true,
    first_px_ms: i >= Math.floor(n * 0.92) ? base + 50 : base,
    c_stop: true,
    c_standstill: true,
    window_tiles: 5,
    ...row(i),
  }));
  const extra = range(extraRows).map((i) => ({
    ...common,
    walk_k: n + i,
    warmup: false,
    c_first_px: false,
    first_px_ms: 1,
    c_stop: true,
    c_standstill: true,
    window_tiles: 5,
  }));
  const warm = [-3, -2, -1].map((k) => ({
    ...common,
    walk_k: k,
    warmup: true,
    c_first_px: false,
    first_px_ms: 1,
    c_stop: false,
    c_standstill: false,
    window_tiles: null,
  }));
  return [...warm, ...walks, ...extra];
}
const pilotRows = (baseOf, opts = () => ({})) =>
  PILOT_CELLS.flatMap((c) => cellRows(c, baseOf(c.link, c.variant), opts(c)));
const plan2 = (rows) =>
  stage2Plan({ pilotRows: rows, expectedCells: EXPECTED, lanes: 4, timings: TIMINGS });
const P75_FAST = (_link, v) => (v === 'P75' ? 85 : 100);

test('wr261204-y4.4: no variant 10 ms below P95 on every link of J skips stage 2', () => {
  // P90's median is far lower but its p95 is P95's: the rule reads the p95.
  const rows = PILOT_CELLS.flatMap((c) =>
    c.variant === 'P90'
      ? cellRows(c, 70).map((r) => (r.first_px_ms === 120 ? { ...r, first_px_ms: 150 } : r))
      : cellRows(c, 100),
  );
  const got = plan2(rows);
  assert.equal(got.decision, 'skipped');
  assert.equal(
    got.line,
    'STAGE2 skipped: P95 stands on (b); no variant is 10 ms below it on every link of J',
  );
  assert.deepEqual(got.candidates, []);
  assert.deepEqual(got.groups, []);
});

test('wr261204-y4.4: a variant 10 ms below P95 on every link of J is a candidate; 9 ms on one is not', () => {
  const baseOf = (link, v) => {
    if (v === 'P75') return link === 'bursty' ? 90 : 85;
    if (v === 'P90') return link === 'ramp' ? 91 : 80;
    return 100;
  };
  const got = plan2(pilotRows(baseOf));
  assert.equal(got.decision, 'needed');
  assert.deepEqual(got.candidates, ['P75']);
  assert.ok(got.line.startsWith('STAGE2 needed: candidates P75'), got.line);
  assert.ok(!got.line.includes('P90'), got.line);
});

test("wr261204-y4.4: two candidates are named in the variants' order", () => {
  const got = plan2(pilotRows((_link, v) => (v === 'P95' ? 100 : v === 'P90' ? 70 : 80)));
  assert.deepEqual(got.candidates, ['P75', 'P90']);
  assert.ok(got.line.startsWith('STAGE2 needed: candidates P75, P90'), got.line);
});

test("wr261204-y4.4: perLink holds each variant's nearest-rank p95 and its first-pixel walks", () => {
  const got = plan2(pilotRows(P75_FAST));
  const entry = (link, variant) =>
    got.perLink.find((e) => e.link === link && e.variant === variant);
  assert.deepEqual(entry('bursty', 'P75'), { link: 'bursty', variant: 'P75', p95: 135, n: 64 });
  assert.deepEqual(entry('u20-140', 'P95'), { link: 'u20-140', variant: 'P95', p95: 150, n: 64 });
});

test('wr261204-y4.4: a pilot cell short of 60 first-pixel walks leaves stage 2 undecided', () => {
  const short = PILOT_CELLS[4].cellId;
  const got = plan2(pilotRows(P75_FAST, (c) => (c.cellId === short ? { n: 59 } : {})));
  assert.equal(got.decision, 'undecided');
  assert.ok(got.line.startsWith('STAGE2 undecided:'), got.line);
  assert.ok(got.line.includes(short), got.line);
  const enough = plan2(pilotRows(P75_FAST, (c) => (c.cellId === short ? { n: 60 } : {})));
  assert.equal(enough.decision, 'needed');
});

test('wr261204-y4.4: warm-ups and walks outside the first pixel do not make a cell complete', () => {
  const short = PILOT_CELLS[7].cellId;
  const rows = pilotRows(P75_FAST, (c) => (c.cellId === short ? { n: 58, extraRows: 10 } : {})).map(
    (r) => (r.cell === short && r.warmup ? { ...r, c_first_px: true } : r),
  );
  assert.equal(plan2(rows).decision, 'undecided');
});

test('wr261204-y4.4: a missing pilot cell leaves stage 2 undecided, never a pass on that link', () => {
  const gone = PILOT_CELLS.find((c) => c.link === 'ramp' && c.variant === 'P75').cellId;
  const got = plan2(pilotRows(P75_FAST).filter((r) => r.cell !== gone));
  assert.equal(got.decision, 'undecided');
  assert.ok(got.line.includes(gone), got.line);
});

test('wr261204-y4.4: with every walk countable and a 5-tile window a cell is 240 walks', () => {
  const got = plan2(pilotRows(P75_FAST, () => ({ extraRows: 0 })));
  near(got.countableShare, 1, 1e-12);
  assert.equal(got.walksPerCell, 240);
});

test('wr261204-y4.4: 82 % countable stops takes the next multiple of 120: 360', () => {
  const got = plan2(
    pilotRows(P75_FAST, () => ({ n: 100, extraRows: 0, row: (i) => ({ c_stop: i % 50 < 41 }) })),
  );
  near(got.countableShare, 0.82, 1e-12);
  assert.equal(got.walksPerCell, 360);
});

test('wr261204-y4.4: the stand-still window is weighted by the share of walks that have one', () => {
  // A quarter of the walks have a 4-tile window: 1 tile a walk, so 1,600 tiles need 400 walks a cell.
  const row = (i) =>
    i % 4 === 0 ? { window_tiles: 4 } : { c_standstill: false, window_tiles: null };
  const got = plan2(pilotRows(P75_FAST, () => ({ n: 64, extraRows: 0, row })));
  assert.equal(got.walksPerCell, 480);
});

test("wr261204-y4.4: stage 2 runs tuning mix, the candidate's rig rows, then held-out mix", () => {
  const got = plan2(pilotRows(P75_FAST, () => ({ extraRows: 0 })));
  const { groups } = got;
  assert.equal(groups.length, 24 + 42 + 24);
  assert.ok(groups.every((g) => g.stage === 's2'));
  const mixKey = (g) => `${g.link}@${g.rateHz}@${g.pass}`;
  const wantMix = new Set(
    J_LINKS.flatMap((l) => [60, 30].flatMap((r) => [1, 2].map((p) => `${l}@${r}@${p}`))),
  );
  for (const [part, split] of [
    [groups.slice(0, 24), 'tuning'],
    [groups.slice(66), 'heldOut'],
  ]) {
    assert.deepEqual(new Set(part.map(mixKey)), wantMix, split);
    for (const g of part) {
      assert.equal(g.part, 'mix');
      assert.equal(g.split, split);
      assert.equal(g.protocol, 'mix');
      assert.equal(g.walks, got.walksPerCell);
      assert.deepEqual(g.variants, ['P75', 'P95']);
    }
  }
  const rig = groups.slice(24, 66);
  assert.deepEqual(collapse(rig.map(kindOf)), ['press', 'turn', 'stall', 'switch']);
  assert.ok(rig.every((g) => g.variants.length === 1 && g.variants[0] === 'P75'));
  const walksBy = Object.fromEntries(
    ['press', 'turn', 'stall', 'switch'].map((k) => [
      k,
      [...new Set(ofKind(rig, k).map((g) => g.walks))],
    ]),
  );
  assert.deepEqual(walksBy, { press: [50], turn: [200], stall: [100], switch: [20] });
  assert.deepEqual(
    ['press', 'turn', 'stall', 'switch'].map((k) => ofKind(rig, k).length),
    [12, 12, 10, 8],
  );
  const ids = cellsOf(groups).map((c) => c.cellId);
  assert.equal(new Set(ids).size, ids.length);
});

test('wr261204-y4.4: with two candidates each gets its own rig rows and the mix runs all three', () => {
  const got = plan2(
    pilotRows(
      (_link, v) => (v === 'P95' ? 100 : 80),
      () => ({ extraRows: 0 }),
    ),
  );
  assert.equal(got.groups.length, 24 + 84 + 24);
  assert.deepEqual(got.groups[0].variants, ['P75', 'P90', 'P95']);
  assert.ok(got.groups.slice(24, 66).every((g) => g.variants[0] === 'P75'));
  assert.ok(got.groups.slice(66, 108).every((g) => g.variants[0] === 'P90'));
});

test('wr261204-y4.4: a pilot with no walk countable for a stop or a stand-still leaves stage 2 undecided', () => {
  const line = 'STAGE2 undecided: the pilot has no walk countable for a stop or for a stand-still';
  for (const [label, row] of [
    ['no stop', () => ({ c_stop: false })],
    ['no stand-still', () => ({ c_standstill: false })],
    ['zero windows', () => ({ window_tiles: 0 })],
  ]) {
    const got = plan2(pilotRows(P75_FAST, () => ({ extraRows: 0, row })));
    assert.equal(got.decision, 'undecided', label);
    assert.deepEqual(got.candidates, [], label);
    assert.deepEqual(got.groups, [], label);
    assert.equal(got.walksPerCell, null, label);
    assert.equal(got.line, line, label);
  }
});

const plan2With = (rows, extra) =>
  stage2Plan({ pilotRows: rows, expectedCells: EXPECTED, lanes: 4, timings: TIMINGS, ...extra });

test('wr261204-y4.4: minPilotWalks 1 lets one first-pixel walk a cell decide; the default and 2 do not', () => {
  const rows = pilotRows(P75_FAST, () => ({ n: 1 }));
  assert.equal(plan2With(rows, {}).decision, 'undecided');
  assert.equal(plan2With(rows, { minPilotWalks: 2 }).decision, 'undecided');
  const one = plan2With(rows, { minPilotWalks: 1 });
  assert.equal(one.decision, 'needed');
  assert.deepEqual(one.candidates, ['P75']);
});

test('wr261204-y4.4: minPilotWalks replaces the 60: a 59-walk cell is complete at minPilotWalks 59', () => {
  const short = PILOT_CELLS[4].cellId;
  const rows = pilotRows(P75_FAST, (c) => (c.cellId === short ? { n: 59 } : {}));
  assert.equal(plan2With(rows, { minPilotWalks: 60 }).decision, 'undecided');
  assert.equal(plan2With(rows, { minPilotWalks: 59 }).decision, 'needed');
});

const withoutId = ({ id: _id, ...g }) => g;
/** Stage 2's mix groups of one split, built from the contract: J, 60 then 30 Hz, pass 1 then 2. */
const mixList = (split, walks, variants) =>
  J_LINKS.flatMap((link) =>
    [60, 30].flatMap((rateHz) =>
      [1, 2].map((pass) => ({
        stage: 's2',
        part: 'mix',
        protocol: 'mix',
        link,
        rateHz,
        pass,
        split,
        stall: null,
        switchAfterJoin: false,
        walks,
        variants,
      })),
    ),
  );
/** One candidate's uncut rig rows: stage 1's rig groups on stage s2 with that variant alone. */
const rigList = (variant) =>
  stage1Groups({})
    .filter((g) => ['press', 'turn', 'stall', 'switch'].includes(kindOf(g)))
    .map((g) => ({ ...withoutId(g), stage: 's2', variants: [variant] }));

test('wr261204-y4.4: stage2Groups for P75 is tuning mix, P75 rig rows, held-out mix: 90 groups', () => {
  const got = stage2Groups({ candidates: ['P75'], walksPerCell: 240 });
  assert.equal(got.length, 24 + 42 + 24);
  assert.deepEqual(got.map(withoutId), [
    ...mixList('tuning', 240, ['P75', 'P95']),
    ...rigList('P75'),
    ...mixList('heldOut', 240, ['P75', 'P95']),
  ]);
});

test('wr261204-y4.4: stage2Groups runs the rig rows in the order given and the mix in VARIANTS order', () => {
  const got = stage2Groups({ candidates: ['P90', 'P75'], walksPerCell: 360 });
  assert.equal(got.length, 24 + 84 + 24);
  const mixVariants = ['P75', 'P90', 'P95'];
  assert.deepEqual(got.map(withoutId), [
    ...mixList('tuning', 360, mixVariants),
    ...rigList('P90'),
    ...rigList('P75'),
    ...mixList('heldOut', 360, mixVariants),
  ]);
});

test('wr261204-y4.4: stage2Groups for P90 alone runs the mix on P90 and P95', () => {
  const got = stage2Groups({ candidates: ['P90'], walksPerCell: 120 });
  assert.deepEqual(got[0].variants, ['P90', 'P95']);
  assert.deepEqual(got[got.length - 1].variants, ['P90', 'P95']);
  assert.ok(got.slice(24, 66).every((g) => g.variants.length === 1 && g.variants[0] === 'P90'));
});

test("wr261204-y4.4: stage2Plan's groups are stage2Groups of its own candidates and walks", () => {
  const got = plan2(
    pilotRows(P75_FAST, () => ({ n: 100, extraRows: 0, row: (i) => ({ c_stop: i % 50 < 41 }) })),
  );
  assert.equal(got.decision, 'needed');
  assert.deepEqual(
    got.groups,
    stage2Groups({ candidates: got.candidates, walksPerCell: got.walksPerCell }),
  );
});

// ---------- paired counts (y4.4) ----------

const PAIR_Q = { link: 'bursty', split: 'tuning', variant: 'P75' };
/** A counted stage-2 mix row of PAIR_Q's link and split, countable for the stop only, no events. */
const s2Row = (over) => ({
  warmup: false,
  stage: 's2',
  part: 'mix',
  link: 'bursty',
  split: 'tuning',
  variant: 'P75',
  rate_hz: 60,
  pass: 1,
  walk_k: 0,
  c_stop: true,
  c_standstill: false,
  overshoot_px: 0,
  stop_recoil_runs_3px: 0,
  excess_50: 0,
  window_tiles: 5,
  ...over,
});
/** A P75 row and a P95 row of walk k, each with its own fields over `shared`. */
const pairOf = (k, mine = {}, base = {}, shared = {}) => [
  s2Row({ walk_k: k, ...shared, ...mine }),
  s2Row({ walk_k: k, ...shared, variant: 'P95', ...base }),
];
const ZERO_COUNTS = {
  n: 0,
  overshoot: { b: 0, c: 0 },
  recoil: { b: 0, c: 0 },
  standstill: { x: 0, y: 0, tiles: 0, walks: 0 },
};

test('wr261204-y4.4: pairedCounts of no rows is all zeros', () => {
  assert.deepEqual(pairedCounts([], PAIR_Q), ZERO_COUNTS);
});

test('wr261204-y4.4: pairedCounts: an overshoot is 1 px or more; b is the variant alone, c P95 alone', () => {
  const rows = [
    ...pairOf(0, { overshoot_px: 1 }, { overshoot_px: 0 }), // b
    ...pairOf(1, { overshoot_px: 0 }, { overshoot_px: 1 }), // c
    ...pairOf(2, { overshoot_px: 0.99 }, { overshoot_px: 0 }), // neither
    ...pairOf(3, { overshoot_px: 1 }, { overshoot_px: 1 }), // both
    ...pairOf(4, { overshoot_px: 1 }, { overshoot_px: 0.99 }), // b
  ];
  const got = pairedCounts(rows, PAIR_Q);
  assert.equal(got.n, 5);
  assert.deepEqual(got.overshoot, { b: 2, c: 1 });
  assert.deepEqual(got.recoil, { b: 0, c: 0 });
});

test('wr261204-y4.4: pairedCounts: a recoil is one run of 3 px or more; none is no event', () => {
  const rows = [
    ...pairOf(0, { stop_recoil_runs_3px: 1 }, { stop_recoil_runs_3px: 0 }), // b
    ...pairOf(1, { stop_recoil_runs_3px: 0 }, { stop_recoil_runs_3px: 0 }), // neither
    ...pairOf(2, { stop_recoil_runs_3px: 0 }, { stop_recoil_runs_3px: 2 }), // c
    ...pairOf(3, { stop_recoil_runs_3px: 0 }, { stop_recoil_runs_3px: 1 }), // c
  ];
  const got = pairedCounts(rows, PAIR_Q);
  assert.equal(got.n, 4);
  assert.deepEqual(got.recoil, { b: 1, c: 2 });
  assert.deepEqual(got.overshoot, { b: 0, c: 0 });
});

test('wr261204-y4.4: pairedCounts pairs only rows of the same rate, pass and walk', () => {
  const mine = s2Row({ overshoot_px: 2 });
  for (const [label, other] of [
    ['rate', { rate_hz: 30 }],
    ['pass', { pass: 2 }],
    ['walk', { walk_k: 1 }],
  ]) {
    const base = s2Row({ variant: 'P95', ...other });
    assert.deepEqual(pairedCounts([mine, base], PAIR_Q), ZERO_COUNTS, label);
  }
  // Positive control: the P95 row of the same rate, pass and walk pairs.
  const got = pairedCounts([mine, s2Row({ variant: 'P95' })], PAIR_Q);
  assert.equal(got.n, 1);
  assert.deepEqual(got.overshoot, { b: 1, c: 0 });
});

test('wr261204-y4.4: pairedCounts leaves out warm-ups, stage 1, other parts, links, splits and variants', () => {
  // Each pair has the variant's overshoot and both stand-stills countable.
  const event = { overshoot_px: 2 };
  const both = { c_standstill: true, excess_50: 1 };
  for (const [label, shared, mineOver] of [
    ['warm-up', { warmup: true }, {}],
    ['stage s1', { stage: 's1' }, {}],
    ['part turn', { part: 'turn' }, {}],
    ['link ramp', { link: 'ramp' }, {}],
    ['split heldOut', { split: 'heldOut' }, {}],
    ['variant P90', {}, { variant: 'P90' }],
  ]) {
    const rows = pairOf(0, { ...event, ...mineOver }, {}, { ...both, ...shared });
    assert.deepEqual(pairedCounts(rows, PAIR_Q), ZERO_COUNTS, label);
  }
  // Positive control: the same pair on PAIR_Q's own fields counts.
  const got = pairedCounts(pairOf(0, event, {}, both), PAIR_Q);
  assert.equal(got.n, 1);
  assert.deepEqual(got.overshoot, { b: 1, c: 0 });
  assert.equal(got.standstill.walks, 1);
});

test('wr261204-y4.4: pairedCounts: a row without a partner counts nowhere', () => {
  const rows = [
    s2Row({ walk_k: 0, overshoot_px: 2, c_standstill: true, excess_50: 3 }),
    s2Row({ walk_k: 1, variant: 'P95', overshoot_px: 2, c_standstill: true, excess_50: 3 }),
  ];
  assert.deepEqual(pairedCounts(rows, PAIR_Q), ZERO_COUNTS);
});

test('wr261204-y4.4: pairedCounts: a pair is in n only when both rows are countable for the stop', () => {
  for (const [label, mine, base] of [
    ['variant only', { c_stop: true }, { c_stop: false }],
    ['P95 only', { c_stop: false }, { c_stop: true }],
  ]) {
    const rows = pairOf(0, { ...mine, overshoot_px: 2, stop_recoil_runs_3px: 1 }, base);
    const got = pairedCounts(rows, PAIR_Q);
    assert.equal(got.n, 0, label);
    assert.deepEqual(got.overshoot, { b: 0, c: 0 }, label);
    assert.deepEqual(got.recoil, { b: 0, c: 0 }, label);
  }
});

test("wr261204-y4.4: pairedCounts sums each side's excess and P95's window tiles over pairs both countable for them", () => {
  const rows = [
    // Both countable for the stand-still: x 2, y 1, P95's 4 tiles (the variant's 7 are not used).
    ...pairOf(
      0,
      { c_standstill: true, excess_50: 2, window_tiles: 7 },
      { c_standstill: true, excess_50: 1, window_tiles: 4 },
    ),
    // One side only: not counted.
    ...pairOf(
      1,
      { c_standstill: true, excess_50: 10, window_tiles: 100 },
      { c_standstill: false, excess_50: 10, window_tiles: 100 },
    ),
    // Both countable for the stand-still, neither for the stop: counted here, not in n.
    ...pairOf(
      2,
      { c_stop: false, c_standstill: true, excess_50: 3, window_tiles: 9 },
      { c_stop: false, c_standstill: true, excess_50: 0, window_tiles: 6 },
    ),
  ];
  const got = pairedCounts(rows, PAIR_Q);
  assert.deepEqual(got.standstill, { x: 5, y: 1, tiles: 10, walks: 2 });
  assert.equal(got.n, 2);
});

test('wr261204-y4.4: leaveEarly gives up only when even a clean finish cannot meet the bar', () => {
  assert.equal(leaveEarly({ b: 0, c: 0, n: 100, remaining: 860 }), false);
  assert.equal(leaveEarly({ b: 12, c: 0, n: 200, remaining: 760 }), true);
  // 0 of 736 has an upper end just under 0.5 per 100; 0 of 735 just over.
  assert.equal(leaveEarly({ b: 0, c: 0, n: 100, remaining: 636 }), false);
  assert.equal(leaveEarly({ b: 0, c: 0, n: 100, remaining: 635 }), true);
  assert.equal(leaveEarly({ b: 0, c: 1, n: 100, remaining: 635 }), false);
  assert.equal(leaveEarly({ b: 0, c: 0, n: 100, remaining: 860, bar: 0.003 }), true);
});

test('wr261204-y4.4: leaveEarlyRate reads the bar per window tile over the finished and remaining tiles', () => {
  // No event in 1,403 tiles is 0.2629 per 100 tiles: under 0.263; in 1,402 it is over.
  assert.equal(leaveEarlyRate({ x: 0, y: 0, tiles: 403, remainingTiles: 1000 }), false);
  assert.equal(leaveEarlyRate({ x: 0, y: 0, tiles: 402, remainingTiles: 1000 }), true);
  assert.equal(leaveEarlyRate({ x: 0, y: 1, tiles: 402, remainingTiles: 1000 }), false);
  assert.equal(leaveEarlyRate({ x: 10, y: 0, tiles: 1000, remainingTiles: 1000 }), true);
  assert.equal(leaveEarlyRate({ x: 0, y: 0, tiles: 403, remainingTiles: 1000, bar: 0.002 }), true);
});

// ---------- the watchdog (y4.5) ----------

test("wr261204-y4.5: a cell's deadline is twice its planned walks and setup", () => {
  const cells = cellsOf(stage1Groups({}));
  const first = (kind) => cells.find((c) => kindOf(c) === kind);
  assert.equal(cellDeadlineMs(first('pilot'), TIMINGS), 2 * (120 * 5 + 90) * 1000);
  assert.equal(cellDeadlineMs(first('press'), TIMINGS), 580000);
  assert.equal(cellDeadlineMs(first('turn'), TIMINGS), 3580000);
  assert.equal(cellDeadlineMs(first('stall'), TIMINGS), 2280000);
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

test("wr261204-y4.5: breaker trips on a lane's last three cells failed or stalled, and only that lane", () => {
  const h = (...xs) => xs.map(([lane, state]) => ({ lane, state }));
  const tripped = h([0, 'failed'], [1, 'done'], [0, 'stalled'], [1, 'failed'], [0, 'failed']);
  assert.equal(breaker(tripped, 0), true);
  assert.equal(breaker(tripped, 1), false);
  assert.equal(breaker(h([0, 'failed'], [0, 'done'], [0, 'failed'], [0, 'failed']), 0), false);
  assert.equal(breaker(h([0, 'failed'], [0, 'stalled']), 0), false);
  assert.equal(breaker(h([0, 'failed'], [1, 'failed'], [0, 'failed'], [1, 'failed']), 0), false);
  assert.equal(breaker([], 0), false);
});
