// plan.mjs: the night's groups and cells (one a group, on the checkout's own build), the lane
// rotation, pinning, the resume point, the calibration's lane choice and the runner's watchdog
// figures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CROWD_HONEST } from './crowd.mjs';
import * as planModule from './plan.mjs';
import {
  breaker,
  cellDeadlineMs,
  chooseLanes,
  DOOR_KINDS,
  ENCOUNTER_KINDS,
  kindWalkIndex,
  nextWalk,
  nightCells,
  nightGroups,
  pendingCells,
  pinning,
  planHash,
  progressLine,
  projectMinutes,
  rowKeyOf,
  scheduledCells,
  slots,
  summariseCalibration,
} from './plan.mjs';

const TIMINGS = { walkS: { mix: 5, press: 4, turn: 8.5, stall: 10.5 }, setupS: 90 };
/** The runner's own timings (run.mjs), restated: the night's length is checked against them. */
const RUN_TIMINGS = {
  walkS: {
    mix: 3,
    press: 5.5,
    turn: 7,
    stall: 8.5,
    'turn-tap': 5.5,
    tap: 6,
    'door-walk': 10,
    door: 12,
    encounter: 25,
    crowd: 6,
  },
  setupS: 25,
};
const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
/** An older three-arm manifest's arms, as its groups carried them. */
const OLD_ARMS = ['O', 'W1', 'W2'];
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
const stallGroups = (groups) => groups.filter((g) => (g.row_key ?? '').startsWith('stall:'));
const byPart = (groups, part) => groups.filter((g) => g.part === part);
/** The press, turn, stall and switch groups: the night's first 42. */
const firstGroups = () => nightGroups().slice(0, 42);
const NEW_PARTS = ['x2.3', 'tap', 'door-walk', 'door', 'encounter'];
const EVEN_LINKS = ['local', 'c100', 'c150'];
/** Each link at 60 then 30 Hz, link by link. */
const linkMajor = (links) => links.flatMap((link) => [60, 30].map((rateHz) => ({ link, rateHz })));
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

// ---------- the one build ----------

test('plan.mjs exports no ARMS [wr261204-y10.1]', () => {
  assert.equal(Object.hasOwn(planModule, 'ARMS'), false);
});

/** The night's groups as an older three-arm manifest stored them: each with its arms. */
const oldManifestGroups = () => nightGroups().map((g) => ({ ...g, arms: [...OLD_ARMS] }));

test("planOf gives an older manifest's groups without their arms, every other key kept [wr261204-y10.1]", () => {
  const old = oldManifestGroups();
  const got = planModule.planOf(old);
  assert.equal(got.length, old.length);
  for (const [i, g] of got.entries()) {
    assert.equal(Object.hasOwn(g, 'arms'), false, g.id);
    const { arms: _arms, ...rest } = old[i];
    assert.deepEqual(g, rest, old[i].id);
  }
  assert.deepEqual(got, nightGroups());
});

test('planOf keeps each group id and order [wr261204-y10.1]', () => {
  const old = oldManifestGroups();
  assert.deepEqual(
    planModule.planOf(old).map((g) => g.id),
    old.map((g) => g.id),
  );
});

test('planOf passes groups without arms through as they are [wr261204-y10.1]', () => {
  const groups = nightGroups();
  assert.deepEqual(planModule.planOf(groups), groups);
  const mixed = [{ ...groups[0], arms: [...OLD_ARMS] }, groups[1]];
  assert.deepEqual(planModule.planOf(mixed), [groups[0], groups[1]]);
});

test('planOf returns a new list and leaves the manifest it reads unchanged [wr261204-y10.1]', () => {
  const old = oldManifestGroups();
  const got = planModule.planOf(old);
  assert.notEqual(got, old);
  for (const g of old) assert.deepEqual(g.arms, OLD_ARMS, g.id);
});

// ---------- the night's groups ----------

test('nightGroups() has 94 groups, each carrying every group field and a unique id [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  assert.equal(groups.length, 94);
  for (const g of groups) {
    for (const f of GROUP_FIELDS) assert.ok(Object.hasOwn(g, f), `${g.id}: ${f}`);
  }
  assert.equal(new Set(groups.map((g) => g.id)).size, 94);
});

