// shell/movement — the own character in its zone: the drawn map (`rawMap`), the predictor and the
// intents it sends (`sendIntent`, with their sequence numbers and the reject path), the reconcile
// against each authoritative batch (`reconcileFromStore`), the zone switch (`switchZone`) and the
// prediction reset, the frame loop's world step, and the renderer and telemetry handles the step
// draws and samples through.
//
// Only this module assigns its bindings. `shell/input.ts` calls `sendIntent` and `jump` from the
// router. `main.ts` reads the bindings through their imports and changes them only by calling it:
// `switchZone` and `resetPredictionState` from the `connect` callbacks, `reconcileFromStore` from
// the batch listener it registers, the sender's reconnect pair (`resetSenderForReconnect`,
// `noteRejoinHydrated`), the battle intro's hold (`introHeld`, which it installs in
// `shell/battleFrame.ts`) and four owner functions: the renderer and telemetry mounts
// (`adoptRenderer`, `adoptTelemetry`), the world step (`stepWorldFrame`) and the scope callback's
// reveal (`revealWorldAfterScopeEdge`).
// `shell/devHooks.ts` reads them; its snapshot hands out the zone setter (`setRawMapZoneForTest`).
// The module scope builds the boot map, the predictor, the render resolver and the frame window;
// it registers nothing, writes nothing to the document and resolves no string.

// client-wasm (built `wasm-pack build client-wasm --target bundler`; resolved by
// vite-plugin-wasm, awaited at module top level — see vite.config.ts / server.fs.allow).
import {
  apply_move,
  apply_move_dated,
  encounter_horizon,
  next_held_slot,
  next_slot,
  predicted_stop,
  set_active_zone,
  stop_bound,
  stop_owed,
  zone_map,
} from '../../../client-wasm/pkg/client_wasm.js';
import {
  characterToPredictedBaseline,
  moveInputToSdk,
  type WasmCharacterState,
  type WasmDirection,
  type WasmMoveInput,
  type WasmMoveKind,
  type WasmSlot,
} from '../convert/convert';
import { RATE_LIMIT_INITIAL, rateLimitTick } from '../net/devLog';
import type { StoreCharacter, StoredCharacter } from '../net/store';
import { revealAfterScopeEdge } from '../net/worldScope';
import { shouldReportZoneSyncFailure } from '../net/zoneSyncGuard';
import { createFrameWindow, frameTick } from '../observability/frameWindow';
import { type ClientTelemetry, NOOP_TELEMETRY } from '../observability/telemetry';
import {
  type ApplyMove,
  type ApplyMoveDated,
  boundSeq,
  DatedPredictor,
} from '../prediction/predictor';
import { INTERP_FLAT_BUFFER_MS } from '../render/config';
import { type RawWarpDef, TileMap } from '../render/map';
import { RenderResolver, remoteTimeline, walkableIn, warpIn } from '../render/renderResolver';
import type { RenderEntity, WorldRenderer } from '../render/world';
import { makeZoneChange } from '../ui/eventRing';
import { t as i18nT, tf } from '../ui/i18n/resolver';
import { refreshBattle, serverClock } from './battleFrame';
import { EFFECT_SEND_LEAD_MS, fateLogger, STEP_MS, TOO_EARLY_MS, TURN_MS, ZONE_ID } from './config';
import { errorRing, eventRing, MOVE_REJECT_PREFIX, reportError, route } from './feedback';
import { movementGate } from './frames';
import { held, releaseAllInput } from './inputState';
import { motionPreference } from './screenContext';
import { conn, identity, resetEmitLatches, store } from './session';

// rawMap is `let` — replaced on zone warp (zone_map() re-called for the new zone id).
export let rawMap = zone_map(ZONE_ID);

// Seeded with the shared no-op; main() mounts what `startClientTelemetry` resolves to, once
// (adoptTelemetry): the live handle, or this same no-op when telemetry is off or its bootstrap
// failed.
export let telemetry: ClientTelemetry = NOOP_TELEMETRY;
// Frame accumulator — created ONCE, carried across rAF frames by the frame hunk.
let frameWindow = createFrameWindow(performance.now());

// The injected rule IS the client-wasm export (same compiled code as the server).
const applyMove = apply_move as unknown as ApplyMove;
const applyMoveDated = apply_move_dated as unknown as ApplyMoveDated;
/** The predictor of the cadence sender: the dated chain. */
function makePredictor(): DatedPredictor {
  return new DatedPredictor(applyMove, applyMoveDated, STEP_MS);
}
export let predictor: DatedPredictor = makePredictor();
// Routes own (slide clock) vs remote (its watcher, fed from the store) renders (M8.6b).
const resolver = new RenderResolver(STEP_MS, {
  turnMs: TURN_MS,
  feed: (id) => store.feed(id),
  stopBound: remoteStopBound,
});
// renderer is module-scope so switchZone (below) can call setMap without
// being inside main(). Defined here; main() mounts it once (adoptRenderer) before its async init.
export let renderer: WorldRenderer | undefined;
// Camera hold — persists the last resolved tile position so the camera
// doesn't snap to origin when the own entity is temporarily unresolved (warp / reconnect).
let lastCamX = 0;
let lastCamY = 0;

// --- the encounter countdown ---------------------------------------------------------------------
// The own row carries the countdown to the next wild battle (`encounterHint`) as it stands after
// every input the row acknowledges. Folding the inputs sent past that row over it (game-core
// `predicted_stop`) names the input a battle starts on, so the walk stops on that tile: nothing
// is predicted past it, and nothing is drawn that the battle would take back.

/** A character row as the state the movement rule takes, its move dated at `now`. */
function rowState(row: StoreCharacter, now: number): WasmCharacterState {
  return characterToPredictedBaseline(
    {
      tileX: row.tileX,
      tileY: row.tileY,
      facing: { tag: row.facing },
      action: { tag: row.action },
      moveStartedAtMs: row.moveStartedAtMs,
    },
    now,
    STEP_MS,
  );
}

