// replay.mjs: a night's recorded walks rebuilt as B's move events and replayed offline through the
// checkout's own watcher at chosen values (the committed replay excerpt: 27 recorded walks of the
// night 20261220T032515-c3986e99, three of each of nine cells), and the CLI over a run directory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { rescoreRow } from './against.mjs';
import { toWalkRecords } from './records.mjs';
import {
  fidelity,
  frameIntervalMs,
  linkRange,
  NIGHT_VALUES,
  notReplayed,
  parseSets,
  poolScores,
  REPLAY_ROWS,
  rankCandidates,
  rebuildWalk,
  replayWalk,
  TOLERANCES,
  walkChanges,
  walkFeed,
  zoneGrid,
} from './replay.mjs';
import { loadClient } from './replay-client.mjs';
import { loadZoneMap } from './zone-map.mjs';

/**
 * The measures the replay at the night's values does not reproduce inside tolerance, by cell
 * label, in MEASURES order; a cell not listed reproduces every measure. These cells' three walks
 * are drawn within 0.2 tile of B's frames, and a three-walk cell flips a measure on one walk
 * (excess_stand: one walk of three) or on a few compressed moves of 48.
 */
const OUTSIDE = {
  'turn u40-120 30 Hz': ['excess_stand', 'compressed_share'],
  'turn c250 30 Hz': ['compressed_share'],
};

const FIXTURE = JSON.parse(
  readFileSync(new URL('./replay-excerpt.fixture.json', import.meta.url), 'utf8'),
);
const WALKS = FIXTURE.walks;
const CELLS = [
  'press c100 60 Hz',
  'press u40-120 60 Hz',
  'press c250 60 Hz',
  'turn c100 30 Hz',
  'turn u40-120 30 Hz',
  'turn c250 30 Hz',
  'switch c100 30 Hz',
  'switch u40-120 30 Hz',
  'x2.3 c100 60 Hz',
];
const MEASURES = [
  'excess_stand',
  'recoils_3px',
  'overshoot_share',
  'compressed_share',
  'first_px_ms',
];
const NIGHT = Object.freeze({ bufferMs: 20, compress: 0.9 });
const CONSTANT_LINKS = ['c100', 'c250'];

const frameOf = (row) => (row.rate_hz === 30 ? 2000 / 60 : 1000 / 60);
const labelOf = (row) => `${row.row_key} ${row.link} ${row.rate_hz} Hz`;
const cellIndexes = (label) => WALKS.flatMap((w, i) => (labelOf(w.row) === label ? [i] : []));
const inputsOf = (w) => ({
  line: w.line,
  changes: walkChanges(w.ws_before, w.ws),
  link: w.row.link,
  frameMs: frameOf(w.row),
});
const toleranceOf = (name, hz) =>
  name === 'first_px_ms'
    ? hz === 30
      ? 2000 / 60
      : 1000 / 60
    : { excess_stand: 0.01, recoils_3px: 1, overshoot_share: 0.01, compressed_share: 0.01 }[name];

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

/** The five measures of a cell's rows, from the record's walk records and the rows' overshoot. */
function cellMeasures(rows) {
  const records = toWalkRecords(rows);
  const mean = (name) => {
    const values = records
      .map((r) => r.measures[name])
      .filter((m) => m.applies && m.value !== null)
      .map((m) => m.value);
    return values.length === 0 ? null : values.reduce((s, v) => s + v, 0) / values.length;
  };
  const shots = rows.filter((r) => typeof r.overshoot_px === 'number');
  return {
    excess_stand: mean('excess_stand'),
    recoils_3px: mean('recoils_3px'),
    overshoot_share:
      shots.length === 0 ? null : shots.filter((r) => r.overshoot_px > 0).length / shots.length,
    compressed_share: mean('compressed_share'),
    first_px_ms: mean('first_px_ms'),
  };
}

const within = (a, b, tolerance) =>
  (a === null && b === null) || (a !== null && b !== null && Math.abs(b - a) <= tolerance + 1e-9);

// Every excerpt walk rebuilt (placed) and replayed at the night's values once, shared by the tests.
const client = await loadClient();
const zone = zoneGrid(loadZoneMap(1));
const REBUILT = WALKS.map((w) => rebuildWalk({ ...inputsOf(w), client, zone, nightValues: NIGHT }));
const replayAt = (i, values) =>
  replayWalk({
    row: WALKS[i].row,
    line: WALKS[i].line,
    feed: REBUILT[i].feed,
    values,
    client,
    zone,
  });
const REPLAYED = WALKS.map((_, i) => replayAt(i, NIGHT));
const RECORDED = WALKS.map((w) => rescoreRow(w.row, w.line));

const TMP = [];
after(() => {
  for (const dir of TMP) rmSync(dir, { recursive: true, force: true });
});

// ---------- fidelity on the excerpt ----------

for (const label of CELLS) {
  test(`at bufferMs 20 and compress 0.9 the replay reproduces the recorded measures of ${label} within tolerance [wr261204-y12.1]`, () => {
    const idx = cellIndexes(label);
    assert.equal(idx.length, 3);
    for (const i of idx) assert.deepEqual(REBUILT[i].problems, [], `walk ${i} rebuilt`);
    const recorded = idx.map((i) => RECORDED[i]);
    const replayed = idx.map((i) => REPLAYED[i].row);
    const want = cellMeasures(recorded);
    const got = cellMeasures(replayed);
    const hz = WALKS[idx[0]].row.rate_hz;
    const outside = MEASURES.filter((n) => !within(want[n], got[n], toleranceOf(n, hz)));
    const listed = OUTSIDE[label] ?? [];
    assert.deepEqual(
      outside,
      MEASURES.filter((n) => listed.includes(n)),
      `recorded ${JSON.stringify(want)} replayed ${JSON.stringify(got)}`,
    );
    const entries = fidelity(recorded, replayed);
    assert.equal(entries.length, 1);
    const [entry] = entries;
    assert.deepEqual(Object.keys(entry.measures).sort(), [...MEASURES].sort());
    for (const n of MEASURES) assert.equal(entry.measures[n].ok, !outside.includes(n), n);
    assert.equal(entry.ok, outside.length === 0);
  });
}

test('the OUTSIDE table lists 2 of the 9 cells and 3 measures in all, each a known cell and measure [wr261204-y12.1]', () => {
  const labels = Object.keys(OUTSIDE);
  assert.equal(labels.length, 2);
  for (const label of labels) assert.ok(CELLS.includes(label), label);
  const listed = Object.values(OUTSIDE).flat();
  assert.equal(listed.length, 3);
  for (const n of listed) assert.ok(MEASURES.includes(n), n);
});

for (const label of CELLS.filter((l) => CONSTANT_LINKS.includes(l.split(' ')[1]))) {
  test(`every walk of ${label} is rebuilt within a quarter tile of B's recorded frames [wr261204-y12.1]`, () => {
    for (const i of cellIndexes(label)) {
      const { errTiles } = REBUILT[i];
      assert.equal(typeof errTiles, 'number', `walk ${i}`);
      assert.ok(errTiles >= 0 && errTiles < 0.25, `walk ${i}: ${errTiles} tiles`);
    }
  });
}

// ---------- placing ----------

test('with place false every event stays at its model time, the feed is walkFeed`s, and two rebuilds are equal [wr261204-y12.1]', () => {
  const c100 = WALKS.flatMap((w, i) => (w.row.link === 'c100' ? [i] : []));
  assert.ok(c100.length >= 9);
  for (const i of c100) {
    const args = { ...inputsOf(WALKS[i]), client, zone, nightValues: NIGHT, place: false };
    const a = rebuildWalk(args);
    const b = rebuildWalk(args);
    assert.deepEqual(a, b, `walk ${i} deterministic`);
    assert.deepEqual(a.feed, walkFeed(inputsOf(WALKS[i])), `walk ${i}`);
    assert.equal(a.placed.length, a.feed.events.length);
    for (const [k, e] of a.feed.events.entries()) {
      assert.equal(e.t, e.model, `walk ${i} event ${k}`);
      assert.equal(a.placed[k].placedMs, a.placed[k].modelMs, `walk ${i} event ${k}`);
    }
  }
});

test('on a constant link no event is placed more than one frame interval from its model time [wr261204-y12.1]', () => {
  let events = 0;
  for (const [i, w] of WALKS.entries()) {
    if (!CONSTANT_LINKS.includes(w.row.link)) continue;
    for (const p of REBUILT[i].placed) {
      events += 1;
      assert.ok(
        Math.abs(p.placedMs - p.modelMs) <= frameOf(w.row) + 1e-9,
        `walk ${i} seq ${p.seq}: placed ${p.placedMs} model ${p.modelMs}`,
      );
    }
  }
  assert.ok(events > 0);
});

