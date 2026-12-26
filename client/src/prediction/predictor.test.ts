// DatedPredictor behaviour suite — vitest.
//
// The predictor is exercised against DETERMINISTIC, node-only stand-ins for the movement
// rule and the dated rule, injected as constructor dependencies (the rules themselves are
// proven in Rust; this suite proves the *date + schedule + reconcile + drain* orchestration).
// The movement fake mirrors game-core movement over a tiny map: a west wall at x <= 0,
// everything else walkable. Screen coords: North = y-1, South = y+1, East = x+1,
// West = x-1. The exception is the Face block: its cases load the BUILT client-wasm pkg
// (`loadWasmPkg`) and run the real `apply_move` and `apply_move_dated` over zone 0, so a
// `Face` input is replayed by the same rule the server runs.

import { beforeAll, describe, expect, it } from 'vitest';
import { loadWasmPkg } from '../../test-util/wasmPkg';
import type {
  WasmCharacterState,
  WasmDatedMove,
  WasmDirection,
  WasmMoveInput,
  WasmMoveKind,
  WasmSlot,
} from '../convert/convert';
import * as predictorModule from './predictor';
import {
  type ApplyMove,
  type ApplyMoveDated,
  boundSeq,
  DatedPredictor,
  type PredictorEpoch,
} from './predictor';

const STEP_MS = 200;

// --- the injected deterministic applyMove fake (game-core movement, tiny map) ---
// Walls at x <= 0 (west border): a West step from x=1 bumps (Idle, no move).
// Everything else is walkable. A Jump moves one tile in `facing` (hop in place if
// blocked). `move_started_at` is stamped to floor(now) on every call.
function step(dir: WasmDirection, x: number, y: number): { x: number; y: number } {
  switch (dir) {
    case 'North':
      return { x, y: y - 1 };
    case 'South':
      return { x, y: y + 1 };
    case 'East':
      return { x: x + 1, y };
    case 'West':
      return { x: x - 1, y };
  }
}
function walkable(p: { x: number; y: number }): boolean {
  return p.x > 0; // west wall at x <= 0
}

const applyMove: ApplyMove = (state, input, now): WasmCharacterState => {
  const stamp = Math.floor(now);
  if (input === 'Jump') {
    const target = step(state.facing, state.pos.x, state.pos.y);
    const pos = walkable(target) ? target : state.pos; // hop in place if blocked
    return { ...state, pos, action: 'Jumping', move_started_at: stamp };
  }
  if ('Face' in input) throw new Error('this fake does not model Face');
  // Step(dir): face the dir, move if walkable, else bump (Idle, stay put).
  const dir = input.Step;
  const target = step(dir, state.pos.x, state.pos.y);
  if (walkable(target)) {
    return { pos: target, facing: dir, action: 'Walking', move_started_at: stamp };
  }
  return { ...state, facing: dir, action: 'Idle', move_started_at: stamp };
};

// --- small helpers --------------------------------------------------------------
function east(): WasmMoveInput {
  return { Step: 'East' };
}
function north(): WasmMoveInput {
  return { Step: 'North' };
}
function jump(): WasmMoveInput {
  return 'Jump';
}

/** An authoritative baseline dated on the local clock (what the shell feeds). */
function baseline(
  x: number,
  y: number,
  rebasedAt: number,
  facing: WasmDirection = 'East',
): WasmCharacterState {
  return { pos: { x, y }, facing, action: 'Idle', move_started_at: rebasedAt };
}

