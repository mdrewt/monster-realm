// disk.mjs: the plan's estimated disk use and the refusal when it does not fit above the free-disk floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  estimateDiskBytes,
  FRAME_BYTES_PER_WALK,
  HOST_METRICS_SAMPLE_BYTES,
  MIN_FREE_BYTES,
  PROMETHEUS_BYTES_PER_HOUR,
  planDiskBytes,
  refusal,
  STDB_BYTES_PER_CELL,
  WARMUPS_PER_CELL,
  WS_BYTES_PER_WALK,
} from './disk.mjs';

const NIGHT = { walks: 10000, cells: 200, minutes: 600, sidecar: true };

test('the disk constants carry the measured sizes and the 5 GiB floor [wr261204-z1a.3]', () => {
  assert.deepEqual(
    {
      FRAME_BYTES_PER_WALK,
      STDB_BYTES_PER_CELL,
      HOST_METRICS_SAMPLE_BYTES,
      PROMETHEUS_BYTES_PER_HOUR,
      MIN_FREE_BYTES,
      WARMUPS_PER_CELL,
    },
    {
      FRAME_BYTES_PER_WALK: 28_000,
      STDB_BYTES_PER_CELL: 11_000_000,
      HOST_METRICS_SAMPLE_BYTES: 19_300_000,
      PROMETHEUS_BYTES_PER_HOUR: 600_000_000,
      MIN_FREE_BYTES: 5_368_709_120,
      WARMUPS_PER_CELL: 3,
    },
  );
});

test('a 10-hour night with the sidecar estimates 20,179,000,000 bytes [wr261204-z1a.3]', () => {
  const bytes = estimateDiskBytes(NIGHT);
  assert.equal(bytes, 20_179_000_000);
  assert.ok(Number.isInteger(bytes));
});

test('the same night without the sidecar drops the Prometheus hours [wr261204-z1a.3]', () => {
  assert.equal(estimateDiskBytes({ ...NIGHT, sidecar: false }), 14_179_000_000);
});

test('host metrics count one sample a minute plus the start and end samples [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: false };
  assert.equal(estimateDiskBytes({ ...base, minutes: 0 }), 38_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 60 }), 1_196_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 600 }), 11_618_600_000);
});

test('a part minute rounds up to a whole sample and a part hour to a whole Prometheus hour [wr261204-z1a.3]', () => {
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 600.5 }), 20_798_300_000);
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 601 }), 20_798_300_000);
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 599.5 }), 20_179_000_000);
});

test('the Prometheus term is whole hours: 60 minutes is one hour, 61 is two [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: true };
  assert.equal(estimateDiskBytes({ ...base, minutes: 0 }), 38_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 1 }), 657_900_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 60 }), 1_796_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 61 }), 2_415_900_000);
});

test('each counted walk adds one walk of frames [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, minutes: 0, sidecar: false };
  assert.equal(estimateDiskBytes({ ...base, walks: 1 }) - estimateDiskBytes(base), 34_000);
});

test('each cell adds its three warm-up walks of frames and its database [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, minutes: 0, sidecar: false };
  assert.equal(
    estimateDiskBytes({ ...base, cells: 1 }) - estimateDiskBytes(base),
    3 * 34_000 + 11_000_000,
  );
});

test('free space exactly the estimate plus the floor is admitted [wr261204-z1a.3]', () => {
  assert.equal(
    refusal({ freeBytes: 20_179_000_000 + 5_368_709_120, estimateBytes: 20_179_000_000 }),
    null,
  );
});

test('one byte short of the estimate plus the floor is refused naming both amounts in GB [wr261204-z1a.3]', () => {
  const message = refusal({
    freeBytes: 20_179_000_000 + 5_368_709_120 - 1,
    estimateBytes: 20_179_000_000,
  });
  assert.equal(typeof message, 'string');
  assert.ok(message.includes('20.2 GB'), message);
  assert.ok(message.includes('25.5 GB'), message);
});

test('free space below the estimate is refused and far above it is admitted [wr261204-z1a.3]', () => {
  const short = refusal({ freeBytes: 12_000_000_000, estimateBytes: 20_179_000_000 });
  assert.equal(typeof short, 'string');
  assert.ok(short.includes('20.2 GB'), short);
  assert.ok(short.includes('12.0 GB'), short);
  assert.equal(refusal({ freeBytes: 400_000_000_000, estimateBytes: 20_179_000_000 }), null);
});

