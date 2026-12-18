// net-profiles.mjs converts round-trip traces to one-way delays, applies seeded transforms,
// replays a trace through an in-order lane by time, and checks committed trace files.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
// Read through the namespace so a missing export reds only the tests that call it.
import * as netProfilesModule from './net-profiles.mjs';
import {
  checkProfilesDir,
  convertTrace,
  createLane,
  createProfileLink,
  FORMAT_VERSION,
  generateTrace,
  loadProfile,
  PROFILES,
  PROFILES_DIR,
  parseTrace,
  profileSpecs,
  recordedSplit,
  regenerateTrace,
  sampleDelay,
  serializeTrace,
  sha256Hex,
  splitProblems,
  traceProblems,
  transformTrace,
  walkOffsetMs,
} from './net-profiles.mjs';

const header = (over = {}) => ({
  format: 1,
  label: 'fixture-a',
  network: 'synthetic',
  side: 'none',
  timeOfDay: 'none',
  route: 'none',
  mode: 'synthetic',
  direction: 'rtt',
  linkLoad: 'idle',
  rateHz: 10,
  durationMs: 1000,
  toolVersion: 1,
  cpuBusyPct: 0,
  skipped: 0,
  reconnects: 0,
  ...over,
});
const text = (rows, over) => serializeTrace({ header: header(over), rows });
const rowsOf = (s) => parseTrace(s).rows;
const headOf = (s) => parseTrace(s).header;

// ---------- y1.3: round trip to one-way delays ----------

const RTT = () =>
  text([
    [0, 10],
    [100, 30],
  ]);

test('wr261204-y1.3: split half puts half the variation on each direction', () => {
  const { up, down } = convertTrace(RTT(), 'half');
  assert.deepEqual(rowsOf(up), [
    [0, 5],
    [100, 15],
  ]);
  assert.deepEqual(rowsOf(down), [
    [0, 5],
    [100, 15],
  ]);
});

test('wr261204-y1.3: split up puts all the variation on the uplink', () => {
  const { up, down } = convertTrace(RTT(), 'up');
  assert.deepEqual(rowsOf(up), [
    [0, 5],
    [100, 25],
  ]);
  assert.deepEqual(rowsOf(down), [
    [0, 5],
    [100, 5],
  ]);
});

test('wr261204-y1.3: split down puts all the variation on the downlink', () => {
  const { up, down } = convertTrace(RTT(), 'down');
  assert.deepEqual(rowsOf(up), [
    [0, 5],
    [100, 5],
  ]);
  assert.deepEqual(rowsOf(down), [
    [0, 5],
    [100, 25],
  ]);
});

test('wr261204-y1.3: the minimum is the session minimum, not the first row', () => {
  const src = text([
    [0, 20],
    [100, 7],
    [200, 8],
  ]);
  const { up } = convertTrace(src, 'half');
  assert.deepEqual(rowsOf(up), [
    [0, 10],
    [100, 3.5],
    [200, 4],
  ]);
  assert.equal(headOf(up).minRttMs, 7);
  assert.equal(headOf(up).baseMs, 3.5);
});

test('wr261204-y1.3: each header records direction, minimum, base, rule and source hash', () => {
  const src = RTT();
  const { up, down } = convertTrace(src, 'up');
  for (const [out, dir] of [
    [up, 'up'],
    [down, 'down'],
  ]) {
    const h = headOf(out);
    assert.equal(h.direction, dir);
    assert.equal(h.minRttMs, 10);
    assert.equal(h.baseMs, 5);
    assert.equal(h.split, 'up');
    assert.equal(h.sourceSha256, sha256Hex(src));
    assert.equal(h.label, 'fixture-a');
    assert.equal(h.durationMs, 1000);
    assert.equal(h.format, FORMAT_VERSION);
  }
});

test('wr261204-y1.3: the output is a valid canonical trace', () => {
  const { up, down } = convertTrace(RTT(), 'half');
  for (const out of [up, down]) {
    assert.deepEqual(traceProblems(JSON.parse(out)), []);
    assert.equal(serializeTrace(parseTrace(out)), out);
  }
});

test('wr261204-y1.3: the same input and rule give byte-identical output', () => {
  for (const rule of ['half', 'up', 'down']) {
    const a = convertTrace(RTT(), rule);
    const b = convertTrace(RTT(), rule);
    assert.equal(a.up, b.up, rule);
    assert.equal(a.down, b.down, rule);
  }
});

test('wr261204-y1.3: a source that is not a round trip is refused', () => {
  const oneWay = text(
    [
      [0, 10],
      [100, 30],
    ],
    { direction: 'up' },
  );
  assert.throws(() => convertTrace(oneWay, 'half'));
  assert.doesNotThrow(() => convertTrace(RTT(), 'half'));
});

test('wr261204-y1.3: an unknown split rule is refused', () => {
  assert.throws(() => convertTrace(RTT(), 'both'));
});

// ---------- y1.4: seeded transforms ----------

const SRC = () =>
  text([
    [0, 5],
    [100, 15],
    [200, 10],
  ]);

test('wr261204-y1.4: scale multiplies the variation above the minimum without a base', () => {
  const src = SRC();
  const out = transformTrace(src, { transform: 'scale', params: { factor: 2 }, seed: 7 });
  assert.deepEqual(rowsOf(out), [
    [0, 5],
    [100, 25],
    [200, 15],
  ]);
  const h = headOf(out);
  assert.equal(h.sourceSha256, sha256Hex(src));
  assert.equal(h.transform, 'scale');
  assert.deepEqual(h.params, { factor: 2 });
  assert.equal(h.seed, 7);
  const flat = transformTrace(src, { transform: 'scale', params: { factor: 0 }, seed: 7 });
  assert.deepEqual(rowsOf(flat), [
    [0, 5],
    [100, 5],
    [200, 5],
  ]);
});

test('wr261204-y1.4: scale measures the variation from the header base when present', () => {
  const src = text(
    [
      [0, 5],
      [100, 15],
    ],
    { baseMs: 2 },
  );
  const out = transformTrace(src, { transform: 'scale', params: { factor: 2 }, seed: 0 });
  assert.deepEqual(rowsOf(out), [
    [0, 8],
    [100, 28],
  ]);
  assert.equal(headOf(out).baseMs, 2);
});

test('wr261204-y1.4: shift adds to every delay and to the base', () => {
  const src = text(
    [
      [0, 5],
      [100, 15],
    ],
    { baseMs: 2 },
  );
  const out = transformTrace(src, { transform: 'shift', params: { deltaMs: 3 }, seed: 1 });
  assert.deepEqual(rowsOf(out), [
    [0, 8],
    [100, 18],
  ]);
  const h = headOf(out);
  assert.equal(h.baseMs, 5);
  assert.equal(h.transform, 'shift');
  assert.deepEqual(h.params, { deltaMs: 3 });
  assert.equal(h.seed, 1);
  assert.equal(h.sourceSha256, sha256Hex(src));
  const down = transformTrace(src, { transform: 'shift', params: { deltaMs: -2 }, seed: 1 });
  assert.deepEqual(rowsOf(down), [
    [0, 3],
    [100, 13],
  ]);
  assert.equal(headOf(down).baseMs, 0);
});

test('wr261204-y1.4: a shift that makes a delay negative is refused', () => {
  const spec = (deltaMs) => ({ transform: 'shift', params: { deltaMs }, seed: 0 });
  assert.throws(() => transformTrace(SRC(), spec(-6)));
  assert.deepEqual(rowsOf(transformTrace(SRC(), spec(-5)))[0], [0, 0]);
});

test('wr261204-y1.4: a shift that makes the base negative is refused', () => {
  const src = text(
    [
      [0, 5],
      [100, 15],
    ],
    { baseMs: 2 },
  );
  assert.throws(() =>
    transformTrace(src, { transform: 'shift', params: { deltaMs: -3 }, seed: 0 }),
  );
});

test('wr261204-y1.4: stretch scales time, duration and rate and keeps the delays', () => {
  const src = text([
    [0, 5],
    [100, 15],
    [250, 10],
  ]);
  const out = transformTrace(src, { transform: 'stretch', params: { factor: 3 }, seed: 2 });
  assert.deepEqual(rowsOf(out), [
    [0, 5],
    [300, 15],
    [750, 10],
  ]);
  const h = headOf(out);
  assert.equal(h.durationMs, 3000);
  assert.equal(h.rateHz, 3.333);
  assert.equal(h.transform, 'stretch');
  assert.deepEqual(h.params, { factor: 3 });
  assert.equal(h.seed, 2);
  assert.equal(h.sourceSha256, sha256Hex(src));
});

test('wr261204-y1.4: stretch below 1 compresses time', () => {
  const src = text([
    [0, 5],
    [100, 15],
    [250, 10],
  ]);
  const out = transformTrace(src, { transform: 'stretch', params: { factor: 0.5 }, seed: 2 });
  assert.deepEqual(rowsOf(out), [
    [0, 5],
    [50, 15],
    [125, 10],
  ]);
  assert.equal(headOf(out).durationMs, 500);
  assert.equal(headOf(out).rateHz, 20);
});

test('wr261204-y1.4: a stretch that merges two rows onto one instant is refused', () => {
  const src = text([
    [0, 1],
    [0.001, 2],
  ]);
  assert.throws(() =>
    transformTrace(src, { transform: 'stretch', params: { factor: 0.1 }, seed: 0 }),
  );
});

/** Rows every `step` ms from `first` up to `duration`, each with delay `d`. */
const grid = (first, step, duration, d) => {
  const rows = [];
  for (let t = first; t < duration; t += step) rows.push([t, d]);
  return rows;
};

test('wr261204-y1.4: splice takes each segment whole from one of the two traces', () => {
  const a = text(grid(0, 10, 1000, 1), { durationMs: 1000 });
  const b = text(grid(5, 10, 800, 2), { durationMs: 800, label: 'fixture-b' });
  const out = transformTrace(a, { transform: 'splice', params: { segmentMs: 100 }, seed: 3 }, b);
  const rows = rowsOf(out);
  const aRows = rowsOf(a);
  const bRows = rowsOf(b);
  const expected = [];
  for (let k = 0; k < 8; k += 1) {
    const inSpan = (r) => r[0] >= k * 100 && r[0] < (k + 1) * 100;
    const got = rows.filter(inSpan);
    const fromA = aRows.filter(inSpan);
    const fromB = bRows.filter(inSpan);
    const pick = got.length > 0 && got[0][1] === 1 ? fromA : fromB;
    assert.deepEqual(got, pick, `segment ${k}`);
    expected.push(...pick);
  }
  assert.deepEqual(rows, expected);
  const h = headOf(out);
  assert.equal(h.durationMs, 800);
  assert.equal(h.sourceSha256, sha256Hex(a));
  assert.equal(h.source2Sha256, sha256Hex(b));
  assert.equal(h.transform, 'splice');
  assert.deepEqual(h.params, { segmentMs: 100 });
  assert.equal(h.seed, 3);
});

test('wr261204-y1.4: two seeds give different splices', () => {
  const a = text(grid(0, 50, 4000, 1), { durationMs: 4000 });
  const b = text(grid(25, 50, 4000, 2), { durationMs: 4000 });
  const spec = (seed) => ({ transform: 'splice', params: { segmentMs: 100 }, seed });
  assert.notDeepEqual(rowsOf(transformTrace(a, spec(1), b)), rowsOf(transformTrace(a, spec(2), b)));
});

test('wr261204-y1.4: splice refuses traces of different direction or rate', () => {
  const a = text(grid(0, 10, 1000, 1), { direction: 'up' });
  const spec = { transform: 'splice', params: { segmentMs: 100 }, seed: 0 };
  const otherDir = text(grid(5, 10, 1000, 2), { direction: 'down' });
  const otherRate = text(grid(5, 10, 1000, 2), { direction: 'up', rateHz: 20 });
  const same = text(grid(5, 10, 1000, 2), { direction: 'up' });
  assert.throws(() => transformTrace(a, spec, otherDir));
  assert.throws(() => transformTrace(a, spec, otherRate));
  assert.doesNotThrow(() => transformTrace(a, spec, same));
});

test('wr261204-y1.4: stall holds the rows inside the window until it ends', () => {
  const src = text([
    [0, 10],
    [100, 10],
    [200, 10],
    [399, 10],
    [400, 10],
    [500, 10],
  ]);
  const out = transformTrace(src, {
    transform: 'stall',
    params: { atMs: 100, holdMs: 300 },
    seed: 4,
  });
  assert.deepEqual(rowsOf(out), [
    [0, 10],
    [100, 310],
    [200, 210],
    [399, 11],
    [400, 10],
    [500, 10],
  ]);
  const h = headOf(out);
  assert.equal(h.transform, 'stall');
  assert.deepEqual(h.params, { atMs: 100, holdMs: 300 });
  assert.equal(h.seed, 4);
  assert.equal(h.sourceSha256, sha256Hex(src));
});

test('wr261204-y1.4: step adds to every delay from its instant on', () => {
  const src = text([
    [0, 10],
    [100, 10],
    [200, 10],
    [300, 10],
  ]);
  const out = transformTrace(src, {
    transform: 'step',
    params: { atMs: 200, deltaMs: 50 },
    seed: 5,
  });
  assert.deepEqual(rowsOf(out), [
    [0, 10],
    [100, 10],
    [200, 60],
    [300, 60],
  ]);
  const h = headOf(out);
  assert.equal(h.transform, 'step');
  assert.deepEqual(h.params, { atMs: 200, deltaMs: 50 });
  assert.equal(h.seed, 5);
  assert.equal(h.sourceSha256, sha256Hex(src));
});

test('wr261204-y1.4: a step that makes a delay negative is refused', () => {
  const src = text([
    [0, 1],
    [200, 10],
  ]);
  const spec = (deltaMs) => ({ transform: 'step', params: { atMs: 200, deltaMs }, seed: 0 });
  assert.throws(() => transformTrace(src, spec(-11)));
  assert.deepEqual(rowsOf(transformTrace(src, spec(-5))), [
    [0, 1],
    [200, 5],
  ]);
});

