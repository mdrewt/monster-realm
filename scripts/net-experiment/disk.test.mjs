// disk.mjs: the plan's estimated disk use and the refusal when it does not fit above the free-disk floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as disk from './disk.mjs';
import { estimateDiskBytes, planDiskBytes, refusal } from './disk.mjs';

// One walk of frames and B's message log: 28_000 + 6_000.
const WALK = 34_000;
const NIGHT = { walks: 10000, cells: 200, minutes: 600, sidecar: true, databases: 8 };

test('the disk constants carry the measured sizes and the 5 GiB floor [wr261204-z1c.3]', () => {
  assert.deepEqual(
    {
      FRAME_BYTES_PER_WALK: disk.FRAME_BYTES_PER_WALK,
      WS_BYTES_PER_WALK: disk.WS_BYTES_PER_WALK,
      WARMUPS_PER_CELL: disk.WARMUPS_PER_CELL,
      MIN_FREE_BYTES: disk.MIN_FREE_BYTES,
      STDB_BYTES_PER_CELL: disk.STDB_BYTES_PER_CELL,
      HOST_METRICS_BYTES_PER_DATABASE: disk.HOST_METRICS_BYTES_PER_DATABASE,
      HOST_METRICS_MINUTES: disk.HOST_METRICS_MINUTES,
      PROMETHEUS_BYTES_PER_DATABASE_HOUR: disk.PROMETHEUS_BYTES_PER_DATABASE_HOUR,
      PROMETHEUS_MACHINE_BYTES_PER_HOUR: disk.PROMETHEUS_MACHINE_BYTES_PER_HOUR,
    },
    {
      FRAME_BYTES_PER_WALK: 28_000,
      WS_BYTES_PER_WALK: 6_000,
      WARMUPS_PER_CELL: 3,
      MIN_FREE_BYTES: 5_368_709_120,
      STDB_BYTES_PER_CELL: 14_000_000,
      HOST_METRICS_BYTES_PER_DATABASE: 600_000,
      HOST_METRICS_MINUTES: { withSidecar: 5, alone: 1 },
      PROMETHEUS_BYTES_PER_DATABASE_HOUR: 30_000_000,
      PROMETHEUS_MACHINE_BYTES_PER_HOUR: 2_000_000,
    },
  );
  assert.ok(Object.isFrozen(disk.HOST_METRICS_MINUTES));
});

test('the old whole-host constants are gone from disk.mjs [wr261204-z1c.3]', () => {
  assert.equal(disk.HOST_METRICS_SAMPLE_BYTES, undefined);
  assert.equal(disk.PROMETHEUS_BYTES_PER_HOUR, undefined);
  assert.equal('HOST_METRICS_SAMPLE_BYTES' in disk, false);
  assert.equal('PROMETHEUS_BYTES_PER_HOUR' in disk, false);
});

test('a 10-hour night at 8 databases with the sidecar estimates 6,166,000,000 bytes [wr261204-z1c.3]', () => {
  // frames (10000 + 3*200) * 34_000 = 360_400_000; stdb 200 * 14_000_000 = 2_800_000_000;
  // host (600/5 + 2 = 122) * 8 * 600_000 = 585_600_000;
  // prometheus 10 h * (8 * 30_000_000 + 2_000_000) = 2_420_000_000.
  const bytes = estimateDiskBytes(NIGHT);
  assert.equal(bytes, 6_166_000_000);
  assert.ok(Number.isInteger(bytes));
});

test('the same night without the sidecar samples every minute and drops Prometheus [wr261204-z1c.3]', () => {
  // 360_400_000 + 2_800_000_000 + (600 + 2 = 602) * 8 * 600_000 (= 2_889_600_000) + 0.
  assert.equal(estimateDiskBytes({ ...NIGHT, sidecar: false }), 6_050_000_000);
});

test('the same night at 1 database: host and Prometheus scale with databases, frames and stdb do not [wr261204-z1c.3]', () => {
  const one = { ...NIGHT, databases: 1 };
  // 360_400_000 + 2_800_000_000 + 122 * 600_000 (= 73_200_000) + 10 * (30_000_000 + 2_000_000).
  assert.equal(estimateDiskBytes(one), 3_553_600_000);
  // 8 vs 1: 122 * 7 * 600_000 (= 512_400_000) + 10 * 7 * 30_000_000 (= 2_100_000_000).
  assert.equal(estimateDiskBytes(NIGHT) - estimateDiskBytes(one), 2_612_400_000);
  // Without the sidecar: 602 * 7 * 600_000.
  assert.equal(
    estimateDiskBytes({ ...NIGHT, sidecar: false }) - estimateDiskBytes({ ...one, sidecar: false }),
    2_528_400_000,
  );
});

