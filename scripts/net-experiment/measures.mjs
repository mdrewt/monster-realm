// One walk's measures from the two pages' frame recordings, as docs/remote-timeline.md defines
// them ("Measures on any path of the mix"). Pure: frames and fired keys in, numbers or null out.
import { scriptedExcess } from './crowd.mjs';
import { median } from './stats.mjs';
import { pathTiles, STEP } from './zone-map.mjs';

const EPS = 1e-9;

/** The path's legs with each one's origin tile and the progress it starts at. */
function legsOf(walk) {
  const legs = [];
  let origin = walk.start;
  let from = 0;
  for (const [i, leg] of walk.legs.entries()) {
    const d = STEP[leg.dir];
    const next = walk.legs[i + 1];
    legs.push({
      origin,
      d,
      length: leg.steps,
      from,
      // How the walk leaves this leg: 90, 180, or null for the last leg.
      turn: next === undefined ? null : (walk.turnKinds[i] ?? 90),
      nextD: next === undefined ? null : STEP[next.dir],
      nextLength: next?.steps ?? 0,
    });
    origin = { x: origin.x + d.x * leg.steps, y: origin.y + d.y * leg.steps };
    from += leg.steps;
  }
  return legs;
}

const along = (leg, x, y) => (x - leg.origin.x) * leg.d.x + (y - leg.origin.y) * leg.d.y;

/**
 * Each frame's leg and progress. A 90° turn moves on at the first frame one pixel or more off
 * the incoming line toward the next leg; a reversal at the frame of the furthest point along
 * the incoming leg, between the turn's keydown and the first frame at or behind the next corner.
 */
function progressOf(frames, legs, turnTimes, px) {
  const out = [];
  let c = 0;
  let reverseAfter = null;
  const planReversal = (from) => {
    const leg = legs[c];
    const turnT = turnTimes[c];
    reverseAfter = null;
    if (leg.turn !== 180 || turnT === undefined) return;
    let start = from;
    while (start < frames.length && frames[start][0] < turnT) start += 1;
    let best = -1;
    for (let i = start; i < frames.length; i += 1) {
      const a = along(leg, frames[i][1], frames[i][2]);
      if (best === -1 || a >= along(leg, frames[best][1], frames[best][2]) - EPS) best = i;
      if (i > start && a <= leg.length - leg.nextLength + EPS) break;
    }
    if (best !== -1) reverseAfter = best;
  };
  planReversal(0);
  for (const [i, f] of frames.entries()) {
    while (c < legs.length - 1) {
      const leg = legs[c];
      let moveOn = false;
      if (leg.turn === 180) moveOn = reverseAfter !== null && i > reverseAfter;
      else {
        const corner = {
          x: leg.origin.x + leg.d.x * leg.length,
          y: leg.origin.y + leg.d.y * leg.length,
        };
        moveOn = (f[1] - corner.x) * leg.nextD.x + (f[2] - corner.y) * leg.nextD.y >= px - EPS;
      }
      if (!moveOn) break;
      c += 1;
      planReversal(i);
    }
    out.push({
      t: f[0],
      leg: c,
      a: along(legs[c], f[1], f[2]),
      s: legs[c].from + along(legs[c], f[1], f[2]),
    });
  }
  return out;
}

/** Runs of consecutive frames each drawn behind the one before, as their extents in tiles. */
function backwardRuns(points) {
  const runs = [];
  let extent = 0;
  for (let i = 1; i < points.length; i += 1) {
    const back = points[i - 1].s - points[i].s;
    if (back > EPS && points[i - 1].i + 1 === points[i].i) extent += back;
    else {
      if (extent > 0) runs.push(extent);
      extent = 0;
    }
  }
  if (extent > 0) runs.push(extent);
  return runs;
}

/**
 * The stands inside a page's window, in ms: a stand lasts from the frame that first draws a
 * position to the first frame that draws another, and ends with the window.
 */