test('nightGroups() has the press, turn, stall and switch rows, 12, 12, 10 and 8, and the x2.3, tap, door-walk, door and encounter parts [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  assert.equal(byRowKey(groups, 'press').length, 12);
  assert.equal(byRowKey(groups, 'turn').length, 12);
  assert.equal(stallGroups(groups).length, 10);
  assert.equal(byRowKey(groups, 'switch').length, 8);
  assert.equal(byPart(groups, 'x2.3').length, 6);
  assert.equal(byPart(groups, 'tap').length, 6);
  assert.equal(byPart(groups, 'door-walk').length, 12);
  assert.equal(byPart(groups, 'door').length, 12);
  assert.equal(byPart(groups, 'encounter').length, 12);
  const known = new Set([
    'press',
    'turn',
    'switch',
    'x2.3',
    'tap',
    'door-walk',
    'crowd:1',
    'crowd:3',
    ...STALLS.map((k) => `stall:${k}`),
  ]);
  for (const g of groups) {
    if (g.part === 'door' || g.part === 'encounter') assert.equal(g.row_key, null, g.id);
    else assert.ok(known.has(g.row_key), `${g.id}: row_key ${g.row_key}`);
  }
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

// ---------- the deletion rows: x2.3, tap, door-walk, door and encounter ----------

test('DOOR_KINDS and ENCOUNTER_KINDS are frozen and list the kinds in order [wr261204-z1c.1]', () => {
  assert.ok(Object.isFrozen(DOOR_KINDS));
  assert.ok(Object.isFrozen(ENCOUNTER_KINDS));
  assert.deepEqual(
    [...DOOR_KINDS],
    ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25', 'ends', 'burst'],
  );
  assert.deepEqual(
    [...ENCOUNTER_KINDS],
    ['after1', 'after2', 'after3', 'after6', 'turn', 'stall25', 'burst'],
  );
});

test("nightGroups()' first 42 groups are press 12, turn 12, stall 10 and switch 8, in that order [wr261204-z1c.1]", () => {
  const parts = firstGroups().map((g) => g.part);
  assert.deepEqual(parts, [
    ...Array(12).fill('press'),
    ...Array(12).fill('turn'),
    ...Array(10).fill('stall'),
    ...Array(8).fill('switch'),
  ]);
});

test('the 48 groups after the first 42 but the crowd are x2.3, tap, door-walk, door and encounter, each link-major at 60 then 30 Hz [wr261204-z1c.1]', () => {
  const after = nightGroups().slice(42);
  // z1d adds the four crowd groups after the first 42.
  assert.equal(after.length, 52);
  const rest = after.filter((g) => g.part !== 'crowd');
  assert.equal(rest.length, 48);
  const want = [
    ...linkMajor(EVEN_LINKS).map((lr) => ({ part: 'x2.3', ...lr })),
    ...linkMajor(EVEN_LINKS).map((lr) => ({ part: 'tap', ...lr })),
    ...linkMajor(RIG_LINKS).map((lr) => ({ part: 'door-walk', ...lr })),
    ...linkMajor(RIG_LINKS).map((lr) => ({ part: 'door', ...lr })),
    ...linkMajor(RIG_LINKS).map((lr) => ({ part: 'encounter', ...lr })),
  ];
  assert.deepEqual(
    rest.map((g) => ({ part: g.part, link: g.link, rateHz: g.rateHz })),
    want,
  );
});

test('each new part has its protocol, row_key and walk count [wr261204-z1c.1]', () => {
  const groups = nightGroups();
  const want = {
    'x2.3': { protocol: 'turn-tap', row_key: 'x2.3', walks: 50 },
    tap: { protocol: 'tap', row_key: 'tap', walks: 200 },
    'door-walk': { protocol: 'door-walk', row_key: 'door-walk', walks: 200 },
    door: { protocol: 'door', row_key: null, walks: 64 },
    encounter: { protocol: 'encounter', row_key: null, walks: 56 },
  };
  for (const [part, w] of Object.entries(want)) {
    const mine = byPart(groups, part);
    assert.ok(mine.length > 0, part);
    for (const g of mine) {
      assert.equal(g.protocol, w.protocol, g.id);
      assert.equal(g.row_key, w.row_key, g.id);
      assert.equal(g.walks, w.walks, g.id);
    }
  }
});

test('the door and encounter groups walk 8 a kind over their kinds; no other group has kinds [wr261204-z1c.1]', () => {
  for (const g of nightGroups()) {
    if (g.part === 'door') {
      assert.deepEqual([...g.kinds], [...DOOR_KINDS], g.id);
      assert.equal(g.walks / g.kinds.length, 8, g.id);
    } else if (g.part === 'encounter') {
      assert.deepEqual([...g.kinds], [...ENCOUNTER_KINDS], g.id);
      assert.equal(g.walks / g.kinds.length, 8, g.id);
    } else {
      assert.equal(g.kinds, undefined, g.id);
    }
  }
});

test('every new group is a night group with no stall, no switch, no arms and P95 [wr261204-y10.1]', () => {
  const groups = nightGroups().filter((g) => NEW_PARTS.includes(g.part));
  assert.equal(groups.length, 48);
  for (const g of groups) {
    assert.equal(g.stage, 'night', g.id);
    assert.equal(g.stall, null, g.id);
    assert.equal(g.switchAfterJoin, false, g.id);
    assert.equal(Object.hasOwn(g, 'arms'), false, g.id);
    assert.deepEqual(g.variants, ['P95'], g.id);
  }
});

test("the night's cells walk 9,580 walks, 5,340 of them in the new groups [wr261204-y10.1]", () => {
  const cells = nightCells(nightGroups());
  const walks = (cs) => cs.reduce((n, c) => n + c.walks, 0);
  // 9,500 before z1d, plus 4 crowd cells of 20 walks.
  assert.equal(walks(cells), 9580);
  assert.equal(walks(cells.filter((c) => NEW_PARTS.includes(c.part))), 5340);
});

test('rowKeyOf gives a group without kinds its row_key for every walk, warm-ups included [wr261204-z1c.1]', () => {
  const groups = nightGroups();
  const tap = byPart(groups, 'tap')[0];
  const turn = byRowKey(groups, 'turn')[0];
  const stall = stallGroups(groups)[0];
  for (const k of [-3, -1, 0, 1, 7, 199]) {
    assert.equal(rowKeyOf(tap, k), 'tap', `k ${k}`);
    assert.equal(rowKeyOf(turn, k), 'turn', `k ${k}`);
    assert.equal(rowKeyOf(stall, k), stall.row_key, `k ${k}`);
  }
});

test('rowKeyOf cycles a door group through its eight kinds, k = -1 the last [wr261204-z1c.1]', () => {
  const door = byPart(nightGroups(), 'door')[0];
  const cases = [
    [0, 'door:after1'],
    [1, 'door:after2'],
    [3, 'door:after6'],
    [4, 'door:turn'],
    [6, 'door:ends'],
    [7, 'door:burst'],
    [8, 'door:after1'],
    [63, 'door:burst'],
    [-1, 'door:burst'],
    [-2, 'door:ends'],
    [-3, 'door:stall25'],
  ];
  for (const [k, want] of cases) assert.equal(rowKeyOf(door, k), want, `k ${k}`);
});

test('rowKeyOf cycles an encounter group through its seven kinds, k = -1 the last [wr261204-z1c.1]', () => {
  const enc = byPart(nightGroups(), 'encounter')[0];
  const cases = [
    [0, 'encounter:after1'],
    [5, 'encounter:stall25'],
    [6, 'encounter:burst'],
    [7, 'encounter:after1'],
    [55, 'encounter:burst'],
    [-1, 'encounter:burst'],
    [-3, 'encounter:turn'],
  ];
  for (const [k, want] of cases) assert.equal(rowKeyOf(enc, k), want, `k ${k}`);
});

test('kindWalkIndex is the walk number within its kind: floor(k / kinds) [wr261204-z1c.1]', () => {
  const groups = nightGroups();
  const door = byPart(groups, 'door')[0];
  const enc = byPart(groups, 'encounter')[0];
  const doorCases = [
    [0, 0],
    [7, 0],
    [8, 1],
    [15, 1],
    [16, 2],
    [63, 7],
  ];
  for (const [k, want] of doorCases) assert.equal(kindWalkIndex(door, k), want, `door k ${k}`);
  const encCases = [
    [0, 0],
    [6, 0],
    [7, 1],
    [13, 1],
    [14, 2],
    [55, 7],
  ];
  for (const [k, want] of encCases) assert.equal(kindWalkIndex(enc, k), want, `encounter k ${k}`);
});

test('kindWalkIndex refuses a warm-up walk and a group without kinds [wr261204-z1c.1]', () => {
  const groups = nightGroups();
  const door = byPart(groups, 'door')[0];
  assert.throws(() => kindWalkIndex(door, -1));
  assert.throws(() => kindWalkIndex(door, -8));
  assert.equal(kindWalkIndex(door, 0), 0);
  assert.throws(() => kindWalkIndex(byPart(groups, 'tap')[0], 0));
  assert.throws(() => kindWalkIndex(byRowKey(groups, 'press')[0], 3));
});

// ---------- the night's cells ----------

test('nightCells(nightGroups()) is 94 cells with unique ids, 4 of them solo [wr261204-y10.1]', () => {
  const cells = nightCells(nightGroups());
  assert.equal(cells.length, 94);
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 94);
  assert.equal(cells.filter((c) => c.solo === true).length, 4);
});

test("a night cell id is safe characters and its group's id [wr261204-y10.1]", () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  assert.equal(cells.length, groups.length);
  for (const [n, c] of cells.entries()) {
    assert.match(c.cellId, /^[A-Za-z0-9._-]+$/);
    assert.equal(c.cellId, groups[n].id, c.cellId);
  }
});

