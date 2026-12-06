// render/interpolation.ts — the remote-character interpolation delay buffer.
// PURE. The chief fix for v1's remote stutter/rubberband.
//
// A remote character is drawn at `now - interpDelay` BETWEEN its bracketing
// authoritative snapshots. The delay is a jitter shock-absorber: brief arrival
// jitter is hidden because we render slightly in the past where bracketing snapshots
// already exist. Past the latest snapshot `interpolate` and `interpolateHistory` HOLD
// (unbounded extrapolation overshoots, then snaps back: the v1 rubberband). Before the
// earliest snapshot they clamp to it.
//
// The one exception to HOLD is a remote on a straight walk (`walkOf`) whose newest row is
// `held`: `continueWalk` draws it up to CONTINUE_MAX_TILES past its newest tile at the walk's own
// cadence, so a late step does not stop it. RenderResolver decides that and bounds it by a time
// window and by walkability, and `slewToward` walks the drawn position to each new target
// instead of jumping there.
//
// The delay is ADAPTIVE per character — derived from an EWMA
// jitter estimate so burst-delivery (two ticks in one flush) widens the window rather
// than collapsing to a zero-span jump. `interpDelayMs` is kept for backward compat.

import {
  CONTINUE_MAX_TILES,
  INTERP_DELAY_STEPS,
  INTERP_FLAT_BUFFER_MS,
  INTERP_JITTER_COEFF,
  INTERP_MAX_DELAY_STEPS,
  INTERP_MIN_DELAY_STEPS,
} from './config';

/** A positional sample stamped with its time on the timeline it is read on: the local receive
 *  time (`performance.now()`, the store's `Snapshot`) on the adaptive path, the row's write stamp
 *  (server time) on the server clock. */
export interface InterpSample {
  readonly tileX: number;
  readonly tileY: number;
  readonly receivedAt: number;
}

export interface RenderPos {
  readonly x: number; // fractional tile units (the renderer scales by TILE_PX)
  readonly y: number;
}

/** The render clock for a remote: how far in the past we sample (ms). */
export function interpDelayMs(stepMs: number): number {
  return INTERP_DELAY_STEPS * stepMs;
}

/**
 * Interpolate a remote position at `renderTime` between `prev` (older) and
 * `latest` (newer). Holds at `latest` past it (no extrapolation); clamps to
 * `prev` before it; with no `prev` yet, sits on `latest`.
 */
export function interpolate(
  prev: InterpSample | undefined,
  latest: InterpSample,
  renderTime: number,
): RenderPos {
  if (prev === undefined) return { x: latest.tileX, y: latest.tileY };
  if (renderTime >= latest.receivedAt) return { x: latest.tileX, y: latest.tileY }; // HOLD
  if (renderTime <= prev.receivedAt) return { x: prev.tileX, y: prev.tileY }; // clamp
  const span = latest.receivedAt - prev.receivedAt;
  if (span <= 0) return { x: latest.tileX, y: latest.tileY };
  const a = (renderTime - prev.receivedAt) / span;
  return {
    x: prev.tileX + (latest.tileX - prev.tileX) * a,
    y: prev.tileY + (latest.tileY - prev.tileY) * a,
  };
}

/** The minimal structural slice of a store row the
 *  reduced-motion arm reads. Deliberately NOT `InterpSample` (a store row carries no
 *  `receivedAt`) and NOT an import from `../net/store` — this module stays pure with
 *  `./config` as its only import. `StoreCharacter` satisfies it structurally. */
interface AuthoritativeTile {
  readonly tileX: number;
  readonly tileY: number;
}

/**
 * The reduced-motion remote position — the authoritative row tile,
 * identically. Under the OS reduced-motion preference remotes are drawn AT their
 * current server tile: no delay buffer, no lerp, no dependence on any clock.
 *
 * WHY a named one-liner: spec §2.5 pins the name; it keeps the resolver's remote arm
 * at the same abstraction level as `interpolate`/`interpolateHistory`, and it gives
 * "the authoritative tile, never a snapshot" a pure test target. No rounding and no
 * clamping — row tiles are already integers, so any arithmetic here would be invented
 * scope (and a cheat the tests kill).
 */