test('wr261204-y1.4: the same source, transform, parameters and seed give identical bytes', () => {
  const second = text(grid(5, 50, 1000, 2));
  const cases = [
    [{ transform: 'scale', params: { factor: 1.5 }, seed: 9 }],
    [{ transform: 'shift', params: { deltaMs: 4 }, seed: 9 }],
    [{ transform: 'stretch', params: { factor: 2 }, seed: 9 }],
    [{ transform: 'splice', params: { segmentMs: 100 }, seed: 9 }, second],
    [{ transform: 'stall', params: { atMs: 50, holdMs: 200 }, seed: 9 }],
    [{ transform: 'step', params: { atMs: 150, deltaMs: 20 }, seed: 9 }],
  ];
  const src = text(grid(0, 50, 1000, 1));
  for (const [spec, b] of cases) {
    const one = transformTrace(src, spec, b);
    const two = transformTrace(src, spec, b);
    assert.equal(one, two, spec.transform);
    assert.equal(serializeTrace(parseTrace(one)), one, spec.transform);
  }
});

test('wr261204-y1.4: a transform of a converted trace keeps only its own provenance', () => {
  const { up } = convertTrace(RTT(), 'half');
  const out = transformTrace(up, { transform: 'shift', params: { deltaMs: 1 }, seed: 0 });
  const h = headOf(out);
  assert.equal(h.split, undefined);
  assert.equal(h.minRttMs, undefined);
  assert.equal(h.baseMs, 6);
  assert.equal(h.direction, 'up');
  assert.equal(h.sourceSha256, sha256Hex(up));
  assert.equal(h.transform, 'shift');
});

test('wr261204-y1.4: a transform of a transform names only the last step', () => {
  const a = text(grid(0, 50, 1000, 1));
  const b = text(grid(25, 50, 1000, 2));
  const spliced = transformTrace(
    a,
    { transform: 'splice', params: { segmentMs: 100 }, seed: 8 },
    b,
  );
  const out = transformTrace(spliced, { transform: 'scale', params: { factor: 2 }, seed: 1 });
  const h = headOf(out);
  assert.equal(h.source2Sha256, undefined);
  assert.equal(h.sourceSha256, sha256Hex(spliced));
  assert.equal(h.transform, 'scale');
  assert.deepEqual(h.params, { factor: 2 });
  assert.equal(h.seed, 1);
});

test('wr261204-y1.4: malformed transform requests are refused', () => {
  const src = SRC();
  const second = text(grid(5, 50, 1000, 2));
  const bad = [
    ['unknown transform', { transform: 'warp', params: {}, seed: 0 }],
    ['missing param', { transform: 'scale', params: {}, seed: 0 }],
    ['extra param', { transform: 'scale', params: { factor: 2, extra: 1 }, seed: 0 }],
    ['non-finite param', { transform: 'scale', params: { factor: Number.NaN }, seed: 0 }],
    ['fractional seed', { transform: 'scale', params: { factor: 2 }, seed: 1.5 }],
    ['negative seed', { transform: 'scale', params: { factor: 2 }, seed: -1 }],
    ['seed above 2^32-1', { transform: 'scale', params: { factor: 2 }, seed: 4294967296 }],
    ['zero hold', { transform: 'stall', params: { atMs: 100, holdMs: 0 }, seed: 0 }],
  ];
  for (const [why, spec] of bad) assert.throws(() => transformTrace(src, spec), why);
  const scale = { transform: 'scale', params: { factor: 2 }, seed: 4294967295 };
  assert.doesNotThrow(() => transformTrace(src, scale));
  assert.throws(() => transformTrace(src, scale, second), 'second trace for a non-splice');
  const splice = { transform: 'splice', params: { segmentMs: 100 }, seed: 0 };
  assert.throws(() => transformTrace(src, splice), 'splice without a second trace');
});

// ---------- y1.5: the lane ----------

const LANE_TRACE = () =>
  parseTrace(
    text([
      [100, 10],
      [400, 50],
      [700, 30],
    ]),
  );

test('wr261204-y1.5: sampleDelay holds the previous row between rows', () => {
  const tr = LANE_TRACE();
  const cases = [
    [100, 10],
    [250, 10],
    [399.999, 10],
    [400, 50],
    [699, 50],
    [700, 30],
    [999, 30],
  ];
  for (const [ms, d] of cases) assert.equal(sampleDelay(tr, ms), d, `at ${ms}`);
});

test('wr261204-y1.5: sampleDelay wraps at the trace end and before the first row', () => {
  const tr = LANE_TRACE();
  const cases = [
    [0, 30],
    [99.999, 30],
    [1000, 30],
    [1100, 10],
    [1450, 50],
    [3750, 30],
    [-1, 30],
    [-650, 10],
  ];
  for (const [ms, d] of cases) assert.equal(sampleDelay(tr, ms), d, `at ${ms}`);
});

test('wr261204-y1.5: sampleDelay refuses a non-finite instant', () => {
  const tr = LANE_TRACE();
  assert.throws(() => sampleDelay(tr, Number.NaN));
  assert.throws(() => sampleDelay(tr, Number.POSITIVE_INFINITY));
});

/** A fake monotonic clock whose timers fire, in due order, as the test advances it. */
function fakeClock() {
  let t = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => t,
    setTimer: (fn, waitMs) => {
      const id = nextId++;
      timers.set(id, { fn, at: t + waitMs });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    set: (to) => {
      t = to;
    },
    advance(to) {
      for (;;) {
        let due = null;
        for (const [id, tm] of timers) {
          if (tm.at <= to && (due === null || tm.at < due[1].at)) due = [id, tm];
        }
        if (due === null) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].fn();
      }
      t = to;
    },
    pending: () => timers.size,
  };
}

const lane = (clock, startMs, offsetMs = 0) =>
  createLane({
    trace: LANE_TRACE(),
    startMs,
    offsetMs,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

test('wr261204-y1.5: a send takes its delay from the time since the lane start', () => {
  const clock = fakeClock();
  const l = lane(clock, 1000);
  clock.set(1150);
  assert.equal(
    l.send(() => {}),
    1160,
  );
  clock.set(1399.5);
  assert.equal(
    l.send(() => {}),
    1409.5,
  );
  clock.set(1450);
  assert.equal(
    l.send(() => {}),
    1500,
  );
});

test('wr261204-y1.5: the lane wraps past the trace end and before the first row', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  clock.set(1150);
  assert.equal(
    l.send(() => {}),
    1160,
  );
  clock.set(2050);
  assert.equal(
    l.send(() => {}),
    2080,
  );
});

test('wr261204-y1.5: sends at one instant share one delay, never by count', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  clock.set(150);
  for (let i = 0; i < 5; i += 1)
    assert.equal(
      l.send(() => {}),
      160,
      `send ${i}`,
    );
  clock.set(450);
  assert.equal(
    l.send(() => {}),
    500,
  );
});

test('wr261204-y1.5: a message is delivered at its deliverAt and not before', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  const got = [];
  clock.set(150);
  l.send(() => got.push('a'));
  clock.advance(159.999);
  assert.deepEqual(got, []);
  clock.advance(160);
  assert.deepEqual(got, ['a']);
});

test('wr261204-y1.5: a short delay never passes a long one ahead of it', () => {
  const clock = fakeClock();
  const l = createLane({
    trace: parseTrace(
      text([
        [0, 300],
        [100, 10],
      ]),
    ),
    startMs: 0,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const got = [];
  clock.set(50);
  const first = l.send(() => got.push('a'));
  clock.set(120);
  const second = l.send(() => got.push('b'));
  assert.equal(first, 350);
  assert.equal(second, first);
  clock.advance(349);
  assert.deepEqual(got, []);
  clock.advance(350);
  assert.deepEqual(got, ['a', 'b']);
});

test('wr261204-y1.5: the trace offset shifts which row is sampled', () => {
  const at = (offsetMs, nowMs) => {
    const clock = fakeClock();
    const l = lane(clock, 0, offsetMs);
    clock.set(nowMs);
    return l.send(() => {});
  };
  assert.equal(at(0, 0), 30);
  assert.equal(at(400, 0), 50);
  assert.equal(at(650, 100), 130);
});

test('wr261204-y1.5: close stops delivery and refuses later sends', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  const got = [];
  clock.set(150);
  l.send(() => got.push('a'));
  l.close();
  assert.equal(clock.pending(), 0);
  clock.advance(1000);
  assert.deepEqual(got, []);
  assert.throws(() => l.send(() => got.push('b')));
});

// ---------- y1.6: the committed-file check ----------

const has = (problems, kind) => problems.some((p) => p.startsWith(`${kind}: `));
const GOOD_ROWS = [
  [0, 5],
  [100, 15],
];
const withHeader = (h) => ({ header: h, rows: GOOD_ROWS });
const BAD = () => {
  const missing = header();
  delete missing.network;
  return [
    ['bad-unknown-key.json', 'unknown key', withHeader(header({ endpoint: 'x' }))],
    ['bad-missing-key.json', 'missing key', withHeader(missing)],
    ['bad-type.json', 'type', withHeader(header({ rateHz: '10' }))],
    ['bad-ipv4.json', 'ipv4', withHeader(header({ label: 'wifi-10.0.0.1' }))],
    ['bad-ipv6.json', 'ipv6', withHeader(header({ label: 'fe80::1' }))],
    ['bad-host.json', 'host', withHeader(header({ label: 'api.example.com' }))],
    ['sub/bad-url.json', 'url', withHeader(header({ label: 'https://x.example/' }))],
    ['bad-datetime.json', 'datetime', withHeader(header({ label: '2026-12-06T10:00:00Z' }))],
  ];
};

test('wr261204-y1.6: every committed trace passes the check', () => {
  assert.equal(PROFILES_DIR, resolve(import.meta.dirname, '..', 'client', 'e2e', 'net-profiles'));
  for (const { file, problems } of checkProfilesDir(PROFILES_DIR)) {
    assert.deepEqual(problems, [], file);
  }
});

test('wr261204-y1.6: a missing directory holds no files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  assert.deepEqual(checkProfilesDir(join(dir, 'absent')), []);
});

test('wr261204-y1.6: planted bad files fail by kind beside a good one that passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'good.json'), serializeTrace(withHeader(header())));
  for (const [name, , value] of BAD()) {
    writeFileSync(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
  }
  const report = checkProfilesDir(dir);
  assert.equal(report.length, BAD().length + 1);
  const byFile = new Map(report.map((e) => [e.file, e.problems]));
  assert.deepEqual(byFile.get('good.json'), []);
  for (const [name, kind] of BAD()) {
    const problems = byFile.get(name);
    assert.ok(problems, `no entry for ${name}`);
    assert.ok(has(problems, kind), `${name}: ${JSON.stringify(problems)}`);
  }
});

test('wr261204-y1.6: traceProblems flags each bad header by kind', () => {
  for (const [name, kind, value] of BAD()) {
    const problems = traceProblems(value);
    assert.ok(has(problems, kind), `${name}: ${JSON.stringify(problems)}`);
  }
});

test('wr261204-y1.6: more label and value shapes are flagged by kind', () => {
  const cases = [
    ['host', header({ label: 'localhost' })],
    ['type', header({ network: 'cable' })],
    ['datetime', header({ label: 'night-23:45' })],
  ];
  for (const [kind, h] of cases) {
    const problems = traceProblems(withHeader(h));
    assert.ok(has(problems, kind), `${kind}: ${JSON.stringify(problems)}`);
  }
});

test('wr261204-y1.6: a clean label and typed header pass', () => {
  for (const label of ['fixture-a', 'wsl-overseas-night', 'wifi-near-peak-2']) {
    assert.deepEqual(traceProblems(withHeader(header({ label }))), [], label);
  }
  const full = header({ network: 'wifi', side: 'wsl', route: 'overseas', speedIdleMs: 12.5 });
  assert.deepEqual(traceProblems(withHeader(full)), []);
});

// ---------- regressions ----------

test('wr261204-y1.5: a deliver that throws leaves the rest queued, delivered in order', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  const got = [];
  clock.set(150);
  const at = l.send(() => {
    throw new Error('deliver failed');
  });
  assert.equal(
    l.send(() => got.push('b')),
    at,
  );
  assert.equal(
    l.send(() => got.push('c')),
    at,
  );
  assert.throws(() => clock.advance(at), /deliver failed/);
  assert.deepEqual(got, []);
  assert.ok(clock.pending() > 0, 'no timer left armed after a deliver threw');
  clock.advance(at);
  assert.deepEqual(got, ['b', 'c']);
});

test('wr261204-y1.5: createLane refuses an invalid trace', () => {
  const clock = fakeClock();
  const opts = (trace) => ({
    trace,
    startMs: 0,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  assert.throws(() => createLane(opts({ header: { durationMs: 1000 }, rows: [[0, 0]] })));
  assert.doesNotThrow(() => createLane(opts(LANE_TRACE())));
});

test('wr261204-y1.4: splice refuses a segment shorter than one send period', () => {
  const a = text(grid(0, 10, 1000, 1));
  const b = text(grid(5, 10, 1000, 2));
  const spec = (segmentMs) => ({ transform: 'splice', params: { segmentMs }, seed: 0 });
  assert.throws(() => transformTrace(a, spec(99.999), b));
  assert.doesNotThrow(() => transformTrace(a, spec(100), b));
});

test('wr261204-y1.4: splice keeps the base only when both traces share it', () => {
  const spec = { transform: 'splice', params: { segmentMs: 100 }, seed: 0 };
  const a = text(grid(0, 10, 1000, 1), { baseMs: 1 });
  const differ = text(grid(5, 10, 1000, 2), { baseMs: 2 });
  const same = text(grid(5, 10, 1000, 2), { baseMs: 1 });
  assert.equal(headOf(transformTrace(a, spec, differ)).baseMs, undefined);
  assert.equal(headOf(transformTrace(a, spec, same)).baseMs, 1);
});

test('wr261204-y1.4: step refuses an instant outside the trace', () => {
  const spec = (atMs) => ({ transform: 'step', params: { atMs, deltaMs: 1 }, seed: 0 });
  assert.throws(() => transformTrace(SRC(), spec(-1)));
  assert.throws(() => transformTrace(SRC(), spec(1000)));
  assert.doesNotThrow(() => transformTrace(SRC(), spec(0)));
  assert.doesNotThrow(() => transformTrace(SRC(), spec(999)));
});

/** Writes `files` (relative path to text) into a fresh directory and returns its report. */
function checkFiles(files) {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  for (const [rel, body] of Object.entries(files)) {
    const parts = rel.split('/');
    if (parts.length > 1) mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...parts), body);
  }
  return new Map(checkProfilesDir(dir).map((e) => [e.file, e.problems]));
}
const GOOD_TEXT = () => serializeTrace(withHeader(header()));

test('wr261204-y1.6: a host or address in a file or directory name is flagged', () => {
  const names = ['api.example.com.json', '10-0-0-1.rtt.json', 'my.host.example/fixture-a.json'];
  const report = checkFiles(Object.fromEntries(names.map((n) => [n, GOOD_TEXT()])));
  for (const name of names) {
    const problems = report.get(name);
    assert.ok(problems, `no entry for ${name}`);
    assert.ok(has(problems, 'file name'), `${name}: ${JSON.stringify(problems)}`);
  }
});

