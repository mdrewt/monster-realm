// render/remoteTimeline.ts — the watcher: where a remote character is drawn, from its dated moves.
// PURE: no clock of its own, no store, no module state. Rows and move events go in, in arrival
// order; a render time goes in with each frame; a position comes out.
//
// The server dates every accepted input (its slot start is the row's `move_started_at_ms`) and
// publishes a change of input at once as a move event; the 200 ms tick's row carries the tile, the
// newest slot and `held`. The watcher turns those into known moves on the server timeline and
// draws them at one render time, a little behind the server's present:
//
// - Schedule. A known move starts at the latest of its slot, the end of the move before it and
//   the render time of the frame that first draws after it became known, so no move begins
//   part-way along its tile. A move that starts late is drawn over the watcher's `compress` share
//   of its duration (COMPRESS unless the watcher is built with another).
// - Continuation. While the row is `held` and the last known move is a step in the faced
//   direction, one implied step is drawn past it at cadence: onto a walkable tile only, never off
//   a warp tile or a stop bound, never a second one, and not again after one was withdrawn until
//   a new step is known.
// - A change event makes the steps up to its `from` known, dated back from its slot, confirms an
//   implied tile on that path or withdraws one that is not on it, and then adds the change itself. A row
//   ahead of the known tile along a straight walk does the same from the row's slot.
// - Withdrawal walks the remote back to the known tile at walking speed.
// - Placing. A first row, a row no straight walk reaches, an event whose `from` is behind the
//   known tile or off the line of its `prevDir`, and a remote REMOTE_SNAP_TILES or more behind
//   the tile its slots say it has reached are drawn on the tile at once. The steps up to an
//   event's `from` are placed by their slots like any others, never by the event, and after a
//   withdrawal under way has ended; the moves left after a placing are scheduled from its frame.
//   Once the remote has left, an event whose `from` is REMOTE_SNAP_TILES or more from the drawn
//   position places it on `from`.
// - Entering. A watcher built `entering` draws nothing before the render time its first row takes
//   effect (`arrivalMs`): a remote that arrives through a warp is first drawn when its door step
//   ends, on the arrival tile, and its known moves are walked from there.
// - Leaving. A `Leave` event dates the remote's departure at its `fromSlotMs`, the server's time
//   of a departure other than through a door. Without one, a row of another zone than the
//   watcher's first row's, or `leave`, dates it; the event's date replaces either. Its known moves
//   are drawn on, no implied step starts, and it is gone once the render time reaches the date:
//   after a frame has drawn it at rest on the warp tile when its known moves end on one, and
//   LEAVE_WAIT_MAX_STEPS steps after the first frame that saw the departure at the latest.
//
// `RenderClock` is the render time: the server's present less Delta and a flat buffer, never
// decreasing, moved toward that target at `compress` to 1/`compress` of wall time.
//
// The flat buffer and `compress` are the watcher's values (`WATCHER_VALUES`); a clock, a watcher
// and the resolver take others when built, which is how a recorded night is replayed at
// candidate values (scripts/net-experiment/replay.mjs).

import type { WasmDirection } from '../convert/convert';
import { FACING_STEP, type MoveEventKind } from '../net/store';
import { INTERP_FLAT_BUFFER_MS, REMOTE_SNAP_TILES } from './config';

/** A move that starts late is drawn over this share of its duration. */
export const COMPRESS = 0.9;

/** The values a clock and a watcher draw by: the flat buffer the render time stays behind the
 *  server's present less Delta, in ms, and the share of its duration a late move is drawn over. */
export interface WatcherValues {
  readonly bufferMs: number;
  readonly compress: number;
}

/** The values the client draws remotes with. */
export const WATCHER_VALUES: WatcherValues = Object.freeze({
  bufferMs: INTERP_FLAT_BUFFER_MS,
  compress: COMPRESS,
});

/** `WATCHER_VALUES` with `over` applied. A buffer below 0 or not finite, or a `compress` outside
 *  (0, 1], is a RangeError. */
export function watcherValues(over: Partial<WatcherValues> = {}): WatcherValues {
  const bufferMs = over.bufferMs ?? WATCHER_VALUES.bufferMs;
  const compress = over.compress ?? WATCHER_VALUES.compress;
  if (!Number.isFinite(bufferMs) || bufferMs < 0)
    throw new RangeError(`bufferMs ${bufferMs}: a finite number of ms, 0 or more`);
  if (!Number.isFinite(compress) || compress <= 0 || compress > 1)
    throw new RangeError(`compress ${compress}: a number above 0, at most 1`);
  return { bufferMs, compress };
}
/** Implied tiles drawn past the newest known move. The watcher draws exactly one implied step:
 *  its schedule, its confirmation and its withdrawal are written for one tile. */