test('every placed event is inside its window, in arrival order, and is the feed`s event at its placed time [wr261204-y12.1]', () => {
  for (const [i, w] of WALKS.entries()) {
    const { feed, placed } = REBUILT[i];
    assert.equal(placed.length, w.line.events.length, `walk ${i}`);
    assert.equal(feed.events.length, w.line.events.length, `walk ${i}`);
    for (const [k, p] of placed.entries()) {
      const e = feed.events[k];
      assert.equal(String(p.seq), w.line.events[k].seq, `walk ${i} event ${k}`);
      assert.equal(p.kind, w.line.events[k].kind, `walk ${i} event ${k}`);
      assert.equal(p.modelMs, e.model, `walk ${i} event ${k}`);
      assert.equal(e.t, p.placedMs, `walk ${i} event ${k}`);
      assert.ok(e.lo <= p.placedMs && p.placedMs <= e.hi, `walk ${i} event ${k} inside its window`);
      if (k > 0) assert.ok(p.placedMs >= placed[k - 1].placedMs, `walk ${i} event ${k} in order`);
    }
  }
});

// ---------- walkFeed: the worked examples ----------

const eventFields = (e) => {
  const { acceptedAtMs, ...rest } = e;
  assert.equal(typeof acceptedAtMs, 'bigint');
  return rest;
};

test('walkFeed rebuilds walk 0 of press c100 60 Hz: walker 4, a Move from (2,7) and a StopReleased on (6,7) [wr261204-y12.1]', () => {
  const w = WALKS[0];
  const feed = walkFeed(inputsOf(w));
  assert.deepEqual(feed.problems, []);
  assert.equal(feed.walker, '4');
  assert.equal(feed.events.length, 2);
  assert.deepEqual(eventFields(feed.events[0].event), {
    entityId: 4n,
    zoneId: 1,
    seq: 35n,
    kind: 'Move',
    dir: 'East',
    prevDir: 'East',
    fromX: 2,
    fromY: 7,
    fromSlotMs: 1797737780478n,
  });
  const stop = eventFields(feed.events[1].event);
  assert.deepEqual(
    [stop.seq, stop.kind, stop.dir, stop.fromX, stop.fromY, stop.fromSlotMs],
    [38n, 'StopReleased', 'East', 6, 7, 1797737781278n],
  );
  const keydown = 1797737780373.1;
  const lag = feed.events[0].model - keydown;
  assert.ok(lag >= 150 && lag <= 260, `the Move arrives ${lag} ms after the keydown`);
  for (const e of feed.events) assert.equal(e.t, e.model);
});

test('walkFeed gives walk 0 of press c100 60 Hz every change of the walker as a row, facing East from the keydown on [wr261204-y12.1]', () => {
  const w = WALKS[0];
  const changes = walkChanges(w.ws_before, w.ws);
  const feed = walkFeed(inputsOf(w));
  const own = changes.filter((c) => c.id === '4');
  assert.deepEqual(
    feed.rows.map((r) => r.change),
    own,
  );
  for (const r of feed.rows) assert.equal(r.t, r.change.recv);
  const fromKey = feed.rows.filter((r) => r.t >= w.line.fired[0].t);
  assert.ok(fromKey.length >= 5);
  for (const r of fromKey) assert.equal(r.facing, 'East', `row at ${r.t}`);
});

test('walkFeed rebuilds walk 0 of turn c100 30 Hz: a Move East, a Turn North on (18,7), a Move North and a stop on (18,3) [wr261204-y12.1]', () => {
  const w = WALKS[9];
  assert.equal(labelOf(w.row), 'turn c100 30 Hz');
  const feed = walkFeed(inputsOf(w));
  assert.deepEqual(feed.problems, []);
  const got = feed.events.map((e) => eventFields(e.event));
  for (const e of got) assert.deepEqual([e.entityId, e.zoneId], [4n, 1]);
  assert.deepEqual(
    got.map((e) => [e.seq, e.kind, e.dir, e.fromX, e.fromY, e.fromSlotMs]),
    [
      [99n, 'Move', 'East', 2, 7, 1797742819755n],
      [115n, 'Turn', 'North', 18, 7, 1797742822955n],
      [116n, 'Move', 'North', 18, 7, 1797742823119n],
      [119n, 'StopReleased', 'North', 18, 3, 1797742823919n],
    ],
  );
  assert.deepEqual(
    got.slice(0, 3).map((e) => e.prevDir),
    ['East', 'East', 'North'],
  );
});

test('walkFeed faces walk 0 of turn c100 30 Hz East up to the Idle row on (18,7) and North from it [wr261204-y12.1]', () => {
  const w = WALKS[9];
  const feed = walkFeed(inputsOf(w));
  const fromKey = feed.rows.filter((r) => r.t >= w.line.fired[0].t);
  const turnAt = fromKey.findIndex(
    (r) =>
      r.change.x === 18 &&
      r.change.y === 7 &&
      r.change.action === 'Idle' &&
      r.change.slot === 1797742822955,
  );
  assert.ok(turnAt > 0, 'the Idle row on (18,7)');
  const walking17 = fromKey.findIndex(
    (r) => r.change.x === 17 && r.change.y === 7 && r.change.action === 'Walking',
  );
  assert.ok(walking17 >= 0 && walking17 < turnAt);
  for (const r of fromKey.slice(0, turnAt)) assert.equal(r.facing, 'East', `row at ${r.t}`);
  for (const r of fromKey.slice(turnAt)) assert.equal(r.facing, 'North', `row at ${r.t}`);
});

test('walkFeed rebuilds walk 0 of x2.3 c100 60 Hz: a Turn East from West, a Move East and a stop on (3,7) [wr261204-y12.1]', () => {
  const w = WALKS[24];
  assert.equal(labelOf(w.row), 'x2.3 c100 60 Hz');
  const feed = walkFeed(inputsOf(w));
  assert.deepEqual(feed.problems, []);
  const [turn, move, stop] = feed.events.map((e) => eventFields(e.event));
  assert.equal(feed.events.length, 3);
  assert.deepEqual(
    [turn.seq, turn.kind, turn.dir, turn.prevDir, turn.fromX, turn.fromY],
    [15n, 'Turn', 'East', 'West', 2, 7],
  );
  assert.deepEqual(move, {
    entityId: 4n,
    zoneId: 1,
    seq: 16n,
    kind: 'Move',
    dir: 'East',
    prevDir: 'East',
    fromX: 2,
    fromY: 7,
    fromSlotMs: 1797762268189n,
  });
  assert.deepEqual(
    [stop.seq, stop.kind, stop.dir, stop.fromX, stop.fromY, stop.fromSlotMs],
    [16n, 'StopReleased', 'East', 3, 7, 1797762268389n],
  );
});

// ---------- walkFeed: the general rules ----------

const DIR_OF = { '1,0': 'East', '-1,0': 'West', '0,1': 'South', '0,-1': 'North' };

/** The tile an event of `line.events[k]` starts from, counted back from the walk's last stop. */
function tileOf(line, k) {
  const events = line.events;
  const last = BigInt(events[events.length - 1].seq);
  const s = BigInt(events[k].seq);
  const turns = events.filter(
    (e) => e.kind === 'Turn' && BigInt(e.seq) > s && BigInt(e.seq) <= last,
  ).length;
  const steps = Number(last - s) - turns;
  const end = line.tiles.length - 1;
  const kind = events[k].kind;
  if (kind === 'Move') return { from: line.tiles[end - steps - 1], into: line.tiles[end - steps] };
  if (kind === 'Turn') return { from: line.tiles[end - steps] };
  return { from: line.tiles[end] };
}

test('every excerpt walk`s events start on the path tile their seq gives, a Move toward the tile it reaches [wr261204-y12.1]', () => {
  for (const [i, w] of WALKS.entries()) {
    const { feed } = REBUILT[i];
    assert.deepEqual(feed.problems, [], `walk ${i}`);
    for (const [k, e] of feed.events.entries()) {
      const { from, into } = tileOf(w.line, k);
      assert.deepEqual([e.event.fromX, e.event.fromY], from, `walk ${i} event ${k}`);
      assert.equal(e.event.kind, w.line.events[k].kind);
      assert.equal(e.event.seq, BigInt(w.line.events[k].seq));
      if (into !== undefined) {
        assert.equal(e.event.dir, DIR_OF[`${into[0] - from[0]},${into[1] - from[1]}`]);
      }
    }
  }
});

