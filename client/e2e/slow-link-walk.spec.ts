import { expect, type Page, test } from '@playwright/test';
import { type Dir, readWorld, safeTile, walkPath } from './controls';

// Slow-link walk e2e: two held walks over a link that adds 150 ms each way, through the real
// client, SDK and server.
//
// The page's WebSocket goes through a route that forwards every message, in each direction,
// 150 ms after it arrives (one timer per message with the same delay keeps the order). A
// client that waits for each step's answer before it sends the next sends one step per round
// trip, 300 ms here, and walks at about 3.3 tiles a second at most; the full rate is 5. The
// client measures the link from the answers to its own movement calls, so the setup walk (one
// step at a time, each answered) gives it those answers before the held walk.
//
// The first walk measures the rate of a held walk East along the corridor row. The second
// sweeps a held walk back and forth over the tall grass east of the corridor until a wild
// battle starts, and checks that the own avatar stops on the tile the battle starts on: never
// predicted past it, never moved back, no input refused.
//
// WORLD FACTS (asserted at runtime, loudly): the player spawns on (1,1) in zone 0. The setup
// path South along x=1 to (1,4), East to (2,4), South to (2,5), East to (3,5), South along x=3
// to (3,10), then West along y=10 to (1,10), is walkable and grass-free and avoids the warp on
// (1,5). Row y=10 is walkable and grass-free for x=1..17, so the measured walk East from (1,10)
// is long enough to measure its rate over at least 8 tiles. Row y=10 is walkable tall grass,
// warp-free, for x=18..21; the tile past the row's last grass tile is a wall or a plain floor
// tile (a held walk may run one tile past the tile its key comes up on). A step onto tall grass
// starts a wild battle with probability 0.2, whatever came before.

interface Tile {
  x: number;
  y: number;
}

interface Snap {
  identity: string;
  stepMs: number;
  map: { zone_id: number; width: number; height: number; walkable: boolean[]; grass: boolean[] };
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  moveRejectCount: number;
  characters: { entityId: string; tileX: number; tileY: number; action: string }[];
  ongoingBattle: { battleId: string } | null;
  step: (d: string) => void;
  moveEvents: (entityId: string) => MoveEventView[];
}

/** One move event the store keeps for a character, as `__game().moveEvents` answers it: for a
 *  stop, `fromX`/`fromY` are the stop tile. */
interface MoveEventView {
  zoneId: number;
  seq: string;
  kind: string;
  dir: string;
  fromX: number;
  fromY: number;
  fromSlotMs: string;
  prevDir: string;
  acceptedAtMs: string;
}

/** One animation frame of the measured walk. */
interface Frame {
  t: number;
  authX: number;
  rejects: number;
}

/** One animation frame of the grass hunt. */
interface HuntFrame {
  t: number;
  px: number;
  py: number;
  ax: number;
  ay: number;
  rejects: number;
  battle: boolean;
}

type Win = Window & {
  __game: () => Snap;
  __slowLinkFrames: Frame[];
  __slowLinkRec: boolean;
  __slowLinkHunt: HuntFrame[];
  __slowLinkHuntRec: boolean;
};

/** What the route adds to every message, each way. */
const LINK_DELAY_MS = 150;
const SPAWN: Tile = { x: 1, y: 1 };
const CORRIDOR_Y = 10;
const WALK_START_X = 1;
/** The walk's key comes up once the predicted tile reaches this x; the walk ends at most one
 *  tile past it, inside the corridor. */
const WALK_TARGET_X = 16;
/** The fewest tiles the rate is measured over. */
const MIN_MEASURED_TILES = 8;
/** The last grass-free x on the corridor row; nothing in the walk may pass it. */
const CORRIDOR_LAST_X = 17;
/** The tall-grass tiles of the corridor row that the world facts name. */
const GRASS_FIRST_X = 18;
const GRASS_LAST_X = 21;
/** The most grass steps the hunt takes before it fails: at 0.2 a step, 48 grass steps start no
 *  battle with probability 0.8^48, about 2e-5. */
