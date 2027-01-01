import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Page,
  test,
} from '@playwright/test';
import type { RawTileMap } from '../src/render/map';
import { type Dir, safeTile, walkPath } from './controls';
import {
  firstTileDrawnIdle,
  formatGap,
  formatHeldSteps,
  gapEndingAt,
  type HeldStep,
  heldSteps,
  isExplained,
  repeatRecord,
  type StampedRow,
  type StreamFault,
  type StreamGap,
  streamFailure,
} from './heldStream';

// Remote-walk e2e: one browser context WATCHES another walk a straight line: two walks by a held
// key, then a short leg by acknowledged steps.
//
// The server applies a step in the `enqueue_move` call that accepts it and dates it into a slot
// one step long. The zone tick writes the public `character` row when what it publishes
// changed: the tile of the latest accepted step with action Walking while that step's slot
// runs, and the same tile with action Idle from the slot's end. The row is the tick's sample,
// so two steps accepted between two ticks show as one row change. The watcher's store keeps the
// newest row (a same-tile row replaces it too). The build draws each remote with its watcher,
// which continues a held straight walk past the newest tile it holds, at most one tile, and
// brings the remote to rest on the walker's last tile once the key's release (`release_move`)
// reaches it. These tests assert that flow only; a bound in milliseconds on drawn motion is
// proved on an injected clock in the unit suites.
//
// 1. HELD walk (east). The walker's steps (its `enqueue_move` calls) are held, and each of the
//    walker's own Idle rows releases one. The tick after the server accepts a step writes the
//    row with the step's tile and action Walking, and the NEXT tick, the step's slot over (the
//    step after it is held), writes the same-tile Idle row. Released on that Idle row, the held
//    step reaches the server just after that tick and well before the next (the release costs
//    one walker frame and a call into the test process), so every step misses exactly one
//    tick, and the watcher receives the stream players reported: position change, a same-tile
//    Idle row one step later, the next position change two steps after the previous one. One
//    step per Idle row, because the client sends a held walk's next step at the end of its own
//    predicted slide, behind an unanswered one too (`heldStepMayGo` in shell/movement.ts): two
//    steps released together are accepted before one tick, which publishes one row two tiles
//    on. Asserted as a precondition, so a run where the hold did not shape the stream, where a
//    step missed two ticks, or where two steps came on consecutive ticks, cannot pass. The
//    release crosses the test process, which a loaded machine can hold up past the next tick: a
//    held walk whose stream fails a stream check, when the server's dating shows a step that
//    reached it late, or whose lateness it does not measure, where the failed check looks
//    (`isExplained` in heldStream.ts: for a step that missed two ticks, on the tile that ends a
//    gap the check names; for two changes on consecutive ticks, on the tile that starts or the tile
//    that ends every gap it names, where the gap that starts on the tile next to the start tile
//    counts as well when that tile was first drawn Idle; for a check that names no gap, anywhere in
//    the walk), is recorded (a `setup-repeated` annotation with the walk's held steps), walked back
//    unheld to (1,1) and held again, at most three held walks in all, and the test fails with
//    `SETUP:` when none meets them. A failed check no late step explains fails the test at once with `STREAM:`.
//    The last failed setup gets no `setup-repeated` annotation, since nothing repeats it: its
//    record is in the `SETUP:` message only. The drawing is asserted only on the first stream that
//    meets them, once.
// 2. UNHELD walk (back west). Localhost: a step on every tick, no Idle row between steps. A
//    held key's steps can reach the server two inside one tick, published as one row two tiles
//    on (annotated on the run). So this walk asserts the order and the rest. On the leg walked
//    back east by acknowledged steps (`walkPath`: one row per tile) the watcher's row reaches the
//    leg's last tile.
// Both walks share the two contexts and the corridor, and each starts from rest; the hold is a
// switch the route reads.
//
// The walker is driven by a held key (main.ts's real input path), and on the leg back east by
// `__game().step`; the watcher never moves.
// Everything is read from the watcher's `window.__game()` once per animation frame:
//   characters[].tileX/Y    the remote's authoritative tile in the watcher's store
//   characters[].action     the remote's row action (Idle rows are visible here)
//   rendered[]              the position the frame loop last handed the renderer
// Frame times are the watcher's rAF timestamps; the key release is recorded on the same clock
// (the watcher page's performance.now()).
//
// WORLD FACTS (asserted at runtime, loudly): both players spawn on (1,1) in zone 0, and the
// y=1 row is walkable and grass-free for x=1..8. Each walk ends short of the corridor's ends,
// so a held walk is continued toward a walkable tile.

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
  presenceCount: number;
  characters: {
    entityId: string;
    tileX: number;
    tileY: number;
    action: string;
  }[];
  rendered: { entityId: string; x: number; y: number }[];
}

/** One animation frame of the watcher: where it holds and draws the walker. */
interface Frame {
  t: number;
  tile: Tile;
  action: string;
  drawn: Tile;
  /** Null when the frame has no account of the walker. */
  row: StampedRow | null;
}

const CORRIDOR_Y = 1;
const CORRIDOR_MIN_X = 1;
const CORRIDOR_MAX_X = 8;
/** How long the walker stands on its start tile before a walk, in steps, less the one step of
 *  slack the wait adds: each walk starts from rest on the watcher's screen. */
const REST_STEPS = 3;
/** "Drawn on the tile", in tiles. */
const ON_TILE_EPS = 1e-6;
/** Consecutive watcher frames that must draw the remote on its last tile to count as at rest. */
const REST_FRAMES = 10;
/**
 * Read by the walker's WebSocket route on every message the page sends: when set, a step is
 * held in `heldWalkerSends` instead of reaching the server, and any other message waits behind
 * a held step. Rows from the server reach the walker as they arrive. The held walk sets it, and
 * a walker-page observer releases one held step `RELEASE_DELAY_MS` after each of the walker's
 * own same-tile Idle rows, so the step lands on the server between 50 ms and one step after the
 * tick that wrote that row. The observer waits for the Idle row rather than a timer alone: a
 * timer alone adds the walker's frame time, so on a slow machine a step misses two ticks.
 */
let holdWalkerSends = false;

