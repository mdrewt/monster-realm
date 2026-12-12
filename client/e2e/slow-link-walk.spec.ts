import { expect, type Page, test } from '@playwright/test';
import { type Dir, walkPath } from './controls';

// Slow-link walk e2e: a held walk over a link that adds 150 ms each way, through the real
// client, SDK and server.
//
// The page's WebSocket goes through a route that forwards every message, in each direction,
// 150 ms after it arrives (one timer per message with the same delay keeps the order). A
// client that waits for each step's answer before it sends the next sends one step per round
// trip, 300 ms here, and walks at about 3.3 tiles a second at most; the full rate is 5. The
// client measures the link from the answers to its own movement calls, so the setup walk (one
// step at a time, each answered) gives it those answers before the measured walk.
//
// WORLD FACTS (asserted at runtime, loudly): the player spawns on (1,1) in zone 0. The setup
// path South along x=1 to (1,4), East to (2,4), South to (2,5), East to (3,5), South along x=3
// to (3,10), then West along y=10 to (1,10), is walkable and grass-free and avoids the warp on
// (1,5). Row y=10 is walkable and grass-free for x=1..17. The measured walk runs East from
// (1,10), so it is long enough to measure its rate over at least 8 tiles.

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
  step: (d: string) => void;
}

/** One animation frame of the measured walk. */
interface Frame {
  t: number;
  authX: number;
  rejects: number;
}

type Win = Window & {
  __game: () => Snap;
  __slowLinkFrames: Frame[];
  __slowLinkRec: boolean;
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

const snap = (p: Page): Promise<Omit<Snap, 'step'>> =>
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
    };
  });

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

test.describe.configure({ mode: 'serial' });

test('a held walk over a link adding 150 ms each way keeps well above one step in flight, with no input refused [wr261204-d]', async ({
  page,
}) => {
  test.setTimeout(180_000);

  // Installed before the client loads, so its SpacetimeDB connection goes through the link.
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
  await page.waitForFunction(
    () => {
      const g = (window as unknown as Win).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      return a !== null && q !== null && a.x === q.x && a.y === q.y;
    },
    null,
    { timeout: 15_000 },
  );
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