test('on a constant link every event`s window holds its model time and is at most two frame intervals wide [wr261204-y12.1]', () => {
  for (const [i, w] of WALKS.entries()) {
    if (!CONSTANT_LINKS.includes(w.row.link)) continue;
    for (const [k, e] of REBUILT[i].feed.events.entries()) {
      assert.ok(e.lo <= e.model && e.model <= e.hi, `walk ${i} event ${k}`);
      assert.ok(e.hi - e.lo <= 2 * frameOf(w.row) + 1e-9, `walk ${i} event ${k}`);
    }
  }
});

test('on the u40-120 link the first keydown`s event is windowed inside the keydown plus the link`s round trip [wr261204-y12.1]', () => {
  let seen = 0;
  for (const [i, w] of WALKS.entries()) {
    if (w.row.link !== 'u40-120' || !['press', 'turn'].includes(w.row.row_key)) continue;
    const key = w.line.fired[0].t;
    // The first event the first keydown caused: its first Move (a set-up Turn may come before it).
    const e = REBUILT[i].feed.events.find((x) => x.event.kind === 'Move');
    assert.ok(e !== undefined, `walk ${i} has a Move`);
    seen += 1;
    assert.ok(e.lo <= e.model && e.model <= e.hi, `walk ${i}`);
    assert.ok(e.lo >= key + 2 * 40 - 1e-9, `walk ${i}: lo ${e.lo - key} ms after the key`);
    assert.ok(
      e.hi <= key + 2 * 120 + 2 * frameOf(w.row) + 1e-9,
      `walk ${i}: hi ${e.hi - key} ms after the key`,
    );
  }
  assert.equal(seen, 6);
});

test('walkFeed rebuilds walk 2 of press u40-120 60 Hz with the set-up Turn East from West on (2,7) accepted before the keydown [wr261204-y12.1]', () => {
  const w = WALKS[5];
  assert.equal(labelOf(w.row), 'press u40-120 60 Hz');
  assert.equal(w.line.walk.startFacing, 'East');
  const feed = walkFeed(inputsOf(w));
  assert.deepEqual(feed.problems, []);
  assert.equal(feed.events.length, 3);
  const key = w.line.fired[0].t;
  const [turnE] = feed.events;
  const [turn, move, stop] = feed.events.map((e) => e.event);
  assert.deepEqual([turn.kind, move.kind, stop.kind], ['Turn', 'Move', 'StopReleased']);
  assert.deepEqual([turn.seq, move.seq, stop.seq], [52n, 53n, 56n]);
  assert.deepEqual([turn.dir, turn.prevDir, turn.fromX, turn.fromY], ['East', 'West', 2, 7]);
  assert.ok(turnE.model < key, `the Turn's model time ${turnE.model - key} ms from the keydown`);
  assert.ok(
    Number(turn.acceptedAtMs) < key,
    `the Turn accepted ${Number(turn.acceptedAtMs) - key} ms from the keydown`,
  );
  const onNext = walkChanges(w.ws_before, w.ws).find(
    (c) => c.id === feed.walker && c.recv >= key && c.x === 3 && c.y === 7,
  );
  assert.ok(onNext !== undefined, 'a row of the walker on (3,7) after the keydown');
  assert.deepEqual(
    [move.dir, move.prevDir, move.fromX, move.fromY, move.fromSlotMs],
    ['East', 'East', 2, 7, BigInt(Math.round(onNext.slot))],
  );
});

test('walk 2 of press u40-120 60 Hz is rebuilt within a quarter tile of B`s recorded frames [wr261204-y12.1]', () => {
  const { errTiles, problems } = REBUILT[5];
  assert.deepEqual(problems, []);
  assert.equal(typeof errTiles, 'number');
  assert.ok(errTiles >= 0 && errTiles < 0.25, `${errTiles} tiles`);
});

// ---------- walkFeed: the walks it does not rebuild ----------

const withEvents = (w, events) => ({ ...inputsOf(w), line: { ...w.line, events } });

test('walkFeed reports a problem for 8 events, the store`s cap, though each is on the path [wr261204-y12.1]', () => {
  const events = [
    { seq: '99', kind: 'Move' },
    { seq: '100', kind: 'Move' },
    { seq: '101', kind: 'Move' },
    { seq: '102', kind: 'Move' },
    { seq: '115', kind: 'Turn' },
    { seq: '116', kind: 'Move' },
    { seq: '117', kind: 'Move' },
    { seq: '119', kind: 'StopReleased' },
  ];
  const feed = walkFeed(withEvents(WALKS[9], events));
  for (const p of feed.problems) assert.equal(typeof p, 'string');
  assert.ok(
    feed.problems.some((p) => p.includes('8 move events')),
    JSON.stringify(feed.problems),
  );
  assert.ok(rebuildWalk({ ...withEvents(WALKS[9], events), client, zone }).problems.length > 0);
});

test('walkFeed reports a problem when the last event is not a stop [wr261204-y12.1]', () => {
  const feed = walkFeed(withEvents(WALKS[0], [{ seq: '35', kind: 'Move' }]));
  assert.ok(feed.problems.length > 0);
});

test('walkFeed reports a problem for an event kind other than Move, Turn and StopReleased [wr261204-y12.1]', () => {
  const feed = walkFeed(
    withEvents(WALKS[0], [
      { seq: '35', kind: 'Move' },
      { seq: '36', kind: 'Bump' },
      { seq: '38', kind: 'StopReleased' },
    ]),
  );
  assert.ok(
    feed.problems.some((p) => p.includes('Bump')),
    JSON.stringify(feed.problems),
  );
});

test('walkFeed reports `no key fired` and no events for a walk with no key fired, and rebuildWalk returns that problem [wr261204-y12.1]', () => {
  const input = { ...inputsOf(WALKS[0]), line: { ...WALKS[0].line, fired: [] } };
  const feed = walkFeed(input);
  assert.deepEqual(feed.problems, ['no key fired']);
  assert.deepEqual(feed.events, []);
  const built = rebuildWalk({ ...input, client, zone, nightValues: NIGHT });
  assert.deepEqual(built.problems, ['no key fired']);
});

test('walkFeed reports a problem for an event whose seq puts it off the path [wr261204-y12.1]', () => {
  const feed = walkFeed(
    withEvents(WALKS[0], [
      { seq: '30', kind: 'Move' },
      { seq: '38', kind: 'StopReleased' },
    ]),
  );
  assert.ok(feed.problems.length > 0);
});

// ---------- walkFeed: another character leaves the zone during the walk ----------

const OTHER_ID = '77';

/**
 * A walk's inputs with another character's insert, update and delete in its changes, each right
 * after one of the walker's changes from the first key on: the first, a middle one and the last.
 */
function withOtherLeaving(w) {
  const input = inputsOf(w);
  const key0 = w.line.fired[0].t;
  const fromKey = input.changes.flatMap((c, i) => (c.recv >= key0 ? [i] : []));
  const anchors = [fromKey[0], fromKey[Math.floor(fromKey.length / 2)], fromKey.at(-1)];
  const kinds = ['insert', 'update', 'delete'];
  const changes = [...input.changes];
  for (let k = anchors.length - 1; k >= 0; k -= 1) {
    const at = input.changes[anchors[k]];
    changes.splice(anchors[k] + 1, 0, {
      ...at,
      kind: kinds[k],
      id: OTHER_ID,
      x: 10 + k,
      y: 3,
      action: 'Idle',
      held: false,
    });
  }
  return { ...input, changes };
}

test('the inputs with another character leaving hold its three changes, ending in a delete, fewer than the walker`s [wr261204-y14]', () => {
  for (const i of [0, 9]) {
    const { changes } = withOtherLeaving(WALKS[i]);
    const other = changes.filter((c) => c.id === OTHER_ID);
    assert.deepEqual(
      other.map((c) => c.kind),
      ['insert', 'update', 'delete'],
      `walk ${i}`,
    );
    const key0 = WALKS[i].line.fired[0].t;
    for (const c of other) assert.ok(c.recv >= key0, `walk ${i}`);
    const walkerFromKey = changes.filter((c) => c.id === '4' && c.recv >= key0).length;
    assert.ok(walkerFromKey > other.length, `walk ${i}`);
  }
});