// ================================================================================
// ================================================================================
// M8.8e §B — seq downcast bound (`boundSeq`)
// EARS: "THE last_input_seq u64→number conversion SHALL be documented/bounded ...
// (comment + assertion ...)."
// (spec/monster-realm-v2/M8.8-fourth-review-residuals.spec.md §3)
//
// ================================================================================
describe('M8.8e §B: boundSeq — fail-loud u64→number downcast', () => {
  it('boundSeq returns the correct number for values in the safe integer range', () => {
    // These are the happy-path identity cases: the downcast must be exact (no rounding,
    // no aliasing) for any seq the server could realistically produce in a session.
    expect(boundSeq(0n)).toBe(0);
    expect(boundSeq(9n)).toBe(9);
    expect(boundSeq(500n)).toBe(500);
    expect(boundSeq(BigInt(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('boundSeq throws RangeError for a seq above Number.MAX_SAFE_INTEGER (hostile/corrupt)', () => {
    // A u64 above MAX_SAFE_INTEGER cannot be represented exactly as a JS number and
    // would silently alias a lower value, potentially matching an already-sent seq and
    // causing a false ack-drop or replay corruption.  The bound must be fail-loud.
    //
    // Wrong impl killed: `return Number(seq)` without a range check would silently
    // return a wrong value (aliasing) for the over-range input.
    expect(() => {
      boundSeq(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    }).toThrow(RangeError);
  });

  it('boundSeq throws RangeError for a negative seq (corrupt/hostile)', () => {
    // A u64 is inherently unsigned; a negative BigInt means the caller passed a
    // corrupt / adversarially-crafted value.  Fail loud rather than producing a
    // negative seq that could underflow comparisons or satisfy `seq > ackedSeq`
    // spuriously.
    //
    // Wrong impl killed: `return Number(seq)` with no negativity check silently
    // returns a negative number, breaking the `seq > ackedSeq` filter direction.
    expect(() => {
      boundSeq(-1n);
    }).toThrow(RangeError);
  });

  it('boundSeq never silently wraps: values just outside the boundary both throw', () => {
    // Belt-and-suspenders: verify the boundary is exactly at MAX_SAFE_INTEGER, not
    // one off in either direction.  An off-by-one in the guard would pass the
    // individual boundary tests above but fail here.
    //
    // Wrong impl killed: a guard of `seq > BigInt(Number.MAX_SAFE_INTEGER) + 1n`
    // (strictly less-than-strict) would accept MAX_SAFE_INTEGER+1n without throwing.
    expect(() => {
      boundSeq(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    }).toThrow();
    expect(() => {
      boundSeq(-1n);
    }).toThrow();
    // And the values AT the boundary are still fine (not off-by-one the other way).
    expect(() => {
      boundSeq(0n);
    }).not.toThrow();
    expect(() => {
      boundSeq(BigInt(Number.MAX_SAFE_INTEGER));
    }).not.toThrow();
  });
});

// --------------------------------------------------------------------------------
// A `Face` input through the predictor: the replay of a pending `Face` lands where the
// dated rule put the head, and the row the server publishes for it is no correction.
//
// The cases run the REAL rules: the BUILT client-wasm pkg's `apply_move` and
// `apply_move_dated` over zone 0 (a missing pkg throws — a failure, never a skip). Every
// expected state is pinned to a hard-coded value worked out from the rule and zone
// 0's map (`game-core/src/world.rs` ZONE_0_ROWS, twin of the authored RON).
// Zone-0 tiles relied on (row 0 is all wall at x 0..9; row 1 begins `#........#`;
// row 2 begins `#.~~....~#`; row 3 begins `#...##..=#`):
//   (1,1) open; north (1,0) and west (0,1) are wall; east (2,1), (3,1) open.
//   (6,2) open with all four neighbours (6,1), (6,3), (7,2), (5,2) walkable.
//   (8,1) open with east (9,1) wall;  (4,2) open with south (4,3) wall.
// --------------------------------------------------------------------------------
describe('a Face input through the predictor', () => {
  let wasmApplyMove: ApplyMove;
  let wasmApplyMoveDated: ApplyMoveDated;
  beforeAll(async () => {
    const pkg = await loadWasmPkg();
    (pkg.set_active_zone as (id: number) => void)(0);
    wasmApplyMove = pkg.apply_move as unknown as ApplyMove;
    wasmApplyMoveDated = pkg.apply_move_dated as unknown as ApplyMoveDated;
  });

  const T0 = 1_000;
  function row(
    x: number,
    y: number,
    facing: WasmDirection,
    action: WasmCharacterState['action'] = 'Idle',
    at: number = T0,
  ): WasmCharacterState {
    return { pos: { x, y }, facing, action, move_started_at: at };
  }

  /** Seed from `auth`, send `input` at T0, reconcile again from the SAME row with the input
   *  still unacked, and draw the move. Returns the predictor and the input's seq. */
  function replayPending(
    auth: WasmCharacterState,
    input: WasmMoveInput,
  ): { p: DatedPredictor; seq: number } {
    const p = new DatedPredictor(wasmApplyMove, wasmApplyMoveDated, STEP_MS);
    expect(p.reconcile(auth, 0, T0)).toBe(false);
    const intent = p.enqueue(input, T0);
    if (intent === undefined) throw new Error('enqueue declined');
    expect(p.reconcile(auth, 0, T0 + 10), 'the replay of the pending input').toBe(false);
    p.drain(T0 + 10);
    return { p, seq: intent.seq };
  }

  /** Reconcile against the row the server publishes after applying the input: no
   *  correction, and `predicted` carries that row's tile, facing and action. */
  function expectServerRowAgrees(p: DatedPredictor, served: WasmCharacterState, seq: number): void {
    expect(p.reconcile(served, seq, T0 + 20)).toBe(false);
    const got = p.predicted;
    expect(got?.pos).toEqual(served.pos);
    expect(got?.facing).toBe(served.facing);
    expect(got?.action).toBe(served.action);
  }

  it('a pending Face the character does not face replays as a turn in place [np-c1.7]', () => {
    // South-facing on (1,1), Face East: turn only — (2,1) is open, so a Face that
    // stepped would land there Walking.
    const { p, seq } = replayPending(row(1, 1, 'South'), { Face: 'East' });
    expect(p.predicted).toEqual(row(1, 1, 'East', 'Idle', T0));
    expectServerRowAgrees(p, row(1, 1, 'East', 'Idle', T0), seq);
  });

  it('a pending Face the character already faces replays as the step [np-c1.7]', () => {
    // East-facing on (1,1), Face East: the step onto open (2,1).
    const open = replayPending(row(1, 1, 'East'), { Face: 'East' });
    expect(open.p.predicted).toEqual(row(2, 1, 'East', 'Walking', T0));
    expectServerRowAgrees(open.p, row(2, 1, 'East', 'Walking', T0), open.seq);

    // North-facing on (1,1), Face North: a bump into the border wall (1,0).
    const wall = replayPending(row(1, 1, 'North'), { Face: 'North' });
    expect(wall.p.predicted).toEqual(row(1, 1, 'North', 'Idle', T0));
    expectServerRowAgrees(wall.p, row(1, 1, 'North', 'Idle', T0), wall.seq);
  });

  it('the wasm rule returns the Step result for a Face the character already faces [np-c1.7]', () => {
    const now = 500;
    const open = { x: 6, y: 2 };
    const blockedFrom: Record<WasmDirection, { x: number; y: number }> = {
      North: { x: 1, y: 1 },
      West: { x: 1, y: 1 },
      East: { x: 8, y: 1 },
      South: { x: 4, y: 2 },
    };
    const ahead = (d: WasmDirection, p: { x: number; y: number }) => step(d, p.x, p.y);
    for (const d of ['North', 'South', 'East', 'West'] as const) {
      const fromOpen = row(open.x, open.y, d, 'Jumping', 0);
      const faceOpen = wasmApplyMove(fromOpen, { Face: d }, now);
      expect(faceOpen, `open ${d}`).toEqual(wasmApplyMove(fromOpen, { Step: d }, now));
      expect(faceOpen, `open ${d}`).toEqual({
        pos: ahead(d, open),
        facing: d,
        action: 'Walking',
        move_started_at: now,
      });

      const b = blockedFrom[d];
      const fromBlocked = row(b.x, b.y, d, 'Jumping', 0);
      const faceBlocked = wasmApplyMove(fromBlocked, { Face: d }, now);
      expect(faceBlocked, `blocked ${d}`).toEqual(wasmApplyMove(fromBlocked, { Step: d }, now));
      expect(faceBlocked, `blocked ${d}`).toEqual({
        pos: { x: b.x, y: b.y },
        facing: d,
        action: 'Idle',
        move_started_at: now,
      });
    }
  });
});

// --------------------------------------------------------------------------------
// DatedPredictor: each sent move is dated by an injected slot rule and drawn at its
// slot start. The fakes: the file's movement rule taught `Face` (a turn when the
// direction is not faced, else the step), and a dated rule over it (a turn lasts
// 150 ms, anything else 200 ms; a slot starts at the later of the previous slot's
// end and now; a start more than 550 ms after now throws 'too early').
// --------------------------------------------------------------------------------
const datedApplyMove: ApplyMove = (state, input, now) => {
  if (input === 'Jump') return applyMove(state, input, now);
  if ('Face' in input) {
    if (input.Face !== state.facing) {
      return { ...state, facing: input.Face, action: 'Idle', move_started_at: Math.floor(now) };
    }
    return applyMove(state, { Step: input.Face }, now);
  }
  return applyMove(state, input, now);
};

const fakeApplyMoveDated: ApplyMoveDated = (state, prev, input, now) => {
  const after = datedApplyMove(state, input, now);
  let kind: WasmMoveKind;
  let dur = STEP_MS;
  if (input === 'Jump') {
    kind = 'Jump';
  } else if ('Face' in input && input.Face !== state.facing) {
    kind = { Turn: input.Face };
    dur = 150;
  } else {
    const moved = after.pos.x !== state.pos.x || after.pos.y !== state.pos.y;
    kind = moved ? { Step: after.facing } : { Bump: after.facing };
  }
  const start = prev === null ? now : Math.max(prev.start_ms + prev.dur_ms, now);
  if (start > now + 550) throw 'too early';
  return {
    state: { ...after, move_started_at: start },
    slot: { start_ms: start, dur_ms: dur, kind },
  };
};

interface DatedCall {
  readonly state: WasmCharacterState;
  readonly prev: WasmSlot | null;
  readonly input: WasmMoveInput;
  readonly now: number;
}

const D0 = 10_000;

function mkDated(pendingCap?: number): { p: DatedPredictor; calls: DatedCall[] } {
  const calls: DatedCall[] = [];
  const rule: ApplyMoveDated = (state, prev, input, now) => {
    calls.push({ state, prev, input, now });
    return fakeApplyMoveDated(state, prev, input, now);
  };
  const p =
    pendingCap === undefined
      ? new DatedPredictor(datedApplyMove, rule, STEP_MS)
      : new DatedPredictor(datedApplyMove, rule, STEP_MS, pendingCap);
  return { p, calls };
}

/** A DatedPredictor seeded at rest on (5,5) facing East at D0. */
function seededDated(pendingCap?: number): { p: DatedPredictor; calls: DatedCall[] } {
  const made = mkDated(pendingCap);
  made.p.reconcile(baseline(5, 5, D0), 0, D0);
  return made;
}

function sent<T>(intent: T | undefined, what: string): T {
  if (intent === undefined) throw new Error(`${what} was declined`);
  return intent;
}

describe('DatedPredictor', () => {
  it('before the first reconcile nothing is predicted and enqueue declines without using a seq [wr261204-x2.1]', () => {
    const { p } = mkDated();
    expect(p.predicted).toBeUndefined();
    expect(p.head).toBeUndefined();
    expect(p.enqueue(east(), D0)).toBeUndefined();
    expect(p.pendingCount).toBe(0);

    p.reconcile(baseline(5, 5, D0), 0, D0);
    const control = seededDated().p;
    const first = sent(p.enqueue(east(), D0), 'first move');
    expect(first.seq).toBe(sent(control.enqueue(east(), D0), 'control move').seq);
  });

  it('the seeding reconcile makes predicted and head the row, with no slot [wr261204-x2.1]', () => {
    const { p } = mkDated();
    expect(p.reconcile(baseline(6, 5, D0, 'North'), 0, D0)).toBe(false);
    for (const [name, got] of [
      ['predicted', p.predicted],
      ['head', p.head],
    ] as const) {
      expect(got?.pos, name).toEqual({ x: 6, y: 5 });
      expect(got?.facing, name).toBe('North');
    }
    expect(p.chainEndMs).toBe(Number.NEGATIVE_INFINITY);
  });

  it('enqueue dates the move from the head and the latest slot at the floored clock [wr261204-x2.1]', () => {
    const { p, calls } = seededDated();
    const first = sent(p.enqueue(east(), D0 + 0.6), 'first');
    sent(p.enqueue(north(), D0 + 20.9), 'second');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual<DatedCall>({
      state: baseline(5, 5, D0),
      prev: null,
      input: east(),
      now: D0,
    });
    expect(calls[1]).toEqual<DatedCall>({
      state: first.move.state,
      prev: first.move.slot,
      input: north(),
      now: D0 + 20,
    });
  });

  it('enqueue returns the rule result as the intent and the head, leaving predicted as it was [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const intent = sent(p.enqueue(east(), D0), 'step');
    expect(intent.input).toEqual<WasmMoveInput>(east());
    expect(intent.move).toEqual<WasmDatedMove>({
      state: { pos: { x: 6, y: 5 }, facing: 'East', action: 'Walking', move_started_at: D0 },
      slot: { start_ms: D0, dur_ms: 200, kind: { Step: 'East' } },
    });
    expect(p.head).toEqual(intent.move.state);
    expect(p.chainEndMs).toBe(D0 + 200);
    expect(p.predicted).toEqual(baseline(5, 5, D0));
    expect(p.pendingCount).toBe(1);
  });

  it('a turn holds the chain for 150 ms, and the next move is dated at its end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const turn = sent(p.enqueue({ Face: 'North' }, D0), 'turn');
    expect(turn.move.slot).toEqual<WasmSlot>({
      start_ms: D0,
      dur_ms: 150,
      kind: { Turn: 'North' },
    });
    expect(p.head?.pos).toEqual({ x: 5, y: 5 });
    expect(p.head?.facing).toBe('North');
    expect(p.chainEndMs).toBe(D0 + 150);
    const step = sent(p.enqueue(north(), D0 + 10), 'step');
    expect(step.move.slot.start_ms).toBe(D0 + 150);
    expect(p.chainEndMs).toBe(D0 + 350);
  });

  it('seq rises strictly across enqueues [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0 + 200), 'b');
    const c = sent(p.enqueue(east(), D0 + 400), 'c');
    expect(b.seq).toBeGreaterThan(a.seq);
    expect(c.seq).toBeGreaterThan(b.seq);
  });

  it('a move the rule refuses too early is declined and changes nothing [wr261204-x2.1]', () => {
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), '1st');
    sent(p.enqueue(east(), D0), '2nd');
    const third = sent(p.enqueue(east(), D0), '3rd');
    const snapshot = () => ({
      head: p.head,
      predicted: p.predicted,
      chainEndMs: p.chainEndMs,
      pending: p.pendingCount,
      depth: p.queueDepth,
    });
    const before = snapshot();
    expect(before.chainEndMs, 'PRECONDITION: the next slot would start 600 ms ahead').toBe(
      D0 + 600,
    );
    expect(p.enqueue(east(), D0)).toBeUndefined();
    expect(snapshot()).toEqual(before);

    // 50 ms later the same move starts exactly 550 ms ahead: it goes, on the next seq.
    const control = sent(p.enqueue(east(), D0 + 50), 'control');
    expect(control.move.slot.start_ms).toBe(D0 + 600);
    expect(control.seq).toBe(third.seq + 1);
  });

  it('enqueue is declined at the pending cap and goes again once one is acked [wr261204-x2.1]', () => {
    const { p } = seededDated(2);
    const a = sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0 + 200), 'b');
    expect(p.enqueue(east(), D0 + 400)).toBeUndefined();
    expect(p.head).toEqual(b.move.state);
    expect(p.pendingCount).toBe(2);
    expect(p.chainEndMs).toBe(D0 + 400);

    p.reconcile(baseline(6, 5, D0 + 200), a.seq, D0 + 400);
    expect(p.pendingCount).toBe(1);
    expect(p.enqueue(east(), D0 + 400)).toBeDefined();
  });

  it('the pending cap is 16 by default [wr261204-x2.1]', () => {
    const { p } = seededDated();
    for (let i = 0; i < 16; i += 1) sent(p.enqueue(east(), D0 + i * 1_000), `move ${i}`);
    expect(p.pendingCount).toBe(16);
    expect(p.enqueue(east(), D0 + 16_000)).toBeUndefined();
    expect(p.pendingCount).toBe(16);
  });

  it('drain makes each scheduled move predicted at its slot start, in order [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const moves = [1, 2, 3].map((k) => sent(p.enqueue(east(), D0), `move ${k}`).move);
    p.drain(D0 + 199);
    expect(p.predicted).toEqual(moves[0]?.state);
    expect(p.queueDepth).toBe(2);
    p.drain(D0 + 200);
    expect(p.predicted).toEqual(moves[1]?.state);
    expect(p.queueDepth).toBe(1);
  });

  it('a drain past several slot starts leaves the last of them predicted [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const moves = [1, 2, 3].map((k) => sent(p.enqueue(east(), D0), `move ${k}`).move);
    p.drain(D0 + 450);
    expect(p.predicted).toEqual(moves[2]?.state);
    expect(p.queueDepth).toBe(0);
  });

  it('at the chain end with nothing scheduled, predicted turns Idle on its tile [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const move = sent(p.enqueue(east(), D0), 'step').move;
    p.drain(D0 + 199);
    expect(p.predicted).toEqual(move.state);
    p.drain(D0 + 200);
    expect(p.predicted).toEqual<WasmCharacterState>({ ...move.state, action: 'Idle' });
  });

  it('with no slot, a drain turns a walking seed Idle [wr261204-x2.1]', () => {
    const { p } = mkDated();
    p.reconcile({ ...baseline(5, 5, D0), action: 'Walking' }, 0, D0);
    p.drain(D0);
    expect(p.predicted).toEqual<WasmCharacterState>(baseline(5, 5, D0));
  });

  it('drain snaps only after more than 800 ms since the previous drain, never on the first [wr261204-x2.1]', () => {
    const { p } = seededDated();
    expect(p.drain(D0 + 5_000).snapped, 'first drain').toBe(false);
    expect(p.drain(D0 + 5_800).snapped, '800 ms gap').toBe(false);
    expect(p.drain(D0 + 6_601).snapped, '801 ms gap').toBe(true);
  });

  it('a reconcile that agrees with the head keeps the schedule, its dates and predicted [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0), 'b');
    p.drain(D0 + 10);
    expect(p.predicted, 'PRECONDITION').toEqual(a.move.state);

    // The server applied a; b is still pending, so the replay lands where the head is.
    expect(p.reconcile(baseline(6, 5, D0 + 10), a.seq, D0 + 20)).toBe(false);
    expect(p.predicted).toEqual(a.move.state);
    expect(p.head).toEqual(b.move.state);
    expect(p.chainEndMs).toBe(D0 + 400);
    expect(p.pendingCount).toBe(1);
    p.drain(D0 + 199);
    expect(p.predicted).toEqual(a.move.state);
    p.drain(D0 + 200);
    expect(p.predicted).toEqual(b.move.state);
  });

  it('a correction that moves the tile drops the schedule and dates a 200 ms Jump at the floored clock [wr261204-x2.1]', () => {
    const { p, calls } = seededDated();
    sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0), 'b');
    p.drain(D0 + 10);
    expect(p.predicted?.pos, 'PRECONDITION').toEqual({ x: 6, y: 5 });

    // The server acked both and left the character on (5,5).
    expect(p.reconcile(baseline(5, 5, D0 + 10), b.seq, D0 + 50.7)).toBe(true);
    expect(p.predicted?.pos).toEqual({ x: 5, y: 5 });
    expect(p.head?.pos).toEqual({ x: 5, y: 5 });
    expect(p.chainEndMs).toBe(D0 + 250);
    expect(p.queueDepth).toBe(0);

    // b's slot started at D0 + 200: dropped, it is never drawn.
    p.drain(D0 + 210);
    expect(p.predicted?.pos).toEqual({ x: 5, y: 5 });

    calls.length = 0;
    sent(p.enqueue(east(), D0 + 220), 'after');
    expect(calls[0]?.prev).toEqual<WasmSlot>({ start_ms: D0 + 50, dur_ms: 200, kind: 'Jump' });
  });

  it('a correction that keeps the predicted tile drops the schedule and keeps the drawn slot end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0), 'b');
    p.drain(D0 + 10);
    expect(p.dropRejected(b.seq, b.epoch)).toBe(true);

    expect(p.reconcile(baseline(6, 5, D0 + 10), a.seq, D0 + 20)).toBe(true);
    expect(p.predicted?.pos).toEqual({ x: 6, y: 5 });
    expect(p.head?.pos).toEqual({ x: 6, y: 5 });
    expect(p.head?.facing).toBe('East');
    // a is the move drawn last; its slot runs D0..D0 + 200.
    expect(p.chainEndMs).toBe(D0 + 200);
    expect(p.queueDepth).toBe(0);
    expect(p.pendingCount).toBe(0);

    p.drain(D0 + 300);
    expect(p.predicted?.pos).toEqual({ x: 6, y: 5 });
    expect(p.predicted?.action).toBe('Idle');
  });

  it('dropRejected removes only its own op of that seq [wr261204-x2.1]', () => {
    const other = seededDated().p;
    const foreign = sent(other.enqueue(east(), D0), 'foreign');
    const { p } = seededDated();
    const own = sent(p.enqueue(east(), D0), 'own');
    expect(foreign.seq, 'PRECONDITION: the same seq').toBe(own.seq);

    expect(p.dropRejected(own.seq, foreign.epoch), 'foreign epoch').toBe(false);
    expect(p.dropRejected(own.seq + 1, own.epoch), 'unknown seq').toBe(false);
    expect(p.pendingCount).toBe(1);
    expect(p.dropRejected(own.seq, own.epoch), 'own op').toBe(true);
    expect(p.pendingCount).toBe(0);
  });

  it('a dropped rejection reuses no seq: the next enqueue is one above the dropped one', () => {
    // Kills: a drop that hands its seq back (the server would see one seq for two inputs).
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0), 'b');
    expect(p.dropRejected(b.seq, b.epoch), 'PRECONDITION: b is dropped').toBe(true);
    expect(sent(p.enqueue(east(), D0), 'c').seq).toBe(b.seq + 1);
  });

  it('a reconcile after a dropped rejection replays only the inputs still pending', () => {
    // Kills: a drop that leaves its input in the replay (the head stays one tile past the
    // server for good), and one that drops more than its own input.
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), 'a');
    sent(p.enqueue(east(), D0), 'b');
    const c = sent(p.enqueue(east(), D0), 'c');
    expect(p.head?.pos, 'PRECONDITION: three steps east of the seed').toEqual({ x: 8, y: 5 });
    expect(p.dropRejected(c.seq, c.epoch), 'PRECONDITION: c is dropped').toBe(true);

    // The server stands on the seed tile with nothing acked: a and b replay onto it.
    expect(p.reconcile(baseline(5, 5, D0 + 10), 0, D0 + 10), 'the head was a tile further').toBe(
      true,
    );
    expect(p.head?.pos).toEqual({ x: 7, y: 5 });
    expect(p.pendingCount).toBe(2);
    // Acked through b where those two steps end: nothing is left to replay, and nothing moves.
    expect(p.reconcile(baseline(7, 5, D0 + 20), c.seq, D0 + 20)).toBe(false);
    expect(p.head?.pos).toEqual({ x: 7, y: 5 });
    expect(p.pendingCount).toBe(0);
  });

  it('seedSeq raises the next seq past it and never lowers it [wr261204-x2.1]', () => {
    const { p } = seededDated();
    p.seedSeq(41);
    expect(sent(p.enqueue(east(), D0), 'a').seq).toBe(42);
    p.seedSeq(5);
    expect(sent(p.enqueue(east(), D0 + 200), 'b').seq).toBe(43);
  });

  it('a correction onto the drawn tile drops the undrawn step and ends the chain at the drawn slot end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    p.drain(D0);
    expect(p.predicted, 'PRECONDITION: a is drawn').toEqual(a.move.state);
    const b = sent(p.enqueue(east(), D0), 'b');
    expect(b.move.slot.start_ms, 'PRECONDITION: b is not drawn').toBe(D0 + 200);

    // The server acked both and holds the character on a's tile, one short of the head.
    expect(p.reconcile(baseline(6, 5, D0 + 50), b.seq, D0 + 50)).toBe(true);
    expect(p.queueDepth).toBe(0);
    expect(p.head?.pos).toEqual({ x: 6, y: 5 });
    expect(p.predicted?.pos).toEqual({ x: 6, y: 5 });
    expect(p.chainEndMs).toBe(D0 + 200);
  });

  it('after a correction onto the drawn tile the next step starts at the drawn slot end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), 'a');
    p.drain(D0);
    const b = sent(p.enqueue(east(), D0), 'b');
    expect(p.reconcile(baseline(6, 5, D0 + 50), b.seq, D0 + 50), 'PRECONDITION').toBe(true);

    const next = sent(p.enqueue(east(), D0 + 60), 'next');
    expect(next.move.slot.start_ms).toBe(D0 + 200);
  });

  it('a facing-only correction on the drawn tile takes the server facing and keeps the drawn slot end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    p.drain(D0);
    expect(p.predicted, 'PRECONDITION: a is drawn').toEqual(a.move.state);

    expect(p.reconcile(baseline(6, 5, D0 + 50, 'North'), a.seq, D0 + 50)).toBe(true);
    expect(p.predicted?.facing).toBe('North');
    expect(p.head?.facing).toBe('North');
    expect(p.predicted?.pos).toEqual({ x: 6, y: 5 });
    expect(p.chainEndMs).toBe(D0 + 200);
  });

  // North: the server turned the seed in place; East: the server refused the step.
  it.each<WasmDirection>([
    'North',
    'East',
  ])('with no move drawn since the seed a correction to the seeded tile facing %s leaves no slot [wr261204-x2.1]', (facing) => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    expect(p.predicted?.pos, 'PRECONDITION: a is not drawn').toEqual({ x: 5, y: 5 });

    expect(p.reconcile(baseline(5, 5, D0 + 50, facing), a.seq, D0 + 50)).toBe(true);
    expect(p.head?.pos).toEqual({ x: 5, y: 5 });
    expect(p.head?.facing).toBe(facing);
    expect(p.queueDepth).toBe(0);
    expect(p.chainEndMs).toBe(Number.NEGATIVE_INFINITY);
  });

  it('a tile-keeping correction after a moving one keeps the moving correction slot end [wr261204-x2.1]', () => {
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), 'a');
    const b = sent(p.enqueue(east(), D0), 'b');
    p.drain(D0 + 10);
    expect(p.reconcile(baseline(5, 5, D0 + 10), b.seq, D0 + 50.7), 'moving').toBe(true);
    expect(p.chainEndMs, 'PRECONDITION: the moving correction slot').toBe(D0 + 250);

    const c = sent(p.enqueue(east(), D0 + 60), 'c');
    expect(c.move.slot.start_ms, 'PRECONDITION: c is not drawn').toBe(D0 + 250);
    expect(p.reconcile(baseline(5, 5, D0 + 100), c.seq, D0 + 100), 'keeping').toBe(true);
    expect(p.head?.pos).toEqual({ x: 5, y: 5 });
    expect(p.queueDepth).toBe(0);
    expect(p.chainEndMs).toBe(D0 + 250);
  });

  it('a replay on the head tile with another facing is a correction to that facing [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');
    expect(p.queueDepth, 'PRECONDITION: a is scheduled').toBe(1);

    expect(p.reconcile(baseline(6, 5, D0 + 20, 'North'), a.seq, D0 + 20)).toBe(true);
    expect(p.head?.pos).toEqual({ x: 6, y: 5 });
    expect(p.head?.facing).toBe('North');
    expect(p.predicted?.facing).toBe('North');
    expect(p.queueDepth).toBe(0);
  });

  it('a replay equal to the head in tile and facing is no correction [wr261204-x2.1]', () => {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'a');

    expect(p.reconcile(baseline(6, 5, D0 + 20, 'East'), a.seq, D0 + 20)).toBe(false);
    expect(p.head).toEqual(a.move.state);
    expect(p.queueDepth).toBe(1);
  });
});