function stands(frames, progress, total, stopAt, px) {
  if (total < 2) return null;
  const start = progress.findIndex((p) => p.s > 1 + EPS);
  if (start === -1) return [];
  let end = progress.findIndex((p, i) => i >= start && p.s >= total - EPS);
  if (end === -1) end = progress.length - 1;
  const out = [];
  let runStart = -1;
  const close = (i) => {
    if (runStart !== -1 && i - runStart >= 2) {
      const endT = frames[Math.min(i, end)][0];
      out.push({ ms: endT - frames[runStart][0], endT, s: progress[runStart].s });
    }
    runStart = -1;
  };
  for (let i = start; i <= end; i += 1) {
    const leftOut = stopAt !== null && Math.abs(progress[i].s - stopAt) <= px + EPS;
    const same =
      runStart !== -1 &&
      Math.abs(frames[i][1] - frames[runStart][1]) <= EPS &&
      Math.abs(frames[i][2] - frames[runStart][2]) <= EPS;
    if (leftOut) {
      close(i);
      continue;
    }
    if (!same) {
      close(i);
      runStart = i;
    }
  }
  close(end + 1);
  return out;
}

const countFrom = (list, ms) => list.filter((v) => v >= ms - EPS).length;

/** What `measureWalk` reads of a walk's keys: the first keydown, the release and the corners. */
function keyTimes(walk, keys) {
  const downs = keys.filter((k) => k.down.length > 0);
  if (downs.length === 0) throw new Error('a walk needs a keydown');
  const ups = keys.filter((k) => k.up.length > 0);
  return {
    t0: downs[0].t,
    releaseT: ups.length === 0 ? null : ups[ups.length - 1].t,
    ups,
    // Corner j is turned by the keydown after the first; a walk with a pause has no corner.
    turnTimes: walk.pause === null ? downs.slice(1).map((k) => k.t) : [],
    // The interior stop of a walk with a pause, left out of its stands.
    stopAt: walk.pause === null ? null : walk.pause.afterSteps,
  };
}

/**
 * B's stands that `measureWalk` counts, in time order, each with the time of the frame that ends
 * it and the walk's tile after it (by the stand's progress along the path).
 */
export function standsList({ walk, keys, framesB, tilePx = 32 }) {
  const px = 1 / tilePx;
  const legs = legsOf(walk);
  const { turnTimes, stopAt } = keyTimes(walk, keys);
  const list = stands(framesB, progressOf(framesB, legs, turnTimes, px), walk.steps, stopAt, px);
  if (list === null) return [];
  const path = pathTiles(walk);
  return list.map(({ ms, endT, s }) => {
    const next = path[Math.min(path.length - 1, Math.floor(s + EPS) + 1)];
    return { endT, ms, nextTile: [next.x, next.y] };
  });
}

/**
 * Whether B's final rest is 1 px or more from `end` on either axis: 1 or 0. The final rest is the
 * position of B's last frame, drawn unchanged for at least `stepMs` after the walk's last key
 * change up to that frame; null when B has none.
 */
export function offTile({ keys, framesB, end, stepMs = 200, tilePx = 32 }) {
  if (keys.length === 0) throw new Error('a walk needs a key change');
  const lastT = keys.reduce((m, k) => Math.max(m, k.t), Number.NEGATIVE_INFINITY);
  const after = framesB.filter((f) => f[0] >= lastT);
  if (after.length === 0) return null;
  const last = after[after.length - 1];
  let from = after.length - 1;
  while (
    from > 0 &&
    Math.abs(after[from - 1][1] - last[1]) <= EPS &&
    Math.abs(after[from - 1][2] - last[2]) <= EPS
  )
    from -= 1;
  if (last[0] - after[from][0] < stepMs - EPS) return null;
  const px = 1 / tilePx;
  return Math.abs(last[1] - end.x) >= px - EPS || Math.abs(last[2] - end.y) >= px - EPS ? 1 : 0;
}

function frameGaps(frames, frameMs) {
  const gaps = [];
  for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i][0] - frames[i - 1][0]);
  return {
    long: gaps.filter((g) => g > 1.5 * frameMs).length,
    median: gaps.length === 0 ? null : median(gaps),
  };
}

/** From the last release to the first frame of the run of unchanged positions that ends the recording. */
function releaseToRest(frames, releaseT) {
  if (releaseT === null) return null;
  const last = frames[frames.length - 1];
  let i = frames.length - 1;
  while (
    i > 0 &&
    Math.abs(frames[i - 1][1] - last[1]) <= EPS &&
    Math.abs(frames[i - 1][2] - last[2]) <= EPS
  ) {
    i -= 1;
  }
  return frames[i][0] - releaseT;
}

