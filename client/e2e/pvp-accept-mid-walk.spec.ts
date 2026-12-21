import { type Browser, chromium, expect, type Page, test } from '@playwright/test';
import type { RawTileMap } from '../src/render/map';
import type { Stack } from '../src/ui/contextStack';
import {
  type Dir,
  safePath,
  safeTile,
  stepTile,
  TACTICS,
  type Tile,
  walkPath,
  walkTo,
} from './controls';

// A challenge accepted while the challenged player is walking, through the real client, SDK and
// server, with two browsers (two identities): A challenges, B is challenged and walks.
//
// The challenge is sent while both players stand on the spawn tile: the server refuses a
// challenge between players out of interact range, and answers an accept from anywhere.
//
// The link tests: B holds a walk East along the corridor row y=10 over a link that adds 0, 100
// or 150 ms to every message each way, and accepts the challenge mid-walk with the key still
// down. The battle keeps the moves B had accepted and admits the inputs B had on the link when
// it started, so B ends on the tile its last sent input aimed at: its own screen draws no
// backward move, its predicted tile never falls back, and the server refuses none of its inputs.
// A's screen draws B through the remote renderer, which continues a walk past B's newest tile
// only while B's row is `held`; the battle start clears B's held direction, so every row
// published after it is not held. A row published before the start is held and may let A's
// screen draw B up to half a tile past it, which stays short of B's final tile only while B has
// another input admitted after the accept: on these links B always does (its walk ends past the
// tile of the accept). So on A's screen B walks onto its final tile and stops there: no backward
// move at any point, never past the final tile and never behind it. Each run records the
// measured overshoot and settle-back (both zero).
//
// The door tests: B stands at rest on the tile before a warp and sends the accept and a step onto
// the warp in one page task (two reducer calls in wire order on one connection). B is at rest, so
// the step's slot starts at once and the step's own reducer call takes B through the warp. With
// the accept first, the step reaches the server after the battle started and is admitted under
// the battle's allowance, holding no direction: the warp ends no hold, so B's move events end
// with the door step's `Move` and no `StopWarp` follows it. With the step first, the step is
// applied before the battle and holds its direction, the warp ends that hold (`Move`, then
// `StopWarp` on the warp tile), and the battle starts with B in the destination zone. Either way
// B's PvP battle is on B's screen in the destination zone. The page reads B's zone and battle
// when the accept settles; the step's update may be applied by then too, so that read is judged
// only where the order fixes it: with the accept first the battle is on B's page, with the step
// first B is in the destination zone (the step's update is applied before the accept's).
//
// WORLD FACTS (asserted at runtime, loudly): players spawn on (1,1) in zone 0. The setup path
// South along x=1 to (1,4), East to (2,4), South to (2,5), East to (3,5), South along x=3 to
// (3,10) is walkable, grass-free and warp-free. Row y=10 is walkable, grass-free and warp-free
// for x=3..17. Zone 0 has a warp on (1,5) into another zone.
//
// CLEANUP: every test launches its own two browsers and closes both in a `finally`: the server
// removes a closed player's character and forfeits its battle, so a repeated run starts from two
// new identities on a world with no leftover players of this file.

interface GameSnap {
  identity: string;
  map: RawTileMap;
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  ownSync: { zoneId: number; ackedSeq: string } | null;
  moveSendCount: number;
  moveRejectCount: number;
  characters: {
    entityId: string;
    zoneId: number;
    tileX: number;
    tileY: number;
    action: string;
  }[];
  rendered: { entityId: string; x: number; y: number }[];
  ongoingBattle: { battleId: string; outcome: string; turnNumber: number } | null;
  ownMonsters: { monsterId: string; partySlot: number }[];
  stack: Stack;
  step: (d: string) => void;
  moveEvents: (entityId: string) => MoveEventObs[];
  /** The server clock: `offsetMs` is server time minus `performance.now()`, `samples` the write
   *  samples it is measured from, `watcher` the renderer that draws remotes ('on': the watcher). */
  clock: () => { offsetMs: number; samples: number; watcher: 'on' | 'off' };
}

/** One kept move event of a character, oldest first (`snapshot().moveEvents`). */
interface MoveEventObs {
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

interface MrPvp {
  challengePvp(targetHex: string, partyIds: string[]): Promise<void> | undefined;
  acceptChallenge(challengeId: string, partyIds: string[]): Promise<void> | undefined;
  allChallenges(): Array<{
    challengeId: string;
    challenger: string;
    target: string;
    status: string;
  }>;
}

/** One animation frame on B's page: B as its own screen draws and predicts it. */
interface OwnFrame {
  t: number;
  drawnX: number;
  drawnY: number;
  predX: number;
  predY: number;
  authX: number;
  authY: number;
  rejects: number;
  battle: boolean;
}

/** One animation frame on A's page: B as A's screen holds and draws it. */
interface WatchFrame {
  t: number;
  drawnX: number;
  drawnY: number;
  tileX: number;
  tileY: number;
  battle: boolean;
}

type Win = Window & {
  __game: () => GameSnap;
  __mrPvp: MrPvp;
  __ownFrames: OwnFrame[];
  __watchFrames: WatchFrame[];
  __recording: boolean;
  __settledRun: number;
};

const SPAWN: Tile = { x: 1, y: 1 };
const CORRIDOR_Y = 10;
const WALK_START_X = 3;
/** The last grass-free x on the corridor row; nothing in the walk may pass it. */
const CORRIDOR_LAST_X = 17;
/** How far B's authoritative tile has walked before the accept goes out. */
const WALKED_BEFORE_ACCEPT = 3;
/** The setup walk after the first step South from the spawn. */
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
];
/** The tile zone 0's door warp leaves from. */
const DOOR: Tile = { x: 1, y: 5 };
/** Each way onto a tile, with the way back to the tile it is taken from. */
const INTO: readonly { dir: Dir; back: Dir }[] = [
  { dir: 'North', back: 'South' },
  { dir: 'South', back: 'North' },
  { dir: 'East', back: 'West' },
  { dir: 'West', back: 'East' },
];
/** Consecutive frames A must draw B on its final tile before the drawing counts as settled. */
const SETTLED_FRAMES = 10;
/** How close a drawn position must be to a tile to count as on it, in tiles. */
const ON_TILE = 0.01;
const EPS = 1e-6;
/** The delays the link tests add to every message, each way. */
const LINK_DELAYS_MS = [0, 100, 150] as const;
/** Server ms an empty move-event budget takes to fill: game-core move_event.rs EVENT_BURST /
 *  EVENT_REFILL_PER_MS, with EVENT_BURST = 4 * EVENT_TOKEN = 4000 and EVENT_REFILL_PER_MS = 3,
 *  rounded up. */
