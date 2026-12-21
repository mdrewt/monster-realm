// A night's rows as the record's walk records (docs/net-experiment.md, "The record"): each
// counted walk's eight measures, whether each applies and its value. Pure: rows in, records out.

import { leadOutside } from './effects.mjs';

const applying = (value) => ({ applies: true, value: value ?? null });
const NOT_APPLIED = Object.freeze({ applies: false, value: null });

/** 100 × the recoils of 3 px or more at the walk's stop, turns and interior stops it counts. */
function recoils(row) {
  const parts = [
    [row.c_stop, 1, row.stop_recoil_runs_3px],
    [row.c_turns, row.turns, row.turn_recoils_3px],
    [row.c_interior, row.interior_stops, row.interior_recoils_3px],
  ].filter(([counted]) => counted);
  if (parts.length === 0) return NOT_APPLIED;
  if (parts.some(([, events, n]) => events === null || n === null)) return applying(null);
  const events = parts.reduce((sum, [, e]) => sum + e, 0);
  if (events === 0) return NOT_APPLIED;
  return applying((100 * parts.reduce((sum, [, , n]) => sum + n, 0)) / events);
}

/** Whether the walk took its door or its battle (an encounter row by its label). */
function effectActed(row) {
  if (row.row_key.startsWith('encounter:')) {
    return row.encounter_kind != null && row.encounter_kind !== 'none';
  }
  return row.effect_kind != null;
}

/** 1 when the effect lead is outside −60 to 150 ms; on the door and encounter rows. */
function leadOutsideMeasure(row) {
  const effectRow =
    row.row_key === 'door-walk' ||
    row.row_key.startsWith('door:') ||
    row.row_key.startsWith('encounter:');
  if (!effectRow || !effectActed(row)) return NOT_APPLIED;
  return applying(leadOutside(row.effect_lead_ms ?? null));
}

// The door and encounter kinds whose walk stalls before its effect.
const STALL_KINDS = new Set(['after1', 'after2', 'after3', 'after6', 'turn', 'stall25']);
const stallBearing = (rowKey) => {
  const [part, kind] = rowKey.split(':');
  return (part === 'door' || part === 'encounter') && STALL_KINDS.has(kind);
};

const isCrowd = (row) => row.row_key.startsWith('crowd:');

function measuresOf(row) {
  const stall = row.row_key.startsWith('stall:');
  const straight = row.straight_moves;
  // A crowd walker has no A screen: B's excess stand-stills over its own send gaps, and its
  // recoils, are y2.16's two measures.
  if (isCrowd(row)) {
    return {
      excess_stand: row.c_standstill ? applying(row.excess_50) : NOT_APPLIED,
      first_px_ms: NOT_APPLIED,
      recoils_3px: recoils(row),
      compressed_share: NOT_APPLIED,
      off_tile: NOT_APPLIED,
      lead_outside: NOT_APPLIED,
      withdraw_px: NOT_APPLIED,
      withdraw_start_ms: NOT_APPLIED,
    };
  }
  // A scripted burst has no A screen to measure: it carries its effect lead alone.
  if (row.row_key.endsWith(':burst')) {
    return {
      excess_stand: NOT_APPLIED,
      first_px_ms: NOT_APPLIED,
      recoils_3px: NOT_APPLIED,
      compressed_share: NOT_APPLIED,
      off_tile: NOT_APPLIED,
      lead_outside: leadOutsideMeasure(row),
      withdraw_px: NOT_APPLIED,
      withdraw_start_ms: NOT_APPLIED,
    };
  }
  return {
    excess_stand: row.c_standstill ? applying(row.excess_50) : NOT_APPLIED,
    first_px_ms: row.c_first_px ? applying(row.first_px_ms) : NOT_APPLIED,
    recoils_3px: recoils(row),
    // A stall-bearing walk's catch-up after its stall is compressed by design: a stall row,
    // or a door or encounter kind that stalls before its effect.
    compressed_share:
      stall || stallBearing(row.row_key) || straight === 0
        ? NOT_APPLIED
        : applying(straight === null ? null : row.compressed_moves / straight),
    off_tile: applying(row.off_tile),
    lead_outside: leadOutsideMeasure(row),
    withdraw_px: stall ? applying(row.withdraw_px) : NOT_APPLIED,
    withdraw_start_ms:
      stall && (row.withdraw_px === null || row.withdraw_px >= 3)
        ? applying(row.withdraw_px === null ? null : row.withdraw_start_ms)
        : NOT_APPLIED,
  };
}

/** A walk's identity: what two nights share when they walked the same walk at a trace position. */
const walkOf = (row) =>
  JSON.stringify([
    row.seed,
    row.trace_sha256_up,
    row.trace_sha256_down,
    row.cls,
    row.planned_steps,
    row.start_facing,
    row.key_phases,
    row.release_phase,
  ]);

/**
 * A night's counted rows, one a walk (a crowd walk: one a walker): warm-ups and walks off plan
 * left out; a walk walked again after a restart is its row of the highest `attempt`, and two rows
 * of one walk and attempt are refused.
 */
export function countedRows(rows) {
  const latest = new Map();
  const seen = new Set();
  for (const row of rows) {
    if (row.warmup || row.off_plan) continue;
    const crowd = isCrowd(row);
    const key = [row.row_key, row.link, row.rate_hz, row.walk_k, crowd ? row.walker : ''].join('|');
    const held = latest.get(key);
    const attempt = `${key}|${row.attempt}`;
    if (seen.has(attempt)) {
      throw new Error(
        `two rows of ${row.row_key} ${row.link} ${row.rate_hz} Hz walk ${row.walk_k}${crowd ? ` walker ${row.walker}` : ''} attempt ${row.attempt}`,
      );
    }
    seen.add(attempt);
    if (held === undefined || row.attempt > held.attempt) latest.set(key, row);
  }
  return [...latest.values()];
}

/**
 * The records of a night's rows (the caller passes rows of `stage` `night` only; the
 * calibration's cells are not the plan's): one per counted walk (`countedRows`), paired between
 * nights by its trace position (`k<walk_k>`), its own cluster; a crowd walk gives one record per
 * walker it records, paired by walk and walker (`k<walk_k>.<walker>`) and clustered by walk.
 */
export function toWalkRecords(rows) {
  return countedRows(rows).map((row) => {
    const cluster = `k${row.walk_k}`;
    return {
      cell: { row_key: row.row_key, link: row.link, rate_hz: row.rate_hz },
      pair: isCrowd(row) ? `${cluster}.${row.walker}` : cluster,
      cluster,
      walk: walkOf(row),
      measures: measuresOf(row),
    };
  });
}