test('walkFeed of walk 0 of press c100 60 Hz is the same feed when another character leaves the zone during it [wr261204-y14]', () => {
  const w = WALKS[0];
  const feed = walkFeed(withOtherLeaving(w));
  assert.deepEqual(feed, walkFeed(inputsOf(w)));
  assert.equal(feed.walker, '4');
  assert.deepEqual(feed.problems, []);
  assert.ok(feed.rows.every((r) => r.change.id === '4'));
});

test('walkFeed of walk 0 of turn c100 30 Hz is the same feed when another character leaves the zone during it [wr261204-y14]', () => {
  const w = WALKS[9];
  assert.equal(labelOf(w.row), 'turn c100 30 Hz');
  const feed = walkFeed(withOtherLeaving(w));
  assert.deepEqual(feed, walkFeed(inputsOf(w)));
  assert.equal(feed.walker, '4');
  assert.deepEqual(feed.problems, []);
  assert.ok(feed.rows.every((r) => r.change.id === '4'));
});

test('rebuildWalk and replayWalk of walk 0 of press c100 60 Hz draw the same frames when another character leaves the zone [wr261204-y14]', () => {
  const w = WALKS[0];
  const built = rebuildWalk({ ...withOtherLeaving(w), client, zone, nightValues: NIGHT });
  assert.deepEqual(built, REBUILT[0]);
  assert.deepEqual(built.problems, []);
  const replayed = replayWalk({
    row: w.row,
    line: w.line,
    feed: built.feed,
    values: NIGHT,
    client,
    zone,
  });
  assert.deepEqual(replayed, REPLAYED[0]);
  assert.equal(replayed.undrawn, 0);
});

// ---------- walkFeed: a walk whose own events hold a Leave ----------

test('walkFeed does not rebuild a walk whose own events list a Leave after its stop [wr261204-y14]', () => {
  const w = WALKS[0];
  assert.deepEqual(walkFeed(inputsOf(w)).problems, []);
  const stop = w.line.events.at(-1);
  assert.ok(stop.kind.startsWith('Stop'));
  const input = withEvents(w, [...w.line.events, { seq: stop.seq, kind: 'Leave' }]);
  const feed = walkFeed(input);
  assert.ok(feed.problems.includes('a Leave event'), JSON.stringify(feed.problems));
  const built = rebuildWalk({ ...input, client, zone, nightValues: NIGHT });
  assert.ok(built.problems.includes('a Leave event'), JSON.stringify(built.problems));
  assert.deepEqual(built.placed, []);
});

test('walkFeed does not rebuild a walk whose own events list a Leave in place of its stop [wr261204-y14]', () => {
  const w = WALKS[0];
  const stop = w.line.events.at(-1);
  const input = withEvents(w, [...w.line.events.slice(0, -1), { seq: stop.seq, kind: 'Leave' }]);
  const feed = walkFeed(input);
  assert.ok(feed.problems.includes('a Leave event'), JSON.stringify(feed.problems));
  assert.deepEqual(feed.events, []);
});

// ---------- the values change the draw ----------

test('at bufferMs 40 the press c100 60 Hz walks first draw a pixel 20 ms later than at the night`s values, within a frame [wr261204-y12.1]', () => {
  const idx = cellIndexes('press c100 60 Hz');
  const later = idx.map((i) => replayAt(i, { bufferMs: 40, compress: 0.9 }).row);
  const night = idx.map((i) => REPLAYED[i].row);
  const shift = cellMeasures(later).first_px_ms - cellMeasures(night).first_px_ms;
  assert.ok(shift >= 20 - 16.7 && shift <= 20 + 16.7, `first pixel ${shift} ms later`);
});

/** The largest motion per step of frame gap between two frames both drawn by a known move. */
function fastestKnown(frames) {
  let worst = Number.NEGATIVE_INFINITY;
  for (let k = 1; k < frames.length; k += 1) {
    const [t0, x0, y0, b0] = frames[k - 1];
    const [t1, x1, y1, b1] = frames[k];
    if (b0 !== 'known' || b1 !== 'known') continue;
    worst = Math.max(worst, Math.abs(x1 - x0) + Math.abs(y1 - y0) - (t1 - t0) / 200);
  }
  return worst;
}

test('at compress 1 no known move of a replayed walk is drawn faster than a step in 200 ms [wr261204-y12.1]', () => {
  let known = 0;
  for (const i of WALKS.keys()) {
    const { frames } = replayAt(i, { bufferMs: 20, compress: 1 });
    known += frames.filter((f) => f[3] === 'known').length;
    assert.ok(fastestKnown(frames) <= 1e-6, `walk ${i} (${labelOf(WALKS[i].row)})`);
  }
  assert.ok(known > 0);
});

test('at compress 0.9 some known move of a replayed walk is drawn faster than a step in 200 ms [wr261204-y12.1]', () => {
  assert.ok(REPLAYED.some((r) => fastestKnown(r.frames) > 1e-6));
});

// ---------- replayWalk ----------

test('replayWalk gives one frame per recorded B frame with its t, deltaMs and clockOffsetMs [wr261204-y12.1]', () => {
  for (const [i, w] of WALKS.entries()) {
    const { frames } = REPLAYED[i];
    assert.equal(frames.length, w.line.framesB.length, `walk ${i}`);
    for (const [k, f] of frames.entries()) {
      const rec = w.line.framesB[k];
      assert.equal(f.length, 7);
      assert.deepEqual([f[0], f[5], f[6]], [rec[0], rec[5], rec[6]], `walk ${i} frame ${k}`);
      assert.equal(typeof f[1], 'number');
      assert.equal(typeof f[2], 'number');
      assert.equal(typeof f[3], 'string');
    }
  }
});

test('replayWalk is deterministic and its row is the row re-scored from its frames [wr261204-y12.1]', () => {
  for (const i of [3, 15, 21]) {
    const again = replayAt(i, NIGHT);
    assert.deepEqual(again, REPLAYED[i], `walk ${i}`);
    assert.deepEqual(
      again.row,
      rescoreRow(WALKS[i].row, { ...WALKS[i].line, framesB: again.frames }),
      `walk ${i}`,
    );
  }
});

test('replayWalk draws the walker at every recorded B frame of every excerpt walk at the night`s values [wr261204-y12.1]', () => {
  for (const [i, r] of REPLAYED.entries()) assert.equal(r.undrawn, 0, `walk ${i}`);
});

// ---------- fidelity ----------

const BASE = WALKS[0].row;
const editRow = (o = {}) => ({ ...BASE, ...o });

/** One cell of one walk: `recorded` against `replayed`, the cell's single fidelity entry. */
function oneCell(recorded, replayed) {
  const entries = fidelity(recorded, replayed);
  assert.equal(entries.length, 1);
  return entries[0];
}

const EDGES = [
  {
    label: 'excess_stand at 0.01',
    measure: 'excess_stand',
    base: { excess_50: 0 },
    at: { excess_50: 0.01 },
    beyond: { excess_50: 0.0101 },
  },
  {
    label: 'recoils_3px at 1 per 100 events',
    measure: 'recoils_3px',
    base: { c_stop: false, c_turns: true, turns: 1000, turn_recoils_3px: 0 },
    at: { turn_recoils_3px: 10 },
    beyond: { turn_recoils_3px: 11 },
  },
  {
    label: 'compressed_share at 1 point',
    measure: 'compressed_share',
    base: { straight_moves: 100, compressed_moves: 0 },
    at: { compressed_moves: 1 },
    beyond: { compressed_moves: 2 },
  },
  {
    label: 'first_px_ms at 16.67 ms at 60 Hz',
    measure: 'first_px_ms',
    base: { first_px_ms: 200 },
    at: { first_px_ms: 216.66 },
    beyond: { first_px_ms: 216.68 },
  },
  {
    label: 'first_px_ms at 33.33 ms at 30 Hz',
    measure: 'first_px_ms',
    base: { rate_hz: 30, first_px_ms: 200 },
    at: { first_px_ms: 233.33 },
    beyond: { first_px_ms: 233.34 },
  },
];

for (const edge of EDGES) {
  test(`fidelity: ${edge.label} is inside tolerance and just beyond it is not [wr261204-y12.1]`, () => {
    const rec = editRow(edge.base);
    const at = oneCell([rec], [{ ...rec, ...edge.at }]);
    assert.equal(at.measures[edge.measure].ok, true);
    assert.equal(at.ok, true);
    const beyond = oneCell([rec], [{ ...rec, ...edge.beyond }]);
    assert.equal(beyond.measures[edge.measure].ok, false);
    assert.equal(beyond.ok, false);
    for (const n of MEASURES.filter((m) => m !== edge.measure)) {
      assert.equal(beyond.measures[n].ok, true, n);
    }
  });
}