const EVENT_BUDGET_FILL_MS = 1334;
/** How long the door tests wait for B's move-event budget to be full. */
const EVENT_BUDGET_WAIT_MS = 5_000;

const snap = (p: Page): Promise<Omit<GameSnap, 'step' | 'moveEvents' | 'clock'>> =>
  p.evaluate(() => {
    const g = (window as unknown as Win).__game();
    return {
      identity: g.identity,
      map: g.map,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      ownSync: g.ownSync,
      moveSendCount: g.moveSendCount,
      moveRejectCount: g.moveRejectCount,
      characters: g.characters,
      rendered: g.rendered,
      ongoingBattle: g.ongoingBattle,
      ownMonsters: g.ownMonsters,
      stack: g.stack,
    };
  });

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as Partial<Win>;
      if (!w.__game || !w.__mrPvp) return false;
      const g = w.__game();
      return (
        g.identity !== '' &&
        g.ownAuthTile !== null &&
        g.ownPredictedTile !== null &&
        g.ownMonsters.length > 0
      );
    },
    null,
    { timeout: 30_000 },
  );
}

/** Waits until the own character is at rest: authoritative tile = predicted tile, row Idle. */
async function atRest(p: Page, timeout: number, label: string): Promise<void> {
  await p
    .waitForFunction(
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
    )
    .catch(async (err: unknown) => {
      const s = await snap(p);
      throw new Error(
        `${label}: B did not come to rest within ${timeout} ms (auth ${JSON.stringify(s.ownAuthTile)}, ` +
          `predicted ${JSON.stringify(s.ownPredictedTile)}): ${(err as Error).message}`,
      );
    });
}

/** Routes every message of `p`'s WebSocket, each way, through a delay of `delayMs`. One timer
 *  per message with the same delay keeps the order. Installed before the page loads. */
async function delayLink(p: Page, delayMs: number): Promise<void> {
  await p.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => {
      // e2e-lint-ok: the link delay is the behaviour under test
      setTimeout(() => {
        try {
          server.send(m);
        } catch {
          // The page closed with the message on the link.
        }
      }, delayMs);
    });
    server.onMessage((m) => {
      // e2e-lint-ok: the link delay is the behaviour under test
      setTimeout(() => {
        try {
          ws.send(m);
        } catch {
          // The page closed with the message on the link.
        }
      }, delayMs);
    });
  });
}

/** Launches two browsers (two identities), A on a plain link and B on a link adding `delayMs`
 *  each way (no route at 0), loads both, runs `body`, and closes both browsers whatever happens. */
async function withTwoPlayers(
  delayMs: number,
  body: (pageA: Page, pageB: Page) => Promise<void>,
): Promise<void> {
  const browsers: Browser[] = [];
  try {
    const browserA = await chromium.launch();
    browsers.push(browserA);
    const browserB = await chromium.launch();
    browsers.push(browserB);
    const pageA = await (await browserA.newContext()).newPage();
    const pageB = await (await browserB.newContext()).newPage();
    if (delayMs > 0) await delayLink(pageB, delayMs);
    await pageA.goto('/');
    await pageB.goto('/');
    await Promise.all([ready(pageA), ready(pageB)]);
    await body(pageA, pageB);
  } finally {
    for (const b of browsers) {
      try {
        await b.close();
      } catch {
        // Already closed on an error path.
      }
    }
  }
}

/** The party ids a page's own player fights with (every monster in a party slot). */
const partyOf = (p: Page): Promise<string[]> =>
  p.evaluate(() =>
    (window as unknown as Win)
      .__game()
      .ownMonsters.filter((m) => m.partySlot !== 255)
      .map((m) => m.monsterId),
  );

/** A challenges B through `__mrPvp.challengePvp`; returns the challenge id B's page lists as
 *  pending from A, and B's party ids. */
