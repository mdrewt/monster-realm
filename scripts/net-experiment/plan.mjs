// The plan of the overnight experiment as data and rules (docs/net-experiment.md): the cells of
// each stage, the slots and lanes they run in, the night's length and cuts, the calibration's
// lane choice, stage 2's rules, and the runner's watchdog figures. Pure: no clock, no files.
import { createHash } from 'node:crypto';
import { lateP99 } from './rows.mjs';
import { median, pairedPoissonUpper, pairedRateUpper, percentile } from './stats.mjs';

export const VARIANTS = Object.freeze(
  [75, 90, 95].map((percentile) => Object.freeze({ name: `P${percentile}`, percentile })),
);
const BASELINE = 'P95';
const ALL_VARIANTS = VARIANTS.map((v) => v.name);

/** The jittery set: the links the percentile is judged on. */
export const J = Object.freeze([
  'u40-120',
  'u20-140',
  'heavy-tail',
  'bursty',
  'ramp',
  'loss-stall',
]);
const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
const AGREE_LINKS = ['local', 'c100', 'c150', 'step'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const RATES = [60, 30];

/** The cuts a night may take, in the order they are applied. */
const CUTS = ['no-agree', 'turn-100', 'stall-50', 'turn-60'];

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

/** The watcher's rig rows on their own protocols, for one variant. */
function rigGroups(stage, variant, cuts) {
  const turnWalks = cuts.includes('turn-60') ? 60 : cuts.includes('turn-100') ? 100 : 200;
  const stallWalks = cuts.includes('stall-50') ? 50 : 100;
  const each = (links, make) => links.flatMap((link) => RATES.map((rate) => make(link, rate)));
  return [
    ...each(RIG_LINKS, (link, rate) => group(stage, 'press', 'press', link, rate, 50, [variant])),
    ...each(RIG_LINKS, (link, rate) =>
      group(stage, 'turn', 'turn', link, rate, turnWalks, [variant]),
    ),
    ...STALLS.flatMap((stall) =>
      RATES.map((rate) =>
        group(stage, 'stall', 'turn', 'local', rate, stallWalks, [variant], { stall }),
      ),
    ),
    ...each(SWITCH_LINKS, (link, rate) =>
      group(stage, 'switch', 'turn', link, rate, 20, [variant], { switchAfterJoin: true }),
    ),
  ];
}

/** Stage 1 after the calibration: the rig rows on P95, the pilot, the agreement cells. */
export function stage1Groups({ cuts = [] } = {}) {
  return [
    ...rigGroups('s1', BASELINE, cuts),
    ...J.map((link) => group('s1', 'pilot', 'mix', link, 60, 120, ALL_VARIANTS)),
    ...(cuts.includes('no-agree')
      ? []
      : AGREE_LINKS.map((link) => group('s1', 'agree', 'mix', link, 60, 50, ALL_VARIANTS))),
  ];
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

/** The wall minutes a list of groups takes at a lane count. */
export function projectMinutes(groups, lanes, timings) {
  const seconds = groups.reduce((sum, g) => sum + g.variants.length * cellSeconds(g, timings), 0);
  return seconds / 60 / lanes;
}

/** Stage 1 with the cuts the night needs: each is applied only while the projection is over `maxHours`. */
export function fitNight({ lanes, timings, calibrationMin = 47, maxHours = 8.5 }) {
  const cuts = [];
  const project = () => calibrationMin + projectMinutes(stage1Groups({ cuts }), lanes, timings);
  for (const cut of CUTS) {
    if (project() <= maxHours * 60) break;
    cuts.push(cut);
  }
  return { groups: stage1Groups({ cuts }), cuts, minutes: project() };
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

const MIN_PILOT_WALKS = 60;
const CANDIDATE_GAIN_MS = 10;
const COUNTABLE_TARGET = 800;
const WINDOW_TILES_TARGET = 1600;
const CELL_MULTIPLE = 120;
const CELLS_PER_LINK = 4;

/**
 * Stage 2's groups in the order they run: P95 and the candidates on J's tuning traces, each
 * candidate's rig rows, then J's held-out traces.
 */
export function stage2Groups({ candidates, walksPerCell }) {
  const variants = ALL_VARIANTS.filter((v) => v === BASELINE || candidates.includes(v));
  const mix = (split) =>
    J.flatMap((link) =>
      RATES.flatMap((rate) =>
        [1, 2].map((pass) =>
          group('s2', 'mix', 'mix', link, rate, walksPerCell, variants, { pass, split }),
        ),
      ),
    );
  return [
    ...mix('tuning'),
    ...candidates.flatMap((c) => rigGroups('s2', c, [])),
    ...mix('heldOut'),
  ];
}

/**
 * Stage 2 from the pilot's rows: which variants go on (a 95th-percentile first pixel at least
 * 10 ms below P95's on every link of J), how many walks a cell needs, and the groups to run.
 * An incomplete pilot decides nothing.
 */
export function stage2Plan({
  pilotRows,
  expectedCells,
  lanes,
  timings,
  minPilotWalks = MIN_PILOT_WALKS,
}) {
  const counted = pilotRows.filter((r) => !r.warmup);
  const firstPx = counted.filter((r) => r.c_first_px && r.first_px_ms !== null);
  const incomplete = expectedCells.filter(
    (id) => firstPx.filter((r) => r.cell === id).length < minPilotWalks,
  );
  const empty = {
    candidates: [],
    perLink: [],
    countableShare: null,
    walksPerCell: null,
    groups: [],
  };
  if (incomplete.length > 0) {
    return {
      ...empty,
      decision: 'undecided',
      line: `STAGE2 undecided: pilot cells ${incomplete.join(', ')} are incomplete; run stage1 again with --retry-failed`,
    };
  }
  const perLink = J.flatMap((link) =>
    ALL_VARIANTS.map((variant) => {
      const values = firstPx
        .filter((r) => r.link === link && r.variant === variant)
        .map((r) => r.first_px_ms);
      return {
        link,
        variant,
        p95: values.length === 0 ? null : percentile(values, 95),
        n: values.length,
      };
    }),
  );
  const p95Of = (link, variant) =>
    perLink.find((p) => p.link === link && p.variant === variant).p95;
  const candidates = ALL_VARIANTS.filter(
    (variant) =>
      variant !== BASELINE &&
      J.every((link) => {
        const mine = p95Of(link, variant);
        const base = p95Of(link, BASELINE);
        return mine !== null && base !== null && mine <= base - CANDIDATE_GAIN_MS;
      }),
  );
  if (candidates.length === 0) {
    return {
      ...empty,
      perLink,
      decision: 'skipped',
      line: 'STAGE2 skipped: P95 stands on (b); no variant is 10 ms below it on every link of J',
    };
  }
  const countableShare = counted.filter((r) => r.c_stop).length / counted.length;
  const windowPerWalk =
    counted.filter((r) => r.c_standstill).reduce((sum, r) => sum + r.window_tiles, 0) /
    counted.length;
  if (!(countableShare > 0 && windowPerWalk > 0)) {
    return {
      ...empty,
      perLink,
      decision: 'undecided',
      line: 'STAGE2 undecided: the pilot has no walk countable for a stop or for a stand-still',
    };
  }
  let walksPerCell = CELL_MULTIPLE;
  while (
    CELLS_PER_LINK * walksPerCell * countableShare < COUNTABLE_TARGET ||
    CELLS_PER_LINK * walksPerCell * windowPerWalk < WINDOW_TILES_TARGET
  ) {
    walksPerCell += CELL_MULTIPLE;
  }
  const groups = stage2Groups({ candidates, walksPerCell });
  const hours = projectMinutes(groups, lanes, timings) / 60;
  return {
    decision: 'needed',
    line: `STAGE2 needed: candidates ${candidates.join(', ')}; ${cellsOf(groups).length} cells, about ${hours.toFixed(1)} h at ${lanes} lanes`,
    candidates,
    perLink,
    countableShare,
    walksPerCell,
    groups,
  };
}

/** y3.3 (a) cannot hold for a count per 100 stops even if every remaining countable walk is clean. */
export function leaveEarly({ b, c, n, remaining, bar = 0.005 }) {
  return pairedRateUpper({ b, c, n: n + remaining }) > bar;
}

/** The same for excess stand-stills per window tile. */
export function leaveEarlyRate({ x, y, tiles, remainingTiles, bar = 0.00263 }) {
  return pairedPoissonUpper({ x, y, exposure: tiles + remainingTiles }) > bar;
}

/**
 * A variant's mix walks of stage 2 on one link and split paired with P95's (same rate, pass and k):
 * for the two gated counts the walks where only the variant (`b`) or only P95 (`c`) has the
 * event among the `n` pairs countable for the stop, and the excess stand-stills of each
 * (`x` the variant's, `y` P95's) over the window tiles of the pairs countable for them.
 */
export function pairedCounts(rows, { link, split, variant }) {
  const mine = new Map();
  const base = new Map();
  for (const r of rows) {
    if (r.warmup || r.stage !== 's2' || r.part !== 'mix' || r.link !== link || r.split !== split)
      continue;
    const key = `${r.rate_hz}.${r.pass}.${r.walk_k}`;
    if (r.variant === variant) mine.set(key, r);
    else if (r.variant === BASELINE) base.set(key, r);
  }
  const out = {
    n: 0,
    overshoot: { b: 0, c: 0 },
    recoil: { b: 0, c: 0 },
    standstill: { x: 0, y: 0, tiles: 0, walks: 0 },
  };
  const tally = (count, v, p) => {
    if (v && !p) count.b += 1;
    if (p && !v) count.c += 1;
  };
  for (const [key, v] of mine) {
    const p = base.get(key);
    if (p === undefined) continue;
    if (v.c_stop && p.c_stop) {
      out.n += 1;
      tally(out.overshoot, v.overshoot_px >= 1, p.overshoot_px >= 1);
      tally(out.recoil, v.stop_recoil_runs_3px > 0, p.stop_recoil_runs_3px > 0);
    }
    if (v.c_standstill && p.c_standstill) {
      out.standstill.x += v.excess_50;
      out.standstill.y += p.excess_50;
      out.standstill.tiles += p.window_tiles;
      out.standstill.walks += 1;
    }
  }
  return out;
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