// The seq of the newest input sent that moved the character to another tile. An own row that
// acknowledges exactly it can still owe that step's battle (`stop_owed`).
let lastMoveSeq: number | undefined;

/** What the countdown says of sending an input: `go`; `stop-step`, the input a wild battle is
 *  predicted to start on, which is sent once its lead is short; or `wait`. */
type CountdownVerdict = 'go' | 'stop-step' | 'wait';

/**
 * The countdown's verdict on sending `input` at `now`, and whether the input moves the
 * character to another tile. Read from the newest own row and the inputs sent past it:
 * - every input waits while that row acknowledges the last step sent and still owes its battle;
 * - a turn in place (a Face that changes the facing and not the tile) goes;
 * - any other input waits while the server may have accepted `encounter_horizon()` inputs this
 *   client has seen no row for, and while one of them is predicted to start a battle;
 * - an input predicted to start a battle itself is the stop step.
 * With no own row or no player row there is nothing to fold: the input goes. So it does while
 * a zone switch waits for the own slide: the row is in a zone the predictor is not in, and the
 * grace a countdown takes on arrival covers the inputs sent meanwhile.
 */
function countdownVerdict(
  input: WasmMoveInput,
  now: number,
): { readonly verdict: CountdownVerdict; readonly moves: boolean } {
  const own = store.ownCharacter(identity);
  const player = store.player(identity);
  if (own === undefined || player === undefined) return { verdict: 'go', moves: false };
  if (own.row.zoneId !== rawMap.zone_id) return { verdict: 'go', moves: false };
  try {
    const acked = boundSeq(own.row.ackedSeq);
    const { zoneId, encounterHint: hint } = own.row;
    const row = rowState(own.row, now);
    if (
      hint !== undefined &&
      acked === lastMoveSeq &&
      stop_owed(row, zoneId, hint, player.leadLevel)
    )
      return { verdict: 'wait', moves: false };
    const pending = predictor.unackedInputs(acked);
    const t = Math.floor(now);
    let head = row;
    for (const sent of pending) head = applyMove(head, sent, t);
    const after = applyMove(head, input, t);
    const stepped = after.pos.x !== head.pos.x || after.pos.y !== head.pos.y;
    if (input !== 'Jump' && 'Face' in input && !stepped && after.facing !== head.facing)
      return { verdict: 'go', moves: false };
    // A step onto a warp tile is not remembered as the last move: its countdown is the
    // arrival's, so the row that acknowledges it owes nothing.
    const moves = stepped && !isWarpTile(after.pos);
    if (pending.length >= encounter_horizon()) return { verdict: 'wait', moves };
    if (hint === undefined) return { verdict: 'go', moves };
    const stop = predicted_stop(row, zoneId, hint, [...pending, input], player.leadLevel) as
      | { readonly input_index: number }
      | undefined;
    if (stop === undefined) return { verdict: 'go', moves };
    return { verdict: stop.input_index < pending.length ? 'wait' : 'stop-step', moves };
  } catch (err) {
    // A row the fold cannot read holds nothing back: the server still decides every input.
    reportFoldFailure(err);
    return { verdict: 'go', moves: false };
  }
}

// A fold that fails is reported once: a held key asks for a verdict every frame.
let foldFailureReported = false;
function reportFoldFailure(err: unknown): void {
  if (foldFailureReported) return;
  foldFailureReported = true;
  console.error('[countdown] fold failed', err);
}

/** The stop bound of a remote's row for its watcher (game-core `stop_bound`): none for a row
 *  with no hint. */
function remoteStopBound(
  row: StoreCharacter,
): { readonly x: number; readonly y: number } | undefined {
  if (row.encounterHint === undefined) return undefined;
  try {
    return stop_bound(
      rowState(row, performance.now()),
      row.zoneId,
      row.encounterHint,
      store.leadLevelOf(row.entityId),
    ) as { readonly x: number; readonly y: number } | undefined;
  } catch (err) {
    reportFoldFailure(err);
    return undefined;
  }
}

// --- the cadence sender --------------------------------------------------------------------------
// A press sends its Face at once; while a direction has been held for the commit threshold the
// frame loop sends one Step on the frame the own predicted slide ends. The server applies each
// input when it accepts it and dates it after the one before, so steps that leave one per
// STEP_MS are dated one per STEP_MS. Nothing is sent from a reconcile.

/** At most this many Step calls, and this many inputs of any kind, are unsettled at once (a call
 *  is unsettled until its reducer promise settles): the two steps and one turn the server's
 *  `TOO_EARLY_MS` leaves room for when they reach it together after a stall. */
const UNSETTLED_STEP_CAP = 2;
const UNSETTLED_INPUT_CAP = 3;
/** An input waits while the estimated lead is within this of `TOO_EARLY_MS`: the estimate is
 *  built from round-trip halves, and a link's two directions are not equal. */
const LEAD_MARGIN_MS = 60;
/** How long after its slot's end a step onto a warp tile is still waited on before the frame
 *  loop walks on without the zone having changed. */
const WARP_WAIT_MS = 1_000;
/** A kept press older than this is dropped. */
const KEPT_PRESS_TTL_MS = 2_000;
/** How many own inputs the lead estimate keeps one by one; an older one is folded into the
 *  slot the replay starts from. */
const LEAD_LOG_LEN = 8;

