// The per-walk row of the overnight experiment (docs/net-experiment.md, "The run directory"):
// its columns, which measures a walk counts for, the append-only line format, and the
// histogram a walk's replay lateness is kept as.

const col = (name, type, unit, nullable, meaning) =>
  Object.freeze({ name, type, unit, nullable, meaning });
const S = 'string';
const I = 'integer';
const N = 'number';
const B = 'boolean';
const J = 'json';

/** Every column of `rows.jsonl`, in the order a line is written. `schema.json` is this list. */
export const ROW_SCHEMA = Object.freeze([
  col('run_id', S, '', false, 'The run directory the row belongs to.'),
  col('stage', S, '', false, 'night, or cal for the calibration.'),
  col(
    'part',
    S,
    '',
    false,
    'The part of the stage: calib, press, turn, stall, switch, x2.3, tap, door-walk, door, encounter or crowd.',
  ),
  col('slot', I, '', false, 'The slot the cell ran in.'),
  col('lane', I, '', false, 'The lane the cell ran in.'),
  col('cell', S, '', false, 'The cell id.'),
  col('build_sha', S, '', false, "The commit of the run's server module and client."),
  col(
    'row_key',
    S,
    '',
    false,
    'The row of the verdict: press, turn, switch, stall:<kind>, x2.3, tap, door-walk, door:<kind>, encounter:<kind> or crowd:<jittery walkers>; calib for the calibration.',
  ),
  col('encounter_kind', S, '', true, "The encounter row's kind; null outside the encounter rows."),
  col('variant', S, '', false, 'The percentile variant, written by the plan: P95.'),
  col('percentile', I, '', false, 'The DELTA_PERCENTILE, written by the plan: 95.'),
  col('link', S, '', false, 'The link both pages were routed through.'),
  col('split', S, '', false, 'tuning or heldOut.'),
  col(
    'trace_sha256_up',
    S,
    '',
    true,
    'SHA-256 of the uplink trace file; null for a link with no trace.',
  ),
  col(
    'trace_sha256_down',
    S,
    '',
    true,
    'SHA-256 of the downlink trace file; null for a link with no trace.',
  ),
  col('pass', I, '', false, 'The pass, 1 or 2.'),
  col('rate_hz', I, 'Hz', false, 'The frame rate of both pages, 60 or 30.'),
  col(
    'walk_k',
    I,
    '',
    false,
    "The walk index. A cell's first warm-ups are -3 to -1; after a restart the three walks before its first are walked again as warm-ups.",
  ),
  col('seed', I, '', false, "The seed of the walk's own draws; 0 for a protocol walk."),
  col('attempt', I, '', false, 'Which start of the cell wrote the row; above 1 after a restart.'),
  col('warmup', B, '', false, 'A warm-up walk: in no countable set.'),
  col('protocol', S, '', false, 'mix, press or turn.'),
  col('cls', S, '', false, "The pattern's class, or protocol."),
  col(
    'steps',
    I,
    'tiles',
    false,
    'The path length A took; a burst row: the tiles its walker moved.',
  ),
  col('planned_steps', I, 'tiles', false, 'The planned path length.'),
  col('key_phases', J, '', true, 'The frame phase, in [0, 1), each key change of the walk drew.'),
  col(
    'key_fire_err_ms',
    N,
    'ms',
    true,
    'The largest distance of a fired key change from its planned point in the frame.',
  ),
  col('turn_kinds', J, 'degrees', false, 'One entry per corner: 90 or 180.'),
  col('start_facing', S, '', false, 'The facing A starts the walk with.'),
  col('pause_regime', S, '', true, 'quick or real for a stop-go walk; null otherwise.'),
  col('release_phase', N, 'steps', true, 'The phase of a step the last release was planned at.'),
  col('stall', S, '', true, "The stall row's kind; null outside the stall rows."),
  col(
    'off_plan',
    B,
    '',
    false,
    "A's predicted tiles differ from the planned path's, the page aborted, or B did not draw the walker at rest on its start tile.",
  ),
  col('aborted', B, '', false, 'The page let go of every key off the planned path.'),
  col(
    'reposition_steps',
    I,
    'steps',
    false,
    'Hook steps and taps A made before the lead-in to reach its start and facing.',
  ),
  col('c_first_px', B, '', false, 'Counts for the first pixel.'),
  col('c_stop', B, '', false, 'Counts for the overshoot, recoil and settle-back at the stop.'),
  col('c_standstill', B, '', false, 'Counts for stand-stills.'),
  col('c_turns', B, '', false, 'Its turns count for turn overshoots and recoils.'),
  col('c_interior', B, '', false, 'Its interior stop counts for interior-stop recoils.'),
  col('keydown_epoch_ms', N, 'ms', false, 'The first keydown on the wall clock.'),
  col('first_key_trace_ms', N, 'ms', false, 'The first keydown, from the startWalk instant.'),
  col('stop_trace_ms', N, 'ms', true, 'The last key release, from the startWalk instant.'),
  col(
    'carried_ms',
    N,
    'ms',
    false,
    'How long a message queued before startWalk could hold the first ones.',
  ),
  col(
    'interior_stop_sent',
    B,
    '',
    true,
    'The server published a StopReleased event for the interior stop.',
  ),
  col(
    'first_px_ms',
    N,
    'ms',
    true,
    'First keydown to B first drawing the walker a pixel off its rest tile.',
  ),
  col('overshoot_px', N, 'px', true, 'Furthest drawn point past the last tile along the last leg.'),
  col('stop_recoil_runs_3px', I, '', true, 'Backward runs of 3 px or more after the last release.'),
  col('stop_recoil_runs_8px', I, '', true, 'Backward runs of 8 px or more after the last release.'),
  col('stop_recoil_max_px', N, 'px', true, 'The longest backward run after the last release.'),
  col('settle_back_px', N, 'px', true, 'Backward movement after the furthest drawn point.'),
  col('release_to_rest_ms', N, 'ms', true, 'Last release to B at rest.'),
  col('a_release_to_rest_ms', N, 'ms', true, "Last release to A's own avatar at rest."),
  col('turns', I, '', true, 'Corners of the path.'),
  col('turn_overshoots', I, '', true, 'Corners drawn 1 px or more past along the incoming leg.'),
  col('turn_overshoot_max_px', N, 'px', true, 'The largest of them.'),
  col(
    'turn_recoils_3px',
    I,
    '',
    true,
    'Backward runs of 3 px or more on an incoming leg after its turn keydown.',
  ),
  col('turn_recoils_8px', I, '', true, 'The same of 8 px or more.'),
  col('interior_stops', I, '', true, 'Interior stops of the path: 0 or 1.'),
  col('interior_recoils_3px', I, '', true, 'Backward runs of 3 px or more at the interior stop.'),
  col('standstills_50', I, '', true, "Stands of 50 ms or more in B's window."),
  col('standstills_100', I, '', true, "Stands of 100 ms or more in B's window."),
  col('a_standstills_50', I, '', true, "The same on A's own screen."),
  col('a_standstills_100', I, '', true, "The same on A's own screen."),
  col(
    'excess_50',
    I,
    '',
    true,
    "B's stands of 50 ms or more less A's own, 0 at least; on the door walk, only stands past the tile B first draws the walker on.",
  ),
  col('excess_100', I, '', true, 'The same of 100 ms or more.'),
  col(
    'arrival_stand_ms',
    N,
    'ms',
    true,
    "The door walk: B's stand on the tile the walker enters its zone on, less A's own stand there.",
  ),
  col('standstill_max_ms', N, 'ms', true, "The longest stand in B's window."),
  col('window_tiles', I, 'tiles', true, 'The stand-still window: the path length less one tile.'),
  col('slews', I, '', true, "Times B's branch changed to slew."),
  col('places', I, '', true, "Times B's branch changed to place."),
  col(
    'straight_moves',
    I,
    '',
    true,
    "Drawn straight moves; on the door walk, those from B's first frame of the walker on.",
  ),
  col('compressed_moves', I, '', true, 'Straight moves of 180 ms or less.'),
  col('delta_keydown_ms', N, 'ms', true, 'Delta at the first keydown.'),
  col('delta_median_ms', N, 'ms', true, 'Median Delta from the first keydown to rest.'),
  col(
    'clock_err_max_ms',
    N,
    'ms',
    true,
    "Largest distance of B's clock offset from Date.now() − performance.now().",
  ),
  col('long_frames_a', I, '', true, "A's frame gaps above one and a half nominal frames."),
  col('long_frames_b', I, '', true, "B's frame gaps above one and a half nominal frames."),
  col('frame_median_a_ms', N, 'ms', true, "A's median frame gap."),
  col('frame_median_b_ms', N, 'ms', true, "B's median frame gap."),
  col('frames_a', I, '', false, "Frames in A's recording."),
  col('frames_b', I, '', false, "Frames in B's recording."),
  col('stall_start_ms', N, 'ms', true, "The uplink freeze's start, from the first keydown."),
  col('stall_ms', N, 'ms', true, 'The length of the uplink freeze.'),
  col(
    'withdraw_px',
    N,
    'px',
    true,
    "The longest backward run B drew from the freeze's start to rest.",
  ),
  col(
    'withdraw_start_ms',
    N,
    'ms',
    true,
    "The start of the first backward run of 3 px or more, from the freeze's start.",
  ),
  col(
    'since_switch_ms',
    N,
    'ms',
    true,
    "The first keydown, from the moment the cell's delay was switched on.",
  ),
  col('late_n', I, '', false, 'Messages the lanes delivered in the walk.'),
  col('late_max_ms', N, 'ms', true, 'The largest replay lateness of them.'),
  col('late_hist', J, '', false, 'Their lateness histogram (LATE_EDGES_MS, then one bin above).'),
  col('msgs', J, '', false, 'Messages sent in the walk: [A up, A down, B up, B down].'),
  col(
    'clock_skew_a_ms',
    N,
    'ms',
    false,
    "Date.now() less A's performance clock at the walk's start.",
  ),
  col(
    'clock_skew_b_ms',
    N,
    'ms',
    false,
    "Date.now() less B's performance clock at the walk's start.",
  ),
  col(
    'clock_skew_drift_ms',
    N,
    'ms',
    false,
    "The largest change of either skew by the walk's end.",
  ),
  col(
    'off_tile',
    I,
    '',
    true,
    "1 when B's final rest (its last frame, held for a step after the last key change) is 1 px or more off the tile the walker ended on; null when B has no final rest.",
  ),
  col(
    'delta_raw_keydown_ms',
    N,
    'ms',
    true,
    "B's Delta before its floor (still capped at a step) at the keydown, replayed.",
  ),
  col(
    'delta_raw_median_ms',
    N,
    'ms',
    true,
    "The median of B's replayed Delta before its floor (still capped at a step).",
  ),
  col(
    'delta_replay_err_max_ms',
    N,
    'ms',
    true,
    "The largest distance of the replayed Delta from the page's, over B's frames.",
  ),
  col('delta_replay_ok', B, '', true, 'The replay is within one frame interval of the page.'),
  col('stands50_dating', I, '', true, 'Stands counted in standstills_50 from a gap in the dating.'),
  col('stands50_late', I, '', true, 'Stands counted in standstills_50 from data arriving late.'),
  col(
    'stands50_unattributed',
    I,
    '',
    true,
    'Stands counted in standstills_50 with no logged step.',
  ),
  col('ws_updates', I, '', true, "The walker's updates in B's message log during the walk."),
  col('a_tile_ms', J, 'ms', true, "A's own drawn time of each tile of the walk."),
  col('a_fast_tiles', I, '', true, "A's own tiles drawn in 0.9 of a step or less."),
  col('a_tile_min_ms', N, 'ms', true, "A's shortest drawn tile."),
  col('page_reloads', I, '', false, 'Reloads of either page since the cell started; must be 0.'),
  col('load1', N, '', false, "The machine's 1-minute load average at the walk's start."),
  col('wall_ms', N, 'ms', false, 'The walk from its repositioning to its row.'),
  col(
    'effect_kind',
    S,
    '',
    true,
    'warp or encounter when the walk took its effect; null otherwise.',
  ),
  col(
    'effect_lead_ms',
    N,
    'ms',
    true,
    "The effect step's slot start less the time the door or the battle acted.",
  ),
  col(
    'effect_after_stall',
    I,
    '',
    true,
    "The effect's step counted from A's predicted step at the stall; null without a stall.",
  ),
  col(
    'effect_deferred',
    B,
    '',
    true,
    'The effect acted after the transaction that accepted its step.',
  ),
  col('own_pause_ms', N, 'ms', true, "A's own pause on the tile before the effect step."),
  col(
    'slide_before_swap',
    N,
    '',
    true,
    "The share of A's slide onto the door drawn before the map swapped.",
  ),
  col(
    'burst_step',
    I,
    '',
    true,
    "The burst path's step (its tile, not its send) the effect acted on; null outside a burst.",
  ),
  col('sends_n', I, '', true, "The scripted walker's sends; null when A's page walked."),
  col(
    'turn_wait_ms',
    N,
    'ms',
    true,
    "A's first keydown to its own first pixel off the start tile.",
  ),
  col(
    'primed',
    B,
    '',
    true,
    'The encounter countdown was one grass step from zero before the walk.',
  ),
  col(
    'refusals',
    J,
    '',
    false,
    "The walker's calls the server refused, counted by the error it named; {} when none.",
  ),
  col(
    'walker',
    S,
    '',
    true,
    "The crowd row's scripted walker the row records (w0 to w14); null outside the crowd rows.",
  ),
]);

