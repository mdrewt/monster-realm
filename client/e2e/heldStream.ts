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

/** A failed stream check: which, the ending tiles of the gaps it names, and its message's first
 *  line. */
export interface StreamFault {
  readonly check: StreamCheck;
  readonly tiles: readonly number[];
  readonly message: string;
}

/** The checks that name the ending tile of each gap they fail on. */
export const TILE_CHECKS: readonly StreamCheck[] = ['missed-two-ticks', 'consecutive-ticks'];

/**
 * The first held step that explains `fault`, or undefined: for a check that names tiles, a late
 * step on one of them; for any other check, a late step anywhere in the walk (the log covers the
 * gaps the Idle-row and median checks read, and more than the inconclusive check reads).
 */
export function explainingStep(
  fault: StreamFault,
  steps: readonly HeldStep[],
): HeldStep | undefined {
  const named = TILE_CHECKS.includes(fault.check);
  return steps.find((s) => isLateStep(s) && (!named || fault.tiles.includes(s.tile)));
}

/** The record of a setup repeated after `fault`, with its held steps. */
export function repeatRecord(
  setup: number,
  fault: StreamFault,
  steps: readonly HeldStep[],
): string {
  return `setup ${setup}: ${fault.message}; held steps ${formatHeldSteps(steps) || '(none)'}`;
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