test("nightGroups' groups carry no arms [wr261204-y10.1]", () => {
  for (const g of nightGroups()) assert.equal(Object.hasOwn(g, 'arms'), false, g.id);
});

test("a cell is its group's fields, the P95 variant and its group's id, in the groups' order, with no arm, build or watcher [wr261204-y10.1]", () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  assert.equal(cells.length, groups.length);
  for (const [n, c] of cells.entries()) {
    const g = groups[n];
    assert.deepEqual(c, { ...g, variant: 'P95', percentile: 95, cellId: g.id }, g.id);
    for (const k of ['arm', 'build', 'watcher'])
      assert.equal(Object.hasOwn(c, k), false, `${g.id}: ${k}`);
  }
});

test('nightCells gives one cell a group for any groups, in their order [wr261204-y10.1]', () => {
  const groups = byRowKey(nightGroups(), 'press').slice(0, 3).reverse();
  assert.deepEqual(
    nightCells(groups).map((c) => c.cellId),
    groups.map((g) => g.id),
  );
  assert.deepEqual(nightCells([]), []);
});

test('each row, link and rate is run exactly once [wr261204-y10.1]', () => {
  // A door or encounter group has no single row_key: its part names its rows.
  const mine = nightCells(nightGroups()).map((c) => `${c.row_key ?? c.part}|${c.link}|${c.rateHz}`);
  assert.equal(mine.length, 94);
  assert.equal(new Set(mine).size, 94);
});

test("slots of the night's cells place each cell once: ceil(90 / L) packed slots and 4 solo slots [wr261204-y10.1]", () => {
  const cells = nightCells(nightGroups());
  for (const lanes of [1, 2, 3, 4, 8]) {
    const got = slots(cells, lanes);
    const placed = got.flat().map((c) => c.cellId);
    assert.equal(placed.length, 94, `lanes ${lanes}`);
    assert.deepEqual(new Set(placed), new Set(cells.map((c) => c.cellId)), `lanes ${lanes}`);
    const solo = got.filter((s) => s.some((c) => c.solo === true));
    assert.equal(solo.length, 4, `lanes ${lanes}`);
    assert.equal(got.length - solo.length, Math.ceil(90 / lanes), `lanes ${lanes}`);
  }
});

// ---------- the scheduled cells ----------

test('scheduledCells gives one row_key, link and rate_hz per group and kind, 250 unique [wr261204-z1b.1]', () => {
  const groups = nightGroups();
  const got = scheduledCells(groups);
  assert.equal(got.length, 250);
  for (const c of got) assert.deepEqual(Object.keys(c).sort(), ['link', 'rate_hz', 'row_key']);
  const keyOf = (c) => `${c.row_key}|${c.link}|${c.rate_hz}`;
  const want = new Set(
    groups.flatMap((g) =>
      (g.kinds === undefined ? [g.row_key] : g.kinds.map((kind) => `${g.part}:${kind}`)).map(
        (rowKey) => `${rowKey}|${g.link}|${g.rateHz}`,
      ),
    ),
  );
  assert.equal(new Set(got.map(keyOf)).size, 250);
  assert.deepEqual(new Set(got.map(keyOf)), want);
});

test("scheduledCells' first 42 cells are the press, turn, stall and switch groups' own, in order [wr261204-z1c.1]", () => {
  const got = scheduledCells(nightGroups()).slice(0, 42);
  assert.deepEqual(
    got,
    firstGroups().map((g) => ({ row_key: g.row_key, link: g.link, rate_hz: g.rateHz })),
  );
});

