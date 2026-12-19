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

// Remote-walk e2e: one browser context WATCHES another walk a straight line: two walks by a held
// key, then a short leg by acknowledged steps.
//
// The server writes a walking character's public `character` row once per step, and again on
// the same tile (action Idle) whenever a tick finds its move queue empty. The row is the tick's
// sample, so two steps inside one tick show as one row change. The watcher's store keeps one
// snapshot per position (a same-tile row replaces the row and adds no snapshot, and a row more
// than one tile on restarts the ring at that row), so its interpolation ring (depth 4) holds
// neighbouring tiles one tile apart, newest last. The build draws remotes with
// one of two renderers (`__game().clock().watcher`): both continue a held straight walk past the
// newest tile they hold, at most one tile, and bring the remote to rest on the walker's last
// tile once the key's release (`release_move`) reaches them. These tests assert that flow only;
// a bound in milliseconds on drawn motion is proved on an injected clock in the unit suites.
//
// 1. HELD walk (east). The walker's steps (its `enqueue_move` calls) are held, and each of the
//    walker's own Idle rows releases one. The tick that drains a step writes the row with
//    action Walking, and the NEXT tick, finding the queue empty (the step after it is held),
//    writes the same-tile Idle row. Released on that Idle row, the held step reaches the server
//    just after that tick and well before the next (the release costs one walker frame and a
//    call into the test process), so every step misses exactly one tick, and the watcher
//    receives the stream players reported: position change, a same-tile Idle row one step
//    later, the next position change two steps after the previous one. One step per Idle row,
//    because the client sends a step behind an unanswered one once the held replies make its
//    link measure slow (`frameLoopMaySend` in shell/movement.ts): two steps released together
//    are drained on consecutive ticks. Asserted as a precondition, so a run where the hold did
//    not shape the stream, where a step missed two ticks, or where two steps came on
//    consecutive ticks, cannot pass. Each row is one tile on, so the ring reaches four tiles
//    advancing along the walk. The release crosses the test process, which a loaded machine
//    can hold up past the next tick: a held walk whose stream fails a precondition is recorded
//    (a `setup-repeated` annotation), walked back unheld to (1,1) and held again, at most three
//    held walks in all, and the test fails with `SETUP:` when none meets them. The last failed
//    setup gets no `setup-repeated` annotation, since nothing repeats it: its failed check is in
//    the `SETUP:` message only. The drawing is asserted only on the first stream that meets them,
//    once.
// 2. UNHELD walk (back west). Localhost: a step on every tick, no Idle row between steps. A
//    held key's steps can reach the server two inside one tick, published as one row two tiles
//    on, where the store restarts the ring. So this walk asserts the order, the rest and the
//    ring's per-frame rules, and the four-deep ring whenever its rows include four in a line, each
//    one tile on. The leg walked back east by acknowledged steps (`walkPath`: one row per tile)
//    asserts the four-deep ring on every run.
// Both walks share the two contexts and the corridor, and each starts from rest; the hold is a
// switch the route reads.
//
// The walker is driven by a held key (main.ts's real input path), and on the leg back east by
// `__game().step`; the watcher never moves.
// Everything is read from the watcher's `window.__game()` once per animation frame:
//   characters[].tileX/Y    the remote's authoritative tile in the watcher's store
//   characters[].action     the remote's row action (Idle rows are visible here)
//   characters[].history    the remote's interpolation ring, oldest first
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
    history: Tile[];
  }[];
  rendered: { entityId: string; x: number; y: number }[];
}

/** The walker's `character` row as the watcher's frame drew it, with the server's stamps
 *  (`__game().why(id).row`): ms since the epoch, as decimal strings. */
interface StampedRow {
  tileX: number;
  action: string;
  /** The start of the slot of the walker's latest move; an Idle row keeps its step's. */
  moveStartedAtMs: string;
  /** The time of the transaction that wrote the row: for a tick's row, that tick. */
  writtenAtMs: string;
}

/** One animation frame of the watcher: where it holds and draws the walker. */
interface Frame {
  t: number;
  tile: Tile;
  action: string;
  history: Tile[];
  drawn: Tile;
  /** Null when the frame has no account of the walker. */
  row: StampedRow | null;
}

