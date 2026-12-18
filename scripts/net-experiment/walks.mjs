// A walk's path as A's predicted tiles show it, against its plan (docs/net-experiment.md).
// Pure: tiles in, legs and the measured walk out.
import { DIRS, pathTiles, STEP } from './zone-map.mjs';

/** The path A walked, read from its predicted tiles, as legs. */
export function legsWalked(tiles) {
  const legs = [];
  for (let i = 1; i < tiles.length; i += 1) {
    const dx = tiles[i][0] - tiles[i - 1][0];
    const dy = tiles[i][1] - tiles[i - 1][1];
    const dir = DIRS.find((d) => STEP[d].x === dx && STEP[d].y === dy);
    if (dir === undefined) return null;
    const last = legs[legs.length - 1];
    if (last !== undefined && last.dir === dir) last.steps += 1;
    else legs.push({ dir, steps: 1 });
  }
  return legs;
}

const sameLegs = (a, b) =>
  a !== null &&
  a.length === b.length &&
  a.every((leg, i) => leg.dir === b[i].dir && leg.steps === b[i].steps);

/**
 * The walk as measured: a mix walk is its plan, and is off plan when the predicted tiles differ.
 * A protocol walk is measured on the path it took, as long as that follows the protocol's turns,
 * so a release that started another step counts the steps taken. `plannedSteps` is the plan's.
 */
export function measuredWalk(walk, tiles, aborted) {
  const walked = legsWalked(tiles);
  if (walk.cls !== 'protocol') {
    return {
      walk,
      offPlan: aborted !== null || !sameLegs(walked, walk.legs),
      plannedSteps: walk.steps,
    };
  }
  const follows =
    walked !== null &&
    walked.length >= 1 &&
    walked.length <= walk.legs.length &&
    walked.every((leg, i) => leg.dir === walk.legs[i].dir) &&
    walked.slice(0, -1).every((leg, i) => leg.steps === walk.legs[i].steps);
  if (!follows || aborted !== null) return { walk, offPlan: true, plannedSteps: walk.steps };
  const path = { ...walk, legs: walked, turnKinds: walk.turnKinds.slice(0, walked.length - 1) };
  const all = pathTiles(path);
  return {
    walk: { ...path, end: all[all.length - 1], steps: all.length - 1 },
    offPlan: false,
    plannedSteps: walk.steps,
  };
}