/**
 * How long the held walk's observer waits, after it decides to release a held step, before it
 * releases it, in ms. The server dates a held step that reaches it soon after the tick that wrote
 * the walker's Idle row up to 50 ms (ALLOW_MS, game-core world.rs) before its arrival, so the step
 * must arrive more than 50 ms after that tick for the tick that publishes it to still find it
 * walking, and less than one step (200 ms) after it for the next tick to publish it. This wait,
 * plus the observer's frame and the release's trip to the server, lands it between the two.
 *
 * The wait is set from a measurement. The instrument is `heldStepsOf` (`heldSteps` in
 * heldStream.ts), whose log (`formatHeldSteps`) the test records as each held walk's
 * `held-step-arrivals` annotation; its clock is the server's, read from the stamps on the
 * walker's rows the watcher drew (`moveStartedAtMs`, `writtenAtMs`). Load
 * only adds to the observer's frame and the release's trip, so it moves arrivals toward the
 * 200 ms edge, never toward 50 ms. Idle, at a wait of 100 ms, the arrival less the wait was
 * median 18, min 11, max 31 ms (20 runs, 100 steps, 00efc2aa, 2026-12-19). The wait is the
 * smallest multiple of 5 ms that, plus that min, is at least 65 ms. That keeps the least idle
 * arrival 15 ms clear of the 50 ms edge, which load never moves arrivals toward, so only idle
 * jitter must stay inside that margin, and leaves load the most room before the 200 ms edge.
 *
 * On a GitHub-hosted runner, at this wait, the held walk ran 40 times, alone on its shard
 * (run 53090734805, job `e2e-shard (1)`, 2027-01-01). Of the 200 held steps of its first 40 walks,
 * 7 arrived 200 ms or more after their tick and none at 50 ms or less: min 78, median 142, max
 * 248 ms. Three walks were repeated, each for a step that missed two ticks, and all 40 runs passed.
 */
const RELEASE_DELAY_MS = 55;

/** The held steps after the first of the walk `w`, dated by the server's stamps on the rows its
 *  watcher drew (`heldSteps` in heldStream.ts). */
function heldStepsOf(w: Walk): HeldStep[] {
  return heldSteps(
    w.frames.map((f) => f.row),
    w.start.x,
  );
}

/** The held walks the test with a step every other tick sets up at most: one, and a repeat for
 *  each of the first two whose stream fails a stream check that a late step explains
 *  (`isExplained`). */
const MAX_SETUPS = 3;

/** The reducer a step calls. The SDK's CallReducer frame carries the name as text. */
const STEP_REDUCER = 'enqueue_move';

/** One message the walker page sent while its sends are held. */
interface HeldSend {
  /** Whether the message is a step: a call of STEP_REDUCER. */
  readonly step: boolean;
  /** Forwards the message to the server. */
  readonly send: () => void;
}

/** The walker's held sends, oldest first. The oldest is always a step: a message that is not
 *  a step is held only behind one, so the server receives the page's messages in order. */
const heldWalkerSends: HeldSend[] = [];

/** Releases the page asked for while no step was held: the page's call and the routed frame
 *  travel separately, so a release can arrive first. Each lets the next step through at once. */
let stepReleasesOwed = 0;

/** The steps the route has seen since the held walk began. */
let walkerStepsRouted = 0;

/** Forward every held send to the server, in the order the page sent them. */
function releaseHeldWalkerSends(): void {
  for (const held of heldWalkerSends.splice(0)) held.send();
  stepReleasesOwed = 0;
}

/** Forward the oldest held step, and with it every message the page sent after that step and
 *  before its next one. Nothing unless the walker's sends are held. */
function releaseOneWalkerStep(): void {
  if (!holdWalkerSends) return;
  if (heldWalkerSends.length === 0) {
    stepReleasesOwed += 1;
    return;
  }
  do {
    (heldWalkerSends.shift() as HeldSend).send();
  } while (heldWalkerSends.length > 0 && !(heldWalkerSends[0] as HeldSend).step);
}

const snap = (p: Page): Promise<Snap> =>
  p.evaluate(() => {
    const g = (window as unknown as { __game: () => Snap }).__game();
    return {
      identity: g.identity,
      stepMs: g.stepMs,
      map: g.map,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      presenceCount: g.presenceCount,
      characters: g.characters,
      rendered: g.rendered,
    };
  });

async function ready(p: Page): Promise<void> {
  await p.waitForFunction(
    () => {
      const w = window as unknown as { __game?: () => Snap };
      if (!w.__game) return false;
      const g = w.__game();
      return g.identity !== '' && g.ownAuthTile !== null;
    },
    null,
    { timeout: 30_000 },
  );
}

/** What one recorded walk yields. */
interface Walk {
  frames: Frame[];
  start: Tile;
  end: Tile;
  /** +1 east, -1 west. */
  dir: 1 | -1;
  releaseAt: number;
  stepMs: number;
}

/** Whether some frame holds the walker's row more than one tile on from the frame before. */
function twoTileRow(frames: readonly Frame[]): boolean {
  return frames.some((f, i) => i > 0 && Math.abs(f.tile.x - (frames[i - 1] as Frame).tile.x) > 1);
}

