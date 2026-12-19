// crowd.mjs: the crowd row's roster, its fifteen honest walks and their key traces, a scripted
// walker's own send gaps and its excess stand-stills.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CROWD_HONEST,
  crowdRoster,
  crowdWalks,
  keyTrace,
  ownSendGaps,
  scriptedExcess,
} from './crowd.mjs';
import { DOOR_TILE } from './effects.mjs';
import { protocolWalk } from './patterns.mjs';
import * as walkerModule from './walker.mjs';
import { loadZone, loadZoneMap, pathProblems, pathTiles, RIG, STEP } from './zone-map.mjs';

const HONEST_NAMES = Array.from({ length: 15 }, (_, i) => `w${i}`);
const ROWS = ['crowd:1', 'crowd:3'];
const RATES = [60, 30];
const ARMS = ['O', 'W1', 'W2'];

// ---------- the roster ----------

test('the crowd has fifteen honest walkers [wr261204-z1d.1]', () => {
  assert.equal(CROWD_HONEST, 15);
});

test('a crowd with 1 jittery walker: w0 to w13 local, w14 on u40-120, then h hostile on h20-400 [wr261204-z1d.1]', () => {
  const roster = crowdRoster({ jittery: 1 });
  assert.deepEqual(roster, [
    ...HONEST_NAMES.map((walker, i) => ({
      walker,
      mode: 'honest',
      link: i >= 14 ? 'u40-120' : 'local',
    })),
    { walker: 'h', mode: 'hostile', link: 'h20-400' },
  ]);
});

test('a crowd with 3 jittery walkers: w12, w13 and w14 on u40-120, the rest local [wr261204-z1d.1]', () => {
  const roster = crowdRoster({ jittery: 3 });
  assert.deepEqual(roster, [
    ...HONEST_NAMES.map((walker, i) => ({
      walker,
      mode: 'honest',
      link: i >= 12 ? 'u40-120' : 'local',
    })),
    { walker: 'h', mode: 'hostile', link: 'h20-400' },
  ]);
});

test('a crowd of 0, 2, 4 or no jittery walkers is refused [wr261204-z1d.1]', () => {
  for (const jittery of [0, 2, 4, 15, undefined, '1', 1.5]) {
    assert.throws(() => crowdRoster({ jittery }), String(jittery));
  }
});

// ---------- the walks ----------

const ZONE = loadZone(RIG.zoneId, RIG);
const ROWS_OF_MAP = loadZoneMap(RIG.zoneId).rows;

// B's screen (cell.mjs:247: a 480 × 270 viewport, TILE_PX 32 from client/src/render/config.ts)
// with the follow camera of client/src/render/camera.ts on B's own tile RIG.watcher.
const TILE_PX = 32;
const VIEW = { w: 480, h: 270 };
function axisOffset(tile, view, mapTiles) {
  const mapPx = mapTiles * TILE_PX;
  if (mapPx >= view) return Math.max(0, Math.min((tile + 0.5) * TILE_PX - view / 2, mapPx - view));
  return -(view - mapPx) / 2;
}
const OFFSET = {
  x: axisOffset(RIG.watcher.x, VIEW.w, ROWS_OF_MAP[0].length),
  y: axisOffset(RIG.watcher.y, VIEW.h, ROWS_OF_MAP.length),
};
/** Whether tile (x, y) is drawn whole on B's screen. */
const inView = ({ x, y }) =>
  x * TILE_PX >= OFFSET.x &&
  (x + 1) * TILE_PX <= OFFSET.x + VIEW.w &&
  y * TILE_PX >= OFFSET.y &&
  (y + 1) * TILE_PX <= OFFSET.y + VIEW.h;

/** Every crowd walk set the night can ask for, by row, rate and walk. */
function* everyCrowd() {
  for (const row_key of ROWS) {
    for (const rate_hz of RATES) {
      for (const k of [0, 1, 2, 7, 19]) {
        yield { args: { row_key, rate_hz, k }, walks: crowdWalks({ row_key, rate_hz, k }) };
      }
    }
  }
}

test('crowdWalks gives one walk and key trace to each of w0 to w14 [wr261204-z1d.1]', () => {
  for (const { args, walks } of everyCrowd()) {
    const label = JSON.stringify(args);
    assert.deepEqual(
      walks.map((w) => w.walker),
      HONEST_NAMES,
      label,
    );
    for (const w of walks) {
      assert.ok(Array.isArray(w.walk.legs) && w.walk.legs.length >= 1, `${label} ${w.walker}`);
      assert.ok(Array.isArray(w.keys) && w.keys.length >= 2, `${label} ${w.walker}`);
    }
  }
});