test('scheduledCells gives a kinds group one cell per kind in kinds order, keyed part:kind [wr261204-z1c.1]', () => {
  const groups = nightGroups();
  const door = byPart(groups, 'door').find((g) => g.link === 'c250' && g.rateHz === 30);
  assert.deepEqual(scheduledCells([door]), [
    { row_key: 'door:after1', link: 'c250', rate_hz: 30 },
    { row_key: 'door:after2', link: 'c250', rate_hz: 30 },
    { row_key: 'door:after3', link: 'c250', rate_hz: 30 },
    { row_key: 'door:after6', link: 'c250', rate_hz: 30 },
    { row_key: 'door:turn', link: 'c250', rate_hz: 30 },
    { row_key: 'door:stall25', link: 'c250', rate_hz: 30 },
    { row_key: 'door:ends', link: 'c250', rate_hz: 30 },
    { row_key: 'door:burst', link: 'c250', rate_hz: 30 },
  ]);
  const enc = byPart(groups, 'encounter').find((g) => g.link === 'local' && g.rateHz === 60);
  assert.deepEqual(
    scheduledCells([enc]).map((c) => c.row_key),
    [
      'encounter:after1',
      'encounter:after2',
      'encounter:after3',
      'encounter:after6',
      'encounter:turn',
      'encounter:stall25',
      'encounter:burst',
    ],
  );
  // A group without kinds still gives one cell.
  const tap = byPart(groups, 'tap').find((g) => g.link === 'c100' && g.rateHz === 60);
  assert.deepEqual(scheduledCells([tap]), [{ row_key: 'tap', link: 'c100', rate_hz: 60 }]);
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

/** The night's crowd cell of `jittery` jittery walkers at `rateHz`. */
const crowdCellOf = (jittery, rateHz = 60) =>
  nightCells(nightGroups()).find(
    (c) => c.part === 'crowd' && c.jittery === jittery && c.rateHz === rateHz,
  );
/** Counted rows of cell `cellId`'s walk k, one for each named walker. */
const walkRows = (cellId, k, walkers, { warmup = false } = {}) =>
  walkers.map((walker) => ({ cell: cellId, walk_k: k, warmup, walker }));
const walkerNames = (n) => range(n).map((i) => `w${i}`);
const doneSet = (cell, rows) => new Set(planModule.doneWalkKs(cell, rows));

test('a crowd walk counts as done only with a row for each of its local walkers [wr261204-z1d.1]', () => {
  for (const jittery of [1, 3]) {
    const cell = crowdCellOf(jittery);
    const want = CROWD_HONEST - jittery;
    const rows = [
      ...walkRows(cell.cellId, 0, walkerNames(want)),
      ...walkRows(cell.cellId, 1, walkerNames(want - 1)),
    ];
    assert.deepEqual(doneSet(cell, rows), new Set([0]), `jittery ${jittery}`);
  }
});

test('a crowd walk with a walker named twice and one missing is not done [wr261204-z1d.1]', () => {
  const cell = crowdCellOf(1);
  const want = CROWD_HONEST - 1;
  const names = walkerNames(want);
  const twice = [names[0], ...names.slice(0, want - 1)];
  assert.equal(twice.length, want);
  const rows = [...walkRows(cell.cellId, 0, twice), ...walkRows(cell.cellId, 1, names)];
  assert.deepEqual(doneSet(cell, rows), new Set([1]));
});

test("a crowd walk's warm-up rows and another cell's rows do not make it done [wr261204-y10.1]", () => {
  const cell = crowdCellOf(1);
  const other = crowdCellOf(1, 30);
  assert.notEqual(other.cellId, cell.cellId);
  const names = walkerNames(CROWD_HONEST - 1);
  const rows = [
    ...walkRows(cell.cellId, 0, names, { warmup: true }),
    ...walkRows(other.cellId, 1, names),
    ...walkRows(cell.cellId, 2, names),
  ];
  assert.deepEqual(doneSet(cell, rows), new Set([2]));
});

test("a walk of a cell that is not a crowd's counts as done with one counted row [wr261204-y10.1]", () => {
  const cell = nightCells(nightGroups()).find((c) => c.part === 'press');
  const rows = [
    { cell: cell.cellId, walk_k: 0, warmup: false, walker: null },
    { cell: cell.cellId, walk_k: 2, warmup: false, walker: null },
    { cell: cell.cellId, walk_k: 3, warmup: true, walker: null },
    { cell: 'another', walk_k: 4, warmup: false, walker: null },
  ];
  assert.deepEqual(doneSet(cell, rows), new Set([0, 2]));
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

// ---------- the allowed CPU list, the counts that fit, lane and host overlap ----------

const parseCpuList = (...args) => planModule.parseCpuList(...args);
const laneCountsThatFit = (...args) => planModule.laneCountsThatFit(...args);
const cpuOverlap = (...args) => planModule.cpuOverlap(...args);
const CALIBRATION = [1, 2, 4, 6, 8, 1];

test('parseCpuList reads a single range as every CPU in it [wr261204-z1.4]', () => {
  assert.deepEqual(parseCpuList('0-31'), range(32));
});

test('parseCpuList reads a single CPU [wr261204-z1.4]', () => {
  assert.deepEqual(parseCpuList('3'), [3]);
});

test('parseCpuList reads several ranges and single CPUs [wr261204-z1.4]', () => {
  assert.deepEqual(parseCpuList('0-7,16-23'), [...range(8), ...range(8).map((i) => i + 16)]);
  assert.deepEqual(parseCpuList('0,2,4-6'), [0, 2, 4, 5, 6]);
});

test('parseCpuList ignores surrounding whitespace, a trailing newline included [wr261204-z1.4]', () => {
  assert.deepEqual(parseCpuList('  0-3\n'), [0, 1, 2, 3]);
});

test('parseCpuList returns the CPUs ascending and each once [wr261204-z1.4]', () => {
  assert.deepEqual(parseCpuList('8-9,0,4-6,5'), [0, 4, 5, 6, 8, 9]);
});

test('parseCpuList throws for an empty, non-numeric, descending, empty-element or negative list [wr261204-z1.4]', () => {
  for (const bad of ['', 'a', '1-b', '7-3', '1,,2', '1,', '-1', '0,-2']) {
    assert.throws(() => parseCpuList(bad), Error, `parseCpuList(${JSON.stringify(bad)})`);
  }
  // Positive control: the same shapes, well formed, parse.
  assert.deepEqual(parseCpuList('3-7'), [3, 4, 5, 6, 7]);
  assert.deepEqual(parseCpuList('1,2'), [1, 2]);
});

test('laneCountsThatFit keeps every calibration count on 32 CPUs [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit(CALIBRATION, 32), CALIBRATION);
});

test('laneCountsThatFit keeps only 1, 2 and 1 on 8 CPUs [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit(CALIBRATION, 8), [1, 2, 1]);
});

test('laneCountsThatFit drops 8 on 20 CPUs and keeps the rest in order [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit(CALIBRATION, 20), [1, 2, 4, 6, 1]);
});

test('laneCountsThatFit keeps 8 lanes at 26 CPUs and drops it at 25: two left for the rest [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit(CALIBRATION, 26), CALIBRATION);
  assert.deepEqual(laneCountsThatFit(CALIBRATION, 25), [1, 2, 4, 6, 1]);
});

test('laneCountsThatFit keeps the given order and duplicates [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit([8, 1, 4, 1], 32), [8, 1, 4, 1]);
  assert.deepEqual(laneCountsThatFit([6, 1, 2, 1], 8), [1, 2, 1]);
});

test('laneCountsThatFit uses the perLane it is given [wr261204-z1.4]', () => {
  assert.deepEqual(laneCountsThatFit([1, 2, 3, 4], 8, { perLane: 2 }), [1, 2, 3]);
  assert.deepEqual(laneCountsThatFit([1, 2, 3, 4], 8), [1, 2]);
});

test('laneCountsThatFit keeps exactly the counts pinning accepts on that many CPUs [wr261204-z1.4]', () => {
  const counts = range(12).map((i) => i + 1);
  for (const perLane of [2, 3]) {
    for (let cpuCount = 0; cpuCount <= 40; cpuCount++) {
      const kept = laneCountsThatFit(counts, cpuCount, { perLane });
      const accepted = counts.filter((n) => {
        try {
          pinning(n, range(cpuCount), { perLane });
          return true;
        } catch {
          return false;
        }
      });
      assert.deepEqual(kept, accepted, `${cpuCount} CPUs, ${perLane} a lane`);
    }
  }
});

test("cpuOverlap finds the bug's lanes on the host's CPUs: 2 to 7 [wr261204-z1.4]", () => {
  assert.deepEqual(
    cpuOverlap(
      [
        [5, 6, 7],
        [2, 3, 4],
      ],
      range(8),
    ),
    [2, 3, 4, 5, 6, 7],
  );
});

test("cpuOverlap of pinning's lanes and its own rest is empty [wr261204-z1.4]", () => {
  const { lanes, rest } = pinning(8, range(32));
  assert.deepEqual(cpuOverlap(lanes, rest), []);
});

test('cpuOverlap lists only the shared CPUs, ascending and each once [wr261204-z1.4]', () => {
  assert.deepEqual(cpuOverlap([[10, 11, 12]], [0, 1, 11]), [11]);
  assert.deepEqual(
    cpuOverlap(
      [
        [9, 3],
        [3, 1, 20],
      ],
      [9, 3, 1, 1, 0],
    ),
    [1, 3, 9],
  );
});