test('fidelity: an overshoot share of 1 point is inside tolerance and 2 points is not [wr261204-y12.1]', () => {
  const rec = Array.from({ length: 100 }, (_, k) => editRow({ walk_k: k, overshoot_px: 0 }));
  const shot = (n) => rec.map((r) => ({ ...r, overshoot_px: r.walk_k < n ? 2 : 0 }));
  const one = oneCell(rec, shot(1));
  assert.ok(near(one.measures.overshoot_share.diff, 0.01));
  assert.equal(one.measures.overshoot_share.ok, true);
  assert.equal(one.ok, true);
  const two = oneCell(rec, shot(2));
  assert.equal(two.measures.overshoot_share.ok, false);
  assert.equal(two.ok, false);
  assert.equal(two.n, 100);
});

test('fidelity: each measure carries recorded, replayed, replayed minus recorded and its tolerance [wr261204-y12.1]', () => {
  const rec = editRow({ first_px_ms: 200 });
  const entry = oneCell([rec], [{ ...rec, first_px_ms: 216.66 }]);
  assert.deepEqual(entry.cell, { row_key: 'press', link: 'c100', rate_hz: 60 });
  assert.equal(entry.n, 1);
  assert.ok(
    near(entry.measures.first_px_ms, {
      recorded: 200,
      replayed: 216.66,
      diff: 216.66 - 200,
      tolerance: 1000 / 60,
      ok: true,
    }),
    JSON.stringify(entry.measures.first_px_ms),
  );
  assert.ok(near(entry.measures.excess_stand.tolerance, 0.01));
  assert.ok(near(entry.measures.recoils_3px.tolerance, 1));
  assert.ok(near(entry.measures.overshoot_share.tolerance, 0.01));
  assert.ok(near(entry.measures.compressed_share.tolerance, 0.01));
  const slow = oneCell([editRow({ rate_hz: 30 })], [editRow({ rate_hz: 30 })]);
  assert.ok(near(slow.measures.first_px_ms.tolerance, 2000 / 60));
});

test('fidelity: the mean is over the walks with a value, the rows in any order [wr261204-y12.1]', () => {
  const recorded = [
    editRow({ walk_k: 0, first_px_ms: 200 }),
    editRow({ walk_k: 1, first_px_ms: 300 }),
    editRow({ walk_k: 2, c_first_px: false, first_px_ms: 900 }),
  ];
  const replayed = [
    editRow({ walk_k: 2, c_first_px: false, first_px_ms: 5 }),
    editRow({ walk_k: 1, first_px_ms: 310 }),
    editRow({ walk_k: 0, first_px_ms: 210 }),
  ];
  const entry = oneCell(recorded, replayed);
  assert.equal(entry.n, 3);
  assert.ok(near(entry.measures.first_px_ms.recorded, 250));
  assert.ok(near(entry.measures.first_px_ms.replayed, 260));
  assert.ok(near(entry.measures.first_px_ms.diff, 10));
});

test('fidelity: a measure with no value on either side is null and ok [wr261204-y12.1]', () => {
  const rec = editRow({ c_first_px: false, overshoot_px: null });
  const entry = oneCell([rec], [{ ...rec }]);
  assert.ok(
    near(entry.measures.first_px_ms, {
      recorded: null,
      replayed: null,
      diff: null,
      tolerance: 1000 / 60,
      ok: true,
    }),
  );
  assert.ok(
    near(entry.measures.overshoot_share, {
      recorded: null,
      replayed: null,
      diff: null,
      tolerance: 0.01,
      ok: true,
    }),
  );
  assert.equal(entry.ok, true);
});

test('fidelity: a measure with a value on one side only is not ok and has no diff [wr261204-y12.1]', () => {
  const blank = editRow({ c_first_px: false });
  const drawn = editRow({ first_px_ms: 200 });
  const one = oneCell([blank], [drawn]);
  assert.equal(one.measures.first_px_ms.recorded, null);
  assert.ok(near(one.measures.first_px_ms.replayed, 200));
  assert.equal(one.measures.first_px_ms.diff, null);
  assert.equal(one.measures.first_px_ms.ok, false);
  assert.equal(one.ok, false);
  const other = oneCell([drawn], [blank]);
  assert.equal(other.measures.first_px_ms.diff, null);
  assert.equal(other.measures.first_px_ms.ok, false);
});

test('fidelity: one entry per cell, sorted by row key and link [wr261204-y12.1]', () => {
  const rows = [
    editRow({ row_key: 'turn', link: 'c100', rate_hz: 30 }),
    editRow({ row_key: 'press', link: 'u40-120' }),
    editRow({ row_key: 'press', link: 'c100' }),
    editRow({ row_key: 'press', link: 'c100', walk_k: 1 }),
  ];
  const entries = fidelity(rows, [...rows].reverse());
  assert.deepEqual(
    entries.map((e) => [e.cell, e.n]),
    [
      [{ row_key: 'press', link: 'c100', rate_hz: 60 }, 2],
      [{ row_key: 'press', link: 'u40-120', rate_hz: 60 }, 1],
      [{ row_key: 'turn', link: 'c100', rate_hz: 30 }, 1],
    ],
  );
});

// ---------- the small functions ----------

test('the replayed rows, the night`s values and the tolerances are frozen at their spec`d values [wr261204-y12.1]', () => {
  assert.deepEqual(REPLAY_ROWS, ['press', 'turn', 'switch', 'x2.3']);
  assert.ok(Object.isFrozen(REPLAY_ROWS));
  assert.deepEqual(NIGHT_VALUES, { bufferMs: 20, compress: 0.9 });
  assert.ok(Object.isFrozen(NIGHT_VALUES));
  assert.deepEqual(TOLERANCES, {
    excess_stand: 0.01,
    recoils_3px: 1,
    overshoot_share: 0.01,
    compressed_share: 0.01,
  });
  assert.ok(Object.isFrozen(TOLERANCES));
});

test('frameIntervalMs is 1000/60 ms at 60 Hz and 2000/60 ms at 30 Hz [wr261204-y12.1]', () => {
  assert.ok(near(frameIntervalMs(60), 1000 / 60));
  assert.ok(near(frameIntervalMs(30), 2000 / 60));
});

test('linkRange gives each link`s one-way delay range and refuses an unknown link by name [wr261204-y12.1]', () => {
  assert.deepEqual(linkRange('local'), [0, 0]);
  assert.deepEqual(linkRange('c100'), [100, 100]);
  assert.deepEqual(linkRange('c250'), [250, 250]);
  assert.deepEqual(linkRange('u40-120'), [40, 120]);
  assert.deepEqual(linkRange('u20-140'), [20, 140]);
  assert.throws(
    () => linkRange('c999'),
    (e) => e instanceof Error && e.message.includes('c999'),
  );
});

test('parseSets applies name=value pairs over the night`s values as a frozen object [wr261204-y12.1]', () => {
  const set = parseSets(['bufferMs=40', 'compress=1']);
  assert.deepEqual(set, { bufferMs: 40, compress: 1 });
  assert.ok(Object.isFrozen(set));
  assert.deepEqual(parseSets([]), { bufferMs: 20, compress: 0.9 });
  assert.ok(Object.isFrozen(parseSets([])));
  assert.deepEqual(parseSets(['compress=0.5'], { bufferMs: 60, compress: 1 }), {
    bufferMs: 60,
    compress: 0.5,
  });
  assert.deepEqual(parseSets(['bufferMs=0']), { bufferMs: 0, compress: 0.9 });
  assert.deepEqual(NIGHT_VALUES, { bufferMs: 20, compress: 0.9 });
});

test('parseSets refuses a pair with no =, an unknown name, a non-finite value or a value out of range, naming the pair [wr261204-y12.1]', () => {
  for (const pair of [
    'bufferMs',
    'nope=1',
    'bufferMs=abc',
    'bufferMs=Infinity',
    'compress=NaN',
    'bufferMs=-1',
    'compress=0',
    'compress=-0.5',
    'compress=1.01',
  ]) {
    assert.throws(
      () => parseSets([pair]),
      (e) => e instanceof Error && e.message.includes(pair),
      pair,
    );
  }
});

