// The walks of the overnight experiment (docs/net-experiment.md, "The walk-pattern mix"): a
// seeded sequence of patterns on paths checked against the zone map, the rig rows' own fixed
// walks, and the key plan a page runs for either.
import { mulberry32, seedOf } from './rng.mjs';
import { DIRS, pathProblems, pathTiles, STEP } from './zone-map.mjs';

/** The classes of the mix and their shares, in percent. Each walk is in the class it was drawn as. */
export const MIX = Object.freeze(
  [
    ['straight', 28],
    ['turns', 18],
    ['reversal', 10],
    ['tap', 10],
    ['turn-walk', 10],
    ['stop-go-quick', 8],
    ['stop-go-real', 8],
    ['bump', 8],
  ].map(([cls, share]) => Object.freeze({ cls, share })),
);

const MAX_STEPS = 24;
const MAX_LEG = 18;
const MAX_PART = 8;
const ATTEMPTS = 40;
/** Open tiles kept beyond a path's end, and beyond a corner. */
const END_MARGIN = 2;
const CORNER_MARGIN = 1;
const STEP_MS = 200;

const CLOCKWISE = ['North', 'East', 'South', 'West'];
const turned = (dir, quarters) => CLOCKWISE[(CLOCKWISE.indexOf(dir) + quarters + 4) % 4];
const moved = (at, dir, n = 1) => ({ x: at.x + STEP[dir].x * n, y: at.y + STEP[dir].y * n });
const between = (rnd, lo, hi) => lo + rnd() * (hi - lo);
/** A length skewed short: 1 + ⌊u² × (max − 1)⌋. */
const skewed = (rnd, max) => 1 + Math.floor(rnd() ** 2 * (max - 1));
const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];

/** How many tiles of the region lie on from `at` in `dir`. */
function run(zone, at, dir) {
  let n = 0;
  while (
    n < MAX_STEPS &&
    zone.inRegion(at.x + STEP[dir].x * (n + 1), at.y + STEP[dir].y * (n + 1))
  ) {
    n += 1;
  }
  return n;
}

function drawClass(rnd) {
  let u = rnd() * 100;
  for (const { cls, share } of MIX) {
    if (u < share) return cls;
    u -= share;
  }
  return MIX[MIX.length - 1].cls;
}

/** One attempt at a path of `cls` from `at`; null when the draw does not fit. */
function drawShape(zone, cls, at, rnd) {
  const base = { legs: [], turnKinds: [], bump: false, tapMs: null, pause: null, bumpHoldMs: null };
  const dir = pick(rnd, DIRS);
  const room = run(zone, at, dir);
  switch (cls) {
    case 'straight':
    case 'turn-walk': {
      const max = Math.min(MAX_LEG, room - END_MARGIN);
      if (max < 1) return null;
      const shape = { ...base, legs: [{ dir, steps: skewed(rnd, max) }] };
      if (cls === 'turn-walk') {
        shape.startFacing = pick(
          rnd,
          DIRS.filter((d) => d !== dir),
        );
      }
      return shape;
    }
    case 'tap':
      if (room - END_MARGIN < 1) return null;
      return { ...base, legs: [{ dir, steps: 1 }], tapMs: between(rnd, 40, 180) };
    case 'bump': {
      if (room < 1 || room > MAX_LEG) return null;
      return {
        ...base,
        legs: [{ dir, steps: room }],
        bump: true,
        bumpHoldMs: between(rnd, 200, 500),
      };
    }
    case 'stop-go-quick':
    case 'stop-go-real': {
      const avail = room - END_MARGIN;
      if (avail < 2) return null;
      const afterSteps = skewed(rnd, Math.min(MAX_PART, avail - 1));
      const rest = skewed(rnd, Math.min(MAX_PART, avail - afterSteps));
      const quick = cls === 'stop-go-quick';
      const releasePhase = quick ? between(rnd, 0.1, 0.4) : between(rnd, 0.05, 0.75);
      const repressAfterMs = quick
        ? between(rnd, 20, 60)
        : (1 - releasePhase) * STEP_MS + between(rnd, 200, 500);
      return {
        ...base,
        legs: [{ dir, steps: afterSteps + rest }],
        pause: { afterSteps, regime: quick ? 'quick' : 'real', releasePhase, repressAfterMs },
      };
    }
    default: {
      // turns, reversal
      const corners = 1 + Math.floor(rnd() * 3);
      const reverseAt = cls === 'reversal' ? Math.floor(rnd() * corners) : -1;
      const shape = { ...base };
      let pos = at;
      let heading = dir;
      let used = 0;
      for (let i = 0; i <= corners; i += 1) {
        const margin = i === corners ? END_MARGIN : CORNER_MARGIN;
        const max = Math.min(
          MAX_LEG,
          run(zone, pos, heading) - margin,
          MAX_STEPS - used - (corners - i),
        );
        if (max < 1) return null;
        const steps = skewed(rnd, max);
        shape.legs.push({ dir: heading, steps });
        pos = moved(pos, heading, steps);
        used += steps;
        if (i < corners) {
          const kind = i === reverseAt ? 180 : 90;
          shape.turnKinds.push(kind);
          heading = turned(heading, kind === 180 ? 2 : rnd() < 0.5 ? 1 : 3);
        }
      }
      return shape;
    }
  }
}