const MAX_GRASS_STEPS = 48;
/** How long the key stays down once the battle shows, counted on the recorder's frames. */
const HOLD_AFTER_BATTLE_MS = 1_000;
/** The setup walk after the first (measured) step South from the spawn. */
const SETUP_PATH: readonly Dir[] = [
  'South',
  'South',
  'East',
  'South',
  'East',
  'South',
  'South',
  'South',
  'South',
  'South',
  'West',
  'West',
];
/** Every tile the setup walk stands on, the spawn included. */
const SETUP_TILES: readonly Tile[] = [
  { x: 1, y: 1 },
  { x: 1, y: 2 },
  { x: 1, y: 3 },
  { x: 1, y: 4 },
  { x: 2, y: 4 },
  { x: 2, y: 5 },
  { x: 3, y: 5 },
  { x: 3, y: 6 },
  { x: 3, y: 7 },
  { x: 3, y: 8 },
  { x: 3, y: 9 },
  { x: 3, y: 10 },
  { x: 2, y: 10 },
  { x: 1, y: 10 },
];

/** The plain fields of `__game()`, without its functions. */
type SnapData = Omit<Snap, 'step' | 'moveEvents'>;

const snap = (p: Page): Promise<SnapData> =>
  p.evaluate(() => {
    const g = (window as unknown as Win).__game();
    return {
      identity: g.identity,
      stepMs: g.stepMs,
      map: g.map,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      moveRejectCount: g.moveRejectCount,
      characters: g.characters,
      ongoingBattle: g.ongoingBattle,
    };
  });

/** The page's clock, the one its animation frames are stamped with. */
const pageNow = (p: Page): Promise<number> => p.evaluate(() => performance.now());

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => Snap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null && g.ownPredictedTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** Waits until the own character is at rest: authoritative tile = predicted tile, row Idle. */
async function atRest(p: Page, timeout: number): Promise<void> {
  await p.waitForFunction(
    () => {
      const g = (window as unknown as Win).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      const me = g.characters.find((c) => c.entityId === g.ownEntityId);
      return (
        a !== null &&
        q !== null &&
        a.x === q.x &&
        a.y === q.y &&
        me !== undefined &&
        me.action === 'Idle'
      );
    },
    null,
    { timeout },
  );
}

/** Waits until the predicted tile equals the authoritative tile (the row's action unread). */
async function predictedIsAuth(p: Page, timeout: number): Promise<void> {
  await p.waitForFunction(
    () => {
      const g = (window as unknown as Win).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      return a !== null && q !== null && a.x === q.x && a.y === q.y;
    },
    null,
    { timeout },
  );
}

/** Routes the page's WebSocket through the link that delays every message 150 ms each way.
 *  Installed before the client loads, so its SpacetimeDB connection goes through the link. */
async function installSlowLink(page: Page): Promise<void> {
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      // e2e-lint-ok: the link delay is the behaviour under test
      setTimeout(() => {
        try {
          server.send(m);
        } catch {
          // The page closed while the message was on the link.
        }
      }, LINK_DELAY_MS);
    });
    server.onMessage((m) => {
      // e2e-lint-ok: the link delay is the behaviour under test
      setTimeout(() => {
        try {
          ws.send(m);
        } catch {
          // The page closed while the message was on the link.
        }
      }, LINK_DELAY_MS);
    });
  });
}

/** Loads the client over the slow link, asserts the world preconditions and the link's delay,
 *  and walks the setup path one answered step at a time. Returns the snapshot at rest on
 *  (1,10). */