/**
 * A stall row's withdrawal: B's backward runs from `fromT` on, as the longest in pixels and the
 * start of the first of 3 px or more, in ms from `fromT`. Null start when there is none.
 */
export function withdrawal({ walk, keys, framesB, fromT, tilePx = 32 }) {
  const downs = keys.filter((k) => k.down.length > 0);
  const turnTimes = walk.pause === null ? downs.slice(1).map((k) => k.t) : [];
  const progress = progressOf(framesB, legsOf(walk), turnTimes, 1 / tilePx).filter(
    (p) => p.t >= fromT,
  );
  let maxPx = 0;
  let startMs = null;
  let run = null;
  const close = () => {
    if (run === null) return;
    const px = run.extent * tilePx;
    maxPx = Math.max(maxPx, px);
    if (startMs === null && px >= 3 - EPS) startMs = run.t - fromT;
    run = null;
  };
  for (let i = 1; i < progress.length; i += 1) {
    const back = progress[i - 1].s - progress[i].s;
    if (back > EPS) {
      run ??= { t: progress[i - 1].t, extent: 0 };
      run.extent += back;
    } else close();
  }
  close();
  return { maxPx, startMs };
}

/**
 * A page's stand on `tile`, in ms: from its first frame drawn on the tile to its first later
 * frame drawn elsewhere; 0 when it draws none on the tile but one past path index `index`; null
 * when it never reaches the tile, or is on it in its last frame.
 */
function standOn(frames, progress, tile, index) {
  const on = frames.findIndex((f) => onTile(f, tile));
  if (on === -1) return progress.some((p) => p.s > index + EPS) ? 0 : null;
  const off = frames.findIndex((f, i) => i > on && !onTile(f, tile));
  return off === -1 ? null : frames[off][0] - frames[on][0];
}

/**
 * `walk` is the planned path; `keys` the fired key changes `{t, down, up}` in time order;
 * `framesA` rows of `[t, x, y]` (A's own avatar, in tiles); `framesB` rows of
 * `[t, x, y, branch, delayMs, deltaMs, clockErrMs]` (B's drawing of the walker). Every key of
 * the result is a number, or null where the measure does not apply.
 *
 * `entersAt` is null, or the path index of the tile on which the walker enters B's zone (the door
 * walk): B draws nothing of the walk before it. The excess stand-stills then count, on both
 * pages, only stands more than a pixel past the later of that tile and B's first frame, and the
 * moves only those from there on; B's stand on that tile less A's own is `arrival_stand_ms`.
 */