test.describe
  .serial('remote walk — a watcher sees the walker keep walking between steps', () => {
    let browser: Browser;
    let ctxWalker: BrowserContext;
    let ctxWatcher: BrowserContext;
    let walker: Page;
    let watcher: Page;

    test.beforeAll(async () => {
      browser = await chromium.launch();
      ctxWalker = await browser.newContext();
      ctxWatcher = await browser.newContext();
      walker = await ctxWalker.newPage();
      watcher = await ctxWatcher.newPage();
      // Installed before the walker navigates, so its SpacetimeDB connection goes through the
      // route, and the walker page can call the release. While `holdWalkerSends` is set the
      // route holds each step the page sends, unless a release is owed to it, and holds any
      // other message only behind a held step; otherwise it forwards at once. It installs no
      // server-side handler, so Playwright forwards every server message to the page unchanged.
      await walker.exposeFunction('__releaseWalkerStep', releaseOneWalkerStep);
      await walker.routeWebSocket(/.*/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((m) => {
          if (!holdWalkerSends) {
            server.send(m);
            return;
          }
          const step = m.includes(STEP_REDUCER);
          if (step) walkerStepsRouted += 1;
          if (step && stepReleasesOwed > 0) {
            stepReleasesOwed -= 1;
            server.send(m);
          } else if (step || heldWalkerSends.length > 0) {
            heldWalkerSends.push({ step, send: () => server.send(m) });
          } else server.send(m);
        });
      });
      await walker.goto('/');
      await watcher.goto('/');
      await ready(walker);
      await ready(watcher);
      for (const p of [walker, watcher]) {
        await p.waitForFunction(
          () => (window as unknown as { __game: () => Snap }).__game().presenceCount === 2,
          null,
          { timeout: 30_000 },
        );
      }
    });

    test.afterAll(async () => {
      await browser.close();
    });

    /**
     * Records the watcher's view of `walkerId` once per animation frame into a fresh array at
     * `window.__remoteFrames`. The array is the recording: a frame callback whose array is no
     * longer the page's current one stops, so a new recording never runs beside an old one.
     */
    async function startFrames(walkerId: string): Promise<void> {
      await watcher.evaluate((id: string) => {
        const w = window as unknown as {
          __game: () => Snap & { why: (entityId: string) => { row: StampedRow } | null };
          __remoteFrames: Frame[];
        };
        const frames: Frame[] = [];
        w.__remoteFrames = frames;
        const sample = (t: number): void => {
          if (w.__remoteFrames !== frames) return;
          const g = w.__game();
          const c = g.characters.find((x) => x.entityId === id);
          const r = g.rendered.find((x) => x.entityId === id);
          const why = g.why(id);
          if (c !== undefined && r !== undefined) {
            frames.push({
              t,
              tile: { x: c.tileX, y: c.tileY },
              action: c.action,
              drawn: { x: r.x, y: r.y },
              row:
                why === null
                  ? null
                  : {
                      tileX: why.row.tileX,
                      action: why.row.action,
                      moveStartedAtMs: why.row.moveStartedAtMs,
                      writtenAtMs: why.row.writtenAtMs,
                    },
            });
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      }, walkerId);
    }

    /** Ends the current recording and returns its frames. */
    async function stopFrames(): Promise<Frame[]> {
      return watcher.evaluate(() => {
        const w = window as unknown as { __remoteFrames: Frame[] };
        const frames = w.__remoteFrames;
        w.__remoteFrames = [];
        return frames;
      });
    }

    /**
     * From rest, hold `key` until the walker's predicted tile is `steps` tiles from where it
     * stands, release, let everything settle, and return the watcher's frames. The key goes down
     * only after the walker has stood on its start tile, held by the watcher, for `REST_STEPS`
     * steps and one more of slack. The release is read on the watcher's clock just BEFORE the
     * key goes up, so the checked span can only be shorter.
     */
    async function walk(key: 'ArrowRight' | 'ArrowLeft', steps: number): Promise<Walk> {
      const dir = key === 'ArrowRight' ? 1 : -1;
      const w0 = await snap(walker);
      const start = w0.ownAuthTile;
      const walkerId = w0.ownEntityId;
      if (start === null || walkerId === null) throw new Error('the walker has no character row');
      expect(start.y, 'precondition: the walker stands on the corridor row').toBe(CORRIDOR_Y);
      for (let x = CORRIDOR_MIN_X; x <= CORRIDOR_MAX_X; x += 1) {
        const i = CORRIDOR_Y * w0.map.width + x;
        if (w0.map.walkable[i] !== true || w0.map.grass[i] === true) {
          throw new Error(
            `remote-walk precondition: (${x}, ${CORRIDOR_Y}) must be walkable and grass-free`,
          );
        }
      }
      const target = start.x + dir * steps;
      // The walk ends at least one tile inside the corridor, so the tile ahead is walkable.
      expect(target, 'precondition: the walk ends inside the corridor').toBeGreaterThan(
        CORRIDOR_MIN_X,
      );
      expect(target).toBeLessThan(CORRIDOR_MAX_X);
      const stepMs = w0.stepMs;
      // The watcher holds and draws the walker at rest on its start tile.
      await watcher.waitForFunction(
        ({ id, x }: { id: string; x: number }) => {
          const g = (window as unknown as { __game: () => Snap }).__game();
          const c = g.characters.find((d) => d.entityId === id);
          const r = g.rendered.find((d) => d.entityId === id);
          return c !== undefined && c.tileX === x && r !== undefined && Math.abs(r.x - x) < 1e-9;
        },
        { id: walkerId, x: start.x },
        { timeout: 15_000 },
      );
      // The walk starts from rest: the walker has stood on its start tile for REST_STEPS steps
      // and one more of slack since the watcher drew it there, so every move of the walk that
      // the watcher draws is a move of this walk.
      await watcher.waitForTimeout((REST_STEPS + 1) * stepMs);

      await startFrames(walkerId);

      // The walker's window must hold keyboard focus for the whole hold: main.ts releases
      // every held key on a window blur. No canvas click here: a click on a player opens the
      // world sheet, which blocks movement.
      await walker.bringToFront();
      await walker.keyboard.down(key);
      await walker.waitForFunction(
        (want: number) =>
          (window as unknown as { __game: () => Snap }).__game().ownPredictedTile?.x === want,
        target,
        { timeout: 20_000 },
      );
      const releaseAt = await watcher.evaluate(() => performance.now());
      await walker.keyboard.up(key);
      // The walker settles, then the watcher draws the remote at rest on the walker's last tile
      // for REST_FRAMES consecutive frames.
      await walker.waitForFunction(
        () => {
          const g = (window as unknown as { __game: () => Snap }).__game();
          const a = g.ownAuthTile;
          const q = g.ownPredictedTile;
          return a !== null && q !== null && a.x === q.x && a.y === q.y;
        },
        null,
        { timeout: 10_000 },
      );
      // The watcher's render time trails the walker's last row, so the remote gets time to settle before the rest condition is polled.
      await watcher.waitForTimeout(8 * stepMs);
      const end = (await snap(walker)).ownAuthTile;
      if (end === null) throw new Error('the walker lost its character row');
      await watcher.evaluate(() => {
        (window as unknown as { __restRun: number }).__restRun = 0;
      });
      await watcher
        .waitForFunction(
          (a: { id: string; x: number; y: number; eps: number; run: number }) => {
            const w = window as unknown as { __game: () => Snap; __restRun: number };
            const r = w.__game().rendered.find((d) => d.entityId === a.id);
            const on =
              r !== undefined && Math.abs(r.x - a.x) <= a.eps && Math.abs(r.y - a.y) <= a.eps;
            w.__restRun = on ? w.__restRun + 1 : 0;
            return w.__restRun >= a.run;
          },
          { id: walkerId, x: end.x, y: end.y, eps: ON_TILE_EPS, run: REST_FRAMES },
          { timeout: 10_000, polling: 'raf' },
        )
        .catch(async (err: unknown) => {
          const s = await snap(watcher);
          throw new Error(
            `the watcher never drew the remote at rest on the walker's last tile ` +
              `(${end.x},${end.y}): it draws ` +
              `${JSON.stringify(s.rendered.find((r) => r.entityId === walkerId))}: ${(err as Error).message}`,
          );
        });

      const frames = await stopFrames();
      return { frames, start, end, dir, releaseAt, stepMs };
    }

    /** When each tile reached the watcher: the first frame holding it (index k = k-th tile). */
    function arrivalsOf(w: Walk): { tiles: number[]; arrivals: number[]; log: string } {
      const tiles: number[] = [];
      for (const f of w.frames) {
        expect(f.tile.y, 'the remote never leaves the corridor row').toBe(CORRIDOR_Y);
        if (tiles[tiles.length - 1] !== f.tile.x) tiles.push(f.tile.x);
      }
      const arrivals = tiles.map((x) => (w.frames.find((f) => f.tile.x === x) as Frame).t);
      const log = arrivals.map((t, k) => `${tiles[k]}@${Math.round(t)}`).join(' ');
      return { tiles, arrivals, log };
    }

    /** The np-a.9 flow: the rows the watcher holds, where it draws the remote, and the rest. */
    function checkWalk(w: Walk, minSteps: number): void {
      const { frames, start, end, dir, releaseAt } = w;
      const steps = (end.x - start.x) * dir;
      expect(steps, 'ANTI-VACUITY: the walker actually walked').toBeGreaterThanOrEqual(minSteps);
      expect(end.y, 'the walk stays on the corridor row').toBe(CORRIDOR_Y);
      expect(frames.length, 'ANTI-VACUITY: the watcher sampled frames').toBeGreaterThan(steps * 4);

      // 1. The sampled row: tiles strictly increasing along the walk, from the start tile to the
      //    end tile. A tick's sample can skip a tile when two steps land inside one tick.
      const { tiles, log } = arrivalsOf(w);
      expect(tiles[0], `the first tile the watcher holds is the start tile (${log})`).toBe(start.x);
      expect(tiles[tiles.length - 1], `the last tile it holds is the end tile (${log})`).toBe(
        end.x,
      );
      expect(
        tiles.filter((x, i) => i > 0 && (x - (tiles[i - 1] as number)) * dir <= 0),
        `the tiles the watcher holds only advance along the walk: no step back (${log})`,
      ).toEqual([]);

      // 2. The sprite: on the corridor row, on tiles in walk order while the key is held, and
      //    never more than one tile past the newest row the watcher holds.
      const tileAlong = (x: number): number => Math.floor((x - start.x) * dir + ON_TILE_EPS);
      const backTiles: string[] = [];
      const ahead: string[] = [];
      for (let i = 0; i < frames.length; i += 1) {
        const cur = frames[i] as Frame;
        expect(cur.drawn.y, 'the sprite stays on the corridor row').toBeCloseTo(CORRIDOR_Y, 6);
        const past = (cur.drawn.x - cur.tile.x) * dir;
        if (past > 1 + 1e-3) {
          ahead.push(`${cur.drawn.x} with row ${cur.tile.x} at ${Math.round(cur.t)}`);
        }
        const prev = frames[i - 1];
        if (
          prev !== undefined &&
          cur.t <= releaseAt &&
          tileAlong(cur.drawn.x) < tileAlong(prev.drawn.x)
        ) {
          backTiles.push(`${prev.drawn.x} -> ${cur.drawn.x} at ${Math.round(cur.t)}`);
        }
      }
      expect(
        backTiles,
        `while the key is held the sprite is drawn on the walk's tiles in order (arrivals ${log})`,
      ).toEqual([]);
      expect(
        ahead,
        `the sprite is never drawn more than 1 tile past the newest row the watcher holds (arrivals ${log})`,
      ).toEqual([]);

      // 3. The rest: the last sampled frame draws the remote exactly on the walker's last tile.
      const last = frames[frames.length - 1] as Frame;
      expect(
        Math.abs(last.drawn.x - end.x),
        `the sprite comes to rest exactly on the walker's last tile ${end.x} (drawn ${last.drawn.x})`,
      ).toBeLessThanOrEqual(ON_TILE_EPS);
    }

    /**
     * One held walk east from (1,1) to (7,1), from rest; returns the watcher's frames. The walker's
     * sends are unheld again when it returns or throws.
     */
    async function heldWalk(): Promise<Walk> {
      // The walker's steps are held for the whole walk. Once per walker frame the observer
      // decides to release one step, while the walker has sent a step it has not released and
      // the walker's own row is an Idle row that no release has used, and releases it
      // RELEASE_DELAY_MS later. The server dates a held step that reaches it soon after the
      // tick that wrote that Idle row up to 50 ms before its arrival, so the step must arrive
      // more than 50 ms after that tick for the tick that publishes it to still find it
      // walking; it arrives within one step of that tick, so the next tick publishes it. That
      // tick writes the step's tile with action Walking, the step's slot still running; the
      // step behind it is held and cannot reach the server, so the tick after it, the slot
      // over, writes Idle. A row that is Idle and unused when the step goes out releases it
      // after the same delay: the press at the standing start (the row is Idle at rest) and the
      // step after a turn in place (the turn's row is Idle). The client sends the walk's next
      // step at the end of its own predicted slide, up to two steps unanswered
      // (`heldStepMayGo`, `UNSETTLED_STEP_CAP` in shell/movement.ts), so a step goes out while
      // the row is Walking or is the Idle row a release has used. That step waits for the next
      // Idle row, so the walker comes to have two steps in flight and each still misses exactly
      // one tick.
      // The key's release (`release_move`) is not a step: it goes with the step it was sent
      // behind.
      heldWalkerSends.length = 0;
      stepReleasesOwed = 0;
      walkerStepsRouted = 0;
      const stepsSent = (): Promise<number> =>
        walker.evaluate(
          () =>
            (window as unknown as { __game: () => { moveSendCount: number } }).__game()
              .moveSendCount,
        );
      const sentBefore = await stepsSent();
      holdWalkerSends = true;
      let w: Walk;
      try {
        await walker.evaluate((delayMs: number) => {
          const win = window as unknown as {
            __game: () => {
              moveSendCount: number;
              ownEntityId: string | null;
              ownSync: { ackedSeq: string } | null;
              characters: {
                entityId: string;
                tileX: number;
                tileY: number;
                facing: string;
                action: string;
              }[];
            };
            __releaseWalkerStep: () => Promise<void>;
            __holdObserving: boolean;
          };
          win.__holdObserving = true;
          let released = win.__game().moveSendCount;
          let usedRow = '';
          const observe = (): void => {
            if (!win.__holdObserving) return;
            const g = win.__game();
            const me = g.characters.find((c) => c.entityId === g.ownEntityId);
            // The row a release used stays the walker's row until a tick publishes an input
            // the server accepted or the end of the latest slot, and either changes one of these.
            const row =
              me === undefined
                ? ''
                : [me.tileX, me.tileY, me.facing, me.action, g.ownSync?.ackedSeq].join();
            if (g.moveSendCount > released && me?.action === 'Idle' && row !== usedRow) {
              released += 1;
              usedRow = row;
              // Handled: main.ts records an unhandled rejection as a client error and shows its
              // error overlay, and a fault in the test's release is not the client's.
              // e2e-lint-ok: the release delay shapes the held stream the test draws
              setTimeout(() => {
                win.__releaseWalkerStep().catch(() => {});
              }, delayMs);
            }
            requestAnimationFrame(observe);
          };
          requestAnimationFrame(observe);
        }, RELEASE_DELAY_MS);
        w = await walk('ArrowRight', 6); // (1,1) -> (7,1); (8,1) ahead is walkable
      } finally {
        holdWalkerSends = false;
        releaseHeldWalkerSends();
        // Tolerant: a closed walker page must not replace the walk's own error.
        await walker
          .evaluate(() => {
            (window as unknown as { __holdObserving: boolean }).__holdObserving = false;
          })
          .catch(() => {});
      }
      // FIXTURE: the route holds only what it recognises as a step. A step it did not recognise
      // reaches the server unheld, and the stream is then not the held one.
      const sentDuring = (await stepsSent()) - sentBefore;
      expect(
        walkerStepsRouted,
        `FIXTURE: the route recognised ${walkerStepsRouted} of the ${sentDuring} steps the ` +
          `walker sent as ${STEP_REDUCER} calls`,
      ).toBe(sentDuring);
      return w;
    }

    /**
     * The first stream check the held walk `w` fails: which, the gaps it names (each named in the
     * message by its ending tile), and the first line of its message (the check and the walk's
     * arrival log); or null when its stream meets every check. A failure of any other check is
     * thrown.
     */
    function streamFault(w: Walk): StreamFault | null {
      const { frames, releaseAt, stepMs } = w;
      const { tiles, arrivals, log } = arrivalsOf(w);
      /** The check being asserted, and the gaps it fails on. */
      let check: StreamFault['check'] = 'idle-rows';
      let named: StreamGap[] = [];
      try {
        // PRECONDITION — the hold shaped the stream: the watcher received the reported stream.
        // Between consecutive position changes it saw a same-tile Idle row, and the changes came
        // about two steps apart, not three, and no step inside the checked span missed two ticks.
        // Without it this test would only repeat the unheld one, or test a stream where a step
        // misses two ticks.
        let withIdle = 0;
        const gaps: number[] = [];
        for (let k = 2; k < arrivals.length; k += 1) {
          const from = arrivals[k - 1] as number;
          const to = arrivals[k] as number;
          gaps.push(to - from);
          if (
            frames.some(
              (f) => f.t > from && f.t < to && f.tile.x === tiles[k - 1] && f.action === 'Idle',
            )
          ) {
            withIdle += 1;
          }
        }
        gaps.sort((a, b) => a - b);
        const median = gaps[Math.floor(gaps.length / 2)] ?? 0;
        check = 'idle-rows';
        expect(
          withIdle,
          `PRECONDITION: an Idle row on the same tile between most position changes ` +
            `(${withIdle} of ${gaps.length}; arrivals ${log})`,
        ).toBeGreaterThanOrEqual(Math.ceil(gaps.length / 2));
        check = 'two-steps-apart';
        expect(
          median,
          `PRECONDITION: position changes about two steps apart (arrivals ${log})`,
        ).toBeGreaterThanOrEqual(1.5 * stepMs);
        // 2.5 steps: midway between the two-step stream and the three-step stream of a step that
        // missed two ticks.
        check = 'not-three-steps-apart';
        expect(
          median,
          `PRECONDITION: position changes about two steps apart, not three (arrivals ${log})`,
        ).toBeLessThan(2.5 * stepMs);
        // Every gap inside the checked span [arrivals[2], releaseAt]: k = 2 ends at the second
        // change, before the span. Read from `arrivals`, since `gaps` is sorted above.
        named = [];
        for (let k = 3; k < arrivals.length; k += 1) {
          const gap = gapEndingAt(tiles, arrivals, k);
          if (gap.endAtMs <= releaseAt && gap.ms >= 2.5 * stepMs) named.push(gap);
        }
        check = 'missed-two-ticks';
        expect(
          named.map(formatGap),
          `PRECONDITION: a step missed two ticks inside the checked span (gaps ` +
            `${named.map(formatGap).join(', ')}; arrivals ${log})`,
        ).toEqual([]);
        // The held walk shows at least two whole gaps between changes only if the third change
        // reaches the watcher at or before the key release.
        const thirdChange = arrivals[3];
        named = [];
        check = 'inconclusive';
        expect(
          thirdChange ?? Number.POSITIVE_INFINITY,
          `INCONCLUSIVE: the key was released before the third position change (release ` +
            `${Math.round(releaseAt)}; arrivals ${log})`,
        ).toBeLessThanOrEqual(releaseAt);
        // Two changes on consecutive ticks are not this stream. Every gap between two changes
        // ending by the release is checked.
        for (let k = 2; k < arrivals.length; k += 1) {
          const gap = gapEndingAt(tiles, arrivals, k);
          if (gap.endAtMs <= releaseAt && gap.ms < 1.5 * stepMs) named.push(gap);
        }
        check = 'consecutive-ticks';
        expect(
          named.map(formatGap),
          `PRECONDITION: two position changes on consecutive ticks at or before the release ` +
            `(gaps ${named.map(formatGap).join(', ')}; arrivals ${log})`,
        ).toEqual([]);
        return null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/^(PRECONDITION|INCONCLUSIVE): /.test(message)) throw err;
        return { check, gaps: named, message: message.split(/\r\n|\r|\n/)[0] as string };
      }
    }

    /**
     * Walks the walker back west, unheld, to the start tile (1,1) by a held key: the key goes up
     * once the walker's predicted tile is on the corridor's west end, and the walk ends once its
     * authoritative tile is there too. (0,1), west of the corridor, is a wall, so the walk ends
     * there.
     */
    async function walkBackToStart(): Promise<void> {
      const w0 = await snap(walker);
      const wall: Tile = { x: CORRIDOR_MIN_X - 1, y: CORRIDOR_Y };
      if (w0.map.walkable[wall.y * w0.map.width + wall.x] === true) {
        throw new Error(`FIXTURE: (${wall.x},${wall.y}), west of the corridor, is walkable`);
      }
      // The walker's window holds keyboard focus for the whole hold: a blur releases held keys.
      await walker.bringToFront();
      await walker.keyboard.down('ArrowLeft');
      try {
        await walker.waitForFunction(
          (x: number) =>
            (window as unknown as { __game: () => Snap }).__game().ownPredictedTile?.x === x,
          CORRIDOR_MIN_X,
          { timeout: 20_000 },
        );
      } finally {
        await walker.keyboard.up('ArrowLeft');
      }
      await walker.waitForFunction(
        () => {
          const g = (window as unknown as { __game: () => Snap }).__game();
          const a = g.ownAuthTile;
          const q = g.ownPredictedTile;
          return a !== null && q !== null && a.x === q.x && a.y === q.y;
        },
        null,
        { timeout: 10_000 },
      );
      const end = (await snap(walker)).ownAuthTile;
      if (end === null || end.x !== CORRIDOR_MIN_X || end.y !== CORRIDOR_Y) {
        throw new Error(
          `FIXTURE: the walk back ended on ${end === null ? 'no tile' : `(${end.x},${end.y})`}, ` +
            `not (${CORRIDOR_MIN_X},${CORRIDOR_Y})`,
        );
      }
    }

    test('with a step every other tick and an Idle row between steps, the remote is drawn on the walk`s tiles in order and comes to rest on the last tile [np-a.9]', async () => {
      // A held walk whose stream fails a stream check that a step reaching the server late
      // explains is not the stream this test draws: it is recorded, the walker walks back, and the
      // walk is held again, MAX_SETUPS held walks in all. A failed check no late step explains
      // fails the test at once, as does a drawing or FIXTURE failure. The drawing is asserted
      // once, on the first stream that meets every check.
      test.setTimeout(MAX_SETUPS * 45_000);
      const failed: string[] = [];
      for (let setup = 1; setup <= MAX_SETUPS; setup += 1) {
        if (setup > 1) await walkBackToStart();
        const w = await heldWalk();
        const steps = heldStepsOf(w);
        test.info().annotations.push({
          type: 'held-step-arrivals',
          description: `setup ${setup}: ${formatHeldSteps(steps)}`,
        });
        const fault = streamFault(w);
        if (fault === null) {
          checkWalk(w, 6);
          return;
        }
        const firstIdleTile = firstTileDrawnIdle(
          w.frames.map((f) => ({ tileX: f.tile.x, action: f.action })),
          w.start.x,
        );
        if (!isExplained(fault, steps, firstIdleTile)) {
          throw new Error(streamFailure(setup, fault, steps, failed));
        }
        failed.push(repeatRecord(setup, fault, steps, firstIdleTile));
        // CI's e2e job lists a passing test's repeated setups (scripts/e2e-shard-union.mjs).
        if (setup < MAX_SETUPS) {
          test.info().annotations.push({ type: 'setup-repeated', description: failed[setup - 1] });
        }
      }
      throw new Error(
        `SETUP: ${MAX_SETUPS} held walks failed a stream check; ${failed.join('; ')}`,
      );
    });

    test('with a step every tick, the remote is drawn on the walk`s tiles in order and comes to rest on the last tile, and on a leg of acknowledged steps the watcher`s row reaches the leg`s last tile [np-a.9]', async () => {
      holdWalkerSends = false;
      const w = await walk('ArrowLeft', 5); // (7,1) -> (2,1); (1,1) ahead is walkable
      // Two steps inside one tick reach the watcher as one row two tiles on.
      if (twoTileRow(w.frames)) {
        test.info().annotations.push({ type: 'two-tile row', description: arrivalsOf(w).log });
      }
      checkWalk(w, 5);

      // The stepped leg: each step is sent once the walker's own row shows the one before, so
      // every row is one tile on, and the watcher's row for the walker reaches the leg's end.
      const LEG_STEPS = 4;
      const legEnd = w.end.x + LEG_STEPS;
      expect(legEnd, 'precondition: the stepped leg ends inside the corridor').toBeLessThan(
        CORRIDOR_MAX_X,
      );
      const walkerId = (await snap(walker)).ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      await startFrames(walkerId);
      expect(
        await walkPath(
          walker,
          Array.from({ length: LEG_STEPS }, (): Dir => 'East'),
          'stepped leg east',
        ),
      ).toBe('arrived');
      await watcher.waitForFunction(
        (x: number) => {
          const f = (window as unknown as { __remoteFrames: Frame[] }).__remoteFrames;
          return f[f.length - 1]?.tile.x === x;
        },
        legEnd,
        { timeout: 10_000, polling: 'raf' },
      );
      await stopFrames();
    });
  });