test('crowdWalks gives the same walks and keys for the same row, rate and walk [wr261204-z1d.1]', () => {
  for (const { args, walks } of everyCrowd()) {
    assert.deepEqual(crowdWalks({ ...args }), walks, JSON.stringify(args));
  }
});

test('every crowd path passes the path checks of zone 1 [wr261204-z1d.1]', () => {
  for (const { args, walks } of everyCrowd()) {
    for (const { walker, walk } of walks) {
      assert.deepEqual(pathProblems(ZONE, walk), [], `${JSON.stringify(args)} ${walker}`);
    }
  }
});

test('no crowd path crosses grass or the door tile [wr261204-z1d.1]', () => {
  for (const { args, walks } of everyCrowd()) {
    for (const { walker, walk } of walks) {
      for (const t of pathTiles(walk)) {
        const label = `${JSON.stringify(args)} ${walker} (${t.x}, ${t.y})`;
        assert.notEqual(ROWS_OF_MAP[t.y][t.x], '~', label);
        assert.ok(!(t.x === DOOR_TILE.x && t.y === DOOR_TILE.y), label);
      }
    }
  }
});

test("every crowd path stays whole on B's screen around (2, 5) [wr261204-z1d.1]", () => {
  for (const { args, walks } of everyCrowd()) {
    for (const { walker, walk } of walks) {
      for (const t of pathTiles(walk)) {
        assert.ok(inView(t), `${JSON.stringify(args)} ${walker} (${t.x}, ${t.y})`);
      }
    }
  }
});

test("no two crowd walkers' paths share a tile [wr261204-z1d.1]", () => {
  for (const { args, walks } of everyCrowd()) {
    const owner = new Map();
    for (const { walker, walk } of walks) {
      for (const t of pathTiles(walk)) {
        const key = `${t.x},${t.y}`;
        const other = owner.get(key);
        assert.ok(
          other === undefined || other === walker,
          `${JSON.stringify(args)}: ${walker} and ${other} on (${t.x}, ${t.y})`,
        );
        owner.set(key, walker);
      }
    }
  }
});

// ---------- key traces ----------

const HANDMADE = [
  protocolWalk({ start: { x: 3, y: 7 }, legs: [{ dir: 'East', steps: 4 }] }, { k: 0 }),
  protocolWalk(
    {
      start: { x: 3, y: 7 },
      legs: [
        { dir: 'East', steps: 3 },
        { dir: 'North', steps: 2 },
      ],
    },
    { k: 0 },
  ),
  protocolWalk(
    { start: { x: 3, y: 7 }, startFacing: 'West', legs: [{ dir: 'East', steps: 3 }] },
    { k: 0 },
  ),
];

function assertTraceShape(keys, label) {
  assert.ok(keys.length >= 2, label);
  assert.equal(keys[0].at_ms, 0, label);
  assert.equal(keys[0].down, true, label);
  for (const k of keys) {
    assert.equal(typeof k.at_ms, 'number', label);
    assert.equal(typeof k.down, 'boolean', label);
    assert.ok(k.key !== undefined && k.key !== null, label);
  }
  for (let i = 1; i < keys.length; i += 1) assert.ok(keys[i].at_ms >= keys[i - 1].at_ms, label);
}

test('a key trace starts with a keydown at 0 and runs in time order [wr261204-z1d.1]', () => {
  for (const walk of HANDMADE) assertTraceShape(keyTrace(walk), JSON.stringify(walk.legs));
  for (const { args, walks } of everyCrowd()) {
    for (const { walker, keys } of walks)
      assertTraceShape(keys, `${JSON.stringify(args)} ${walker}`);
  }
});

/**
 * The tiles a walker visits when `keys` drive an honest sender of `arm` at `rate_hz`, every call
 * settled as it is sent: a turn steps a walker facing its direction and turns any other, a step
 * moves it, a release does nothing.
 */