export function measureWalk({
  walk,
  keys,
  framesA,
  framesB,
  stepMs = 200,
  tilePx = 32,
  frameMs,
  entersAt = null,
}) {
  if (framesA.length === 0 || framesB.length === 0)
    throw new Error('a walk needs frames of both pages');
  if (entersAt !== null && !(Number.isInteger(entersAt) && entersAt >= 0))
    throw new Error(`the tile a walker enters on is a path index or null, not ${String(entersAt)}`);
  const { t0, releaseT, ups, turnTimes, stopAt } = keyTimes(walk, keys);
  const px = 1 / tilePx;
  const toPx = (tiles) => tiles * tilePx;
  const legs = legsOf(walk);
  const total = walk.steps;
  const lastLeg = legs.length - 1;
  const pB = progressOf(framesB, legs, turnTimes, px).map((p, i) => ({ ...p, i }));
  const pA = progressOf(framesA, legs, turnTimes, px);

  const moved = framesB.find(
    (f) =>
      f[0] >= t0 &&
      Math.max(Math.abs(f[1] - walk.start.x), Math.abs(f[2] - walk.start.y)) >= px - EPS,
  );

  // The stop: along the last leg.
  const onLast = pB.filter((p) => p.leg === lastLeg);
  let furthest = null;
  for (const p of onLast) if (furthest === null || p.s > furthest.s + EPS) furthest = p;
  let settleBack = 0;
  if (furthest !== null) {
    const after = onLast.filter((p) => p.i >= furthest.i);
    for (let i = 1; i < after.length; i += 1)
      settleBack += Math.max(0, after[i - 1].s - after[i].s);
  }
  const stopRuns = releaseT === null ? [] : backwardRuns(onLast.filter((p) => p.t >= releaseT));

  // The turns.
  const corners = legs.length - 1;
  let turnOvershoots = 0;
  let turnOvershootMax = 0;
  const turnRuns = [];
  for (let c = 0; c < corners; c += 1) {
    const on = pB.filter((p) => p.leg === c);
    const over = on.reduce((m, p) => Math.max(m, p.a - legs[c].length), 0);
    if (toPx(over) >= 1 - EPS) turnOvershoots += 1;
    turnOvershootMax = Math.max(turnOvershootMax, toPx(over));
    if (turnTimes[c] !== undefined)
      turnRuns.push(...backwardRuns(on.filter((p) => p.t >= turnTimes[c])));
  }

  // The interior stop of a stop-go walk.
  let interiorRecoils = null;
  if (stopAt !== null) {
    const interiorRelease = ups[0]?.t ?? null;
    const beyond = pB.find((p) => p.s > stopAt + 1 + EPS);
    const until = beyond === undefined ? Number.POSITIVE_INFINITY : beyond.t;
    interiorRecoils =
      interiorRelease === null
        ? null
        : countFrom(
            backwardRuns(pB.filter((p) => p.t >= interiorRelease && p.t < until)).map(toPx),
            3,
          );
  }

  // What B can draw of the walk starts at `drawnFrom` tiles: the whole walk, or from the later of
  // the tile the walker enters on and B's first frame.
  const drawnFrom = entersAt === null ? null : Math.max(entersAt, pB[0].s);
  const msOf = (list) => (list === null ? null : list.map((x) => x.ms));
  const drawn = (list) =>
    list === null || drawnFrom === null ? list : list.filter((x) => x.s > drawnFrom + px + EPS);
  const allB = stands(framesB, pB, total, stopAt, px);
  const allA = stands(framesA, pA, total, stopAt, px);
  const standsB = msOf(allB);
  const standsA = msOf(allA);
  const stand = (list, ms) => (list === null ? null : countFrom(list, ms));
  const excess = (ms) =>
    allB === null
      ? null
      : Math.max(0, stand(msOf(drawn(allB)), ms) - stand(msOf(drawn(allA)), ms));

  let arrivalStand = null;
  const arrivalTile = entersAt === null ? undefined : pathTiles(walk)[entersAt];
  if (arrivalTile !== undefined) {
    const onB = standOn(framesB, pB, arrivalTile, entersAt);
    const onA = standOn(framesA, pA, arrivalTile, entersAt);
    arrivalStand = onA === null || onB === null ? null : onB - onA;
  }

  // Drawn moves: move n runs from the first frame above n tiles to the first above n + 1.
  const firstAbove = (n) => pB.find((p) => p.s > n + EPS)?.t;
  const special = new Set(legs.slice(1).map((l) => l.from));
  if (stopAt !== null) special.add(stopAt);
  let straight = 0;
  let compressed = 0;
  const firstMove = drawnFrom === null ? 1 : Math.max(1, Math.ceil(drawnFrom - EPS));
  for (let n = firstMove; n < total - 1; n += 1) {
    if (special.has(n) || special.has(n + 1)) continue;
    const from = firstAbove(n);
    const to = firstAbove(n + 1);
    if (from === undefined || to === undefined) continue;
    straight += 1;
    if (to - from <= 0.9 * stepMs + EPS) compressed += 1;
  }

  const changesTo = (branch) =>
    framesB.filter(
      (f, i) => f[0] >= t0 && f[3] === branch && (i === 0 || framesB[i - 1][3] !== branch),
    ).length;
  const atKeydown = framesB.filter((f) => f[0] <= t0).pop();
  const deltas = framesB
    .filter((f) => f[0] >= t0 && f[5] !== null && f[5] !== undefined)
    .map((f) => f[5]);
  const clockErrs = framesB
    .filter((f) => f[6] !== null && f[6] !== undefined)
    .map((f) => Math.abs(f[6]));
  const gapsA = frameGaps(framesA, frameMs);
  const gapsB = frameGaps(framesB, frameMs);

  return {
    first_px_ms: moved === undefined ? null : moved[0] - t0,
    overshoot_px: furthest === null ? null : Math.max(0, toPx(furthest.s - total)),
    stop_recoil_runs_3px: countFrom(stopRuns.map(toPx), 3),
    stop_recoil_runs_8px: countFrom(stopRuns.map(toPx), 8),
    stop_recoil_max_px: stopRuns.reduce((m, r) => Math.max(m, toPx(r)), 0),
    settle_back_px: furthest === null ? null : toPx(settleBack),
    release_to_rest_ms: releaseToRest(framesB, releaseT),
    a_release_to_rest_ms: releaseToRest(framesA, releaseT),
    turns: corners,
    turn_overshoots: corners === 0 ? null : turnOvershoots,
    turn_overshoot_max_px: corners === 0 ? null : turnOvershootMax,
    turn_recoils_3px: corners === 0 ? null : countFrom(turnRuns.map(toPx), 3),
    turn_recoils_8px: corners === 0 ? null : countFrom(turnRuns.map(toPx), 8),
    interior_stops: stopAt === null ? 0 : 1,
    interior_recoils_3px: interiorRecoils,
    standstills_50: stand(standsB, 50),
    standstills_100: stand(standsB, 100),
    a_standstills_50: stand(standsA, 50),
    a_standstills_100: stand(standsA, 100),
    excess_50: excess(50),
    excess_100: excess(100),
    arrival_stand_ms: arrivalStand,
    standstill_max_ms: standsB === null ? null : standsB.reduce((m, v) => Math.max(m, v), 0),
    window_tiles: total < 2 ? null : total - 1,
    slews: changesTo('slew'),
    places: changesTo('place'),
    straight_moves: straight,
    compressed_moves: straight === 0 ? null : compressed,
    delta_keydown_ms: atKeydown?.[5] ?? null,
    delta_median_ms: deltas.length === 0 ? null : median(deltas),
    clock_err_max_ms: clockErrs.length === 0 ? null : Math.max(...clockErrs),
    long_frames_a: gapsA.long,
    long_frames_b: gapsB.long,
    frame_median_a_ms: gapsA.median,
    frame_median_b_ms: gapsB.median,
  };
}

