// disk.mjs: the plan's estimated disk use and the refusal when it does not fit above the free-disk floor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  estimateDiskBytes,
  FRAME_BYTES_PER_WALK,
  HOST_METRICS_SAMPLE_BYTES,
  MIN_FREE_BYTES,
  PROMETHEUS_BYTES_PER_HOUR,
  refusal,
  STDB_BYTES_PER_CELL,
  WARMUPS_PER_CELL,
} from './disk.mjs';

const NIGHT = { walks: 10000, cells: 200, minutes: 600, sidecar: true };

test('the disk constants carry the measured sizes and the 5 GB floor [wr261204-z1a.3]', () => {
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

test('a 10-hour night with the sidecar estimates 20,115,400,000 bytes [wr261204-z1a.3]', () => {
  const bytes = estimateDiskBytes(NIGHT);
  assert.equal(bytes, 20_115_400_000);
  assert.ok(Number.isInteger(bytes));
});

test('the same night without the sidecar drops the Prometheus hours [wr261204-z1a.3]', () => {
  assert.equal(estimateDiskBytes({ ...NIGHT, sidecar: false }), 14_115_400_000);
});

test('host metrics count one sample a minute plus the start and end samples [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, sidecar: false };
  assert.equal(estimateDiskBytes({ ...base, minutes: 0 }), 38_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 60 }), 1_196_600_000);
  assert.equal(estimateDiskBytes({ ...base, minutes: 600 }), 11_618_600_000);
});

test('a part minute rounds up to a whole sample and a part hour to a whole Prometheus hour [wr261204-z1a.3]', () => {
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 600.5 }), 20_734_700_000);
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 601 }), 20_734_700_000);
  assert.equal(estimateDiskBytes({ ...NIGHT, minutes: 599.5 }), 20_115_400_000);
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
  assert.equal(estimateDiskBytes({ ...base, walks: 1 }) - estimateDiskBytes(base), 28_000);
});

test('each cell adds its three warm-up walks of frames and its database [wr261204-z1a.3]', () => {
  const base = { walks: 0, cells: 0, minutes: 0, sidecar: false };
  assert.equal(
    estimateDiskBytes({ ...base, cells: 1 }) - estimateDiskBytes(base),
    3 * 28_000 + 11_000_000,
  );
});

test('free space exactly the estimate plus the floor is admitted [wr261204-z1a.3]', () => {
  assert.equal(
    refusal({ freeBytes: 20_115_400_000 + 5_368_709_120, estimateBytes: 20_115_400_000 }),
    null,
  );
});

test('one byte short of the estimate plus the floor is refused naming both amounts in GB [wr261204-z1a.3]', () => {
  const message = refusal({
    freeBytes: 20_115_400_000 + 5_368_709_120 - 1,
    estimateBytes: 20_115_400_000,
  });
  assert.equal(typeof message, 'string');
  assert.ok(message.includes('20.1 GB'), message);
  assert.ok(message.includes('25.5 GB'), message);
});

test('free space below the estimate is refused and far above it is admitted [wr261204-z1a.3]', () => {
  const short = refusal({ freeBytes: 12_000_000_000, estimateBytes: 20_115_400_000 });
  assert.equal(typeof short, 'string');
  assert.ok(short.includes('20.1 GB'), short);
  assert.ok(short.includes('12.0 GB'), short);
  assert.equal(refusal({ freeBytes: 400_000_000_000, estimateBytes: 20_115_400_000 }), null);
});
