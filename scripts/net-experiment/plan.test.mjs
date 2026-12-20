// plan.mjs: the night's three arms, groups and interleaved cells, the lane rotation, pinning, the
// resume point, the calibration's lane choice and the runner's watchdog figures.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CROWD_HONEST } from './crowd.mjs';
import * as planModule from './plan.mjs';
import {
  ARMS,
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

// ---------- the arms ----------

test('ARMS is frozen and lists O on head off, W1 on db32b1a7 on, W2 on head on [wr261204-z1b.1]', () => {
  assert.ok(Object.isFrozen(ARMS));
  assert.deepEqual(ARMS, ARM_LIST);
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

test('every new group is a night group with no stall, no switch, the three arms and P95 [wr261204-z1c.1]', () => {
  const groups = nightGroups().filter((g) => NEW_PARTS.includes(g.part));
  assert.equal(groups.length, 48);
  for (const g of groups) {
    assert.equal(g.stage, 'night', g.id);
    assert.equal(g.stall, null, g.id);
    assert.equal(g.switchAfterJoin, false, g.id);
    assert.deepEqual(g.arms, ['O', 'W1', 'W2'], g.id);
    assert.deepEqual(g.variants, ['P95'], g.id);
  }
});

test("the night's cells walk 28,740 walks, 16,020 of them in the new groups [wr261204-z1c.1]", () => {
  const cells = nightCells(nightGroups());
  const walks = (cs) => cs.reduce((n, c) => n + c.walks, 0);
  // 28,500 before z1d, plus 12 crowd cells of 20 walks.
  assert.equal(walks(cells), 28740);
  assert.equal(walks(cells.filter((c) => NEW_PARTS.includes(c.part))), 16020);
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

test('nightCells(nightGroups()) is 282 cells with unique ids [wr261204-z1b.1]', () => {
  const cells = nightCells(nightGroups());
  assert.equal(cells.length, 282);
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 282);
});

test("a night cell id is safe characters, its group's id, a dot and its arm [wr261204-z1b.1]", () => {
  const groups = nightGroups();
  const cells = nightCells(groups);
  assert.equal(cells.length, 282);
  assert.equal(new Set(cells.map((c) => c.cellId)).size, 282);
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
  assert.equal(new Set(groups.map((g) => g.id)).size, 94);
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
    // A door or encounter group has no single row_key: its part names its rows.
    const mine = cells
      .filter((c) => c.arm === arm)
      .map((c) => `${c.row_key ?? c.part}|${c.link}|${c.rateHz}`);
    assert.equal(mine.length, 94, arm);
    assert.equal(new Set(mine).size, 94, arm);
  }
});

/** Every night cell appears once in the slots, and every slot's arm counts differ by at most 1. */
function assertArmBalanced(lanes) {
  const cells = nightCells(nightGroups());
  const got = slots(cells, lanes);
  const placed = got.flat().map((c) => c.cellId);
  assert.equal(placed.length, 282, `lanes ${lanes}`);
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

/** The night's crowd cell of `jittery` jittery walkers at 60 Hz in arm `arm`. */
const crowdCellOf = (jittery, arm = 'W2') =>
  nightCells(nightGroups()).find(
    (c) => c.part === 'crowd' && c.jittery === jittery && c.rateHz === 60 && c.arm === arm,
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

test("a crowd walk's warm-up rows and another cell's rows do not make it done [wr261204-z1d.1]", () => {
  const cell = crowdCellOf(1);
  const other = crowdCellOf(1, 'O');
  const names = walkerNames(CROWD_HONEST - 1);
  const rows = [
    ...walkRows(cell.cellId, 0, names, { warmup: true }),
    ...walkRows(other.cellId, 1, names),
    ...walkRows(cell.cellId, 2, names),
  ];
  assert.deepEqual(doneSet(cell, rows), new Set([2]));
});

test("a walk of a cell that is not a crowd's counts as done with one counted row [wr261204-z1d.1]", () => {
  const cell = nightCells(nightGroups()).find((c) => c.part === 'press' && c.arm === 'W2');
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

test("projectMinutes of the night's press, turn, stall and switch groups on their three arms is 1922 lane-minutes, a quarter of that on 4 lanes [wr261204-z1b.1]", () => {
  const groups = firstGroups();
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

/** An Error whose message names `word`. */
const naming = (word) => (err) => err instanceof Error && err.message.includes(word);
const BAD_WALK_SECONDS = [undefined, 0, -4, Number.NaN, Number.POSITIVE_INFINITY, null];

test('projectMinutes throws naming the protocol when walkS has no finite positive entry for it [wr261204-z1c.1]', () => {
  const doorWalk = byPart(nightGroups(), 'door-walk')[0];
  assert.equal(doorWalk.protocol, 'door-walk');
  for (const bad of BAD_WALK_SECONDS) {
    const timings = { ...TIMINGS, walkS: { ...TIMINGS.walkS, 'door-walk': bad } };
    assert.throws(() => projectMinutes([doorWalk], 1, timings), naming('door-walk'), String(bad));
  }
  const good = { ...TIMINGS, walkS: { ...TIMINGS.walkS, 'door-walk': 6 } };
  near(projectMinutes([doorWalk], 1, good), (3 * (200 * 6 + 90)) / 60, 1e-9, 'door-walk at 6 s');
  near(
    projectMinutes([doorWalk], 1, { ...TIMINGS, walkS: { 'door-walk': 0.001 } }),
    (3 * (200 * 0.001 + 90)) / 60,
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

test("projectMinutes throws for the night's groups on timings without the new parts' protocols [wr261204-z1c.1]", () => {
  assert.throws(() => projectMinutes(nightGroups(), 1, TIMINGS), Error);
  // The first 42 groups have every time they need.
  near(projectMinutes(firstGroups(), 1, TIMINGS), 1922, 0.01, 'first 42');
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

test('each crowd group is a solo night group on the crowd protocol, 20 walks in the three arms, its jittery count in its row; no other group is solo [wr261204-z1d.3]', () => {
  const groups = nightGroups();
  const crowd = byPart(groups, 'crowd');
  assert.equal(crowd.length, 4);
  for (const g of groups.filter((x) => x.part !== 'crowd')) assert.notEqual(g.solo, true, g.id);
  for (const g of crowd) {
    assert.equal(g.stage, 'night', g.id);
    assert.equal(g.protocol, 'crowd', g.id);
    assert.equal(g.solo, true, g.id);
    assert.equal(g.walks, 20, g.id);
    assert.deepEqual(g.arms, ARM_NAMES, g.id);
    assert.deepEqual(g.variants, ['P95'], g.id);
    assert.ok([1, 3].includes(g.jittery), `${g.id}: jittery ${g.jittery}`);
    assert.equal(g.row_key, `crowd:${g.jittery}`, g.id);
    assert.equal(g.stall, null, g.id);
    assert.equal(g.switchAfterJoin, false, g.id);
    assert.equal(g.kinds, undefined, g.id);
  }
});

test('nightCells gives the crowd 12 solo cells, its two rows at 60 and 30 Hz in each arm [wr261204-z1d.3]', () => {
  const crowd = nightCells(nightGroups()).filter(isCrowd);
  assert.equal(crowd.length, 12);
  for (const arm of ARM_NAMES) {
    const mine = crowd.filter((c) => c.arm === arm);
    assert.deepEqual(
      new Set(mine.map((c) => `${c.row_key}|${c.link}|${c.rateHz}`)),
      new Set(CROWD_ROWS.flatMap((row) => [60, 30].map((rate) => `${row}|local|${rate}`))),
      arm,
    );
  }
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

/** Three solo cells, one per arm in ARMS order, set among 12 non-solo cells after the fifth. */
const soloCells = () =>
  ARM_NAMES.map((arm) => ({ ...variantGroup(99), solo: true, arm, cellId: `solo.${arm}` }));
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

test('slots runs the solo cells one after another in their arms order [wr261204-z1d.3]', () => {
  const { cells } = withSolos();
  for (let lanes = 1; lanes <= 8; lanes += 1) {
    const got = slots(cells, lanes);
    const at = got.flatMap((s, i) => (s.some((c) => c.solo) ? [i] : []));
    assert.deepEqual(at, [at[0], at[0] + 1, at[0] + 2], `lanes ${lanes}`);
    assert.deepEqual(
      at.map((i) => got[i][0].arm),
      ARM_NAMES,
      `lanes ${lanes}`,
    );
  }
});

test("slots of the night's cells give the 12 crowd cells 12 solo slots, each group's arms one after another [wr261204-z1d.3]", () => {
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
    assert.equal(solo.length, 12, `lanes ${lanes}`);
    for (const s of solo) {
      assert.equal(s.length, 1, `lanes ${lanes}: ${ids(s)}`);
      assert.equal(s[0].lane, 0, `lanes ${lanes}: ${ids(s)}`);
    }
    // The crowd cells keep nightCells' order: each group's O, W1 and W2 in consecutive slots.
    const order = got.flatMap((s, i) => (s.some(isCrowd) ? [[i, s[0].cellId]] : []));
    assert.deepEqual(
      order.map(([, id]) => id),
      ids(cells.filter(isCrowd)),
      `lanes ${lanes}`,
    );
    for (let g = 0; g < 4; g += 1) {
      const [a, b, c] = order.slice(3 * g, 3 * g + 3).map(([i]) => i);
      assert.deepEqual([b - a, c - b], [1, 1], `lanes ${lanes} crowd group ${g}`);
    }
  }
});

/** Small synthetic timings: a press walk of 4 s, a crowd walk of 12 s, 40 s of setup a cell. */
const CROWD_TIMINGS = { walkS: { press: 4, crowd: 12 }, setupS: 40 };
// A press group: 3 arms × (50 × 4 + 40) = 720 s; a crowd group: 3 arms × (20 × 12 + 40) = 840 s.
const PRESS_S = 720;
const CROWD_S = 840;

test('projectMinutes divides the non-solo seconds by the lanes and adds the solo seconds whole [wr261204-z1d.3]', () => {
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

test("projectMinutes of the night's four crowd groups is 12 solo cells whatever the lanes [wr261204-z1d.3]", () => {
  for (const lanes of [1, 3, 8]) {
    near(projectMinutes(crowdGroups(), lanes, CROWD_TIMINGS), (4 * CROWD_S) / 60, 1e-9, `${lanes}`);
  }
});

test("projectMinutes of the whole night adds the crowd's 12 solo cells to the rest's lane share [wr261204-z1d.3]", () => {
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

test('projectMinutes throws naming crowd when walkS has no crowd walk time [wr261204-z1d.3]', () => {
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

/** A breaker history from [lane, state, arm, solo] entries. */
const soloHistory = (...xs) =>
  xs.map(([lane, state, arm, solo = false]) => ({ lane, arm, state, solo }));

test("a solo cell's failures do not trip the breaker of the lane it ran in [wr261204-z1d.3]", () => {
  const h = soloHistory;
  assert.equal(
    breaker(h([0, 'failed', 'O', true], [0, 'failed', 'W1', true], [0, 'failed', 'W2', true]), 0),
    false,
  );
  // The same three failures of lane cells trip it.
  assert.equal(breaker(h([0, 'failed', 'O'], [0, 'failed', 'W1'], [0, 'failed', 'W2']), 0), true);
});

test("a solo cell's end is left out of the lane's last three, done or failed [wr261204-z1d.3]", () => {
  const h = soloHistory;
  // A solo done between lane failures does not break the run of three.
  assert.equal(
    breaker(
      h([0, 'failed', 'O'], [0, 'failed', 'W1'], [0, 'done', 'W2', true], [0, 'failed', 'W2']),
      0,
    ),
    true,
  );
  // A solo failure does not make two lane failures three.
  assert.equal(
    breaker(h([0, 'failed', 'O'], [0, 'failed', 'W1'], [0, 'failed', 'W2', true]), 0),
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