function replayTiles(walk, keys, { arm, rate_hz }) {
  const facing0 = walk.startFacing ?? walk.legs[0].dir;
  const sender = walkerModule.createHonestSender({ arm, rate_hz, t0: 0, facing: facing0 });
  const sends = [];
  const take = (list) => {
    for (const s of list) {
      sends.push(s);
      if (s.kind !== 'release') sender.settled(s.seq);
    }
  };
  const until = keys[keys.length - 1].at_ms + 1500;
  let i = 0;
  for (let n = 0; ; n += 1) {
    const t = (n * 1000) / rate_hz;
    if (t > until) break;
    while (i < keys.length && keys[i].at_ms <= t) {
      take(sender.key(keys[i].at_ms, keys[i].key, keys[i].down));
      i += 1;
    }
    take(sender.frame(t));
  }
  let at = { x: walk.start.x, y: walk.start.y };
  let facing = facing0;
  const tiles = [{ ...at }];
  const move = (dir) => {
    at = { x: at.x + STEP[dir].x, y: at.y + STEP[dir].y };
    tiles.push({ ...at });
  };
  for (const s of sends) {
    if (s.kind === 'turn') {
      if (s.dir === facing) move(s.dir);
      else facing = s.dir;
    } else if (s.kind === 'step') {
      facing = s.dir;
      move(s.dir);
    }
  }
  return tiles;
}

test("a handmade walk's key trace, replayed through the honest sender, visits exactly its tiles [wr261204-z1d.1]", () => {
  for (const walk of HANDMADE) {
    for (const arm of ARMS) {
      for (const rate_hz of RATES) {
        assert.deepEqual(
          replayTiles(walk, keyTrace(walk), { arm, rate_hz }),
          pathTiles(walk),
          `${JSON.stringify(walk.legs)} from ${walk.startFacing} ${arm} ${rate_hz} Hz`,
        );
      }
    }
  }
});

test("every crowd walker's keys, replayed through the honest sender, visit exactly its path [wr261204-z1d.1]", () => {
  for (const row_key of ROWS) {
    for (const rate_hz of RATES) {
      for (const { walker, walk, keys } of crowdWalks({ row_key, rate_hz, k: 0 })) {
        for (const arm of ARMS) {
          assert.deepEqual(
            replayTiles(walk, keys, { arm, rate_hz }),
            pathTiles(walk),
            `${row_key} ${rate_hz} Hz ${walker} ${arm}`,
          );
        }
      }
    }
  }
});

// ---------- a scripted walker's own gaps and excess ----------

const send = (kind, at_ms, slide_end_ms, seq = 1) => ({
  at_ms,
  kind,
  dir: 'East',
  seq,
  slide_end_ms,
});

test("ownSendGaps is each step send's positive at_ms − slide_end_ms [wr261204-z1d.1]", () => {
  const sends = [
    send('turn', 0, 0, 1),
    send('step', 300, 200, 2),
    send('step', 390, 400, 3),
    send('turn', 900, 400, 4),
    send('release', 1000, 400, 5),
    send('step', 650, 600, 6),
  ];
  assert.deepEqual(ownSendGaps(sends), [100, 50]);
});

test('a step sent at its slide end has no own gap [wr261204-z1d.1]', () => {
  assert.deepEqual(ownSendGaps([send('step', 400, 400)]), []);
  assert.deepEqual(ownSendGaps([]), []);
});

test("scriptedExcess is B's stands of 50 ms or more less the walker's own gaps of 50 ms or more [wr261204-z1d.1]", () => {
  const sends = [send('step', 255, 200), send('step', 430, 400)];
  // Stands 60 and 120 count, 49 does not; the gap of 55 counts, 30 does not.
  assert.equal(scriptedExcess({ stands: [60, 49, 120], sends }), 1);
});

test('a stand or a gap of exactly 50 ms counts [wr261204-z1d.1]', () => {
  assert.equal(scriptedExcess({ stands: [50], sends: [] }), 1);
  assert.equal(scriptedExcess({ stands: [50], sends: [send('step', 250, 200)] }), 0);
  assert.equal(scriptedExcess({ stands: [49.9], sends: [] }), 0);
});

test('scriptedExcess is 0, never negative, when the own gaps outnumber the stands [wr261204-z1d.1]', () => {
  const sends = [send('step', 300, 200), send('step', 700, 500)];
  assert.equal(scriptedExcess({ stands: [80], sends }), 0);
  assert.equal(scriptedExcess({ stands: [], sends }), 0);
});

test("a turn's gap is not an own gap [wr261204-z1d.1]", () => {
  assert.equal(scriptedExcess({ stands: [80], sends: [send('turn', 900, 400)] }), 1);
});

test('scriptedExcess takes its threshold from the caller [wr261204-z1d.1]', () => {
  const stands = [60, 120];
  assert.equal(scriptedExcess({ stands, sends: [], ms: 100 }), 1);
  assert.equal(scriptedExcess({ stands, sends: [send('step', 310, 200)], ms: 100 }), 0);
  assert.equal(scriptedExcess({ stands, sends: [send('step', 290, 200)], ms: 100 }), 1);
});