test('wr261204-y1.6: label-like file names with direction or transform tags pass', () => {
  const names = [
    'd1-wifi-peak-near-wsl.rtt.json',
    'd1-wifi-peak-near-wsl.down.stall-7.json',
    'recorded/fixture-a.json',
  ];
  const report = checkFiles(Object.fromEntries(names.map((n) => [n, GOOD_TEXT()])));
  assert.equal(report.size, names.length);
  for (const name of names) assert.deepEqual(report.get(name), [], name);
});

test('wr261204-y1.6: a file that is not .json is not a trace', () => {
  const report = checkFiles({ 'README.md': 'notes\n', 'fixture-a.json': GOOD_TEXT() });
  const problems = report.get('README.md');
  assert.ok(has(problems, 'not a trace'), JSON.stringify(problems));
  assert.deepEqual(report.get('fixture-a.json'), []);
});

test('wr261204-y1.6: a valid trace not in the canonical form is flagged', () => {
  const report = checkFiles({
    'fixture-a.json': JSON.stringify(withHeader(header())),
    'fixture-b.json': GOOD_TEXT(),
  });
  const problems = report.get('fixture-a.json');
  assert.ok(has(problems, 'canonical'), JSON.stringify(problems));
  assert.deepEqual(report.get('fixture-b.json'), []);
});

// ---------- y3.1: per-walk replay, seeded generators and the committed profiles ----------

const ignore = () => {};

test('wr261204-y3.1: walkOffsetMs is (k x W) mod D and wraps at the trace end', () => {
  const cases = [
    [0, 0],
    [1, 7000],
    [17, 119000],
    [18, 6000],
    [119, 113000],
    [120, 0],
    [121, 7000],
  ];
  for (const [k, want] of cases) assert.equal(walkOffsetMs(k, 7000, 120000), want, `walk ${k}`);
});

test('wr261204-y3.1: walkOffsetMs refuses a bad walk, window or duration', () => {
  const bad = [
    [-1, 7000, 120000],
    [1.5, 7000, 120000],
    [Number.NaN, 7000, 120000],
    [Number.POSITIVE_INFINITY, 7000, 120000],
    ['1', 7000, 120000],
    [1, 0, 120000],
    [1, -7000, 120000],
    [1, Number.NaN, 120000],
    [1, Number.POSITIVE_INFINITY, 120000],
    [1, 7000, 0],
    [1, 7000, -1],
    [1, 7000, Number.POSITIVE_INFINITY],
  ];
  for (const args of bad) assert.throws(() => walkOffsetMs(...args), JSON.stringify(args));
  assert.equal(walkOffsetMs(0, 7000, 120000), 0);
});

test('wr261204-y3.1: pendingUntil is the last send delivery time, -Infinity before any', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  assert.equal(l.pendingUntil(), Number.NEGATIVE_INFINITY);
  clock.set(150);
  l.send(ignore);
  assert.equal(l.pendingUntil(), 160);
  clock.advance(500);
  assert.equal(l.pendingUntil(), 160);
});

test('wr261204-y3.1: lane restart reads the trace from the new offset at the new start', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  clock.advance(200);
  l.restart(200, 400);
  assert.equal(l.send(ignore), 250);
  clock.advance(500);
  assert.equal(l.send(ignore), 530);
  clock.advance(600);
  l.restart(600, 950);
  assert.equal(l.send(ignore), 630);
  clock.advance(800);
  assert.equal(l.send(ignore), 810);
});

test('wr261204-y3.1: a restart keeps queued delivery times and the in-order rule', () => {
  const clock = fakeClock();
  const l = createLane({
    trace: parseTrace(
      text([
        [0, 300],
        [100, 10],
      ]),
    ),
    startMs: 0,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const got = [];
  clock.set(50);
  assert.equal(
    l.send(() => got.push(['a', clock.now()])),
    350,
  );
  clock.set(60);
  l.restart(60, 100);
  assert.equal(
    l.send(() => got.push(['b', clock.now()])),
    350,
  );
  assert.equal(l.pendingUntil(), 350);
  clock.advance(349);
  assert.deepEqual(got, []);
  clock.advance(350);
  assert.deepEqual(got, [
    ['a', 350],
    ['b', 350],
  ]);
});

test('wr261204-y3.1: lane restart refuses non-finite arguments', () => {
  const clock = fakeClock();
  const l = lane(clock, 0);
  assert.throws(() => l.restart(Number.NaN, 0));
  assert.throws(() => l.restart(Number.POSITIVE_INFINITY, 0));
  assert.throws(() => l.restart(0, Number.POSITIVE_INFINITY));
  assert.throws(() => l.restart(0, Number.NaN));
  assert.doesNotThrow(() => l.restart(0, 0));
});

/** A one-way fixture trace of `durationMs` with the given rows. */
const oneWayTrace = (direction, durationMs, rows) =>
  parseTrace(text(rows, { direction, durationMs, label: `link-${direction}` }));
const LINK_UP = () =>
  oneWayTrace('up', 1000, [
    [0, 10],
    [300, 40],
    [600, 20],
  ]);
const LINK_DOWN = () =>
  oneWayTrace('down', 700, [
    [0, 5],
    [200, 25],
    [500, 15],
  ]);
/** An uplink whose first 100 ms hold every message 300 ms. */
const LINK_HOLD_UP = () =>
  oneWayTrace('up', 1000, [
    [0, 300],
    [100, 10],
  ]);

/** A profile link over fixture traces with a 400 ms walk window, on the fake clock. */
const profileLink = (clock, up = LINK_UP(), down = LINK_DOWN(), windowMs = 400) =>
  createProfileLink({
    profile: { windowMs, up, down },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

/** Sends one message on every lane of `pairs` now; returns each lane's delay once delivered. */
function laneDelays(clock, pairs) {
  const sentAt = clock.now();
  const out = pairs.map(() => ({ up: null, down: null }));
  for (const [i, pair] of pairs.entries()) {
    for (const dir of ['up', 'down']) {
      pair[dir].send(() => {
        out[i][dir] = clock.now() - sentAt;
      });
    }
  }
  clock.advance(sentAt + 50);
  return out;
}

/** [ms after walk 3's start, up delay, down delay] on the fixture link: offsets 200 and 500. */
const WALK3 = [
  [0, 10, 15],
  [60, 10, 15],
  [150, 40, 15],
  [320, 40, 5],
  [450, 20, 25],
  [610, 20, 25],
  [850, 10, 15],
];

test('wr261204-y3.1: before any walk the lanes read from trace time 0 at the link creation', () => {
  const clock = fakeClock();
  clock.advance(1000);
  const link = profileLink(clock);
  const pair = link.lanes();
  clock.advance(1350);
  assert.deepEqual(laneDelays(clock, [pair]), [{ up: 40, down: 25 }]);
  clock.advance(2250);
  assert.deepEqual(laneDelays(clock, [pair]), [{ up: 10, down: 15 }]);
});

test('wr261204-y3.1: startWalk restarts both pages at one instant from each trace offset', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const pages = [link.lanes(), link.lanes()];
  clock.advance(5000);
  link.startWalk(3);
  for (const [x, up, down] of WALK3) {
    clock.advance(5000 + x);
    assert.deepEqual(
      laneDelays(clock, pages),
      [
        { up, down },
        { up, down },
      ],
      `at +${x} ms`,
    );
  }
});

test('wr261204-y3.1: startWalk reports the walk, its instant, each lane offset and no carry', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  link.lanes();
  clock.advance(5000);
  assert.deepEqual(link.startWalk(3), {
    k: 3,
    atMs: 5000,
    upOffsetMs: 200,
    downOffsetMs: 500,
    carriedMs: 0,
  });
});

test('wr261204-y3.1: with W 7000 each lane offset is (k x W) mod its own duration', () => {
  const clock = fakeClock();
  const flat = (direction, durationMs) => oneWayTrace(direction, durationMs, [[0, 10]]);
  const link = profileLink(clock, flat('up', 120000), flat('down', 90000), 7000);
  link.lanes();
  const w18 = link.startWalk(18);
  assert.equal(w18.upOffsetMs, 6000);
  assert.equal(w18.downOffsetMs, 36000);
  const w120 = link.startWalk(120);
  assert.equal(w120.upOffsetMs, 0);
  assert.equal(w120.downOffsetMs, 30000);
});

/** One run on a fresh link: `before` drives earlier traffic and walks; returns walk 3's delays. */
function walk3Delays(before, walkAtMs) {
  const clock = fakeClock();
  const link = profileLink(clock);
  const pages = [link.lanes(), link.lanes()];
  before(clock, link, pages);
  clock.advance(walkAtMs);
  assert.equal(link.startWalk(3).carriedMs, 0);
  const out = [];
  for (const [x] of WALK3) {
    clock.advance(walkAtMs + x);
    out.push(laneDelays(clock, pages));
  }
  return out;
}

test('wr261204-y3.1: walk k of two variants with different earlier traffic meets one set of delays', () => {
  const first = walk3Delays((clock, link, [p, q]) => {
    clock.advance(30);
    p.up.send(ignore);
    q.down.send(ignore);
    clock.advance(100);
    link.startWalk(0);
    clock.advance(420);
    p.up.send(ignore);
    p.down.send(ignore);
    q.up.send(ignore);
    clock.advance(3000);
    link.startWalk(1);
    clock.advance(3333);
    q.up.send(ignore);
    q.down.send(ignore);
    clock.advance(6000);
    link.startWalk(2);
    clock.advance(6100);
    p.up.send(ignore);
    q.down.send(ignore);
    p.down.send(ignore);
  }, 9000);
  const second = walk3Delays((clock, link, [p, q]) => {
    clock.advance(777);
    q.up.send(ignore);
    q.up.send(ignore);
    p.down.send(ignore);
    clock.advance(1500);
    link.startWalk(0, 1200);
    clock.advance(1555);
    p.up.send(ignore);
    clock.advance(4500);
    link.startWalk(2, 4400);
    clock.advance(4610);
    q.down.send(ignore);
    p.up.send(ignore);
    clock.advance(8000);
    q.up.send(ignore);
  }, 11000);
  const want = WALK3.map(([x]) => {
    const one = {
      up: sampleDelay(LINK_UP(), 3 * 400 + x),
      down: sampleDelay(LINK_DOWN(), 3 * 400 + x),
    };
    return [one, { ...one }];
  });
  assert.deepEqual(first, want);
  assert.deepEqual(second, want);
});

test('wr261204-y3.1: a pair handed out after startWalk reads that walk like the earlier pairs', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const early = link.lanes();
  clock.advance(2000);
  link.startWalk(3);
  clock.advance(2150);
  const late = link.lanes();
  assert.deepEqual(laneDelays(clock, [early, late]), [
    { up: 40, down: 15 },
    { up: 40, down: 15 },
  ]);
  clock.advance(2320);
  assert.deepEqual(laneDelays(clock, [early, late]), [
    { up: 40, down: 5 },
    { up: 40, down: 5 },
  ]);
});

test('wr261204-y3.1: startWalk refuses a future instant and a bad walk number', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  link.lanes();
  clock.advance(1000);
  assert.throws(() => link.startWalk(1, 1001));
  for (const k of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
    assert.throws(() => link.startWalk(k), String(k));
  }
  assert.equal(link.startWalk(0).atMs, 1000);
  clock.advance(1100);
  assert.equal(link.startWalk(1, 1100).atMs, 1100);
  clock.advance(1200);
  assert.equal(link.startWalk(2, 1150).atMs, 1150);
});

test('wr261204-y3.1: carriedMs is the largest overhang of a queued message past the walk start', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const [p, q] = [link.lanes(), link.lanes()];
  clock.advance(350);
  p.up.send(ignore);
  q.down.send(ignore);
  clock.advance(370);
  assert.equal(link.startWalk(1).carriedMs, 20);
});

test('wr261204-y3.1: carriedMs is measured from atMs, not from now', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const p = link.lanes();
  clock.advance(350);
  p.up.send(ignore);
  clock.advance(370);
  assert.equal(link.startWalk(1, 360).carriedMs, 30);
});

test('wr261204-y3.1: carriedMs is 0 when every lane is drained by the walk start', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const p = link.lanes();
  clock.advance(350);
  p.up.send(ignore);
  p.down.send(ignore);
  clock.advance(390);
  assert.equal(link.startWalk(1).carriedMs, 0);
  clock.advance(1000);
  assert.equal(link.startWalk(2).carriedMs, 0);
});

test('wr261204-y3.1: a message sent after a walk start is never delivered before an earlier one', () => {
  const clock = fakeClock();
  const link = profileLink(clock, LINK_HOLD_UP());
  const p = link.lanes();
  const got = [];
  clock.advance(50);
  p.up.send(() => got.push(['a', clock.now()]));
  clock.advance(60);
  assert.equal(link.startWalk(1).carriedMs, 290);
  p.up.send(() => got.push(['b', clock.now()]));
  clock.advance(349);
  assert.deepEqual(got, []);
  clock.advance(400);
  p.up.send(() => got.push(['c', clock.now()]));
  clock.advance(1000);
  assert.deepEqual(got, [
    ['a', 350],
    ['b', 350],
    ['c', 410],
  ]);
});

test('wr261204-y3.1: closing the link closes every lane handed out', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  const pages = [link.lanes(), link.lanes()];
  const got = [];
  clock.advance(350);
  for (const pair of pages) {
    pair.up.send(() => got.push('up'));
    pair.down.send(() => got.push('down'));
  }
  link.close();
  assert.equal(clock.pending(), 0);
  clock.advance(5000);
  assert.deepEqual(got, []);
  for (const pair of pages) {
    assert.throws(() => pair.up.send(ignore));
    assert.throws(() => pair.down.send(ignore));
  }
});

// The Playwright shell, driven with a fake page and fake socket sides.

const loadLinkShell = () => import('../client/e2e/netProfiles.ts');

/** A fake Playwright page that records each routeWebSocket call. */
function fakeRoutePage() {
  const routes = [];
  return {
    routes,
    routeWebSocket: async (url, handler) => {
      routes.push({ url, handler });
    },
  };
}

