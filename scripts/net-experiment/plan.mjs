// The plan of the overnight experiment as data and rules (docs/net-experiment.md): the night's
// arms, rows and cells, the slots and lanes they run in, the night's length, the calibration's
// lane choice, and the runner's watchdog figures. Pure: no clock, no files.
import { createHash } from 'node:crypto';
import { CROWD_HONEST } from './crowd.mjs';
import { lateP99 } from './rows.mjs';
import { median, percentile } from './stats.mjs';

/** How long a cell waits for B to draw the walker at rest, before a walk and after it. */
export const REST_WAIT_MS = 6_000;

/** The warm-up walks before a cell's first counted walk. */
export const WARMUPS = 3;

const RIG_LINKS = ['local', 'c100', 'c150', 'c250', 'u40-120', 'u20-140'];
const SWITCH_LINKS = ['c100', 'c150', 'u40-120', 'u20-140'];
const STALLS = ['held1', 'rel1', 'turn1', 'held25', 'lostrel'];
const RATES = [60, 30];
const EVEN_LINKS = ['local', 'c100', 'c150'];
/** The crowd's rows: 1 and 3 of its fifteen honest walkers on jittery uplinks. */
const CROWD_JITTERY = [1, 3];

/** The kinds of the door rows, each walk k of a door cell the kind at k mod 8. */
export const DOOR_KINDS = Object.freeze([
  'after1',
  'after2',
  'after3',
  'after6',
  'turn',
  'stall25',
  'ends',
  'burst',
]);

/** The kinds of the encounter rows: the door's but the walk that ends on the door. */
export const ENCOUNTER_KINDS = Object.freeze(DOOR_KINDS.filter((kind) => kind !== 'ends'));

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

// A crowd group's id names its jittery walkers: its two rows share every other field.
const idOf = (g) =>
  [
    g.stage,
    g.part,
    g.link,
    g.rateHz,
    `p${g.pass}`,
    g.split,
    g.stall ?? 'nostall',
    ...(g.jittery === undefined ? [] : [`j${g.jittery}`]),
  ].join('.');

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
 * The night's rows on their own protocols, each run in every arm, at 60 and 30 Hz: press and
 * turn on the six rig links, the five stalls on local, the switch on four links; then the tap
 * that turns and the tap-to-tap walk on the even links, and the held walk through a door, the
 * door rows and the encounter rows on the six rig links. A door or encounter cell walks its
 * kinds in turn, 8 walks a kind. Last, the crowd with 1 and with 3 jittery walkers on the local
 * link, each cell alone in its slot (`solo`).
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
    ...each(EVEN_LINKS, (link, rate) => night('x2.3', 'turn-tap', 'x2.3', link, rate, 50)),
    ...each(EVEN_LINKS, (link, rate) => night('tap', 'tap', 'tap', link, rate, 200)),
    ...each(RIG_LINKS, (link, rate) =>
      night('door-walk', 'door-walk', 'door-walk', link, rate, 200),
    ),
    ...each(RIG_LINKS, (link, rate) =>
      night('door', 'door', null, link, rate, 8 * DOOR_KINDS.length, { kinds: DOOR_KINDS }),
    ),
    ...each(RIG_LINKS, (link, rate) =>
      night('encounter', 'encounter', null, link, rate, 8 * ENCOUNTER_KINDS.length, {
        kinds: ENCOUNTER_KINDS,
      }),
    ),
    ...CROWD_JITTERY.flatMap((jittery) =>
      RATES.map((rate) =>
        night('crowd', 'crowd', `crowd:${jittery}`, 'local', rate, 20, { solo: true, jittery }),
      ),
    ),
  ];
}

const kindAt = (kinds, k) => kinds[((k % kinds.length) + kinds.length) % kinds.length];

/** Walk k's row: the group's own, or in a group of kinds `<part>:<kind>` of the kind at k mod n. */
export function rowKeyOf(group, k) {
  return group.kinds ? `${group.part}:${kindAt(group.kinds, k)}` : group.row_key;
}