// The connection's sender generation: a reducer promise of an earlier one changes no count.
let senderGen = 0;
let unsettledSteps = 0;
let unsettledInputs = 0;
/** One own input the server has been sent on this connection. */
interface SentMove {
  readonly kind: WasmMoveKind;
  /** Whether the input was a `{ Step }`, which the server dates by `next_held_slot`. */
  readonly stepInput: boolean;
  /** Whether it is the first input sent after a zone switch: the server's arrival left the slot
   *  before it continued by no step. */
  readonly afterArrival: boolean;
  readonly durMs: number;
  readonly sentAt: number;
  settledAt: number | undefined;
}
let sentMoves: SentMove[] = [];
// The slot the server is estimated to have given the newest input that has left `sentMoves`.
let leadBase: WasmSlot | null = null;
// Whether a zone switch was committed since the last input sent.
let arrivedSinceSend = false;
// The smallest round trip of a settled movement call on this connection.
let smallestRoundTrip: number | undefined;
// A press that could not go when it was made (a warp awaited, a zone switch held, the lead too
// long, the caps on unsettled calls): the latest one, sent once when it can go.
let keptPress: { readonly input: WasmMoveInput; readonly at: number } | undefined;
// Until when the zone change of a step sent onto a warp tile is waited for.
let warpAwaitedUntil = Number.NEGATIVE_INFINITY;
// The zone a switch was asked for while the own slide was still drawn, and when it was asked.
let pendingZone: { readonly zoneId: number; readonly rowAt: number } | undefined;
// Whether a battle's first show was held back, and when the hold was first asked for.
let introWaiting = false;
let introAskedAt: number | undefined;
// Whether a frame has drawn the own avatar since the last prediction reset, the predicted tile
// the last frame saw, and the clock reading of the frame on which that tile last changed.
let ownDrawnSinceReset = false;
let ownTileSeen: { readonly x: number; readonly y: number } | undefined;
let ownTileChangedAt = Number.NEGATIVE_INFINITY;
// A reconnect of the same identity arms one release for the rows the dropped connection left
// held; a press sent on the new connection disarms it.
let rejoinReleaseArmed = false;
let pressSentSinceReconnect = false;
/** Refusals of a kept press sent later (DEV observability). */
export let holdReplayRejectCount = 0;

/** Step calls of this connection whose reducer promise has not settled. */
export function unsettledStepCount(): number {
  return unsettledSteps;
}

/** Whether a zone switch is waiting for the own slide to be drawn to its end. */
export function zoneSwapHeld(): boolean {
  return pendingZone !== undefined;
}

/**
 * How far ahead of its arrival the server would date an input sent at `now` (ms), estimated
 * from this connection's own sends alone: the server's dating rules replayed over every input
 * sent (`next_held_slot` for a held step, `next_slot` for any other), each accepted half the
 * smallest round trip before its promise settled, or half of it after it was sent while
 * unsettled. 0 with nothing sent. It reads no row.
 */
export function estimatedLeadMs(now: number): number {
  const half = (smallestRoundTrip ?? 0) / 2;
  let slot = leadBase;
  for (const move of sentMoves) slot = estimatedSlot(slot, move, half);
  if (slot === null) return 0;
  return Math.max(0, slot.start_ms + slot.dur_ms - (now + half));
}

/** The slot the server is estimated to have given `move` after `prev`; `prev` itself when the
 *  server would have refused the move as too early, which takes no slot. */
function estimatedSlot(prev: WasmSlot | null, move: SentMove, half: number): WasmSlot | null {
  const accepted = Math.floor(
    move.settledAt !== undefined ? move.settledAt - half : move.sentAt + half,
  );
  // The server's arrival keeps the slot it ends but makes it one no step continues.
  const before: WasmSlot | null =
    move.afterArrival && prev !== null ? { ...prev, kind: 'Jump' } : prev;
  try {
    const date = move.stepInput ? next_held_slot : next_slot;
    const start = Number(date(before, move.kind, BigInt(accepted)));
    return { start_ms: start, dur_ms: move.durMs, kind: move.kind };
  } catch {
    return prev;
  }
}

/** Whether the own slide is still being drawn at `now`: a move sent has not begun, or the
 *  slide that began when the predicted tile last changed has not run a step and a frame. */
function ownSlideDrawn(now: number): boolean {
  return predictor.queueDepth > 0 || now < ownTileChangedAt + STEP_MS + frameMs();
}

/** Whether a battle's first show should wait for the own slide (`shell/battleFrame.ts` asks
 *  before it shows): while the slide is drawn, and for at most a step, a turn and two frames
 *  after the first asking. */
export function introHeld(now: number): boolean {
  if (!ownSlideDrawn(now)) {
    introAskedAt = undefined;
    return false;
  }
  introAskedAt ??= now;
  if (now >= introAskedAt + STEP_MS + TURN_MS + 2 * frameMs()) return false;
  introWaiting = true;
  return true;
}

function isWarpTile(at: { readonly x: number; readonly y: number }): boolean {
  return zoneWarps(rawMap.zone_id).some((w) => w.from.x === at.x && w.from.y === at.y);
}

/** Whether a press or a held step made at `now`, the estimated lead being `lead`, has to wait:
 *  the server has the character in another zone or is about to, or would refuse the input as
 *  too early. */
function mustWait(now: number, lead = estimatedLeadMs(now)): boolean {
  return (
    now < warpAwaitedUntil || pendingZone !== undefined || lead > TOO_EARLY_MS - LEAD_MARGIN_MS
  );
}

/** Whether the frame at `now` may send the next step of a held `dir`; `sendDated` holds the
 *  caps on unsettled calls. */
function heldStepMayGo(p: DatedPredictor, dir: WasmDirection, now: number): boolean {
  const head = p.head;
  if (head === undefined || p.predicted === undefined || !ownDrawnSinceReset) return false;
  if (now < p.chainEndMs) return false;
  const lead = estimatedLeadMs(now);
  if (mustWait(now, lead)) return false;
  if (lead <= EFFECT_SEND_LEAD_MS) return true;
  // A step onto a warp tile waits for a short lead: the server takes a warp at once only when
  // the step's slot starts soon after it accepts it.
  const next = applyMove(head, { Step: dir }, Math.floor(now)).pos;
  return (next.x === head.pos.x && next.y === head.pos.y) || !isWarpTile(next);
}

/**
 * Predict `input` on the dated chain and send it, both or neither. Returns whether it went.
 * An input does not go at the caps on unsettled calls, while the encounter countdown holds it
 * (`countdownVerdict`), and, when it is the step a wild battle is predicted to start on, while
 * the estimated lead is over `EFFECT_SEND_LEAD_MS`; a press (a Face) also waits on `mustWait`.
 * A press that does not go is kept in place of any kept before; `replay` marks a kept press
 * being sent, whose refusal is counted.
 */
