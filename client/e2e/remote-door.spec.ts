import { type Browser, chromium, expect, type Page, test } from '@playwright/test';
import { LINGER_MS, PREFETCH_TILES } from '../src/net/worldScope';
import type { RawTileMap } from '../src/render/map';
import { type Dir, safeTile, walkPath } from './controls';

// Remote door e2e: a second player watches a walker go through the warp on (1,5) between zone 0
// and zone 1. Each test launches its own browser with two fresh players (both spawn on (1,1) in
// zone 0) and closes it in a `finally`.
//  1. Leaving, watcher on the spawn (it also holds zone 1): the walker is drawn along its walk to
//     the warp tile, last drawn exactly on it, kept after its row changed zone, then gone.
//  2. Leaving, watcher out of prefetch range (it holds zone 0 only): the same drawing, kept after
//     the watcher's store dropped the row.
//  3. Arriving, watcher already in zone 1: the walker is first drawn on the arrival tile and walks
//     on from there, standing in the doorway no longer than its own screen shows it standing.
//  4. Signing out, watcher beside it: the walker's page closes; the watcher draws it on its tile
//     on every frame until it is gone and never draws it again. The flow only: which date the
//     watcher drops it at is proved on an injected clock (`remoteTimeline.test.ts`), and no hook
//     shows this test the leave event the server publishes with the delete.
// Everything is read from `window.__game()` once per animation frame; every duration is a
// difference of one page's own `requestAnimationFrame` timestamps.
//
// WORLD FACTS (asserted at runtime, loudly): column x=1 is safe for y=2..4 in zone 0 and (1,5) is a
// warp into zone 1, landing on (1,5); the y=1 corridor is safe for x=1..3 in zone 0; in zone 1,
// row y=5 is safe for x=2..4 and column x=1 for y=6..8.

interface Tile {
  x: number;
  y: number;
}

/** The slice of `__game()` these tests read. */
interface DoorHook {
  map: RawTileMap;
  identity: string;
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  ownSync: { zoneId: number } | null;
  presenceCount: number;
  characters: { entityId: string; zoneId: number; tileX: number; tileY: number }[];
  rendered: { entityId: string; x: number; y: number }[];
  clock: () => { watcher: 'on' | 'off' };
}
type DoorWindow = { __game: () => DoorHook };

/** One watcher frame: where it draws the walker (null when it does not) and its row for it. */
interface EndFrame {
  t: number;
  drawn: Tile | null;
  row: { zoneId: number; x: number; y: number } | null;
}

/** One walker frame: where its own screen draws it and the zone of its own row. */
interface OwnFrame {
  t: number;
  drawn: Tile | null;
  zone: number | null;
}

/** "Drawn on the tile", in tiles. */
const ON_TILE_EPS = 1e-6;
/** "Drawn off the arrival tile": more than 1/32 tile past it. */
const STAND_EPS = 1 / 32;
/** The doorway stand the watcher may add to the walker's own: the criterion's bound is 50 ms,
 *  measured by the rig; before the change the stand was 266-367 ms. 120 leaves room for two 60 Hz
 *  frames on each page and the headless frame clock. */
const ARRIVAL_STAND_MAX_MS = 120;
const SPAWN: Tile = { x: 1, y: 1 };
/** The warp source in zone 0. */
const WARP_FROM: Tile = { x: 1, y: 5 };
/** Where the warp lands in zone 1. */
const ARRIVAL: Tile = { x: 1, y: 5 };
/** The watcher's post on the y=1 corridor in test 2, out of prefetch range of the warp. */
const FAR_POST: Tile = { x: 3, y: 1 };
/** The watcher's post in zone 1 in test 3: off the walker's column, 3 tiles from the arrival. */
const ZONE1_POST: Tile = { x: 4, y: 5 };
/** How far past the arrival tile the walker walks on in test 3. */
const ARRIVAL_WALK_ON = 2;

const manhattan = (a: Tile, b: Tile): number => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

const onTile = (d: Tile | null | undefined, tile: Tile, eps: number): boolean =>
  d !== null && d !== undefined && Math.abs(d.x - tile.x) <= eps && Math.abs(d.y - tile.y) <= eps;