/** `measureWalk`'s keys read from B's frames alone, which a scripted walk with no A page keeps. */
const B_ONLY_KEYS = [
  'first_px_ms',
  'overshoot_px',
  'stop_recoil_runs_3px',
  'stop_recoil_runs_8px',
  'stop_recoil_max_px',
  'settle_back_px',
  'release_to_rest_ms',
  'turns',
  'turn_overshoots',
  'turn_overshoot_max_px',
  'turn_recoils_3px',
  'turn_recoils_8px',
  'interior_stops',
  'interior_recoils_3px',
  'standstills_50',
  'standstills_100',
  'standstill_max_ms',
  'window_tiles',
  'slews',
  'places',
  'straight_moves',
  'compressed_moves',
  'delta_keydown_ms',
  'delta_median_ms',
  'clock_err_max_ms',
  'long_frames_b',
  'frame_median_b_ms',
];

/**
 * A scripted walker's walk on B (the crowd row): `measureWalk`'s measures of B's frames, and the
 * excess stand-stills (`excess_50`, `excess_100`) as B's stands less the walker's own gaps
 * between its predicted slide end and its next step send, read from its send log `sends`
 * (`scriptedExcess`, crowd.mjs), in place of A's stands. `keys` are its key changes in
 * `measureWalk`'s form.
 */
export function measureScriptedWalk({
  walk,
  keys,
  framesB,
  sends,
  stepMs = 200,
  tilePx = 32,
  frameMs,
}) {
  const m = measureWalk({ walk, keys, framesA: framesB, framesB, stepMs, tilePx, frameMs });
  // A walk of under 2 steps has no stands to count.
  const standsMs =
    walk.steps < 2 ? null : standsList({ walk, keys, framesB, tilePx }).map((x) => x.ms);
  const excess = (ms) =>
    standsMs === null ? null : scriptedExcess({ stands: standsMs, sends, ms });
  return {
    ...Object.fromEntries(B_ONLY_KEYS.map((key) => [key, m[key]])),
    excess_50: excess(50),
    excess_100: excess(100),
  };
}