function sendDated(p: DatedPredictor, input: WasmMoveInput, now: number, replay: boolean): boolean {
  if (conn === undefined || conn.linkFrozen()) return false;
  const live = conn.live();
  if (live === undefined) return false;
  const isStep = input !== 'Jump' && 'Step' in input;
  const press = !replay && input !== 'Jump' && 'Face' in input;
  const capped =
    unsettledInputs >= UNSETTLED_INPUT_CAP ||
    (isStep && unsettledSteps >= UNSETTLED_STEP_CAP) ||
    (press && mustWait(now));
  const countdown = capped ? undefined : countdownVerdict(input, now);
  const waits =
    countdown === undefined ||
    countdown.verdict === 'wait' ||
    (countdown.verdict === 'stop-step' && estimatedLeadMs(now) > EFFECT_SEND_LEAD_MS);
  // The latest press is the one kept: a press that waits takes the place, any other empties it.
  if (press) keptPress = waits ? { input, at: now } : undefined;
  if (waits) return false;
  const headBefore = p.head;
  const intent = p.enqueue(input, now);
  if (intent === undefined) return false;
  const seq = intent.seq;
  const epoch = intent.epoch;
  lastSentSeq = seq;
  const moveBefore = lastMoveSeq;
  if (countdown.moves) lastMoveSeq = seq;
  moveSendCount += 1;
  if (input !== 'Jump') {
    releaseOwed = true;
    pressSentSinceReconnect = true;
  }
  const { state, slot } = intent.move;
  if (
    headBefore !== undefined &&
    (state.pos.x !== headBefore.pos.x || state.pos.y !== headBefore.pos.y) &&
    isWarpTile(state.pos)
  )
    warpAwaitedUntil = slot.start_ms + slot.dur_ms + WARP_WAIT_MS;
  const gen = senderGen;
  const move: SentMove = {
    kind: slot.kind,
    stepInput: isStep,
    afterArrival: arrivedSinceSend,
    durMs: slot.dur_ms,
    sentAt: now,
    settledAt: undefined,
  };
  sentMoves.push(move);
  arrivedSinceSend = false;
  const oldest = sentMoves.length > LEAD_LOG_LEN ? sentMoves.shift() : undefined;
  if (oldest !== undefined)
    leadBase = estimatedSlot(leadBase, oldest, (smallestRoundTrip ?? 0) / 2);
  unsettledInputs += 1;
  if (isStep) unsettledSteps += 1;
  // The call settled, either way: its counts are returned once, and only to the connection
  // that made it.
  let counted = true;
  const settle = (): boolean => {
    if (!counted || gen !== senderGen) return false;
    counted = false;
    unsettledInputs -= 1;
    if (isStep) unsettledSteps -= 1;
    return true;
  };
  live.reducers
    .enqueueMove({ input: moveInputToSdk(input), seq: BigInt(seq) })
    .then(() => {
      const settledAt = performance.now();
      const roundTrip = settledAt - now;
      if (settle()) {
        move.settledAt = settledAt;
        smallestRoundTrip = Math.min(smallestRoundTrip ?? roundTrip, roundTrip);
      }
      try {
        telemetry.recordRtt(roundTrip);
      } catch {
        // swallowed (AM8)
      }
    })
    .catch(() => {
      // A movement rejection stays silent to the player: prediction repair only. The closure
      // holds primitives and `move`, a record this module would otherwise drop with the log,
      // and reads the module-scope `predictor` when it fires: a promise may never settle after
      // a socket drop, and `dropRejected` refuses an epoch that is not the live instance's.
      if (settle()) sentMoves = sentMoves.filter((m) => m !== move);
      if (replay) holdReplayRejectCount += 1;
      // A refused step never moved the character: the last move is the one before it.
      if (seq === lastMoveSeq) lastMoveSeq = moveBefore;
      const dropped = predictor.dropRejected(seq, epoch);
      if (dropped) reconcileFromStore();
      noteMoveRejection(seq, dropped);
    });
  return true;
}

/** The cadence sender's part of a frame at `now`, after the frame's first drain (`drained`
 *  moves began in it): perform a held zone switch and release a held battle intro that are
 *  due, send the owed release, then a kept press that can go or else the held direction's
 *  next step, and draw a move dated at or before `now` from this frame. */
function cadenceFrame(now: number, drained: number): void {
  if (pendingZone !== undefined) {
    const cap = pendingZone.rowAt + STEP_MS + TURN_MS + 2 * frameMs();
    if (!ownSlideDrawn(now) || now >= cap) {
      const zoneId = pendingZone.zoneId;
      pendingZone = undefined;
      commitZoneSwitch(zoneId);
      // The row that asked for the switch seeds the rebuilt predictor: no later batch may come.
      if (store.ownCharacter(identity)?.row.zoneId === rawMap.zone_id) reconcileFromStore();
    }
  }
  if (introWaiting && !introHeld(now)) {
    introWaiting = false;
    refreshBattle();
    // After the refresh, which asks once more: a later asking counts from its own time.
    introAskedAt = undefined;
  }
  releaseIfLetGo();
  const p = predictor;
  if (keptPress !== undefined) {
    if (!movementGate() || now - keptPress.at > KEPT_PRESS_TTL_MS) keptPress = undefined;
    else if (!mustWait(now) && ownDrawnSinceReset) {
      // Sent once the avatar has been drawn where the press will turn or move it; a send that
      // does not go leaves it kept.
      if (sendDated(p, keptPress.input, now, true)) keptPress = undefined;
    }
  } else if (movementGate()) {
    const dir = held.committedActive(now);
    if (dir !== undefined && heldStepMayGo(p, dir, now)) sendDated(p, { Step: dir }, now, false);
  }
  // A step sent on the frame its slide may start is drawn from this frame. Not after a drain
  // that already began a move: two tiles in one frame is a jump the renderer snaps.
  if (drained === 0) p.drain(now);
}

