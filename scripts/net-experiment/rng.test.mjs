// rng.mjs: the seeded generator and the seed derivation every walk of the mix draws from.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keyPhases, mulberry32, seedOf } from './rng.mjs';

const take = (next, n) => Array.from({ length: n }, () => next());
const isUint32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;

test('wr261204-y4.7: mulberry32 gives the same stream for the same seed and values in [0, 1)', () => {
  for (const seed of [0, 1, 42, 0x9e3779b9, 0xffffffff]) {
    const a = take(mulberry32(seed), 2000);
    const b = take(mulberry32(seed), 2000);
    assert.deepEqual(a, b, `seed ${seed}: two generators disagree`);
    for (const v of a) {
      assert.equal(typeof v, 'number');
      assert.ok(v >= 0 && v < 1, `seed ${seed}: ${v} is outside [0, 1)`);
    }
    // Not a constant or a short cycle.
    assert.ok(new Set(a).size > 1990, `seed ${seed}: the stream repeats`);
  }
});

test('wr261204-y4.7: mulberry32 streams of different seeds differ, and two generators share no state', () => {
  const a = take(mulberry32(1), 50);
  const b = take(mulberry32(2), 50);
  assert.notDeepEqual(a, b);
  // Interleaving two generators of the same seed leaves each stream unchanged.
  const g1 = mulberry32(7);
  const g2 = mulberry32(7);
  const inter1 = [];
  const inter2 = [];
  for (let i = 0; i < 100; i++) {
    inter1.push(g1());
    inter2.push(g2());
  }
  assert.deepEqual(inter1, inter2);
  assert.deepEqual(inter1, take(mulberry32(7), 100));
});

test('wr261204-y4.7: mulberry32 is roughly uniform over ten bins', () => {
  const n = 20000;
  const bins = new Array(10).fill(0);
  const next = mulberry32(12345);
  for (let i = 0; i < n; i++) bins[Math.floor(next() * 10)] += 1;
  for (const c of bins) assert.ok(c > 1800 && c < 2200, `bin count ${c} is far from 2000`);
});

test('wr261204-y4.7: seedOf is a deterministic uint32 of its parts', () => {
  const parts = ['u40-120', 60, 1, 'tuning', 17];
  const s = seedOf(...parts);
  assert.ok(isUint32(s), `${s} is not a uint32`);
  assert.equal(seedOf(...parts), s);
  assert.ok(isUint32(seedOf('x')));
  assert.ok(isUint32(seedOf(0)));
});

test('wr261204-y4.7: seedOf is order-sensitive and keeps part boundaries', () => {
  assert.notEqual(seedOf('a', 'b'), seedOf('b', 'a'));
  assert.notEqual(seedOf('a', 'bc'), seedOf('ab', 'c'));
  assert.notEqual(seedOf(1, 23), seedOf(12, 3));
  assert.notEqual(seedOf('link', 60, 1), seedOf('link', 60, 2));
  assert.notEqual(seedOf('link', 60, 1), seedOf('link', 30, 1));
  assert.notEqual(seedOf('a'), seedOf('a', 'a'));
});

test('wr261204-y4.7: seedOf delimits parts by length and tells a number from its string', () => {
  assert.notEqual(seedOf('a', 'sb'), seedOf('as', 'b'));
  assert.notEqual(seedOf(1), seedOf('1'));
});

test('wr261204-y4.7: seedOf uses all 32 bits: some seed is at least 2^31, every one an integer below 2^32', () => {
  const seeds = Array.from({ length: 1000 }, (_, i) => seedOf('x', i));
  assert.ok(seeds.every((s) => Number.isInteger(s) && s >= 0 && s < 2 ** 32));
  assert.ok(seeds.some((s) => s >= 2 ** 31));
});