const CORRIDOR_Y = 1;
const CORRIDOR_MIN_X = 1;
const CORRIDOR_MAX_X = 8;
/** The continuation window, in steps: JITTER_IDLE_GAP_STEPS (client/src/shared/interpConfig.ts). */
const WINDOW_STEPS = 3;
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
 * timer alone adds the walker's frame time, so on a slow machine a step misses two ticks and
 * arrives a whole continuation window after the one before.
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
 * The wait is set from a measurement. The instrument is `heldStepArrivals`, which the test
 * records as each held walk's `held-step-arrivals` annotation; its clock is the server's, read
 * from the stamps on the walker's rows the watcher drew (`moveStartedAtMs`, `writtenAtMs`). Load
 * only adds to the observer's frame and the release's trip, so it moves arrivals toward the
 * 200 ms edge, never toward 50 ms. Idle, at a wait of 100 ms, the arrival less the wait was
 * median 18, min 11, max 31 ms (20 runs, 100 steps, 00efc2aa, 2026-12-19). The wait is the
 * largest multiple of 5 ms that, plus that median, is at most 100 ms and, plus that min, is at
 * least 65 ms. The 100 ms target puts the median arrival halfway into the 200 ms step, so load
 * has 100 ms to push it before the 200 ms edge. The 65 ms target keeps the least idle arrival
 * 15 ms clear of the 50 ms edge, which load never moves arrivals toward, so only idle jitter
 * must stay inside that margin. Idle, at this wait, steps arrived median 107, min 92, max 135 ms
 * after the tick (20 runs, 100 steps, 2e164d4a, 2026-12-19): the median came out 7 ms above the
 * 98 ms the rule predicts (80 + 18), still inside the 125 ms the median was required to stay
 * within.
 */
const RELEASE_DELAY_MS = 80;

/** The server's step and tick, in ms: STEP_MS (game-core world.rs). */
const SERVER_STEP_MS = 200;
/** The most a held step is dated before its arrival, in ms: ALLOW_MS (game-core world.rs). */
const ALLOW_MS = 50;
/** How late after the previous step's end a held step is still dated ALLOW_MS before its
 *  arrival, in ms: LATE_STEP_SPAN_MS (game-core world.rs). */
const LATE_STEP_SPAN_MS = SERVER_STEP_MS;

/**
 * How long after the tick that wrote the walker's Idle row each later step of a held walk reached
 * the server, read from the server's stamps on the rows the watcher drew: `<tile>@<ms>` per
 * step, in walk order. The step's slot start is `next_held_slot` (game-core world.rs) of its
 * arrival L ms after the previous step's end, which this inverts: a start `d` ms after that end
 * is an arrival of `d + ALLOW_MS` for `0 < d <= LATE_STEP_SPAN_MS - ALLOW_MS`, of
 * `(d + LATE_STEP_SPAN_MS + ALLOW_MS) / 2` up to `d = LATE_STEP_SPAN_MS + ALLOW_MS`, and of
 * `d` past it. A start on that end (`d <= 0`) is an arrival at most ALLOW_MS after it, shown
 * `≤50`: unlike every other entry, which is measured from the tick that wrote the Idle row, this
 * one is measured from the end of the previous step's slot. A step whose Idle row no watcher
 * frame drew shows `?`. The step off the start tile is not listed: it follows no step.
 */
function heldStepArrivals(w: Walk): string {
  const rows: StampedRow[] = [];
  for (const f of w.frames) {
    if (f.row !== null && rows[rows.length - 1]?.writtenAtMs !== f.row.writtenAtMs) {
      rows.push(f.row);
    }
  }
  const out: string[] = [];
  /** The first Idle row on the current tile, once the watcher drew one. */
  let idle: StampedRow | undefined;
  for (let k = 1; k < rows.length; k += 1) {
    const row = rows[k] as StampedRow;
    const from = (rows[k - 1] as StampedRow).tileX;
    if (row.tileX === from) {
      if (idle === undefined && row.action === 'Idle') idle = row;
      continue;
    }
    if (from !== w.start.x) {
      if (idle === undefined) out.push(`${row.tileX}@?`);
      else {
        const prevEnd = Number(idle.moveStartedAtMs) + SERVER_STEP_MS;
        const d = Number(row.moveStartedAtMs) - prevEnd;
        const span = LATE_STEP_SPAN_MS + ALLOW_MS;
        if (d <= 0) out.push(`${row.tileX}@≤${ALLOW_MS}`);
        else {
          const late =
            d <= LATE_STEP_SPAN_MS - ALLOW_MS ? d + ALLOW_MS : d < span ? (d + span) / 2 : d;
          out.push(`${row.tileX}@${Math.round(prevEnd + late - Number(idle.writtenAtMs))}`);
        }
      }
    }
    idle = row.action === 'Idle' ? row : undefined;
  }
  return out.join(' ');
}