/** A fake routed socket side: records sends and closes, and replays message and close events. */
function fakeSocketSide(clock) {
  const messageFns = [];
  const closeFns = [];
  const side = {
    sent: [],
    closed: [],
    onMessage: (fn) => {
      messageFns.push(fn);
    },
    onClose: (fn) => {
      closeFns.push(fn);
    },
    send: (m) => {
      side.sent.push([m, clock.now()]);
    },
    close: (opts) => {
      side.closed.push(opts);
    },
    emit: (m) => {
      for (const fn of messageFns) fn(m);
    },
    emitClose: (code, reason) => {
      for (const fn of closeFns) fn(code, reason);
    },
  };
  return side;
}

/** Opens one routed socket on `page`: the page side `ws` and the server side it connects to. */
async function openRouted(page, clock) {
  const server = fakeSocketSide(clock);
  const ws = fakeSocketSide(clock);
  ws.connects = 0;
  ws.connectToServer = () => {
    ws.connects += 1;
    return server;
  };
  await page.routes[0].handler(ws);
  return { ws, server };
}

test('wr261204-y3.1: routeThroughLink takes one lane pair per page and one route', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const link = profileLink(clock);
  let calls = 0;
  const counted = {
    lanes: () => {
      calls += 1;
      return link.lanes();
    },
  };
  const page = fakeRoutePage();
  await routeThroughLink(page, counted);
  assert.equal(calls, 1);
  const a = await openRouted(page, clock);
  const b = await openRouted(page, clock);
  assert.equal(calls, 1);
  assert.equal(page.routes.length, 1);
  assert.equal(a.ws.connects, 1);
  assert.equal(b.ws.connects, 1);
  await routeThroughLink(fakeRoutePage(), counted);
  assert.equal(calls, 2);
});

test('wr261204-y3.1: routeThroughLink passes its url to routeWebSocket, default matching all', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const link = profileLink(fakeClock());
  const byDefault = fakeRoutePage();
  await routeThroughLink(byDefault, link);
  const url = byDefault.routes[0].url;
  assert.ok(url instanceof RegExp);
  assert.ok(url.test('ws://127.0.0.1:3000/v1/database/realm/subscribe'));
  assert.ok(url.test(''));
  const named = fakeRoutePage();
  await routeThroughLink(named, link, 'ws://127.0.0.1:3000/v1/**');
  assert.equal(named.routes[0].url, 'ws://127.0.0.1:3000/v1/**');
  const pattern = /subscribe/;
  const matched = fakeRoutePage();
  await routeThroughLink(matched, link, pattern);
  assert.equal(matched.routes[0].url, pattern);
});

test('wr261204-y3.1: a page message reaches the server after the up trace delay', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  await routeThroughLink(page, profileLink(clock));
  const { ws, server } = await openRouted(page, clock);
  clock.advance(350);
  ws.emit('hello');
  clock.advance(389);
  assert.deepEqual(server.sent, []);
  clock.advance(390);
  assert.deepEqual(server.sent, [['hello', 390]]);
  assert.deepEqual(ws.sent, []);
});

test('wr261204-y3.1: a server message reaches the page after the down trace delay', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  await routeThroughLink(page, profileLink(clock));
  const { ws, server } = await openRouted(page, clock);
  clock.advance(350);
  server.emit('world');
  clock.advance(374);
  assert.deepEqual(ws.sent, []);
  clock.advance(375);
  assert.deepEqual(ws.sent, [['world', 375]]);
  assert.deepEqual(server.sent, []);
});

test('wr261204-y3.1: routed messages keep their order through the lane', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  await routeThroughLink(page, profileLink(clock, LINK_HOLD_UP()));
  const { ws, server } = await openRouted(page, clock);
  clock.advance(50);
  ws.emit('a');
  clock.advance(120);
  ws.emit('b');
  clock.advance(349);
  assert.deepEqual(server.sent, []);
  clock.advance(350);
  assert.deepEqual(server.sent, [
    ['a', 350],
    ['b', 350],
  ]);
});

test('wr261204-y3.1: after startWalk a routed socket meets walk k delays', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const link = profileLink(clock);
  const page = fakeRoutePage();
  await routeThroughLink(page, link);
  const { ws, server } = await openRouted(page, clock);
  clock.advance(5000);
  link.startWalk(3);
  clock.advance(5150);
  ws.emit('m');
  server.emit('n');
  clock.advance(5200);
  assert.deepEqual(server.sent, [['m', 5190]]);
  assert.deepEqual(ws.sent, [['n', 5165]]);
});

test('wr261204-y3.1: a page close closes the server side and drops that socket only', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  await routeThroughLink(page, profileLink(clock));
  const one = await openRouted(page, clock);
  const two = await openRouted(page, clock);
  clock.advance(350);
  one.ws.emit('queued-up');
  one.server.emit('queued-down');
  two.ws.emit('other-up');
  two.server.emit('other-down');
  clock.advance(360);
  one.ws.emitClose(1000, 'bye');
  assert.deepEqual(one.server.closed, [{ code: 1000, reason: 'bye' }]);
  one.server.emit('after-close');
  clock.advance(2000);
  assert.deepEqual(one.server.sent, []);
  assert.deepEqual(one.ws.sent, []);
  assert.deepEqual(two.server.sent, [['other-up', 390]]);
  assert.deepEqual(two.ws.sent, [['other-down', 375]]);
});

test('wr261204-y3.1: a server close closes the page side and drops that socket only', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  await routeThroughLink(page, profileLink(clock));
  const one = await openRouted(page, clock);
  const two = await openRouted(page, clock);
  clock.advance(350);
  one.ws.emit('queued-up');
  one.server.emit('queued-down');
  two.ws.emit('other-up');
  two.server.emit('other-down');
  clock.advance(360);
  one.server.emitClose(4000, 'gone');
  assert.deepEqual(one.ws.closed, [{ code: 4000, reason: 'gone' }]);
  one.ws.emit('after-close');
  clock.advance(2000);
  assert.deepEqual(one.server.sent, []);
  assert.deepEqual(one.ws.sent, []);
  assert.deepEqual(two.server.sent, [['other-up', 390]]);
  assert.deepEqual(two.ws.sent, [['other-down', 375]]);
});

// Seeded generators.

/** The committed parameters of each synthetic profile. */
const HEAVY_TAIL_PARAMS = {
  baseMs: 40,
  jitterMs: 10,
  spikeProb: 0.04,
  tailScaleMs: 20,
  tailAlpha: 1,
  capMs: 400,
};
const BURSTY_PARAMS = { goodMs: 30, badMs: 150, jitterMs: 15, meanGoodMs: 6000, meanBadMs: 2000 };
const RAMP_PARAMS = {
  baseMs: 30,
  peakMs: 180,
  restMs: 4000,
  riseMs: 3000,
  fallMs: 3000,
  jitterMs: 10,
};
const LOSS_STALL_PARAMS = {
  baseMs: 40,
  jitterMs: 8,
  minHoldMs: 200,
  maxHoldMs: 400,
  meanGapMs: 5000,
};
const HELD_DOWN_PARAMS = { baseMs: 40, jitterMs: 8 };
const STEP_PARAMS = { baseMs: 30, jitterMs: 10, atMs: 60000, deltaMs: 90 };

/** A generator spec over the committed duration and rate unless `over` says otherwise. */
const genSpec = (generator, params, seed, over = {}) => ({
  generator,
  params: { ...params },
  seed,
  label: 'gen-fixture',
  direction: 'up',
  durationMs: 120000,
  rateHz: 20,
  ...over,
});
const genRows = (generator, params, seed, over) =>
  rowsOf(generateTrace(genSpec(generator, params, seed, over)));

/** Valid parameters per generator for a 1000 ms trace at 20 Hz (a 50 ms period). */
const VALID_GEN_PARAMS = {
  steady: { baseMs: 40, jitterMs: 8 },
  'heavy-tail': HEAVY_TAIL_PARAMS,
  bursty: BURSTY_PARAMS,
  ramp: RAMP_PARAMS,
  'loss-stall': { baseMs: 40, jitterMs: 8, minHoldMs: 200, maxHoldMs: 400, meanGapMs: 300 },
  step: { baseMs: 30, jitterMs: 10, atMs: 500, deltaMs: 90 },
};
const shortSpec = (generator, over = {}, specOver = {}) =>
  genSpec(generator, { ...VALID_GEN_PARAMS[generator], ...over }, 7, {
    durationMs: 1000,
    ...specOver,
  });