test('notReplayed is null for a replayed row`s walk and names the row of any other row key [wr261204-y12.1]', () => {
  const { line } = WALKS[0];
  for (const key of ['press', 'turn', 'switch', 'x2.3']) {
    assert.equal(notReplayed(editRow({ row_key: key }), line), null, key);
  }
  for (const key of [
    'tap',
    'stall:held1',
    'door-walk',
    'door:after1',
    'encounter:after2',
    'crowd:1',
  ]) {
    assert.equal(notReplayed(editRow({ row_key: key }), line), `row ${key}`, key);
  }
});

test('notReplayed gives its reasons in order: row, warm-up, off plan, no frames line, no B frames [wr261204-y12.1]', () => {
  const { line } = WALKS[0];
  assert.equal(notReplayed(editRow({ row_key: 'tap', warmup: true }), undefined), 'row tap');
  assert.equal(notReplayed(editRow({ warmup: true, off_plan: true }), undefined), 'warm-up');
  assert.equal(notReplayed(editRow({ off_plan: true }), undefined), 'off plan');
  assert.equal(notReplayed(editRow(), undefined), 'no frames line');
  assert.equal(notReplayed(editRow(), { ...line, framesB: [] }), 'no B frames');
  assert.equal(notReplayed(editRow(), line), null);
});

test('walkChanges gives both ws lines` changes as objects, the line before first [wr261204-y12.1]', () => {
  const w = WALKS[0];
  const all = walkChanges(w.ws_before, w.ws);
  const tuples = [...w.ws_before.changes, ...w.ws.changes];
  assert.equal(all.length, tuples.length);
  for (const [k, c] of all.entries()) {
    const [recv, kind, from, id, zoneId, x, y, action, slot, written, held] = tuples[k];
    assert.deepEqual(c, { recv, kind, from, id, zone: zoneId, x, y, action, slot, written, held });
  }
  assert.deepEqual(all[w.ws_before.changes.length + 9], {
    recv: 1797737780752.3127,
    kind: 'update',
    from: 1,
    id: '4',
    zone: 1,
    x: 3,
    y: 7,
    action: 'Walking',
    slot: 1797737780478,
    written: 1797737780650,
    held: true,
  });
  assert.deepEqual(walkChanges(null, w.ws), all.slice(w.ws_before.changes.length));
});

test('zoneGrid gives the client`s walkableIn and warpIn zone 1`s walls, floors and warps [wr261204-y12.1]', () => {
  const map = loadZoneMap(1);
  const grid = zoneGrid(map);
  assert.equal(grid.width, map.rows[0].length);
  assert.equal(grid.height, map.rows.length);
  assert.equal(grid.walkable.length, grid.width * grid.height);
  const walkable = client.walkableIn(grid);
  const warp = client.warpIn(grid);
  const find = (glyph) => {
    for (const [y, r] of map.rows.entries()) {
      const x = [...r].indexOf(glyph);
      if (x >= 0) return { x, y };
    }
    throw new Error(`no ${glyph} in zone 1`);
  };
  const wall = find('#');
  assert.equal(walkable(wall.x, wall.y), false);
  const isWarpTile = (x, y) => map.warps.some((w) => w.x === x && w.y === y);
  let floor;
  for (const [y, r] of map.rows.entries()) {
    const x = [...r].findIndex((g, i) => g === '.' && !isWarpTile(i, y));
    if (x >= 0) {
      floor = { x, y };
      break;
    }
  }
  assert.equal(walkable(floor.x, floor.y), true);
  assert.equal(warp(floor.x, floor.y), false);
  assert.ok(map.warps.length > 0);
  for (const w of map.warps) assert.equal(warp(w.x, w.y), true, `warp (${w.x},${w.y})`);
  for (const [y, r] of map.rows.entries()) {
    for (const [x, g] of [...r].entries()) {
      if (g === '#') assert.equal(walkable(x, y), false, `(${x},${y})`);
      if (g === '.') assert.equal(walkable(x, y), true, `(${x},${y})`);
    }
  }
});

test('loadClient gives the checkout`s client modules with the watcher values 80 and 0.9 [wr261204-y12.1] [wr261204-y14.1]', () => {
  for (const name of [
    'AuthoritativeStore',
    'RenderResolver',
    'walkableIn',
    'warpIn',
    'whyRemote',
  ]) {
    assert.equal(typeof client[name], 'function', name);
  }
  assert.deepEqual({ ...client.WATCHER_VALUES }, { bufferMs: 80, compress: 0.9 });
});

// ---------- the CLI ----------

const CLI = fileURLToPath(new URL('./replay-cli.mjs', import.meta.url));
const runCli = (args) =>
  spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
const TAP_CELL = 'night.tap.c100.60.p1.tuning.nostall.W2';

/** An excerpt walk relabelled as a `tap` walk of its own cell. */
const asTap = (w) => ({
  row: { ...w.row, row_key: 'tap', part: 'tap', protocol: 'tap', cell: TAP_CELL },
  line: { ...w.line, cell: TAP_CELL },
  ws_before: { ...w.ws_before, cell: TAP_CELL },
  ws: { ...w.ws, cell: TAP_CELL },
});

/** `walks` written out as a run directory: rows, each cell's frames lines and its ws lines. */
function writeRun(walks) {
  const dir = mkdtempSync(join(tmpdir(), 'net-replay-'));
  TMP.push(dir);
  mkdirSync(join(dir, 'frames'));
  mkdirSync(join(dir, 'ws'));
  const frames = new Map();
  const ws = new Map();
  for (const w of walks) {
    const cell = w.row.cell;
    if (!frames.has(cell)) {
      frames.set(cell, []);
      ws.set(cell, [w.ws_before]);
    }
    frames.get(cell).push(w.line);
    ws.get(cell).push(w.ws);
  }
  const jsonl = (items) => items.map((x) => JSON.stringify(x)).join('\n') + '\n';
  writeFileSync(join(dir, 'rows.jsonl'), jsonl(walks.map((w) => w.row)));
  for (const [cell, lines] of frames)
    writeFileSync(join(dir, 'frames', `${cell}.jsonl`), jsonl(lines));
  for (const [cell, lines] of ws) writeFileSync(join(dir, 'ws', `${cell}.jsonl`), jsonl(lines));
  return dir;
}

let mainRun;
/** The CLI over the whole excerpt and a tap walk, with one --set candidate; run once. */
function mainCli() {
  if (mainRun === undefined) {
    const dir = writeRun([...WALKS, asTap(WALKS[0])]);
    const out = join(dir, 'replay.json');
    const r = runCli([`${dir}:W2`, '--set', 'bufferMs=40', '--out', out]);
    let json = null;
    try {
      json = JSON.parse(readFileSync(out, 'utf8'));
    } catch {
      json = null;
    }
    mainRun = { dir, r, json };
  }
  return mainRun;
}

const cellKey = (c) => `${c.row_key} ${c.link} ${c.rate_hz} Hz`;

test('the CLI replays the excerpt run and writes its run, arm, values and walk counts [wr261204-y12.1]', () => {
  const { dir, r, json } = mainCli();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(json !== null, 'the --out file is JSON');
  assert.equal(json.run_id, basename(dir));
  assert.equal(json.arm, 'W2');
  assert.deepEqual(json.night_values, { bufferMs: 20, compress: 0.9 });
  assert.equal(json.walks.replayed, 27);
  assert.equal(json.walks.problems, 0);
  assert.ok(Number.isInteger(json.walks.unfaithful));
  assert.ok(json.walks.unfaithful >= 0 && json.walks.unfaithful <= 27);
});

test('the CLI`s fidelity and model fidelity hold the nine cells, each ok as the OUTSIDE table says [wr261204-y12.1]', () => {
  const { r, json } = mainCli();
  assert.equal(r.status, 0, r.stderr);
  for (const key of ['fidelity', 'fidelity_model']) {
    assert.equal(json[key].length, 9, key);
    assert.deepEqual(json[key].map((e) => cellKey(e.cell)).sort(), [...CELLS].sort(), key);
    for (const e of json[key]) assert.equal(e.n, 3, `${key} ${cellKey(e.cell)}`);
  }
  for (const e of json.fidelity) {
    const label = cellKey(e.cell);
    assert.equal(e.ok, (OUTSIDE[label] ?? []).length === 0, label);
  }
});

test('the CLI lists a tap row as not replayed with reason `row tap` and in no fidelity cell, and names it on stdout [wr261204-y12.1]', () => {
  const { r, json } = mainCli();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    json.not_replayed.find((n) => n.reason === 'row tap'),
    { reason: 'row tap', walks: 1 },
  );
  const reasons = json.not_replayed.map((n) => n.reason);
  assert.deepEqual(reasons, [...reasons].sort());
  for (const key of ['fidelity', 'fidelity_model']) {
    assert.ok(
      json[key].every((e) => e.cell.row_key !== 'tap'),
      key,
    );
  }
  assert.ok(r.stdout.includes('tap'));
});