export const CONTINUE_TILES = 1;
/** A row more tiles ahead of the known tile than this is placed, not walked. A walker at
 *  cadence is a tile a tick ahead; a tick and the server's slot lead (`TOO_EARLY_MS`) together
 *  hold four slot starts, so a burst after a stall can put a row four tiles ahead, and that
 *  row is placed. */
export const ROW_WALK_MAX_TILES = 3;

/** Most steps past a row's write stamp that the row's zone change takes effect (`arrivalMs`). */
export const ARRIVAL_WAIT_MAX_STEPS = 2;
/** Most steps of render time a remote that left is still drawn for. */
export const LEAVE_WAIT_MAX_STEPS = 4;

/** Finished moves kept for `why`. */
const FINISHED_KEPT = 4;

/** The render time a frame aims at: the server's present less Delta and the flat buffer. */
export function renderTarget(
  serverNowMs: number,
  deltaMs: number,
  bufferMs: number = INTERP_FLAT_BUFFER_MS,
): number {
  return serverNowMs - deltaMs - bufferMs;
}

/** The render time a row that enters or leaves a zone takes effect: the end of the slot it
 *  carries when that is after its write (a warp is written before its door step ends), else its
 *  write; never more than ARRIVAL_WAIT_MAX_STEPS steps after the write. */
export function arrivalMs(row: Pick<WatcherRow, 'slotMs' | 'writtenAtMs'>, stepMs: number): number {
  const latest = row.writtenAtMs + ARRIVAL_WAIT_MAX_STEPS * stepMs;
  return Math.max(row.writtenAtMs, Math.min(row.slotMs + stepMs, latest));
}

/** One frame's reading of the clocks: the local clock, the server-time estimate at it, Delta. */
export interface ClockFrame {
  readonly wallMs: number;
  readonly serverNowMs: number;
  readonly deltaMs: number;
}

/** The render time every remote of a frame is read at. */
export class RenderClock {
  readonly #stepMs: number;
  readonly #bufferMs: number;
  readonly #compress: number;
  #t: number | undefined;
  #wallMs = 0;

  constructor(opts: { readonly stepMs: number } & Partial<WatcherValues>) {
    this.#stepMs = opts.stepMs;
    this.#bufferMs = opts.bufferMs ?? WATCHER_VALUES.bufferMs;
    this.#compress = opts.compress ?? WATCHER_VALUES.compress;
  }