async function walkToCorridor(page: Page): Promise<SnapData> {
  await installSlowLink(page);
  await page.goto('/');
  await ready(page);

  // World preconditions, read from the zone map the client holds.
  const w0 = await snap(page);
  expect(w0.map.zone_id, 'precondition: the player spawns in zone 0').toBe(0);
  expect(w0.ownAuthTile, 'precondition: the player spawns on (1,1)').toEqual(SPAWN);
  const safe = (t: Tile): boolean => {
    const i = t.y * w0.map.width + t.x;
    return w0.map.walkable[i] === true && w0.map.grass[i] !== true;
  };
  for (const t of SETUP_TILES) {
    if (!safe(t)) {
      throw new Error(
        `slow-link-walk precondition: setup tile (${t.x}, ${t.y}) must be walkable and grass-free`,
      );
    }
  }
  for (let x = WALK_START_X; x <= CORRIDOR_LAST_X; x += 1) {
    if (!safe({ x, y: CORRIDOR_Y })) {
      throw new Error(
        `slow-link-walk precondition: (${x}, ${CORRIDOR_Y}) must be walkable and grass-free`,
      );
    }
  }

  // PRECONDITION (the link really is slow): one step call to the authoritative row showing it,
  // timed in the page. It crosses the link twice, so it takes at least 2 x 150 ms.
  await atRest(page, 15_000);
  const answerMs = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const w = window as unknown as Win;
        const from = w.__game().ownAuthTile;
        if (from === null) {
          reject(new Error('no authoritative own tile before the timed step'));
          return;
        }
        const t0 = performance.now();
        w.__game().step('South');
        const poll = (): void => {
          const t = w.__game().ownAuthTile;
          if (t !== null && (t.x !== from.x || t.y !== from.y)) {
            resolve(performance.now() - t0);
          } else if (performance.now() - t0 > 10_000) {
            reject(new Error('the timed step did not land within 10 s'));
          } else {
            requestAnimationFrame(poll);
          }
        };
        requestAnimationFrame(poll);
      }),
  );
  expect(
    answerMs,
    'precondition: over the delayed link a step takes at least 300 ms to show on the ' +
      'authoritative row; a faster answer means the route is not delaying the socket',
  ).toBeGreaterThanOrEqual(300);
  expect((await snap(page)).ownAuthTile, 'the timed step lands on (1,2)').toEqual({ x: 1, y: 2 });

  // The rest of the setup walk, one answered step at a time.
  expect(await walkPath(page, SETUP_PATH, 'slow-link setup walk')).toBe('arrived');
  await atRest(page, 15_000);
  const start = await snap(page);
  expect(start.ownAuthTile, 'the measured walk starts on (1,10)').toEqual({
    x: WALK_START_X,
    y: CORRIDOR_Y,
  });
  return start;
}

test.describe.configure({ mode: 'serial' });