function fitShape(zone, cls, at, rnd) {
  for (let i = 0; i < ATTEMPTS; i += 1) {
    const shape = drawShape(zone, cls, at, rnd);
    if (shape !== null && pathProblems(zone, { start: at, ...shape }).length === 0) return shape;
  }
  return null;
}

const restOffsetMs = (k) => ((Math.abs(k) * 0.618) % 1) * STEP_MS;

function finished(walk) {
  const tiles = pathTiles(walk);
  return {
    ...walk,
    end: tiles[tiles.length - 1],
    endFacing: walk.legs[walk.legs.length - 1].dir,
    steps: tiles.length - 1,
  };
}

/**
 * `warmups + count` walks of the mix, k from −warmups to count − 1, the first from the zone's
 * anchor and each from where the one before ended. `seedParts` is the only source of
 * randomness, and never names a build, so every night walks the same plan.
 */
export function planWalks({ zone, seedParts, count, warmups = 3 }) {
  if (!(Number.isInteger(count) && count >= 1)) throw new Error('count is a positive integer');
  if (!zone.inRegion(zone.anchor.x, zone.anchor.y)) {
    throw new Error('the anchor is not in the open region');
  }
  const walks = [];
  let at = { ...zone.anchor };
  for (let k = 0 - warmups; k < count; k += 1) {
    const seed = seedOf(...seedParts, k);
    const rnd = mulberry32(seed);
    const cls = drawClass(rnd);
    let reposition = null;
    let shape = fitShape(zone, cls, at, rnd);
    if (shape === null && (at.x !== zone.anchor.x || at.y !== zone.anchor.y)) {
      reposition = { from: at, to: { ...zone.anchor } };
      at = { ...zone.anchor };
      shape = fitShape(zone, cls, at, rnd);
    }
    if (shape === null) throw new Error(`walk ${k}: no ${cls} path fits from the anchor`);
    const hasRelease = cls !== 'tap' && cls !== 'bump';
    const walk = finished({
      k,
      warmup: k < 0,
      seed,
      cls,
      start: at,
      startFacing: shape.startFacing ?? shape.legs[0].dir,
      legs: shape.legs,
      turnKinds: shape.turnKinds,
      bump: shape.bump,
      tapMs: shape.tapMs,
      pause: shape.pause,
      releasePhase: hasRelease ? between(rnd, 0.05, 0.75) : null,
      bumpHoldMs: shape.bumpHoldMs,
      restOffsetMs: restOffsetMs(k),
      reposition,
    });
    walks.push(walk);
    at = walk.end;
  }
  return walks;
}

const PROTOCOL = {
  press: () => ({ start: { x: 2, y: 7 }, legs: [{ dir: 'East', steps: 4 }], tapMs: 650 }),
  turn: (k) =>
    k % 2 === 0
      ? {
          start: { x: 2, y: 7 },
          legs: [
            { dir: 'East', steps: 16 },
            { dir: 'North', steps: 4 },
          ],
          releasePhase: 0,
        }
      : {
          start: { x: 18, y: 2 },
          legs: [
            { dir: 'South', steps: 5 },
            { dir: 'West', steps: 15 },
          ],
          releasePhase: 0,
        },
  'turn-tap': (k) =>
    k % 2 === 0
      ? {
          start: { x: 2, y: 7 },
          startFacing: 'West',
          legs: [{ dir: 'East', steps: 1 }],
          turnTap: true,
          tapMs: 60,
        }
      : {
          start: { x: 3, y: 7 },
          startFacing: 'East',
          legs: [{ dir: 'West', steps: 1 }],
          turnTap: true,
          tapMs: 60,
        },
  tap: (k) =>
    k % 2 === 0
      ? { start: { x: 2, y: 7 }, legs: [{ dir: 'East', steps: 8 }], taps: 8, tapMs: 60 }
      : { start: { x: 10, y: 7 }, legs: [{ dir: 'West', steps: 8 }], taps: 8, tapMs: 60 },
  'door-walk': () => ({
    start: { x: 1, y: 12 },
    legs: [{ dir: 'North', steps: 10 }],
    effectIndex: 7,
    releasePhase: 0,
  }),
};