test('wr261204-y4.7: seedOf tells negative walk indices from positive ones and gives distinct seeds per walk', () => {
  // Warm-up walks have k < 0: walk -1 and walk 1 must not share a seed.
  for (let k = 1; k <= 3; k++) {
    assert.notEqual(seedOf('c100', 60, 1, 'tuning', -k), seedOf('c100', 60, 1, 'tuning', k));
  }
  const seen = new Set();
  for (let k = -3; k < 1000; k++) seen.add(seedOf('bursty', 30, 2, 'heldOut', k));
  assert.equal(seen.size, 1003);
});

test('wr261204-y4.7: seedOf refuses a part that is neither a string nor a safe integer', () => {
  for (const bad of [1.5, Number.NaN, Infinity, 2 ** 53, null, undefined, true, {}, [], 10n]) {
    assert.throws(() => seedOf('ok', bad), undefined, `accepted ${String(bad)}`);
  }
  // Positive controls: negative and large safe integers are accepted.
  assert.ok(isUint32(seedOf('ok', -1)));
  assert.ok(isUint32(seedOf('ok', Number.MAX_SAFE_INTEGER)));
  assert.ok(isUint32(seedOf('ok', '')));
});

const PHASE_ROW = { row_key: 'turn', link: 'c100', rate_hz: 60, k: 7 };

test('keyPhases gives the first n draws of the phase seed of (row_key, link, rate_hz, k) [wr261204-z1b.2]', () => {
  const got = keyPhases(PHASE_ROW, 5);
  assert.equal(got.length, 5);
  assert.deepEqual(got, take(mulberry32(seedOf('phase', 'turn', 'c100', 60, 7)), 5));
  for (const v of got) assert.ok(v >= 0 && v < 1, `${v} is outside [0, 1)`);
  // A shorter n is a prefix of the same stream.
  assert.deepEqual(keyPhases(PHASE_ROW, 2), got.slice(0, 2));
  assert.deepEqual(keyPhases(PHASE_ROW, 1), [got[0]]);
});

test('keyPhases gives the same phases for the same input, whatever arm the row carries [wr261204-z1b.2]', () => {
  assert.deepEqual(keyPhases({ ...PHASE_ROW }, 8), keyPhases({ ...PHASE_ROW }, 8));
  assert.deepEqual(
    keyPhases({ ...PHASE_ROW, arm: 'control' }, 8),
    keyPhases({ ...PHASE_ROW, arm: 'treatment' }, 8),
  );
  assert.deepEqual(keyPhases({ ...PHASE_ROW, arm: 'control' }, 8), keyPhases(PHASE_ROW, 8));
});

test('keyPhases: another k, link, rate or row_key gives another first draw [wr261204-z1b.2]', () => {
  const first = keyPhases(PHASE_ROW, 1)[0];
  const others = [
    { ...PHASE_ROW, k: 8 },
    { ...PHASE_ROW, k: 0 },
    { ...PHASE_ROW, link: 'u40-120' },
    { ...PHASE_ROW, rate_hz: 30 },
    { ...PHASE_ROW, row_key: 'press' },
  ];
  for (const row of others) {
    const other = keyPhases(row, 1)[0];
    assert.notEqual(other, first, `${JSON.stringify(row)} draws the same first phase`);
    assert.equal(other, mulberry32(seedOf('phase', row.row_key, row.link, row.rate_hz, row.k))());
  }
});

test('keyPhases: over k 0..9999 each decile of the first draw holds 1000 +/- 120 [wr261204-z1b.2]', () => {
  const bins = new Array(10).fill(0);
  for (let k = 0; k < 10000; k += 1) {
    const [v] = keyPhases({ row_key: 'turn', link: 'c100', rate_hz: 60, k }, 1);
    assert.ok(v >= 0 && v < 1, `k ${k}: ${v} is outside [0, 1)`);
    bins[Math.floor(v * 10)] += 1;
  }
  for (const [i, c] of bins.entries()) {
    assert.ok(c >= 880 && c <= 1120, `decile ${i} holds ${c}`);
  }
});