test('a walk and a cell cost the same at 1 database and at 8 [wr261204-z1c.3]', () => {
  for (const databases of [1, 8]) {
    const base = { walks: 0, cells: 0, minutes: 30, sidecar: true, databases };
    assert.equal(estimateDiskBytes({ ...base, walks: 1 }) - estimateDiskBytes(base), WALK);
    assert.equal(
      estimateDiskBytes({ ...base, cells: 1 }) - estimateDiskBytes(base),
      3 * WALK + 14_000_000,
    );
  }
});

test('with the sidecar the host is sampled every 5 minutes plus the start and end samples [wr261204-z1c.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: true, databases: 1 };
  // 2 samples * 600_000, no Prometheus hour.
  assert.equal(estimateDiskBytes({ ...base, minutes: 0 }), 1_200_000);
  // 3 samples * 600_000 + 1 h * 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 5 }), 33_800_000);
  // ceil(5.1/5) = 2, so 4 samples * 600_000 + 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 5.1 }), 34_400_000);
  // 4 samples * 600_000 + 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 10 }), 34_400_000);
});

test('without the sidecar the host is sampled every minute plus the start and end samples [wr261204-z1c.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: false, databases: 1 };
  assert.equal(estimateDiskBytes({ ...base, minutes: 0 }), 1_200_000); // 2 * 600_000
  assert.equal(estimateDiskBytes({ ...base, minutes: 5.1 }), 4_800_000); // (6 + 2) * 600_000
  assert.equal(estimateDiskBytes({ ...base, minutes: 60 }), 37_200_000); // 62 * 600_000
  assert.equal(estimateDiskBytes({ ...base, minutes: 600 }), 361_200_000); // 602 * 600_000
});

test('a part interval rounds up to a whole sample and a part hour to a whole Prometheus hour [wr261204-z1c.3]', () => {
  // 600.5 and 601: ceil(/5) = 121, 123 samples * 8 * 600_000 = 590_400_000; 11 h * 242_000_000
  // = 2_662_000_000; plus 360_400_000 + 2_800_000_000.
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 600.5 }), 6_412_800_000);
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 601 }), 6_412_800_000);
  // 599.5: ceil(119.9) = 120, as 600 minutes.
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 599.5 }), 6_166_000_000);
});

test('the Prometheus term is whole hours: 60 minutes is one hour, 61 is two [wr261204-z1c.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: true, databases: 1 };
  // 3 samples * 600_000 + 1 * 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 1 }), 33_800_000);
  // 14 samples * 600_000 + 1 * 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 60 }), 40_400_000);
  // 15 samples * 600_000 + 2 * 32_000_000.
  assert.equal(estimateDiskBytes({ ...base, minutes: 61 }), 73_000_000);
});

test('each counted walk adds one walk of frames [wr261204-z1c.3]', () => {
  const base = { walks: 0, cells: 0, minutes: 0, sidecar: false, databases: 1 };
  assert.equal(estimateDiskBytes({ ...base, walks: 1 }) - estimateDiskBytes(base), 34_000);
});

test('each cell adds its three warm-up walks of frames and its replica [wr261204-z1c.3]', () => {
  const base = { walks: 0, cells: 0, minutes: 0, sidecar: false, databases: 1 };
  assert.equal(
    estimateDiskBytes({ ...base, cells: 1 }) - estimateDiskBytes(base),
    3 * 34_000 + 14_000_000,
  );
});

test('databases that is not an integer of 1 or more throws; 1 does not [wr261204-z1c.3]', () => {
  const base = { walks: 10, cells: 2, minutes: 30, sidecar: true };
  for (const databases of [0, 1.5, undefined, -1]) {
    assert.throws(() => estimateDiskBytes({ ...base, databases }), Error, String(databases));
  }
  assert.equal(typeof estimateDiskBytes({ ...base, databases: 1 }), 'number');
});

test('free space exactly the estimate plus the floor is admitted [wr261204-z1c.3]', () => {
  assert.equal(
    refusal({ freeBytes: 6_166_000_000 + 5_368_709_120, estimateBytes: 6_166_000_000 }),
    null,
  );
});

test('one byte short of the estimate plus the floor is refused naming both amounts in GB [wr261204-z1c.3]', () => {
  // 6_166_000_000 + 5_368_709_120 - 1 = 11_534_709_119.
  const message = refusal({
    freeBytes: 6_166_000_000 + 5_368_709_120 - 1,
    estimateBytes: 6_166_000_000,
  });
  assert.equal(typeof message, 'string');
  assert.ok(message.includes('6.2 GB'), message);
  assert.ok(message.includes('11.5 GB'), message);
});