/** The held walks the test with a step every other tick sets up at most: one, and a repeat for
 *  each of the first two whose stream fails a stream check. */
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

/**
 * The frames whose interpolation ring breaks a rule that holds on every frame: it holds 1 to 4
 * tiles (the ring's depth is 4), its newest entry is the row's tile, and neighbouring entries
 * are one tile apart. One line per ring and rule, at the first frame that shows it.
 */
function ringFaults(frames: readonly Frame[]): string[] {
  const faults = new Map<string, string>();
  for (const f of frames) {
    const r = f.history.map((h) => h.x);
    const broken: string[] = [];
    if (r.length < 1 || r.length > 4) broken.push(`holds ${r.length} tiles, not 1 to 4`);
    if (r.length > 0 && r[r.length - 1] !== f.tile.x) {
      broken.push(`its newest tile is not the row's tile ${f.tile.x}`);
    }
    if (r.some((x, i) => i > 0 && Math.abs(x - (r[i - 1] as number)) !== 1)) {
      broken.push('neighbouring tiles are not one tile apart');
    }
    for (const rule of broken) {
      const key = `ring ${r.join(',')}: ${rule}`;
      if (!faults.has(key)) faults.set(key, `${key} (at ${Math.round(f.t)})`);
    }
  }
  return [...faults.values()];
}

/** Whether some frame's ring holds one tile right after a frame whose ring held more. */
function ringRestarted(frames: readonly Frame[]): boolean {
  return frames.some(
    (f, i) => i > 0 && f.history.length === 1 && (frames[i - 1] as Frame).history.length > 1,
  );
}