test('cpuOverlap of no lanes or no host CPUs is empty [wr261204-z1.4]', () => {
  assert.deepEqual(cpuOverlap([], range(8)), []);
  assert.deepEqual(cpuOverlap([[5, 6, 7]], []), []);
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

// ---------- the lane's database ----------

const RUN_ID = '2026-12-18T01-00-00Z-night';
const laneDatabase = (...args) => planModule.laneDatabase(...args);

test("laneDatabase names the lane's database from the run id's hash and the lane [wr261204-z1c.3]", () => {
  const hash12 = planHash([RUN_ID]).slice(0, 12);
  assert.equal(laneDatabase(RUN_ID, 0), `mrexp-${hash12}-l0`);
  assert.equal(laneDatabase(RUN_ID, 7), `mrexp-${hash12}-l7`);
});

test('laneDatabase is the same for the same run and lane and differs by lane and by run [wr261204-z1c.3]', () => {
  assert.equal(laneDatabase(RUN_ID, 3), laneDatabase(RUN_ID, 3));
  assert.notEqual(laneDatabase(RUN_ID, 3), laneDatabase(RUN_ID, 4));
  assert.notEqual(laneDatabase(RUN_ID, 3), laneDatabase(`${RUN_ID}-2`, 3));
});

test("laneDatabase's names keep SpacetimeDB's database-name rule for lanes 0 to 15 [wr261204-z1c.3]", () => {
  for (let lane = 0; lane <= 15; lane += 1) {
    assert.match(laneDatabase(RUN_ID, lane), /^[a-z0-9]+(-[a-z0-9]+)*$/, String(lane));
  }
});

test('laneDatabase takes no cell: a third argument leaves the name as it was [wr261204-z1c.3]', () => {
  assert.equal(laneDatabase(RUN_ID, 2, 'night:press:O:P95'), laneDatabase(RUN_ID, 2));
});

test('laneDatabase throws unless the lane is an integer of 0 or more [wr261204-z1c.3]', () => {
  for (const lane of [-1, 1.5, '0']) {
    assert.throws(() => laneDatabase(RUN_ID, lane), Error, String(lane));
  }
  assert.equal(typeof laneDatabase(RUN_ID, 0), 'string');
});

// ---------- the night's length ----------

/** The press, turn, stall and switch groups without their arms, each run on the one variant P95. */
const onP95 = () => firstGroups().map(({ arms: _arms, ...g }) => ({ ...g, variants: ['P95'] }));

test("wr261204-y4.2: projectMinutes of the night's press, turn, stall and switch groups on one variant is 640.667 lane-minutes, part by part", () => {
  const groups = onP95();
  near(projectMinutes(groups, 1, TIMINGS), 640.667, 0.01, 'night');
  near(projectMinutes(byRowKey(groups, 'press'), 1, TIMINGS), 58, 0.01, 'press');
  near(projectMinutes(byRowKey(groups, 'turn'), 1, TIMINGS), 358, 0.01, 'turn');
  near(projectMinutes(stallGroups(groups), 1, TIMINGS), 190, 0.01, 'stall');
  near(projectMinutes(byRowKey(groups, 'switch'), 1, TIMINGS), 34.667, 0.01, 'switch');
  near(projectMinutes(groups, 4, TIMINGS), projectMinutes(groups, 1, TIMINGS) / 4, 1e-9, '4 lanes');
});

test("projectMinutes of the night's press, turn, stall and switch groups on the one build is 640.667 lane-minutes, a quarter of that on 4 lanes [wr261204-y10.1]", () => {
  const groups = firstGroups();
  near(projectMinutes(groups, 1, TIMINGS), 640.667, 0.01, 'night');
  near(projectMinutes(groups, 4, TIMINGS), 640.667 / 4, 0.01, '4 lanes');
});

test('projectMinutes counts each group once, whatever its arms or variants [wr261204-y10.1]', () => {
  const base = { ...stallGroups(nightGroups())[0], walks: 10 };
  const once = (10 * 10.5 + 90) / 60;
  near(
    projectMinutes([{ ...base, arms: [...OLD_ARMS], variants: ['P95'] }], 1, TIMINGS),
    once,
    1e-9,
    'three arms',
  );
  near(
    projectMinutes([{ ...base, arms: ['O', 'W1'], variants: ['P75', 'P90', 'P95'] }], 1, TIMINGS),
    once,
    1e-9,
    'two arms',
  );
  const { arms: _arms, ...noArms } = base;
  near(
    projectMinutes([{ ...noArms, variants: ['P75', 'P90', 'P95'] }], 1, TIMINGS),
    once,
    1e-9,
    'no arms',
  );
});

// The runner's night: the 90 non-solo groups' cell seconds and the 4 crowd groups', each once.
const NIGHT_LANE_SECONDS =
  12 * (50 * 5.5 + 25) + // press
  12 * (200 * 7 + 25) + // turn
  10 * (100 * 8.5 + 25) + // stall
  8 * (20 * 7 + 25) + // switch
  6 * (50 * 5.5 + 25) + // x2.3
  6 * (200 * 6 + 25) + // tap
  12 * (200 * 10 + 25) + // door-walk
  12 * (64 * 12 + 25) + // door
  12 * (56 * 25 + 25); // encounter
const NIGHT_SOLO_SECONDS = 4 * (20 * 6 + 25);

test("projectMinutes of the one-build night is 1513.93 lane-minutes and the crowd's 9.67 minutes, at the runner's timings [wr261204-y10.1]", () => {
  assert.equal(NIGHT_LANE_SECONDS, 90836);
  assert.equal(NIGHT_SOLO_SECONDS, 580);
  const groups = nightGroups();
  const rest = groups.filter((g) => g.solo !== true);
  assert.equal(rest.length, 90);
  near(projectMinutes(rest, 1, RUN_TIMINGS), 1513.9333, 1e-3, 'lane-minutes');
  near(projectMinutes(rest, 1, RUN_TIMINGS), 4541.8 / 3, 1e-6, 'a third of the three-arm plan');
  for (const lanes of [1, 3, 8]) {
    const crowd = byPart(groups, 'crowd');
    near(projectMinutes(crowd, lanes, RUN_TIMINGS), 9.6667, 1e-3, `crowd at ${lanes}`);
    near(
      projectMinutes(groups, lanes, RUN_TIMINGS),
      NIGHT_LANE_SECONDS / 60 / lanes + NIGHT_SOLO_SECONDS / 60,
      1e-6,
      `night at ${lanes}`,
    );
  }
});

test("projectMinutes of an older manifest's groups through planOf is the one-build night's [wr261204-y10.1]", () => {
  const old = nightGroups().map((g) => ({ ...g, arms: [...OLD_ARMS] }));
  near(
    projectMinutes(planModule.planOf(old), 4, RUN_TIMINGS),
    NIGHT_LANE_SECONDS / 60 / 4 + NIGHT_SOLO_SECONDS / 60,
    1e-6,
  );
});

test('projectMinutes still throws for a night group without a walk time [wr261204-y10.1]', () => {
  const { encounter: _encounter, ...noEncounter } = RUN_TIMINGS.walkS;
  assert.throws(
    () => projectMinutes(nightGroups(), 1, { ...RUN_TIMINGS, walkS: noEncounter }),
    (err) => err instanceof Error && err.message.includes('encounter'),
  );
});

test('projectMinutes times a stall group by the stall walk, whatever its protocol, and a group of two variants once [wr261204-y10.1]', () => {
  const mix = { ...variantGroup(0), walks: 10, variants: ['P75', 'P95'] };
  near(projectMinutes([mix], 1, TIMINGS), (10 * 5 + 90) / 60, 1e-9, 'mix');
  const stall = { ...stallGroups(onP95())[0], walks: 10 };
  assert.equal(stall.protocol, 'turn');
  near(projectMinutes([stall], 1, TIMINGS), (10 * 10.5 + 90) / 60, 1e-9, 'stall');
});

/** An Error whose message names `word`. */
const naming = (word) => (err) => err instanceof Error && err.message.includes(word);
const BAD_WALK_SECONDS = [undefined, 0, -4, Number.NaN, Number.POSITIVE_INFINITY, null];

test('projectMinutes throws naming the protocol when walkS has no finite positive entry for it, and times the group once when it has [wr261204-y10.1]', () => {
  const doorWalk = byPart(nightGroups(), 'door-walk')[0];
  assert.equal(doorWalk.protocol, 'door-walk');
  for (const bad of BAD_WALK_SECONDS) {
    const timings = { ...TIMINGS, walkS: { ...TIMINGS.walkS, 'door-walk': bad } };
    assert.throws(() => projectMinutes([doorWalk], 1, timings), naming('door-walk'), String(bad));
  }
  // y10.1: the group counts once.
  const good = { ...TIMINGS, walkS: { ...TIMINGS.walkS, 'door-walk': 6 } };
  near(projectMinutes([doorWalk], 1, good), (200 * 6 + 90) / 60, 1e-9, 'door-walk at 6 s');
  near(
    projectMinutes([doorWalk], 1, { ...TIMINGS, walkS: { 'door-walk': 0.001 } }),
    (200 * 0.001 + 90) / 60,
    1e-9,
    'door-walk at 0.001 s',
  );
});

test('projectMinutes throws naming the stall key for a stall group without a stall walk time [wr261204-z1c.1]', () => {
  const stall = stallGroups(nightGroups())[0];
  const { stall: _stall, ...noStall } = TIMINGS.walkS;
  assert.throws(() => projectMinutes([stall], 1, { ...TIMINGS, walkS: noStall }), naming('stall'));
  // The group's own protocol has a time; the stall key decides.
  assert.equal(stall.protocol, 'turn');
  assert.ok(Number.isFinite(noStall.turn));
  assert.ok(Number.isFinite(projectMinutes([stall], 1, TIMINGS)));
});

test("projectMinutes throws for the night's groups on timings without the new parts' protocols [wr261204-y10.1]", () => {
  assert.throws(() => projectMinutes(nightGroups(), 1, TIMINGS), Error);
  // The first 42 groups have every time they need (y10.1: each group once).
  near(projectMinutes(firstGroups(), 1, TIMINGS), 640.667, 0.01, 'first 42');
});

test('cellDeadlineMs throws naming the protocol when walkS has no finite positive entry for it [wr261204-z1c.1]', () => {
  const cells = nightCells(nightGroups());
  for (const protocol of ['door-walk', 'door', 'encounter', 'tap', 'turn-tap']) {
    const cell = cells.find((c) => c.protocol === protocol && !c.stall);
    assert.ok(cell, protocol);
    assert.throws(() => cellDeadlineMs(cell, TIMINGS), naming(protocol), protocol);
    for (const bad of BAD_WALK_SECONDS) {
      const timings = { ...TIMINGS, walkS: { ...TIMINGS.walkS, [protocol]: bad } };
      assert.throws(() => cellDeadlineMs(cell, timings), naming(protocol), `${protocol} ${bad}`);
    }
    const timings = { ...TIMINGS, walkS: { ...TIMINGS.walkS, [protocol]: 2 } };
    assert.equal(cellDeadlineMs(cell, timings), 2 * (cell.walks * 2 + 90) * 1000, protocol);
  }
});

test('cellDeadlineMs throws naming the stall key for a stall cell without a stall walk time [wr261204-z1c.1]', () => {
  const cell = nightCells(nightGroups()).find((c) => c.row_key.startsWith('stall:'));
  const { stall: _stall, ...noStall } = TIMINGS.walkS;
  assert.throws(() => cellDeadlineMs(cell, { ...TIMINGS, walkS: noStall }), naming('stall'));
  assert.equal(cellDeadlineMs(cell, TIMINGS), 2280000);
});

// ---------- the crowd: solo cells, their slots and the night's length (z1d.3) ----------

const crowdGroups = () => byPart(nightGroups(), 'crowd');
const CROWD_ROWS = ['crowd:1', 'crowd:3'];
const isCrowd = (c) => c.part === 'crowd';

test('nightGroups() has the crowd rows crowd:1 and crowd:3 on the local link at 60 and 30 Hz [wr261204-z1d.3]', () => {
  const crowd = crowdGroups();
  assert.equal(crowd.length, 4);
  assert.deepEqual(
    new Set(crowd.map((g) => `${g.row_key}|${g.link}|${g.rateHz}`)),
    new Set(CROWD_ROWS.flatMap((row) => [60, 30].map((rate) => `${row}|local|${rate}`))),
  );
});

test('each crowd group is a solo night group on the crowd protocol, 20 walks, no arms, its jittery count in its row; no other group is solo [wr261204-y10.1]', () => {
  const groups = nightGroups();
  const crowd = byPart(groups, 'crowd');
  assert.equal(crowd.length, 4);
  for (const g of groups.filter((x) => x.part !== 'crowd')) assert.notEqual(g.solo, true, g.id);
  for (const g of crowd) {
    assert.equal(g.stage, 'night', g.id);
    assert.equal(g.protocol, 'crowd', g.id);
    assert.equal(g.solo, true, g.id);
    assert.equal(g.walks, 20, g.id);
    assert.equal(Object.hasOwn(g, 'arms'), false, g.id);
    assert.deepEqual(g.variants, ['P95'], g.id);
    assert.ok([1, 3].includes(g.jittery), `${g.id}: jittery ${g.jittery}`);
    assert.equal(g.row_key, `crowd:${g.jittery}`, g.id);
    assert.equal(g.stall, null, g.id);
    assert.equal(g.switchAfterJoin, false, g.id);
    assert.equal(g.kinds, undefined, g.id);
  }
});

test('nightCells gives the crowd 4 solo cells, its two rows at 60 and 30 Hz [wr261204-y10.1]', () => {
  const crowd = nightCells(nightGroups()).filter(isCrowd);
  assert.equal(crowd.length, 4);
  assert.deepEqual(
    new Set(crowd.map((c) => `${c.row_key}|${c.link}|${c.rateHz}`)),
    new Set(CROWD_ROWS.flatMap((row) => [60, 30].map((rate) => `${row}|local|${rate}`))),
  );
  for (const c of crowd) assert.equal(c.solo, true, c.cellId);
});

test("the night's scheduled cells hold the crowd's two rows at 60 and 30 Hz on the local link [wr261204-z1d.3]", () => {
  const crowd = scheduledCells(nightGroups()).filter((c) => c.row_key.startsWith('crowd:'));
  assert.deepEqual(
    new Set(crowd.map((c) => `${c.row_key}|${c.link}|${c.rate_hz}`)),
    new Set(CROWD_ROWS.flatMap((row) => [60, 30].map((rate) => `${row}|local|${rate}`))),
  );
  assert.equal(crowd.length, 4);
});

/** Three solo cells, in the order a, b, c, set among 12 non-solo cells after the fifth. */
const SOLO_NAMES = ['a', 'b', 'c'];
const soloCells = () =>
  SOLO_NAMES.map((name) => ({ ...variantGroup(99), solo: true, cellId: `solo.${name}` }));
const withSolos = () => {
  const plain = variantCells(manyGroups(4));
  return { plain, cells: [...plain.slice(0, 5), ...soloCells(), ...plain.slice(5)] };
};
const ids = (slot) => slot.map((c) => c.cellId);

test('slots gives each solo cell a slot of its own, in lane 0, and places every cell once [wr261204-z1d.3]', () => {
  const { cells } = withSolos();
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const got = slots(cells, lanes);
    for (const slot of got) {
      if (slot.some((c) => c.solo)) {
        assert.equal(slot.length, 1, `lanes ${lanes}: ${ids(slot)}`);
        assert.equal(slot[0].lane, 0, `lanes ${lanes}: ${ids(slot)}`);
      }
    }
    assert.equal(got.filter((s) => s.some((c) => c.solo)).length, 3, `lanes ${lanes}`);
    const placed = got.flat().map((c) => c.cellId);
    assert.deepEqual([...placed].sort(), ids(cells).sort(), `lanes ${lanes}`);
  }
});

test('slots packs the non-solo cells as it would without the solo cells [wr261204-z1d.3]', () => {
  const { plain, cells } = withSolos();
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const got = slots(cells, lanes).filter((s) => !s.some((c) => c.solo));
    const want = slots(plain, lanes);
    assert.deepEqual(got.map(ids), want.map(ids), `lanes ${lanes}`);
    assert.deepEqual(
      got.map((s) => s.map((c) => c.lane)),
      want.map((s) => s.map((c) => c.lane)),
      `lanes ${lanes}`,
    );
  }
});