  /** Advance to a frame. The render time never decreases: it runs at `compress` of wall time while
   *  ahead of its target and at 1/`compress` while behind, never crossing it; `fast` false holds the
   *  upper rate at wall speed (a compressed move is on screen, and the two speed-ups never
   *  stack). A target more than a step ahead is taken at once. */
  advance(
    frame: ClockFrame,
    fast: boolean,
  ): { readonly renderTimeMs: number; readonly targetMs: number } {
    const targetMs = renderTarget(frame.serverNowMs, frame.deltaMs, this.#bufferMs);
    const before = this.#t;
    if (before === undefined) {
      this.#t = targetMs;
    } else {
      const dw = Math.max(0, frame.wallMs - this.#wallMs);
      if (targetMs - (before + dw) > this.#stepMs) this.#t = targetMs;
      else {
        const upper = before + (fast ? dw / this.#compress : dw);
        this.#t = Math.min(Math.max(targetMs, before + this.#compress * dw), upper);
      }
    }
    this.#wallMs = frame.wallMs;
    return { renderTimeMs: this.#t, targetMs };
  }
}

/** The columns of a `character` row the watcher reads. */
export interface WatcherRow {
  readonly zoneId: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly facing: WasmDirection;
  readonly held: boolean;
  /** `move_started_at_ms`: the slot start of the character's newest move. */
  readonly slotMs: number;
  readonly writtenAtMs: number;
}

/** A `move_event` row: one change in a character's input, or its leaving the zone (`Leave`). */
export interface WatcherEvent {
  readonly kind: MoveEventKind;
  /** The facing after the change. */
  readonly dir: WasmDirection;
  /** The character's facing before the change. */
  readonly prevDir: WasmDirection;
  readonly fromX: number;
  readonly fromY: number;
  /** When the change begins; for a stop, the end of the last slot; for a leave, the server's
   *  time of the departure. */
  readonly fromSlotMs: number;
  readonly acceptedAtMs: number;
}

export interface WatcherFrame {
  /** `RenderClock.advance`'s; never decreases across a watcher's frames. */
  readonly renderTimeMs: number;
  readonly walkable: (tileX: number, tileY: number) => boolean;
  readonly isWarp?: (tileX: number, tileY: number) => boolean;
  /** A tile on the path the implied step never leaves. */
  readonly stopBound?: { readonly x: number; readonly y: number };
  readonly reduceMotion?: boolean;
}

/** What set a frame's position: a known move, the implied step (or standing on its unconfirmed
 *  tile), a withdrawal, standing on the known tile, a placing, or the reduced-motion arm. */
export type WatcherBranch = 'known' | 'implied' | 'withdraw' | 'stand' | 'place' | 'reduced-motion';

export interface WatcherMove {
  readonly kind: 'step' | 'turn' | 'bump' | 'withdraw';
  readonly dir: WasmDirection;
  /** Tile units; a withdraw starts off-tile. */
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  /** The server's slot start; an implied step's and a withdraw's own start. */
  readonly slotMs: number;
  /** The scheduled start on the render timeline; null until a frame schedules the move. */
  readonly startMs: number | null;
  /** The drawn duration in render-time ms; null until scheduled. */
  readonly durationMs: number | null;
  readonly compressed: boolean;
  readonly implied: boolean;
}

export interface WatcherWhy {
  /** Up to four finished moves, then every unfinished one, oldest first; the implied step and a
   *  withdraw included. */
  readonly knownMoves: readonly WatcherMove[];
  /** The implied step's tile while it is drawn or stood on unconfirmed. */
  readonly impliedTile: { readonly x: number; readonly y: number } | null;
  readonly held: boolean;
  /** What last set `held`: a row, or the kind of the stop event. */
  readonly heldSetBy: 'row' | 'StopReleased' | 'StopLock' | 'StopWarp' | 'StopEncounter';
  /** The newest row's slot and write stamp; the newest event's slot and accept stamp. */
  readonly stamps: {
    readonly rowSlotMs: number;
    readonly rowWrittenAtMs: number;
    readonly eventFromSlotMs: number | null;
    readonly eventAcceptedAtMs: number | null;
  };
  readonly renderTimeMs: number;
  readonly branch: WatcherBranch;
}

/** Whether a frame draws the remote: not yet (`entering`, before its first row takes effect), yes
 *  (`present`), or no longer (`gone`, from the frame its departure takes effect). */
export type WatcherPhase = 'entering' | 'present' | 'gone';

export interface WatcherDraw {
  /** Fractional tile units; the known tile on a frame that does not draw the remote. */
  readonly x: number;
  readonly y: number;
  readonly facing: WasmDirection;
  /** A step or a withdraw is in progress at this frame. */
  readonly moving: boolean;
  readonly phase: WatcherPhase;
  readonly why: WatcherWhy;
}

/** A move as the watcher holds it: `WatcherMove`, its fields set as it is scheduled, confirmed. */
interface Move {
  kind: WatcherMove['kind'];
  dir: WasmDirection;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  slotMs: number;
  /** The move's duration at walking speed. */
  nominalMs: number;
  startMs: number | null;
  durationMs: number | null;
  compressed: boolean;
  implied: boolean;
}

type StopKind = Exclude<WatcherWhy['heldSetBy'], 'row'>;

function isStop(kind: MoveEventKind): kind is StopKind {
  return (
    kind === 'StopReleased' ||
    kind === 'StopLock' ||
    kind === 'StopWarp' ||
    kind === 'StopEncounter'
  );
}

/** The direction of a displacement along one axis; undefined for none or a diagonal. */
function axisDir(dx: number, dy: number): WasmDirection | undefined {
  if (dx !== 0 && dy !== 0) return undefined;
  if (dx > 0) return 'East';
  if (dx < 0) return 'West';
  if (dy > 0) return 'South';
  if (dy < 0) return 'North';
  return undefined;
}

function endOf(m: Move): number {
  return (m.startMs ?? Number.POSITIVE_INFINITY) + (m.durationMs ?? 0);
}

export class RemoteWatcher {
  readonly #stepMs: number;
  readonly #turnMs: number;
  readonly #compress: number;
  /** The newest row; undefined before the first. */
  #row: WatcherRow | undefined;
  #eventFromSlotMs: number | null = null;
  #eventAcceptedAtMs: number | null = null;
  /** Where the remote stands before the first of `#moves`. */
  #anchor: { x: number; y: number; facing: WasmDirection } = { x: 0, y: 0, facing: 'South' };
  /** The known tile and facing: the state after every known move. */
  #kx = 0;
  #ky = 0;
  #facing: WasmDirection = 'South';
  /** The moves drawn after the anchor, oldest first: finished ones kept for `why`, then the
   *  unfinished; an implied step, when there is one, is the last of them. */
  #moves: Move[] = [];
  #implied: Move | undefined;
  /** An implied step was withdrawn since the last step became known. */
  #impliedSpent = false;
  #held = false;
  #heldSetBy: WatcherWhy['heldSetBy'] = 'row';
  /** The newest server slot seen, and when it ends. */
  #newestSlotMs = Number.NEGATIVE_INFINITY;
  #newestSlotEndMs = Number.NEGATIVE_INFINITY;
  /** Where and when the last frame drew the remote; undefined before the first frame. */
  #last: { x: number; y: number; t: number } | undefined;
  /** The step a placing ended on, while no move is known after it: the last known move. */
  #arrived: { readonly dir: WasmDirection; readonly endMs: number } | undefined;
  /** A placing the next frame reports. */
  #placed = false;
  #walkable: WatcherFrame['walkable'] | undefined;
  readonly #entering: boolean;
  /** The render time the remote is first drawn at; undefined when it is drawn at once. */
  #visibleFromMs: number | undefined;
  /** A frame has drawn the remote. */
  #shown = false;
  /** The last frame drew the remote at rest, every move finished. */
  #rested = false;
  /** The departure: its date, the row of another zone that told of it (none once a `Leave`
   *  event dates it), and the render time of the first frame after it (which looks for the
   *  row's door step). */
  #leave:
    | { readonly atMs: number; readonly by: WatcherRow | undefined; firstT: number | undefined }
    | undefined;
  #gone = false;

  constructor(opts: {
    readonly stepMs: number;
    readonly turnMs: number;
    /** Draw nothing before the first row takes effect (`arrivalMs`). */
    readonly entering?: boolean;
    /** The share of its duration a late move is drawn over (`WATCHER_VALUES.compress`). */
    readonly compress?: number;
  }) {
    this.#stepMs = opts.stepMs;
    this.#turnMs = opts.turnMs;
    this.#compress = opts.compress ?? WATCHER_VALUES.compress;
    this.#entering = opts.entering === true;
  }

  /** One `character` row, in arrival order. A row of another zone than the first row's is the
   *  remote's departure, dated `arrivalMs` unless a `Leave` event has dated it; every row after
   *  a departure is ignored. */
  row(row: WatcherRow): void {
    const before = this.#row;
    if (before === undefined) {
      if (this.#entering) this.#visibleFromMs = arrivalMs(row, this.#stepMs);
    } else if (row.zoneId !== before.zoneId) {
      this.#leave ??= { atMs: arrivalMs(row, this.#stepMs), by: row, firstT: undefined };
      return;
    } else if (this.#leave !== undefined) {
      return;
    }
    this.#row = row;
    this.#held = row.held;
    this.#heldSetBy = 'row';
    const dx = row.tileX - this.#kx;
    const dy = row.tileY - this.#ky;
    const k = Math.abs(dx) + Math.abs(dy);
    const along = axisDir(dx, dy);
    if (before === undefined || (k > 0 && along === undefined) || k > ROW_WALK_MAX_TILES) {
      this.#place(row.tileX, row.tileY, row.facing);
      this.#noteSlot(row.slotMs, this.#stepMs);
      return;
    }
    if (along === undefined) {
      // The same tile: the server's newest move did not leave it.
      const newer = row.slotMs > this.#newestSlotMs;
      if (this.#implied !== undefined && (!row.held || row.facing !== this.#implied.dir || newer))
        this.#withdraw();
      if (row.facing !== this.#facing) this.#push('turn', row.facing, row.slotMs);
      else if (newer) this.#push('bump', row.facing, row.slotMs);
      return;
    }
    // k tiles along a straight walk: the row's newest move is the last step, or a turn after it.
    const turnsAfter = row.facing !== along;
    const lastStepSlot = turnsAfter ? row.slotMs - this.#stepMs : row.slotMs;
    this.#walkTo(k, along, lastStepSlot);
    if (turnsAfter) this.#push('turn', row.facing, row.slotMs);
  }

  /** The remote's row is gone from the store and no `Leave` event told of it: a departure dated
   *  `atMs` on the server timeline. Ignored before the first row and after a departure. */
  leave(atMs: number): void {
    if (this.#row === undefined) return;
    this.#leave ??= { atMs, by: undefined, firstT: undefined };
  }

  /** Whether the remote has departed (a `Leave` event, `leave`, or a row of another zone). */
  left(): boolean {
    return this.#leave !== undefined;
  }

  /** One move event, in arrival order. Ignored before the first row. A `Leave` is the remote's
   *  departure other than through a door, dated its `fromSlotMs`: that date replaces one a row of
   *  another zone or `leave` gave, whichever arrived first, and the event moves nothing. */
  event(event: WatcherEvent): void {
    if (this.#row === undefined) return;
    if (event.kind === 'Leave') {
      this.#eventFromSlotMs = event.fromSlotMs;
      this.#eventAcceptedAtMs = event.acceptedAtMs;
      if (!this.#gone)
        this.#leave = { atMs: event.fromSlotMs, by: undefined, firstT: this.#leave?.firstT };
      return;
    }
    // A direction this page does not know (events are not checked against the four) moves nothing.
    if (!Object.hasOwn(FACING_STEP, event.dir)) return;
    this.#eventFromSlotMs = event.fromSlotMs;
    this.#eventAcceptedAtMs = event.acceptedAtMs;
    const dx = event.fromX - this.#kx;
    const dy = event.fromY - this.#ky;
    const k = Math.abs(dx) + Math.abs(dy);
    if (k === 0) {
      const implied = this.#implied;
      if (implied !== undefined) {
        if (event.kind === 'Move' && event.dir === implied.dir) {
          // The implied step is this move.
          this.#confirm(implied, event.fromSlotMs);
          this.#noteSlot(event.fromSlotMs, this.#stepMs);
          return;
        }
        this.#withdraw();
      }
    } else if (axisDir(dx, dy) === event.prevDir) {
      this.#walkTo(k, event.prevDir, event.fromSlotMs - this.#stepMs);
    } else {
      this.#place(event.fromX, event.fromY, event.prevDir);
    }
    // A remote that has left does not linger to walk far: drawn too far from `from`, it is put
    // on it.
    const drawn = this.#last ?? this.#anchor;
    if (
      this.#leave !== undefined &&
      Math.abs(event.fromX - drawn.x) + Math.abs(event.fromY - drawn.y) >= REMOTE_SNAP_TILES
    )
      this.#place(event.fromX, event.fromY, event.prevDir);

    if (isStop(event.kind)) {
      this.#held = false;
      this.#heldSetBy = event.kind;
      return;
    }
    if (event.kind === 'Turn') {
      this.#push('turn', event.dir, event.fromSlotMs);
      return;
    }
    const [sx, sy] = FACING_STEP[event.dir];
    const steps =
      event.kind === 'Move' ||
      (event.kind === 'Jump' && this.#walkable?.(this.#kx + sx, this.#ky + sy) === true);
    this.#push(steps ? 'step' : 'bump', event.dir, event.fromSlotMs);
  }

  /** Whether an unfinished compressed move is scheduled. */
  compressing(): boolean {
    const t = this.#last?.t ?? Number.NEGATIVE_INFINITY;
    return this.#moves.some((m) => m.compressed && m.startMs !== null && endOf(m) > t);
  }

  /** The remote's position at a frame. Throws before the first row. */
  draw(frame: WatcherFrame): WatcherDraw {
    const row = this.#row;
    if (row === undefined) throw new Error('RemoteWatcher.draw: no row yet');
    this.#walkable = frame.walkable;
    if (this.#gone) return this.#undrawn('gone', frame.renderTimeMs);
    if (frame.reduceMotion === true) {
      if (this.#leave !== undefined) return this.#depart(frame.renderTimeMs);
      this.#place(row.tileX, row.tileY, row.facing);
      this.#last = { x: row.tileX, y: row.tileY, t: frame.renderTimeMs };
      this.#shown = true;
      return this.#account(
        row.tileX,
        row.tileY,
        row.facing,
        false,
        'reduced-motion',
        frame.renderTimeMs,
      );
    }
    const before = this.#last;
    const t = before === undefined ? frame.renderTimeMs : Math.max(before.t, frame.renderTimeMs);
    const leave = this.#leave;
    if (!this.#shown) {
      if (leave !== undefined) return this.#depart(t);
      if (this.#visibleFromMs !== undefined && t < this.#visibleFromMs)
        return this.#undrawn('entering', t);
    }
    if (leave !== undefined) {
      if (leave.firstT === undefined) {
        leave.firstT = t;
        this.#doorStep(leave.by, frame);
      }
      // On a warp tile the remote is drawn at rest before it goes: the frame before drew it
      // there, and no move has become known since.
      const rested = this.#rested && this.#moves.every((m) => m.startMs !== null);
      const due = t >= leave.atMs && (frame.isWarp?.(this.#kx, this.#ky) !== true || rested);
      if (due || t - leave.firstT >= LEAVE_WAIT_MAX_STEPS * this.#stepMs) return this.#depart(t);
    }
    this.#placeWhereDue(t);
    this.#schedule(t);
    this.#imply(frame, t, before?.t);

    let { x, y, facing } = this.#anchor;
    let active: Move | undefined;
    for (const m of this.#moves) {
      if (m.startMs === null || m.durationMs === null || t < m.startMs) break;
      if (m.kind !== 'withdraw') facing = m.dir;
      if (t >= m.startMs + m.durationMs) {
        x = m.toX;
        y = m.toY;
        continue;
      }
      active = m;
      const a = (t - m.startMs) / m.durationMs;
      x = m.fromX + (m.toX - m.fromX) * a;
      y = m.fromY + (m.toY - m.fromY) * a;
      break;
    }
    this.#rested = this.#moves.every((m) => endOf(m) <= t);
    this.#prune(t);
    this.#last = { x, y, t };
    this.#shown = true;

    let branch: WatcherBranch;
    if (this.#placed) branch = 'place';
    else if (active?.kind === 'withdraw') branch = 'withdraw';
    else if (active?.implied === true || (active === undefined && this.#implied !== undefined))
      branch = 'implied';
    else branch = active === undefined ? 'stand' : 'known';
    this.#placed = false;
    const moving = active !== undefined && (active.kind === 'step' || active.kind === 'withdraw');
    return this.#account(x, y, facing, moving, branch, t);
  }

  /** The remote is gone from this frame on. */
  #depart(t: number): WatcherDraw {
    this.#gone = true;
    return this.#undrawn('gone', t);
  }

  /** A frame that does not draw the remote: the known tile, at rest. */
  #undrawn(phase: 'entering' | 'gone', t: number): WatcherDraw {
    return this.#account(this.#kx, this.#ky, this.#facing, false, 'stand', t, phase);
  }

  /** The door step a departure's row tells of: a row written while its slot is open, one step
   *  along its facing from the known tile onto a warp tile, makes that step known. */
  #doorStep(by: WatcherRow | undefined, frame: WatcherFrame): void {
    if (by === undefined || frame.isWarp === undefined) return;
    if (by.slotMs + this.#stepMs <= by.writtenAtMs) return;
    if (!Object.hasOwn(FACING_STEP, by.facing)) return;
    const [sx, sy] = FACING_STEP[by.facing];
    if (frame.isWarp(this.#kx, this.#ky) || !frame.isWarp(this.#kx + sx, this.#ky + sy)) return;
    this.#walkTo(1, by.facing, by.slotMs);
  }

  #account(
    x: number,
    y: number,
    facing: WasmDirection,
    moving: boolean,
    branch: WatcherBranch,
    renderTimeMs: number,
    phase: WatcherPhase = 'present',
  ): WatcherDraw {
    const row = this.#row as WatcherRow;
    const implied = this.#implied;
    return {
      x,
      y,
      facing,
      moving,
      phase,
      why: {
        knownMoves: this.#moves.map(
          ({
            kind,
            dir,
            fromX,
            fromY,
            toX,
            toY,
            slotMs,
            startMs,
            durationMs,
            compressed,
            implied,
          }) => ({
            kind,
            dir,
            fromX,
            fromY,
            toX,
            toY,
            slotMs,
            startMs,
            durationMs,
            compressed,
            implied,
          }),
        ),
        impliedTile: implied === undefined ? null : { x: implied.toX, y: implied.toY },
        held: this.#held,
        heldSetBy: this.#heldSetBy,
        stamps: {
          rowSlotMs: row.slotMs,
          rowWrittenAtMs: row.writtenAtMs,
          eventFromSlotMs: this.#eventFromSlotMs,
          eventAcceptedAtMs: this.#eventAcceptedAtMs,
        },
        renderTimeMs,
        branch,
      },
    };
  }

  /** Remember a server slot when it is the newest seen. */
  #noteSlot(slotMs: number, nominalMs: number): void {
    if (slotMs < this.#newestSlotMs) return;
    this.#newestSlotMs = slotMs;
    this.#newestSlotEndMs = slotMs + nominalMs;
  }

  /** Add one known move from the known tile and make its end the known state. */
  #push(kind: 'step' | 'turn' | 'bump', dir: WasmDirection, slotMs: number): void {
    const [sx, sy] = kind === 'step' ? FACING_STEP[dir] : [0, 0];
    const nominalMs = kind === 'turn' ? this.#turnMs : this.#stepMs;
    this.#moves.push({
      kind,
      dir,
      fromX: this.#kx,
      fromY: this.#ky,
      toX: this.#kx + sx,
      toY: this.#ky + sy,
      slotMs,
      nominalMs,
      startMs: null,
      durationMs: null,
      compressed: false,
      implied: false,
    });
    this.#kx += sx;
    this.#ky += sy;
    this.#facing = dir;
    if (kind === 'step') this.#impliedSpent = false;
    this.#noteSlot(slotMs, nominalMs);
  }

  /** The implied step turned out to be a known step with slot `slotMs`: it keeps its drawn
   *  schedule. */
  #confirm(implied: Move, slotMs: number): void {
    implied.implied = false;
    implied.slotMs = slotMs;
    this.#implied = undefined;
    this.#impliedSpent = false;
    this.#kx = implied.toX;
    this.#ky = implied.toY;
    this.#facing = implied.dir;
  }

  /** Make `k` steps along `dir` from the known tile known, the last with slot `lastSlotMs` and
   *  each earlier one a step before the next. An implied step along `dir` is the first of them;
   *  one in another direction is withdrawn. A facing change before them is a known turn only
   *  where a turn fits the server's timeline: the newest slot seen ended a turn or more before
   *  the first step. */
  #walkTo(k: number, dir: WasmDirection, lastSlotMs: number): void {
    const firstSlotMs = lastSlotMs - (k - 1) * this.#stepMs;
    let done = 0;
    const implied = this.#implied;
    if (implied !== undefined) {
      if (implied.dir === dir) {
        this.#confirm(implied, firstSlotMs);
        done = 1;
      } else this.#withdraw();
    }
    if (done === 0 && dir !== this.#facing && this.#newestSlotEndMs <= firstSlotMs - this.#turnMs)
      this.#push('turn', dir, firstSlotMs - this.#turnMs);
    for (let i = done; i < k; i++) this.#push('step', dir, firstSlotMs + i * this.#stepMs);
    this.#noteSlot(lastSlotMs, this.#stepMs);
  }

  /** Replace the implied step by a move back to the known tile from where the remote was last
   *  drawn, at walking speed. */
  #withdraw(): void {
    const implied = this.#implied;
    if (implied === undefined) return;
    this.#implied = undefined;
    this.#impliedSpent = true;
    this.#moves.pop();
    const from = this.#last ?? { x: this.#kx, y: this.#ky };
    const tiles = Math.abs(from.x - this.#kx) + Math.abs(from.y - this.#ky);
    if (tiles === 0) return;
    this.#moves.push({
      kind: 'withdraw',
      dir: implied.dir,
      fromX: from.x,
      fromY: from.y,
      toX: this.#kx,
      toY: this.#ky,
      slotMs: Number.NEGATIVE_INFINITY,
      nominalMs: tiles * this.#stepMs,
      startMs: null,
      durationMs: null,
      compressed: false,
      implied: false,
    });
  }

  /** Put the remote on a tile: no move is left to draw. */
  #place(x: number, y: number, facing: WasmDirection): void {
    this.#anchor = { x, y, facing };
    this.#kx = x;
    this.#ky = y;
    this.#facing = facing;
    this.#moves = [];
    this.#implied = undefined;
    this.#impliedSpent = false;
    this.#arrived = undefined;
    this.#placed = true;
    this.#rested = false;
    // The placed tile is where the remote is from here on, before a frame draws it there.
    if (this.#last !== undefined) this.#last = { x, y, t: this.#last.t };
  }

  /** A remote REMOTE_SNAP_TILES or more behind the tile its slots say it has reached by `t` is
   *  put on that tile, and the moves that reached it are dropped: none of them was drawn to its
   *  end. The remote is where the last frame drew it while a move is under way, and otherwise
   *  where the moves whose time is over end, drawn or not. A step that reached the tile with
   *  nothing known after it is remembered as ended at `t`; the moves known after it are scheduled
   *  from this frame. */
  #placeWhereDue(t: number): void {
    let due = -1;
    let stands: { x: number; y: number } = this.#anchor;
    let underWay = false;
    for (let i = 0; i < this.#moves.length; i++) {
      const m = this.#moves[i] as Move;
      if (m.startMs !== null && endOf(m) <= t) {
        stands = { x: m.toX, y: m.toY };
        continue;
      }
      if (m.implied || m.kind === 'withdraw' || m.slotMs + m.nominalMs > t) break;
      if (due < 0) underWay = m.startMs !== null && m.startMs <= t;
      due = i;
    }
    if (due < 0) return;
    const reached = this.#moves[due] as Move;
    const drawn = underWay ? (this.#last ?? this.#anchor) : stands;
    if (Math.abs(reached.toX - drawn.x) + Math.abs(reached.toY - drawn.y) < REMOTE_SNAP_TILES)
      return;
    this.#fold(due + 1);
    // None of the moves left has begun; one already scheduled was dated behind the moves dropped.
    for (const m of this.#moves) m.startMs = null;
    this.#arrived =
      reached.kind === 'step' && this.#moves.length === 0
        ? { dir: reached.dir, endMs: t }
        : undefined;
    this.#placed = true;
  }

  /** Give every move that became known since the last frame its start and drawn duration. */
  #schedule(t: number): void {
    let prevEnd = Number.NEGATIVE_INFINITY;
    for (const m of this.#moves) {
      if (m.startMs === null) {
        const startMs = Math.max(m.slotMs, prevEnd, t);
        const late = m.kind !== 'withdraw' && startMs > m.slotMs;
        m.startMs = startMs;
        m.durationMs = late ? this.#compress * m.nominalMs : m.nominalMs;
        m.compressed = late;
        if (m.kind === 'withdraw') m.slotMs = startMs;
      }
      prevEnd = endOf(m);
    }
  }

  /** Start the implied step when this frame allows one. `lastT` is the render time of the
   *  frame before. */
  #imply(frame: WatcherFrame, t: number, lastT: number | undefined): void {
    if (this.#implied !== undefined || this.#impliedSpent || !this.#held) return;
    if (this.#leave !== undefined) return;
    const last = this.#moves[this.#moves.length - 1];
    if (last !== undefined && last.kind !== 'step') return;
    const step = last === undefined ? this.#arrived : { dir: last.dir, endMs: endOf(last) };
    if (step === undefined || step.dir !== this.#facing) return;
    const e = step.endMs;
    if (e > t) return;
    const [sx, sy] = FACING_STEP[step.dir];
    const toX = this.#kx + sx;
    const toY = this.#ky + sy;
    if (!frame.walkable(toX, toY)) return;
    if (frame.isWarp?.(this.#kx, this.#ky) === true) return;
    if (
      frame.stopBound !== undefined &&
      frame.stopBound.x === this.#kx &&
      frame.stopBound.y === this.#ky
    )
      return;
    // At cadence: from the step's end when the remote has not been drawn at rest since.
    const startMs = lastT === undefined || lastT < e ? e : t;
    const implied: Move = {
      kind: 'step',
      dir: step.dir,
      fromX: this.#kx,
      fromY: this.#ky,
      toX,
      toY,
      slotMs: startMs,
      nominalMs: this.#stepMs,
      startMs,
      durationMs: this.#stepMs,
      compressed: false,
      implied: true,
    };
    this.#moves.push(implied);
    this.#implied = implied;
  }

  /** Fold the finished moves beyond the newest FINISHED_KEPT into the anchor. */
  #prune(t: number): void {
    let finished = 0;
    while (finished < this.#moves.length && endOf(this.#moves[finished] as Move) <= t)
      finished += 1;
    this.#fold(finished - FINISHED_KEPT);
  }

  /** Drop the first `count` moves: the remote stands where they end, facing as they left it. */
  #fold(count: number): void {
    if (count <= 0) return;
    let { facing } = this.#anchor;
    for (let i = 0; i < count; i++) {
      const m = this.#moves[i] as Move;
      if (m.kind !== 'withdraw') facing = m.dir;
    }
    const reached = this.#moves[count - 1] as Move;
    this.#anchor = { x: reached.toX, y: reached.toY, facing };
    this.#moves = this.#moves.slice(count);
  }
}

/** A frame of a replayed run: the clocks' reading and what the watcher is handed with it. */
export type ReplayFrame = ClockFrame & Omit<WatcherFrame, 'renderTimeMs'>;

export type WatcherInput =
  | { readonly type: 'row'; readonly row: WatcherRow }
  | { readonly type: 'event'; readonly event: WatcherEvent }
  | { readonly type: 'frame'; readonly frame: ReplayFrame };

/** What `replay` is fed: a watcher's inputs, and `leave` (the remote's row gone from the store). */
export type ReplayInput = WatcherInput | { readonly type: 'leave'; readonly atMs: number };

/** One fresh clock and watcher fed `inputs` in order; one draw per frame input, with the target
 *  the clock aimed at. It reproduces what the resolver draws for one remote from the same rows,
 *  events and frames, while no other remote of the frame is compressing and the remote's
 *  watcher is not restarted. */
export function replay(
  opts: {
    readonly stepMs: number;
    readonly turnMs: number;
    readonly entering?: boolean;
  } & Partial<WatcherValues>,
  inputs: readonly ReplayInput[],
): (WatcherDraw & { readonly targetMs: number })[] {
  const clock = new RenderClock(opts);
  const watcher = new RemoteWatcher(opts);
  const out: (WatcherDraw & { readonly targetMs: number })[] = [];
  for (const input of inputs) {
    if (input.type === 'row') watcher.row(input.row);
    else if (input.type === 'event') watcher.event(input.event);
    else if (input.type === 'leave') watcher.leave(input.atMs);
    else {
      const { renderTimeMs, targetMs } = clock.advance(input.frame, !watcher.compressing());
      out.push({ ...watcher.draw({ ...input.frame, renderTimeMs }), targetMs });
    }
  }
  return out;
}