/** Walk k's place among its kind's walks in a group of kinds (k ≥ 0). */
export function kindWalkIndex(group, k) {
  if (!group.kinds) throw new Error(`the ${group.part} group has no kinds`);
  if (!(Number.isInteger(k) && k >= 0))
    throw new Error(`a counted walk's k is 0 or more, not ${k}`);
  return Math.floor(k / group.kinds.length);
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

/** The verdict's cells: one per group, or per kind of a group of kinds, by row, link and rate. */
export function scheduledCells(groups) {
  return groups.flatMap((g) =>
    (g.kinds ? g.kinds.map((kind) => `${g.part}:${kind}`) : [g.row_key]).map((row_key) => ({
      row_key,
      link: g.link,
      rate_hz: g.rateHz,
    })),
  );
}

/**
 * The cells in slots. A solo cell is a slot of its own, in lane 0, in the cells' order, placed as
 * it is reached; the other cells fill slots of `lanes`, the n-th of which puts the cell at its
 * place p in lane (p + n) mod lanes, as they would with no solo cell among them.
 */
export function slots(cells, lanes) {
  if (!(Number.isInteger(lanes) && lanes >= 1))
    throw new Error('a lane count is an integer of 1 or more');
  const out = [];
  let packed = 0;
  let pending = [];
  const emit = (slot) => out.push(slot.map((cell) => ({ ...cell, slot: out.length })));
  const flush = () => {
    emit(pending.map((cell, p) => ({ ...cell, lane: (p + packed) % lanes })));
    packed += 1;
    pending = [];
  };
  for (const cell of cells) {
    if (cell.solo === true) emit([{ ...cell, lane: 0 }]);
    else {
      pending.push(cell);
      if (pending.length === lanes) flush();
    }
  }
  if (pending.length > 0) flush();
  return out;
}

/** A group's walk time; a protocol without a finite positive one is refused, never NaN. */
function walkSeconds(g, timings) {
  const key = g.stall ? 'stall' : g.protocol;
  const s = timings.walkS[key];
  if (!(typeof s === 'number' && Number.isFinite(s) && s > 0)) {
    throw new Error(`no walk time for ${key}: ${String(s)}`);
  }
  return s;
}
const cellSeconds = (g, timings) => g.walks * walkSeconds(g, timings) + timings.setupS;

/**
 * The wall minutes a list of groups takes at a lane count: a group runs once per arm or variant,
 * its cells shared among the lanes, or each alone in its slot for a solo group.
 */
export function projectMinutes(groups, lanes, timings) {
  const seconds = (g) => (g.arms ?? g.variants).length * cellSeconds(g, timings);
  const sum = (list) => list.reduce((s, g) => s + seconds(g), 0);
  return (
    sum(groups.filter((g) => g.solo !== true)) / 60 / lanes +
    sum(groups.filter((g) => g.solo === true)) / 60
  );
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

/**
 * The counted walks of `cell` its rows (`rows`, any cells') hold whole, each once: a crowd walk
 * with a row from each of its walkers on the local link, any other walk with one row.
 */
export function doneWalkKs(cell, rows) {
  const crowd = cell.part === 'crowd' || cell.protocol === 'crowd';
  const want = crowd ? CROWD_HONEST - cell.jittery : 1;
  const walkersOf = new Map();
  for (const r of rows) {
    if (r.cell !== cell.cellId || r.warmup) continue;
    const walkers = walkersOf.get(r.walk_k) ?? new Set();
    walkers.add(crowd ? r.walker : null);
    walkersOf.set(r.walk_k, walkers);
  }
  return [...walkersOf].filter(([, walkers]) => walkers.size >= want).map(([k]) => k);
}

/** Whether a stopped lane refuses `cell`: a solo cell runs on every lane's CPUs, not the lane's. */
export function laneStopRefuses(cell, stoppedLanes) {
  return cell.solo !== true && stoppedLanes.has(cell.lane);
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

/**
 * Whether a lane's last three finished cells all failed or stalled, in more than one arm: a fault
 * of the lane fails every arm, and one arm's failures are that arm's finding, not the lane's. A
 * solo cell's end (`solo: true`) is left out: it ran on every lane's CPUs.
 */
export function breaker(history, lane) {
  const last = history.filter((h) => h.lane === lane && h.solo !== true).slice(-3);
  return (
    last.length === 3 &&
    last.every((h) => h.state !== 'done') &&
    new Set(last.map((h) => h.arm)).size > 1
  );
}

/**
 * The CPUs of each lane and of everything else. Lane i takes `perLane` from the top of the
 * list down, the same ones at every lane count; at least two are left for the rest.
 */
export function pinning(lanes, cpus, { perLane = 3 } = {}) {
  if (!(Number.isInteger(lanes) && lanes >= 1))
    throw new Error('a lane count is an integer of 1 or more');
  if (laneCountsThatFit([lanes], cpus.length, { perLane }).length === 0) {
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

/**
 * The CPUs of a Linux CPU list (`/proc/self/status`'s `Cpus_allowed_list`, e.g. `0-7,16-23`),
 * ascending, each once.
 */
export function parseCpuList(text) {
  const parts = String(text).trim().split(',');
  const cpus = new Set();
  for (const part of parts) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (m === null) throw new Error(`not a CPU list: ${JSON.stringify(text)}`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : Number(m[2]);
    if (to < from) throw new Error(`a descending CPU range in ${JSON.stringify(text)}`);
    for (let cpu = from; cpu <= to; cpu += 1) cpus.add(cpu);
  }
  return [...cpus].sort((a, b) => a - b);
}

/** The lane counts, in their order, that `pinning` can place on `cpuCount` CPUs. */
export function laneCountsThatFit(counts, cpuCount, { perLane = 3 } = {}) {
  return counts.filter((lanes) => lanes * perLane <= cpuCount - 2);
}

/** The CPUs, ascending and each once, that a lane and the host's CPUs share. */
export function cpuOverlap(laneCpus, hostCpus) {
  const host = new Set(hostCpus);
  return [...new Set(laneCpus.flat().filter((cpu) => host.has(cpu)))].sort((a, b) => a - b);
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

/**
 * The database of a run's lane: every cell of the lane publishes to it with its data cleared, so
 * the host reports one database a lane, not one a cell.
 */
export function laneDatabase(runId, lane) {
  if (!(Number.isInteger(lane) && lane >= 0))
    throw new Error(`a lane is an integer of 0 or more, not ${lane}`);
  return `mrexp-${planHash([runId]).slice(0, 12)}-l${lane}`;
}
