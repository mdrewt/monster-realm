// np-a.9's held walk (remote-walk.spec.ts): the server-dated arrival of each held step, and which
// failed stream check a late step explains. Pure, so a unit test reaches it
// (client/src/e2eHeldStream.test.ts); a vitest cannot import a Playwright spec.

/** The server's step and tick, in ms: STEP_MS (game-core world.rs). */
export const SERVER_STEP_MS = 200;
/** The most a held step is dated before its arrival, in ms: ALLOW_MS (game-core world.rs). */
export const ALLOW_MS = 50;
/** How late after the previous step's end a held step is still dated ALLOW_MS before its
 *  arrival, in ms: LATE_STEP_SPAN_MS (game-core world.rs). */
export const LATE_STEP_SPAN_MS = SERVER_STEP_MS;

/** The walker's `character` row as a watcher frame drew it, with the server's stamps
 *  (`__game().why(id).row`): ms since the epoch, as decimal strings. */
export interface StampedRow {
  tileX: number;
  action: string;
  /** The start of the slot of the walker's latest move; an Idle row keeps its step's. */
  moveStartedAtMs: string;
  /** The time of the transaction that wrote the row: for a tick's row, that tick. */
  writtenAtMs: string;
}

/**
 * One held step after the first, by the tile it moved onto: `ms`, how long after the tick that
 * wrote the walker's Idle row on the previous tile it reached the server; `onEnd`, its slot starts
 * on the previous step's end, an arrival at most ALLOW_MS after that end; `unknown`, no watcher
 * frame drew an Idle row on the previous tile.
 */
export type HeldStep =
  | { readonly tile: number; readonly kind: 'ms'; readonly lateMs: number }
  | { readonly tile: number; readonly kind: 'onEnd' }
  | { readonly tile: number; readonly kind: 'unknown' };

/**
 * The held steps of a walk after its first, in walk order, from each watcher frame's row (`rows`,
 * in frame order, null for a frame with no row; consecutive rows with one `writtenAtMs` are one
 * row) and the start tile's x. The step's slot start is `next_held_slot` (game-core world.rs) of
 * its arrival L ms after the previous step's end, which this inverts: a start `d` ms after that
 * end is an arrival of `d + ALLOW_MS` for `0 < d <= LATE_STEP_SPAN_MS - ALLOW_MS`, of
 * `(d + LATE_STEP_SPAN_MS + ALLOW_MS) / 2` up to `d = LATE_STEP_SPAN_MS + ALLOW_MS`, and of `d`
 * past it, measured from the tick that wrote the first Idle row drawn on the previous tile. The
 * step off the start tile follows no step and is not listed.
 */
export function heldSteps(rows: readonly (StampedRow | null)[], startX: number): HeldStep[] {
  const distinct: StampedRow[] = [];
  for (const row of rows) {
    if (row !== null && distinct[distinct.length - 1]?.writtenAtMs !== row.writtenAtMs) {
      distinct.push(row);
    }
  }
  const out: HeldStep[] = [];
  /** The first Idle row on the current tile, once the watcher drew one. */
  let idle: StampedRow | undefined;
  for (let k = 1; k < distinct.length; k += 1) {
    const row = distinct[k] as StampedRow;
    const from = (distinct[k - 1] as StampedRow).tileX;
    if (row.tileX === from) {
      if (idle === undefined && row.action === 'Idle') idle = row;
      continue;
    }
    if (from !== startX) {
      if (idle === undefined) out.push({ tile: row.tileX, kind: 'unknown' });
      else {
        const prevEnd = Number(idle.moveStartedAtMs) + SERVER_STEP_MS;
        const d = Number(row.moveStartedAtMs) - prevEnd;
        const span = LATE_STEP_SPAN_MS + ALLOW_MS;
        if (d <= 0) out.push({ tile: row.tileX, kind: 'onEnd' });
        else {
          const late =
            d <= LATE_STEP_SPAN_MS - ALLOW_MS ? d + ALLOW_MS : d < span ? (d + span) / 2 : d;
          out.push({
            tile: row.tileX,
            kind: 'ms',
            lateMs: Math.round(prevEnd + late - Number(idle.writtenAtMs)),
          });
        }
      }
    }
    idle = row.action === 'Idle' ? row : undefined;
  }
  return out;
}