/** The labels of an encounter row's battle, read after the walk. */
export const ENCOUNTER_LABELS = Object.freeze([
  'none',
  'burst',
  'stall25',
  'turn',
  'after1',
  'after2',
  'after3',
  'after6',
  'other',
]);

const TYPE_OK = {
  string: (v) => typeof v === 'string',
  integer: (v) => Number.isSafeInteger(v),
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  boolean: (v) => typeof v === 'boolean',
  json: (v) => typeof v === 'object' && v !== null,
};

/** Which measures a walk counts for (docs/remote-timeline.md, "Measures on any path of the mix"). */
export function countable(walk, { offPlan }) {
  const counts = !walk.warmup && !offPlan;
  const bump = walk.cls === 'bump';
  return {
    c_first_px: counts && !bump && walk.cls !== 'turn-walk',
    c_stop: counts && !bump,
    c_standstill: counts && !bump && walk.steps >= 2,
    c_turns: counts && walk.turnKinds.length > 0,
    c_interior: counts && walk.cls === 'stop-go-real',
  };
}

const isCrowd = (row) => typeof row.row_key === 'string' && row.row_key.startsWith('crowd:');

/** Why a well-typed value is not one its column takes. */
function valueProblems(name, v, row) {
  if (name === 'refusals') {
    if (Array.isArray(v)) return ['refusals: an array, not counts by error'];
    return Object.entries(v)
      .filter(([, n]) => !(Number.isSafeInteger(n) && n >= 0))
      .map(([cause, n]) => `refusals: ${cause} is ${JSON.stringify(n) ?? String(n)}, not a count`);
  }
  if (name === 'walker' && !isCrowd(row)) {
    return [`walker: ${v} on a row that is not a crowd row`];
  }
  if (name === 'encounter_kind') {
    if (typeof row.row_key !== 'string' || !row.row_key.startsWith('encounter:')) {
      return [`encounter_kind: ${v} on a row that is not an encounter row`];
    }
    if (!ENCOUNTER_LABELS.includes(v)) return [`encounter_kind: ${v} is not a label`];
  }
  return [];
}