test('slots runs the solo cells one after another in their order [wr261204-y10.1]', () => {
  const { cells } = withSolos();
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const got = slots(cells, lanes);
    const at = got.flatMap((s, i) => (s.some((c) => c.solo) ? [i] : []));
    assert.deepEqual(at, [at[0], at[0] + 1, at[0] + 2], `lanes ${lanes}`);
    assert.deepEqual(
      at.map((i) => got[i][0].cellId),
      SOLO_NAMES.map((name) => `solo.${name}`),
      `lanes ${lanes}`,
    );
  }
});

test("slots of the night's cells give the 4 crowd cells 4 solo slots, in nightCells' order, one after another [wr261204-y10.1]", () => {
  const cells = nightCells(nightGroups());
  for (const lanes of [2, 4, 8]) {
    const got = slots(cells, lanes);
    assert.deepEqual(
      got
        .flat()
        .map((c) => c.cellId)
        .sort(),
      ids(cells).sort(),
      `lanes ${lanes}`,
    );
    const solo = got.filter((s) => s.some(isCrowd));
    assert.equal(solo.length, 4, `lanes ${lanes}`);
    for (const s of solo) {
      assert.equal(s.length, 1, `lanes ${lanes}: ${ids(s)}`);
      assert.equal(s[0].lane, 0, `lanes ${lanes}: ${ids(s)}`);
    }
    // The crowd cells keep nightCells' order, in consecutive slots (they are the night's last).
    const order = got.flatMap((s, i) => (s.some(isCrowd) ? [[i, s[0].cellId]] : []));
    assert.deepEqual(
      order.map(([, id]) => id),
      ids(cells.filter(isCrowd)),
      `lanes ${lanes}`,
    );
    const at = order.map(([i]) => i);
    assert.deepEqual(at, [at[0], at[0] + 1, at[0] + 2, at[0] + 3], `lanes ${lanes}`);
  }
});

