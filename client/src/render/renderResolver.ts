// render/renderResolver.ts — the M8.6b smoothness coordinator.
//
// Glue (functional-core/imperative-shell): the pure decision logic lives in
// `SlideClock` (own char) and `interpolation.ts` (remotes); this stateful coordinator
// just routes each stored character to the right one and folds the predicted state
// in for the own entity. It owns the own `SlideClock`, each remote's last drawn position, each
// remote's account of the last frame and the last clock frame's render time, and nothing else;
// the accounts `whyRemote` hands out sit in one module-level map shared by every resolver, keyed
// by the entity objects returned.
// It never reads/writes the store or the predictor, and never calls `performance.now()`: `now`
// is injected, so it stays pure-of-IO and trivially testable.
//
// One-way flow: `server -> store -> resolve -> render`. The own
// character animates on a LOCAL slide clock keyed to the predicted TARGET-TILE (never
// the server's `move_started_at` — that re-stamps every tick and would restart the
// slide, the v1 stutter). A remote is drawn in the past from the interpolation buffer — on the
// adaptive delay (the client flag's default) or, on the flag's `clock`, with its rows placed at
// their write stamps and read at serverNow − Delta — and HOLDS at its newest snapshot, except on a straight
// walk whose newest row is `held` (its player still holds a direction): then it is continued at
// most half a tile past its newest tile, toward a walkable tile, until the continuation window
// after its newest step runs out. Its drawn position is walked to each frame's target at no more
// than one tile per step, so a late step, a turn or the end of the window does not jump it; only a
// remote two tiles or more from its target is drawn at the target. The one other jump: a row
// that is not held ends a continued walk, and a remote drawn past that row's tile along its walk
// is drawn back onto it in that frame, since its player has stopped there.
//
// Built with a feed (the `REMOTE_WATCHER` flag), a frame with a clock reading draws its remotes
// from `remoteTimeline.ts` instead: each remote has a `RemoteWatcher` fed the rows and move events
// that arrived since the frame before, and all of them are read at one `RenderClock` time. The
// resolver owns those watchers and that clock; a frame without a clock reading and a
// reduced-motion frame drop them and draw as above. A watcher draws a remote's zone change on
// its timeline: a remote that appears in a zone already on screen is first drawn when its row
// takes effect, and one whose row left the zone (or the store) is drawn on until its watcher
// says it is gone. A change of the drawn zone drops every watcher.

import type { WasmCharacterState } from '../convert/convert';
import type { FeedItem, Snapshot, StoreCharacter, StoredCharacter } from '../net/store';
import { JITTER_IDLE_GAP_STEPS, REMOTE_SNAP_TILES } from './config';
import {
  adaptiveInterpDelayMs,
  continueWalk,
  type InterpSample,
  interpDelayMs,
  interpolate,
  interpolateHistory,
  interpolateReducedMotion,
  type RenderPos,
  slewToward,
  type Walk,
  walkOf,
} from './interpolation';
import {
  arrivalMs,
  RemoteWatcher,
  RenderClock,
  type WatcherDraw,
  type WatcherRow,
  type WatcherValues,
  type WatcherWhy,
  watcherValues,
} from './remoteTimeline';
import { SlideClock, type SlideTile } from './slideClock';
import type { RenderEntity } from './world';

/**
 * A new authoritative own-target farther than this many tiles
 * (Chebyshev) from the slide clock's CURRENT target is a POSITION jump (server
 * correction / same-zone respawn / dropped-update catch-up), not a step — snap
 * through the existing `snapped` path instead of gliding it over one STEP_MS.
 * `1` because a normal single-axis step is exactly Chebyshev 1 and must still
 * slide (the anti-stutter core). Parallels predictor's `SNAP_GAP_STEPS`.
 */
const SNAP_DIVERGENCE_TILES = 1;

/** Chebyshev (chessboard) tile distance = the largest per-axis gap. Chosen over
 *  Manhattan so a 1-tile diagonal (dx=dy=1) is distance 1 (still slides), not 2. */