/** mulberry32, the generators' seeded uniform stream. */
function mulberryStream(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const toMicro = (x) => Math.round(x * 1000) / 1000 + 0;

test('wr261204-y3.1: a generated header is the synthetic label set plus generator, params, seed', () => {
  const out = generateTrace({
    generator: 'steady',
    params: { baseMs: 40, jitterMs: 8 },
    seed: 7,
    label: 'gen-fixture',
    direction: 'down',
    durationMs: 120000,
    rateHz: 20,
  });
  const want = {
    format: 1,
    label: 'gen-fixture',
    network: 'synthetic',
    side: 'none',
    timeOfDay: 'none',
    route: 'none',
    mode: 'synthetic',
    direction: 'down',
    linkLoad: 'idle',
    rateHz: 20,
    durationMs: 120000,
    toolVersion: 1,
    cpuBusyPct: 0,
    skipped: 0,
    reconnects: 0,
    generator: 'steady',
    params: { baseMs: 40, jitterMs: 8 },
    seed: 7,
  };
  const h = headOf(out);
  assert.deepEqual(h, want);
  assert.deepEqual(Object.keys(h), Object.keys(want));
  assert.equal(serializeTrace(parseTrace(out)), out);
});

test('wr261204-y3.1: each generator gives the same bytes for the same spec, other rows for another seed', () => {
  for (const generator of Object.keys(VALID_GEN_PARAMS)) {
    const spec = shortSpec(generator, {}, { durationMs: 2000 });
    assert.equal(
      generateTrace(spec),
      generateTrace({ ...spec, params: { ...spec.params } }),
      generator,
    );
    assert.notDeepEqual(
      rowsOf(generateTrace(spec)),
      rowsOf(generateTrace({ ...spec, seed: 8 })),
      generator,
    );
  }
});

test('wr261204-y3.1: each generator writes one row per send period, every instant before the end', () => {
  const grids = [
    [1000, 20, 50, 20],
    [1001, 20, 50, 21],
    [1000, 8, 125, 8],
    [1000, 16, 62.5, 16],
    [120000, 20, 50, 2400],
  ];
  for (const generator of Object.keys(VALID_GEN_PARAMS)) {
    for (const [durationMs, rateHz, period, count] of grids) {
      const out = generateTrace(shortSpec(generator, {}, { durationMs, rateHz }));
      const times = rowsOf(out).map(([t]) => t);
      const want = Array.from({ length: count }, (_, i) => i * period);
      assert.deepEqual(times, want, `${generator} ${durationMs} ms at ${rateHz} Hz`);
      assert.equal(headOf(out).durationMs, durationMs);
      assert.equal(headOf(out).rateHz, rateHz);
    }
  }
});

test('wr261204-y3.1: steady adds one mulberry32 jitter draw per sample from its seed', () => {
  const next = mulberryStream(1204031);
  const want = Array.from({ length: 20 }, (_, i) => [i * 50, toMicro(40 + 8 * next())]);
  const rows = genRows('steady', { baseMs: 40, jitterMs: 8 }, 1204031, { durationMs: 1000 });
  assert.deepEqual(rows, want);
});

test('wr261204-y3.1: with its shape switched off each generator draws the steady jitter', () => {
  const over = { durationMs: 10000 };
  const steady = genRows('steady', { baseMs: 40, jitterMs: 10 }, 99, over);
  const exact = [
    [
      'heavy-tail',
      { baseMs: 40, jitterMs: 10, spikeProb: 0, tailScaleMs: 20, tailAlpha: 1, capMs: 400 },
    ],
    ['bursty', { goodMs: 40, badMs: 40, jitterMs: 10, meanGoodMs: 50, meanBadMs: 50 }],
    [
      'loss-stall',
      { baseMs: 40, jitterMs: 10, minHoldMs: 200, maxHoldMs: 400, meanGapMs: 1000000 },
    ],
    ['step', { baseMs: 40, jitterMs: 10, atMs: 0, deltaMs: 0 }],
  ];
  for (const [generator, params] of exact) {
    assert.deepEqual(genRows(generator, params, 99, over), steady, generator);
  }
  const flatRamp = {
    baseMs: 40,
    peakMs: 40,
    restMs: 1000,
    riseMs: 1000,
    fallMs: 1000,
    jitterMs: 10,
  };
  const ramp = genRows('ramp', flatRamp, 99, over);
  assert.equal(ramp.length, steady.length);
  for (const [i, [t, d]] of ramp.entries()) {
    assert.equal(t, steady[i][0]);
    assert.ok(Math.abs(d - steady[i][1]) <= 0.001 + 1e-9, `ramp at ${t}: ${d} vs ${steady[i][1]}`);
  }
});

test('wr261204-y3.1: heavy-tail keeps most delays near base and spikes within its tail and cap', () => {
  const rows = genRows('heavy-tail', HEAVY_TAIL_PARAMS, 1204000);
  let near = 0;
  let large = 0;
  for (const [t, d] of rows) {
    assert.ok(d >= 40 && d <= 450, `${d} at ${t}`);
    assert.ok(d <= 50 || d >= 60, `${d} at ${t} is neither near base nor a spike`);
    if (d <= 50) near += 1;
    if (d >= 140) large += 1;
  }
  assert.ok(near / rows.length >= 0.9, `${near} of ${rows.length} near base`);
  assert.ok(near < rows.length, 'no spike');
  assert.ok(large >= 1, 'no large spike');
});

test('wr261204-y3.1: heavy-tail spikes span tailScaleMs to capMs for both tail shapes', () => {
  for (const tailAlpha of [1, 2]) {
    const always = { ...HEAVY_TAIL_PARAMS, spikeProb: 1, tailAlpha };
    for (const [t, d] of genRows('heavy-tail', always, 1204001)) {
      assert.ok(d >= 60 && d <= 450, `alpha ${tailAlpha}: ${d} at ${t}`);
    }
    const capped = { ...always, capMs: 20 };
    for (const [t, d] of genRows('heavy-tail', capped, 1204001)) {
      assert.ok(d >= 60 && d <= 70, `alpha ${tailAlpha} capped: ${d} at ${t}`);
    }
    const rare = genRows('heavy-tail', { ...HEAVY_TAIL_PARAMS, tailAlpha }, 1204002);
    for (const [t, d] of rare) assert.ok(d <= 50 || (d >= 60 && d <= 450), `${d} at ${t}`);
    assert.ok(
      rare.some(([, d]) => d >= 60),
      `alpha ${tailAlpha}: no spike`,
    );
  }
});

test('wr261204-y3.1: bursty sits on two levels and its bad runs last seconds', () => {
  const badRuns = [];
  for (const seed of [1204010, 1204011, 1204012, 1204013]) {
    const rows = genRows('bursty', BURSTY_PARAMS, seed);
    assert.ok(rows[0][1] >= 30 && rows[0][1] <= 45, `seed ${seed} does not start good`);
    let run = 0;
    for (const [t, d] of rows) {
      const bad = d >= 150 && d <= 165;
      assert.ok(bad || (d >= 30 && d <= 45), `seed ${seed}: ${d} at ${t}`);
      if (bad) run += 1;
      else if (run > 0) {
        badRuns.push(run * 50);
        run = 0;
      }
    }
    if (run > 0) badRuns.push(run * 50);
  }
  assert.ok(badRuns.length >= 8, `${badRuns.length} bad runs`);
  const mean = badRuns.reduce((a, b) => a + b, 0) / badRuns.length;
  assert.ok(mean >= 1000 && mean <= 4000, `mean bad run ${mean} ms`);
});

test('wr261204-y3.1: ramp climbs over seconds to its peak and drains back, never jumping', () => {
  const rows = genRows('ramp', RAMP_PARAMS, 1204020);
  let lastLow = Number.NEGATIVE_INFINITY;
  let lastHigh = Number.NEGATIVE_INFINITY;
  let rises = 0;
  for (const [i, [t, d]] of rows.entries()) {
    assert.ok(d >= 30 && d <= 190, `${d} at ${t}`);
    if (i > 0) {
      const step = Math.abs(d - rows[i - 1][1]);
      assert.ok(step <= 12.5 + 0.001 + 1e-9, `a ${step} ms jump at ${t}`);
    }
    if (d <= 40) {
      assert.ok(t - lastHigh >= 2000, `drains in ${t - lastHigh} ms at ${t}`);
      lastLow = t;
    }
    if (d >= 175) {
      assert.ok(t - lastLow >= 2000, `climbs in ${t - lastLow} ms at ${t}`);
      if (lastLow > lastHigh) rises += 1;
      lastHigh = t;
    }
  }
  assert.ok(rises >= 5, `${rises} climbs from base to peak`);
});

test('wr261204-y3.1: a zero-length ramp rise is a jump', () => {
  const rows = genRows('ramp', { ...RAMP_PARAMS, riseMs: 0 }, 1204021);
  let largest = 0;
  for (let i = 1; i < rows.length; i += 1) {
    largest = Math.max(largest, Math.abs(rows[i][1] - rows[i - 1][1]));
  }
  assert.ok(largest >= 140, `largest step ${largest} ms`);
});

test('wr261204-y3.1: loss-stall holds 200 to 400 ms on the sample grid and releases each stall together', () => {
  const rows = genRows('loss-stall', LOSS_STALL_PARAMS, 1204030);
  const steady = genRows('steady', { baseMs: 40, jitterMs: 8 }, 1204030);
  const stalls = [];
  let current = null;
  for (const [i, [t, d]] of rows.entries()) {
    if (d > 60) {
      if (current === null) {
        current = { t0: t, release: t + d, samples: 0 };
        stalls.push(current);
      }
      assert.equal(t + d, current.release, `sample ${t} leaves the stall at ${current.t0} apart`);
      current.samples += 1;
    } else {
      current = null;
      assert.ok(d >= 40 && d <= 48, `${d} at ${t}`);
      assert.equal(d, steady[i][1], `outside a stall at ${t}`);
    }
  }
  assert.ok(stalls.length >= 1, 'no stall');
  let end = 0;
  for (const s of stalls) {
    const hold = s.release - 40 - s.t0;
    assert.ok(hold >= 200 && hold <= 400, `hold ${hold} at ${s.t0}`);
    assert.equal(hold % 50, 0, `hold ${hold} at ${s.t0}`);
    assert.equal(s.samples, hold / 50, `stall at ${s.t0}`);
    const gap = s.t0 - end;
    assert.ok(gap >= 2500 && gap <= 7500, `gap ${gap} before ${s.t0}`);
    end = s.t0 + hold;
  }
  assert.ok(end <= 120000);
});

test('wr261204-y3.1: step shifts the base by deltaMs from atMs on and stays', () => {
  const rows = genRows('step', STEP_PARAMS, 1204040);
  const steady = genRows('steady', { baseMs: 30, jitterMs: 10 }, 1204040);
  assert.ok(rows.some(([t]) => t === 60000));
  for (const [i, [t, d]] of rows.entries()) {
    if (t < 60000) {
      assert.ok(d >= 30 && d <= 40, `${d} at ${t}`);
      assert.equal(d, steady[i][1], `before the step at ${t}`);
    } else {
      assert.ok(d >= 120 && d <= 130, `${d} at ${t}`);
      assert.ok(Math.abs(d - (steady[i][1] + 90)) <= 0.001 + 1e-9, `${d} at ${t}`);
    }
  }
});

test('wr261204-y3.1: each out-of-range generator parameter is refused beside its admitted boundary', () => {
  const refused = [
    ['steady', { baseMs: -1 }],
    ['steady', { jitterMs: -0.001 }],
    ['steady', { baseMs: Number.NaN }],
    ['steady', { baseMs: Number.POSITIVE_INFINITY }],
    ['steady', { baseMs: 40.0005 }],
    ['heavy-tail', { baseMs: -1 }],
    ['heavy-tail', { jitterMs: -1 }],
    ['heavy-tail', { spikeProb: -0.001 }],
    ['heavy-tail', { spikeProb: 1.001 }],
    ['heavy-tail', { tailScaleMs: 0 }],
    ['heavy-tail', { tailAlpha: 1.5 }],
    ['heavy-tail', { tailAlpha: 3 }],
    ['heavy-tail', { tailAlpha: 0 }],
    ['heavy-tail', { capMs: 19.999 }],
    ['bursty', { goodMs: -1 }],
    ['bursty', { badMs: -1 }],
    ['bursty', { jitterMs: -1 }],
    ['bursty', { meanGoodMs: 49.999 }],
    ['bursty', { meanBadMs: 49.999 }],
    ['ramp', { baseMs: -1 }],
    ['ramp', { peakMs: 29.999 }],
    ['ramp', { restMs: -1 }],
    ['ramp', { riseMs: -1 }],
    ['ramp', { fallMs: -1 }],
    ['ramp', { restMs: 0, riseMs: 0, fallMs: 0 }],
    ['ramp', { jitterMs: -1 }],
    ['loss-stall', { baseMs: -1 }],
    ['loss-stall', { jitterMs: -1 }],
    ['loss-stall', { minHoldMs: 49.999 }],
    ['loss-stall', { maxHoldMs: 199.999 }],
    ['loss-stall', { meanGapMs: 49.999 }],
    ['step', { baseMs: -1 }],
    ['step', { jitterMs: -1 }],
    ['step', { atMs: -1 }],
    ['step', { atMs: 1000 }],
    ['step', { deltaMs: -30.001 }],
  ];
  for (const [generator, over] of refused) {
    assert.throws(
      () => generateTrace(shortSpec(generator, over)),
      `${generator} ${JSON.stringify(over)}`,
    );
  }
  const admitted = [
    ['steady', { baseMs: 0, jitterMs: 0 }],
    ['heavy-tail', { spikeProb: 0 }],
    ['heavy-tail', { spikeProb: 1 }],
    ['heavy-tail', { tailAlpha: 2 }],
    ['heavy-tail', { capMs: 20 }],
    ['bursty', { meanGoodMs: 50, meanBadMs: 50 }],
    ['bursty', { goodMs: 0, badMs: 0, jitterMs: 0 }],
    ['ramp', { peakMs: 30 }],
    ['ramp', { restMs: 0, riseMs: 0, fallMs: 1 }],
    ['loss-stall', { minHoldMs: 50 }],
    ['loss-stall', { maxHoldMs: 200 }],
    ['loss-stall', { meanGapMs: 50 }],
    ['step', { atMs: 0 }],
    ['step', { atMs: 999 }],
    ['step', { deltaMs: -30 }],
  ];
  for (const [generator, over] of admitted) {
    assert.doesNotThrow(
      () => generateTrace(shortSpec(generator, over)),
      `${generator} ${JSON.stringify(over)}`,
    );
  }
});

test('wr261204-y3.1: a wrong parameter key set is refused', () => {
  const wrong = [
    ['steady', { baseMs: 40 }],
    ['steady', { baseMs: 40, jitterMs: 8, peakMs: 50 }],
    ['step', { atMs: 500, deltaMs: 90 }],
    ['loss-stall', { baseMs: 40, jitterMs: 8 }],
    ['bursty', null],
    ['bursty', [30, 150]],
  ];
  for (const [generator, params] of wrong) {
    const spec = { ...shortSpec(generator), params };
    assert.throws(() => generateTrace(spec), `${generator} ${JSON.stringify(params)}`);
  }
});

test('wr261204-y3.1: an unknown generator, a bad seed or a bad direction is refused', () => {
  for (const generator of ['warp', 'scale', 'stall', '', undefined]) {
    assert.throws(() => generateTrace({ ...shortSpec('steady'), generator }), String(generator));
  }
  for (const seed of [-1, 1.5, 4294967296, '7', Number.NaN, undefined]) {
    assert.throws(() => generateTrace({ ...shortSpec('steady'), seed }), String(seed));
  }
  for (const seed of [0, 4294967295]) {
    assert.doesNotThrow(() => generateTrace({ ...shortSpec('steady'), seed }), String(seed));
  }
  for (const direction of ['rtt', 'both', 'UP', undefined]) {
    assert.throws(() => generateTrace(shortSpec('steady', {}, { direction })), String(direction));
  }
  for (const direction of ['up', 'down']) {
    assert.equal(
      headOf(generateTrace(shortSpec('steady', {}, { direction }))).direction,
      direction,
    );
  }
});

test('wr261204-y3.1: a send period that is not a whole number of microseconds is refused', () => {
  for (const rateHz of [3, 7, 30, 1.5]) {
    assert.throws(() => generateTrace(shortSpec('steady', {}, { rateHz })), `${rateHz} Hz`);
  }
  for (const rateHz of [1, 8, 16, 20, 64]) {
    assert.doesNotThrow(() => generateTrace(shortSpec('steady', {}, { rateHz })), `${rateHz} Hz`);
  }
});

test('wr261204-y3.1: regenerateTrace reproduces every generated trace from its header', () => {
  for (const generator of Object.keys(VALID_GEN_PARAMS)) {
    const out = generateTrace(shortSpec(generator, {}, { durationMs: 2000 }));
    assert.equal(regenerateTrace(out), out, generator);
  }
});

test('wr261204-y3.1: regenerateTrace refuses a trace without a generator', () => {
  assert.throws(() => regenerateTrace(GOOD_TEXT()));
  const derived = transformTrace(SRC(), { transform: 'shift', params: { deltaMs: 1 }, seed: 3 });
  assert.throws(() => regenerateTrace(derived));
  assert.doesNotThrow(() => regenerateTrace(generateTrace(shortSpec('steady'))));
});

test('wr261204-y3.1: a tampered row or seed does not match its regeneration', () => {
  const original = generateTrace(shortSpec('heavy-tail', {}, { durationMs: 2000 }));
  const row = parseTrace(original);
  row.rows[3][1] = 999;
  const tamperedRow = serializeTrace(row);
  assert.notEqual(regenerateTrace(tamperedRow), tamperedRow);
  assert.equal(regenerateTrace(tamperedRow), original);
  const seed = parseTrace(original);
  seed.header.seed = 8;
  const tamperedSeed = serializeTrace(seed);
  assert.notEqual(regenerateTrace(tamperedSeed), tamperedSeed);
});

test('wr261204-y3.1: traceProblems refuses each header a generator cannot go with', () => {
  const base = parseTrace(generateTrace(shortSpec('steady')));
  assert.deepEqual(traceProblems(base), []);
  const sha = 'a'.repeat(64);
  const cases = [
    ['no params', (h) => delete h.params],
    ['no seed', (h) => delete h.seed],
    ['a transform', (h) => Object.assign(h, { transform: 'shift', sourceSha256: sha })],
    [
      'a split',
      (h) => Object.assign(h, { split: 'half', minRttMs: 10, baseMs: 5, sourceSha256: sha }),
    ],
    ['a source hash', (h) => Object.assign(h, { sourceSha256: sha })],
    ['a second source hash', (h) => Object.assign(h, { source2Sha256: sha })],
    ['a recorded network', (h) => Object.assign(h, { network: 'wifi' })],
    ['a recorded mode', (h) => Object.assign(h, { mode: 'ws' })],
    ['a round-trip direction', (h) => Object.assign(h, { direction: 'rtt' })],
    ['a missing param', (h) => delete h.params.jitterMs],
    ['an extra param', (h) => Object.assign(h.params, { peakMs: 50 })],
    [
      'another generator params',
      (h) =>
        Object.assign(h, {
          params: { goodMs: 1, badMs: 1, jitterMs: 1, meanGoodMs: 50, meanBadMs: 50 },
        }),
    ],
  ];
  for (const [why, edit] of cases) {
    const value = structuredClone(base);
    edit(value.header);
    const problems = traceProblems(value);
    assert.ok(has(problems, 'cross-key'), `${why}: ${JSON.stringify(problems)}`);
  }
  for (const [why, v] of [
    ['four decimals', 8.0005],
    ['a string', '8'],
    ['non-finite', Number.POSITIVE_INFINITY],
  ]) {
    const value = structuredClone(base);
    value.header.params.jitterMs = v;
    const problems = traceProblems(value);
    assert.ok(
      has(problems, 'cross-key') || has(problems, 'type'),
      `${why}: ${JSON.stringify(problems)}`,
    );
  }
  const unknown = structuredClone(base);
  unknown.header.generator = 'warp';
  assert.notDeepEqual(traceProblems(unknown), []);
});

test('wr261204-y3.1: params and seed are refused with neither a transform nor a generator', () => {
  const plain = withHeader(header({ direction: 'up', params: { factor: 1 }, seed: 1 }));
  assert.ok(has(traceProblems(plain), 'cross-key'), JSON.stringify(traceProblems(plain)));
  const derived = withHeader(
    header({
      direction: 'up',
      transform: 'shift',
      sourceSha256: 'a'.repeat(64),
      params: { deltaMs: 1 },
      seed: 1,
    }),
  );
  assert.deepEqual(traceProblems(derived), []);
});

test('wr261204-y3.1: checkProfilesDir passes a generated file and flags a tampered one', () => {
  const good = generateTrace(shortSpec('steady', {}, { durationMs: 2000 }));
  const trace = parseTrace(good);
  trace.rows[3][1] = 999;
  const report = checkFiles({
    'gen-fixture.up.json': good,
    'gen-tampered.up.json': serializeTrace(trace),
  });
  assert.deepEqual(report.get('gen-fixture.up.json'), []);
  assert.deepEqual(report.get('gen-tampered.up.json'), [
    'generated: does not regenerate from its header',
  ]);
});

test('wr261204-y3.1: checkProfilesDir reports a header out of its generator range without throwing', () => {
  const good = generateTrace(shortSpec('steady', {}, { durationMs: 2000 }));
  const bad = good.replace('"baseMs": 40,', '"baseMs": -1,');
  assert.notEqual(bad, good);
  const report = checkFiles({ 'gen-fixture.up.json': good, 'gen-range.up.json': bad });
  assert.deepEqual(report.get('gen-fixture.up.json'), []);
  const problems = report.get('gen-range.up.json');
  assert.ok(has(problems, 'generated'), JSON.stringify(problems));
});

// The committed synthetic set.

const PROFILE_NAMES = ['heavy-tail', 'bursty', 'ramp', 'loss-stall', 'step'];
/** Every committed file: [file, generator, params, seed]. */
const COMMITTED_TRACES = [
  ['heavy-tail-tuning.up.json', 'heavy-tail', HEAVY_TAIL_PARAMS, 1204000],
  ['heavy-tail-tuning.down.json', 'heavy-tail', HEAVY_TAIL_PARAMS, 1204001],
  ['heavy-tail-held-out.up.json', 'heavy-tail', HEAVY_TAIL_PARAMS, 1204002],
  ['heavy-tail-held-out.down.json', 'heavy-tail', HEAVY_TAIL_PARAMS, 1204003],
  ['bursty-tuning.up.json', 'bursty', BURSTY_PARAMS, 1204010],
  ['bursty-tuning.down.json', 'bursty', BURSTY_PARAMS, 1204011],
  ['bursty-held-out.up.json', 'bursty', BURSTY_PARAMS, 1204012],
  ['bursty-held-out.down.json', 'bursty', BURSTY_PARAMS, 1204013],
  ['ramp-tuning.up.json', 'ramp', RAMP_PARAMS, 1204020],
  ['ramp-tuning.down.json', 'ramp', RAMP_PARAMS, 1204021],
  ['ramp-held-out.up.json', 'ramp', RAMP_PARAMS, 1204022],
  ['ramp-held-out.down.json', 'ramp', RAMP_PARAMS, 1204023],
  ['loss-stall-tuning.up.json', 'loss-stall', LOSS_STALL_PARAMS, 1204030],
  ['loss-stall-tuning.down.json', 'steady', HELD_DOWN_PARAMS, 1204031],
  ['loss-stall-held-out.up.json', 'loss-stall', LOSS_STALL_PARAMS, 1204032],
  ['loss-stall-held-out.down.json', 'steady', HELD_DOWN_PARAMS, 1204033],
  ['step-tuning.up.json', 'step', STEP_PARAMS, 1204040],
  ['step-tuning.down.json', 'step', STEP_PARAMS, 1204041],
  ['step-held-out.up.json', 'step', STEP_PARAMS, 1204042],
  ['step-held-out.down.json', 'step', STEP_PARAMS, 1204043],
];
const committedSpec = ([file, generator, params, seed]) => {
  const [stem, direction] = file.split('.');
  return {
    generator,
    params: { ...params },
    seed,
    label: `${stem}-${direction}`,
    direction,
    durationMs: 120000,
    rateHz: 20,
  };
};
const committedText = (file) => readFileSync(join(PROFILES_DIR, file), 'utf8');

test('wr261204-y3.1: PROFILES names the five profiles in order with a 7000 ms window and their files', () => {
  const want = PROFILE_NAMES.map((name) => ({
    name,
    windowMs: 11000,
    tuning: { up: `${name}-tuning.up.json`, down: `${name}-tuning.down.json` },
    heldOut: { up: `${name}-held-out.up.json`, down: `${name}-held-out.down.json` },
  }));
  assert.deepEqual(PROFILES, want);
  assert.ok(Object.isFrozen(PROFILES));
});

test('wr261204-y3.1: profileSpecs lists the 20 committed specs with their params and seeds', () => {
  const want = COMMITTED_TRACES.map((row) => ({ file: row[0], spec: committedSpec(row) }));
  assert.deepEqual(profileSpecs(), want);
  assert.equal(new Set(profileSpecs().map(({ spec }) => spec.seed)).size, 20);
});

test('wr261204-y3.1: every committed file regenerates byte for byte from its spec and its header', () => {
  for (const row of COMMITTED_TRACES) {
    const body = committedText(row[0]);
    assert.equal(body, generateTrace(committedSpec(row)), row[0]);
    assert.equal(regenerateTrace(body), body, row[0]);
  }
});

test('wr261204-y3.1: the profiles directory holds exactly the 20 committed files at its top level', () => {
  const names = readdirSync(PROFILES_DIR, { withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => e.name)
    .sort();
  assert.deepEqual(names, COMMITTED_TRACES.map(([file]) => file).sort());
});

test('wr261204-y3.1: checkProfilesDir finds every committed file clean', () => {
  const report = new Map(checkProfilesDir(PROFILES_DIR).map((e) => [e.file, e.problems]));
  for (const [file] of COMMITTED_TRACES) assert.deepEqual(report.get(file), [], file);
  for (const [file, problems] of report) assert.deepEqual(problems, [], file);
});

test('wr261204-y3.1: loadProfile returns the parsed traces, the window and each file hash', () => {
  for (const name of PROFILE_NAMES) {
    for (const [split, part] of [
      ['tuning', 'tuning'],
      ['heldOut', 'held-out'],
    ]) {
      const up = committedText(`${name}-${part}.up.json`);
      const down = committedText(`${name}-${part}.down.json`);
      assert.deepEqual(loadProfile(name, split), {
        name,
        split,
        windowMs: 11000,
        up: parseTrace(up),
        down: parseTrace(down),
        sha256: { up: sha256Hex(up), down: sha256Hex(down) },
      });
    }
  }
});

test('wr261204-y3.1: loadProfile reads the directory it is given', () => {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  const up = generateTrace(shortSpec('steady', {}, { durationMs: 2000 }));
  const down = generateTrace(shortSpec('steady', {}, { durationMs: 2000, direction: 'down' }));
  writeFileSync(join(dir, 'step-tuning.up.json'), up);
  writeFileSync(join(dir, 'step-tuning.down.json'), down);
  const got = loadProfile('step', 'tuning', dir);
  assert.deepEqual(got.up, parseTrace(up));
  assert.deepEqual(got.down, parseTrace(down));
  assert.deepEqual(got.sha256, { up: sha256Hex(up), down: sha256Hex(down) });
});

test('wr261204-y3.1: loadProfile refuses an unknown profile or split', () => {
  assert.throws(() => loadProfile('warp', 'tuning'));
  assert.throws(() => loadProfile('recorded', 'tuning'));
  assert.throws(() => loadProfile('step', 'held-out'));
  assert.throws(() => loadProfile('step', 'test'));
  assert.doesNotThrow(() => loadProfile('step', 'heldOut'));
});

test('wr261204-y3.1: the loss-stall profile holds its up direction 200 to 400 ms and not its down', () => {
  for (const part of ['tuning', 'held-out']) {
    const up = parseTrace(committedText(`loss-stall-${part}.up.json`));
    const down = parseTrace(committedText(`loss-stall-${part}.down.json`));
    assert.equal(up.header.generator, 'loss-stall', part);
    assert.equal(up.header.params.minHoldMs, 200, part);
    assert.equal(up.header.params.maxHoldMs, 400, part);
    assert.equal(down.header.generator, 'steady', part);
    assert.ok(
      up.rows.some(([, d]) => d > 60),
      `${part}: no stall`,
    );
    assert.ok(
      down.rows.every(([, d]) => d <= 48),
      `${part}: a held down row`,
    );
  }
});

test('wr261204-y3.1: the committed tuning and held-out traces are split clean', () => {
  const tuning = COMMITTED_TRACES.filter(([f]) => f.includes('-tuning.')).map(([f]) =>
    committedText(f),
  );
  const heldOut = COMMITTED_TRACES.filter(([f]) => f.includes('-held-out.')).map(([f]) =>
    committedText(f),
  );
  assert.equal(tuning.length, 10);
  assert.equal(heldOut.length, 10);
  assert.deepEqual(splitProblems({ tuning, heldOut }), []);
});

// The tuning / held-out split.

const splitTrace = (label, rows = SPLIT_ROWS) => text(rows, { direction: 'up', label });
const SPLIT_ROWS = [
  [0, 5],
  [100, 15],
  [200, 10],
];
const OTHER_ROWS = [
  [0, 7],
  [100, 8],
];
const THIRD_ROWS = [
  [0, 9],
  [100, 9],
];

test('wr261204-y3.1: splitProblems is clean for unrelated traces', () => {
  const tuning = [splitTrace('tune-a'), splitTrace('tune-b', OTHER_ROWS)];
  const heldOut = [splitTrace('held-a', THIRD_ROWS)];
  assert.deepEqual(splitProblems({ tuning, heldOut }), []);
});

test('wr261204-y3.1: a held-out trace with the rows of a tuning trace is a problem whatever its label', () => {
  const tuning = [splitTrace('tune-b', OTHER_ROWS), splitTrace('tune-a')];
  const heldOut = [splitTrace('held-clean', THIRD_ROWS), splitTrace('held-b')];
  assert.deepEqual(splitProblems({ tuning, heldOut }), [
    'held-out: trace 1 has the rows of tuning trace 1',
  ]);
});

test('wr261204-y3.1: a held-out transform of a tuning trace shares its source', () => {
  const tune = splitTrace('tune-a');
  const held = transformTrace(tune, { transform: 'shift', params: { deltaMs: 5 }, seed: 1 });
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [held] }), [
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: a source is the hash of the canonical text', () => {
  const tune = splitTrace('tune-a');
  const held = transformTrace(tune, { transform: 'shift', params: { deltaMs: 5 }, seed: 1 });
  const compact = JSON.stringify(parseTrace(tune));
  assert.notEqual(compact, tune);
  assert.deepEqual(splitProblems({ tuning: [compact], heldOut: [held] }), [
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: two transforms of one session, one on each side, share a source', () => {
  const session = splitTrace('session-a');
  const tune = transformTrace(session, { transform: 'shift', params: { deltaMs: 1 }, seed: 1 });
  const held = transformTrace(session, { transform: 'scale', params: { factor: 2 }, seed: 2 });
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [held] }), [
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: a tuning trace that is a transform of the held-out one shares its source', () => {
  const held = splitTrace('held-a');
  const tune = transformTrace(held, { transform: 'shift', params: { deltaMs: 3 }, seed: 4 });
  assert.deepEqual(
    splitProblems({ tuning: [splitTrace('tune-b', OTHER_ROWS), tune], heldOut: [held] }),
    ['held-out: trace 0 shares a source with tuning trace 1'],
  );
});

test('wr261204-y3.1: two generated traces with one seed are a problem whatever their generators', () => {
  const tune = generateTrace(shortSpec('steady', {}, { label: 'tune-gen' }));
  const sameSeed = generateTrace(shortSpec('step', {}, { label: 'held-gen' }));
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [sameSeed] }), [
    'held-out: trace 0 shares its seed with generated tuning trace 0',
  ]);
  const otherSeed = generateTrace({ ...shortSpec('step', {}, { label: 'held-gen' }), seed: 8 });
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [otherSeed] }), []);
});

