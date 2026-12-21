// An earlier night as the baseline of this one (docs/net-experiment.md, "Against an earlier
// night"): which night and arm `--against` names, its plan as this runner's, and its walks
// re-scored from their recorded frames with the current measures. Pure: no clock, no files.
import {
  measureScriptedWalk,
  measureWalk,
  offTile,
  offTileAtExit,
  withdrawal,
} from './measures.mjs';
import { planOf } from './plan.mjs';
import { measuredWalk } from './walks.mjs';

const STEP_MS = 200;
const TILE_PX = 32;

/**
 * `--against`'s value as a run directory and an arm: the whole text when `isRunDir` takes it,
 * else `<dir>:<arm>` split at its last colon. Throws when neither is a run directory.
 */
export function parseAgainst(text, isRunDir) {
  if (isRunDir(text)) return { dir: text, arm: null };
  const at = text.lastIndexOf(':');
  const dir = text.slice(0, Math.max(0, at));
  const arm = text.slice(at + 1);
  if (at !== -1 && /^[A-Za-z0-9]+$/.test(arm) && isRunDir(dir)) return { dir, arm };
  throw new Error(`--against names no run directory: ${text}`);
}

/**
 * The night of a run's manifest as a baseline: its id, commit and plan. A night that ran arms
 * (its manifest lists them) needs one of them named; a night of one build takes none.
 */
export function againstNight(manifest, arm) {
  if (manifest.stages?.night === undefined) throw new Error(`run ${manifest.runId} has no night`);
  if (Array.isArray(manifest.arms)) {
    const names = manifest.arms.map((a) => a.arm);
    if (!names.includes(arm)) {
      throw new Error(
        `run ${manifest.runId} ran the arms ${names.join(', ')}: name one as <run-dir>:<arm>, not ${String(arm)}`,
      );
    }
  } else if (arm !== null) {
    throw new Error(`run ${manifest.runId} ran one build: it has no arm ${arm}`);
  }
  return {
    runId: manifest.runId,
    sha: manifest.sha,
    arm,
    groups: planOf(manifest.stages.night.groups),
  };
}

/** A run's night rows, of one arm when the night ran several. */
export function nightRows(rows, arm) {
  return rows.filter((r) => r.stage === 'night' && (arm === null || r.arm === arm));
}

/**
 * A recorded row with the current measures of its frames line. A scripted burst has no frames
 * and is returned as it is. `lead_outside`'s effect columns, and every column the frames do not
 * give, stay the row's own; so does `off_tile` when the line does not hold the walker's end tile.
 */
export function rescoreRow(row, line) {
  if (row.row_key.endsWith(':burst')) return row;
  const frameMs = (1000 / 60) * (row.rate_hz === 30 ? 2 : 1);
  if (row.row_key.startsWith('crowd:')) {
    const w = line.walkers.find((x) => x.walker === row.walker);
    if (w === undefined) {
      throw new Error(`walk ${row.walk_k} of ${row.cell} has no frames of walker ${row.walker}`);
    }
    if (w.frames_b.length === 0) return row;
    const scripted = { keys: w.keys, framesB: w.frames_b, stepMs: STEP_MS, tilePx: TILE_PX };
    return {
      ...row,
      ...measureScriptedWalk({ ...scripted, walk: w.walk, sends: w.sends, frameMs }),
      off_tile: offTile({ ...scripted, end: w.end }),
    };
  }
  const doorWalk = row.protocol === 'door-walk';
  if (doorWalk && !Number.isInteger(line.walk.effectIndex)) {
    throw new Error(`walk ${row.walk_k} of ${row.cell}: a door walk with no door tile index`);
  }
  const { framesA, framesB, fired: keys } = line;
  const { walk } = measuredWalk(line.walk, line.tiles, line.aborted);
  const out = {
    ...row,
    ...measureWalk({
      walk,
      keys,
      framesA,
      framesB,
      stepMs: STEP_MS,
      tilePx: TILE_PX,
      frameMs,
      entersAt: doorWalk ? line.walk.effectIndex : null,
    }),
  };
  if (Number.isFinite(row.stall_start_ms)) {
    const fromT = row.keydown_epoch_ms + row.stall_start_ms;
    const withdrawn = withdrawal({ walk, keys, framesB, fromT, tilePx: TILE_PX });
    out.withdraw_px = withdrawn.maxPx;
    out.withdraw_start_ms = withdrawn.startMs;
  }
  if (row.protocol === 'door') {
    out.off_tile = offTileAtExit({ framesB, exitTile: line.walk.effectTile, tilePx: TILE_PX });
  } else if (Number.isFinite(line.end?.x) && Number.isFinite(line.end?.y)) {
    out.off_tile = offTile({ keys, framesB, end: line.end, stepMs: STEP_MS, tilePx: TILE_PX });
  }
  return out;
}

/**
 * A night's rows re-scored, in order. `linesOf(cellId)` gives a cell's frames lines; a row's line
 * is the last with its walk, attempt and warm-up flag. Throws on a row with frames and no line.
 */
export function rescoreRows(rows, linesOf) {
  return rows.map((row) => {
    if (row.row_key.endsWith(':burst')) return row;
    const line = linesOf(row.cell).findLast(
      (l) => l.walk_k === row.walk_k && l.attempt === row.attempt && l.warmup === row.warmup,
    );
    if (line === undefined) {
      throw new Error(
        `no frames line for walk ${row.walk_k} of ${row.cell} (attempt ${row.attempt})`,
      );
    }
    return rescoreRow(row, line);
  });
}