test('a held walk over a link adding 150 ms each way keeps well above one step in flight, with no input refused [wr261204-d]', async ({
  page,
}) => {
  test.setTimeout(180_000);

  const start = await walkToCorridor(page);
  const rejects0 = start.moveRejectCount;
  expect(typeof rejects0, '__game() exposes a numeric moveRejectCount').toBe('number');

  // Per-frame recorder: the page's clock, the authoritative x and the refusal count.
  await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__slowLinkFrames = [];
    w.__slowLinkRec = true;
    const sample = (t: number): void => {
      if (!w.__slowLinkRec) return;
      const g = w.__game();
      if (g.ownAuthTile !== null) {
        w.__slowLinkFrames.push({ t, authX: g.ownAuthTile.x, rejects: g.moveRejectCount });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  // The page must hold keyboard focus for the whole hold: a window blur releases held keys.
  await page.bringToFront();
  await page.keyboard.down('ArrowRight');
  await page.waitForFunction(
    (want: number) => {
      const q = (window as unknown as Win).__game().ownPredictedTile;
      return q !== null && q.x >= want;
    },
    WALK_TARGET_X,
    { timeout: 30_000 },
  );
  // Read just BEFORE the key goes up, on the recorder's clock, so the measured span can only
  // be shorter than the hold.
  const release = await page.evaluate(() => {
    const g = (window as unknown as Win).__game();
    return { t: performance.now(), predictedX: g.ownPredictedTile?.x ?? Number.NaN };
  });
  await page.keyboard.up('ArrowRight');
  await predictedIsAuth(page, 15_000);
  const frames = await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__slowLinkRec = false;
    return w.__slowLinkFrames.slice();
  });
  const end = await snap(page);

  // 1. Speed: the frames where the authoritative x changed while the key was down. The row is the
  // zone tick's sample, so one change may carry more than one tile: the rate counts tiles.
  const changes: Frame[] = [];
  for (let i = 1; i < frames.length; i += 1) {
    const f = frames[i];
    const prev = frames[i - 1];
    if (f !== undefined && prev !== undefined && f.authX !== prev.authX && f.t <= release.t) {
      changes.push(f);
    }
  }
  // From the third change on: the first two are where the walk is still filling the link.
  const third = changes[2];
  const last = changes[changes.length - 1];
  if (third === undefined || last === undefined) {
    throw new Error(
      'precondition: at least three authoritative changes before the key release (changes: ' +
        `${changes.length})`,
    );
  }
  const tiles = last.authX - third.authX;
  expect(
    tiles,
    `precondition: at least ${MIN_MEASURED_TILES} tiles from the third change ` +
      `(x=${third.authX}) to the last change before the key release (x=${last.authX})`,
  ).toBeGreaterThanOrEqual(MIN_MEASURED_TILES);
  const rate = (tiles * 1000) / (last.t - third.t);
  // Over N >= 8 tiles, with up to one 200 ms tick of sampling error on the span: the full rate
  // (one tile per 200 ms) measures at least N / (0.2 N + 0.2) >= 8 / 1.8 = 4.44 tiles/s, and one
  // step per 300 ms round trip measures at most N / (0.3 N - 0.2) <= 8 / 2.2 = 3.64 tiles/s.
  expect(
    rate,
    `a held walk over a 150 ms link moves at ${rate.toFixed(2)} tiles/s (${tiles} tiles in ` +
      `${Math.round(last.t - third.t)} ms); a client that waits for each answer sends one step ` +
      'per 300 ms round trip (3.3 tiles/s at most) and the full rate is 5',
  ).toBeGreaterThanOrEqual(4);

  // 2. No input of the walk is refused.
  expect(end.moveRejectCount, 'the server refuses none of the walk inputs').toBe(rejects0);
  const lastFrame = frames[frames.length - 1];
  expect(lastFrame?.rejects, 'no refusal shows during the walk either').toBe(rejects0);

  // 3. The character stops on the tile predicted at the release, or one beyond it: the client
  // may predict and send one more step between that read and the key going up. Any further
  // means steps kept going after the release; any shorter means an accepted step was lost.
  const endTile = end.ownAuthTile;
  if (endTile === null) throw new Error('the own character row went missing after the walk');
  expect(endTile.y, 'the walk stays on the corridor row').toBe(CORRIDOR_Y);
  expect(
    endTile.x,
    'the walk does not end short of the tile predicted at the release',
  ).toBeGreaterThanOrEqual(release.predictedX);
  expect(endTile.x, 'the walk ends at most one tile past the release').toBeLessThanOrEqual(
    release.predictedX + 1,
  );
});