/**
 * A's own drawn time per tile of a walk: tile n's time runs from the first frame past tile n to
 * the first frame on tile n + 1, null when A never reaches tile n + 1. A tile drawn in 0.9 of a
 * step or less is fast. `framesA` rows are `[t, x, y]` in tiles.
 */
export function ownTileTimes({ walk, framesA, stepMs = 200, tilePx = 32 }) {
  const progress = progressOf(framesA, legsOf(walk), [], 1 / tilePx);
  const firstT = (ok) => progress.find((p) => ok(p.s))?.t ?? null;
  const tileMs = Array.from({ length: walk.steps }, (_, n) => {
    const leave = firstT((s) => s > n + EPS);
    const arrive = firstT((s) => s >= n + 1 - EPS);
    return leave === null || arrive === null ? null : arrive - leave;
  });
  const timed = tileMs.filter((ms) => ms !== null);
  return {
    tileMs,
    fastTiles: timed.filter((ms) => ms <= 0.9 * stepMs + EPS).length,
    minMs: timed.length === 0 ? null : Math.min(...timed),
  };
}

const ON_TILE = 1e-9;
const onTile = (row, tile) =>
  Math.abs(row[1] - tile.x) <= ON_TILE && Math.abs(row[2] - tile.y) <= ON_TILE;

/** 1 when B's last frame is drawn a pixel or more off `exitTile`; null with no frames of B. */
export function offTileAtExit({ framesB, exitTile, tilePx = 32 }) {
  if (framesB.length === 0) return null;
  const [, x, y] = framesB[framesB.length - 1];
  const px = 1 / tilePx;
  return Math.abs(x - exitTile.x) >= px || Math.abs(y - exitTile.y) >= px ? 1 : 0;
}

/**
 * A's own pause on the tile before the effect step: from its first frame drawn on that tile
 * to its first later frame drawn elsewhere; 0 when A is never drawn on it but slides past it
 * toward the effect, or leaves its zone; null when it never reaches the tile or never leaves it.
 */
export function ownPauseBefore({ framesA, walk, effectIdx }) {
  const tiles = pathTiles(walk);
  const tile = tiles[effectIdx - 1];
  const on = framesA.findIndex((row) => onTile(row, tile));
  if (on < 0) {
    // Never drawn on it: 0 when A slid past it toward the effect, or left its zone.
    const next = tiles[effectIdx];
    const zone = framesA[0]?.[5];
    const past = framesA.some(
      (row) =>
        row[5] !== zone ||
        (row[1] - tile.x) * (next.x - tile.x) + (row[2] - tile.y) * (next.y - tile.y) > ON_TILE,
    );
    return past ? 0 : null;
  }
  const off = framesA.findIndex((row, i) => i > on && !onTile(row, tile));
  return off < 0 ? null : framesA[off][0] - framesA[on][0];
}

/**
 * How much of A's slide onto the effect tile was drawn before the map swapped: A's last frame
 * before its first frame in another zone, as a share (0 to 1) of the effect step along its
 * axis; null when A's zone never changes.
 */
export function slideBeforeSwap({ framesA, walk, effectIdx }) {
  const zone = framesA[0]?.[5];
  const swap = framesA.findIndex((row) => row[5] !== zone);
  if (swap < 1) return null;
  const tiles = pathTiles(walk);
  const from = tiles[effectIdx - 1];
  const to = tiles[effectIdx];
  const [, x, y] = framesA[swap - 1];
  const share = to.x !== from.x ? (x - from.x) / (to.x - from.x) : (y - from.y) / (to.y - from.y);
  return Math.min(1, Math.max(0, share));
}

/** A's first keydown to its first frame drawn a pixel or more off `start`; null without either. */
export function turnWaitMs({ framesA, keys, start, tilePx = 32 }) {
  const press = keys.find((k) => k.down.length > 0);
  const px = 1 / tilePx;
  const off = framesA.find(
    ([, x, y]) => Math.abs(x - start.x) >= px || Math.abs(y - start.y) >= px,
  );
  return press === undefined || off === undefined ? null : off[0] - press.t;
}