export function interpolateReducedMotion(row: AuthoritativeTile): RenderPos {
  return { x: row.tileX, y: row.tileY };
}

// =============================================================================
// Adaptive interpolation delay + history interpolation
// Every part is commented with WHAT and WHY .
// =============================================================================

/**
 * Compute the adaptive interpolation delay (ms) from the current jitter estimate.
 *
 * WHAT: delay = clamp(base + FLAT_BUFFER_MS + JITTER_COEFF×jitter, MIN_DELAY, MAX_DELAY),
 * where base = 1.0×stepMs (base + FLAT_BUFFER_MS is the value on a smooth network).
 *
 * WHY: The render window must span at least one step so a prior snapshot always
 * brackets it. Extra jitter headroom widens the window during bursts. The upper
 * clamp limits remote-entity lag on bad connections (lag > pops for user experience).
 */
export function adaptiveInterpDelayMs(jitterMs: number, stepMs: number): number {
  const base = stepMs; // 1.0× base
  const raw = base + INTERP_FLAT_BUFFER_MS + INTERP_JITTER_COEFF * jitterMs;
  const min = INTERP_MIN_DELAY_STEPS * stepMs;
  const max = INTERP_MAX_DELAY_STEPS * stepMs;
  return Math.max(min, Math.min(max, raw));
}

/**
 * A bracket whose RAW span is STRICTLY greater than this many steps is
 * an idle gap — `interpolateHistory` re-anchors its lerp window to
 * [next − stepMs, next] and holds at `prev` below it.
 *
 * WHY 2: exactly 2×stepMs is one dropped tick — a legitimate two-step slide the
 * adaptive delay is designed to bridge, so it must NOT re-anchor (hence strictly
 * `>`). A threshold of 1 step would re-anchor the very burst windows the
 * depth-4 ring exists to smooth.
 */
export const REANCHOR_SPAN_STEPS = 2;

/**
 * Interpolate a remote position across a variable-depth snapshot history.
 *
 * WHAT: Search the history (oldest-first, index 0 = oldest) for the tightest
 * bracket around `renderTime`: prev = last snap with receivedAt ≤ renderTime,
 * next = first snap with receivedAt > renderTime. Lerp within the bracket;
 * HOLD at newest past it; clamp to oldest before it.
 *
 * WHY over `interpolate(prev, latest, t)`: the 2-argument form can only use the
 * last two snapshots. With deeper history, the genuine pre-burst snapshot (earlier
 * `receivedAt`) is available as the lower bracket — enabling smooth interpolation
 * even when the two burst snapshots share the same `receivedAt`.
 *
 * Re-anchor: when `stepMs > 0` and a bracket's raw span exceeds
 * REANCHOR_SPAN_STEPS×stepMs, the lerp window becomes [next.receivedAt − stepMs,
 * next.receivedAt]; at or below its lower edge the position HOLDS at `prev` (the
 * dead zone). Brackets re-anchor per-bracket; the outer HOLD/clamp paths are
 * evaluated first and are untouched.
 *
 * WARNING: omitting `stepMs` DISABLES the re-anchor — pass the real step
 * interval from any new call site. 0/negative = disabled = the legacy math,
 * byte-for-byte (the tested "no stepMs ⇒ old math" regression property, D3).
 *
 * Same-receivedAt tiebreak: when both burst co-arrivals carry `receivedAt ≤ renderTime`,
 * the HOLD path (`renderTime >= newest`) fires and returns the latest position — this is
 * the primary graceful degradation for unmitigated bursts. The internal `span ≤ 0` guard
 * handles the degenerate case where two snapshots share a timestamp that is neither
 * at/past newest nor at/before oldest (theoretically impossible with a valid sorted ring
 * but retained as a defensive check against future invariant violations).
 *
 * @param snapshots  - Ordered oldest-first; must have ≥ 1 entry.
 * @param renderTime - Target render clock (ms), typically now − adaptive delay.
 * @param stepMs     - Nominal server step interval (ms). Default 0 = re-anchoring
 *   disabled (legacy behaviour preserved exactly).
 * @param idleSpanMs - A bracket whose raw span is strictly greater than this is an idle
 *   gap. Default REANCHOR_SPAN_STEPS×stepMs. The resolver passes the continuation window for
 *   a remote that is walking: its steps arrive up to that far apart, so a gap that long
 *   between two of them is part of the walk and is crossed at the walk's own pace.
 */
