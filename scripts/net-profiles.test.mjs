// net-profiles.mjs converts round-trip traces to one-way delays, applies seeded transforms,
// replays a trace through an in-order lane by time, and checks committed trace files.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  checkProfilesDir,
  convertTrace,
  createLane,
  FORMAT_VERSION,
  PROFILES_DIR,
  parseTrace,
  sampleDelay,
  serializeTrace,
  sha256Hex,
  traceProblems,
  transformTrace,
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