test('wr261204-y3.1: a transform seed never matches a generated seed', () => {
  const tune = transformTrace(splitTrace('tune-a'), {
    transform: 'shift',
    params: { deltaMs: 1 },
    seed: 7,
  });
  const held = generateTrace(shortSpec('steady', {}, { label: 'held-gen' }));
  assert.equal(headOf(held).seed, 7);
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [held] }), []);
});

test('wr261204-y3.1: a held-out copy of a tuning trace names both kinds and the first match', () => {
  const tune = splitTrace('tune-a');
  const got = splitProblems({ tuning: [tune, tune], heldOut: [tune] });
  assert.deepEqual([...got].sort(), [
    'held-out: trace 0 has the rows of tuning trace 0',
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: splitProblems refuses an invalid trace', () => {
  assert.throws(() => splitProblems({ tuning: ['{}'], heldOut: [] }));
  assert.throws(() => splitProblems({ tuning: [], heldOut: ['not json'] }));
});

/** Writes `files` (path under the directory to text) into a fresh directory. */
function writeTree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  for (const [rel, body] of Object.entries(files)) {
    const parts = rel.split('/');
    if (parts.length > 1) mkdirSync(join(dir, ...parts.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...parts), body);
  }
  return dir;
}

test('wr261204-y3.1: recordedSplit puts day-1 one-way files in tuning and day-2 in held-out', () => {
  const body = (label) => splitTrace(label);
  const files = {
    'recorded/d1-wifi-peak-near-wsl.up.json': body('r-one'),
    'recorded/d1-wifi-peak-near-wsl.down.stall-7.json': body('r-two'),
    'recorded/d1-wifi-peak-near-wsl.rtt.json': body('r-three'),
    'recorded/d2-wifi-night-near-windows.down.json': body('r-four'),
    'recorded/d2-wifi-night-near-windows.up.scale-3.json': body('r-five'),
    'recorded/other-wifi.up.json': body('r-six'),
    'd1-top-level.up.json': body('r-seven'),
  };
  const dir = writeTree(files);
  const got = recordedSplit(dir);
  const named = (list) => list.map((e) => [e.file.split('/').pop(), e.text]);
  const entry = (name) => [name, files[`recorded/${name}`]];
  assert.deepEqual(named(got.tuning), [
    entry('d1-wifi-peak-near-wsl.down.stall-7.json'),
    entry('d1-wifi-peak-near-wsl.up.json'),
  ]);
  assert.deepEqual(named(got.heldOut), [
    entry('d2-wifi-night-near-windows.down.json'),
    entry('d2-wifi-night-near-windows.up.scale-3.json'),
  ]);
});

test('wr261204-y3.1: recordedSplit of a directory without recordings is empty on both sides', () => {
  const dir = mkdtempSync(join(tmpdir(), 'net-profiles-'));
  assert.deepEqual(recordedSplit(join(dir, 'absent')), { tuning: [], heldOut: [] });
  assert.deepEqual(recordedSplit(dir), { tuning: [], heldOut: [] });
});

test('wr261204-y3.1: committed recordings are reported, and split clean when present', (t) => {
  const { tuning, heldOut } = recordedSplit(PROFILES_DIR);
  if (tuning.length + heldOut.length === 0) {
    t.diagnostic('recorded: none committed');
    return;
  }
  const texts = (list) => list.map((e) => e.text);
  assert.deepEqual(splitProblems({ tuning: texts(tuning), heldOut: texts(heldOut) }), []);
});

// Walk bookkeeping at its edges.

test('wr261204-y3.1: walkOffsetMs refuses k x W past the safe integers and answers just below', () => {
  const lastSafeK = Math.floor(Number.MAX_SAFE_INTEGER / 7000);
  assert.throws(() => walkOffsetMs(2 ** 53, 7000, 120000));
  assert.throws(() => walkOffsetMs(lastSafeK + 1, 7000, 120000));
  assert.equal(
    walkOffsetMs(lastSafeK, 7000, 120000),
    Number((BigInt(lastSafeK) * 7000n) % 120000n),
  );
  assert.equal(
    walkOffsetMs(1_000_000_007, 7000, 120000),
    Number((1_000_000_007n * 7000n) % 120000n),
  );
});

test('wr261204-y3.1: a pair handed out x ms into a walk reads trace time k x W + x', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  clock.advance(2300);
  link.startWalk(3);
  const x = 150;
  clock.advance(2300 + x);
  const late = link.lanes();
  const want = {
    up: sampleDelay(LINK_UP(), 3 * 400 + x),
    down: sampleDelay(LINK_DOWN(), 3 * 400 + x),
  };
  // The walk's offsets read from the link's creation instant give other delays here.
  assert.notDeepEqual(want, {
    up: sampleDelay(LINK_UP(), walkOffsetMs(3, 400, 1000) + 2300 + x),
    down: sampleDelay(LINK_DOWN(), walkOffsetMs(3, 400, 700) + 2300 + x),
  });
  assert.deepEqual(laneDelays(clock, [late]), [want]);
});