/** Drawn on the arrival column, more than STAND_EPS south of the arrival tile. */
const pastArrival = (d: Tile | null): boolean =>
  d !== null && Math.abs(d.x - ARRIVAL.x) <= STAND_EPS && d.y - ARRIVAL.y > STAND_EPS;

const doorSnap = (p: Page): Promise<Omit<DoorHook, 'clock'>> =>
  p.evaluate(() => {
    const g = (window as unknown as DoorWindow).__game();
    return {
      map: g.map,
      identity: g.identity,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      ownSync: g.ownSync === null ? null : { zoneId: g.ownSync.zoneId },
      presenceCount: g.presenceCount,
      characters: g.characters.map((c) => ({
        entityId: c.entityId,
        zoneId: c.zoneId,
        tileX: c.tileX,
        tileY: c.tileY,
      })),
      rendered: g.rendered.map((r) => ({ entityId: r.entityId, x: r.x, y: r.y })),
    };
  });

/** What a page's own row and its view of `id` look like now, for a failure message. */
async function seen(p: Page, id: string | null): Promise<string> {
  const s = await doorSnap(p);
  return JSON.stringify({
    zone: s.map.zone_id,
    ownAuthTile: s.ownAuthTile,
    ownZone: s.ownSync?.zoneId ?? null,
    row: id === null ? null : (s.characters.find((c) => c.entityId === id) ?? null),
    drawn: id === null ? null : (s.rendered.find((r) => r.entityId === id) ?? null),
  });
}

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => DoorHook };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** Two fresh players in two contexts of `browser`, joined, each counting two players. */
async function twoPlayers(browser: Browser): Promise<{ walker: Page; watcher: Page }> {
  const pages: Page[] = [];
  for (let i = 0; i < 2; i += 1) {
    const p = await (await browser.newContext()).newPage();
    await p.goto('/');
    await ready(p);
    pages.push(p);
  }
  for (const p of pages) {
    await p.waitForFunction(
      () => (window as unknown as DoorWindow).__game().presenceCount === 2,
      null,
      { timeout: 30_000 },
    );
  }
  return { walker: pages[0] as Page, watcher: pages[1] as Page };
}

/** Skips the test unless the watcher's build draws remotes with the watcher. */
async function skipUnlessWatcher(p: Page): Promise<void> {
  const flag = await p.evaluate(() => (window as unknown as DoorWindow).__game().clock().watcher);
  expect(['on', 'off'], 'the hook reports which renderer draws remotes').toContain(flag);
  test.skip(
    flag !== 'on',
    'the test needs the watcher, which a build started with VITE_MR_REMOTE_WATCHER=off turns off',
  );
}

/** Waits until the watcher holds the walker's row on `tile` and draws it at rest there. */
async function drawnAtRest(watcher: Page, id: string, tile: Tile): Promise<void> {
  await watcher
    .waitForFunction(
      (a: { id: string; x: number; y: number; eps: number }) => {
        const g = (window as unknown as DoorWindow).__game();
        const c = g.characters.find((d) => d.entityId === a.id);
        const r = g.rendered.find((d) => d.entityId === a.id);
        return (
          c !== undefined &&
          c.tileX === a.x &&
          c.tileY === a.y &&
          r !== undefined &&
          Math.abs(r.x - a.x) <= a.eps &&
          Math.abs(r.y - a.y) <= a.eps
        );
      },
      { id, x: tile.x, y: tile.y, eps: ON_TILE_EPS },
      { timeout: 15_000 },
    )
    .catch(async (err: unknown) => {
      throw new Error(
        `the watcher never drew the walker at rest on (${tile.x},${tile.y}); it sees ` +
          `${await seen(watcher, id)}: ${(err as Error).message}`,
      );
    });
}

/** Waits until the page is at rest and its own screen draws it on its authoritative tile;
 *  returns that tile. */