test('a held walk over a link adding 150 ms each way into tall grass stops on the tile where the wild battle starts, with no backward move and no input refused [wr261204-m.1]', async ({
  page,
}) => {
  test.setTimeout(300_000);

  await walkToCorridor(page);

  // World preconditions of the grass, read from the zone map the client holds.
  const { map } = await readWorld(page);
  const rowIndex = (x: number): number => CORRIDOR_Y * map.width + x;
  const isWarp = (x: number): boolean =>
    (map.warps ?? []).some((w) => w.from.x === x && w.from.y === CORRIDOR_Y);
  const isGrass = (x: number): boolean =>
    x >= 0 &&
    x < map.width &&
    map.walkable[rowIndex(x)] === true &&
    map.grass[rowIndex(x)] === true &&
    !isWarp(x);
  for (let x = GRASS_FIRST_X; x <= GRASS_LAST_X; x += 1) {
    if (!isGrass(x)) {
      throw new Error(
        `slow-link-walk precondition: (${x}, ${CORRIDOR_Y}) must be walkable tall grass, no warp`,
      );
    }
  }
  let lastGrassX = GRASS_LAST_X;
  while (isGrass(lastGrassX + 1)) lastGrassX += 1;
  const beyond: Tile = { x: lastGrassX + 1, y: CORRIDOR_Y };
  const beyondWalkable = beyond.x < map.width && map.walkable[rowIndex(beyond.x)] === true;
  if (beyondWalkable && !safeTile(map, beyond)) {
    throw new Error(
      `slow-link-walk precondition: (${beyond.x}, ${CORRIDOR_Y}), past the last grass tile, must ` +
        'be a wall or a plain floor tile (no warp, no water): a held walk may run one tile past ' +
        'the tile its key comes up on',
    );
  }
  /** The tall-grass tiles a walk along the corridor row enters going from `fromX` to `toX`. */
  const grassEntered = (fromX: number, toX: number): number => {
    let n = 0;
    const d = Math.sign(toX - fromX);
    for (let x = fromX + d; d !== 0 && x !== toX + d; x += d) if (isGrass(x)) n += 1;
    return n;
  };

  // To the floor tile just west of the grass, one answered step at a time.
  const toEdge = Array.from({ length: CORRIDOR_LAST_X - WALK_START_X }, (): Dir => 'East');
  expect(await walkPath(page, toEdge, 'slow-link walk to the grass edge')).toBe('arrived');
  await atRest(page, 15_000);
  const edge = await snap(page);
  expect(edge.ownAuthTile, 'the hunt starts on the floor tile west of the grass').toEqual({
    x: CORRIDOR_LAST_X,
    y: CORRIDOR_Y,
  });
  expect(edge.ongoingBattle, 'precondition: no battle before the hunt').toBeNull();
  const rejects0 = edge.moveRejectCount;
  expect(typeof rejects0, '__game() exposes a numeric moveRejectCount').toBe('number');

  // Per-frame recorder: the page's clock, the predicted and authoritative tiles, the refusal
  // count and whether a battle is up.
  await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__slowLinkHunt = [];
    w.__slowLinkHuntRec = true;
    const sample = (t: number): void => {
      if (!w.__slowLinkHuntRec) return;
      const g = w.__game();
      const q = g.ownPredictedTile;
      const a = g.ownAuthTile;
      if (q !== null && a !== null) {
        w.__slowLinkHunt.push({
          t,
          px: q.x,
          py: q.y,
          ax: a.x,
          ay: a.y,
          rejects: g.moveRejectCount,
          battle: g.ongoingBattle !== null,
        });
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });

  // The hunt: sweep East to the last grass tile and West back to the corridor's last tile, each
  // sweep from rest, until a battle is up.
  let east = true;
  let grassSteps = 0;
  let sweeps = 0;
  let found: { downT: number; east: boolean; fromX: number; keyDown: boolean } | undefined;
  while (found === undefined) {
    if (grassSteps >= MAX_GRASS_STEPS) {
      throw new Error(
        `no wild battle after ${grassSteps} grass steps over ${sweeps} sweeps (bound ` +
          `${MAX_GRASS_STEPS}; at 0.2 a step this happens with probability about 2e-5)`,
      );
    }
    const from = (await snap(page)).ownAuthTile;
    if (from === null) throw new Error('the own character row went missing during the hunt');
    const key = east ? 'ArrowRight' : 'ArrowLeft';
    const target = east ? lastGrassX : CORRIDOR_LAST_X;
    sweeps += 1;
    const label = `sweep ${sweeps} ${east ? 'East' : 'West'} from x=${from.x}`;
    const downT = await pageNow(page);
    // The page must hold keyboard focus for the whole hold: a window blur releases held keys.
    await page.bringToFront();
    await page.keyboard.down(key);
    const first = await page
      .waitForFunction(
        (a: { target: number; east: boolean }) => {
          const g = (window as unknown as Win).__game();
          if (g.ongoingBattle !== null) return 'battle';
          const q = g.ownPredictedTile;
          if (q === null) return false;
          return (a.east ? q.x >= a.target : q.x <= a.target) ? 'target' : false;
        },
        { target, east },
        { timeout: 30_000 },
      )
      .then((h) => h.jsonValue() as Promise<'battle' | 'target'>)
      .catch(() => {
        throw new Error(`${label}: neither a battle nor x=${target} within 30 s`);
      });
    if (first === 'battle') {
      found = { downT, east, fromX: from.x, keyDown: true };
      break;
    }
    await page.keyboard.up(key);
    const settled = await page
      .waitForFunction(
        () => {
          const g = (window as unknown as Win).__game();
          if (g.ongoingBattle !== null) return 'battle';
          const a = g.ownAuthTile;
          const q = g.ownPredictedTile;
          const me = g.characters.find((c) => c.entityId === g.ownEntityId);
          const rest =
            a !== null &&
            q !== null &&
            a.x === q.x &&
            a.y === q.y &&
            me !== undefined &&
            me.action === 'Idle';
          return rest ? 'rest' : false;
        },
        null,
        { timeout: 15_000 },
      )
      .then((h) => h.jsonValue() as Promise<'battle' | 'rest'>)
      .catch(() => {
        throw new Error(`${label}: neither a battle nor rest within 15 s of the key release`);
      });
    if (settled === 'battle') {
      found = { downT, east, fromX: from.x, keyDown: false };
      break;
    }
    const to = (await snap(page)).ownAuthTile;
    if (to === null) throw new Error('the own character row went missing during the hunt');
    grassSteps += grassEntered(from.x, to.x);
    east = !east;
  }
  const final = found;
  if (final === undefined) throw new Error('the hunt ended without a battle');

  // The key that was down stays down for a second of recorded frames after the battle shows.
  const battleT = await pageNow(page);
  await page.waitForFunction(
    (want: number) => {
      const f = (window as unknown as Win).__slowLinkHunt;
      const last = f[f.length - 1];
      return last !== undefined && last.t >= want;
    },
    battleT + HOLD_AFTER_BATTLE_MS,
    { timeout: 15_000 },
  );
  if (final.keyDown) await page.keyboard.up(final.east ? 'ArrowRight' : 'ArrowLeft');
  await predictedIsAuth(page, 15_000);
  const frames = await page.evaluate(() => {
    const w = window as unknown as Win;
    w.__slowLinkHuntRec = false;
    return w.__slowLinkHunt.slice();
  });
  const end = await snap(page);

  // The battle started.
  expect(end.ongoingBattle, 'precondition: a wild battle is up after the hunt').not.toBeNull();

  // The tile the server started the battle on: the stop tile of the `StopEncounter` move event it
  // published for the own character with the battle. The event and the battle row come from the
  // same reducer call; the inputs the battle still admits (two at most) each add one `Move`
  // event after it, so it stays among the eight the store keeps.
  const ownId = end.ownEntityId;
  if (ownId === null) throw new Error('the own entity id went missing after the battle');
  const encounter = await page
    .waitForFunction(
      (id: string) => {
        const events = (window as unknown as Win).__game().moveEvents(id);
        const stops = events.filter((e) => e.kind === 'StopEncounter');
        return stops[stops.length - 1] ?? false;
      },
      ownId,
      { timeout: 10_000 },
    )
    .then((h) => h.jsonValue() as Promise<MoveEventView>)
    .catch(async () => {
      const kinds = await page.evaluate(
        (id: string) =>
          (window as unknown as Win)
            .__game()
            .moveEvents(id)
            .map((e) => e.kind),
        ownId,
      );
      throw new Error(
        'precondition: the store keeps a StopEncounter move event for the own character after ' +
          `the battle starts (kept kinds: [${kinds.join(', ')}])`,
      );
    });
  const battleTile: Tile = { x: encounter.fromX, y: encounter.fromY };

  const stop = end.ownAuthTile;
  if (stop === null) throw new Error('the own character row went missing after the battle');
  grassSteps += grassEntered(final.fromX, stop.x);
  const finalDir = final.east ? 'East' : 'West';
  const sweepFrames = frames.filter((f) => f.t >= final.downT);
  expect(sweepFrames.length, 'the recorder holds frames of the final sweep').toBeGreaterThan(0);

  // No backward move: over the final sweep the predicted x never moves against its direction,
  // and the predicted tile stays on the corridor row.
  const backward = sweepFrames.find((f, i) => {
    const prev = sweepFrames[i - 1];
    return prev !== undefined && (final.east ? f.px < prev.px : f.px > prev.px);
  });
  expect(
    backward === undefined ? null : `x=${backward.px} at t=${Math.round(backward.t)}`,
    `the predicted avatar never moves against the ${finalDir} sweep`,
  ).toBeNull();
  const offRow = sweepFrames.find((f) => f.py !== CORRIDOR_Y);
  expect(
    offRow === undefined ? null : `(${offRow.px},${offRow.py}) at t=${Math.round(offRow.t)}`,
    'the predicted avatar stays on the corridor row',
  ).toBeNull();

  // Stops on the battle's tile: it is tall grass on the corridor row, and the authoritative tile,
  // the predicted tile and the furthest the final sweep was ever predicted are all that tile.
  expect(battleTile.y, 'the battle starts on the corridor row').toBe(CORRIDOR_Y);
  expect(
    isGrass(battleTile.x),
    `the battle's tile (${battleTile.x}, ${battleTile.y}) is tall grass`,
  ).toBe(true);
  expect(stop, "the avatar's authoritative tile is the battle's tile").toEqual(battleTile);
  expect(end.ownPredictedTile, "the avatar's predicted tile is the battle's tile").toEqual(
    battleTile,
  );
  const xs = sweepFrames.map((f) => f.px);
  const furthest = final.east ? Math.max(...xs) : Math.min(...xs);
  expect(furthest, `the ${finalDir} sweep is never predicted past the battle's tile`).toBe(
    battleTile.x,
  );

  // No input refused: none at the end and none on any recorded frame.
  expect(end.moveRejectCount, 'the server refuses none of the hunt inputs').toBe(rejects0);
  const mostRejects = Math.max(...frames.map((f) => f.rejects));
  expect(mostRejects, 'no refusal shows on any recorded frame').toBe(rejects0);

  // Recorded, not asserted: the longest the predicted tile stood still in the final sweep,
  // between its first advance and its arrival on the stop tile.
  let pauseMs = 0;
  let lastChangeT: number | undefined;
  let prevX = sweepFrames[0]?.px;
  for (const f of sweepFrames) {
    if (f.px !== prevX) {
      if (lastChangeT !== undefined) pauseMs = Math.max(pauseMs, f.t - lastChangeT);
      lastChangeT = f.t;
      prevX = f.px;
    }
    if (f.px === battleTile.x) break;
  }
  const line =
    `[slow-link encounter] pause before the stop step: ${Math.round(pauseMs)} ms, ` +
    `grass steps walked: ${grassSteps}, sweeps: ${sweeps}`;
  test.info().annotations.push({ type: 'slow-link encounter', description: line });
  console.log(line);
});