export function interpolateHistory(
  snapshots: readonly InterpSample[],
  renderTime: number,
  stepMs = 0,
  idleSpanMs = REANCHOR_SPAN_STEPS * stepMs,
): RenderPos {
  // Degenerate: no history — no position to render.
  if (snapshots.length === 0) return { x: 0, y: 0 };
  if (snapshots.length === 1) {
    const only = snapshots[0];
    if (!only) return { x: 0, y: 0 };
    return { x: only.tileX, y: only.tileY };
  }

  const newest = snapshots[snapshots.length - 1];
  if (!newest) return { x: 0, y: 0 };
  // HOLD past the newest snapshot (no extrapolation — same contract as interpolate).
  // WHY: extrapolation overshoots and then snaps back when the next snapshot arrives
  // (the v1 rubberband). HOLD is the correct degradation when we're ahead of the buffer.
  if (renderTime >= newest.receivedAt) return { x: newest.tileX, y: newest.tileY };

  // biome-ignore lint/style/noNonNullAssertion: length>=2 checked above (length===0 and ===1 returned early)
  const oldest = snapshots[0]!;
  // Clamp to oldest before the earliest snapshot (no backward extrapolation).
  if (renderTime <= oldest.receivedAt) return { x: oldest.tileX, y: oldest.tileY };

  // Linear scan to find the tightest bracket (snapshots array is small; ≤ INTERP_MAX_DEPTH=4).
  // prev = last snapshot with receivedAt ≤ renderTime (advance as we go).
  // next = first snapshot with receivedAt > renderTime (stop on first match).
  let prev = oldest;
  let next = newest;
  for (let i = 1; i < snapshots.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: i is bounded by snapshots.length in for condition
    const s = snapshots[i]!;
    if (s.receivedAt <= renderTime) {
      prev = s; // still at or before renderTime → advance the lower bound
    } else {
      next = s; // first snapshot strictly after renderTime → bracket locked
      break;
    }
  }

  const span = next.receivedAt - prev.receivedAt;
  // Degenerate guard: span ≤ 0 can only occur when two snapshots in the ring buffer
  // have identical receivedAt AND that timestamp is strictly between oldest and newest
  // (i.e. it didn't trigger the HOLD or clamp paths above). In practice this cannot
  // happen with a valid oldest-first array — the HOLD path (renderTime >= newest) fires
  // first for same-receivedAt bursts at renderTime. The guard is retained as a defensive
  // check against future ring-buffer invariant violations. Holds at `next`.
  // Evaluated FIRST, on the RAW span: re-anchoring an inverted/zero
  // span would put `lower` below `prev` and corrupt the bracket.
  if (span <= 0) return { x: next.tileX, y: next.tileY };

  // Re-anchor. The lower edge is `next − stepMs`, never `prev + stepMs`:
  // the slide must END when the new authoritative position becomes current (front-
  // anchoring would move the character at gap start and freeze it for the rest).
  let lower = prev.receivedAt;
  if (stepMs > 0 && span > idleSpanMs) {
    lower = next.receivedAt - stepMs;
    // Dead zone — the character genuinely stood at `prev` for the whole gap
    // (hold-don't-drift applied to the interior of a bracket).
    if (renderTime <= lower) return { x: prev.tileX, y: prev.tileY };
  }

  const a = (renderTime - lower) / (next.receivedAt - lower);
  return {
    x: prev.tileX + (next.tileX - prev.tileX) * a,
    y: prev.tileY + (next.tileY - prev.tileY) * a,
  };
}

// =============================================================================
// Walk continuation + slew
// =============================================================================

/** One position change of a remote (the store's `PositionChange`). */
export interface InterpStep {
  readonly dx: number;
  readonly dy: number;
  readonly arrivedAt: number; // performance.now()
}

