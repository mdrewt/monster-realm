// The honest walker's check (z1d.2): its held-step sends against the browser client's on one key
// trace, judged by compareHeldSends, and the committed record of that check on the checkout's own
// build at each rate.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compareHeldSends } from './crowd.mjs';
import { percentile } from './stats.mjs';

/** 98 gaps of 16 ms, one of 20 and one of 40: the nearest-rank p99 is 20, the max 40, p95 16. */
const GAPS = [...Array(98).fill(16), 20, 40];
const P99 = percentile(GAPS, 99);
const B_KEYDOWN = 1_000;
const W_KEYDOWN = 5_000;

/** A send list of turns, held steps and a release, each `at_ms` after `keydown`. */
const sends = (keydown, list) => list.map(([rel, kind]) => ({ at_ms: keydown + rel, kind }));
const steps = (keydown, rels) =>
  sends(keydown, [[0, 'turn'], ...rels.map((r) => [r, 'step']), [rels.at(-1) + 100, 'release']]);
const check = (browserRels, walkerRels, { gaps = GAPS, bWalk = null, wWalk = null } = {}) =>
  compareHeldSends({
    browser: {
      sends: bWalk ?? steps(B_KEYDOWN, browserRels),
      keydown_at: B_KEYDOWN,
      frame_gaps_ms: gaps,
    },
    walker: { sends: wWalk ?? steps(W_KEYDOWN, walkerRels), keydown_at: W_KEYDOWN },
  });

// ---------- compareHeldSends ----------

test('compareHeldSends passes equal step counts each within the p99 frame gap, the edge included [wr261204-z1d.2]', () => {
  assert.equal(P99, 20);
  const got = check([150, 300, 450], [160, 290, 470]);
  assert.equal(got.ok, true);
  assert.equal(got.n_browser, 3);
  assert.equal(got.n_walker, 3);
  assert.equal(got.p99_ms, P99);
  assert.equal(got.worst_ms, 20);
});

test('compareHeldSends times each side from its own keydown [wr261204-z1d.2]', () => {
  // Same absolute times, but the walker's keydown is 30 ms later: every step is 30 ms off.
  const at = [150, 300, 450];
  const got = compareHeldSends({
    browser: { sends: steps(B_KEYDOWN, at), keydown_at: B_KEYDOWN, frame_gaps_ms: GAPS },
    walker: { sends: steps(B_KEYDOWN, at), keydown_at: B_KEYDOWN + 30 },
  });
  assert.equal(got.ok, false);
  assert.equal(got.worst_ms, 30);
});

test('compareHeldSends fails when the held-step counts differ [wr261204-z1d.2]', () => {
  const got = check([150, 300, 450], [150, 300, 450, 600]);
  assert.equal(got.ok, false);
  assert.equal(got.n_browser, 3);
  assert.equal(got.n_walker, 4);
});

test('compareHeldSends fails when one step is p99 + 1 ms late [wr261204-z1d.2]', () => {
  const got = check([150, 300, 450], [150, 300 + P99 + 1, 450]);
  assert.equal(got.ok, false);
  assert.equal(got.worst_ms, P99 + 1);
});

test('compareHeldSends fails when one step is p99 + 1 ms early [wr261204-z1d.2]', () => {
  const got = check([150, 300, 450], [150, 300 - P99 - 1, 450]);
  assert.equal(got.ok, false);
  assert.equal(got.worst_ms, P99 + 1);
});

test('compareHeldSends ignores turns and releases, however many and whenever [wr261204-z1d.2]', () => {
  const bWalk = sends(B_KEYDOWN, [
    [0, 'turn'],
    [150, 'step'],
    [300, 'step'],
    [320, 'release'],
  ]);
  const wWalk = sends(W_KEYDOWN, [
    [0, 'turn'],
    [90, 'turn'],
    [155, 'step'],
    [200, 'release'],
    [240, 'turn'],
    [305, 'step'],
    [900, 'release'],
  ]);
  const got = check(null, null, { bWalk, wWalk });
  assert.equal(got.ok, true);
  assert.equal(got.n_browser, 2);
  assert.equal(got.n_walker, 2);
  assert.equal(got.worst_ms, 5);
});

test('compareHeldSends refuses an empty frame-gap list [wr261204-z1d.2]', () => {
  assert.throws(() => check([150, 300], [150, 300], { gaps: [] }));
  assert.equal(check([150, 300], [150, 300]).ok, true);
});

// ---------- the committed record ----------

const RECORD_URL = new URL('./honest-check.record.json', import.meta.url);
const record = () => JSON.parse(readFileSync(RECORD_URL, 'utf8'));
const HEX_SHA = /^[0-9a-f]{7,40}$/;
/** Whether two commit names are one commit: one is the other or its abbreviation. */
const sameCommit = (a, b) => a.startsWith(b) || b.startsWith(a);