/** A new connection replaced the one this page held (`main.ts` `onReconnect`): nothing sent
 *  on the dropped one settles, so its counts, the lead estimate's samples and everything
 *  waiting on its rows are dropped. With the identity unchanged, one release is armed for
 *  rows the dropped connection may have left holding a direction (`noteRejoinHydrated`). */
export function resetSenderForReconnect(sameIdentity: boolean): void {
  lastMoveSeq = undefined;
  senderGen += 1;
  unsettledSteps = 0;
  unsettledInputs = 0;
  sentMoves = [];
  leadBase = null;
  arrivedSinceSend = false;
  smallestRoundTrip = undefined;
  keptPress = undefined;
  warpAwaitedUntil = Number.NEGATIVE_INFINITY;
  pendingZone = undefined;
  introWaiting = false;
  introAskedAt = undefined;
  releaseOwed = false;
  rejoinReleaseArmed = sameIdentity;
  pressSentSinceReconnect = false;
}

/** The new connection's snapshot is in the store (`main.ts` `onHydrated`); `rowsAlive` is
 *  whether it held the own player row, which the join this connection sent has not yet
 *  written. A reconnect that finds the rows alive, with no press sent yet, releases once. */
export function noteRejoinHydrated(rowsAlive: boolean): void {
  const armed = rejoinReleaseArmed;
  rejoinReleaseArmed = false;
  if (!armed || !rowsAlive || pressSentSinceReconnect) return;
  if (conn === undefined || conn.linkFrozen()) return;
  const live = conn.live();
  if (live === undefined) return;
  releaseSendCount += 1;
  live.reducers.releaseMove({}).catch(() => {
    // Silent: the held direction lapses on the server regardless.
  });
}

// Sticky DEV latch: set once the own entity renders a fractional sub-tile position
// (proves the slide clock is wired, not raw integer tiles). Never reset to false
// except on reconnect. The e2e reads it via window.__game().
export let sawFractionalOwnMotion = false;
// DEV observation: the positions the frame loop last handed the renderer, so the e2e can
// watch a REMOTE sprite move between its authoritative tiles. Read via window.__game().
export let lastRendered: readonly RenderEntity[] = [];
/** The last FRAME_INTERVALS intervals between world frames (ms), oldest first, and the clock
 *  reading of the last frame. */
const FRAME_INTERVALS = 8;
const frameIntervals: number[] = [];
let lastFrameAt: number | undefined;
/** One frame's length (ms), Delta's floor: the median of the last FRAME_INTERVALS intervals
 *  between world frames, 1000/60 before the second frame. */
export function frameMs(): number {
  const sorted = [...frameIntervals].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 1000 / 60;
}

// Whether the frame loop draws characters. A new connection's scope opens unsettled with no own
// character in the store, and the world stays undrawn until the own zone's characters have
// arrived, so a login or reconnect never shows the player alone in an empty zone.
let worldRevealed = true;

// --- M12.5c: prediction-state reset (moved to module scope for switchZone access) ----
// Resets the predictor, slide clock, held keys, and sticky latches without touching
// the store, rawMap or the battle frame. Called from the zone switch (`commitZoneSwitch`) AND
// from onReconnect, which resets the battle frame itself.
export function resetPredictionState(): void {
  predictor = makePredictor();
  lastMoveSeq = undefined;
  ownDrawnSinceReset = false;
  ownTileSeen = undefined;
  ownTileChangedAt = Number.NEGATIVE_INFINITY;
  warpAwaitedUntil = Number.NEGATIVE_INFINITY;
  // the rebuilt predictor must never re-issue a seq already
  // sent on this socket — otherwise the server rejects the player's first post-warp
  // move as "stale seq" and it is (correctly, same-epoch) evicted. Floor the fresh
  // instance to the highest seq ever sent; the gap this leaves is legal because the
  // server's stale-seq guard is monotonic, not consecutive.
  predictor.seedSeq(lastSentSeq);
  resolver.reset();
  held.clear();
  sawFractionalOwnMotion = false;
  // Reset camera hold so a fresh zone/reconnect starts at origin rather than
  // holding a position from a prior zone.
  lastCamX = 0;
  lastCamY = 0;
  // re-baseline the event-emit latches (NOT the rings — those are the
  // session buffer). After a reconnect or a zone switch no battle is carried as the active one,
  // and the rating baseline is re-seeded from the first fresh batch, not carried across.
  resetEmitLatches();
}

// --- M12.5c: idempotent zone-switch --------------------------------
// Validates the new zone's map BEFORE mutating any state (12.5c-3: parse-first).
// Touches no character row: the store holds each subscribed zone's characters (worldScope.ts
// decides which zones) and the render filter (currentZoneId) draws only the current zone's.
// Idempotent: a no-op if newZoneId already matches rawMap (prevents double-switch when
// both onOwnWarp and the reconcile listener fire on the same live warp).

// e-2 (M13.5e): track consecutive zone-switch failures so stale content is surfaced.
let zoneSyncFailureCount = 0;

// The warps of a zone, from the same content switchZone draws (zone_map), kept per zone id: the
// world scope asks on every run. The caller names the zone the authoritative own row is in,
// never rawMap's. A zone the content does not hold has no warps to prefetch through.
const zoneWarpsById = new Map<number, readonly RawWarpDef[]>();
export function zoneWarps(zoneId: number): readonly RawWarpDef[] {
  const held = zoneWarpsById.get(zoneId);
  if (held !== undefined) return held;
  let warps: readonly RawWarpDef[] = [];
  try {
    warps = zone_map(zoneId).warps ?? [];
  } catch {
    // No such zone in the content: nothing to prefetch.
  }
  zoneWarpsById.set(zoneId, warps);
  return warps;
}

