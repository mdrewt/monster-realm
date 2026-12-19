// The crowd row (docs/net-experiment.md, "The crowd"): its roster of fifteen honest walkers and a
// hostile one, their walks and key traces, a scripted walker's own send gaps and excess
// stand-stills, the honest walker's check against a browser, a crowd walk's rows, the hostile
// walker's frames line and the dry run's crowd checks. Pure: no clock; a walk's rows go to the
// writer it is handed.
import { protocolWalk } from './patterns.mjs';
import { mulberry32, seedOf } from './rng.mjs';
import { percentile } from './stats.mjs';

/** The crowd's honest walkers, w0 to w14. */
export const CROWD_HONEST = 15;

const STEP_MS = 200;
const TURN_MS = 150;
/** How far into a step's slide a key change goes: between the step's send and the next one's. */
const MID_STEP_MS = 100;
const EPS = 1e-9;

/**
 * The crowd with `jittery` of its honest walkers on 40–120 ms uplinks (the last ones), the rest
 * on the local link, and the hostile walker `h` on its 20–400 ms uplink.
 */
export function crowdRoster({ jittery }) {
  if (jittery !== 1 && jittery !== 3) {
    throw new Error(`a crowd has 1 or 3 jittery walkers, not ${String(jittery)}`);
  }
  return [
    ...Array.from({ length: CROWD_HONEST }, (_, i) => ({
      walker: `w${i}`,
      mode: 'honest',
      link: i >= CROWD_HONEST - jittery ? 'u40-120' : 'local',
    })),
    { walker: 'h', mode: 'hostile', link: 'h20-400' },
  ];
}

/**
 * Each honest walker's straight route in zone 1, the longest first: no two share a tile, none
 * crosses grass or the door, every tile is drawn whole on B's screen around (2, 5) (x 0–14,
 * y 2–8), and two open tiles lie beyond each end. The jittery walkers, the last, take the
 * shortest. A walker walks back to its start between walks.
 */
const ROUTES = Object.freeze([
  { start: { x: 5, y: 7 }, dir: 'East', steps: 5 },
  { start: { x: 7, y: 8 }, dir: 'East', steps: 3 },
  { start: { x: 11, y: 7 }, dir: 'East', steps: 3 },
  { start: { x: 14, y: 8 }, dir: 'West', steps: 3 },
  { start: { x: 1, y: 6 }, dir: 'South', steps: 2 },
  { start: { x: 10, y: 3 }, dir: 'West', steps: 2 },
  { start: { x: 10, y: 4 }, dir: 'East', steps: 2 },
  { start: { x: 11, y: 5 }, dir: 'East', steps: 2 },
  { start: { x: 12, y: 6 }, dir: 'East', steps: 2 },
  { start: { x: 14, y: 3 }, dir: 'South', steps: 2 },
  { start: { x: 2, y: 7 }, dir: 'East', steps: 2 },
  { start: { x: 4, y: 4 }, dir: 'South', steps: 2 },
  { start: { x: 7, y: 5 }, dir: 'West', steps: 2 },
  { start: { x: 7, y: 6 }, dir: 'West', steps: 2 },
  { start: { x: 7, y: 2 }, dir: 'South', steps: 2 },
]);

/**
 * Where the hostile walker floods from: (4, 1), on the open floor of row 1 between the west wall
 * and the rock at (9, 1). Its flood, East first, takes it back and forth between (4, 1) and
 * (5, 1), both off every route.
 */
export const HOSTILE_START = Object.freeze({ x: 4, y: 1 });

/**
 * Walk k of the crowd row `row_key` at `rate_hz`: each honest walker's walk (its route, facing
 * its way), its key trace, and the offset of its first keydown from the walk's start, uniform
 * in one step and drawn from the row, rate, walk and walker, never the arm.
 */
export function crowdWalks({ row_key, rate_hz, k }) {
  return ROUTES.map((route, i) => {
    const walker = `w${i}`;
    const walk = protocolWalk(
      { start: route.start, legs: [{ dir: route.dir, steps: route.steps }] },
      { k },
    );
    const offsetMs = mulberry32(seedOf('crowd', row_key, rate_hz, k, walker))() * STEP_MS;
    return { walker, walk, keys: keyTrace(walk), offsetMs };
  });
}