/** At some frame the ring holds four tiles strictly advancing along the walk (`dir`). */
function expectFourDeepRing(frames: readonly Frame[], dir: 1 | -1): void {
  const rings = frames.map((f) => f.history.map((h) => h.x));
  const ordered = rings.filter(
    (r) => r.length === 4 && r.every((x, i) => i === 0 || (x - (r[i - 1] as number)) * dir > 0),
  );
  expect(
    ordered.length,
    'during a straight walk the interpolation ring (depth 4) must at some frame hold four ' +
      'tiles strictly advancing along the walk. A snapshot per row update leaves it holding ' +
      `a tile twice. Rings seen: ${[...new Set(rings.map((r) => r.join(',')))].join(' | ')}`,
  ).toBeGreaterThanOrEqual(1);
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
              history: c.history,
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
     * only after the walker has stood on its start tile, held by the watcher, for longer than the
     * continuation window. The release is read on the watcher's clock just BEFORE the key goes
     * up, so the checked span can only be shorter.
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
      // The walk starts from rest as the watcher's store measures it: the walker has stood on
      // its start tile for longer than the continuation window, so the walk's first position
      // change is no jitter sample (the store takes one only from position changes at most that
      // window apart, and a same-tile row moves no base) and the render delay starts from the
      // value it holds at rest. A walk that starts sooner after the walker's row first arrives
      // raises the delay early and shortens how long a renderer that never continues stands
      // still. The wait is the window plus one step: the step of slack puts the first change
      // strictly past the store's `<=` gate at the window.
      await watcher.waitForTimeout((WINDOW_STEPS + 1) * stepMs);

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

      // 4. One snapshot per position, on every frame: the ring holds 1 to 4 tiles, its newest
      //    is the row the watcher holds, and neighbouring entries are one tile apart (a snapshot
      //    per row update holds a tile twice; a row two tiles on restarts the ring).
      expect(
        ringFaults(frames),
        "on every frame the interpolation ring holds 1 to 4 tiles, the newest the row's tile, " +
          `neighbours one tile apart (arrivals ${log})`,
      ).toEqual([]);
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
      // walking; it arrives within one step of that tick, so the next tick publishes it. With
      // one step in flight the client sends its next step only after the row acknowledging the
      // previous one arrives, and the tick that drained that step wrote it with action Walking;
      // a held step cannot reach the server, so only the next tick, finding the queue empty,
      // writes Idle. A row that is Idle and unused when the step goes out releases it after the
      // same delay: the press at the standing start (the row is Idle at rest) and the step
      // after a turn in place (the turn's row is Idle). Once two held replies have made the
      // link measure slow (`frameLoopMaySend` in shell/movement.ts) the client sends a step
      // behind the unanswered one, while the row is still the Idle row that released that one.
      // That step waits for the next Idle row, so from there the walker has two steps in flight
      // and each still misses exactly one tick.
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
            // The row a release used stays the walker's row until the server drains an input
            // or a tick finds the queue empty, and either changes one of these.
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
     * The first stream check the held walk `w` fails, as the first line of its message (the check
     * and the walk's arrival log), or null when its stream meets every check. A failure of any
     * other check is thrown.
     */
    function streamFault(w: Walk): string | null {
      const { frames, releaseAt, stepMs } = w;
      const { tiles, arrivals, log } = arrivalsOf(w);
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
        expect(
          withIdle,
          `PRECONDITION: an Idle row on the same tile between most position changes ` +
            `(${withIdle} of ${gaps.length}; arrivals ${log})`,
        ).toBeGreaterThanOrEqual(Math.ceil(gaps.length / 2));
        expect(
          median,
          `PRECONDITION: position changes about two steps apart (arrivals ${log})`,
        ).toBeGreaterThanOrEqual(1.5 * stepMs);
        // 2.5 steps: midway between the two-step stream and the three-step stream of a step that
        // missed two ticks.
        expect(
          median,
          `PRECONDITION: position changes about two steps apart, not three (arrivals ${log})`,
        ).toBeLessThan(2.5 * stepMs);
        // Every gap inside the checked span [arrivals[2], releaseAt]: k = 2 ends at the second
        // change, before the span. Read from `arrivals`, since `gaps` is sorted above.
        const missedTwo: string[] = [];
        for (let k = 3; k < arrivals.length; k += 1) {
          const at = arrivals[k] as number;
          const gap = at - (arrivals[k - 1] as number);
          if (at <= releaseAt && gap >= 2.5 * stepMs) {
            missedTwo.push(`${Math.round(gap)} ms ending at ${tiles[k]}@${Math.round(at)}`);
          }
        }
        expect(
          missedTwo,
          `PRECONDITION: a step missed two ticks inside the checked span (gaps ` +
            `${missedTwo.join(', ')}; arrivals ${log})`,
        ).toEqual([]);
        // The held walk shows at least two whole gaps between changes only if the third change
        // reaches the watcher at or before the key release.
        const thirdChange = arrivals[3];
        expect(
          thirdChange ?? Number.POSITIVE_INFINITY,
          `INCONCLUSIVE: the key was released before the third position change (release ` +
            `${Math.round(releaseAt)}; arrivals ${log})`,
        ).toBeLessThanOrEqual(releaseAt);
        // Two changes on consecutive ticks are not this stream. Every gap between two changes
        // ending by the release is checked.
        const consecutiveTicks: string[] = [];
        for (let k = 2; k < arrivals.length; k += 1) {
          const at = arrivals[k] as number;
          const gap = at - (arrivals[k - 1] as number);
          if (at <= releaseAt && gap < 1.5 * stepMs) {
            consecutiveTicks.push(`${Math.round(gap)} ms ending at ${tiles[k]}@${Math.round(at)}`);
          }
        }
        expect(
          consecutiveTicks,
          `PRECONDITION: two position changes on consecutive ticks at or before the release ` +
            `(gaps ${consecutiveTicks.join(', ')}; arrivals ${log})`,
        ).toEqual([]);
        return null;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!/^(PRECONDITION|INCONCLUSIVE): /.test(message)) throw err;
        return message.split(/\r\n|\r|\n/)[0] as string;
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
      // A held walk whose stream fails a stream check is not the stream this test draws: it is
      // recorded, the walker walks back, and the walk is held again, MAX_SETUPS held walks in
      // all. The drawing is asserted once, on the first stream that meets every check, so a
      // drawing or FIXTURE failure fails the test at once.
      test.setTimeout(MAX_SETUPS * 45_000);
      const failed: string[] = [];
      for (let setup = 1; setup <= MAX_SETUPS; setup += 1) {
        if (setup > 1) await walkBackToStart();
        const w = await heldWalk();
        test.info().annotations.push({
          type: 'held-step-arrivals',
          description: `setup ${setup}: ${heldStepArrivals(w)}`,
        });
        const fault = streamFault(w);
        if (fault === null) {
          checkWalk(w, 6);
          // The route lets one step through per unused Idle row, so at most one step reaches the
          // server every two ticks: each row is one tile on, and the ring reaches four tiles.
          expectFourDeepRing(w.frames, w.dir);
          return;
        }
        failed.push(`setup ${setup}: ${fault}`);
        // CI's e2e job lists a passing test's repeated setups (scripts/e2e-shard-union.mjs).
        if (setup < MAX_SETUPS) {
          test.info().annotations.push({ type: 'setup-repeated', description: failed[setup - 1] });
        }
      }
      throw new Error(
        `SETUP: ${MAX_SETUPS} held walks failed a stream check; ${failed.join('; ')}`,
      );
    });

    test('with a step every tick, the remote is drawn on the walk`s tiles in order and comes to rest on the last tile, and on a leg of acknowledged steps the ring holds four tiles in walk order [np-a.9]', async () => {
      holdWalkerSends = false;
      const w = await walk('ArrowLeft', 5); // (7,1) -> (2,1); (1,1) ahead is walkable
      // A ring of one tile after a deeper one: the store restarted it at a row two tiles on.
      if (ringRestarted(w.frames)) {
        test.info().annotations.push({ type: 'two-tile row', description: arrivalsOf(w).log });
      }
      checkWalk(w, 5);
      // If the held tiles include four in a line, each one tile on, the ring must hold four tiles.
      // Exact: the store restarts the ring only at a row more than one tile on and a frame exists
      // for every tile, so the frame that first holds the line's fourth tile holds those four;
      // with no such line, no ring holds four tiles advancing along the walk.
      const { tiles } = arrivalsOf(w);
      const fourInLine = tiles.some(
        (_, i) =>
          i >= 3 &&
          [i - 2, i - 1, i].every(
            (k) => ((tiles[k] as number) - (tiles[k - 1] as number)) * w.dir === 1,
          ),
      );
      if (fourInLine) expectFourDeepRing(w.frames, w.dir);

      // The stepped leg: each step is sent once the walker's own row shows the one before, so
      // every row is one tile on, and the ring must reach four tiles advancing east.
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
      const leg = await stopFrames();
      expect(
        ringFaults(leg),
        'on every frame of the stepped leg the interpolation ring holds 1 to 4 tiles, the newest ' +
          "the row's tile, neighbours one tile apart",
      ).toEqual([]);
      expectFourDeepRing(leg, 1);
    });
  });