test('the CLI`s --set pairs make one candidate, ranked with the night [wr261204-y12.1]', () => {
  const { r, json } = mainCli();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(json.candidates.length, 1);
  const [cand] = json.candidates;
  assert.equal(cand.name, 'bufferMs=40');
  assert.deepEqual(cand.values, { bufferMs: 40, compress: 0.9 });
  assert.ok(Array.isArray(cand.scores) && cand.scores.length > 0);
  assert.deepEqual(json.ranking.map((e) => e.name).sort(), ['bufferMs=40', 'night']);
  const placement = json.placement.map((p) => p.link).sort();
  assert.deepEqual(placement, ['c100', 'c250', 'u40-120']);
});

test('the CLI scores the night by pool and rate: even, uneven, c250, each at 60 then 30 Hz [wr261204-y12.2]', () => {
  const { r, json } = mainCli();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(
    json.night.map((s) => [s.pool, s.rate_hz]),
    [
      ['even', 60],
      ['even', 30],
      ['uneven', 60],
      ['uneven', 30],
      ['c250', 60],
      ['c250', 30],
    ],
  );
});

test('the CLI exits 0 on a run named with its arm and refuses a bad flag or pair with exit 1 and a reason [wr261204-y12.1]', () => {
  const dir = writeRun(WALKS.slice(0, 3));
  const ok = runCli([`${dir}:W2`]);
  assert.equal(ok.status, 0, ok.stderr);
  for (const [args, names] of [
    [['--set', 'nope=1'], 'nope=1'],
    [['--set', 'compress=2'], 'compress=2'],
    [['--try', 'bufferMs=abc'], 'bufferMs=abc'],
    [['--night', 'bufferMs=-5'], 'bufferMs=-5'],
    [['--bogus'], ''],
  ]) {
    const r = runCli([`${dir}:W2`, ...args]);
    assert.equal(r.status, 1, args.join(' '));
    assert.ok(r.stderr.trim().length > 0, `${args.join(' ')}: a reason`);
    assert.ok(r.stderr.includes(names), `${args.join(' ')}: ${r.stderr}`);
  }
});

test('the CLI exits 1 for a missing directory and for one with no rows.jsonl [wr261204-y12.1]', () => {
  const empty = mkdtempSync(join(tmpdir(), 'net-replay-'));
  TMP.push(empty);
  const missing = runCli([join(empty, 'not-a-run')]);
  assert.equal(missing.status, 1);
  assert.ok(missing.stderr.length > 0);
  const noRows = runCli([empty]);
  assert.equal(noRows.status, 1);
  assert.ok(noRows.stderr.length > 0);
});

test('the CLI refuses a night of two arms when no arm is named, and replays the named one [wr261204-y12.1]', () => {
  const other = (w) => ({
    row: { ...w.row, arm: 'O', cell: w.row.cell.replace(/W2$/, 'O') },
    line: { ...w.line, cell: w.line.cell.replace(/W2$/, 'O') },
    ws_before: { ...w.ws_before, cell: w.ws_before.cell.replace(/W2$/, 'O') },
    ws: { ...w.ws, cell: w.ws.cell.replace(/W2$/, 'O') },
  });
  const dir = writeRun([WALKS[0], other(WALKS[1])]);
  const unnamed = runCli([dir]);
  assert.equal(unnamed.status, 1);
  assert.ok(unnamed.stderr.length > 0);
  const named = runCli([`${dir}:W2`]);
  assert.equal(named.status, 0, named.stderr);
});

test('the CLI exits 1 naming the arm when the run holds no such arm [wr261204-y12.1]', () => {
  const dir = writeRun(WALKS.slice(0, 3));
  const r = runCli([`${dir}:W9`]);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('W9'), r.stderr);
});

test('the CLI exits 1 with a reason when --cells matches no walk [wr261204-y12.1]', () => {
  const dir = writeRun(WALKS.slice(0, 3));
  const r = runCli([`${dir}:W2`, '--cells', 'zzz-no-such-cell']);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.trim().length > 0);
});

test('the CLI exits 1 naming rows.jsonl and the line of a line that is not JSON [wr261204-y12.1]', () => {
  const dir = writeRun(WALKS.slice(0, 3));
  appendFileSync(join(dir, 'rows.jsonl'), '{not json\n');
  const r = runCli([`${dir}:W2`]);
  assert.equal(r.status, 1);
  assert.ok(r.stderr.includes('rows.jsonl'), r.stderr);
  assert.ok(r.stderr.includes('line 4'), r.stderr);
});

