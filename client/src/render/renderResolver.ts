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

import type { WasmCharacterState } from '../convert/convert';
import type { Snapshot, StoredCharacter } from '../net/store';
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
}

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
 *  `reduced-motion` is the arm that draws the row's tile and nothing else. */
export type RemoteBranch =
  | 'interpolate'
  | 'hold'
  | 'continue'
  | 'slew'
  | 'place'
  | 'reduced-motion';

/** What moved a remote from one branch to another: its first frame with an account
 *  (`first-frame`), the reduced-motion preference (`reduced-motion`), a row that arrived since
 *  the frame before, whether or not that row is what changed the branch (`row`), or the frame
 *  clock alone (`clock`). */
export type BranchCause = 'first-frame' | 'reduced-motion' | 'row' | 'clock';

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
   *  0 under reduced motion, which reads no clock. */
  readonly delayMs: number;
  readonly branch: RemoteBranch;
  /** The newest branch change of this remote; its first frame with an account counts as one. */
  readonly lastCause: BranchChange;
}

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

  constructor(stepMs: number) {
    this.#stepMs = stepMs;
  }

  resolve(input: ResolveInput): RenderEntity[] {
    const {
      characters,
      ownEntityId,
      predicted,
      snapped,
      now,
      currentZoneId,
      reduceMotion = false,
      walkable,
      timeline,
    } = input;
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

    for (const c of characters) {
      // The store holds the own zone and any zone whose set still lingers; only the current
      // zone is drawn.
      if (currentZoneId !== undefined && c.row.zoneId !== currentZoneId) continue;
      const isOwn =
        ownEntityId !== undefined && c.row.entityId === ownEntityId && predicted !== undefined;

      if (isOwn) {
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

    this.#remotes = drawn;
    this.#whys = whys;
    return out;
  }

  /** One remote's account of this frame: the branch and delay it was drawn with, and its newest
   *  branch change, carried from the frame before unless the branch differs. */
  #account(c: StoredCharacter, now: number, delayMs: number, branch: RemoteBranch): RemoteWhy {
    const before = this.#whys.get(c.row.entityId);
    let lastCause: BranchChange;
    if (before === undefined) {
      lastCause = { at: now, from: undefined, to: branch, cause: 'first-frame' };
    } else if (before.branch === branch) {
      lastCause = before.lastCause;
    } else {
      const reducedMotion = before.branch === 'reduced-motion' || branch === 'reduced-motion';
      // The store replaces a character's entry on every row, a same-tile row too.
      const cause = reducedMotion ? 'reduced-motion' : before.character !== c ? 'row' : 'clock';
      lastCause = { at: now, from: before.branch, to: branch, cause };
    }
    return { character: c, delayMs, branch, lastCause };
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

  /** Drop the own slide clock and every remote's last drawn position and account, so the next
   *  frame re-seeds each from its target (no stale origin). main.ts calls it when it resets
   *  prediction state: on a zone switch and on a reconnect. */
  reset(): void {
    this.#ownClock = undefined;
    this.#remotes.clear();
    this.#whys.clear();
    this.#clockT = undefined;
  }
}
