// predictor.ts — the client-side prediction layer. M3b.
//
// Runs the SAME compiled movement rule locally (an injected `applyMove`, the
// client-wasm export) so the browser moves the player the instant a key is
// pressed, and reconciles against the authoritative SpacetimeDB stream so the
// server stays the final authority. This module is the headless core: it does NOT
// connect, subscribe, render, capture input, or run the per-frame loop (all M4).
//
// The rule itself lives once in game-core and is proven in Rust (M1) + at the wasm
// boundary (the parity evals); here `applyMove` is a dependency so this layer is
// unit/property-testable node-only against a faked authoritative stream.
import type {
  WasmCharacterState,
  WasmDatedMove,
  WasmMoveInput,
  WasmSlot,
} from '../convert/convert';

/** The injected movement rule — identical signature to client-wasm `apply_move`. */
export type ApplyMove = (
  state: WasmCharacterState,
  input: WasmMoveInput,
  now: number,
) => WasmCharacterState;

// One sent input the own row has not acknowledged. Unexported: callers see a `DatedIntent`
// out and a (seq, epoch) pair into `dropRejected`.
interface PendingInput {
  readonly seq: number;
  readonly input: WasmMoveInput;
}

/**
 * The predictor's generation identifier — a BRANDED number, not a bare
 * alias. The brand makes it a compile error to pass a plain number (e.g. the seq itself)
 * where a generation is required, so the self-approving call `dropRejected(seq, seq)` is
 * unwriteable at every call site. Values are minted ONLY at `DatedPredictor` construction (one
 * per instance, strictly increasing module-wide) and are readable ONLY from an issued
 * `DatedIntent` — deliberately no public accessor on the class, so a caller
 * cannot read the LIVE value and vacuously self-approve a rejection.
 */
export type PredictorEpoch = number & { readonly __brand: unique symbol };

export interface DrainResult {
  /** How many sent moves began in this drain. */
  readonly applied: number;
  /** True when the gap since the last drain is large (backgrounded tab): the frame loop
   *  JUMPS the render to `predicted` rather than animate the backlog. */
  readonly snapped: boolean;
}

/** A local time gap (since the last drain) beyond this many steps trips a snap. */
const SNAP_GAP_STEPS = 4;

/**
 * Bound the server's authoritative acked seq (`character.acked_seq`, a u64 `bigint`) before
 * it enters the predictor's number-typed seq space (`reconcile`'s `ackedSeq` and `seedSeq`).
 *
 * The seq increments once per accepted intent; at the step cadence reaching
 * 2^53 would take tens of thousands of years, so the narrowing is safe in practice —
 * but we ASSERT it rather than trust it. A u64 above `MAX_SAFE_INTEGER` cannot be
 * represented exactly as a JS number and would silently alias a LOWER value, which
 * could resurrect already-acked pending or false-drop in-flight ops; a negative input
 * means the caller is corrupt/hostile. Fail loud in either case (mirroring convert.ts's
 * bounded `moveStartedAtMs` downcast precedent) instead of silently wrapping.
 */
export function boundSeq(seq: bigint): number {
  if (seq < 0n || seq > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`acked_seq ${seq} outside the safe-integer seq bound`);
  }
  return Number(seq);
}

/** The injected dated rule: identical signature to client-wasm `apply_move_dated`. `prev` is the
 *  slot of the move before (`null`: none), `now` a whole number of ms. Throws the string
 *  `'too early'` when the move's slot would start further ahead than the server accepts. */
export type ApplyMoveDated = (
  state: WasmCharacterState,
  prev: WasmSlot | null,
  input: WasmMoveInput,
  now: number,
) => WasmDatedMove;

/** What `DatedPredictor.enqueue` returns for the shell to send to the `enqueue_move` reducer. */
export interface DatedIntent {
  readonly seq: number;
  readonly input: WasmMoveInput;
  /** The issuing instance's generation: captured as a primitive at send time and
   *  passed back to `dropRejected`, so a stale rejection addressed to a discarded
   *  predictor can be told apart from a live one. */
  readonly epoch: PredictorEpoch;
  /** The dated move predicted for the input. */
  readonly move: WasmDatedMove;
}

/**
 * The prediction layer of the cadence sender. Every input is applied to the HEAD (the state
 * after every input sent) the moment it is sent and dated into a slot by the injected rule, the
 * one the server dates the same input with; `predicted`, what is drawn, takes each move when
 * its slot starts. A reconcile compares the authoritative row with every unacknowledged input
 * replayed on it against the head: while they agree the chain and its dates are left alone, so
 * a row never moves or re-times the own character; a disagreement replaces the chain.
 */
export class DatedPredictor {
  // Module-wide generation counter. Pre-incremented at construction, so the first epoch is 1
  // and a plausible literal 0 never matches an instance.
  static #nextEpoch = 0;

  readonly #applyMove: ApplyMove;
  readonly #applyMoveDated: ApplyMoveDated;
  readonly #stepMs: number;
  readonly #pendingCap: number;
  readonly #epoch: PredictorEpoch;

  #predicted: WasmCharacterState | undefined;
  #head: WasmCharacterState | undefined;
  /** The slot of the latest move sent; undefined before any, and after a seed. */
  #slot: WasmSlot | undefined;
  /** The slot of the move drawn last; undefined until one is drawn after a seed. */
  #drawnSlot: WasmSlot | undefined;
  /** Moves sent whose slot has not started at the last drain, in send order. */
  #scheduled: WasmDatedMove[] = [];
  #pending: PendingInput[] = [];
  #nextSeq = 0;
  #lastFrameDrainAt: number | undefined = undefined;