test("the estimate counts B's message log per walk, warm-ups included [wr261204-z1b.3]", () => {
  assert.equal(WS_BYTES_PER_WALK, 6_000);
  const base = { walks: 10, cells: 2, minutes: 0, sidecar: false };
  // (10 + 6) * 34_000 + 2 * 11_000_000 + 2 * 19_300_000
  assert.equal(estimateDiskBytes(base), 61_144_000);
  assert.equal(estimateDiskBytes({ ...base, walks: 11 }) - estimateDiskBytes(base), 34_000);
});

/** A cell for planDiskBytes: `r` walks still to run, `s` planned seconds. */
const cell = (r, s) => ({ r, s });
const remaining = (c) => c.r;
const seconds = (c) => c.s;
const plan = (slots, sidecar) => planDiskBytes({ slots, remaining, seconds, sidecar });

test('a slot lasts as long as its longest cell: 600 s and 60 s is 10 minutes [wr261204-z1a.3]', () => {
  assert.equal(plan([[cell(10, 600), cell(0, 60)]], false).minutes, 10);
  assert.equal(plan([[cell(0, 60), cell(10, 600)]], false).minutes, 10);
});

test('slots add their longest cells: [[60 s], [120 s, 30 s]] is 3 minutes [wr261204-z1a.3]', () => {
  assert.equal(plan([[cell(5, 60)], [cell(5, 120), cell(5, 30)]], false).minutes, 3);
});

test('an empty slot beside full ones adds no time and no cells [wr261204-z1a.3]', () => {
  const result = plan([[], [cell(4, 120)]], false);
  assert.equal(result.minutes, 2);
  assert.equal(result.cells, 1);
  assert.equal(result.walks, 4);
});

test('a slot of 90 s is 1.5 minutes, left unrounded for the estimate [wr261204-z1a.3]', () => {
  assert.equal(plan([[cell(1, 90)]], false).minutes, 1.5);
});

test('walks sum the remaining walks and cells count every cell over all slots [wr261204-z1a.3]', () => {
  const result = plan([[cell(10, 600), cell(0, 60)], [cell(7, 30)]], false);
  assert.equal(result.walks, 17);
  assert.equal(result.cells, 3);
});

test('one slot of 600 s and 60 s with 10 and 0 walks left plans 854,144,000 bytes with the sidecar [wr261204-z1a.3]', () => {
  assert.deepEqual(plan([[cell(10, 600), cell(0, 60)]], true), {
    walks: 10,
    cells: 2,
    minutes: 10,
    bytes: 854_144_000,
  });
});

test('the same slot without the sidecar plans 254,144,000 bytes [wr261204-z1a.3]', () => {
  assert.equal(plan([[cell(10, 600), cell(0, 60)]], false).bytes, 254_144_000);
});

test('[[60 s], [120 s, 30 s]] with five walks each plans 130,316,000 bytes without the sidecar [wr261204-z1a.3]', () => {
  assert.deepEqual(plan([[cell(5, 60)], [cell(5, 120), cell(5, 30)]], false), {
    walks: 15,
    cells: 3,
    minutes: 3,
    bytes: 130_316_000,
  });
});

test('bytes equal estimateDiskBytes of the planned walks, cells, minutes and sidecar [wr261204-z1a.3]', () => {
  const slots = [[cell(12, 400), cell(3, 900)], [cell(0, 45)], [cell(8, 3700)]];
  for (const sidecar of [true, false]) {
    const result = plan(slots, sidecar);
    assert.equal(
      result.bytes,
      estimateDiskBytes({
        walks: result.walks,
        cells: result.cells,
        minutes: result.minutes,
        sidecar,
      }),
    );
  }
  assert.notEqual(plan(slots, true).bytes, plan(slots, false).bytes);
});

test('no slots, or only empty slots, plan nothing and zero bytes [wr261204-z1a.3]', () => {
  const none = { walks: 0, cells: 0, minutes: 0, bytes: 0 };
  assert.deepEqual(plan([], true), none);
  assert.deepEqual(plan([[], []], true), none);
});

test('one cell with no walks left and no seconds still counts its warm-ups, database and samples [wr261204-z1a.3]', () => {
  assert.deepEqual(plan([[cell(0, 0)]], false), {
    walks: 0,
    cells: 1,
    minutes: 0,
    bytes: 49_702_000,
  });
});