// A walk that ends at a wall or on a warp, watched by a second player, with the watcher drawing
// remotes. Each test launches its own browser with two fresh players (both spawn on (1,1) in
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
  clock: () => { watcher: 'on' | 'off' };
}
type EndWindow = { __game: () => EndHook };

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

const endSnap = (p: Page): Promise<Omit<EndHook, 'clock'>> =>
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

/** Skips the test unless the watcher's build draws remotes with the watcher. */
async function skipUnlessWatcher(p: Page): Promise<void> {
  const flag = await p.evaluate(() => (window as unknown as EndWindow).__game().clock().watcher);
  expect(['on', 'off'], 'the hook reports which renderer draws remotes').toContain(flag);
  test.skip(
    flag !== 'on',
    'the watcher draws remotes only in a build started with VITE_MR_REMOTE_WATCHER=on',
  );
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

test.describe('remote walk end — the watcher draws a walk that stops at a wall or a warp', () => {
  test('a remote that walks into a wall and keeps its key down is drawn ending on the tile its own screen shows, never past it and never backward [wr261204-y2.13]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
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
        fractionalCount(along),
        'ANTI-VACUITY: the watcher drew the walker between tiles (3 distinct positions or more)',
      ).toBeGreaterThanOrEqual(3);
      expect(
        frames.filter((f) => f.t > releaseAt && f.drawn !== null).length,
        "ANTI-VACUITY: the watcher sampled a frame after the walker's release",
      ).toBeGreaterThanOrEqual(1);
    } finally {
      await browser.close();
    }
  });

  test('a remote that walks onto a warp tile leaves the watching screen, never drawn past the warp tile and never backward [wr261204-y2.13]', async () => {
    test.setTimeout(120_000);
    const browser = await chromium.launch();
    try {
      const { walker, watcher } = await twoPlayers(browser);
      await skipUnlessWatcher(watcher);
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
      await drawnAtRest(watcher, walkerId, SPAWN);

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
      expect(
        fractionalCount(along),
        'ANTI-VACUITY: the watcher drew the walker between tiles (3 distinct positions or more)',
      ).toBeGreaterThanOrEqual(3);
    } finally {
      await browser.close();
    }
  });
});
