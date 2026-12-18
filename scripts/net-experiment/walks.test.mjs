// walks.mjs: the path A walked, read from its predicted tiles, and the walk a row is measured on.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixedWalk } from './patterns.mjs';
import { legsWalked, measuredWalk } from './walks.mjs';

const DIRV = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };

/** Predicted tiles as [x, y] pairs: the start, then one tile per step of each leg. */
function tilesOf(start, legs) {
  const out = [[start.x, start.y]];
  let [x, y] = [start.x, start.y];
  for (const { dir, steps } of legs) {
    for (let i = 0; i < steps; i += 1) {
      x += DIRV[dir][0];
      y += DIRV[dir][1];
      out.push([x, y]);
    }
  }
  return out;
}

// The rig's out walk: 16 East then 4 North from (2, 7).
const outWalk = () => fixedWalk('turn', { k: 0 });
const outTiles = (north, east = 16, turnDir = 'North') =>
  tilesOf({ x: 2, y: 7 }, [
    { dir: 'East', steps: east },
    { dir: turnDir, steps: north },
  ]);

test('legsWalked reads the tiles as legs of one direction each [wr261204-z1b.2]', () => {
  assert.deepEqual(
    legsWalked([
      [2, 7],
      [3, 7],
      [4, 7],
      [4, 6],
    ]),
    [
      { dir: 'East', steps: 2 },
      { dir: 'North', steps: 1 },
    ],
  );
  assert.deepEqual(legsWalked(outTiles(4)), [
    { dir: 'East', steps: 16 },
    { dir: 'North', steps: 4 },
  ]);
  assert.deepEqual(legsWalked([[2, 7]]), []);
});

test('legsWalked is null when two tiles in a row are not one step apart [wr261204-z1b.2]', () => {
  assert.equal(
    legsWalked([
      [2, 7],
      [3, 6],
    ]),
    null,
  );
  assert.equal(
    legsWalked([
      [2, 7],
      [4, 7],
    ]),
    null,
  );
  assert.equal(
    legsWalked([
      [2, 7],
      [2, 7],
    ]),
    null,
  );
});

test('a protocol turn walk that takes 5 steps North is measured on 21 steps, its plan 20 [wr261204-z1b.2]', () => {
  const plan = outWalk();
  const got = measuredWalk(plan, outTiles(5), null);
  assert.equal(got.offPlan, false);
  assert.equal(got.walk.steps, 21);
  assert.equal(got.plannedSteps, 20);
  assert.deepEqual(got.walk.legs, [
    { dir: 'East', steps: 16 },
    { dir: 'North', steps: 5 },
  ]);
  assert.deepEqual(got.walk.end, { x: 18, y: 2 });
  assert.deepEqual(got.walk.turnKinds, [90]);
  assert.deepEqual(got.walk.start, { x: 2, y: 7 });
});

test('a protocol turn walk that takes 3 steps North is measured on 19 steps [wr261204-z1b.2]', () => {
  const got = measuredWalk(outWalk(), outTiles(3), null);
  assert.equal(got.offPlan, false);
  assert.equal(got.walk.steps, 19);
  assert.equal(got.plannedSteps, 20);
  assert.deepEqual(got.walk.end, { x: 18, y: 4 });
});

test('a protocol turn walk on its plan is measured on its 20 steps [wr261204-z1b.2]', () => {
  const got = measuredWalk(outWalk(), outTiles(4), null);
  assert.equal(got.offPlan, false);
  assert.equal(got.walk.steps, 20);
  assert.equal(got.plannedSteps, 20);
  assert.deepEqual(got.walk.end, { x: 18, y: 3 });
});

test('a protocol turn walk whose first leg is one step short is off plan [wr261204-z1b.2]', () => {
  const got = measuredWalk(outWalk(), outTiles(4, 15), null);
  assert.equal(got.offPlan, true);
  assert.equal(got.plannedSteps, 20);
});

test('a protocol turn walk that turns South instead of North is off plan [wr261204-z1b.2]', () => {
  const got = measuredWalk(outWalk(), outTiles(4, 16, 'South'), null);
  assert.equal(got.offPlan, true);
  assert.equal(got.plannedSteps, 20);
});

test('an aborted walk is off plan, though its tiles follow the plan [wr261204-z1b.2]', () => {
  const got = measuredWalk(outWalk(), outTiles(4), 'no arrival');
  assert.equal(got.offPlan, true);
  assert.equal(got.plannedSteps, 20);
});

// A mix walk of the 'turns' class: 3 East then 2 North from (10, 7).
const MIX_WALK = Object.freeze({
  k: 4,
  warmup: false,
  seed: 1,
  cls: 'turns',
  start: { x: 10, y: 7 },
  startFacing: 'East',
  legs: [
    { dir: 'East', steps: 3 },
    { dir: 'North', steps: 2 },
  ],
  turnKinds: [90],
  bump: false,
  tapMs: null,
  pause: null,
  releasePhase: 0.4,
  bumpHoldMs: null,
  restOffsetMs: 0,
  reposition: null,
  end: { x: 13, y: 5 },
  endFacing: 'North',
  steps: 5,
});

test('a mix walk on its plan is measured as the plan [wr261204-z1b.2]', () => {
  const got = measuredWalk(MIX_WALK, tilesOf(MIX_WALK.start, MIX_WALK.legs), null);
  assert.equal(got.offPlan, false);
  assert.deepEqual(got.walk, MIX_WALK);
  assert.equal(got.plannedSteps, 5);
});

test('a mix walk whose legs differ from the plan is off plan and its walk is the plan [wr261204-z1b.2]', () => {
  const longer = [
    { dir: 'East', steps: 3 },
    { dir: 'North', steps: 3 },
  ];
  const shorter = [
    { dir: 'East', steps: 3 },
    { dir: 'North', steps: 1 },
  ];
  for (const legs of [longer, shorter]) {
    const got = measuredWalk(MIX_WALK, tilesOf(MIX_WALK.start, legs), null);
    assert.equal(got.offPlan, true, JSON.stringify(legs));
    assert.deepEqual(got.walk, MIX_WALK);
    assert.equal(got.plannedSteps, 5);
  }
});

test('an aborted mix walk on its plan is off plan [wr261204-z1b.2]', () => {
  const got = measuredWalk(MIX_WALK, tilesOf(MIX_WALK.start, MIX_WALK.legs), 'timeout');
  assert.equal(got.offPlan, true);
  assert.deepEqual(got.walk, MIX_WALK);
});
