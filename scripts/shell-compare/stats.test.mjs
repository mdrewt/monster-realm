import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acrossRuns,
  cell,
  cpuPercent,
  fixed,
  frameSummary,
  median,
  mib,
  percentile,
} from './stats.mjs';

const oneToN = (n) => Array.from({ length: n }, (_, i) => i + 1);
// 1..20 in a fixed scrambled order.
const scrambled20 = [7, 19, 2, 14, 20, 1, 11, 5, 16, 9, 3, 18, 12, 6, 15, 10, 4, 17, 8, 13];

test('median of an odd count is the middle value of the sorted list', () => {
  assert.equal(median([3, 1, 2]), 2);
});

test('median of an even count is the mean of the two middle values', () => {
  // sorted 1 2 3 4: (2 + 3) / 2
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test('median sorts numerically, not as text', () => {
  // numeric 9 10 100 -> 10; as text "10" "100" "9" -> 100
  assert.equal(median([100, 9, 10]), 10);
  // numeric 2 9 10 100 -> (9 + 10) / 2; as text "10" "100" "2" "9" -> (100 + 2) / 2
  assert.equal(median([10, 100, 2, 9]), 9.5);
});

test('median of one value is that value', () => {
  assert.equal(median([42]), 42);
});

test('median does not modify its argument', () => {
  const values = [5, 3, 9, 1];
  median(values);
  assert.deepEqual(values, [5, 3, 9, 1]);
});

test('median refuses an empty list', () => {
  assert.throws(() => median([]));
});

test('median refuses a value that is not a finite number', () => {
  assert.throws(() => median([1, Number.NaN]));
  assert.throws(() => median([1, Number.POSITIVE_INFINITY]));
  assert.throws(() => median([1, Number.NEGATIVE_INFINITY]));
  assert.throws(() => median([1, '2']));
  assert.throws(() => median([1, undefined]));
});

test('percentile 95 of the values 1 to 20 is 19', () => {
  // ceil(0.95 * 20) - 1 = 18 -> sorted[18] = 19
  assert.equal(percentile(oneToN(20), 95), 19);
});

test('percentile 95 of the values 1 to 100 is 95', () => {
  assert.equal(percentile(oneToN(100), 95), 95);
});

test('percentile of a whole-number rank takes that rank, with no rounding overshoot', () => {
  // 7 % of 100 values is exactly rank 7 (7/100 * 100 evaluates to 7.000000000000001 in floats)
  assert.equal(percentile(oneToN(100), 7), 7);
  // 55 % of 100 values is exactly rank 55
  assert.equal(percentile(oneToN(100), 55), 55);
});

test('percentile 100 is the largest value', () => {
  assert.equal(percentile([4, 8, 15, 16, 23, 42], 100), 42);
});

test('percentile of one value is that value at any percent', () => {
  assert.equal(percentile([7], 1), 7);
  assert.equal(percentile([7], 50), 7);
  assert.equal(percentile([7], 100), 7);
});

test('percentile sorts unsorted input before taking the rank', () => {
  // sorted 1 2 3 4 5; ceil(0.4 * 5) - 1 = 1 -> 2 (the unsorted list holds 1 there)
  assert.equal(percentile([5, 1, 4, 2, 3], 40), 2);
  assert.equal(percentile(scrambled20, 95), 19);
});

test('percentile sorts numerically, not as text', () => {
  // numeric 9 10 100; ceil(0.34 * 3) - 1 = 1 -> 10 (as text "10" "100" "9" -> 100)
  assert.equal(percentile([100, 9, 10], 34), 10);
  // as text the largest would be 9
  assert.equal(percentile([100, 9, 10], 100), 100);
});

test('percentile takes the nearest rank at a boundary', () => {
  // 4 values: 50 % -> ceil(2) - 1 = 1 -> 20; 51 % -> ceil(2.04) - 1 = 2 -> 30
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 51), 30);
  // 25 % -> ceil(1) - 1 = 0 -> 10
  assert.equal(percentile([10, 20, 30, 40], 25), 10);
});