/**
 * The key changes `[{ at_ms, key, down }]` (the key is the direction) that walk `walk` from its
 * start facing on the honest sender: each leg's key goes down as the leg starts and comes up
 * halfway through the slide of its last step, when the next leg's key goes down first; a leg
 * whose first press steps the walker takes one held step fewer. The halfway point leaves half a
 * step either side for frame lateness.
 */
export function keyTrace(walk) {
  const out = [];
  let facing = walk.startFacing ?? walk.legs[0].dir;
  // When the slide before the next press ends, nominally.
  let end = 0;
  let at = 0;
  for (const [i, leg] of walk.legs.entries()) {
    out.push({ at_ms: at, key: leg.dir, down: true });
    if (i > 0) out.push({ at_ms: at, key: walk.legs[i - 1].dir, down: false });
    // A press the walker faces is its first step; any other turns it, and the held steps start
    // when the turn has ended and the key has been held for the commit threshold.
    const pressSteps = facing === leg.dir;
    const firstHeld = pressSteps ? Math.max(at, end) + STEP_MS : Math.max(at, end) + TURN_MS;
    const held = pressSteps ? leg.steps - 1 : leg.steps;
    const lastSend = held === 0 ? at : firstHeld + (held - 1) * STEP_MS;
    end = held === 0 ? at + STEP_MS : lastSend + STEP_MS;
    at = lastSend + MID_STEP_MS;
    facing = leg.dir;
  }
  out.push({ at_ms: at, key: walk.legs[walk.legs.length - 1].dir, down: false });
  return out;
}

/** A key trace in `measureWalk`'s form, `{ t, down: [dirs], up: [dirs] }`, from `t0`. */
export function fired(keys, t0) {
  return keys.map((k) => ({
    t: t0 + k.at_ms,
    down: k.down ? [k.key] : [],
    up: k.down ? [] : [k.key],
  }));
}

/** Each step send's own gap: how long after its predicted slide end it went, where positive. */
export function ownSendGaps(sends) {
  return sends
    .filter((s) => s.kind === 'step' && typeof s.slide_end_ms === 'number')
    .map((s) => s.at_ms - s.slide_end_ms)
    .filter((gap) => gap > 0);
}

/**
 * A scripted walker's excess stand-stills: B's stands of `ms` or more less the walker's own gaps
 * of `ms` or more, 0 at least.
 */
export function scriptedExcess({ stands, sends, ms = 50 }) {
  const count = (list) => list.filter((v) => v >= ms - EPS).length;
  return Math.max(0, count(stands) - count(ownSendGaps(sends)));
}

/**
 * The honest walker's check: its held-step sends against the browser client's on the same key
 * trace, each side timed from its own first keydown. It passes when the counts are equal and each
 * step is within the browser's p99 frame interval of the browser's.
 */
export function compareHeldSends({ browser, walker }) {
  if (!Array.isArray(browser.frame_gaps_ms) || browser.frame_gaps_ms.length === 0) {
    throw new Error("the check needs the browser's frame intervals");
  }
  const p99 = percentile(browser.frame_gaps_ms, 99);
  const times = (side) =>
    side.sends.filter((s) => s.kind === 'step').map((s) => s.at_ms - side.keydown_at);
  const b = times(browser);
  const w = times(walker);
  const paired = Math.min(b.length, w.length);
  let worst = 0;
  for (let i = 0; i < paired; i += 1) worst = Math.max(worst, Math.abs(b[i] - w[i]));
  return {
    ok: b.length === w.length && worst <= p99 + EPS,
    n_browser: b.length,
    n_walker: w.length,
    p99_ms: p99,
    worst_ms: worst,
  };
}

/**
 * Writes a crowd walk's rows: one for each honest walker on the local link, in roster order,
 * built by `rowOf(r, recs[i], i)` where `recs[i]` is the i-th honest walker's record, encoded by
 * `encode` and handed to `append` in one write. Answers the rows.
 */
export function writeCrowdWalk({ roster, recs, rowOf, encode, append }) {
  const rows = roster
    .filter((r) => r.mode === 'honest')
    .flatMap((r, i) => (r.link === 'local' ? [rowOf(r, recs[i], i)] : []));
  append(rows.map(encode).join(''));
  return rows;
}

/**
 * The hostile walker's frames line for a walk: its flood's sends, refusals by the error the server
 * named, sends that failed with a server's internal error and frames that did not decode, the move
 * events the server published for it, in all and by kind, and how B drew it.
 */