/** Why a row does not fit the schema; empty when it does. */
export function rowProblems(row) {
  const problems = [];
  const known = new Set(ROW_SCHEMA.map((c) => c.name));
  for (const name of Object.keys(row)) {
    if (!known.has(name)) problems.push(`${name}: not a column of the schema`);
  }
  for (const c of ROW_SCHEMA) {
    if (!Object.hasOwn(row, c.name) || row[c.name] === undefined) {
      problems.push(`${c.name}: missing`);
      continue;
    }
    const v = row[c.name];
    if (v === null) {
      if (!c.nullable) problems.push(`${c.name}: null in a column that is never null`);
      else if (c.name === 'walker' && isCrowd(row)) problems.push('walker: null on a crowd row');
    } else if (!TYPE_OK[c.type](v)) {
      problems.push(`${c.name}: ${JSON.stringify(v) ?? String(v)} is not ${c.type}`);
    } else {
      problems.push(...valueProblems(c.name, v, row));
    }
  }
  return problems;
}

/** One line of `rows.jsonl`, its columns in the schema's order. */
export function encodeRow(row) {
  const problems = rowProblems(row);
  if (problems.length > 0) throw new Error(`not a row:\n  ${problems.join('\n  ')}`);
  return `${JSON.stringify(Object.fromEntries(ROW_SCHEMA.map((c) => [c.name, row[c.name]])))}\n`;
}