  constructor(
    applyMove: ApplyMove,
    applyMoveDated: ApplyMoveDated,
    stepMs: number,
    pendingCap = 16,
  ) {
    this.#applyMove = applyMove;
    this.#applyMoveDated = applyMoveDated;
    this.#stepMs = stepMs;
    this.#pendingCap = pendingCap;
    this.#epoch = ++DatedPredictor.#nextEpoch as PredictorEpoch;
  }

  /**
   * Predict `input` as sent at `now`: apply it to the head, date it after the latest slot, and
   * schedule it to be drawn from its slot's start. Declined (`undefined`, no seq used, nothing
   * changed) before the first reconcile, at the pending cap, and when the rule answers
   * `'too early'`. Callers treat `undefined` as "do not send".
   */
  enqueue(input: WasmMoveInput, now: number): DatedIntent | undefined {
    if (this.#head === undefined || this.#pending.length >= this.#pendingCap) return undefined;
    let move: WasmDatedMove;
    try {
      move = this.#applyMoveDated(this.#head, this.#slot ?? null, input, Math.floor(now));
    } catch (err) {
      if (err === 'too early') return undefined;
      throw err;
    }
    this.#head = move.state;
    this.#slot = move.slot;
    this.#scheduled.push(move);
    const seq = ++this.#nextSeq;
    this.#pending.push({ seq, input });
    return { seq, input, epoch: this.#epoch, move };
  }

  /** Evict the pending op `seq` the server rejected, when `epoch` is this instance's own.
   *  Returns whether it removed one; the caller then reconciles, which finds the head ahead
   *  of the replay and corrects it. */
  dropRejected(seq: number, epoch: PredictorEpoch): boolean {
    if (epoch !== this.#epoch) return false;
    const before = this.#pending.length;
    this.#pending = this.#pending.filter((p) => p.seq !== seq);
    return this.#pending.length !== before;
  }

  /** Raise the sequence counter to at least `seq`; never lowers it. */
  seedSeq(seq: number): void {
    if (seq > this.#nextSeq) this.#nextSeq = seq;
  }

  /**
   * Reconcile against an authoritative own-row update: `authBaseline` is the row's state,
   * `ackedSeq` its ack. The replay is the baseline with every unacknowledged input applied. The first call seeds `predicted` and the head
   * from it. After that, a replay on the head's tile and facing changes nothing; any other is
   * a correction: the head and `predicted` become the replay and moves not yet drawn are
   * dropped. When the drawn tile changed the chain is held for one step, so the slide to the
   * corrected tile runs out before the next move starts; when it did not, the chain ends with
   * the slot of the move drawn last. Returns whether it corrected.
   */
  reconcile(authBaseline: WasmCharacterState, ackedSeq: number, now: number): boolean {
    this.#pending = this.#pending.filter((p) => p.seq > ackedSeq);
    let replay = authBaseline;
    const t = Math.floor(now);
    for (const p of this.#pending) replay = this.#applyMove(replay, p.input, t);
    if (this.#predicted === undefined || this.#head === undefined) {
      this.#predicted = replay;
      this.#head = replay;
      this.#slot = undefined;
      this.#scheduled = [];
      return false;
    }
    const head = this.#head;
    if (replay.pos.x === head.pos.x && replay.pos.y === head.pos.y && replay.facing === head.facing)
      return false;
    const drawn = this.#predicted.pos;
    const moved = replay.pos.x !== drawn.x || replay.pos.y !== drawn.y;
    this.#scheduled = [];
    this.#predicted = replay;
    this.#head = replay;
    if (moved) this.#drawnSlot = { start_ms: t, dur_ms: this.#stepMs, kind: 'Jump' };
    this.#slot = this.#drawnSlot;
    return true;
  }

  /**
   * Frame-loop drain: every move whose slot has started becomes `predicted`, in order; with
   * none left and the latest slot ended, a character still walking or jumping is drawn idle.
   * `snapped` is true when more than `SNAP_GAP_STEPS` steps passed since the previous drain.
   */
  drain(now: number): DrainResult {
    if (this.#predicted === undefined) return { applied: 0, snapped: false };
    const snapped =
      this.#lastFrameDrainAt !== undefined &&
      now - this.#lastFrameDrainAt > SNAP_GAP_STEPS * this.#stepMs;
    this.#lastFrameDrainAt = now;
    let applied = 0;
    for (let next = this.#scheduled[0]; next !== undefined && next.slot.start_ms <= now; ) {
      this.#predicted = next.state;
      this.#drawnSlot = next.slot;
      this.#scheduled.shift();
      applied += 1;
      next = this.#scheduled[0];
    }
    if (this.#scheduled.length === 0 && now >= this.chainEndMs && this.#predicted.action !== 'Idle')
      this.#predicted = { ...this.#predicted, action: 'Idle' };
    return { applied, snapped };
  }

  /** The state drawn at the last drain. */
  get predicted(): WasmCharacterState | undefined {
    return this.#predicted;
  }

  /** The state after every move sent. */
  get head(): WasmCharacterState | undefined {
    return this.#head;
  }

  /** When the latest slot ends; `-Infinity` with no slot. */
  get chainEndMs(): number {
    return this.#slot === undefined
      ? Number.NEGATIVE_INFINITY
      : this.#slot.start_ms + this.#slot.dur_ms;
  }

  get pendingCount(): number {
    return this.#pending.length;
  }

  /** The inputs sent with a seq above `ackedSeq` and still pending, in send order. */
  unackedInputs(ackedSeq: number): readonly WasmMoveInput[] {
    return this.#pending.filter((p) => p.seq > ackedSeq).map((p) => p.input);
  }

  /** Moves sent and not yet begun at the last drain. */
  get queueDepth(): number {
    return this.#scheduled.length;
  }
}