test('percentile refuses a percent of 0 or less or above 100', () => {
  assert.throws(() => percentile([1, 2, 3], 0));
  assert.throws(() => percentile([1, 2, 3], -5));
  assert.throws(() => percentile([1, 2, 3], 100.5));
  assert.throws(() => percentile([1, 2, 3], Number.NaN));
});

test('percentile refuses an empty list and a value that is not a finite number', () => {
  assert.throws(() => percentile([], 50));
  assert.throws(() => percentile([1, Number.NaN], 50));
});

test('frameSummary counts the frames and reads median, 95th percentile and longest', () => {
  const summary = frameSummary(scrambled20);
  assert.equal(summary.frames, 20);
  assert.equal(summary.medianMs, 10.5);
  assert.equal(summary.p95Ms, 19);
  assert.equal(summary.maxMs, 20);
});

test('frameSummary frames a second is 1000 times the count over the sum of the intervals', () => {
  // 4 intervals summing to 100 ms: 1000 * 4 / 100 = 40
  assert.equal(frameSummary([10, 20, 30, 40]).framesPerSecond, 40);
  // 20 intervals 1..20 sum to 210: 20000 / 210
  assert.equal(frameSummary(scrambled20).framesPerSecond, 20000 / 210);
});

test('frameSummary counts only intervals strictly longer than 1000/30 ms', () => {
  // 33 and exactly 1000/30 are not counted; 33.4 and 50 are
  const summary = frameSummary([16, 33, 1000 / 30, 33.4, 50]);
  assert.equal(summary.over33Ms, 2);
});

test('frameSummary counts no hitch in a run of short frames', () => {
  assert.equal(frameSummary([16, 17, 16, 33]).over33Ms, 0);
});

test('frameSummary refuses an empty run', () => {
  assert.throws(() => frameSummary([]));
});

test('cpuPercent is 100 times CPU time over wall time', () => {
  assert.equal(cpuPercent(500, 1000), 50);
  // two processors busy for the whole window
  assert.equal(cpuPercent(2000, 1000), 200);
  assert.equal(cpuPercent(0, 1000), 0);
});

test('cpuPercent refuses a window with no time passed', () => {
  assert.throws(() => cpuPercent(10, 0));
  assert.throws(() => cpuPercent(10, -1));
  assert.throws(() => cpuPercent(10, Number.NaN));
});

test('acrossRuns gives the count, median, lowest and highest', () => {
  assert.deepEqual(acrossRuns([3, 1, 2]), { runs: 3, median: 2, min: 1, max: 3 });
});

test('acrossRuns orders numerically, not as text', () => {
  // numeric 9 10 100; as text the lowest would be 10 and the highest 9
  assert.deepEqual(acrossRuns([10, 100, 9]), { runs: 3, median: 10, min: 9, max: 100 });
  assert.deepEqual(acrossRuns([4, 1]), { runs: 2, median: 2.5, min: 1, max: 4 });
});

test('fixed prints the given number of decimals, trailing zeros kept', () => {
  assert.equal(fixed(2, 1), '2.0');
  assert.equal(fixed(3.14159, 2), '3.14');
  assert.equal(fixed(12.7, 0), '13');
});

test('cell prints the median with the lowest and highest', () => {
  assert.equal(cell([3, 1, 2], 1), '2.0 (1.0 to 3.0)');
  assert.equal(cell([1, 2], 1), '1.5 (1.0 to 2.0)');
  assert.equal(cell([100, 9, 10], 0), '10 (9 to 100)');
});

test('mib converts bytes to mebibytes', () => {
  assert.equal(mib(1048576), 1);
  assert.equal(mib(3 * 1048576), 3);
  assert.equal(mib(524288), 0.5);
  assert.equal(mib(0), 0);
});