async function ownRest(p: Page): Promise<Tile> {
  const handle = await p
    .waitForFunction(
      (eps: number) => {
        const g = (window as unknown as DoorWindow).__game();
        const a = g.ownAuthTile;
        const q = g.ownPredictedTile;
        const r = g.rendered.find((e) => e.entityId === g.ownEntityId);
        if (a === null || q === null || r === undefined || a.x !== q.x || a.y !== q.y) return false;
        return Math.abs(r.x - a.x) <= eps && Math.abs(r.y - a.y) <= eps
          ? { x: a.x, y: a.y }
          : false;
      },
      ON_TILE_EPS,
      { timeout: 10_000, polling: 'raf' },
    )
    .catch(async (err: unknown) => {
      throw new Error(
        `the page never came to rest on its own tile; it sees ${await seen(p, null)}: ` +
          `${(err as Error).message}`,
      );
    });
  return (await handle.jsonValue()) as Tile;
}

/** Resolves after `ms` on the page's own animation frames. */
const rafWait = (p: Page, ms: number): Promise<void> =>
  p.evaluate(
    (wait: number) =>
      new Promise<void>((resolve) => {
        const t0 = performance.now();
        const tick = (): void => {
          if (performance.now() - t0 >= wait) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    ms,
  );

/** Starts the watcher's per-frame recorder for the walker `id`. */
async function recordEnd(watcher: Page, id: string): Promise<void> {
  await watcher.evaluate((entityId: string) => {
    const w = window as unknown as DoorWindow & { __endFrames: EndFrame[]; __endRec: boolean };
    w.__endFrames = [];
    w.__endRec = true;
    const sample = (t: number): void => {
      if (!w.__endRec) return;
      const g = w.__game();
      const c = g.characters.find((d) => d.entityId === entityId);
      const r = g.rendered.find((d) => d.entityId === entityId);
      w.__endFrames.push({
        t,
        drawn: r === undefined ? null : { x: r.x, y: r.y },
        row: c === undefined ? null : { zoneId: c.zoneId, x: c.tileX, y: c.tileY },
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }, id);
}

/** Stops the watcher's recorder and returns its frames. */
const stopEnd = (watcher: Page): Promise<EndFrame[]> =>
  watcher.evaluate(() => {
    const w = window as unknown as { __endFrames: EndFrame[]; __endRec: boolean };
    w.__endRec = false;
    return w.__endFrames.slice();
  });

/** Starts the walker's per-frame recorder of its own drawn position and own zone. */
async function recordOwn(walker: Page): Promise<void> {
  await walker.evaluate(() => {
    const w = window as unknown as DoorWindow & { __ownFrames: OwnFrame[]; __ownRec: boolean };
    w.__ownFrames = [];
    w.__ownRec = true;
    const sample = (t: number): void => {
      if (!w.__ownRec) return;
      const g = w.__game();
      const r = g.rendered.find((e) => e.entityId === g.ownEntityId);
      w.__ownFrames.push({
        t,
        drawn: r === undefined ? null : { x: r.x, y: r.y },
        zone: g.ownSync?.zoneId ?? null,
      });
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

/** Stops the walker's recorder and returns its frames. */
const stopOwn = (walker: Page): Promise<OwnFrame[]> =>
  walker.evaluate(() => {
    const w = window as unknown as { __ownFrames: OwnFrame[]; __ownRec: boolean };
    w.__ownRec = false;
    return w.__ownFrames.slice();
  });

/** The drawn distance from `start` along the walk, in tiles, of every frame that draws the
 *  walker. */
const alongOf = (
  frames: readonly EndFrame[],
  axis: 'x' | 'y',
  start: number,
  dir: 1 | -1,
): { t: number; v: number }[] =>
  frames.flatMap((f) => (f.drawn === null ? [] : [{ t: f.t, v: (f.drawn[axis] - start) * dir }]));

/** Every pair of consecutive drawn frames where the walker goes back by more than 1e-3 tile. */
const backwardIn = (along: readonly { t: number; v: number }[]): string[] =>
  along.flatMap((cur, i) => {
    const prev = along[i - 1];
    return prev !== undefined && cur.v - prev.v < -1e-3
      ? [`${prev.v.toFixed(4)} -> ${cur.v.toFixed(4)} at ${Math.round(cur.t)}`]
      : [];
  });

/** How many distinct positions between two tiles the watcher drew. */
const fractionalCount = (along: readonly { t: number; v: number }[]): number =>
  new Set(
    along
      .filter((p) => {
        const f = p.v - Math.floor(p.v);
        return f > ON_TILE_EPS && f < 1 - ON_TILE_EPS;
      })
      .map((p) => p.v.toFixed(6)),
  ).size;

/** Asserts the zone-0 world facts of the door walk on `map` and returns the warp's zone. */
function doorFacts(map: RawTileMap): number {
  expect(map.zone_id, 'precondition: the walker spawns in zone 0').toBe(0);
  for (let y = SPAWN.y + 1; y < WARP_FROM.y; y += 1) {
    expect(safeTile(map, { x: WARP_FROM.x, y }), `precondition: (1,${y}) is safe`).toBe(true);
  }
  const warp = (map.warps ?? []).find((w) => w.from.x === WARP_FROM.x && w.from.y === WARP_FROM.y);
  if (warp === undefined) throw new Error('precondition: zone 0 has a warp on (1,5)');
  expect(warp.to_zone, 'precondition: the warp on (1,5) leads into another zone').not.toBe(
    map.zone_id,
  );
  return warp.to_zone;
}

/** The walker holds ArrowDown from its tile until its own row is in `zone`, then releases. */
async function holdDownUntilZone(walker: Page, zone: number): Promise<void> {
  // The walker's window keeps focus for the whole hold: a blur releases held keys.
  await walker.bringToFront();
  await walker.keyboard.down('ArrowDown');
  try {
    await walker
      .waitForFunction(
        (z: number) => (window as unknown as DoorWindow).__game().ownSync?.zoneId === z,
        zone,
        { timeout: 20_000 },
      )
      .catch(async (err: unknown) => {
        throw new Error(
          `the walker held ArrowDown and never reached zone ${zone}; it sees ` +
            `${await seen(walker, null)}: ${(err as Error).message}`,
        );
      });
  } finally {
    await walker.keyboard.up('ArrowDown');
  }
}

/** Waits until the watcher no longer draws the walker. */
async function undrawn(watcher: Page, id: string): Promise<void> {
  await watcher
    .waitForFunction(
      (entityId: string) =>
        !(window as unknown as DoorWindow).__game().rendered.some((e) => e.entityId === entityId),
      id,
      { timeout: 15_000, polling: 'raf' },
    )
    .catch(async (err: unknown) => {
      throw new Error(
        `the walker warped out of zone 0 and the watcher still draws it; it sees ` +
          `${await seen(watcher, id)}: ${(err as Error).message}`,
      );
    });
}

/** The watcher's drawing of a walk from the spawn onto the warp tile and out of zone 0. */
function expectDrawnToTheDoor(frames: readonly EndFrame[]): void {
  const along = alongOf(frames, 'y', SPAWN.y, 1);
  const warpAlong = WARP_FROM.y - SPAWN.y;
  expect(along.length, 'ANTI-VACUITY: the watcher drew the walker').toBeGreaterThan(0);
  expect(backwardIn(along), 'the watcher never draws the walker backward').toEqual([]);
  expect(
    along.filter((p) => p.v > warpAlong + 1e-3).map((p) => `${p.v} at ${Math.round(p.t)}`),
    'the watcher never draws the walker past the warp tile',
  ).toEqual([]);
  const drawnFrames = frames.filter((f) => f.drawn !== null);
  const lastDrawn = drawnFrames[drawnFrames.length - 1];
  expect(
    onTile(lastDrawn?.drawn, WARP_FROM, ON_TILE_EPS),
    `the last frame that draws the walker draws it on the warp tile (1,5): ${JSON.stringify(lastDrawn)}`,
  ).toBe(true);
  expect(
    frames.some((f) => f.drawn !== null && (f.row === null || f.row.zoneId !== 0)),
    'ANTI-VACUITY: the watcher drew the walker on a frame after its row had left zone 0',
  ).toBe(true);
  expect(
    frames[frames.length - 1]?.drawn,
    "the walker has left the watcher's drawn entities at the last sampled frame",
  ).toBeNull();
  expect(
    fractionalCount(along),
    'ANTI-VACUITY: the watcher drew the walker between tiles (3 distinct positions or more)',
  ).toBeGreaterThanOrEqual(3);
}

test.describe('remote door — the watcher draws a walk through a warp', () => {
  test('a remote that walks onto a warp tile is drawn to the warp tile after its row changes zone, then gone, for a watcher that holds both zones [wr261204-y9.1]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
      const w0 = await doorSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      const toZone = doorFacts(w0.map);
      const v0 = await doorSnap(watcher);
      expect(v0.ownAuthTile, 'precondition: the watcher stands on the spawn').toEqual(SPAWN);
      expect(
        manhattan(SPAWN, WARP_FROM),
        'precondition: the watcher on the spawn is in prefetch range of the warp',
      ).toBeLessThanOrEqual(PREFETCH_TILES);
      await drawnAtRest(watcher, walkerId, SPAWN);

      await recordEnd(watcher, walkerId);
      await holdDownUntilZone(walker, toZone);
      await undrawn(watcher, walkerId);
      const frames = await stopEnd(watcher);

      expectDrawnToTheDoor(frames);
    } finally {
      await browser.close();
    }
  });

  test('a remote that walks onto a warp tile is drawn to the warp tile after the store drops its row, then gone, for a watcher out of prefetch range [wr261204-y9.1]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
      const w0 = await doorSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      const toZone = doorFacts(w0.map);
      for (let x = SPAWN.x + 1; x <= FAR_POST.x; x += 1) {
        expect(safeTile(w0.map, { x, y: SPAWN.y }), `precondition: (${x},1) is safe`).toBe(true);
      }
      expect(
        manhattan(FAR_POST, WARP_FROM),
        'precondition: the watcher post is out of prefetch range of the warp',
      ).toBeGreaterThan(PREFETCH_TILES);

      const east: Dir[] = [];
      for (let x = SPAWN.x; x < FAR_POST.x; x += 1) east.push('East');
      expect(await walkPath(watcher, east, 'the watcher to its post')).toBe('arrived');
      expect(await ownRest(watcher), 'the watcher rests on its post').toEqual(FAR_POST);
      // A zone no longer wanted stays subscribed LINGER_MS: wait it out on the page's own frames.
      await rafWait(watcher, LINGER_MS + 1_000);
      await drawnAtRest(watcher, walkerId, SPAWN);
      const v1 = await doorSnap(watcher);
      expect(
        v1.characters.find((c) => c.entityId === walkerId)?.zoneId,
        "precondition: the watcher holds the walker's row in zone 0",
      ).toBe(0);

      await recordEnd(watcher, walkerId);
      await holdDownUntilZone(walker, toZone);
      await undrawn(watcher, walkerId);
      const frames = await stopEnd(watcher);

      expectDrawnToTheDoor(frames);
      expect(
        frames.some((f) => f.row === null && f.drawn !== null),
        "ANTI-VACUITY: the watcher drew the walker on a frame after its store had dropped the walker's row",
      ).toBe(true);
    } finally {
      await browser.close();
    }
  });

  test('a remote that arrives through a warp is first drawn on the arrival tile and walks on without standing in the doorway [wr261204-y9.2]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
      const w0 = await doorSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      const toZone = doorFacts(w0.map);

      // The watcher goes through the door itself and takes a post in zone 1.
      const down: Dir[] = [];
      for (let y = SPAWN.y; y < WARP_FROM.y; y += 1) down.push('South');
      expect(await walkPath(watcher, down, 'the watcher through the door')).toBe('arrived');
      await watcher
        .waitForFunction(
          (z: number) => {
            const g = (window as unknown as DoorWindow).__game();
            return g.ownSync?.zoneId === z && g.map.zone_id === z;
          },
          toZone,
          { timeout: 15_000 },
        )
        .catch(async (err: unknown) => {
          throw new Error(
            `the watcher stepped onto the warp and never reached zone ${toZone}; it sees ` +
              `${await seen(watcher, null)}: ${(err as Error).message}`,
          );
        });
      const v1 = await doorSnap(watcher);
      expect(v1.ownAuthTile, 'precondition: the warp lands on (1,5)').toEqual(ARRIVAL);
      for (let x = ARRIVAL.x + 1; x <= ZONE1_POST.x; x += 1) {
        expect(safeTile(v1.map, { x, y: ARRIVAL.y }), `precondition: zone 1 (${x},5) is safe`).toBe(
          true,
        );
      }
      for (let y = ARRIVAL.y + 1; y <= ARRIVAL.y + ARRIVAL_WALK_ON + 1; y += 1) {
        expect(
          safeTile(v1.map, { x: ARRIVAL.x, y }),
          `precondition: zone 1 (1,${y}), south of the arrival, is safe`,
        ).toBe(true);
      }
      expect(
        manhattan(ZONE1_POST, ARRIVAL),
        'the watcher post is 2+ tiles from the arrival',
      ).toBeGreaterThanOrEqual(2);
      const east: Dir[] = [];
      for (let x = ARRIVAL.x; x < ZONE1_POST.x; x += 1) east.push('East');
      expect(await walkPath(watcher, east, 'the watcher to its zone 1 post')).toBe('arrived');
      expect(await ownRest(watcher), 'the watcher rests on its zone 1 post').toEqual(ZONE1_POST);
      expect(
        (await doorSnap(watcher)).rendered.some((r) => r.entityId === walkerId),
        'precondition: the watcher does not draw the walker while it is in zone 0',
      ).toBe(false);

      await recordEnd(watcher, walkerId);
      await recordOwn(walker);
      const target: Tile = { x: ARRIVAL.x, y: ARRIVAL.y + ARRIVAL_WALK_ON };
      // The walker's window keeps focus for the whole hold: a blur releases held keys.
      await walker.bringToFront();
      await walker.keyboard.down('ArrowDown');
      try {
        await walker
          .waitForFunction(
            (a: { zone: number; x: number; y: number }) => {
              const g = (window as unknown as DoorWindow).__game();
              const t = g.ownAuthTile;
              return g.ownSync?.zoneId === a.zone && t !== null && t.x === a.x && t.y >= a.y;
            },
            { zone: toZone, x: target.x, y: target.y },
            { timeout: 20_000 },
          )
          .catch(async (err: unknown) => {
            throw new Error(
              `the walker held ArrowDown and never reached (${target.x},${target.y}) in zone ` +
                `${toZone}; it sees ${await seen(walker, null)}: ${(err as Error).message}`,
            );
          });
      } finally {
        await walker.keyboard.up('ArrowDown');
      }
      const rest = await ownRest(walker);
      await drawnAtRest(watcher, walkerId, rest);
      const frames = await stopEnd(watcher);
      const own = await stopOwn(walker);

      // The watcher: first drawn on the arrival tile, then never backward.
      const firstB = frames.findIndex((f) => f.drawn !== null);
      const firstFrame = frames[firstB];
      expect(firstB, 'ANTI-VACUITY: the watcher drew the walker').toBeGreaterThanOrEqual(0);
      expect(
        firstFrame?.row?.zoneId,
        `the first frame that draws the walker holds its row in zone 1: ${JSON.stringify(firstFrame)}`,
      ).toBe(toZone);
      expect(
        onTile(firstFrame?.drawn, ARRIVAL, ON_TILE_EPS),
        `the first frame that draws the walker draws it on the arrival tile (1,5): ${JSON.stringify(firstFrame)}`,
      ).toBe(true);
      const after = frames.slice(firstB);
      const along = alongOf(after, 'y', ARRIVAL.y, 1);
      expect(backwardIn(along), 'the watcher never draws the arrived walker backward').toEqual([]);
      expect(
        fractionalCount(along),
        'ANTI-VACUITY: the watcher drew the arrived walker between tiles (3 distinct positions or more)',
      ).toBeGreaterThanOrEqual(3);

      // The walker's own screen: zone 0 before zone 1.
      const firstOwn0 = own.findIndex((f) => f.zone === 0);
      const firstA = own.findIndex((f) => f.zone === toZone);
      expect(
        firstOwn0,
        "ANTI-VACUITY: the walker's own frames show it in zone 0",
      ).toBeGreaterThanOrEqual(0);
      expect(
        firstA,
        "ANTI-VACUITY: the walker's own frames show it in zone 0 before zone 1",
      ).toBeGreaterThan(firstOwn0);

      // The doorway stand on each page, on that page's own frame clock.
      const endB = after.findIndex((f, i) => i > 0 && pastArrival(f.drawn));
      const endA = own.findIndex((f, i) => i > firstA && f.zone === toZone && pastArrival(f.drawn));
      expect(endB, 'the watcher draws the walker walking on past the arrival tile').toBeGreaterThan(
        0,
      );
      expect(
        endA,
        "the walker's own screen draws it walking on past the arrival tile",
      ).toBeGreaterThan(firstA);
      // The walker's own stand starts when its own screen first draws it ON the arrival tile (its
      // zone swap can precede that while it is still short of (1,5)); no frame at rest there is 0.
      const onA = own.findIndex(
        (f, i) =>
          i >= firstA && i < endA && f.zone === toZone && onTile(f.drawn, ARRIVAL, STAND_EPS),
      );
      const bStand = (after[endB]?.t ?? Number.NaN) - (after[0]?.t ?? Number.NaN);
      const aStand = onA < 0 ? 0 : (own[endA]?.t ?? Number.NaN) - (own[onA]?.t ?? Number.NaN);
      const excess = bStand - aStand;
      test.info().annotations.push({
        type: 'arrival-stand-ms',
        description: `B_stand=${bStand.toFixed(1)} A_stand=${aStand.toFixed(1)} B-A=${excess.toFixed(1)}`,
      });
      expect(
        excess,
        `the watcher's doorway stand (${bStand.toFixed(1)} ms) exceeds the walker's own ` +
          `(${aStand.toFixed(1)} ms) by under ${ARRIVAL_STAND_MAX_MS} ms`,
      ).toBeLessThan(ARRIVAL_STAND_MAX_MS);
      // One step: a remote drawn on receipt stands in the doorway longer than a whole step.
      expect(
        bStand,
        `the watcher draws the arrived walker standing on the arrival tile for ${bStand.toFixed(1)} ms, under 200 ms`,
      ).toBeLessThan(200);
    } finally {
      await browser.close();
    }
  });

  test('a remote that signs out is drawn on its tile on every frame until it is gone, and is not held or drawn again [wr261204-y13.2]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
      const pageErrors: string[] = [];
      watcher.on('pageerror', (err) => pageErrors.push(err.message));
      const w0 = await doorSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      await drawnAtRest(watcher, walkerId, SPAWN);

      await recordEnd(watcher, walkerId);
      // The sign-out: the walker's socket closes, and the server deletes its character.
      await walker.context().close();
      await watcher
        .waitForFunction(
          (entityId: string) => {
            const g = (window as unknown as DoorWindow).__game();
            return (
              !g.characters.some((c) => c.entityId === entityId) &&
              !g.rendered.some((e) => e.entityId === entityId)
            );
          },
          walkerId,
          { timeout: 15_000, polling: 'raf' },
        )
        .catch(async (err: unknown) => {
          throw new Error(
            `the walker signed out and the watcher still holds or draws it; it sees ` +
              `${await seen(watcher, walkerId)}: ${(err as Error).message}`,
          );
        });
      // Long enough for a remote that came back to show: the watcher's longest wait is 4 steps.
      await rafWait(watcher, 1_500);
      const frames = await stopEnd(watcher);

      expect(pageErrors, 'the watcher page threw while it took the sign-out').toEqual([]);
      const drawn = frames.filter((f) => f.drawn !== null);
      expect(drawn.length, 'ANTI-VACUITY: the recorder saw the walker drawn').toBeGreaterThan(0);
      for (const f of drawn) {
        expect(
          Math.abs((f.drawn as Tile).x - SPAWN.x) + Math.abs((f.drawn as Tile).y - SPAWN.y),
          `the walker never moved, so every frame that draws it draws it on (1,1); frame at ${f.t}`,
        ).toBeLessThanOrEqual(ON_TILE_EPS);
      }
      const gone = frames.findIndex((f) => f.row === null && f.drawn === null);
      expect(gone, 'a frame has neither the row nor the walker drawn').toBeGreaterThanOrEqual(0);
      expect(
        frames.slice(gone).filter((f) => f.row !== null || f.drawn !== null),
        'once gone the walker is not held and not drawn again',
      ).toEqual([]);
      expect(
        frames.slice(0, gone).filter((f) => f.drawn === null),
        'the walker is drawn on every frame until it is gone',
      ).toEqual([]);
      test.info().annotations.push({
        type: 'frames-drawn-after-the-delete',
        description: String(frames.filter((f) => f.row === null && f.drawn !== null).length),
      });
    } finally {
      await browser.close();
    }
  });
});
