// The arithmetic of the comparison, with no I/O: what one run's samples reduce to, and what
// several runs of one cell reduce to. `docs/local-play.md` section 2 states its figures by these
// rules.

/** The values in rising order; rejects an empty list or a value that is not a finite number. */
function sorted(values) {
  if (values.length === 0) throw new Error('no values');
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`not a finite number: ${String(value)}`);
    }
  }
  return [...values].sort((a, b) => a - b);
}

/** The middle value; the mean of the two middle values of an even count. */
export function median(values) {
  const order = sorted(values);
  const mid = order.length >> 1;
  return order.length % 2 === 1 ? order[mid] : (order[mid - 1] + order[mid]) / 2;
}

/**
 * The nearest-rank percentile: the smallest value with at least `percent` per cent of the values
 * at or below it. `percent` is above 0 and at most 100.
 */
export function percentile(values, percent) {
  if (!(percent > 0 && percent <= 100)) throw new Error(`no percentile ${percent}`);
  const order = sorted(values);
  // The product first: `percent / 100` is not exact, and a whole-number rank must stay whole.
  return order[Math.ceil((percent * order.length) / 100) - 1];
}

/** One run's frame intervals (milliseconds between successive animation frames) reduced. */
export function frameSummary(intervals) {
  const order = sorted(intervals);
  const total = order.reduce((sum, value) => sum + value, 0);
  return {
    frames: order.length,
    medianMs: median(order),
    p95Ms: percentile(order, 95),
    maxMs: order[order.length - 1],
    framesPerSecond: (1000 * order.length) / total,
    // Intervals of more than two 60 Hz frames: what a player sees as a hitch.
    over33Ms: order.filter((value) => value > 1000 / 30).length,
  };
}

/** CPU time over wall time as a percentage of one processor: 100 is one processor kept busy. */
export function cpuPercent(cpuMs, wallMs) {
  if (!(wallMs > 0)) throw new Error('no time passed');
  return (100 * cpuMs) / wallMs;
}

/** Several runs' values of one measure: the median and the spread (lowest and highest). */
export function acrossRuns(values) {
  const order = sorted(values);
  return { runs: order.length, median: median(order), min: order[0], max: order[order.length - 1] };
}

/** A number as the record prints it: `digits` decimals, trailing zeros kept. */
export function fixed(value, digits) {
  return value.toFixed(digits);
}

/** "median (min to max)" as the record prints a cell of several runs. */
export function cell(values, digits) {
  const { median: mid, min, max } = acrossRuns(values);
  return `${fixed(mid, digits)} (${fixed(min, digits)} to ${fixed(max, digits)})`;
}

/** Bytes as mebibytes. */
export const mib = (bytes) => bytes / (1024 * 1024);