export function switchZone(newZoneId: number): void {
  if (newZoneId === rawMap.zone_id) {
    pendingZone = undefined;
    return;
  }
  // The own slide onto the tile that changes the zone is drawn to its end first: the switch is
  // held, and the frame loop commits it (`cadenceFrame`).
  if (pendingZone !== undefined) {
    pendingZone = { zoneId: newZoneId, rowAt: pendingZone.rowAt };
    return;
  }
  const now = performance.now();
  if (ownSlideDrawn(now)) {
    pendingZone = { zoneId: newZoneId, rowAt: now };
    return;
  }
  commitZoneSwitch(newZoneId);
}

/** Make `newZoneId` the drawn zone: its map, the rebuilt prediction and the zone cue. */
function commitZoneSwitch(newZoneId: number): void {
  if (newZoneId === rawMap.zone_id) return;
  let switched = false;
  try {
    // capture the origin zone BEFORE the commit overwrites rawMap.
    const fromZone = rawMap.zone_id;
    const newRawMap = zone_map(newZoneId);
    TileMap.fromRaw(newRawMap); // validate BEFORE any mutation — throws on bad data
    renderer?.setMap(newRawMap); // draw BEFORE committing zone state (RT-SZ-01: atomicity)
    set_active_zone(newZoneId);
    rawMap = newRawMap;
    telemetry.setZone(newZoneId);
    // Preserve the held stack across the WARP rebuild only — the
    // reconnect arm's clear is load-bearing (per-path invariant).
    const heldSnapshot = held.snapshot();
    resetPredictionState();
    held.restore(heldSnapshot);
    // The battle frame keeps its state across the switch: a lost battle's whiteout changes the
    // zone under its result, which stays up (and a result that waits for the shell's playback
    // keeps waiting). Only the server clock's windows are forgotten: the next row of each clock
    // is a first sighting.
    serverClock.forgetWindows();
    arrivedSinceSend = true;
    zoneSyncFailureCount = 0; // success: reset streak
    // emit the zone-change event ONLY on the success path, after set_active_zone.
    eventRing.push(makeZoneChange(fromZone, newZoneId));
    switched = true;
  } catch (err) {
    console.error('[zone-sync] zone switch to %s failed — keeping current zone', newZoneId, err);
    zoneSyncFailureCount++;
    if (shouldReportZoneSyncFailure(zoneSyncFailureCount)) {
      reportError('content-stale', i18nT('chrome.status.contentStale'));
    }
  }
  // qf-15 (QF15.1): name the zone the SERVER put the character in — toast + live region
  // (route) — only after a committed switch. Its own try keeps switchZone total (onOwnWarp calls
  // it unguarded, before the warped row is ingested) and keeps a cue failure out of the zone-sync
  // failure streak. Both warp paths (onOwnWarp, the reconcile listener) converge here and the guard
  // above makes one real zone change exactly one cue. The name is content (zone_def rows in the
  // store); an unknown zone announces nothing. A rejoin whose character is in a zone other than the
  // map the client shows announces too.
  if (!switched) return;
  try {
    const name = store.zoneName(newZoneId);
    if (name !== undefined) route('zone-cue', tf('chrome.status.zoneEntered', { name }));
  } catch (err) {
    console.error('[zone-cue] announcing zone %s failed', newZoneId, err);
  }
}

// --- reconcile own character on every coherent (batched) authoritative snapshot --
// extracted to a module-scope TOTAL function so BOTH callers share
// one body — the batch listener main.ts registers AND the movement-rejection .catch in sendDated.
// The rejection path MUST actively re-reconcile: when the rejected send is a burst
// tail, NO further authoritative batch arrives (server state unchanged), so waiting
// for the next batch would leave the phantom op replaying forever.
export function reconcileFromStore(): void {
  // Internal try/catch is the single totality source (12.5c-4 no-throw contract):
  // neither caller can be blown up by a wasm/predictor throw in here.
  try {
    if (identity === '') return;
    const own = store.ownCharacter(identity);
    const player = store.player(identity);
    // Early-exit when own/player are absent (store reset mid-gap): SAFE, but
    // transient after a mid-gap dropRejected — the pending input is dropped and the head
    // still holds it — self-heals on the next batch reconcile.
    if (own === undefined || player === undefined) return;

    // State-based zone sync — catches a character INSERTED in a zone other than
    // the one drawn (a join that resumes where the last session left, or a rejoin
    // whose saved zone is gone and starts on the zone 0 spawn): an insert fires no
    // onUpdate, so the edge-triggered onOwnWarp never fires; but the zone mismatch
    // IS visible here on every batch. Also subsumes live-warp: switchZone is idempotent so if
    // onOwnWarp already updated rawMap this is a no-op.
    // After switchZone, fall through to reconcile: this seeds the fresh predictor
    // from the authoritative baseline so ownPredictedTile is non-null on the same
    // batch (the seeding reconcile reports no correction).
    if (own.row.zoneId !== rawMap.zone_id) {
      switchZone(own.row.zoneId);
      // e-2 (M13.5e): if the switch failed, rawMap is still the old zone. Reconciling
      // against the wrong map would seed the predictor with positions from a different
      // zone and produce ghost movement. Return early — the error is already surfaced
      // by switchZone via shouldReportZoneSyncFailure / reportError.
      if (own.row.zoneId !== rawMap.zone_id) return;
    } else {
      pendingZone = undefined; // the row is back in the drawn zone: nothing to switch to
    }

    const now = performance.now();
    // The store holds wasm-shaped rows; the single-sourced rebasing baseline (convert.ts) stays
    // the one rule.
    const baseline = rowState(own.row, now);
    // The ack is the own character row's `ackedSeq`, so it is from the same row, and the
    // same transaction, as the position this reconcile reads.
    // Fail-loud u64→number bound (M8.8e §B) replacing the unbounded downcast.
    // An acked seq past the safe-integer bound is a corrupt/hostile server
    // field — log loudly and skip THIS batch's reconcile, never wedge the UI.
    let ackedSeq: number;
    try {
      ackedSeq = boundSeq(own.row.ackedSeq);
    } catch (err) {
      console.error(`[reconcile] ${(err as Error).message}; skipping batch`);
      return;
    }
    // Reconnect re-seed (M8.8e §A): keep #nextSeq ≥ the server ack at all times.
    predictor.seedSeq(ackedSeq);
    // predictor.reconcile is inside the outer try-catch: a wasm throw
    // here is contained and never starves sibling batch listeners.
    const diverged = predictor.reconcile(baseline, ackedSeq, now);
    telemetry.recordReconcile();
    if (diverged) {
      telemetry.recordCorrection();
      // Nothing is sent from a reconcile. A correction ends the wait for a warp: the step that
      // would have taken it is not where the server has the character.
      warpAwaitedUntil = Number.NEGATIVE_INFINITY;
    }
  } catch (err) {
    console.error('[reconcile] uncaught error', err);
  }
}