// A walk that ends at a wall or on a warp, watched by a second player. Each test launches its own browser with two fresh players (both spawn on (1,1) in
// zone 0) and closes it in a `finally`. The watcher records, on every animation frame from before
// the walker's first key, where it draws the walker (`rendered`) and its row for the walker.
//
// WORLD FACTS (asserted at runtime, loudly): (0,1), west of the corridor, is not walkable; column
// x=1 is safe for y=2..4 and (1,5) is a warp source into another zone.

/** The slice of `__game()` the walk-end tests read. */
interface EndHook {
  map: RawTileMap;
  ownEntityId: string | null;
  ownAuthTile: Tile | null;
  ownPredictedTile: Tile | null;
  ownSync: { zoneId: number } | null;
  presenceCount: number;
  characters: { entityId: string; zoneId: number; tileX: number; tileY: number }[];
  rendered: { entityId: string; x: number; y: number }[];
}
type EndWindow = {
  __game: () => EndHook & { why: (id: string) => { watcher: object | null } | null };
};

/** One watcher frame: where it draws the walker (null when it does not) and its row for it. */
interface EndFrame {
  t: number;
  drawn: Tile | null;
  row: { zoneId: number; x: number; y: number } | null;
}

/** How long the walker keeps its key down after it reaches the tile beside the wall. */
const HOLD_INTO_WALL_MS = 600;
/** The warp source in zone 0 the warp walk ends on. */
const WARP_FROM: Tile = { x: 1, y: 5 };
const SPAWN: Tile = { x: CORRIDOR_MIN_X, y: CORRIDOR_Y };
/** The fewest distinct positions between tiles that show the watcher drew a walk. */
const MIN_BETWEEN = 3;
/** The most walks one test takes to see MIN_BETWEEN positions in one of them. */
const MAX_END_WALKS = 3;