/**
 * The rows of a `.jsonl` text. A last line with no newline (a write cut short) is not parsed
 * and comes back as `tail`; the text without it is the repaired file.
 */
export function parseRows(text) {
  const cut = text.lastIndexOf('\n') + 1;
  const rows = text
    .slice(0, cut)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  return { rows, tail: text.slice(cut) };
}

/** The upper edges of the lateness histogram's bins, in ms; one more bin holds what is above. */
export const LATE_EDGES_MS = Object.freeze([0.25, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16, 32]);

export function lateHistogram(latenessMs) {
  const hist = new Array(LATE_EDGES_MS.length + 1).fill(0);
  for (const v of latenessMs) {
    const bin = LATE_EDGES_MS.findIndex((edge) => v <= edge);
    hist[bin === -1 ? LATE_EDGES_MS.length : bin] += 1;
  }
  return hist;
}

/** The upper edge of the bin holding the 99th-percentile message, by nearest rank. */
export function lateP99(hist) {
  const total = hist.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = Math.ceil(0.99 * total);
  let seen = 0;
  for (const [i, n] of hist.entries()) {
    seen += n;
    if (seen >= rank) return LATE_EDGES_MS[i] ?? Number.POSITIVE_INFINITY;
  }
  return Number.POSITIVE_INFINITY;
}