test('free space below the estimate is refused and far above it is admitted [wr261204-z1c.3]', () => {
  const short = refusal({ freeBytes: 4_000_000_000, estimateBytes: 6_166_000_000 });
  assert.equal(typeof short, 'string');
  assert.ok(short.includes('6.2 GB'), short);
  assert.ok(short.includes('4.0 GB'), short);
  assert.equal(refusal({ freeBytes: 400_000_000_000, estimateBytes: 6_166_000_000 }), null);
});

test("the estimate counts B's message log per walk, warm-ups included [wr261204-z1c.3]", () => {
  const base = { walks: 10, cells: 2, minutes: 0, sidecar: false, databases: 1 };
  // (10 + 6) * 34_000 + 2 * 14_000_000 + 2 * 600_000.
  assert.equal(estimateDiskBytes(base), 29_744_000);
  assert.equal(estimateDiskBytes({ ...base, walks: 11 }) - estimateDiskBytes(base), 34_000);
});

/** A cell for planDiskBytes: `r` walks still to run, `s` planned seconds. */
const cell = (r, s) => ({ r, s });
const remaining = (c) => c.r;
const seconds = (c) => c.s;
const plan = (slots, sidecar, databases = 1) =>
  planDiskBytes({ slots, remaining, seconds, sidecar, databases });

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

test('one slot of 600 s and 60 s with 10 and 0 walks left plans 95,344,000 bytes with the sidecar at 2 databases [wr261204-z1c.3]', () => {
  // (10 + 6) * 34_000 = 544_000; 2 * 14_000_000; (10/5 + 2 = 4) * 2 * 600_000 = 4_800_000;
  // 1 h * (2 * 30_000_000 + 2_000_000) = 62_000_000.
  assert.deepEqual(plan([[cell(10, 600), cell(0, 60)]], true, 2), {
    walks: 10,
    cells: 2,
    minutes: 10,
    bytes: 95_344_000,
  });
});

test('the same slot without the sidecar plans 42,944,000 bytes at 2 databases [wr261204-z1c.3]', () => {
  // 544_000 + 28_000_000 + (10 + 2 = 12) * 2 * 600_000 (= 14_400_000).
  assert.equal(plan([[cell(10, 600), cell(0, 60)]], false, 2).bytes, 42_944_000);
});

test('[[60 s], [120 s, 30 s]] with five walks each plans 45,816,000 bytes without the sidecar [wr261204-z1c.3]', () => {
  // (15 + 9) * 34_000 = 816_000; 3 * 14_000_000; (3 + 2 = 5) * 600_000 = 3_000_000.
  assert.deepEqual(plan([[cell(5, 60)], [cell(5, 120), cell(5, 30)]], false), {
    walks: 15,
    cells: 3,
    minutes: 3,
    bytes: 45_816_000,
  });
});

test('bytes equal estimateDiskBytes of the planned walks, cells, minutes, sidecar and databases [wr261204-z1c.3]', () => {
  const slots = [[cell(12, 400), cell(3, 900)], [cell(0, 45)], [cell(8, 3700)]];
  for (const sidecar of [true, false]) {
    for (const databases of [1, 8]) {
      const result = plan(slots, sidecar, databases);
      assert.equal(
        result.bytes,
        estimateDiskBytes({
          walks: result.walks,
          cells: result.cells,
          minutes: result.minutes,
          sidecar,
          databases,
        }),
      );
    }
    assert.notEqual(plan(slots, sidecar, 1).bytes, plan(slots, sidecar, 8).bytes);
  }
  assert.notEqual(plan(slots, true).bytes, plan(slots, false).bytes);
});

test('no slots, or only empty slots, plan nothing and zero bytes, databases unchecked [wr261204-z1c.3]', () => {
  const none = { walks: 0, cells: 0, minutes: 0, bytes: 0 };
  assert.deepEqual(plan([], true), none);
  assert.deepEqual(plan([[], []], true), none);
  assert.deepEqual(planDiskBytes({ slots: [], remaining, seconds, sidecar: true }), none);
  assert.deepEqual(planDiskBytes({ slots: [[]], remaining, seconds, sidecar: false }), none);
});

test('one cell with no walks left and no seconds still counts its warm-ups, replica and samples [wr261204-z1c.3]', () => {
  // 3 * 34_000 + 14_000_000 + 2 * 600_000.
  assert.deepEqual(plan([[cell(0, 0)]], false), {
    walks: 0,
    cells: 1,
    minutes: 0,
    bytes: 15_302_000,
  });
});