test('the honest-check record has two local entries, 60 Hz then 30 Hz, with no arm [wr261204-y10.1]', () => {
  const r = record();
  assert.equal(typeof r.at, 'string');
  assert.equal(typeof r.commit, 'string');
  assert.ok(Object.hasOwn(r, 'machine'), 'the record names its machine');
  assert.equal(Object.hasOwn(r, 'arms'), false, 'the record has no arms');
  assert.deepEqual(
    r.entries.map((e) => e.rate_hz),
    [60, 30],
  );
  for (const e of r.entries) {
    assert.equal(e.link, 'local', `${e.rate_hz} Hz`);
    assert.equal(Object.hasOwn(e, 'arm'), false, `${e.rate_hz} Hz: an arm`);
  }
});

test("the honest-check record's build, every entry's build_sha and its commit are one commit [wr261204-y10.1]", () => {
  const r = record();
  assert.ok(r.build !== null && typeof r.build === 'object', 'the record names its build');
  assert.match(r.build.sha, HEX_SHA);
  assert.match(r.build.module_sha256, /^[0-9a-f]{64}$/);
  assert.match(r.commit, HEX_SHA);
  assert.ok(sameCommit(r.build.sha, r.commit), `build ${r.build.sha}, commit ${r.commit}`);
  for (const e of r.entries) {
    assert.match(e.build_sha, HEX_SHA, `${e.rate_hz} Hz`);
    assert.ok(sameCommit(e.build_sha, r.build.sha), `${e.rate_hz} Hz: ${e.build_sha}`);
  }
});

test("every honest-check entry's walker matches its browser with at least 2 held steps a side [wr261204-z1d.2]", () => {
  for (const e of record().entries) {
    const got = compareHeldSends({ browser: e.browser, walker: e.walker });
    const name = `${e.rate_hz} Hz: ${JSON.stringify(got)}`;
    assert.equal(got.ok, true, name);
    assert.ok(got.n_browser >= 2, name);
    assert.ok(got.n_walker >= 2, name);
  }
});

const sha256Of = (name) =>
  createHash('sha256')
    .update(readFileSync(new URL(`./${name}`, import.meta.url)))
    .digest('hex');

test("the honest-check record carries walker.mjs's sha256 and every listed source matches the file as it is [wr261204-z1d.2]", () => {
  const { sources } = record();
  assert.ok(sources !== null && typeof sources === 'object', 'the record lists its sources');
  assert.ok(Object.hasOwn(sources, 'walker.mjs'), Object.keys(sources).join(', '));
  for (const [name, sha] of Object.entries(sources))
    assert.equal(sha, sha256Of(name), `${name}: the record predates the file`);
});

/** The held steps a walk takes from its start facing: a leg whose press steps holds one fewer. */
function heldStepsOf(walk) {
  let facing = walk.startFacing;
  let held = 0;
  for (const leg of walk.legs) {
    held += leg.dir === facing ? leg.steps - 1 : leg.steps;
    facing = leg.dir;
  }
  return held;
}

test("every honest-check entry has its walk's held steps on both sides and both end on one tile [wr261204-z1d.2]", () => {
  for (const e of record().entries) {
    const name = `${e.rate_hz} Hz`;
    const held = heldStepsOf(e.walk);
    assert.equal(held, 5, `${name}: the check's walk`);
    const got = compareHeldSends({ browser: e.browser, walker: e.walker });
    assert.equal(got.n_browser, held, name);
    assert.equal(got.n_walker, held, name);
    assert.deepEqual(
      { x: e.walker.end.x, y: e.walker.end.y },
      { x: e.browser.end.x, y: e.browser.end.y },
      name,
    );
  }
});

// Beyond the spec (z1d.2 bounds each step by the browser's p99 frame interval): the recorded worst
// gap is held to one frame plus 1.5 ms at the entry's rate. Not half a frame: 200 ms is a whole
// number of frames, so the browser's sends sit within about 1 ms of a frame boundary and its
// sub-millisecond jitter can move a step to the next frame. The fake-clock runKeyFrames tests in
// walker.test.mjs catch a walker a frame off.
const FRAME_SLACK_MS = 1.5;
test("every honest-check entry's worst step gap is at most one frame plus 1.5 ms at its rate [wr261204-z1d.2]", () => {
  for (const e of record().entries) {
    const got = compareHeldSends({ browser: e.browser, walker: e.walker });
    const bound = 1000 / e.rate_hz + FRAME_SLACK_MS;
    assert.ok(got.worst_ms <= bound, `${e.rate_hz} Hz: worst ${got.worst_ms} ms > ${bound}`);
  }
});