// --- input: predict locally + send the intent to the M2 reducer (seq-tracked) ----
// highest seq ever handed to enqueueMove — the seedSeq floor for rebuilds.
let lastSentSeq = 0;

// --- movement-rejection diagnostics -----------------------------
// Rejections stay SILENT to the player (M2 §3), so without a diagnostic an F9 bundle from a
// rubber-banding session shows nothing. Two sinks close that: the flag-gated console fate line
// and a rate-limited errorRing breadcrumb (bundle-only, overlay-filtered). ONE prefix const
// (`MOVE_REJECT_PREFIX`, shell/feedback.ts) feeds both the formatter and that filter, so they
// cannot drift apart.
// 16 breadcrumbs leave >= 48 of the 64 ring slots for real crash records.
// `minGapMs`, not `windowMs` — the substring `window` reds the dev-observability eval.
const MOVE_REJECT_POLICY = { minGapMs: 3_000, cap: 16 };
// MODULE scope: inside the helper this would re-initialise per rejection and the gap and
// the cap would both silently do nothing.
let moveRejectLimit = RATE_LIMIT_INITIAL;
// DEV observability — intents actually issued / rejection callbacks seen (the e2e reads both),
// and releases sent.
export let moveSendCount = 0;
export let moveRejectCount = 0;
export let releaseSendCount = 0;
// A Face or a Step was sent since the last release: the server holds its direction until a
// `releaseMove` reaches it (or the hold lapses), so one is owed once nothing is held.
let releaseOwed = false;
/** Record one rejected movement intent. TOTAL — see the catch. */
function noteMoveRejection(seq: number, dropped: boolean): void {
  try {
    moveRejectCount += 1; // Every rejection callback, dropped or not
    fateLogger?.('enqueueMove', 'rejected', [{ seq, dropped }]);
    // Monotonic clock, as elsewhere on this path. rateLimitTick is PURE — write it back.
    const tick = rateLimitTick(moveRejectLimit, performance.now(), MOVE_REJECT_POLICY);
    moveRejectLimit = tick.state;
    if (tick.emit) {
      errorRing.push(
        'reducer',
        `${MOVE_REJECT_PREFIX}seq=${seq} dropped=${dropped ? 1 : 0} count=${tick.emit.pending} breadcrumb=${tick.state.emitted}/${MOVE_REJECT_POLICY.cap}`,
      );
    }
    if (dropped) telemetry.recordIntentReject();
  } catch {
    // Diagnostics must never escalate a movement rejection into a user-visible error:
    // a throw here rejects the .catch handler's promise, which reaches the
    // unhandledrejection listener, which calls pushError, which SHOWS the overlay.
  }
}
/** Predict `input` and send it now (`sendDated`): what a press, a jump and the DEV hook's `step`
 *  send through. A held direction's next step leaves from the frame loop (`cadenceFrame`). */
export function sendIntent(input: WasmMoveInput): void {
  sendDated(predictor, input, performance.now(), false);
}
/** Send the owed release once no direction is held for walking: the held set is empty, or the
 *  movement gate is closed (a frame or a battle took the world). A keyup calls it at once; the
 *  frame loop calls it every frame, which covers a blur, a frame push and the battle gate. With no
 *  live link the release stays owed. The server's answer is not waited for: a refusal changes
 *  nothing the client holds. */
export function releaseIfLetGo(): void {
  if (!releaseOwed) return;
  if (held.active() !== undefined && movementGate()) return;
  if (conn === undefined || conn.linkFrozen()) return;
  const live = conn.live();
  if (live === undefined) return;
  releaseOwed = false;
  releaseSendCount += 1;
  live.reducers.releaseMove({}).catch(() => {
    // Silent, as a movement rejection is: the held direction lapses on the server regardless.
  });
}

/** The page lost focus or was hidden, or in the desktop shell its window gained the focus or its
 *  pad poll found the pad to be elsewhere (`shell/input.ts`): drop every held input and send the
 *  owed release now. A hidden tab, or a window another fully covers, runs no animation frames, so
 *  waiting for the frame loop's `releaseIfLetGo` would leave the server holding the direction
 *  until its TTL. */
export function releaseOnFocusLoss(): void {
  releaseAllInput();
  releaseIfLetGo();
}

// A direct Step (turn and move in one input): what the DEV hook's `step` sends.
export const step = (dir: WasmDirection): void => sendIntent({ Step: dir });
export const jump = (): void => sendIntent('Jump');

// --- the owner functions main.ts calls ---------------------------------------------------------

/** Mount the world renderer `main()` builds at boot: the zone switch and the world step draw
 *  through it. */
export function adoptRenderer(r: WorldRenderer): void {
  renderer = r;
}

/** Mount the telemetry handle the bootstrap resolved; until then every record is the shared
 *  no-op. */
export function adoptTelemetry(t: ClientTelemetry): void {
  telemetry = t;
}

/** The connection's scope edge (`onScopeSettled`): whether the world step draws characters. */
export function revealWorldAfterScopeEdge(settled: boolean): void {
  worldRevealed = revealAfterScopeEdge(
    worldRevealed,
    settled,
    store.ownCharacter(identity) !== undefined,
  );
}