async function challenge(
  pageA: Page,
  pageB: Page,
): Promise<{ challengeId: string; partyB: string[] }> {
  const identityA = (await snap(pageA)).identity;
  const identityB = (await snap(pageB)).identity;
  expect(identityA, 'precondition: two players, two identities').not.toBe(identityB);
  const partyA = await partyOf(pageA);
  expect(partyA.length, 'precondition: A has a party to challenge with').toBeGreaterThan(0);
  await pageA.evaluate(
    async (args: { target: string; party: string[] }) => {
      const sent = (window as unknown as Win).__mrPvp.challengePvp(args.target, args.party);
      if (sent === undefined) throw new Error('challengePvp: conn not ready');
      await sent;
    },
    { target: identityB, party: partyA },
  );
  const ids = { me: identityB, from: identityA };
  await pageB.waitForFunction(
    (a: { me: string; from: string }) =>
      (window as unknown as Win).__mrPvp
        .allChallenges()
        .some((c) => c.target === a.me && c.challenger === a.from && c.status === 'Pending'),
    ids,
    { timeout: 15_000 },
  );
  const challengeId = await pageB.evaluate((a: { me: string; from: string }) => {
    const c = (window as unknown as Win).__mrPvp
      .allChallenges()
      .find((x) => x.target === a.me && x.challenger === a.from && x.status === 'Pending');
    if (c === undefined) throw new Error('no pending challenge from A on B');
    return c.challengeId;
  }, ids);
  const partyB = await partyOf(pageB);
  expect(partyB.length, 'precondition: B has a party to accept with').toBeGreaterThan(0);
  return { challengeId, partyB };
}

/** Resolves once both pages report an ongoing battle; returns each page's battle id. */
async function bothInBattle(pageA: Page, pageB: Page): Promise<{ a: string; b: string }> {
  const inBattle = (p: Page): Promise<unknown> =>
    p.waitForFunction(() => (window as unknown as Win).__game().ongoingBattle !== null, null, {
      timeout: 15_000,
    });
  await Promise.all([inBattle(pageA), inBattle(pageB)]);
  const a = (await snap(pageA)).ongoingBattle;
  const b = (await snap(pageB)).ongoingBattle;
  if (a === null || b === null) throw new Error('an ongoing battle went missing after the wait');
  return { a: a.battleId, b: b.battleId };
}