function chebyshev(a: SlideTile, b: SlideTile): number {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

export interface ResolveInput {
  readonly characters: Iterable<StoredCharacter>;
  /** The own player's entity id, or undefined before login resolves it. */
  readonly ownEntityId: bigint | undefined;
  /** The predictor's current own state, or undefined before the first drain. */
  readonly predicted: WasmCharacterState | undefined;
  /** The predictor's last-drain snap signal: jump the own render, don't animate. */
  readonly snapped: boolean;
  /** Injected render clock (ms) — never `performance.now()` in here. */
  readonly now: number;
  /** Only render characters in this zone. When undefined, all
   *  characters are rendered (pre-M11c behaviour, used in unit tests). */
  readonly currentZoneId?: number;
  /** The OS reduced-motion preference, injected the
   *  same way `now` is — this module never reads a global (`motionPreference.ts` is
   *  the sole owner of that read). OPTIONAL with default false, a declared deviation
   *  from §2.5's required-field wording: S7 may not touch main.ts (spec §4 keeps S7
   *  main.ts-free), so the existing resolve() call there must keep compiling unedited.
   *  S5 wires the live value at that call site and may then tighten it to required. */
  readonly reduceMotion?: boolean;
  /** Whether a character may stand on a tile of the current zone; false outside the map
   *  (`walkableIn`). A remote's walk is continued only toward a tile this allows, so without
   *  it no remote is drawn past its newest authoritative tile. */
  readonly walkable?: (tileX: number, tileY: number) => boolean;
  /** Remote playback on the server clock. Absent: the adaptive delay (the flag's default).
   *  Null: the clock has no write sample yet. */
  readonly timeline?: RemoteTimeline | null;
  /** Whether a tile of the current zone is a warp's `from` tile (`warpIn`). A watcher draws no
   *  implied step off one: the character leaves the zone there. */
  readonly isWarp?: (tileX: number, tileY: number) => boolean;
}

/** What a resolver built to draw remotes by their watchers is given: the turn duration, and each
 *  character's rows and move events in arrival order (`AuthoritativeStore.feed`). */
export interface WatcherSource {
  readonly turnMs: number;
  readonly feed: (entityId: bigint) => readonly FeedItem[];
  /** The tile a remote's continued step never leaves, from the encounter hint of `row`;
   *  undefined for none. Asked once for each row a watcher is given. */
  readonly stopBound?: (row: StoreCharacter) => StopBound | undefined;
  /** The watcher's values to draw with, where they are not `WATCHER_VALUES`. */
  readonly values?: Partial<WatcherValues>;
}

/** A tile on a remote's path that its watcher draws no continued step from. */
type StopBound = { readonly x: number; readonly y: number };

/** One frame's reading of the server clock: the estimate of server time now and Delta. */
export interface RemoteTimeline {
  readonly serverNowMs: number;
  readonly deltaMs: number;
}

/** What the clock playback reads of the server clock (`net/serverClock.ts`). */
export interface TimelineClock {
  now(localNowMs: number): number;
  deltaMs(frameMs: number): number | undefined;
}

/** The `timeline` a frame passes `resolve` under `playback`: none on the adaptive delay; on the
 *  server clock null before its first write sample, else the server time now and Delta read at a
 *  frame of `frameMs`. */
export function remoteTimeline(
  playback: 'clock' | 'adaptive',
  clock: TimelineClock,
  frameMs: number,
  localNowMs: number,
): RemoteTimeline | null | undefined {
  if (playback === 'adaptive') return undefined;
  const deltaMs = clock.deltaMs(frameMs);
  return deltaMs === undefined ? null : { serverNowMs: clock.now(localNowMs), deltaMs };
}

/** The walkability predicate over a zone's wasm tile grid (`zone_map()`): a tile outside the
 *  grid, like a fractional coordinate, is not walkable. */
export function walkableIn(grid: {
  readonly width: number;
  readonly height: number;
  readonly walkable: readonly boolean[];
}): (tileX: number, tileY: number) => boolean {
  return (x, y) =>
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    x >= 0 &&
    y >= 0 &&
    x < grid.width &&
    y < grid.height &&
    grid.walkable[y * grid.width + x] === true;
}

/** The warp predicate over a zone's wasm tile grid (`zone_map()`): true on the `from` tile of
 *  each of its warps. */
export function warpIn(grid: {
  readonly warps?: readonly { readonly from: { readonly x: number; readonly y: number } }[];
}): (tileX: number, tileY: number) => boolean {
  const warps = grid.warps ?? [];
  return (x, y) => warps.some((w) => w.from.x === x && w.from.y === y);
}

/** Where a remote was last drawn, and when. */
interface RemoteRender extends RenderPos {
  readonly at: number;
}

/** The branch that set a remote's drawn position on a frame. The buffer first asks for a target:
 *  `continue` (a straight walk drawn on past its newest tile), `hold` (on the tile of a row it
 *  holds: at or past the newest row, clamped at the oldest, or waiting out an idle gap) or
 *  `interpolate` (between two held rows). The drawn position is then walked to the target, and
 *  two outcomes replace the target's kind: `slew` (the remote is short of the target: it moves
 *  at no more than one tile per step, or is kept from moving backward along a straight walk)
 *  and `place` (it was put on a target it was not drawn on the frame before, without walking
 *  there: its first frame, the first frame after reduced motion, a store snap, a clock that ran
 *  backward, or REMOTE_SNAP_TILES or more to cover).
 *  `reduced-motion` is the arm that draws the row's tile and nothing else.
 *  A remote drawn by its watcher reports the watcher's branch (`WatcherBranch`): `known`,
 *  `implied`, `withdraw`, `stand`, `place` or `reduced-motion`. */
export type RemoteBranch =
  | 'interpolate'
  | 'hold'
  | 'continue'
  | 'slew'
  | 'place'
  | 'reduced-motion'
  | 'known'
  | 'implied'
  | 'withdraw'
  | 'stand';

/** What moved a remote from one branch to another: its first frame with an account
 *  (`first-frame`), the reduced-motion preference (`reduced-motion`), a row that arrived since
 *  the frame before, whether or not that row is what changed the branch (`row`), a move event
 *  its watcher was fed since the frame before (`event`, which outranks `row`), or the frame clock
 *  alone (`clock`). */
export type BranchCause = 'first-frame' | 'reduced-motion' | 'row' | 'event' | 'clock';

export interface BranchChange {
  /** The frame clock (`now`) of the frame that took the new branch. */
  readonly at: number;
  /** The branch of the frame before; undefined when the remote had no account on it. */
  readonly from: RemoteBranch | undefined;
  readonly to: RemoteBranch;
  readonly cause: BranchCause;
}

/** How one remote was drawn on one frame. */
export interface RemoteWhy {
  /** The store entry the frame read for this remote: the very object handed to `resolve`. */
  readonly character: StoredCharacter;
  /** The interpolation delay in use this frame (ms): the render clock was `now - delayMs`.
   *  0 under reduced motion, which reads no clock. For a remote drawn by its watcher, the
   *  server-time estimate less the frame's render time. */
  readonly delayMs: number;
  readonly branch: RemoteBranch;
  /** The newest branch change of this remote; its first frame with an account counts as one. */
  readonly lastCause: BranchChange;
  /** The watcher's account, with the Delta and the render-time target of the frame; absent for a
   *  remote not drawn by a watcher. */
  readonly watcher?: WatcherWhy & { readonly deltaMs: number; readonly targetMs: number };
}

/** A remote's watcher, the `n` of the last feed item it was given, what it was fed for the
 *  current frame, the stop bound of the newest row of the drawn zone it was given, and the last
 *  store entry of the drawn zone the resolver was handed for the remote. `departing` is the
 *  watcher, and the last store entry, of a stay the remote left and came back from: it is drawn
 *  until it is gone, and `watcher` only after. */
interface Watched {
  readonly watcher: RemoteWatcher;
  readonly departing:
    | { readonly watcher: RemoteWatcher; readonly character: StoredCharacter }
    | undefined;
  readonly lastN: number;
  readonly fed: 'event' | 'row' | undefined;
  readonly stopBound: StopBound | undefined;
  readonly character: StoredCharacter;
}

/** A frame drawn by the watchers: the clocks' reading and each remote's watcher. */
interface WatcherFrameState {
  readonly renderTimeMs: number;
  readonly targetMs: number;
  readonly timeline: RemoteTimeline;
  readonly watched: Map<bigint, Watched>;
}

/** What a frame's watchers are fed from: the source, the drawn zone and the server time. */
interface WatcherFeed {
  readonly source: WatcherSource;
  readonly zoneId: number | undefined;
  readonly serverNowMs: number;
  /** The render time the frame before drew its watchers at; undefined when it drew none. */
  readonly drawnToMs: number | undefined;
}

const NOWHERE = (): boolean => false;

/** The account of every remote entity a `resolve` call returned, by the entity object, so an
 *  account is by construction the account of the frame that drew that entity. It keeps no
 *  entity alive. */
const accounts = new WeakMap<RenderEntity, RemoteWhy>();

/** How `entity` was drawn: the account of the `resolve` call that returned that very object.
 *  Undefined for an entity drawn from the slide clock (the own character once it has a predicted
 *  state) and for an object no `resolve` call returned. */
export function whyRemote(entity: RenderEntity): RemoteWhy | undefined {
  return accounts.get(entity);
}

/** How a frame plays remotes back: the adaptive delay (the flag's default), on their newest tile
 *  (the clock has no write sample yet), or on the server clock at render time `t`. */
type Playback =
  | { readonly kind: 'adaptive' }
  | { readonly kind: 'tiles' }
  | { readonly kind: 'clock'; readonly t: number; readonly deltaMs: number };

/** A remote's snapshots on the server timeline, each at its write stamp: the newest run whose
 *  stamps never decrease. */
function onServerTimeline(snapshots: readonly Snapshot[]): InterpSample[] {
  let from = snapshots.length - 1;
  while (
    from > 0 &&
    (snapshots[from - 1] as Snapshot).writtenAtMs <= (snapshots[from] as Snapshot).writtenAtMs
  )
    from -= 1;
  return snapshots
    .slice(from)
    .map((s) => ({ tileX: s.tileX, tileY: s.tileY, receivedAt: s.writtenAtMs }));
}

/** Whether `p` is exactly the tile of a row the character's buffer holds. */
function onHeldRow(c: StoredCharacter, p: RenderPos): boolean {
  const on = (s: Snapshot | undefined): boolean =>
    s !== undefined && s.tileX === p.x && s.tileY === p.y;
  return c.snapshots.length > 0 ? c.snapshots.some(on) : on(c.latest) || on(c.prev);
}

export class RenderResolver {
  readonly #stepMs: number;
  /** The own character's self-owned slide clock; lazily seeded on first own frame. */
  #ownClock: SlideClock | undefined;
  /** Where each remote was drawn on the last frame, so a change of target is walked, not
   *  jumped. Rebuilt every frame: a remote that was not drawn (gone from the store, in another
   *  zone, or drawn by the reduced-motion arm) starts over at its target. */
  #remotes = new Map<bigint, RemoteRender>();
  /** Each remote's account of the last frame, the reduced-motion ones too, so a branch change
   *  can name the branch it left. Rebuilt every frame: a remote that was not drawn starts over
   *  with a first-frame change. */
  #whys = new Map<bigint, RemoteWhy>();
  /** The render time the last clock-playback frame read the remotes at; undefined after a frame
   *  without a clock reading and after `reset()`. */
  #clockT: number | undefined;
  /** Set when remotes are drawn by their watchers on a frame with a clock reading. */
  readonly #source: WatcherSource | undefined;
  /** The values the watchers and their clock draw by. */
  readonly #values: WatcherValues;
  /** The watcher of each remote the last frame held one for: the remotes it drew, and those still
   *  entering. Rebuilt every such frame, less the ones that frame found gone, and empty after any
   *  other: a remote with no watcher starts a new one. */
  #watched: ReadonlyMap<bigint, Watched> = new Map();
  /** Every character the last frame returned an entity for, the own one included. */
  #returned: ReadonlySet<bigint> = new Set();
  /** The zone the last frame's watchers drew; undefined after a frame they did not draw. */
  #watchedView: { readonly zoneId: number | undefined } | undefined;
  /** The render time of the watchers; undefined after a frame they did not draw. */
  #renderClock: RenderClock | undefined;
  /** The render time the last frame's watchers drew at; undefined after a frame they did not. */
  #renderT: number | undefined;

  constructor(stepMs: number, watcher?: WatcherSource) {
    this.#stepMs = stepMs;
    this.#source = watcher;
    this.#values = watcherValues(watcher?.values);
  }

  resolve(input: ResolveInput): RenderEntity[] {
    const {
      ownEntityId,
      predicted,
      snapped,
      now,
      currentZoneId,
      reduceMotion = false,
      walkable,
      timeline,
    } = input;
    let { characters } = input;
    const ownDrawn = (c: StoredCharacter): boolean =>
      ownEntityId !== undefined && c.row.entityId === ownEntityId && predicted !== undefined;
    let watching: WatcherFrameState | undefined;
    const source = this.#source;
    if (source !== undefined && timeline !== undefined && timeline !== null && !reduceMotion) {
      // Every watcher is fed before the render time moves, and the render time is one for all.
      const list = [...characters];
      characters = list;
      // The watchers of another drawn zone are dropped: nothing of the zone left is drawn.
      const sameView =
        this.#watchedView !== undefined && this.#watchedView.zoneId === currentZoneId;
      const before: ReadonlyMap<bigint, Watched> = sameView ? this.#watched : new Map();
      const feed: WatcherFeed = {
        source,
        zoneId: currentZoneId,
        serverNowMs: timeline.serverNowMs,
        drawnToMs: this.#renderT,
      };
      const watched = new Map<bigint, Watched>();
      const held = new Set<bigint>();
      for (const c of list) {
        const id = c.row.entityId;
        held.add(id);
        if (ownDrawn(c)) continue;
        const was = before.get(id);
        if (currentZoneId === undefined || c.row.zoneId === currentZoneId) {
          // A remote new to a zone already on screen is drawn from when its row takes effect.
          const entering = sameView && !this.#returned.has(id);
          watched.set(id, this.#feedWatcher(id, c, was, entering, feed));
        } else if (was !== undefined) {
          watched.set(id, this.#feedWatcher(id, undefined, was, false, feed));
        }
      }
      for (const [id, was] of before)
        if (!held.has(id)) watched.set(id, this.#feedWatcher(id, undefined, was, false, feed));
      let fast = true;
      for (const w of watched.values())
        if (w.watcher.compressing() || w.departing?.watcher.compressing() === true) fast = false;
      this.#renderClock ??= new RenderClock({ stepMs: this.#stepMs, ...this.#values });
      const frame = { wallMs: now, serverNowMs: timeline.serverNowMs, deltaMs: timeline.deltaMs };
      watching = { ...this.#renderClock.advance(frame, fast), timeline, watched };
      this.#renderT = watching.renderTimeMs;
      this.#watched = watched;
      this.#watchedView = { zoneId: currentZoneId };
    } else if (source !== undefined) {
      this.#watched = new Map();
      this.#watchedView = undefined;
      this.#renderClock = undefined;
      this.#renderT = undefined;
    }
    // Clock playback reads every remote at one render time, serverNow − Delta. A Delta that rises
    // by up to a step holds the render time where it was instead of moving it back.
    let clockT: number | undefined;
    if (timeline !== undefined && timeline !== null) {
      const target = timeline.serverNowMs - timeline.deltaMs;
      const prev = this.#clockT;
      clockT = prev !== undefined && target < prev && prev - target <= this.#stepMs ? prev : target;
    }
    this.#clockT = clockT;
    const playback: Playback =
      timeline === undefined
        ? { kind: 'adaptive' }
        : timeline === null || clockT === undefined
          ? { kind: 'tiles' }
          : { kind: 'clock', t: clockT, deltaMs: timeline.deltaMs };
    const out: RenderEntity[] = [];
    const drawn = new Map<bigint, RemoteRender>();
    const whys = new Map<bigint, RemoteWhy>();

    const visited = new Set<bigint>();
    /** Draw one remote by its watcher, once a frame: none while it is entering, none once it is
     *  gone. */
    const drawWatched = (id: bigint, state: WatcherFrameState): void => {
      let watched = state.watched.get(id);
      if (watched === undefined || visited.has(id)) return;
      visited.add(id);
      const at = {
        renderTimeMs: state.renderTimeMs,
        walkable: walkable ?? NOWHERE,
        ...(input.isWarp === undefined ? {} : { isWarp: input.isWarp }),
      };
      let d: WatcherDraw | undefined;
      let c = watched.character;
      if (watched.departing !== undefined) {
        d = watched.departing.watcher.draw(at);
        if (d.phase !== 'gone') c = watched.departing.character;
        else {
          d = undefined;
          watched = { ...watched, departing: undefined };
          state.watched.set(id, watched);
        }
      }
      d ??= watched.watcher.draw({
        ...at,
        ...(watched.stopBound === undefined ? {} : { stopBound: watched.stopBound }),
      });
      if (d.phase === 'gone') state.watched.delete(id);
      if (d.phase !== 'present') return;
      drawn.set(id, { x: d.x, y: d.y, at: now });
      // A row's `Walking` says a tick found a move in progress; the watcher says whether one is
      // drawn.
      const resting = c.row.action === 'Walking' ? 'Idle' : c.row.action;
      const entity: RenderEntity = {
        entityId: id,
        x: d.x,
        y: d.y,
        action: d.moving ? 'Walking' : resting,
        facing: d.facing,
      };
      out.push(entity);
      const why = this.#account(
        c,
        now,
        state.timeline.serverNowMs - state.renderTimeMs,
        d.why.branch,
        watched.fed,
        { ...d.why, deltaMs: state.timeline.deltaMs, targetMs: state.targetMs },
      );
      whys.set(id, why);
      accounts.set(entity, why);
    };

    for (const c of characters) {
      const watched = watching?.watched.get(c.row.entityId);
      // The store holds the own zone and any zone whose set still lingers; only the current
      // zone is drawn, and a remote that left it while its watcher still draws it.
      if (currentZoneId !== undefined && c.row.zoneId !== currentZoneId) {
        if (watching !== undefined && watched !== undefined) drawWatched(c.row.entityId, watching);
        continue;
      }

      if (predicted !== undefined && ownDrawn(c)) {
        // Own path: animate from the slide clock keyed to the predicted target tile.
        const tile = { x: predicted.pos.x, y: predicted.pos.y };
        // Lazily seed the clock AT the current tile on first use so the first slide
        // starts from the right origin (no teleport from a stale 0,0).
        this.#ownClock ??= new SlideClock(this.#stepMs, tile, now);
        // Snap on the predictor's time-gap signal OR a large authoritative POSITION
        // divergence. Compare against the clock's CURRENT target
        // tile (the spec's referent; positionAt(now) would be frame-timing-sensitive
        // and could under-trigger at slide start). A same-tile re-affirm is a
        // SlideClock no-op (anti-stutter); the seed frame above targets `tile` already
        // → distance 0 → no false snap, and a reset-covered warp re-seeds here → also
        // distance 0 → no double-handling.
        // `reduceMotion` forces the snap arm EVERY frame. That is
        // safe and deliberate: snapTo sets origin === target === tile, so positionAt
        // returns exactly `tile` for any startedAt (the per-frame re-stamp is
        // observationally inert) — and the clock KEEPS TRACKING the predicted tile,
        // so a later reduceMotion:false frame resumes a normal slide from the current
        // integer tile with no teleport (renderResolver.test.ts S7T-OWN-FREEZE pins
        // the tracked-through-the-window consequence).
        const targetGapTiles = chebyshev(tile, this.#ownClock.target);
        if (reduceMotion || snapped || targetGapTiles > SNAP_DIVERGENCE_TILES)
          this.#ownClock.snapTo(tile, now);
        else this.#ownClock.setTarget(tile, now);
        const pos = this.#ownClock.positionAt(now);
        out.push({
          entityId: c.row.entityId,
          x: pos.x,
          y: pos.y,
          action: predicted.action,
          facing: predicted.facing,
        });
      } else if (watching !== undefined && watched !== undefined) {
        drawWatched(c.row.entityId, watching);
      } else {
        // The reduced-motion arm comes FIRST and bypasses BOTH
        // interpolation paths — the remote is drawn at its authoritative row tile,
        // and `now` is not even referenced, so clock-independence holds by
        // construction. It records no drawn position either.
        let pos: RenderPos;
        let delayMs = 0;
        let branch: RemoteBranch = 'reduced-motion';
        if (reduceMotion) {
          pos = interpolateReducedMotion(c.row);
        } else {
          ({ pos, delayMs, branch } = this.#remotePosition(c, now, walkable, playback));
          drawn.set(c.row.entityId, { x: pos.x, y: pos.y, at: now });
        }
        // The server writes `Idle` whenever a tick finds the queue empty, between the steps of
        // a walk too. A remote that is not yet drawn on the row's tile is still walking.
        const arrived = pos.x === c.row.tileX && pos.y === c.row.tileY;
        const entity: RenderEntity = {
          entityId: c.row.entityId,
          x: pos.x,
          y: pos.y,
          action: !arrived && c.row.action === 'Idle' ? 'Walking' : c.row.action,
          facing: c.row.facing,
        };
        out.push(entity);
        const why = this.#account(c, now, delayMs, branch);
        whys.set(c.row.entityId, why);
        accounts.set(entity, why);
      }
    }

    // The remotes the store no longer holds that a watcher still draws.
    if (watching !== undefined)
      for (const id of [...watching.watched.keys()]) drawWatched(id, watching);

    this.#remotes = drawn;
    this.#whys = whys;
    this.#returned = new Set(out.map((e) => e.entityId));
    return out;
  }

  /** The watcher of remote `id` for this frame, given every feed item that arrived since the
   *  last one it read. `c` is the remote's store entry when its row is in the drawn zone. A remote
   *  with no watcher starts one on its newest row; so does one whose feed no longer holds the last
   *  item its watcher read (FEED_KEPT or more arrived since). A row of the drawn zone that
   *  arrives after the watcher has left starts a new watcher, entering on that row, and the one
   *  that left is kept as `departing`. A remote with no row in the drawn zone whose watcher has
   *  not left by its feed (a `Leave` event of the drawn zone, or a row of another zone) has left
   *  at this frame's server time: the dating of a delete that came with no leave event. */
  #feedWatcher(
    id: bigint,
    c: StoredCharacter | undefined,
    before: Watched | undefined,
    entering: boolean,
    feed: WatcherFeed,
  ): Watched {
    const { source, zoneId } = feed;
    const opts = { stepMs: this.#stepMs, turnMs: source.turnMs, compress: this.#values.compress };
    const items = source.feed(id);
    const newestN = items[items.length - 1]?.n;
    const oldest = items[0];
    const lost = before === undefined || (oldest !== undefined && oldest.n > before.lastN);
    if (c !== undefined && lost) {
      const watcher = new RemoteWatcher({ ...opts, entering });
      // An entering remote starts on the row it entered by: the oldest row of this stay that
      // had not taken effect when the frame before was drawn. The items after it are fed on.
      let from = items.length;
      if (entering && feed.drawnToMs !== undefined) {
        for (let i = items.length - 1; i >= 0; i--) {
          const item = items[i] as FeedItem;
          if (item.kind !== 'row') continue;
          const r = watcherRow(item.row);
          const here = zoneId === undefined || r.zoneId === zoneId;
          if (!here || arrivalMs(r, this.#stepMs) <= feed.drawnToMs) break;
          from = i;
        }
      }
      const first = items[from];
      watcher.row(watcherRow(first?.kind === 'row' ? first.row : c.row));
      for (const item of items.slice(from + 1)) this.#feedItem(watcher, item, zoneId);
      return {
        watcher,
        departing: undefined,
        lastN: newestN ?? 0,
        fed: undefined,
        stopBound: source.stopBound?.(c.row),
        character: c,
      };
    }
    // `resolve` hands in no remote that has neither a row in the drawn zone nor a watcher.
    const was = before as Watched;
    let { watcher, departing, stopBound } = was;
    let fed: Watched['fed'];
    for (const item of lost ? [] : items) {
      if (item.n <= was.lastN) continue;
      if (item.kind === 'row') {
        const here = zoneId === undefined || item.row.zoneId === zoneId;
        if (here && watcher.left()) {
          departing ??= { watcher, character: was.character };
          watcher = new RemoteWatcher({ ...opts, entering: true });
        }
        if (here) stopBound = source.stopBound?.(item.row);
        fed ??= 'row';
      } else if (zoneId === undefined || item.event.zoneId === zoneId) {
        fed = 'event';
      }
      this.#feedItem(watcher, item, zoneId);
    }
    if (c === undefined) watcher.leave(feed.serverNowMs);
    return {
      watcher,
      departing,
      lastN: newestN ?? was.lastN,
      fed,
      stopBound,
      character: c ?? was.character,
    };
  }

  /** Give a watcher one feed item: a row, or a move event of the drawn zone. */
  #feedItem(watcher: RemoteWatcher, item: FeedItem, zoneId: number | undefined): void {
    if (item.kind === 'row') {
      watcher.row(watcherRow(item.row));
      return;
    }
    if (zoneId !== undefined && item.event.zoneId !== zoneId) return;
    const { kind, dir, prevDir, fromX, fromY, fromSlotMs, acceptedAtMs } = item.event;
    watcher.event({
      kind,
      dir,
      prevDir,
      fromX,
      fromY,
      fromSlotMs: Number(fromSlotMs),
      acceptedAtMs: Number(acceptedAtMs),
    });
  }

  /** One remote's account of this frame: the branch and delay it was drawn with, and its newest
   *  branch change, carried from the frame before unless the branch differs. `fed` is what the
   *  remote's watcher was given for this frame; `watcher` its account. */
  #account(
    c: StoredCharacter,
    now: number,
    delayMs: number,
    branch: RemoteBranch,
    fed?: Watched['fed'],
    watcher?: RemoteWhy['watcher'],
  ): RemoteWhy {
    const before = this.#whys.get(c.row.entityId);
    let lastCause: BranchChange;
    if (before === undefined) {
      lastCause = { at: now, from: undefined, to: branch, cause: 'first-frame' };
    } else if (before.branch === branch) {
      lastCause = before.lastCause;
    } else {
      const reducedMotion = before.branch === 'reduced-motion' || branch === 'reduced-motion';
      // The store replaces a character's entry on every row, a same-tile row too.
      const arrived = fed ?? (before.character !== c ? 'row' : 'clock');
      lastCause = {
        at: now,
        from: before.branch,
        to: branch,
        cause: reducedMotion ? 'reduced-motion' : arrived,
      };
    }
    const why = { character: c, delayMs, branch, lastCause };
    return watcher === undefined ? why : { ...why, watcher };
  }

  /** One remote's position this frame: its target, approached from where it was last drawn;
   *  with the delay the target was read at and the branch that set the position. */
  #remotePosition(
    c: StoredCharacter,
    now: number,
    walkable: ResolveInput['walkable'],
    playback: Playback,
  ): { readonly pos: RenderPos; readonly delayMs: number; readonly branch: RemoteBranch } {
    const stepMs = this.#stepMs;
    let target: RenderPos;
    let walk: Walk | undefined;
    let delayMs: number;
    let continued = false;
    // The player still holds a direction: only then is a walk continued past the newest tile.
    const held = c.row.held;
    // Three playbacks of the snapshot ring: the newest tile (no clock sample yet), the server
    // clock (rows at their write stamps, one render time for every remote), and the adaptive
    // delay, the flag's default (a per-character render time from its EWMA jitter). Backward compat:
    // when snapshots is empty (older fixtures / tests that only supply prev+latest), fall back to
    // the fixed delay + 2-snapshot interpolate.
    if (c.snapshots.length > 0 && playback.kind === 'tiles') {
      // No clock sample yet: the newest row's tile.
      delayMs = 0;
      target = { x: c.latest.tileX, y: c.latest.tileY };
    } else if (c.snapshots.length > 0 && playback.kind === 'clock') {
      // Each row is placed at its write stamp: its step starts there and reaches the row's tile
      // a step later, so the rows are read a step before the render time.
      const windowMs = JITTER_IDLE_GAP_STEPS * stepMs;
      delayMs = playback.deltaMs;
      const samples = onServerTimeline(c.snapshots);
      // biome-ignore lint/style/noNonNullAssertion: onServerTimeline keeps at least the newest snapshot
      const newest = samples[samples.length - 1]!;
      const readAt = playback.t - stepMs;
      walk = walkOf(c.positionChanges ?? [], c.turnedInPlace === true, now, stepMs, windowMs);
      target = interpolateHistory(
        samples,
        readAt,
        stepMs,
        walk === undefined ? undefined : windowMs,
      );
      if (
        walk?.ahead !== undefined &&
        held &&
        readAt > newest.receivedAt &&
        walkable?.(newest.tileX + walk.ahead.dx, newest.tileY + walk.ahead.dy) === true
      ) {
        target = continueWalk(newest, walk.ahead, walk.cadenceMs, readAt);
        continued = true;
      }
    } else if (c.snapshots.length > 0) {
      const windowMs = JITTER_IDLE_GAP_STEPS * stepMs;
      delayMs = adaptiveInterpDelayMs(c.jitterEwma, stepMs);
      const renderTime = now - delayMs;
      walk = walkOf(c.positionChanges ?? [], c.turnedInPlace === true, now, stepMs, windowMs);
      // The stepMs argument arms the idle-gap re-anchor — without it the
      // resume-from-idle fix is inert in production (renderResolver.test.ts pins it). A
      // walking remote's steps arrive up to the window apart, so for it only a longer gap is
      // idle.
      target = interpolateHistory(
        c.snapshots,
        renderTime,
        stepMs,
        walk === undefined ? undefined : windowMs,
      );
      if (
        walk?.ahead !== undefined &&
        held &&
        renderTime > c.latest.receivedAt &&
        walkable?.(c.latest.tileX + walk.ahead.dx, c.latest.tileY + walk.ahead.dy) === true
      ) {
        target = continueWalk(c.latest, walk.ahead, walk.cadenceMs, renderTime);
        continued = true;
      }
    } else {
      delayMs = interpDelayMs(stepMs);
      target = interpolate(c.prev, c.latest, now - delayMs);
    }

    const ahead = walk?.ahead;
    const last = this.#remotes.get(c.row.entityId);
    let pos = target;
    let walked = false;
    // The remote is drawn AT its target when there is nowhere to walk from: no last position,
    // a clock that moved backward, or `prev` undefined (first sight, or the store's snap on a
    // zone change or a teleport).
    if (last !== undefined && c.prev !== undefined && now - last.at >= 0) {
      // Otherwise it is walked there, unless it has fallen REMOTE_SNAP_TILES behind.
      if (Math.abs(target.x - last.x) + Math.abs(target.y - last.y) < REMOTE_SNAP_TILES) {
        pos = slewToward(last, target, (now - last.at) / stepMs);
        walked = true;
      }
      if (ahead !== undefined) {
        // On a straight walk the target can step back (the delay grows as a step arrives, a
        // late step re-anchors its bracket, or a burst evicts the snapshot under the render
        // clock). The remote waits for it instead of moving backward.
        const along = (pos.x - last.x) * ahead.dx + (pos.y - last.y) * ahead.dy;
        if (along < 0) pos = { x: pos.x - along * ahead.dx, y: pos.y - along * ahead.dy };
      }
    }
    const stepped = walk?.last;
    if (stepped !== undefined && !held) {
      // A row that is not held: the walk is not continued, and a remote a continued walk drew
      // past the row's tile is drawn back onto it in this frame (not walked back: its player
      // stopped on that tile), never behind it. Along the last step, not `ahead`: a row that is
      // not held and also turns in place ends the straight walk but not the overshoot.
      const past = (pos.x - c.latest.tileX) * stepped.dx + (pos.y - c.latest.tileY) * stepped.dy;
      if (past > 0) pos = { x: pos.x - past * stepped.dx, y: pos.y - past * stepped.dy };
    }

    let branch: RemoteBranch;
    if (pos.x !== target.x || pos.y !== target.y) branch = 'slew';
    else if (!walked && (last === undefined || last.x !== target.x || last.y !== target.y))
      branch = 'place';
    else branch = continued ? 'continue' : onHeldRow(c, target) ? 'hold' : 'interpolate';
    return { pos, delayMs, branch };
  }

  /** Drop the own slide clock, every remote's last drawn position, account and watcher, and the
   *  watchers' render time, so the next frame re-seeds each from its target (no stale origin).
   *  main.ts calls it when it resets prediction state: on a zone switch and on a reconnect. */
  reset(): void {
    this.#ownClock = undefined;
    this.#remotes.clear();
    this.#whys.clear();
    this.#returned = new Set();
    this.#clockT = undefined;
    this.#watched = new Map();
    this.#watchedView = undefined;
    this.#renderClock = undefined;
    this.#renderT = undefined;
  }
}

/** The columns of a store row a watcher reads. */
function watcherRow(row: StoredCharacter['row']): WatcherRow {
  return {
    zoneId: row.zoneId,
    tileX: row.tileX,
    tileY: row.tileY,
    facing: row.facing,
    held: row.held,
    slotMs: Number(row.moveStartedAtMs),
    writtenAtMs: Number(row.writtenAtMs),
  };
}