export function hostileLine({ walker, link, entity_id, flood, frames_b, missing_b }) {
  const events_by_kind = {};
  for (const e of flood.events) events_by_kind[e.kind] = (events_by_kind[e.kind] ?? 0) + 1;
  const refused = Object.values(flood.refusals).reduce((a, b) => a + b, 0);
  return {
    walker,
    link,
    entity_id,
    sends_n: flood.sends.length,
    accepted_n: flood.sends.length - refused - flood.internal_n - flood.unanswered_n,
    unanswered_n: flood.unanswered_n,
    refusals: flood.refusals,
    internal_n: flood.internal_n,
    decode_errors: flood.decode_errors,
    events_n: flood.events.length,
    events_by_kind,
    frames_b,
    missing_b,
  };
}

/** The dry run's bound on the crowd walkers' frame lateness, p99, in ms. */
const LOOP_LATE_OK_MS = 5;

/**
 * The dry run's crowd checks over the planned cells `cells`, the counted rows `rows`, the frames
 * lines `lines` and each cell's facts (`factsOf(cell)`, null when it wrote none): every walker
 * joined and B saw them all; each walk has a row from each walker on the local link, once; no
 * walker row is off its plan or without its measures; B drew every walker, the hostile one too,
 * on every frame; the walkers' frame lateness p99 is at most 5 ms. `ok` when no check fired.
 */
export function dryRunCrowdChecks({ cells, rows, lines, factsOf }) {
  const crowdCells = cells.filter((c) => c.part === 'crowd');
  const ids = new Set(crowdCells.map((c) => c.cellId));
  const crowdRows = rows.filter((r) => ids.has(r.cell) && !r.warmup);
  const crowdLines = lines.filter((l) => ids.has(l.cell) && Array.isArray(l.walkers) && !l.warmup);
  const walkOf = (r) => `${r.cell}#${r.walk_k}`;
  const crowdOf = (c) => factsOf(c)?.crowd ?? null;
  const p99Of = (c) => crowdOf(c)?.loopLateP99Ms ?? null;
  const checks = {
    crowdJoinsOff: crowdCells
      .filter((c) => {
        const f = crowdOf(c);
        return (
          f === null ||
          f.joins !== crowdRoster({ jittery: c.jittery }).length ||
          f.players !== f.joins + 1
        );
      })
      .map((c) => `${c.cellId}: ${JSON.stringify(crowdOf(c))}`),
    crowdRowsOff: crowdCells.flatMap((c) => {
      const want = CROWD_HONEST - c.jittery;
      const own = crowdRows.filter((r) => r.cell === c.cellId);
      return [...new Set(own.map((r) => r.walk_k))]
        .map((k) => [k, own.filter((r) => r.walk_k === k)])
        .filter(
          ([, list]) => list.length !== want || new Set(list.map((r) => r.walker)).size !== want,
        )
        .map(([k, list]) => `${c.cellId}#${k}: ${list.length} rows`);
    }),
    crowdOffPlan: crowdRows.filter((r) => r.off_plan).map((r) => `${walkOf(r)}.${r.walker}`),
    crowdExcessMissing: crowdRows
      .filter((r) => !r.off_plan && (r.excess_50 == null || r.stop_recoil_runs_3px == null))
      .map((r) => `${walkOf(r)}.${r.walker}`),
    crowdWalkersMissing: crowdLines.flatMap((l) =>
      [...l.walkers, l.hostile]
        .filter((w) => {
          const frames = Array.isArray(w.frames_b) ? w.frames_b.length : w.frames_b;
          return frames === 0 || w.missing_b > 0;
        })
        .map((w) => `${walkOf(l)} ${w.walker}: missing ${w.missing_b}`),
    ),
    crowdLoopLateOff: crowdCells
      .filter((c) => {
        const p99 = p99Of(c);
        return p99 === null || p99 > LOOP_LATE_OK_MS;
      })
      .map((c) => `${c.cellId}: ${p99Of(c)}`),
  };
  return {
    ...checks,
    crowdWalkersRecorded: crowdLines.map((l) => l.walkers.length + 1),
    crowdLoopLateP99Ms: crowdCells.map(p99Of),
    crowdExcessWalks: crowdRows.filter((r) => (r.excess_50 ?? 0) > 0).length,
    crowdRecoilWalks: crowdRows.filter((r) => (r.stop_recoil_runs_3px ?? 0) > 0).length,
    ok: Object.values(checks).every((list) => list.length === 0),
  };
}