/** What a remote's last two position changes say about its walk. */
export interface Walk {
  /** ms per tile: the interval between the two arrivals, never below one step (the server
   *  moves a character one tile per step, so two changes delivered in one burst still read as
   *  one step apart). */
  readonly cadenceMs: number;
  /** The step both changes made, while the remote has not turned in place since; undefined
   *  once the walk turned. */
  readonly ahead: { readonly dx: number; readonly dy: number } | undefined;
  /** The newer change's step, straight or not: the direction a continued walk drew the remote
   *  past its tile, so a row that is not held can draw it back even after a turn in place. */
  readonly last: { readonly dx: number; readonly dy: number };
}

/**
 * The walk a remote is on, or undefined when it is not walking.
 *
 * A remote is walking when its last two position changes (`changes`, older first) are
 * single-tile moves that arrived at most `windowMs` apart, the newer at most `windowMs` before
 * `now` (the wall clock, not the render clock). A lone step, and steps farther apart than the
 * window (an NPC wandering), are not walks.
 *
 * The walk has an `ahead` only while it is straight: both changes made the same step and the
 * remote has not turned in place since (`turned`: a same-tile row arrived facing another way,
 * as a turn or a bump at an angle does).
 */
export function walkOf(
  changes: readonly InterpStep[],
  turned: boolean,
  now: number,
  stepMs: number,
  windowMs: number,
): Walk | undefined {
  if (changes.length < 2) return undefined;
  // biome-ignore lint/style/noNonNullAssertion: length >= 2 checked above
  const older = changes[changes.length - 2]!;
  // biome-ignore lint/style/noNonNullAssertion: length >= 2 checked above
  const newer = changes[changes.length - 1]!;
  if (Math.abs(older.dx) + Math.abs(older.dy) !== 1) return undefined;
  if (Math.abs(newer.dx) + Math.abs(newer.dy) !== 1) return undefined;
  const apart = newer.arrivedAt - older.arrivedAt;
  if (apart > windowMs || now - newer.arrivedAt > windowMs) return undefined;
  const straight = !turned && newer.dx === older.dx && newer.dy === older.dy;
  return {
    cadenceMs: Math.max(stepMs, apart),
    ahead: straight ? { dx: newer.dx, dy: newer.dy } : undefined,
    last: { dx: newer.dx, dy: newer.dy },
  };
}

/**
 * Where a continued walk is drawn once the render clock has passed the newest snapshot: on the
 * line from `newest` along `ahead`, one tile per `cadenceMs`, at most CONTINUE_MAX_TILES past
 * the tile. At or before `newest.receivedAt` it is the tile itself.
 */
export function continueWalk(
  newest: InterpSample,
  ahead: { readonly dx: number; readonly dy: number },
  cadenceMs: number,
  renderTime: number,
): RenderPos {
  const tiles = Math.min(
    CONTINUE_MAX_TILES,
    Math.max(0, renderTime - newest.receivedAt) / cadenceMs,
  );
  return { x: newest.tileX + ahead.dx * tiles, y: newest.tileY + ahead.dy * tiles };
}

/** Float slack on the slew budget, in tiles: a target moving at exactly the budget stays met. */
const SLEW_EPSILON = 1e-9;

/**
 * Move `from` toward `to` by at most `maxTiles` (Manhattan, not negative), one axis at a time;
 * `to` itself when it is within reach.
 *
 * Tile paths are axis-aligned, so of the two corners between the points the one that is a tile
 * centre is on the path: `x` closes first when the corner (`to.x`, `from.y`) is one, else `y`.
 * A point drawn past a corner walks back to the corner and then along the new leg, and is on
 * the path as soon as it reaches the corner. A straight line to the target would cut the corner
 * and only meet a moving target when that stops.
 */
export function slewToward(from: RenderPos, to: RenderPos, maxTiles: number): RenderPos {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) + Math.abs(dy) <= maxTiles + SLEW_EPSILON) return to;
  const xFirst = Number.isInteger(to.x) && Number.isInteger(from.y);
  const first = Math.min(Math.abs(xFirst ? dx : dy), maxTiles);
  const rest = maxTiles - first;
  return xFirst
    ? { x: from.x + Math.sign(dx) * first, y: from.y + Math.sign(dy) * rest }
    : { x: from.x + Math.sign(dx) * rest, y: from.y + Math.sign(dy) * first };
}