test('wr261204-y3.1: startWalk refuses an instant before the link creation or the previous walk', () => {
  const clock = fakeClock();
  clock.advance(1000);
  const link = profileLink(clock);
  link.lanes();
  clock.advance(1500);
  assert.throws(() => link.startWalk(0, 999));
  assert.equal(link.startWalk(0, 1000).atMs, 1000);
  assert.equal(link.startWalk(1, 1200).atMs, 1200);
  assert.throws(() => link.startWalk(2, 1199));
  assert.equal(link.startWalk(2, 1200).atMs, 1200);
});

test('wr261204-y3.1: a closed link refuses a new lane pair and a walk', () => {
  const clock = fakeClock();
  const link = profileLink(clock);
  link.lanes();
  link.close();
  assert.throws(() => link.lanes(), /closed/);
  assert.throws(() => link.startWalk(0), /closed/);
});

test('wr261204-y3.1: createProfileLink refuses a walk window of 0, below 0 or NaN', () => {
  const clock = fakeClock();
  for (const windowMs of [0, -400, Number.NaN]) {
    assert.throws(() => profileLink(clock, LINK_UP(), LINK_DOWN(), windowMs), String(windowMs));
  }
  assert.doesNotThrow(() => profileLink(clock, LINK_UP(), LINK_DOWN(), 400));
});

// Generator edges.

test('wr261204-y3.1: heavy-tail with tailAlpha 2 spikes tailScaleMs over the root of each tail draw', () => {
  const seed = 1204001;
  const params = { ...HEAVY_TAIL_PARAMS, jitterMs: 0, spikeProb: 1, tailAlpha: 2 };
  const structure = mulberryStream((seed ^ 0x9e3779b9) >>> 0);
  const want = Array.from({ length: 40 }, (_, i) => {
    structure();
    const v = structure();
    return [i * 50, toMicro(40 + Math.min(400, 20 / Math.sqrt(v)))];
  });
  const rows = genRows('heavy-tail', params, seed, { durationMs: 2000 });
  assert.deepEqual(rows, want);
  const alphaOne = genRows('heavy-tail', { ...params, tailAlpha: 1 }, seed, { durationMs: 2000 });
  assert.notDeepEqual(rows, alphaOne);
});

test('wr261204-y3.1: a loss stall ending exactly at durationMs is kept, one ending later is not started', () => {
  const params = VALID_GEN_PARAMS['loss-stall'];
  const period = 50;
  const ceiling = params.baseMs + params.jitterMs;
  const long = genRows('loss-stall', params, 7, { durationMs: 5000 });
  const stalls = [];
  for (const [i, [t, d]] of long.entries()) {
    if (d <= ceiling) continue;
    if (stalls.at(-1)?.release !== t + d) stalls.push({ from: i, release: t + d });
  }
  assert.ok(stalls.length >= 2, `${stalls.length} stalls`);
  const { from, release } = stalls[1];
  const n = (release - params.baseMs) / period;
  assert.ok(Number.isInteger(n) && n - from >= 2, `stall ${from}..${n}`);
  const kept = genRows('loss-stall', params, 7, { durationMs: n * period });
  assert.deepEqual(kept, long.slice(0, n));
  assert.ok(kept.at(-1)[1] > ceiling, 'the last sample is not held');
  const cutMs = (n - 1) * period;
  const cut = genRows('loss-stall', params, 7, { durationMs: cutMs });
  const steady = genRows('steady', { baseMs: 40, jitterMs: 8 }, 7, { durationMs: cutMs });
  assert.equal(cut.length, n - 1);
  assert.deepEqual(cut.slice(0, from), long.slice(0, from));
  assert.deepEqual(cut.slice(from), steady.slice(from));
});

test('wr261204-y3.1: a ramp with no rest, rise or fall is refused for its cycle length', () => {
  assert.throws(
    () => generateTrace(shortSpec('ramp', { restMs: 0, riseMs: 0, fallMs: 0 })),
    /restMs/,
  );
});

test('wr261204-y3.1: a seed outside the integers 0..4294967295 is refused as a seed', () => {
  for (const seed of [-1, 1.5, 4294967296]) {
    assert.throws(
      () => generateTrace({ ...shortSpec('steady'), seed }),
      { message: /^seed/ },
      String(seed),
    );
  }
});

test('wr261204-y3.1: a param set with a key extra, missing or replaced is refused as a key set', () => {
  for (const [generator, params] of Object.entries(VALID_GEN_PARAMS)) {
    const first = Object.keys(params)[0];
    const missing = { ...params };
    delete missing[first];
    const sets = [
      ['extra', { ...params, extraMs: 1 }],
      ['missing', missing],
      ['replaced', { ...missing, extraMs: params[first] }],
    ];
    for (const [why, p] of sets) {
      assert.throws(
        () => generateTrace({ ...shortSpec(generator), params: p }),
        /takes exactly/,
        `${generator} ${why}`,
      );
    }
  }
});

test('wr261204-y3.1: traceProblems names each key a generator goes without', () => {
  const base = parseTrace(generateTrace(shortSpec('steady')));
  const sha = 'a'.repeat(64);
  const cases = [
    ['transform', { transform: 'shift' }],
    ['split', { split: 'half' }],
    ['sourceSha256', { sourceSha256: sha }],
    ['source2Sha256', { source2Sha256: sha }],
  ];
  for (const [key, extra] of cases) {
    const value = structuredClone(base);
    Object.assign(value.header, extra);
    const problems = traceProblems(value);
    assert.ok(
      problems.includes(`cross-key: generator goes without ${key}`),
      `${key}: ${JSON.stringify(problems)}`,
    );
  }
});

test('wr261204-y3.1: regenerateTrace says a trace names no generator', () => {
  assert.throws(() => regenerateTrace(GOOD_TEXT()), /names no generator/);
});

test('wr261204-y3.1: regenerateTrace reproduces a trace at 50 Hz over 3000 ms', () => {
  for (const generator of Object.keys(VALID_GEN_PARAMS)) {
    const out = generateTrace(shortSpec(generator, {}, { durationMs: 3000, rateHz: 50 }));
    assert.equal(headOf(out).rateHz, 50);
    assert.equal(rowsOf(out).length, 150);
    assert.equal(regenerateTrace(out), out, generator);
  }
});

test('wr261204-y3.1: loadProfile says which of the name and the split is unknown', () => {
  assert.throws(() => loadProfile('warp', 'tuning'), /unknown profile/);
  assert.throws(() => loadProfile('step', 'held-out'), /unknown split/);
  assert.throws(() => loadProfile('step', 'tuning '), /unknown split/);
});

// Split edges.

/** A seed whose one-segment splice takes every row from its first trace. */
function seedTakingFirst() {
  for (let seed = 0; ; seed += 1) if (mulberryStream(seed)() < 0.5) return seed;
}
const spliceOf = (first, second) =>
  transformTrace(
    first,
    { transform: 'splice', params: { segmentMs: 1000 }, seed: seedTakingFirst() },
    second,
  );

test('wr261204-y3.1: a held-out splice whose second source is a tuning trace shares its source', () => {
  const tune = splitTrace('tune-a');
  const held = spliceOf(splitTrace('outside-a', THIRD_ROWS), tune);
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [held] }), [
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: a tuning splice whose second source is the held-out trace shares its source', () => {
  const held = splitTrace('held-a');
  const tune = spliceOf(splitTrace('outside-a', THIRD_ROWS), held);
  assert.deepEqual(splitProblems({ tuning: [tune], heldOut: [held] }), [
    'held-out: trace 0 shares a source with tuning trace 0',
  ]);
});

test('wr261204-y3.1: traces alike but for their last row do not have the same rows', () => {
  const rows = Array.from({ length: 200 }, (_, i) => [i * 5, 10]);
  const changed = rows.map(([t, d], i) => [t, i === 199 ? 11 : d]);
  const tuning = [splitTrace('tune-long', rows)];
  assert.deepEqual(splitProblems({ tuning, heldOut: [splitTrace('held-long', changed)] }), []);
  assert.deepEqual(splitProblems({ tuning, heldOut: [splitTrace('held-long', rows)] }), [
    'held-out: trace 0 has the rows of tuning trace 0',
  ]);
});

// Recorded files at their edges.

test('wr261204-y3.1: recordedSplit skips a directory named like a trace and a file tagged rtt', () => {
  const files = {
    'recorded/d1-a.up.json': splitTrace('r-a'),
    'recorded/d1-b.rtt.up.json': splitTrace('r-b'),
    'recorded/d1-sub.up.json/inner.txt': 'not a trace',
  };
  const got = recordedSplit(writeTree(files));
  assert.deepEqual(
    got.tuning.map((e) => [e.file.split('/').pop(), e.text]),
    [['d1-a.up.json', files['recorded/d1-a.up.json']]],
  );
  assert.deepEqual(got.heldOut, []);
});

test('wr261204-y3.1: recordedSplit lists each side sorted by file name', () => {
  const files = {
    'recorded/d1-c.up.json': splitTrace('r-c'),
    'recorded/d2-z.up.json': splitTrace('r-z'),
    'recorded/d1-a.down.json': splitTrace('r-a'),
    'recorded/d2-m.down.json': splitTrace('r-m'),
    'recorded/d1-b.up.json': splitTrace('r-b'),
  };
  const got = recordedSplit(writeTree(files));
  const names = (list) => list.map((e) => e.file.split('/').pop());
  assert.deepEqual(names(got.tuning), ['d1-a.down.json', 'd1-b.up.json', 'd1-c.up.json']);
  assert.deepEqual(names(got.heldOut), ['d2-m.down.json', 'd2-z.up.json']);
});

// ---------- y4.7: the walk window W and the per-message links ----------

test('wr261204-y4.7: with W 11000 and a 120 s trace walks 0..119 start at 120 distinct whole seconds', () => {
  for (const p of PROFILES) assert.equal(p.windowMs, 11000, p.name);
  for (const name of PROFILE_NAMES) {
    for (const side of ['up', 'down']) {
      const profile = loadProfile(name, 'tuning');
      const durationMs = profile[side].header.durationMs;
      assert.equal(durationMs, 120000, `${name} ${side}`);
      const offsets = Array.from({ length: 120 }, (_, k) =>
        walkOffsetMs(k, profile.windowMs, durationMs),
      );
      assert.equal(new Set(offsets).size, 120, `${name} ${side}`);
      assert.ok(
        offsets.every((o) => o % 1000 === 0),
        `${name} ${side}`,
      );
      assert.equal(walkOffsetMs(120, profile.windowMs, durationMs), offsets[0], `${name} ${side}`);
    }
  }
});

test('wr261204-y4.7: a committed profile link starts walk 1 at trace second 11', () => {
  const clock = fakeClock();
  const link = createProfileLink({
    profile: loadProfile('heavy-tail', 'tuning'),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  link.lanes();
  const w1 = link.startWalk(1);
  assert.equal(w1.upOffsetMs, 11000);
  assert.equal(w1.downOffsetMs, 11000);
  assert.equal(link.startWalk(11).upOffsetMs, 1000);
  link.close();
});

/** A per-message link on the fake clock: 40-120 ms up, 20-140 ms down unless overridden. */
const uniformLink = (clock, over = {}) =>
  netProfilesModule.createUniformLink({
    upMs: [40, 120],
    downMs: [20, 140],
    seed: 7,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    ...over,
  });

/** Sends `count` messages on `lane`, one every `gapMs` (wider than any delay); each one's delay. */
function spacedDelays(clock, lane, count, gapMs = 1000) {
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const sentAt = clock.now();
    lane.send(() => {
      out[i] = clock.now() - sentAt;
    });
    clock.advance(sentAt + gapMs);
  }
  return out;
}

test("wr261204-y4.7: a per-message link draws each direction's delay across its own range", () => {
  const clock = fakeClock();
  const link = uniformLink(clock);
  const pair = link.lanes();
  link.startWalk(0);
  const up = spacedDelays(clock, pair.up, 200);
  const down = spacedDelays(clock, pair.down, 200);
  assert.equal(up.length, 200);
  assert.ok(
    up.every((d) => d >= 40 && d <= 120),
    `up ${Math.min(...up)}..${Math.max(...up)}`,
  );
  assert.ok(
    down.every((d) => d >= 20 && d <= 140),
    `down ${Math.min(...down)}..${Math.max(...down)}`,
  );
  // Spread over the range, not one value: 200 uniform draws reach near both ends.
  assert.ok(Math.min(...up) < 50 && Math.max(...up) > 110, 'up spread');
  assert.ok(Math.min(...down) < 35 && Math.max(...down) > 125, 'down spread');
});

test('wr261204-y4.7: a range of one value delays every message by exactly that value', () => {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [50, 50], downMs: [30, 30] });
  const pair = link.lanes();
  link.startWalk(2);
  assert.deepEqual(spacedDelays(clock, pair.up, 5), [50, 50, 50, 50, 50]);
  assert.deepEqual(spacedDelays(clock, pair.down, 5), [30, 30, 30, 30, 30]);
});