const endSnap = (p: Page): Promise<EndHook> =>
  p.evaluate(() => {
    const g = (window as unknown as EndWindow).__game();
    return {
      map: g.map,
      ownEntityId: g.ownEntityId,
      ownAuthTile: g.ownAuthTile,
      ownPredictedTile: g.ownPredictedTile,
      ownSync: g.ownSync,
      presenceCount: g.presenceCount,
      characters: g.characters,
      rendered: g.rendered,
    };
  });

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
      () => (window as unknown as EndWindow).__game().presenceCount === 2,
      null,
      { timeout: 30_000 },
    );
  }
  return { walker: pages[0] as Page, watcher: pages[1] as Page };
}

/** Waits until the watcher holds the walker's row on `tile` and draws it at rest there. */
async function drawnAtRest(watcher: Page, id: string, tile: Tile): Promise<void> {
  await watcher.waitForFunction(
    (a: { id: string; x: number; y: number; eps: number }) => {
      const g = (window as unknown as EndWindow).__game();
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
  );
}

/** Starts the watcher's per-frame recorder for the walker `id`. */
async function recordEnd(watcher: Page, id: string): Promise<void> {
  await watcher.evaluate((entityId: string) => {
    const w = window as unknown as EndWindow & { __endFrames: EndFrame[]; __endRec: boolean };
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

/** Stops the recorder and returns its frames. */
const stopEnd = (watcher: Page): Promise<EndFrame[]> =>
  watcher.evaluate(() => {
    const w = window as unknown as { __endFrames: EndFrame[]; __endRec: boolean };
    w.__endRec = false;
    return w.__endFrames.slice();
  });

/** Waits until the walker is at rest and its own screen draws it on its authoritative tile;
 *  returns that tile. */
async function ownRest(walker: Page): Promise<Tile> {
  const handle = await walker.waitForFunction(
    (eps: number) => {
      const g = (window as unknown as EndWindow).__game();
      const a = g.ownAuthTile;
      const q = g.ownPredictedTile;
      const r = g.rendered.find((e) => e.entityId === g.ownEntityId);
      if (a === null || q === null || r === undefined || a.x !== q.x || a.y !== q.y) return false;
      return Math.abs(r.x - a.x) <= eps && Math.abs(r.y - a.y) <= eps ? { x: a.x, y: a.y } : false;
    },
    ON_TILE_EPS,
    { timeout: 10_000, polling: 'raf' },
  );
  return (await handle.jsonValue()) as Tile;
}

/** Waits until the watcher draws the walker on `tile` for REST_FRAMES consecutive frames. */
async function restOnWatcher(watcher: Page, id: string, tile: Tile): Promise<void> {
  await watcher.evaluate(() => {
    (window as unknown as { __endRun: number }).__endRun = 0;
  });
  await watcher.waitForFunction(
    (a: { id: string; x: number; y: number; eps: number; run: number }) => {
      const w = window as unknown as EndWindow & { __endRun: number };
      const r = w.__game().rendered.find((d) => d.entityId === a.id);
      const on = r !== undefined && Math.abs(r.x - a.x) <= a.eps && Math.abs(r.y - a.y) <= a.eps;
      w.__endRun = on ? w.__endRun + 1 : 0;
      return w.__endRun >= a.run;
    },
    { id, x: tile.x, y: tile.y, eps: ON_TILE_EPS, run: REST_FRAMES },
    { timeout: 15_000, polling: 'raf' },
  );
}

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

/** Takes walks, each in a browser of its own, until the watcher has drawn one between tiles
 *  (MIN_BETWEEN distinct positions or more), MAX_END_WALKS at most, and fails when it drew none so.
 *  `walk` checks what the watcher must never draw, on every walk, and returns the drawn distances.
 *  On a starved machine a walk can show too few frames to judge by: the watcher misses frames, or
 *  falls two tiles behind and then rightly puts the walker on its tile. */
async function walksSeen(
  walk: (browser: Browser) => Promise<{ t: number; v: number }[]>,
): Promise<void> {
  const seen: number[] = [];
  while (seen.length < MAX_END_WALKS && !seen.some((n) => n >= MIN_BETWEEN)) {
    const browser = await chromium.launch();
    try {
      seen.push(fractionalCount(await walk(browser)));
    } finally {
      await browser.close();
    }
  }
  expect(
    Math.max(...seen),
    `ANTI-VACUITY: the watcher drew the walker between tiles (${MIN_BETWEEN} distinct positions or more) in one of ${MAX_END_WALKS} walks: ${seen.join(', ')}`,
  ).toBeGreaterThanOrEqual(MIN_BETWEEN);
}

test.describe('remote walk end — the watcher draws a walk that stops at a wall or a warp', () => {
  test('a remote that walks into a wall and keeps its key down is drawn ending on the tile its own screen shows, never past it and never backward [wr261204-y2.13]', async () => {
    test.setTimeout(120_000);
    await walksSeen(async (browser) => {
      const { walker, watcher } = await twoPlayers(browser);
      const w0 = await endSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      const start: Tile = { x: CORRIDOR_MIN_X + 3, y: CORRIDOR_Y };
      for (let x = CORRIDOR_MIN_X; x <= start.x; x += 1) {
        expect(
          safeTile(w0.map, { x, y: CORRIDOR_Y }),
          `precondition: (${x},${CORRIDOR_Y}) is safe to walk`,
        ).toBe(true);
      }
      const wall = { x: CORRIDOR_MIN_X - 1, y: CORRIDOR_Y };
      expect(
        w0.map.walkable[wall.y * w0.map.width + wall.x],
        `precondition: (${wall.x},${wall.y}), west of the corridor, is a wall`,
      ).not.toBe(true);
      expect(await walkPath(walker, ['East', 'East', 'East'], 'to the walk start')).toBe('arrived');
      expect((await endSnap(walker)).ownAuthTile, 'the walk starts on (4,1)').toEqual(start);
      await drawnAtRest(watcher, walkerId, start);

      await recordEnd(watcher, walkerId);
      // The walker's window keeps focus for the whole hold: a blur releases held keys.
      await walker.bringToFront();
      await walker.keyboard.down('ArrowLeft');
      let releaseAt = Number.POSITIVE_INFINITY;
      try {
        await walker.waitForFunction(
          (x: number) => (window as unknown as EndWindow).__game().ownAuthTile?.x === x,
          CORRIDOR_MIN_X,
          { timeout: 20_000 },
        );
        // The key stays down HOLD_INTO_WALL_MS more, timed on the walker's own frames.
        await walker.evaluate(
          (ms: number) =>
            new Promise<void>((resolve) => {
              const t0 = performance.now();
              const tick = (): void => {
                if (performance.now() - t0 >= ms) resolve();
                else requestAnimationFrame(tick);
              };
              requestAnimationFrame(tick);
            }),
          HOLD_INTO_WALL_MS,
        );
        releaseAt = await watcher.evaluate(() => performance.now());
      } finally {
        await walker.keyboard.up('ArrowLeft');
      }
      const rest = await ownRest(walker);
      expect(rest, "the walker's own screen shows it at rest beside the wall").toEqual(SPAWN);
      await restOnWatcher(watcher, walkerId, rest).catch(async (err: unknown) => {
        const s = await endSnap(watcher);
        throw new Error(
          `the watcher never drew the walker at rest on (${rest.x},${rest.y}): it draws ` +
            `${JSON.stringify(s.rendered.find((r) => r.entityId === walkerId))}: ${(err as Error).message}`,
        );
      });
      const frames = await stopEnd(watcher);

      const along = alongOf(frames, 'x', start.x, -1);
      const finalAlong = start.x - rest.x;
      expect(along.length, 'ANTI-VACUITY: the watcher drew the walker').toBeGreaterThan(0);
      expect(backwardIn(along), 'the watcher never draws the walker backward').toEqual([]);
      expect(
        along.filter((p) => p.v > finalAlong + 1e-3).map((p) => `${p.v} at ${Math.round(p.t)}`),
        'the watcher never draws the walker past the tile beside the wall',
      ).toEqual([]);
      const last = frames[frames.length - 1];
      expect(last?.drawn, 'the last sampled frame draws the walker').not.toBeNull();
      expect(
        Math.abs((last?.drawn?.x ?? Number.NaN) - rest.x) <= ON_TILE_EPS &&
          Math.abs((last?.drawn?.y ?? Number.NaN) - rest.y) <= ON_TILE_EPS,
        `the last sampled frame draws the walker exactly on (${rest.x},${rest.y}): ` +
          `${JSON.stringify(last)}`,
      ).toBe(true);
      expect(
        frames.filter((f) => f.t > releaseAt && f.drawn !== null).length,
        "ANTI-VACUITY: the watcher sampled a frame after the walker's release",
      ).toBeGreaterThanOrEqual(1);
      return along;
    });
  });

  test('a remote that walks onto a warp tile leaves the watching screen, never drawn past the warp tile and never backward [wr261204-y2.13]', async () => {
    test.setTimeout(120_000);
    await walksSeen(async (browser) => {
      const { walker, watcher } = await twoPlayers(browser);
      const w0 = await endSnap(walker);
      const walkerId = w0.ownEntityId;
      if (walkerId === null) throw new Error('the walker has no character row');
      expect(w0.ownAuthTile, 'precondition: the walker spawns on (1,1)').toEqual(SPAWN);
      expect(w0.map.zone_id, 'precondition: the walker spawns in zone 0').toBe(0);
      for (let y = SPAWN.y + 1; y < WARP_FROM.y; y += 1) {
        expect(safeTile(w0.map, { x: WARP_FROM.x, y }), `precondition: (1,${y}) is safe`).toBe(
          true,
        );
      }
      const warp = (w0.map.warps ?? []).find(
        (w) => w.from.x === WARP_FROM.x && w.from.y === WARP_FROM.y,
      );
      if (warp === undefined) throw new Error('precondition: zone 0 has a warp on (1,5)');
      expect(warp.to_zone, 'precondition: the warp on (1,5) leads into another zone').not.toBe(
        w0.map.zone_id,
      );
      // A watcher reads the server's clock from the updates of characters' rows, and nobody has
      // moved yet: with no reading it puts the walker on its first tile and draws nothing between
      // (1,1) and it. One step east and back gives it readings before the walk it is judged on.
      expect(await walkPath(walker, ['East', 'West'], 'one step east and back')).toBe('arrived');
      await drawnAtRest(watcher, walkerId, SPAWN);
      expect(
        await watcher.evaluate(
          (id: string) => (window as unknown as EndWindow).__game().why(id)?.watcher ?? null,
          walkerId,
        ),
        "precondition: the watcher draws the walker on a reading of the server's clock",
      ).not.toBeNull();

      await recordEnd(watcher, walkerId);
      // The walker's window keeps focus for the whole hold: a blur releases held keys.
      await walker.bringToFront();
      await walker.keyboard.down('ArrowDown');
      try {
        await walker.waitForFunction(
          (zone: number) => (window as unknown as EndWindow).__game().ownSync?.zoneId === zone,
          warp.to_zone,
          { timeout: 20_000 },
        );
      } finally {
        await walker.keyboard.up('ArrowDown');
      }
      await watcher
        .waitForFunction(
          (id: string) =>
            !(window as unknown as EndWindow).__game().rendered.some((e) => e.entityId === id),
          walkerId,
          { timeout: 15_000, polling: 'raf' },
        )
        .catch((err: unknown) => {
          throw new Error(
            `the walker warped out of zone 0 and the watcher still draws it: ${(err as Error).message}`,
          );
        });
      const frames = await stopEnd(watcher);

      const along = alongOf(frames, 'y', SPAWN.y, 1);
      const warpAlong = WARP_FROM.y - SPAWN.y;
      expect(along.length, 'ANTI-VACUITY: the watcher drew the walker').toBeGreaterThan(0);
      expect(backwardIn(along), 'the watcher never draws the walker backward').toEqual([]);
      expect(
        along.filter((p) => p.v > warpAlong + 1e-3).map((p) => `${p.v} at ${Math.round(p.t)}`),
        'the watcher never draws the walker past the warp tile',
      ).toEqual([]);
      expect(
        frames[frames.length - 1]?.drawn,
        "the walker has left the watcher's drawn entities at the last sampled frame",
      ).toBeNull();
      return along;
    });
  });
});