/** The held steps as a log: `<tile>@<ms>`, `<tile>@≤50` or `<tile>@?` each, space-joined. */
export function formatHeldSteps(steps: readonly HeldStep[]): string {
  return steps
    .map((s) =>
      s.kind === 'ms'
        ? `${s.tile}@${s.lateMs}`
        : s.kind === 'onEnd'
          ? `${s.tile}@≤${ALLOW_MS}`
          : `${s.tile}@?`,
    )
    .join(' ');
}

/** Whether a held step can explain a failed stream check: it reached the server SERVER_STEP_MS or
 *  more after its tick, or its lateness is not measured from that tick (`onEnd`, `unknown`). */
export function isLateStep(step: HeldStep): boolean {
  return step.kind !== 'ms' || step.lateMs >= SERVER_STEP_MS;
}

/** The stream checks of np-a.9's held walk. */
export type StreamCheck =
  | 'idle-rows'
  | 'two-steps-apart'
  | 'not-three-steps-apart'
  | 'missed-two-ticks'
  | 'inconclusive'
  | 'consecutive-ticks';

/** A gap between two consecutive position changes of a walk, as its watcher saw them. */
export interface StreamGap {
  /** The tile the change that starts the gap moved onto. */
  readonly startTile: number;
  /** The tile the change that ends the gap moved onto. */
  readonly endTile: number;
  /** The time between the two changes, in ms. */
  readonly ms: number;
  /** When the change that ends the gap reached the watcher, on the watcher's clock, in ms. */
  readonly endAtMs: number;
}

/**
 * The gap that ends at change `k` (1 <= k < tiles.length) of a walk: `tiles`, the tiles the
 * watcher held in order, and `arrivals`, when it first held each.
 */
export function gapEndingAt(
  tiles: readonly number[],
  arrivals: readonly number[],
  k: number,
): StreamGap {
  const endAtMs = arrivals[k] as number;
  return {
    startTile: tiles[k - 1] as number,
    endTile: tiles[k] as number,
    ms: endAtMs - (arrivals[k - 1] as number),
    endAtMs,
  };
}

/** A gap as a check's message names it: its length, ending tile and end, in whole ms. */
export function formatGap(gap: StreamGap): string {
  return `${Math.round(gap.ms)} ms ending at ${gap.endTile}@${Math.round(gap.endAtMs)}`;
}

/** A failed stream check: which, the gaps it fails on (none for a check that names none), and its
 *  message's first line. */
export interface StreamFault {
  readonly check: StreamCheck;
  readonly gaps: readonly StreamGap[];
  readonly message: string;
}

/** The checks that name the gaps they fail on. */
export const TILE_CHECKS: readonly StreamCheck[] = ['missed-two-ticks', 'consecutive-ticks'];

/**
 * The tiles of `gap` on which a late step explains `check` failing on it. A gap too long
 * (missed-two-ticks) comes from the step onto its ending tile reaching the server late; a late
 * start cannot lengthen the gap after it. A gap too short (consecutive-ticks) comes from the step
 * onto its starting tile: a step that reaches the server just after a tick is published a tick
 * late, and when its slot is over by then, as an Idle row at once; the walker releases the next
 * step on that row, and the next tick publishes it. A late step of any kind on its ending tile
 * counts as well: among them a step dated onto the previous step's end (`onEnd`), or after no
 * drawn Idle row (`unknown`), which here follows the previous change by one tick.
 */
function explainingTiles(check: StreamCheck, gap: StreamGap): readonly number[] {
  return check === 'consecutive-ticks' ? [gap.startTile, gap.endTile] : [gap.endTile];
}

/**
 * The first held step in walk order that explains `fault`, or undefined (`isExplained` also reads
 * the step off the start tile, which is not a held step of the list). For a check that names
 * gaps, a late step on a tile of a named gap that explains it (`explainingTiles`): a step missing
 * two ticks needs one such gap; two changes on consecutive ticks need every named gap to have a
 * late step on its starting or its ending tile, and one step on a tile two gaps share serves
 * both. For any other check, a late step anywhere in the walk (the log covers the gaps the
 * Idle-row and median checks read, and more than the inconclusive check reads).
 */