/**
 * Walk k of a rig row's own protocol (docs/remote-timeline.md, "The rig", "A walk with a
 * turn"; docs/net-experiment.md, "The rows"): 'press', the 650 ms press from rest; 'turn', the
 * 20-step walk with a turn; 'turn-tap', a tap that turns the walker and a tap at once;
 * 'tap', 8 taps along a row; 'door-walk', a held walk through the door, its door step at
 * `effectIndex`. Out on even k and back on odd k, but the door walk. These are the rig's routes
 * and are not held to `pathProblems`. Given `seedParts`, a held walk releases at a uniformly
 * drawn phase of its last step; without them, at the step's start.
 */
export function fixedWalk(name, { k, seedParts }) {
  if (!Object.hasOwn(PROTOCOL, name)) throw new Error(`unknown protocol ${String(name)}`);
  return protocolWalk(PROTOCOL[name](k), { k, seedParts });
}

/**
 * Walk k of a fixed route `shape` ({ start, legs, startFacing?, tapMs?, releasePhase?, … }) as
 * the runner walks it. Given `seedParts`, a shape with a `releasePhase` releases at a uniformly
 * drawn phase of its last step.
 */
export function protocolWalk(shape, { k, seedParts }) {
  const releasePhase =
    seedParts !== undefined && shape.releasePhase !== undefined
      ? mulberry32(seedOf('release', ...seedParts, k))()
      : shape.releasePhase;
  return finished({
    k,
    warmup: k < 0,
    seed: 0,
    cls: 'protocol',
    start: shape.start,
    startFacing: shape.startFacing ?? shape.legs[0].dir,
    legs: shape.legs,
    turnKinds: shape.legs.slice(1).map(() => 90),
    bump: false,
    tapMs: shape.tapMs ?? null,
    pause: null,
    releasePhase: releasePhase ?? null,
    bumpHoldMs: null,
    restOffsetMs: restOffsetMs(k),
    reposition: null,
    ...(shape.turnTap ? { turnTap: true } : {}),
    ...(shape.taps ? { taps: shape.taps } : {}),
    ...(shape.effectIndex === undefined ? {} : { effectIndex: shape.effectIndex }),
  });
}

/**
 * The key changes a page makes for a walk, run strictly in order: an action is armed when the
 * one before it has fired. `start` fires at the walk's first keydown; `tile` fires `afterMs`
 * after the first frame, once armed, that reads the predicted tile on (x, y); `after` fires
 * `afterMs` after the action before it. Action i fires at frame phase `phases[i]`, or at once
 * (`phase` null) without `phases`.
 */
export function keyPlan(walk, { stepMs = STEP_MS, phases } = {}) {
  const plan = actionsOf(walk, stepMs);
  if (phases !== undefined && phases.length < plan.length) {
    throw new Error(
      `a walk of ${plan.length} key changes needs as many phases, got ${phases.length}`,
    );
  }
  return plan.map((action, i) => ({ ...action, phase: phases === undefined ? null : phases[i] }));
}

function actionsOf(walk, stepMs) {
  const first = walk.legs[0].dir;
  const last = walk.legs[walk.legs.length - 1].dir;
  const plan = [{ on: { type: 'start' }, down: [first], up: [] }];
  const onTile = (tile, afterMs) => ({ type: 'tile', x: tile.x, y: tile.y, afterMs });
  if (walk.turnTap) {
    plan.push({ on: { type: 'after', afterMs: walk.tapMs }, down: [], up: [first] });
    plan.push({ on: { type: 'after', afterMs: 0 }, down: [first], up: [] });
    plan.push({ on: { type: 'after', afterMs: walk.tapMs }, down: [], up: [first] });
    return plan;
  }
  if (walk.taps) {
    const tiles = pathTiles(walk);
    plan.push({ on: { type: 'after', afterMs: walk.tapMs }, down: [], up: [first] });
    for (let i = 1; i < walk.taps; i += 1) {
      plan.push({ on: onTile(tiles[i], stepMs), down: [first], up: [] });
      plan.push({ on: { type: 'after', afterMs: walk.tapMs }, down: [], up: [first] });
    }
    return plan;
  }
  if (walk.tapMs !== null) {
    plan.push({ on: { type: 'after', afterMs: walk.tapMs }, down: [], up: [first] });
    return plan;
  }
  let corner = walk.start;
  for (let i = 0; i < walk.legs.length - 1; i += 1) {
    corner = moved(corner, walk.legs[i].dir, walk.legs[i].steps);
    plan.push({ on: onTile(corner, 0), down: [walk.legs[i + 1].dir], up: [walk.legs[i].dir] });
  }
  if (walk.pause !== null) {
    const stop = moved(walk.start, first, walk.pause.afterSteps);
    plan.push({ on: onTile(stop, walk.pause.releasePhase * stepMs), down: [], up: [first] });
    plan.push({ on: { type: 'after', afterMs: walk.pause.repressAfterMs }, down: [first], up: [] });
  }
  const releaseAfterMs = walk.bump ? stepMs + walk.bumpHoldMs : walk.releasePhase * stepMs;
  plan.push({ on: onTile(walk.end, releaseAfterMs), down: [], up: [last] });
  return plan;
}
