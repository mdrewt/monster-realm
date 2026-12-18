// The plan of the overnight experiment as data and rules (docs/net-experiment.md): the night's
// arms, rows and cells, the slots and lanes they run in, the night's length, the calibration's
// lane choice, and the runner's watchdog figures. Pure: no clock, no files.
import { createHash } from 'node:crypto';
import { lateP99 } from './rows.mjs';
import { median, percentile } from './stats.mjs';

export const VARIANTS = Object.freeze(
  [75, 90, 95].map((percentile) => Object.freeze({ name: `P${percentile}`, percentile })),
);

const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const RATES = [60, 30];

function group(stage, part, protocol, link, rateHz, walks, variants, extra = {}) {
  const g = {
    stage,
    part,
    protocol,
    link,
    rateHz,
    pass: 1,
    split: 'tuning',
    stall: null,
    switchAfterJoin: false,
    walks,
    variants,
    ...extra,
  };
  return { id: idOf(g), ...g };
}

const idOf = (g) =>
  [g.stage, g.part, g.link, g.rateHz, `p${g.pass}`, g.split, g.stall ?? 'nostall'].join('.');

/** The night's arms: each row runs once on each build, the watcher off on head in O. */
export const ARMS = Object.freeze(
  [
    { arm: 'O', build: 'head', watcher: 'off' },
    { arm: 'W1', build: 'db32b1a7', watcher: 'on' },
    { arm: 'W2', build: 'head', watcher: 'on' },
  ].map((a) => Object.freeze(a)),
);
const ARM_NAMES = ARMS.map((a) => a.arm);

/**
 * The night's rows on their own protocols, each run in every arm: press and turn on the six rig
 * links, the five stalls on local, the switch on four links, each at 60 and 30 Hz.
 */
export function nightGroups() {
  const each = (links, make) => links.flatMap((link) => RATES.map((rate) => make(link, rate)));
  const night = (part, protocol, rowKey, link, rate, walks, extra = {}) =>
    group('night', part, protocol, link, rate, walks, ['P95'], {
      row_key: rowKey,
      arms: ARM_NAMES,
      ...extra,
    });
  return [
    ...each(RIG_LINKS, (link, rate) => night('press', 'press', 'press', link, rate, 50)),
    ...each(RIG_LINKS, (link, rate) => night('turn', 'turn', 'turn', link, rate, 200)),
    ...STALLS.flatMap((stall) =>
      RATES.map((rate) => night('stall', 'turn', `stall:${stall}`, 'local', rate, 100, { stall })),
    ),
    ...each(SWITCH_LINKS, (link, rate) =>
      night('switch', 'turn', 'switch', link, rate, 20, { switchAfterJoin: true }),
    ),
  ];
}

/** The night's cells: each group's three arms next to each other, in the order of ARMS. */
export function nightCells(groups) {
  return groups.flatMap((g) =>
    ARMS.map(({ arm, build, watcher }) => ({
      ...g,
      arm,
      build,
      watcher,
      variant: 'P95',
      percentile: 95,
      cellId: `${idOf(g)}.${arm}`,
    })),
  );
}

/** The verdict's cells: one per group, by its row, link and frame rate. */
export function scheduledCells(groups) {
  return groups.map((g) => ({ row_key: g.row_key, link: g.link, rate_hz: g.rateHz }));
}

/** The cells of a list of groups, group by group; pass 2 lists a group's variants in reverse. */
export function cellsOf(groups) {
  return groups.flatMap((g) => {
    const variants = g.pass === 2 ? [...g.variants].reverse() : g.variants;
    return variants.map((variant) => ({
      ...g,
      variant,
      percentile: VARIANTS.find((v) => v.name === variant).percentile,
      cellId: `${idOf(g)}.${variant}`,
    }));
  });
}

/** Slot s is the next `lanes` cells; the cell at place p of slot s runs in lane (p + s) mod lanes. */
export function slots(cells, lanes) {
  if (!(Number.isInteger(lanes) && lanes >= 1))
    throw new Error('a lane count is an integer of 1 or more');
  const out = [];
  for (let s = 0; s * lanes < cells.length; s += 1) {
    out.push(
      cells
        .slice(s * lanes, (s + 1) * lanes)
        .map((cell, p) => ({ ...cell, slot: s, lane: (p + s) % lanes })),
    );
  }
  return out;
}

const walkSeconds = (g, timings) => timings.walkS[g.stall ? 'stall' : g.protocol];
const cellSeconds = (g, timings) => g.walks * walkSeconds(g, timings) + timings.setupS;

/** The wall minutes a list of groups takes at a lane count: a group runs once per arm or variant. */
export function projectMinutes(groups, lanes, timings) {
  const seconds = groups.reduce(
    (sum, g) => sum + (g.arms ?? g.variants).length * cellSeconds(g, timings),
    0,
  );
  return seconds / 60 / lanes;
}

/** The slots still to run: finished cells removed, empty slots dropped. */
export function pendingCells(slotsList, finished) {
  return slotsList
    .map((slot) => slot.filter((cell) => !finished.has(cell.cellId)))
    .filter((slot) => slot.length > 0);
}