describe('DatedPredictor: the unacknowledged inputs', () => {
  /** A seeded predictor that has sent a Step, a turn and a Jump, on seqs 1, 2 and 3. */
  function threeSent(): {
    p: DatedPredictor;
    seqs: readonly number[];
    epoch: PredictorEpoch;
  } {
    const { p } = seededDated();
    const a = sent(p.enqueue(east(), D0), 'step');
    const b = sent(p.enqueue({ Face: 'North' }, D0), 'turn');
    const c = sent(p.enqueue(jump(), D0), 'jump');
    return { p, seqs: [a.seq, b.seq, c.seq], epoch: a.epoch };
  }

  // Every input sent above the ack is listed, in send order.
  it('lists every input sent above ack 0 in send order [wr261204-m.1]', () => {
    const { p, seqs } = threeSent();
    expect(seqs).toEqual([1, 2, 3]);
    expect(p.unackedInputs(0)).toEqual([{ Step: 'East' }, { Face: 'North' }, 'Jump']);
  });

  // Only inputs whose seq is above the asked ack are listed.
  it('lists only the inputs sent above the asked ack [wr261204-m.1]', () => {
    const { p } = threeSent();
    expect(p.unackedInputs(1)).toEqual([{ Face: 'North' }, 'Jump']);
    expect(p.unackedInputs(2)).toEqual(['Jump']);
    expect(p.unackedInputs(3)).toEqual([]);
    expect(p.unackedInputs(4)).toEqual([]);
  });

  // A reconcile that acks seq 2 removes the first two even when asked from 0.
  it('leaves out the inputs a reconcile acknowledged [wr261204-m.1]', () => {
    const { p } = threeSent();
    p.reconcile(baseline(6, 5, D0 + 200), 2, D0 + 350);
    expect(p.unackedInputs(0)).toEqual(['Jump']);
  });

  // A rejected input is gone; its neighbours stay in order.
  it('leaves out an input dropped as rejected [wr261204-m.1]', () => {
    const { p, seqs, epoch } = threeSent();
    expect(p.dropRejected(seqs[1] ?? -1, epoch)).toBe(true);
    expect(p.unackedInputs(0)).toEqual([{ Step: 'East' }, 'Jump']);
  });

  // Nothing sent, nothing listed.
  it('is empty before any send [wr261204-m.1]', () => {
    const { p } = seededDated();
    expect(p.unackedInputs(0)).toEqual([]);
  });

  // A declined send adds nothing beside the inputs that went.
  it('adds nothing for a declined send [wr261204-m.1]', () => {
    const { p } = seededDated();
    sent(p.enqueue(east(), D0), '1st');
    sent(p.enqueue(east(), D0), '2nd');
    sent(p.enqueue(east(), D0), '3rd');
    expect(p.enqueue(north(), D0), 'PRECONDITION: the fourth is too early').toBeUndefined();
    expect(p.unackedInputs(0)).toEqual([{ Step: 'East' }, { Step: 'East' }, { Step: 'East' }]);
  });
});

describe('the removed ack-paced sender', () => {
  // The module exports the dated predictor and no ack-paced Predictor.
  it('prediction/predictor exports DatedPredictor and no Predictor [wr261204-z.3]', () => {
    expect(typeof predictorModule.DatedPredictor).toBe('function');
    expect(Object.keys(predictorModule)).not.toContain('Predictor');
  });
});