/** Small synthetic timings: a press walk of 4 s, a crowd walk of 12 s, 40 s of setup a cell. */
const CROWD_TIMINGS = { walkS: { press: 4, crowd: 12 }, setupS: 40 };
// A press group once: 50 × 4 + 40 = 240 s; a crowd group once: 20 × 12 + 40 = 280 s.
const PRESS_S = 240;
const CROWD_S = 280;

test('projectMinutes divides the non-solo seconds by the lanes and adds the solo seconds whole, each group once [wr261204-y10.1]', () => {
  const press = byRowKey(nightGroups(), 'press')[0];
  const crowd = crowdGroups()[0];
  for (const lanes of [1, 2, 4, 8]) {
    near(
      projectMinutes([press, crowd], lanes, CROWD_TIMINGS),
      (PRESS_S / lanes + CROWD_S) / 60,
      1e-9,
      `lanes ${lanes}`,
    );
  }
});

test("projectMinutes of the night's four crowd groups is 4 solo cells whatever the lanes [wr261204-y10.1]", () => {
  for (const lanes of [1, 3, 8]) {
    near(projectMinutes(crowdGroups(), lanes, CROWD_TIMINGS), (4 * CROWD_S) / 60, 1e-9, `${lanes}`);
  }
});

test("projectMinutes of the whole night adds the crowd's 4 solo cells to the rest's lane share [wr261204-y10.1]", () => {
  const timings = {
    walkS: {
      press: 4,
      turn: 8.5,
      stall: 10.5,
      'turn-tap': 5,
      tap: 6,
      'door-walk': 10,
      door: 12,
      encounter: 25,
      crowd: 12,
    },
    setupS: 40,
  };
  const groups = nightGroups();
  const rest = groups.filter((g) => g.part !== 'crowd');
  near(
    projectMinutes(groups, 8, timings),
    projectMinutes(rest, 8, timings) + (4 * CROWD_S) / 60,
    1e-6,
  );
});