export function explainingStep(
  fault: StreamFault,
  steps: readonly HeldStep[],
): HeldStep | undefined {
  if (!TILE_CHECKS.includes(fault.check)) return steps.find(isLateStep);
  const explains = (step: HeldStep, gap: StreamGap): boolean =>
    isLateStep(step) && explainingTiles(fault.check, gap).includes(step.tile);
  if (
    fault.check === 'consecutive-ticks' &&
    !fault.gaps.every((g) => steps.some((s) => explains(s, g)))
  ) {
    return undefined;
  }
  return steps.find((s) => fault.gaps.some((g) => explains(s, g)));
}

/** A watcher frame's view of the walker: the tile and the action of the row it holds. */
export interface TileFrame {
  readonly tileX: number;
  readonly action: string;
}

/**
 * The tile next to the start tile when the watcher first drew the walker on it Idle, from each
 * frame in order and the start tile's x; undefined when it was first drawn Walking, or when the
 * walker was first drawn off the start tile on another tile. The step onto that tile follows no
 * step, so `heldSteps` does not date it. A late one shows as an Idle first row: a step that
 * reaches the server just after a tick is published a tick late, and its slot is over by then. A
 * stall of the watcher's frames that hides the Walking row looks the same.
 */
export function firstTileDrawnIdle(
  frames: readonly TileFrame[],
  startX: number,
): number | undefined {
  const first = frames.find((f) => f.tileX !== startX);
  if (first === undefined || first.action !== 'Idle') return undefined;
  return Math.abs(first.tileX - startX) === 1 ? first.tileX : undefined;
}

/** The named gap of a consecutive-ticks `fault` that starts on `firstIdleTile`, if any. */
function firstStepGap(
  fault: StreamFault,
  firstIdleTile: number | undefined,
): StreamGap | undefined {
  if (fault.check !== 'consecutive-ticks') return undefined;
  return fault.gaps.find((g) => g.startTile === firstIdleTile);
}

/**
 * Whether the runner's delay explains `fault`: a late step does (`explainingStep`), or, for two
 * changes on consecutive ticks, the step off the start tile does. That step explains the one gap
 * that starts on the tile it moved onto, when that tile was first drawn Idle (`firstIdleTile`,
 * from `firstTileDrawnIdle`); every other named gap still needs a late step of its own.
 */
export function isExplained(
  fault: StreamFault,
  steps: readonly HeldStep[],
  firstIdleTile: number | undefined,
): boolean {
  const first = firstStepGap(fault, firstIdleTile);
  if (first === undefined) return explainingStep(fault, steps) !== undefined;
  const gaps = fault.gaps.filter((g) => g !== first);
  return gaps.length === 0 || explainingStep({ ...fault, gaps }, steps) !== undefined;
}

/** The record of a setup repeated after `fault`, with its held steps, and the tile next to the
 *  start tile when its being first drawn Idle explains a gap of the fault. */
export function repeatRecord(
  setup: number,
  fault: StreamFault,
  steps: readonly HeldStep[],
  firstIdleTile?: number,
): string {
  const record = `setup ${setup}: ${fault.message}; held steps ${formatHeldSteps(steps) || '(none)'}`;
  return firstStepGap(fault, firstIdleTile) === undefined
    ? record
    : `${record}; tile ${firstIdleTile} first drawn Idle`;
}

/** The failure of a setup whose `fault` no late step explains, with the records of the setups
 *  repeated before it. */
export function streamFailure(
  setup: number,
  fault: StreamFault,
  steps: readonly HeldStep[],
  earlier: readonly string[],
): string {
  const base =
    `STREAM: setup ${setup} failed a stream check that no late step explains: ${fault.message}; ` +
    `held steps ${formatHeldSteps(steps) || '(none)'}`;
  return earlier.length === 0 ? base : `${base}; earlier setups repeated: ${earlier.join('; ')}`;
}