/** The first counted walk without a row, or null when every walk has one. */
export function nextWalk(walks, doneKs) {
  for (let k = 0; k < walks; k += 1) if (!doneKs.has(k)) return k;
  return null;
}

/** A cell is stalled at twice its planned duration. */
export function cellDeadlineMs(cell, timings) {
  return 2 * cellSeconds(cell, timings) * 1000;
}

export function progressLine({ done, failed, total, walksDone, elapsedMs, projectedEndMs, now }) {
  const minutes = Math.floor(elapsedMs / 60000);
  const elapsed = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
  return [
    new Date(now).toISOString(),
    `cells ${done}/${total}`,
    `failed ${failed}`,
    `walks ${walksDone}`,
    `elapsed ${elapsed}`,
    `projected end ${new Date(projectedEndMs).toISOString()}`,
  ].join(' | ');
}

/** Whether a lane's last three finished cells all failed or stalled. */
export function breaker(history, lane) {
  const last = history.filter((h) => h.lane === lane).slice(-3);
  return last.length === 3 && last.every((h) => h.state !== 'done');
}

/**
 * The CPUs of each lane and of everything else. Lane i takes `perLane` from the top of the
 * list down, the same ones at every lane count; at least two are left for the rest.
 */
export function pinning(lanes, cpus, { perLane = 3 } = {}) {
  if (!(Number.isInteger(lanes) && lanes >= 1))
    throw new Error('a lane count is an integer of 1 or more');
  if (lanes * perLane > cpus.length - 2) {
    throw new Error(
      `${lanes} lanes of ${perLane} CPUs do not leave 2 of ${cpus.length} for the rest`,
    );
  }
  const top = [...cpus].sort((a, b) => b - a);
  return {
    lanes: Array.from({ length: lanes }, (_, i) =>
      top.slice(i * perLane, (i + 1) * perLane).sort((a, b) => a - b),
    ),
    rest: top.slice(lanes * perLane).sort((a, b) => a - b),
  };
}

const sumHists = (rows) =>
  rows.reduce((sum, r) => r.late_hist.map((n, i) => n + (sum[i] ?? 0)), []);

/** The calibration's four figures over the counted walks of one run. */
export function summariseCalibration(rows) {
  const counted = rows.filter((r) => !r.warmup);
  const firstPx = counted
    .filter((r) => r.c_first_px && r.first_px_ms !== null)
    .map((r) => r.first_px_ms);
  const longFrames = counted.reduce((n, r) => n + r.long_frames_a + r.long_frames_b, 0);
  const frames = counted.reduce((n, r) => n + (r.frames_a ?? 0) + (r.frames_b ?? 0), 0);
  return {
    walks: counted.length,
    longFrameShare:
      counted.length === 0
        ? null
        : counted.filter((r) => r.long_frames_a + r.long_frames_b > 0).length / counted.length,
    firstPxMedian: firstPx.length === 0 ? null : median(firstPx),
    firstPxP95: firstPx.length === 0 ? null : percentile(firstPx, 95),
    lateP99: lateP99(sumHists(counted)),
    longFramesPer1000: frames === 0 ? null : (1000 * longFrames) / frames,
  };
}

const DEFAULT_TOLERANCES = {
  longFrameSharePp: 1,
  firstPxMedianMs: 5,
  firstPxP95Ms: 5,
  lateP99Ms: 2,
};
// A share's tolerance is in percentage points; the float sum of two shares is given 1e-9.
const SLACK = 1e-9;

function within(summary, baseline, tol, { bothWays = false } = {}) {
  const late = summary.lateP99 - baseline.lateP99;
  return (
    Math.abs(summary.longFrameShare - baseline.longFrameShare) <=
      tol.longFrameSharePp / 100 + SLACK &&
    Math.abs(summary.firstPxMedian - baseline.firstPxMedian) <= tol.firstPxMedianMs + SLACK &&
    Math.abs(summary.firstPxP95 - baseline.firstPxP95) <= tol.firstPxP95Ms + SLACK &&
    (bothWays ? Math.abs(late) : late) <= tol.lateP99Ms + SLACK
  );
}

/**
 * The lane count for the night: the largest count L such that L and every smaller count stay
 * within the tolerances of the 1-lane baseline; 1 when the two 1-lane runs differ by more than
 * the tolerances themselves, or when the smallest count fails.
 */
export function chooseLanes({ baseline, baselineRuns, counts, tolerances = DEFAULT_TOLERANCES }) {
  const tol = { ...DEFAULT_TOLERANCES, ...tolerances };
  const passes = [...counts]
    .sort((a, b) => a.lanes - b.lanes)
    .map((c) => ({ lanes: c.lanes, pass: within(c.summary, baseline, tol) }));
  if (!within(baselineRuns[1], baselineRuns[0], tol, { bothWays: true })) {
    return { lanes: 1, reason: 'baseline-unstable', passes };
  }
  let lanes = 1;
  for (const p of passes) {
    if (!p.pass) break;
    lanes = p.lanes;
  }
  return { lanes, reason: lanes === 1 ? 'none-passed' : 'ok', passes };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value;
}

/** A SHA-256 of the value's JSON with every object's keys sorted. */
export function planHash(value) {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)), 'utf8')
    .digest('hex');
}