/** Resolves after `n` animation frames of `p` (a frame-counted wait, never a timer). */
const frames = (p: Page, n: number): Promise<void> =>
  p.evaluate(
    (count: number) =>
      new Promise<void>((resolve) => {
        let seen = 0;
        const tick = (): void => {
          seen += 1;
          if (seen >= count) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    n,
  );

/** Every adjacent pair of `values` where the value falls by more than EPS, described. */
function fallsIn(values: readonly { t: number; v: number }[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1];
    const cur = values[i];
    if (prev !== undefined && cur !== undefined && cur.v - prev.v < -EPS) {
      out.push(`${prev.v} -> ${cur.v} at ${Math.round(cur.t)}`);
    }
  }
  return out;
}

/** Skips the test unless A's build draws remotes with the watcher. */
async function skipUnlessWatcher(p: Page): Promise<void> {
  const flag = await p.evaluate(() => (window as unknown as Win).__game().clock().watcher);
  expect(['on', 'off'], 'the hook reports which renderer draws remotes').toContain(flag);
  test.skip(
    flag !== 'on',
    'the test needs the watcher, which a build started with VITE_MR_REMOTE_WATCHER=off turns off',
  );
}

/** What A's screen drew of B's walk, B's own frames and the tile B rests on. */
type EndCheck = (watch: readonly WatchFrame[], own: readonly OwnFrame[], rest: Tile) => void;

/**
 * The held walk and the accept, on two fresh players. Without `endCheck` the run is judged by the
 * link tests' assertions; with it, the test is skipped unless A's screen draws remotes with the
 * watcher, and `endCheck` alone judges the run once its preconditions hold.
 */
async function heldWalkAccepted(delayMs: number, endCheck?: EndCheck): Promise<void> {
  await withTwoPlayers(delayMs, async (pageA, pageB) => {
    const label = `link +${delayMs} ms`;
    if (endCheck !== undefined) await skipUnlessWatcher(pageA);

    // World preconditions, read from the zone map B holds.
    const a0 = await snap(pageA);
    const b0 = await snap(pageB);
    expect(b0.map.zone_id, 'precondition: B spawns in zone 0').toBe(0);
    expect(a0.map.zone_id, 'precondition: A spawns in zone 0').toBe(0);
    expect(b0.ownAuthTile, 'precondition: B spawns on (1,1)').toEqual(SPAWN);
    expect(a0.ownAuthTile, 'precondition: A spawns on (1,1)').toEqual(SPAWN);
    for (const t of SETUP_TILES) {
      if (!safeTile(b0.map, t)) {
        throw new Error(
          `precondition: setup tile (${t.x}, ${t.y}) must be walkable, grass-free and warp-free`,
        );
      }
    }
    for (let x = WALK_START_X; x <= CORRIDOR_LAST_X; x += 1) {
      if (!safeTile(b0.map, { x, y: CORRIDOR_Y })) {
        throw new Error(
          `precondition: (${x}, ${CORRIDOR_Y}) must be walkable, grass-free and warp-free`,
        );
      }
    }

    // A challenges B while both stand on the spawn tile.
    const { challengeId, partyB } = await challenge(pageA, pageB);

    // The first step South from the spawn; over a delayed link it is timed in the page and
    // proves the link is slow: it crosses the link twice.
    if (delayMs > 0) {
      await atRest(pageB, 15_000, label);
      const answerMs = await pageB.evaluate(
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
        `precondition: over a link adding ${delayMs} ms each way a step takes at least ` +
          `${2 * delayMs} ms to show on the authoritative row; a faster answer means the route ` +
          'is not delaying the socket',
      ).toBeGreaterThanOrEqual(2 * delayMs);
      expect((await snap(pageB)).ownAuthTile, 'the timed step lands on (1,2)').toEqual({
        x: 1,
        y: 2,
      });
    } else {
      expect(await walkPath(pageB, ['South'], `${label} first step`)).toBe('arrived');
    }
    expect(await walkPath(pageB, SETUP_PATH, `${label} setup walk`)).toBe('arrived');
    await atRest(pageB, 15_000, label);
    const start = await snap(pageB);
    expect(start.ownAuthTile, 'precondition: the held walk starts on (3,10)').toEqual({
      x: WALK_START_X,
      y: CORRIDOR_Y,
    });
    expect(start.ongoingBattle, 'precondition: no battle before the accept').toBeNull();
    expect(
      start.stack.length,
      'precondition: B is on its bare world base (the pending challenge opened no frame), so ' +
        'the held key walks',
    ).toBe(1);
    const walkerId = start.ownEntityId;
    if (walkerId === null) throw new Error('B has no own entity id');
    const rejects0 = start.moveRejectCount;
    expect(typeof rejects0, '__game() exposes a numeric moveRejectCount').toBe('number');

    // A holds B's row and draws B at rest on the walk's start tile.
    await pageA
      .waitForFunction(
        (a: { id: string; x: number; y: number }) => {
          const g = (window as unknown as Win).__game();
          const c = g.characters.find((d) => d.entityId === a.id);
          const r = g.rendered.find((d) => d.entityId === a.id);
          return (
            c !== undefined &&
            c.tileX === a.x &&
            c.tileY === a.y &&
            r !== undefined &&
            Math.abs(r.x - a.x) < 1e-9 &&
            Math.abs(r.y - a.y) < 1e-9
          );
        },
        { id: walkerId, x: WALK_START_X, y: CORRIDOR_Y },
        { timeout: 15_000 },
      )
      .catch((err: unknown) => {
        throw new Error(
          `precondition: A's characters hold B (${walkerId}) drawn at rest on (3,10): ${(err as Error).message}`,
        );
      });

    // Per-frame recorders on both pages.
    await pageB.evaluate(() => {
      const w = window as unknown as Win;
      w.__ownFrames = [];
      w.__recording = true;
      const sample = (t: number): void => {
        if (!w.__recording) return;
        const g = w.__game();
        const me = g.rendered.find((e) => e.entityId === g.ownEntityId);
        const q = g.ownPredictedTile;
        const a = g.ownAuthTile;
        if (me !== undefined && q !== null && a !== null) {
          w.__ownFrames.push({
            t,
            drawnX: me.x,
            drawnY: me.y,
            predX: q.x,
            predY: q.y,
            authX: a.x,
            authY: a.y,
            rejects: g.moveRejectCount,
            battle: g.ongoingBattle !== null,
          });
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    });
    await pageA.evaluate((id: string) => {
      const w = window as unknown as Win;
      w.__watchFrames = [];
      w.__recording = true;
      const sample = (t: number): void => {
        if (!w.__recording) return;
        const g = w.__game();
        const c = g.characters.find((x) => x.entityId === id);
        const r = g.rendered.find((x) => x.entityId === id);
        if (c !== undefined && r !== undefined) {
          w.__watchFrames.push({
            t,
            drawnX: r.x,
            drawnY: r.y,
            tileX: c.tileX,
            tileY: c.tileY,
            battle: g.ongoingBattle !== null,
          });
        }
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, walkerId);

    // B's page must hold keyboard focus for the whole hold: a window blur releases held keys.
    await pageB.bringToFront();
    await pageB.keyboard.down('ArrowRight');
    let battles: { a: string; b: string } | null = null;
    let restTile: Tile | null = null;
    try {
      // The walk is in steady state: B's authoritative tile has walked three tiles.
      await pageB
        .waitForFunction(
          (want: number) => {
            const a = (window as unknown as Win).__game().ownAuthTile;
            return a !== null && a.x >= want;
          },
          WALK_START_X + WALKED_BEFORE_ACCEPT,
          { timeout: 30_000 },
        )
        .catch((err: unknown) => {
          throw new Error(
            `precondition: the held walk reaches x=${WALK_START_X + WALKED_BEFORE_ACCEPT}: ${(err as Error).message}`,
          );
        });
      // With the key still down, B accepts.
      await pageB.evaluate(
        async (args: { id: string; party: string[] }) => {
          const sent = (window as unknown as Win).__mrPvp.acceptChallenge(args.id, args.party);
          if (sent === undefined) throw new Error('acceptChallenge: conn not ready');
          await sent;
        },
        { id: challengeId, party: partyB },
      );
      battles = await bothInBattle(pageA, pageB);
      await atRest(pageB, 20_000, label);
      const rest = (await snap(pageB)).ownAuthTile;
      if (rest === null) throw new Error('B lost its own row at rest');
      restTile = rest;
      // A holds B's row on that tile and draws B settled on it for consecutive frames.
      await pageA.evaluate(() => {
        (window as unknown as Win).__settledRun = 0;
      });
      await pageA
        .waitForFunction(
          (a: { id: string; x: number; y: number; near: number; run: number }) => {
            const w = window as unknown as Win;
            const g = w.__game();
            const c = g.characters.find((d) => d.entityId === a.id);
            const r = g.rendered.find((d) => d.entityId === a.id);
            const on =
              c !== undefined &&
              c.tileX === a.x &&
              c.tileY === a.y &&
              r !== undefined &&
              Math.abs(r.x - a.x) <= a.near &&
              Math.abs(r.y - a.y) <= a.near;
            w.__settledRun = on ? w.__settledRun + 1 : 0;
            return w.__settledRun >= a.run;
          },
          { id: walkerId, x: rest.x, y: rest.y, near: ON_TILE, run: SETTLED_FRAMES },
          { timeout: 15_000, polling: 'raf' },
        )
        .catch(async (err: unknown) => {
          const s = await snap(pageA);
          throw new Error(
            `A's screen never settled B on B's final tile (${rest.x},${rest.y}): A holds ` +
              `${JSON.stringify(s.characters.find((c) => c.entityId === walkerId))}, draws ` +
              `${JSON.stringify(s.rendered.find((r) => r.entityId === walkerId))}: ${(err as Error).message}`,
          );
        });
    } finally {
      await pageB.keyboard.up('ArrowRight').catch(() => {});
    }

    const own = await pageB.evaluate(() => {
      const w = window as unknown as Win;
      w.__recording = false;
      return w.__ownFrames.slice();
    });
    const watch = await pageA.evaluate(() => {
      const w = window as unknown as Win;
      w.__recording = false;
      return w.__watchFrames.slice();
    });
    const endB = await snap(pageB);
    const endA = await snap(pageA);
    if (battles === null || restTile === null) throw new Error('the accept left no battle or rest');

    // PRECONDITIONS: the run is the scenario, not a vacuous one.
    expect(battles.a, 'precondition: B is in the PvP battle A reports, not a wild one').toBe(
      battles.b,
    );
    expect(own.length, 'precondition: B recorded frames').toBeGreaterThan(10);
    expect(watch.length, 'precondition: A recorded frames').toBeGreaterThan(10);
    const lowestDrawnX = watch.reduce((m, f) => Math.min(m, f.drawnX), Number.POSITIVE_INFINITY);
    expect(
      lowestDrawnX,
      `precondition: A's screen drew B at least one tile short of B's final tile ` +
        `(${restTile.x}) on some frame; the smallest drawn x was ${lowestDrawnX}`,
    ).toBeLessThanOrEqual(restTile.x - 1);
    const firstBattle = own.find((f) => f.battle);
    if (firstBattle === undefined) throw new Error('precondition: B recorded no battle frame');
    expect(
      firstBattle.authX,
      'precondition: B was walking: its authoritative x when the battle showed on its page is ' +
        'at least three tiles east of the walk start',
    ).toBeGreaterThanOrEqual(WALK_START_X + WALKED_BEFORE_ACCEPT);
    const maxPred = own.reduce((m, f) => Math.max(m, f.predX), Number.NEGATIVE_INFINITY);
    expect(
      maxPred,
      'precondition: the walk stayed inside the grass-free corridor (no wild battle in it)',
    ).toBeLessThanOrEqual(CORRIDOR_LAST_X);
    expect(
      watch.some((f) => f.battle),
      'precondition: A reports an ongoing battle too (the PvP battle)',
    ).toBe(true);
    if (endCheck !== undefined) {
      endCheck(watch, own, restTile);
      return;
    }

    // The measured overshoot and settle-back of B on A's screen.
    const finalX = restTile.x;
    const peakX = watch.reduce((m, f) => Math.max(m, f.drawnX), Number.NEGATIVE_INFINITY);
    // The last frame drawn at the furthest point.
    let peak = 0;
    for (let i = 0; i < watch.length; i += 1) {
      const f = watch[i];
      if (f !== undefined && f.drawnX >= peakX - EPS) peak = i;
    }
    let settleBack = 0;
    let lowestAfterPeak = peakX;
    for (let i = peak + 1; i < watch.length; i += 1) {
      const prev = watch[i - 1];
      const cur = watch[i];
      if (prev === undefined || cur === undefined) continue;
      if (cur.drawnX < prev.drawnX) settleBack += prev.drawnX - cur.drawnX;
      lowestAfterPeak = Math.min(lowestAfterPeak, cur.drawnX);
    }
    const overshoot = peakX - finalX;
    const measure =
      `link +${delayMs} ms: B on A's screen peaked at x=${peakX.toFixed(4)}, final tile ` +
      `x=${finalX}, overshoot ${overshoot.toFixed(4)} tiles, settle-back ${settleBack.toFixed(4)} ` +
      `tiles; B's largest predicted x ${maxPred}; frames own ${own.length}, watch ${watch.length}`;
    test.info().annotations.push({ type: 'measure', description: measure });
    console.log(`[pvp-accept-mid-walk measure] ${measure}`);

    // B's own screen: its drawn x never moves backward, its drawn y stays on the corridor row.
    expect
      .soft(
        fallsIn(own.map((f) => ({ t: f.t, v: f.drawnX }))),
        "B's own screen draws no backward move from the walk's start to rest",
      )
      .toEqual([]);
    expect
      .soft(
        own.filter((f) => Math.abs(f.drawnY - CORRIDOR_Y) > EPS).map((f) => f.drawnY),
        "B's own screen draws B on the corridor row throughout",
      )
      .toEqual([]);

    // B ends on the tile its inputs aimed at.
    expect
      .soft(
        fallsIn(own.map((f) => ({ t: f.t, v: f.predX }))),
        "B's predicted tile never falls back: no input of the walk is dropped by the battle start",
      )
      .toEqual([]);
    expect
      .soft(
        endB.ownAuthTile,
        "B ends on the largest tile it predicted: the battle keeps the walk's last inputs",
      )
      .toEqual({ x: maxPred, y: CORRIDOR_Y });

    // No input of the walk is refused.
    expect.soft(endB.moveRejectCount, 'the server refuses none of the walk inputs').toBe(rejects0);
    expect
      .soft(
        own.filter((f) => f.rejects !== rejects0).map((f) => f.rejects),
        'no refusal shows during the walk either',
      )
      .toEqual([]);

    // The same final tile on both screens.
    const aRow = endA.characters.find((c) => c.entityId === walkerId);
    expect
      .soft(
        aRow === undefined ? null : { x: aRow.tileX, y: aRow.tileY },
        "A's row for B ends on B's own final tile",
      )
      .toEqual(endB.ownAuthTile);
    const lastWatch = watch[watch.length - 1];
    expect
      .soft(
        lastWatch !== undefined &&
          Math.abs(lastWatch.drawnX - finalX) <= ON_TILE &&
          Math.abs(lastWatch.drawnY - restTile.y) <= ON_TILE,
        `A's screen draws B on B's final tile at the end (last drawn ${JSON.stringify(lastWatch)})`,
      )
      .toBe(true);

    // A's screen: no backward move of B at any point, never past B's final tile.
    expect
      .soft(
        fallsIn(watch.map((f) => ({ t: f.t, v: f.drawnX }))),
        "A's screen draws no backward move of B from the walk's start to rest",
      )
      .toEqual([]);
    expect
      .soft(settleBack, "A's screen settles B back by nothing after its furthest drawn point")
      .toBeLessThanOrEqual(EPS);
    expect.soft(overshoot, "A's screen never draws B past B's final tile").toBeLessThanOrEqual(EPS);
    expect
      .soft(
        lowestAfterPeak,
        "A's screen never draws B behind B's final tile after its furthest drawn point",
      )
      .toBeGreaterThanOrEqual(finalX - EPS);
  });
}

test.describe.configure({ mode: 'serial' });

for (const delayMs of LINK_DELAYS_MS) {
  test(`a challenged player holding a walk over a link adding ${delayMs} ms each way ends on the tile its inputs aimed at on both screens, is never drawn backward on its own, and has no input refused, when the challenge is accepted [wr261204-j.2] [wr261204-w.8]`, async () => {
    test.setTimeout(180_000);
    await heldWalkAccepted(delayMs);
  });
}

/** Which reducer call of the door task goes on the wire first. */
type DoorOrder = 'accept-then-step' | 'step-then-accept';

/** What B's page read in the accept's own continuation. */
interface DoorRead {
  /** The door step went out as one reducer call inside the task, before the accept settled. */
  stepSent: boolean;
  /** B's zone as the client held it when the accept settled (a later update may be applied). */
  zoneId: number | null;
  /** Whether B's page held the battle at that point. */
  battle: boolean;
}

/** The own character's kept move events on `p`, oldest first. */
const ownMoveEvents = (p: Page): Promise<MoveEventObs[]> =>
  p.evaluate(() => {
    const g = (window as unknown as Win).__game();
    return g.ownEntityId === null ? [] : g.moveEvents(g.ownEntityId);
  });

/** Move events as one readable line, for assertion messages. */
const eventsSeen = (events: readonly MoveEventObs[]): string =>
  events.length === 0
    ? '(none)'
    : events.map((e) => `${e.kind} ${e.dir} from (${e.fromX},${e.fromY}) seq ${e.seq}`).join(', ');

/**
 * The door case on two fresh players: A challenges B on the spawn tile, B walks to the tile
 * before zone 0's warp on (1,5), rests and waits until its move-event budget is full, then ONE
 * page task on B sends the accept and the step onto the warp in `order` and awaits the accept.
 * `onAccepted` judges what the page read in the accept's continuation (`destZone` is the warp's
 * destination). Once B's row is in the destination zone, `onWarped` judges B's move events,
 * given the index of the door step's `Move` from the approach tile. Then the end state is
 * asserted: both pages in the same battle, B at rest on the warp's landing tile in its
 * destination zone, no input refused, the battle the stack's base and its deploy panel on screen
 * after the zone change and ten frames later.
 */
async function doorStep(
  pageA: Page,
  pageB: Page,
  order: DoorOrder,
  onAccepted: (read: DoorRead, destZone: number) => void,
  onWarped: (events: MoveEventObs[], doorAt: number) => void,
): Promise<void> {
  const label = `door step (${order})`;
  const a0 = await snap(pageA);
  const b0 = await snap(pageB);
  expect(b0.map.zone_id, 'precondition: B spawns in zone 0').toBe(0);
  expect(b0.ownAuthTile, 'precondition: B spawns on (1,1)').toEqual(SPAWN);
  expect(a0.ownAuthTile, 'precondition: A spawns on (1,1)').toEqual(SPAWN);
  const warp = (b0.map.warps ?? []).find((w) => w.from.x === DOOR.x && w.from.y === DOOR.y);
  if (warp === undefined) throw new Error('precondition: zone 0 has a warp on (1,5)');
  expect(
    warp.to_zone,
    'precondition: the warp on (1,5) leads into another zone, so the zone change is observable',
  ).not.toBe(b0.map.zone_id);
  // The tile B steps onto the warp from: a safe neighbour reachable from the spawn.
  let approach: Tile | null = null;
  let into: Dir | null = null;
  for (const { dir, back } of INTO) {
    const from = stepTile(DOOR, back);
    if (safeTile(b0.map, from) && safePath(b0.map, SPAWN, from) !== null) {
      approach = from;
      into = dir;
      break;
    }
  }
  if (approach === null || into === null) {
    throw new Error(
      'precondition: the warp on (1,5) has a safe approach tile reachable from (1,1)',
    );
  }

  // A challenges B while both stand on the spawn tile.
  const { challengeId, partyB } = await challenge(pageA, pageB);

  expect(await walkTo(pageB, approach, `${label} walk`)).toBe('arrived');
  await atRest(pageB, 15_000, label);
  const before = await snap(pageB);
  expect(before.ownAuthTile, 'precondition: B stands on the approach tile').toEqual(approach);
  expect(before.ongoingBattle, 'precondition: no battle before the accept').toBeNull();
  expect(before.stack.length, 'precondition: B is on its bare world base').toBe(1);
  const rejects0 = before.moveRejectCount;

  // Each step of B's setup walk publishes a `Move` and an exempt `StopReleased`, and both are
  // paid from B's move-event budget, so B may reach the approach tile with a budget that cannot
  // pay for the door step's `Move`, which is then skipped. So the door step goes out once the
  // budget is full: EVENT_BUDGET_FILL_MS of server time past B's newest event. Server time here
  // is `performance.now()` plus the clock's offset, which reads behind the server, so the wait
  // never ends early.
  const budget = await pageB
    .waitForFunction(
      (fillMs: number) => {
        const g = (window as unknown as Win).__game();
        const clock = g.clock();
        if (clock.samples <= 0) return 'no write sample: the clock offset is not a measurement';
        const events = g.ownEntityId === null ? [] : g.moveEvents(g.ownEntityId);
        if (events.length === 0) return 'B has no move event from the setup walk';
        const newest = Math.max(...events.map((e) => Number(e.acceptedAtMs)));
        return performance.now() + clock.offsetMs >= newest + fillMs ? 'full' : false;
      },
      EVENT_BUDGET_FILL_MS,
      { timeout: EVENT_BUDGET_WAIT_MS, polling: 'raf' },
    )
    .then((h) => h.jsonValue() as Promise<string>)
    .catch((err: unknown) => {
      throw new Error(
        `${label}: B's move-event budget is not full (${EVENT_BUDGET_FILL_MS} ms of server time ` +
          `past B's newest event) within ${EVENT_BUDGET_WAIT_MS} ms: ${(err as Error).message}`,
      );
    });
  expect(budget, `precondition: ${label}: B's event budget is full before the door step`).toBe(
    'full',
  );

  // One page task: the accept and the step onto the warp, in `order` on one connection. The
  // zone and the battle are read in the accept's continuation.
  const read = await pageB.evaluate(
    async (args: { order: DoorOrder; dir: Dir; id: string; party: string[] }) => {
      const w = window as unknown as Win;
      const sends0 = w.__game().moveSendCount;
      let accepted: Promise<void> | undefined;
      if (args.order === 'accept-then-step') {
        accepted = w.__mrPvp.acceptChallenge(args.id, args.party);
        w.__game().step(args.dir);
      } else {
        w.__game().step(args.dir);
        accepted = w.__mrPvp.acceptChallenge(args.id, args.party);
      }
      const stepSent = w.__game().moveSendCount === sends0 + 1;
      if (accepted === undefined) throw new Error('acceptChallenge: conn not ready');
      await accepted;
      const g = w.__game();
      return { stepSent, zoneId: g.ownSync?.zoneId ?? null, battle: g.ongoingBattle !== null };
    },
    { order, dir: into, id: challengeId, party: partyB },
  );
  expect(
    read.stepSent,
    'precondition: the door step went out as one reducer call inside the task',
  ).toBe(true);
  onAccepted(read, warp.to_zone);

  const battles = await bothInBattle(pageA, pageB);
  expect(battles.a, 'B is in the PvP battle A reports').toBe(battles.b);

  // B's own row ends in the warp's destination zone, on its landing tile.
  await expect
    .poll(
      async () => {
        const s = await snap(pageB);
        const t = s.ownAuthTile;
        return `zone ${s.ownSync?.zoneId ?? 'none'} tile ${t === null ? 'none' : `${t.x},${t.y}`}`;
      },
      {
        message:
          "the door step takes B through the warp: B's row ends in the warp's " +
          'destination zone on its landing tile',
        timeout: 15_000,
      },
    )
    .toBe(`zone ${warp.to_zone} tile ${warp.to_tile.x},${warp.to_tile.y}`);

  // B's door step on record: its `Move` from the approach tile, published at accept. The warp's
  // stop, when the step holds a direction, is published in the same reducer call, so it is on
  // record together with the `Move`.
  const door = { x: approach.x, y: approach.y, dir: into };
  const doorLine = `Move ${door.dir} from (${door.x},${door.y})`;
  let events: MoveEventObs[] = [];
  await expect
    .poll(
      async () => {
        events = await ownMoveEvents(pageB);
        return eventsSeen(events);
      },
      {
        message: `B's move events hold the door step (${doorLine}) within 5000 ms`,
        timeout: 5_000,
      },
    )
    .toContain(doorLine);
  const doorAt = events.findIndex(
    (e) => e.kind === 'Move' && e.fromX === door.x && e.fromY === door.y && e.dir === door.dir,
  );
  onWarped(events, doorAt);
  await atRest(pageB, 15_000, label);
  const after = await snap(pageB);
  expect(after.ownAuthTile, 'B rests on the landing tile').toEqual({
    x: warp.to_tile.x,
    y: warp.to_tile.y,
  });
  expect(after.moveRejectCount, 'the server refuses neither the door step nor anything else').toBe(
    rejects0,
  );

  // B's screen shows its battle across the zone change.
  expect(after.stack[0], "B's context stack's base is its battle").toEqual({
    kind: 'battle',
    battleId: battles.b,
  });
  const deploy = pageB.locator(TACTICS.deploy);
  await expect(deploy, "B's screen shows its PvP battle's deploy panel after the warp").toBeVisible(
    { timeout: 15_000 },
  );
  await frames(pageB, 10);
  expect(await deploy.isVisible(), "B's deploy panel stays on screen ten frames later").toBe(true);
  const later = await snap(pageB);
  expect(later.ownSync?.zoneId, 'B is still in the destination zone').toBe(warp.to_zone);
  expect(later.stack[0], "B's battle is still the stack's base").toEqual({
    kind: 'battle',
    battleId: battles.b,
  });
}

test('a door step on the network when the challenge is accepted is admitted in the battle and carries the challenged player through the warp, at rest with no input refused, and its PvP battle stays on its screen [wr261204-j.1]', async () => {
  test.setTimeout(180_000);
  await withTwoPlayers(0, async (pageA, pageB) => {
    await doorStep(
      pageA,
      pageB,
      'accept-then-step',
      (read) => {
        const description = `accept-then-step: zone at accept ${read.zoneId}, battle at accept ${read.battle}`;
        test.info().annotations.push({ type: 'door', description });
        console.log(`[pvp-accept-mid-walk door] ${description}`);
        // The accept goes out first, so its update is applied before the step's.
        expect(read.battle, "precondition: the battle is on B's page when the accept settles").toBe(
          true,
        );
      },
      (events, doorAt) => {
        // Admitted in the battle, the step holds no direction, so the warp ends no hold and
        // publishes no stop: the door step's `Move` is B's newest event.
        expect(
          doorAt,
          "precondition: B's door step is admitted in the battle: its Move from the approach " +
            `tile is B's newest event and no StopWarp follows it. Events: ${eventsSeen(events)}`,
        ).toBe(events.length - 1);
      },
    );
  });
});

test('a door step sent just before the accept takes the challenged player through the warp before the battle starts, at rest with no input refused, and the PvP battle that starts shows on its screen in the new zone [wr261204-j.1]', async () => {
  test.setTimeout(180_000);
  await withTwoPlayers(0, async (pageA, pageB) => {
    await doorStep(
      pageA,
      pageB,
      'step-then-accept',
      (read, destZone) => {
        const description = `step-then-accept: zone at accept ${read.zoneId}, battle at accept ${read.battle}`;
        test.info().annotations.push({ type: 'door', description });
        console.log(`[pvp-accept-mid-walk door] ${description}`);
        // The step's own reducer call takes B through the warp, and its update is applied before
        // the accept's.
        expect(
          read.zoneId,
          "precondition: B is in the warp's destination zone when the accept settles",
        ).toBe(destZone);
      },
      (events, doorAt) => {
        // Applied before the battle, the step holds its direction and the warp ends that hold.
        const seq = events[doorAt]?.seq ?? '(none)';
        expect(
          events.slice(doorAt),
          "precondition: B's door step is applied before the battle: its Move from the approach " +
            `tile is followed by a StopWarp on the warp tile, nothing after. Events: ${eventsSeen(events)}`,
        ).toMatchObject([
          { kind: 'Move', seq },
          { kind: 'StopWarp', fromX: DOOR.x, fromY: DOOR.y, seq },
        ]);
      },
    );
  });
});

// Last in the file: the file runs serially, and a failure skips every test after it.
test('a challenged player holding a walk when the challenge is accepted is drawn on the watching screen ending on the tile its own screen shows, never past it and never backward [wr261204-y2.13]', async () => {
  test.setTimeout(180_000);
  await heldWalkAccepted(0, (watch, own, rest) => {
    // The tile B's own screen draws B on at rest: its last own frame.
    const ownLast = own[own.length - 1];
    if (ownLast === undefined) throw new Error('precondition: B recorded frames');
    expect(
      Math.abs(ownLast.drawnX - rest.x) <= EPS && Math.abs(ownLast.drawnY - rest.y) <= EPS,
      `B's own screen draws B at rest on (${rest.x},${rest.y}): ${JSON.stringify(ownLast)}`,
    ).toBe(true);

    const along = watch.map((f) => ({ t: f.t, v: f.drawnX - WALK_START_X }));
    const finalAlong = rest.x - WALK_START_X;
    const backward = along.flatMap((cur, i) => {
      const prev = along[i - 1];
      return prev !== undefined && cur.v - prev.v < -1e-3
        ? [`${prev.v.toFixed(4)} -> ${cur.v.toFixed(4)} at ${Math.round(cur.t)}`]
        : [];
    });
    expect(backward, "A's screen never draws B backward").toEqual([]);
    expect(
      along.filter((p) => p.v > finalAlong + 1e-3).map((p) => `${p.v} at ${Math.round(p.t)}`),
      `A's screen never draws B past B's final tile (${rest.x},${rest.y})`,
    ).toEqual([]);
    const last = watch[watch.length - 1];
    expect(
      last !== undefined &&
        Math.abs(last.drawnX - rest.x) <= EPS &&
        Math.abs(last.drawnY - rest.y) <= EPS,
      `A's last sampled frame draws B exactly on (${rest.x},${rest.y}): ${JSON.stringify(last)}`,
    ).toBe(true);
    const fractional = new Set(
      along
        .filter((p) => {
          const f = p.v - Math.floor(p.v);
          return f > EPS && f < 1 - EPS;
        })
        .map((p) => p.v.toFixed(6)),
    );
    expect(
      fractional.size,
      "ANTI-VACUITY: A's screen drew B between tiles (3 distinct positions or more)",
    ).toBeGreaterThanOrEqual(3);
  });
});