test('with --model-only the CLI`s fidelity is its model fidelity [wr261204-y12.1]', () => {
  const dir = writeRun(WALKS.filter((w) => w.row.link === 'u40-120'));
  const out = join(dir, 'replay.json');
  const r = runCli([`${dir}:W2`, '--model-only', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(json.fidelity.length > 0);
  assert.deepEqual(json.fidelity, json.fidelity_model);
});

// ---------- poolScores ----------

test('poolScores scores each pool and rate with rows: the five measures, sorted by pool then rate descending [wr261204-y12.2]', () => {
  const a = editRow({
    link: 'c100',
    rate_hz: 60,
    excess_50: 0.2,
    first_px_ms: 200,
    stop_recoil_runs_3px: 1,
    overshoot_px: 3,
    straight_moves: 2,
    compressed_moves: 1,
  });
  const b = editRow({
    link: 'local',
    rate_hz: 60,
    excess_50: 0.4,
    first_px_ms: 300,
    stop_recoil_runs_3px: 0,
    overshoot_px: 0,
    straight_moves: 2,
    compressed_moves: 0,
  });
  const c = editRow({ link: 'c100', rate_hz: 30 });
  const d = editRow({ link: 'u20-140', rate_hz: 60, overshoot_px: null, c_first_px: false });
  const e = editRow({ link: 'c250', rate_hz: 30 });
  const got = poolScores([e, d, c, b, a]);
  const want = [
    {
      pool: 'even',
      rate_hz: 60,
      n: 2,
      recoils_3px: 50,
      overshoot_share: 0.5,
      excess_stand: 0.3,
      compressed_share: 0.25,
      first_px_ms: 250,
    },
    {
      pool: 'even',
      rate_hz: 30,
      n: 1,
      recoils_3px: 0,
      overshoot_share: 0,
      excess_stand: 0,
      compressed_share: 0,
      first_px_ms: BASE.first_px_ms,
    },
    {
      pool: 'uneven',
      rate_hz: 60,
      n: 1,
      recoils_3px: 0,
      overshoot_share: null,
      excess_stand: 0,
      compressed_share: 0,
      first_px_ms: null,
    },
    {
      pool: 'c250',
      rate_hz: 30,
      n: 1,
      recoils_3px: 0,
      overshoot_share: 0,
      excess_stand: 0,
      compressed_share: 0,
      first_px_ms: BASE.first_px_ms,
    },
  ];
  assert.ok(near(got, want), JSON.stringify(got));
});

test('poolScores gives no entry for a pool or rate with no row [wr261204-y12.2]', () => {
  const got = poolScores([editRow({ link: 'u40-120', rate_hz: 30 })]);
  assert.deepEqual(
    got.map((s) => [s.pool, s.rate_hz, s.n]),
    [['uneven', 30, 1]],
  );
});

// ---------- rankCandidates ----------

const figures = (o = {}) => ({
  recoils_3px: 10,
  overshoot_share: 0.1,
  excess_stand: 0.2,
  compressed_share: 0.3,
  first_px_ms: 250,
  ...o,
});
const scoresOf = (even = {}, uneven = {}) => [
  { pool: 'even', rate_hz: 60, n: 50, ...figures(even) },
  { pool: 'uneven', rate_hz: 60, n: 50, ...figures(uneven) },
];
const NIGHT_SCORES = scoresOf();
const NOISE_FIGURES = {
  recoils_3px: 1,
  overshoot_share: 0.01,
  excess_stand: 0.01,
  compressed_share: 0.01,
  first_px_ms: 5,
};
const NOISE = [
  { pool: 'even', rate_hz: 60, n: 50, ...NOISE_FIGURES },
  { pool: 'uneven', rate_hz: 60, n: 50, ...NOISE_FIGURES },
];
const rank = (...candidates) =>
  rankCandidates(
    NIGHT_SCORES,
    candidates.map(([name, scores]) => ({ name, scores })),
    NOISE,
  );
const byName = (ranking) => Object.fromEntries(ranking.map((e) => [e.name, e]));
const ALL_BETTER = {
  recoils_3px: 5,
  overshoot_share: 0.05,
  excess_stand: 0.1,
  compressed_share: 0.1,
  first_px_ms: 200,
};

test('rankCandidates refuses a candidate above the night on a tier-1 figure in one pool though better everywhere else and inside noise [wr261204-y12.2]', () => {
  const ranking = rank(
    ['worse', scoresOf(ALL_BETTER, { ...ALL_BETTER, recoils_3px: 10.5 })],
    ['same', scoresOf()],
  );
  assert.deepEqual(
    ranking.map((e) => [e.name, e.rank]),
    [
      ['night', 1],
      ['same', 2],
      ['worse', null],
    ],
  );
  assert.deepEqual(byName(ranking).worse.refused, [
    { pool: 'uneven', rate_hz: 60, measure: 'recoils_3px', night: 10, candidate: 10.5 },
  ]);
  assert.equal(byName(ranking).same.refused, null);
});

test('rankCandidates refuses a rise of any tier-1 figure and not a rise of tier 2 or 3 [wr261204-y12.2]', () => {
  for (const measure of ['recoils_3px', 'overshoot_share', 'excess_stand']) {
    const up = { [measure]: figures()[measure] + 0.001 };
    const { cand } = byName(rank(['cand', scoresOf(up)]));
    assert.deepEqual(
      cand.refused,
      [{ pool: 'even', rate_hz: 60, measure, night: figures()[measure], candidate: up[measure] }],
      measure,
    );
    assert.equal(cand.rank, null, measure);
  }
  for (const measure of ['compressed_share', 'first_px_ms']) {
    const up = { [measure]: figures()[measure] + 1 };
    const { cand } = byName(rank(['cand', scoresOf(up)]));
    assert.equal(cand.refused, null, measure);
    assert.equal(cand.rank, 2, measure);
  }
});

test('rankCandidates gives the night`s own entry and ranks a candidate equal to the night after it [wr261204-y12.2]', () => {
  const ranking = rank(['same', scoresOf()]);
  assert.deepEqual(ranking, [
    { name: 'night', refused: null, better: [0, 0, 0], worse: [0, 0, 0], rank: 1 },
    { name: 'same', refused: null, better: [0, 0, 0], worse: [0, 0, 0], rank: 2 },
  ]);
});

test('rankCandidates ranks first the candidate better beyond noise in more tier-1 figures [wr261204-y12.2]', () => {
  const ranking = rank(
    ['one', scoresOf({ excess_stand: 0.15, compressed_share: 0.1 }, { compressed_share: 0.1 })],
    ['two', scoresOf({ excess_stand: 0.15 }, { excess_stand: 0.15 })],
  );
  assert.deepEqual(
    ranking.map((e) => [e.name, e.rank]),
    [
      ['two', 1],
      ['one', 2],
      ['night', 3],
    ],
  );
  assert.deepEqual(byName(ranking).two.better, [2, 0, 0]);
  assert.deepEqual(byName(ranking).one.better, [1, 2, 0]);
});

test('rankCandidates breaks a tier-1 tie by tier 2 [wr261204-y12.2]', () => {
  const ranking = rank(
    ['plain', scoresOf({ excess_stand: 0.15 })],
    ['smooth', scoresOf({ excess_stand: 0.15, compressed_share: 0.2 })],
    ['jerky', scoresOf({ excess_stand: 0.15, compressed_share: 0.4 })],
  );
  assert.deepEqual(
    ranking.map((e) => e.name),
    ['smooth', 'plain', 'jerky', 'night'],
  );
  assert.deepEqual(byName(ranking).smooth.better, [1, 1, 0]);
  assert.deepEqual(byName(ranking).jerky.worse, [0, 1, 0]);
});

test('rankCandidates breaks a tie in tiers 1 and 2 by tier 3, and a later first pixel alone ranks below the night [wr261204-y12.2]', () => {
  const ranking = rank(
    ['late', scoresOf({ first_px_ms: 260 }, { first_px_ms: 260 })],
    ['early', scoresOf({ first_px_ms: 240 }, { first_px_ms: 240 })],
  );
  assert.deepEqual(
    ranking.map((e) => [e.name, e.rank]),
    [
      ['early', 1],
      ['night', 2],
      ['late', 3],
    ],
  );
  assert.deepEqual(byName(ranking).early.better, [0, 0, 2]);
  assert.deepEqual(byName(ranking).late.worse, [0, 0, 2]);
  assert.equal(byName(ranking).late.refused, null);
});

test('rankCandidates counts no difference inside noise, nor a figure null on either side [wr261204-y12.2]', () => {
  const ranking = rank(
    [
      'near',
      scoresOf(
        { excess_stand: 0.195, recoils_3px: 9.5, compressed_share: 0.305, first_px_ms: 247 },
        { overshoot_share: 0.095, compressed_share: 0.295, first_px_ms: 253 },
      ),
    ],
    ['blank', scoresOf({ first_px_ms: null, compressed_share: null }, { first_px_ms: null })],
  );
  assert.deepEqual(
    ranking.map((e) => [e.name, e.rank]),
    [
      ['night', 1],
      ['near', 2],
      ['blank', 3],
    ],
  );
  for (const name of ['near', 'blank']) {
    assert.deepEqual(byName(ranking)[name].better, [0, 0, 0], name);
    assert.deepEqual(byName(ranking)[name].worse, [0, 0, 0], name);
    assert.equal(byName(ranking)[name].refused, null, name);
  }
});

test('rankCandidates ranks by tier 2 before tier 3 when tier 1 ties [wr261204-y12.2]', () => {
  const ranking = rank(
    [
      'jerky',
      scoresOf(
        { compressed_share: 0.4, first_px_ms: 240 },
        { compressed_share: 0.4, first_px_ms: 240 },
      ),
    ],
    [
      'smooth',
      scoresOf(
        { compressed_share: 0.2, first_px_ms: 260 },
        { compressed_share: 0.2, first_px_ms: 260 },
      ),
    ],
  );
  assert.deepEqual(
    ranking.map((e) => [e.name, e.rank]),
    [
      ['smooth', 1],
      ['night', 2],
      ['jerky', 3],
    ],
  );
  const { smooth, jerky } = byName(ranking);
  assert.deepEqual(
    [smooth.better, smooth.worse],
    [
      [0, 2, 0],
      [0, 0, 2],
    ],
  );
  assert.deepEqual(
    [jerky.better, jerky.worse],
    [
      [0, 0, 2],
      [0, 2, 0],
    ],
  );
});

test('rankCandidates refuses a candidate with no score for a pool and rate the night has, once per tier-1 measure [wr261204-y12.2]', () => {
  const ranking = rankCandidates(
    NIGHT_SCORES,
    [{ name: 'part', scores: [{ pool: 'even', rate_hz: 60, n: 50, ...ALL_BETTER }] }],
    NOISE,
  );
  const { part } = byName(ranking);
  assert.equal(part.rank, null);
  const night = NIGHT_SCORES.find((s) => s.pool === 'uneven' && s.rate_hz === 60);
  assert.deepEqual(
    part.refused,
    ['recoils_3px', 'overshoot_share', 'excess_stand'].map((measure) => ({
      pool: 'uneven',
      rate_hz: 60,
      measure,
      night: night[measure],
      candidate: null,
    })),
  );
});

test('rankCandidates refuses a tier-1 figure that is null or NaN where the night has a number [wr261204-y12.2]', () => {
  for (const measure of ['recoils_3px', 'overshoot_share', 'excess_stand']) {
    for (const value of [null, Number.NaN]) {
      const { cand } = byName(rank(['cand', scoresOf({ ...ALL_BETTER, [measure]: value })]));
      const what = `${measure} ${value}`;
      assert.equal(cand.rank, null, what);
      assert.ok(Array.isArray(cand.refused) && cand.refused.length === 1, what);
      const [entry] = cand.refused;
      const { candidate, ...rest } = entry;
      assert.deepEqual(
        rest,
        { pool: 'even', rate_hz: 60, measure, night: figures()[measure] },
        what,
      );
      if (value === null) assert.equal(candidate, null, what);
      else assert.ok(Number.isNaN(candidate), what);
    }
  }
});