test('wr261204-y4.7: a per-message lane never delivers a message before the one sent ahead of it', () => {
  const clock = fakeClock();
  const link = uniformLink(clock);
  const pair = link.lanes();
  link.startWalk(0);
  const got = [];
  for (let i = 0; i < 50; i += 1) {
    clock.advance(1000 + i);
    pair.up.send(() => got.push([i, clock.now()]));
  }
  clock.advance(3000);
  assert.deepEqual(
    got.map(([i]) => i),
    Array.from({ length: 50 }, (_, i) => i),
  );
  for (let i = 1; i < got.length; i += 1) assert.ok(got[i][1] >= got[i - 1][1], `message ${i}`);
});

/** Walk 3's first 12 delays on each page and direction after `before` drove other traffic. */
function walk3UniformDelays(before) {
  const clock = fakeClock();
  const link = uniformLink(clock);
  const pages = [link.lanes(), link.lanes()];
  before(clock, link, pages);
  clock.advance(clock.now() + 2000);
  link.startWalk(3);
  const out = pages.map(() => ({ up: [], down: [] }));
  for (let i = 0; i < 12; i += 1) {
    const sentAt = clock.now();
    for (const [p, pair] of pages.entries()) {
      for (const dir of ['up', 'down']) {
        pair[dir].send(() => {
          out[p][dir][i] = clock.now() - sentAt;
        });
      }
    }
    clock.advance(sentAt + 1000);
  }
  return out;
}

test('wr261204-y4.7: after startWalk(k) the n-th message of a direction draws one delay in every run and page', () => {
  const quiet = walk3UniformDelays(() => {});
  const busy = walk3UniformDelays((clock, link, [p, q]) => {
    p.up.send(ignore);
    q.down.send(ignore);
    clock.advance(500);
    link.startWalk(0);
    p.up.send(ignore);
    p.up.send(ignore);
    q.down.send(ignore);
    clock.advance(900);
  });
  assert.deepEqual(busy, quiet);
  assert.deepEqual(quiet[1], quiet[0]);
  assert.equal(quiet[0].up.length, 12);
});

/** The first 10 delays of `dir` after startWalk(k) on a link with one range both ways. */
function sequenceOf({ seed = 7, k = 3, dir = 'up' }) {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [40, 120], downMs: [40, 120], seed });
  const pair = link.lanes();
  link.startWalk(k);
  return spacedDelays(clock, pair[dir], 10);
}

test('wr261204-y4.7: another walk, seed or direction draws another sequence', () => {
  const base = sequenceOf({});
  assert.deepEqual(sequenceOf({}), base);
  assert.notDeepEqual(sequenceOf({ k: 4 }), base);
  assert.notDeepEqual(sequenceOf({ seed: 8 }), base);
  assert.notDeepEqual(sequenceOf({ dir: 'down' }), base);
});

test('wr261204-y4.7: startWalk with the same k starts the same sequence again', () => {
  const clock = fakeClock();
  const link = uniformLink(clock);
  const pair = link.lanes();
  link.startWalk(5);
  const first = spacedDelays(clock, pair.up, 6);
  link.startWalk(5);
  assert.deepEqual(spacedDelays(clock, pair.up, 6), first);
  link.startWalk(6);
  assert.notDeepEqual(spacedDelays(clock, pair.up, 6), first);
});

test('wr261204-y4.7: startWalk reports the walk, its instant and the time still carried', () => {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [100, 100], downMs: [0, 0] });
  const pair = link.lanes();
  clock.advance(1000);
  pair.up.send(ignore);
  clock.advance(1030);
  const w = link.startWalk(5);
  assert.equal(w.k, 5);
  assert.equal(w.atMs, 1030);
  assert.equal(w.carriedMs, 70);
  clock.advance(2000);
  const later = link.startWalk(6, 1500);
  assert.equal(later.k, 6);
  assert.equal(later.atMs, 1500);
  assert.equal(later.carriedMs, 0);
});

test('wr261204-y4.7: a per-message link measures carriedMs from atMs, not from now', () => {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [100, 100], downMs: [0, 0] });
  const pair = link.lanes();
  clock.advance(1000);
  pair.up.send(ignore); // due at 1100
  clock.advance(1050);
  assert.equal(link.startWalk(1, 1020).carriedMs, 80);
});

test("wr261204-y4.7: a per-message link refuses a walk that starts before the previous walk's start", () => {
  const clock = fakeClock();
  const link = uniformLink(clock);
  link.lanes();
  clock.advance(1000);
  link.startWalk(0);
  clock.advance(2000);
  assert.throws(() => link.startWalk(1, 999));
  // Positive control: at the previous start itself the walk is admitted.
  assert.equal(link.startWalk(1, 1000).atMs, 1000);
});

test('wr261204-y4.7: a lane handed out after startWalk(k) draws what a lane reseeded by it draws', () => {
  const delays = (lanesFirst) => {
    const clock = fakeClock();
    const link = uniformLink(clock);
    let pair = lanesFirst ? link.lanes() : null;
    link.startWalk(4);
    pair ??= link.lanes();
    return { up: spacedDelays(clock, pair.up, 5), down: spacedDelays(clock, pair.down, 5) };
  };
  assert.deepEqual(delays(false), delays(true));
});

test('wr261204-y4.7: golden: seed 7, walk 0, 40-120 ms delays the first uplink message 91.6299 ms', () => {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [40, 120], downMs: [40, 120] });
  const pair = link.lanes();
  clock.advance(500);
  link.startWalk(0, 500);
  const [delay] = spacedDelays(clock, pair.up, 1);
  assert.ok(Math.abs(delay - 91.62994803860784) <= 1e-9, `delay ${delay}`);
});

test('wr261204-y4.7: a zero range delivers on the injected timer, in order', () => {
  const clock = fakeClock();
  const link = uniformLink(clock, { upMs: [0, 0], downMs: [0, 0] });
  const pair = link.lanes();
  link.startWalk(0);
  clock.advance(500);
  const got = [];
  for (const name of ['a', 'b', 'c']) pair.up.send(() => got.push([name, clock.now()]));
  assert.deepEqual(got, []);
  assert.ok(clock.pending() > 0);
  clock.advance(500);
  assert.deepEqual(got, [
    ['a', 500],
    ['b', 500],
    ['c', 500],
  ]);
});

test('wr261204-y4.7: a closed per-message link refuses lanes, walks and sends', () => {
  const clock = fakeClock();
  const link = uniformLink(clock);
  const pair = link.lanes();
  assert.doesNotThrow(() => pair.up.send(ignore));
  assert.doesNotThrow(() => link.startWalk(0));
  link.close();
  assert.throws(() => link.lanes());
  assert.throws(() => link.startWalk(1));
  assert.throws(() => pair.up.send(ignore));
  assert.throws(() => pair.down.send(ignore));
});

test('wr261204-y4.7: a per-message link refuses a range that is reversed, negative or not finite', () => {
  const clock = fakeClock();
  const bad = [
    [50, 40],
    [-1, 10],
    [0, Number.POSITIVE_INFINITY],
    [Number.NaN, 10],
  ];
  for (const range of bad) {
    assert.throws(() => uniformLink(clock, { upMs: range }), `up ${range}`);
    assert.throws(() => uniformLink(clock, { downMs: range }), `down ${range}`);
  }
  assert.doesNotThrow(() => uniformLink(clock, { upMs: [0, 0], downMs: [40, 40] }));
});

// The shell's uplink hook and per-socket drop, driven with the fake page, sides and clock above.

const epochNow = () => performance.timeOrigin + performance.now();

/** Opens one routed socket through the handler of `route`: the page side and its server side. */
async function openRoutedOn(route, clock) {
  const server = fakeSocketSide(clock);
  const ws = fakeSocketSide(clock);
  ws.connects = 0;
  ws.connectToServer = () => {
    ws.connects += 1;
    return server;
  };
  await route.handler(ws);
  return { ws, server };
}

test('onUplink sees each page message as the page sends it, before the up lane delivers it [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const seen = [];
  const opened = {};
  await routeThroughLink(page, profileLink(clock), /.*/, {
    onUplink: (message, atMs) => {
      seen.push({ message, atMs, serverHad: opened.server.sent.length });
    },
  });
  Object.assign(opened, await openRouted(page, clock));
  const { ws, server } = opened;
  clock.advance(350);
  const before = epochNow();
  ws.emit('a');
  const after = epochNow();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].message, 'a');
  assert.equal(seen[0].serverHad, 0);
  assert.ok(
    seen[0].atMs >= before && seen[0].atMs <= after,
    `${before} <= ${seen[0].atMs} <= ${after}`,
  );
  ws.emit('b');
  assert.deepEqual(
    seen.map((s) => s.message),
    ['a', 'b'],
  );
  assert.deepEqual(server.sent, []);
  clock.advance(390);
  assert.deepEqual(server.sent, [
    ['a', 390],
    ['b', 390],
  ]);
  assert.equal(seen.length, 2);
});

test('onUplink passes the message object the page sent [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, profileLink(clock), /.*/, { onUplink: (m) => seen.push(m) });
  const { ws } = await openRouted(page, clock);
  const payload = Buffer.from([3, 0, 0, 0, 7]);
  ws.emit(payload);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], payload);
});

test('onUplink is not called for server-to-page messages [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, profileLink(clock), /.*/, { onUplink: (m) => seen.push(m) });
  const { ws, server } = await openRouted(page, clock);
  clock.advance(350);
  server.emit('down-msg');
  clock.advance(2000);
  assert.deepEqual(ws.sent, [['down-msg', 375]]);
  assert.deepEqual(seen, []);
  ws.emit('up-msg');
  assert.deepEqual(seen, ['up-msg']);
});

test('onSocket is called once per routed socket, after it is connected, with a drop function [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const calls = [];
  const pending = [];
  await routeThroughLink(page, profileLink(clock), /.*/, {
    onSocket: (drop) => {
      calls.push({ drop, connects: pending[pending.length - 1]?.connects });
    },
  });
  for (let i = 0; i < 2; i++) {
    const server = fakeSocketSide(clock);
    const ws = fakeSocketSide(clock);
    ws.connects = 0;
    ws.connectToServer = () => {
      ws.connects += 1;
      return server;
    };
    pending.push(ws);
    await page.routes[0].handler(ws);
  }
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(typeof c.drop, 'function');
    assert.equal(c.connects, 1);
  }
  assert.notEqual(calls[0].drop, calls[1].drop);
});

test('drop closes both sides of its socket once each, and a second drop closes nothing more [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const drops = [];
  await routeThroughLink(page, profileLink(clock), /.*/, { onSocket: (drop) => drops.push(drop) });
  const one = await openRouted(page, clock);
  const two = await openRouted(page, clock);
  assert.equal(drops.length, 2);
  assert.equal(one.ws.closed.length, 0);
  assert.equal(one.server.closed.length, 0);
  drops[0]();
  assert.equal(one.ws.closed.length, 1);
  assert.equal(one.server.closed.length, 1);
  drops[0]();
  assert.equal(one.ws.closed.length, 1);
  assert.equal(one.server.closed.length, 1);
  assert.deepEqual(two.ws.closed, []);
  assert.deepEqual(two.server.closed, []);
});

test("drop discards what its socket has waiting in either lane, and another socket's messages still arrive [wr261204-z1c.3]", async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const drops = [];
  await routeThroughLink(page, profileLink(clock), /.*/, { onSocket: (drop) => drops.push(drop) });
  const one = await openRouted(page, clock);
  const two = await openRouted(page, clock);
  clock.advance(350);
  one.ws.emit('queued-up');
  one.server.emit('queued-down');
  two.ws.emit('other-up');
  two.server.emit('other-down');
  clock.advance(360);
  drops[0]();
  clock.advance(2000);
  assert.deepEqual(one.server.sent, []);
  assert.deepEqual(one.ws.sent, []);
  assert.deepEqual(two.server.sent, [['other-up', 390]]);
  assert.deepEqual(two.ws.sent, [['other-down', 375]]);
});

test('a page message sent after drop reaches no server [wr261204-z1c.3]', async () => {
  const { routeThroughLink } = await loadLinkShell();
  const clock = fakeClock();
  const page = fakeRoutePage();
  const drops = [];
  await routeThroughLink(page, profileLink(clock), /.*/, { onSocket: (drop) => drops.push(drop) });
  const { ws, server } = await openRouted(page, clock);
  clock.advance(350);
  ws.emit('before');
  clock.advance(400);
  assert.deepEqual(server.sent, [['before', 390]]);
  drops[0]();
  ws.emit('after');
  clock.advance(3000);
  assert.deepEqual(server.sent, [['before', 390]]);
});

test('routePage passes onUplink and onSocket, beside onDownlink, to the host route [wr261204-z1c.3]', async () => {
  const { routePage } = await import('./net-experiment/links.mjs');
  const clock = fakeClock();
  const inner = profileLink(clock);
  const page = fakeRoutePage();
  const lanesFor = [];
  const link = {
    lanes: (p) => {
      lanesFor.push(p);
      return inner.lanes();
    },
  };
  const up = [];
  const down = [];
  const drops = [];
  await routePage(page, link, {
    hostWs: 'ws://127.0.0.1:3000',
    viteWs: 'ws://127.0.0.1:5173',
    onDownlink: (m) => down.push(m),
    onUplink: (m) => up.push(m),
    onSocket: (drop) => drops.push(drop),
  });
  assert.deepEqual(lanesFor, [page]);
  const host = page.routes.find((r) => r.url === 'ws://127.0.0.1:3000/**');
  assert.ok(host, page.routes.map((r) => String(r.url)).join(', '));
  assert.ok(page.routes.some((r) => r.url === 'ws://127.0.0.1:5173/**'));
  const { ws, server } = await openRoutedOn(host, clock);
  assert.equal(drops.length, 1);
  clock.advance(350);
  ws.emit('up-msg');
  assert.deepEqual(up, ['up-msg']);
  server.emit('down-msg');
  clock.advance(2000);
  assert.deepEqual(server.sent, [['up-msg', 390]]);
  assert.deepEqual(down, ['down-msg']);
  drops[0]();
  assert.equal(ws.closed.length, 1);
  assert.equal(server.closed.length, 1);
});