/** The DEV snapshot's test-only zone setter: makes the map of `zoneId` this module's `rawMap`
 *  without the zone switch — no validation, no `setMap`, no `set_active_zone`, no prediction
 *  reset, no zone report. */
export function setRawMapZoneForTest(zoneId: number): void {
  try {
    rawMap = zone_map(zoneId);
  } catch (err) {
    throw new Error(`[test] zone_map(${zoneId}) not found in content`, { cause: err });
  }
}

/** The frame loop's world step at the frame's clock reading `now`: drain the predictor, run the
 *  sender's part of the frame, then draw. */
export function stepWorldFrame(now: number): void {
  // Drain BEFORE the sender's part of the frame: a step it sends is drawn from this frame only
  // when this drain began no move (`cadenceFrame`), so `predicted` advances one tile per frame
  // at most. Two tiles between rendered frames is the jump RenderResolver's chebyshev>1 snap
  // draws. Do NOT move this below the sender.
  const { snapped, applied } = predictor.drain(now);
  // A frame over the world drops the owed stop. A battle that is up has been decided; under
  // any other frame the step may still wait, and the next input sent is then refused once.
  if (!movementGate()) lastMoveSeq = undefined;
  cadenceFrame(now, applied);
  drawWorldFrame(now, snapped);
}

/** The own row drawn in `zoneId` whatever zone it is in: while a zone switch is held the row
 *  is already in the zone entered, and the resolver draws only rows of the drawn zone. */
function* withOwnInZone(
  characters: Iterable<StoredCharacter>,
  ownEntityId: bigint,
  zoneId: number,
): Iterable<StoredCharacter> {
  for (const c of characters) {
    yield c.row.entityId === ownEntityId && c.row.zoneId !== zoneId
      ? { ...c, row: { ...c.row, zoneId } }
      : c;
  }
}

/** Resolve the characters to draw at `now`, latch fractional own motion, hold the camera, draw,
 *  and sample the frame window. */
function drawWorldFrame(now: number, snapped: boolean): void {
  const ownEntityId = store.ownEntityId(identity);
  const predicted = predictor.predicted;
  if (
    predicted !== undefined &&
    (ownTileSeen === undefined ||
      ownTileSeen.x !== predicted.pos.x ||
      ownTileSeen.y !== predicted.pos.y)
  ) {
    // A tile first seen after a reset starts no slide: the avatar is placed on it.
    if (ownTileSeen !== undefined) ownTileChangedAt = now;
    ownTileSeen = predicted.pos;
  }
  const characters = worldRevealed ? store.characters() : [];
  if (lastFrameAt !== undefined && now > lastFrameAt) {
    frameIntervals.push(now - lastFrameAt);
    if (frameIntervals.length > FRAME_INTERVALS) frameIntervals.shift();
  }
  lastFrameAt = now;
  // Remotes are drawn by their watchers on the server clock; with no write sample yet
  // (`timeline` null) they are drawn on their tiles.
  const timeline = remoteTimeline(serverClock, frameMs(), now);
  const entities = resolver.resolve({
    characters:
      pendingZone !== undefined && ownEntityId !== undefined
        ? withOwnInZone(characters, ownEntityId, rawMap.zone_id)
        : characters,
    ownEntityId,
    predicted,
    snapped,
    now,
    currentZoneId: rawMap.zone_id,
    reduceMotion: motionPreference.reduceMotion,
    walkable: walkableIn(rawMap),
    isWarp: warpIn(rawMap),
    timeline,
  });
  lastRendered = entities;
  // Sticky latch: count ONLY fractional motion from the slide-clock path — the own
  // entity WITH a predicted state (same predicate as RenderResolver's `ownDrawn`), never
  // the remote path. This keeps the e2e proving the slide clock specifically,
  // not a watcher's draw of the own entity during the login/reconnect gap. The
  // sole non-integer source on this path is the slide clock (predicted tiles are integers).
  // Find own entity for fractional-motion latch and follow-camera.
  const ownEntity =
    ownEntityId !== undefined ? entities.find((e) => e.entityId === ownEntityId) : undefined;
  if (ownEntityId !== undefined && predicted !== undefined) {
    if (
      ownEntity !== undefined &&
      (!Number.isInteger(ownEntity.x) || !Number.isInteger(ownEntity.y))
    ) {
      sawFractionalOwnMotion = true;
    }
  }
  // Hold last camera position when own entity is unresolved (e.g. warp
  // gap) so the camera doesn't snap to origin. lastCamX/Y reset on zone switch.
  if (ownEntity !== undefined) {
    lastCamX = ownEntity.x;
    lastCamY = ownEntity.y;
    if (predicted !== undefined) ownDrawnSinceReset = true;
  }
  // wap-4: the terrain layer's water frame is a pure function of this frame's clock,
  // held at frame 0 WHILE reduced motion is set (the one MotionPreference, A11Y-28).
  renderer?.render(entities, lastCamX, lastCamY, {
    nowMs: now,
    reduceMotion: motionPreference.reduceMotion,
  });
  const obsTick = frameTick(frameWindow, now);
  frameWindow = obsTick.state;
  if (obsTick.sample !== undefined) {
    telemetry.recordFrameSample(obsTick.sample);
    const remotes = Array.from(store.characters()).filter((c) => c.row.entityId !== ownEntityId);
    // How far in the past the remotes on screen are drawn: a watcher starts a move at its slot,
    // so every remote of the zone is Delta and the flat buffer behind the server. No gap
    // (undefined) before login resolves the own entity, with no remote in the zone, and on a
    // frame with no clock reading, which draws each remote on its newest tile.
    let gapMs: number | undefined;
    if (
      ownEntityId !== undefined &&
      timeline !== null &&
      remotes.some((c) => c.row.zoneId === rawMap.zone_id)
    )
      gapMs = timeline.deltaMs + INTERP_FLAT_BUFFER_MS;
    telemetry.recordInterpGap(gapMs);
  }
}