test('projectMinutes throws naming crowd when walkS has no crowd walk time, and times a crowd group once [wr261204-y10.1]', () => {
  const crowd = crowdGroups()[0];
  assert.throws(
    () => projectMinutes([crowd], 1, { ...CROWD_TIMINGS, walkS: { press: 4 } }),
    naming('crowd'),
  );
  near(projectMinutes([crowd], 1, CROWD_TIMINGS), CROWD_S / 60, 1e-9);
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

/** A breaker history from [lane, state, part, solo] entries: `{ lane, part, state, solo }`. */
const laneHistory = (...xs) =>
  xs.map(([lane, state, part, solo = false]) => ({ lane, part, state, solo }));

test("breaker trips on a lane's last three cells failed or stalled in more than one part, and only that lane [wr261204-y10.1]", () => {
  const h = laneHistory;
  const tripped = h(
    [0, 'failed', 'press'],
    [1, 'done', 'press'],
    [0, 'stalled', 'turn'],
    [1, 'failed', 'turn'],
    [0, 'failed', 'door'],
  );
  assert.equal(breaker(tripped, 0), true);
  assert.equal(breaker(tripped, 1), false);
  assert.equal(
    breaker(
      h([0, 'failed', 'press'], [0, 'done', 'turn'], [0, 'failed', 'door'], [0, 'failed', 'press']),
      0,
    ),
    false,
  );
  assert.equal(breaker(h([0, 'failed', 'press'], [0, 'stalled', 'turn']), 0), false);
  assert.equal(
    breaker(
      h(
        [0, 'failed', 'press'],
        [1, 'failed', 'turn'],
        [0, 'failed', 'door'],
        [1, 'failed', 'press'],
      ),
      0,
    ),
    false,
  );
  assert.equal(breaker([], 0), false);
});

test('breaker does not trip on three failures of one part in a lane [wr261204-y10.1]', () => {
  const h = laneHistory;
  for (const part of ['press', 'turn', 'door-walk', 'encounter']) {
    assert.equal(
      breaker(h([0, 'failed', part], [0, 'stalled', part], [0, 'failed', part]), 0),
      false,
      part,
    );
  }
});

test('breaker trips when a failure of another part follows three of one part [wr261204-y10.1]', () => {
  const h = laneHistory;
  const three = [
    [2, 'failed', 'turn'],
    [2, 'failed', 'turn'],
    [2, 'failed', 'turn'],
  ];
  assert.equal(breaker(h(...three), 2), false);
  assert.equal(breaker(h(...three, [2, 'stalled', 'door']), 2), true);
  assert.equal(breaker(h(...three, [2, 'failed', 'press']), 2), true);
});

test('breaker looks at the parts of only the last three ended cells of the lane [wr261204-y10.1]', () => {
  const h = laneHistory;
  // An older failure of another part before three of one part leaves the last three one part.
  assert.equal(
    breaker(
      h(
        [0, 'failed', 'door'],
        [0, 'failed', 'press'],
        [0, 'failed', 'press'],
        [0, 'failed', 'press'],
      ),
      0,
    ),
    false,
  );
  // An older done before three failures of three parts does not count.
  assert.equal(
    breaker(
      h([0, 'done', 'press'], [0, 'failed', 'press'], [0, 'failed', 'turn'], [0, 'failed', 'door']),
      0,
    ),
    true,
  );
});

test('breaker trips on three failures of three parts and of two parts [wr261204-y10.1]', () => {
  const h = laneHistory;
  assert.equal(
    breaker(h([1, 'failed', 'press'], [1, 'failed', 'turn'], [1, 'failed', 'door']), 1),
    true,
  );
  assert.equal(
    breaker(h([1, 'failed', 'press'], [1, 'stalled', 'press'], [1, 'failed', 'turn']), 1),
    true,
  );
  assert.equal(
    breaker(h([1, 'stalled', 'door'], [1, 'failed', 'press'], [1, 'failed', 'press']), 1),
    true,
  );
  assert.equal(
    breaker(h([1, 'failed', 'turn'], [1, 'failed', 'door'], [1, 'failed', 'turn']), 1),
    true,
  );
});

test('breaker does not trip with a done among the last three, mixed parts or not [wr261204-y10.1]', () => {
  const h = laneHistory;
  for (const at of [0, 1, 2]) {
    const entries = [
      [0, 'failed', 'press'],
      [0, 'failed', 'turn'],
      [0, 'failed', 'door'],
    ];
    entries[at] = [0, 'done', entries[at][2]];
    assert.equal(breaker(h(...entries), 0), false, `done at ${at}`);
  }
});

test('breaker does not trip on fewer than three entries of the lane [wr261204-y10.1]', () => {
  const h = laneHistory;
  assert.equal(breaker(h([3, 'failed', 'press'], [3, 'failed', 'turn']), 3), false);
  assert.equal(breaker(h([3, 'failed', 'press']), 3), false);
  assert.equal(breaker([], 3), false);
});

test("breaker never counts another lane's entries or parts [wr261204-y10.1]", () => {
  const h = laneHistory;
  // Lane 0 failed three times on press; lane 1's failures of other parts sit between them.
  const onePartHere = h(
    [0, 'failed', 'press'],
    [1, 'failed', 'turn'],
    [0, 'failed', 'press'],
    [1, 'failed', 'door'],
    [0, 'failed', 'press'],
  );
  assert.equal(breaker(onePartHere, 0), false);
  assert.equal(breaker(onePartHere, 1), false);
  // Lane 1's failures of three parts trip lane 1 and not lane 0, whose last cell is done.
  const otherLaneFails = h(
    [1, 'failed', 'press'],
    [0, 'failed', 'press'],
    [1, 'failed', 'turn'],
    [0, 'failed', 'turn'],
    [1, 'failed', 'door'],
    [0, 'done', 'door'],
  );
  assert.equal(breaker(otherLaneFails, 1), true);
  assert.equal(breaker(otherLaneFails, 0), false);
});

test('breaker reads no arm: entries of one part trip nothing whatever arm they carry [wr261204-y10.1]', () => {
  const armed = [
    { lane: 0, part: 'press', state: 'failed', solo: false, arm: 'O' },
    { lane: 0, part: 'press', state: 'failed', solo: false, arm: 'W1' },
    { lane: 0, part: 'press', state: 'failed', solo: false, arm: 'W2' },
  ];
  assert.equal(breaker(armed, 0), false);
  // The control: the same entries of two parts trip it.
  assert.equal(breaker([...armed.slice(0, 2), { ...armed[2], part: 'turn' }], 0), true);
});

test("a solo cell's failures do not trip the breaker of the lane it ran in [wr261204-y10.1]", () => {
  const h = laneHistory;
  assert.equal(
    breaker(
      h([0, 'failed', 'crowd', true], [0, 'failed', 'press', true], [0, 'failed', 'turn', true]),
      0,
    ),
    false,
  );
  // The same three failures of lane cells trip it.
  assert.equal(
    breaker(h([0, 'failed', 'crowd'], [0, 'failed', 'press'], [0, 'failed', 'turn']), 0),
    true,
  );
});

test("a solo cell's end is left out of the lane's last three, done or failed [wr261204-y10.1]", () => {
  const h = laneHistory;
  // A solo done between lane failures does not break the run of three.
  assert.equal(
    breaker(
      h(
        [0, 'failed', 'press'],
        [0, 'failed', 'turn'],
        [0, 'done', 'crowd', true],
        [0, 'failed', 'door'],
      ),
      0,
    ),
    true,
  );
  // A solo failure does not make two lane failures three.
  assert.equal(
    breaker(h([0, 'failed', 'press'], [0, 'failed', 'turn'], [0, 'failed', 'crowd', true]), 0),
    false,
  );
});

test('a stopped lane refuses its lane cells but not a solo cell placed in it [wr261204-z1d.3]', () => {
  const crowd = slots(nightCells(nightGroups()), 2)
    .flat()
    .find((c) => c.solo === true);
  const laneCell = slots(nightCells(nightGroups()), 2)
    .flat()
    .find((c) => c.solo !== true && c.lane === crowd.lane);
  const stopped = new Set([crowd.lane]);
  assert.equal(planModule.laneStopRefuses(crowd, stopped), false);
  assert.equal(planModule.laneStopRefuses(laneCell, stopped), true);
  assert.equal(planModule.laneStopRefuses(laneCell, new Set()), false);
});
