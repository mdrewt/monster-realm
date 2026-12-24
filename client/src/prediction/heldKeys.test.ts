// prediction/heldKeys.test.ts — HeldDirections
//
// This suite is pure / node-only. No real timers. The ONE wasm touch is U-H8, which
// reads the server cadence (game-core STEP_MS) from the built client-wasm binary's
// `step_ms()` export instead of a literal — see wasmStepMs below.
// All tests follow the block-body arrow rule for fast-check (see project standards):
// `fc.property(arb, (x) => { expect(…).toEqual(…); })` — never expression-body.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { WasmDirection } from '../convert/convert';
import { HeldDirections, HOLD_COMMIT_MS } from './heldKeys';

const WASM_BIN = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../client-wasm/pkg/client_wasm_bg.wasm',
);

/**
 * game-core's STEP_MS, read from the BUILT client-wasm binary's `step_ms()` export
 * (the value main.ts feeds the whole client). The wasm-bindgen JS glue is not
 * importable under node vitest, so the raw module is instantiated with
 * every import stubbed to throw — `step_ms` is a constant and calls none of them.
 * Works for both the bundler and nodejs pkg targets (same `_bg.wasm` exports).
 * A missing pkg FAILS (run `just wasm`), never skips.
 */
function wasmStepMs(): number {
  let bytes: Buffer<ArrayBuffer>;
  try {
    bytes = readFileSync(WASM_BIN);
  } catch (err) {
    throw new Error(`U-H8 needs the built wasm pkg at ${WASM_BIN} — run \`just wasm\` (${err})`);
  }
  const mod = new WebAssembly.Module(bytes);
  const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {};
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (imp.kind !== 'function') throw new Error(`unexpected wasm import kind ${imp.kind}`);
    imports[imp.module] ??= {};
    imports[imp.module][imp.name] = () => {
      throw new Error(`wasm import ${imp.module}.${imp.name} called while reading step_ms`);
    };
  }
  const { exports } = new WebAssembly.Instance(mod, imports);
  const stepMs = exports.step_ms;
  if (typeof stepMs !== 'function') throw new Error('client-wasm exports no step_ms()');
  return (stepMs() as number) >>> 0;
}

// ================================================================================
// 1. HeldDirections — multi-key tracking with most-recently-pressed priority
// ================================================================================

describe('HeldDirections: single key press/release', () => {
  it('press(N) → active() === "North"', () => {
    // Kills: an impl that leaves active() undefined after a press, or returns the
    // wrong direction.
    const held = new HeldDirections();
    held.press('North', 0);
    expect(held.active()).toBe('North');
  });

  it('pressing a dir twice → active() unchanged AND a single release clears it', () => {
    // Kills: an impl that stores duplicates: if press(N) twice pushes N twice,
    // then one release(N) would leave N still "held" → active() !== undefined.
    // The no-dup invariant: pressing an already-held dir is a no-op.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('North', 0); // duplicate press — must be ignored
    expect(held.active()).toBe('North');
    held.release('North');
    expect(held.active()).toBeUndefined(); // one release clears it (no dup stored)
  });

  it('release of a non-held dir is a harmless no-op', () => {
    // Kills: an impl that throws or corrupts state on release of an un-held dir.
    const held = new HeldDirections();
    expect(() => held.release('East')).not.toThrow();
    held.press('North', 0);
    held.release('East'); // East was never pressed
    expect(held.active()).toBe('North'); // North unaffected
  });

  it('clear() removes all dirs → active() === undefined', () => {
    // Kills: an impl that forgets to clear the stack or the set.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('East', 0);
    held.clear();
    expect(held.active()).toBeUndefined();
  });
});

describe('HeldDirections: two-key fallback (the critical stack regression)', () => {
  it('press(N), press(S) → active() === "South" (most-recently-pressed)', () => {
    // Kills: an impl that returns the first-pressed key rather than the last.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('South', 0);
    expect(held.active()).toBe('South');
  });

  it('press(N), press(S), release(S) → active() === "North" (fallback to previous)', () => {
    // THIS IS THE CRITICAL ANTI-SCALAR-REGRESSION TEST.
    // Kills: a scalar `heldDir` impl that just writes the last pressed key and clears on
    // release — it would lose 'North' when 'South' was released, returning undefined.
    // A correct stack/set impl falls back to the previously held key.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('South', 0);
    held.release('South');
    expect(held.active()).toBe('North'); // must NOT be undefined
  });

  it('press(N), press(E), release(N) → active() === "East" (the non-released key wins)', () => {
    // Kills: an impl that clears on any release, or tracks only one key.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('East', 0);
    held.release('North');
    expect(held.active()).toBe('East');
  });

  it('press(N), press(S), press(E) → active() === "East"; release(E) → active() === "South"', () => {
    // Kills: a 2-slot impl that drops the oldest key when a 3rd is pressed.
    // After pressing 3, releasing the most-recent falls back to the 2nd.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('South', 0);
    held.press('East', 0);
    expect(held.active()).toBe('East');
    held.release('East');
    expect(held.active()).toBe('South'); // falls back to the previously held key
  });

  it('press(N), press(S), release(N) → active() remains "South" (still held)', () => {
    // Kills: an impl that uses a stack where releasing a non-top element corrupts the
    // stack order, causing the wrong key to become active.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('South', 0);
    held.release('North'); // release a non-active key
    expect(held.active()).toBe('South'); // South is still the most-recently-pressed held key
  });

  it('all four dirs pressed then released in LIFO order → active() tracks correctly', () => {
    // Kills: an impl with off-by-one in stack traversal.
    const held = new HeldDirections();
    held.press('North', 0);
    held.press('South', 0);
    held.press('East', 0);
    held.press('West', 0);
    expect(held.active()).toBe('West');
    held.release('West');
    expect(held.active()).toBe('East');
    held.release('East');
    expect(held.active()).toBe('South');
    held.release('South');
    expect(held.active()).toBe('North');
    held.release('North');
    expect(held.active()).toBeUndefined();
  });
});

describe('HeldDirections: fast-check property — active() is the most-recent still-held dir', () => {
  it('after any sequence of press/release ops, active() is the most-recently-pressed still-held dir', () => {
    // Kills: any impl that violates MRU ordering or drops a key early.
    const dirArb = fc.constantFrom<WasmDirection>('North', 'South', 'East', 'West');
    type Op =
      | { kind: 'press'; dir: WasmDirection }
      | { kind: 'release'; dir: WasmDirection }
      | { kind: 'clear' };
    const opArb: fc.Arbitrary<Op> = fc.oneof(
      dirArb.map((dir): Op => ({ kind: 'press', dir })),
      dirArb.map((dir): Op => ({ kind: 'release', dir })),
      fc.constant<Op>({ kind: 'clear' }),
    );
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        const held = new HeldDirections();
        // Track a reference model in-test: ordered array of held dirs (last = most recent)
        // using a simple ordered-insert de-dup model.
        const model: WasmDirection[] = [];
        for (const op of ops) {
          if (op.kind === 'press') {
            held.press(op.dir, 0);
            // no-dup: if already present, do nothing; else push to end (most recent)
            if (!model.includes(op.dir)) model.push(op.dir);
          } else if (op.kind === 'release') {
            held.release(op.dir);
            const idx = model.lastIndexOf(op.dir);
            if (idx !== -1) model.splice(idx, 1);
          } else {
            held.clear();
            model.length = 0;
          }
        }
        // expected active: last element in model (most recently pressed still held)
        const expected = model.length > 0 ? model[model.length - 1] : undefined;
        expect(held.active()).toBe(expected);
      }),
    );
  });
});

// ================================================================================
// 2. committedActive — the HOLD-COMMIT threshold that separates a TAP from a
//    deliberate WALK.
//
// SOURCE OF TRUTH: the movement-investigation spec. `committedActive(nowMs)` returns
// the ACTIVE (stack-top) dir iff `nowMs - top.pressedAtMs >= holdCommitMs`, else
// undefined. `active()` keeps its old, ungated meaning (nothing reads it in main.ts
// after this slice — W-MVI-COMMITTED-WIRED pins that).
//
// THE DESIGN CONSTRAINT THESE TEETH ENCODE: the press timestamp lives INSIDE the stack
// entry, so `release`/`clear` evict it BY CONSTRUCTION. A parallel `Map<dir, pressedAt>`
// is the mutant family this section exists to kill (a red-team PoC of one that forgets
// to evict on release double-moves on a same-direction re-tap; U-H7 is its precise
// killer).
// ================================================================================

describe('[mvi] HeldDirections.committedActive: the hold-commit threshold', () => {
  it('U-H1 BITES: boundary table {0, X-1, X, X+1} → {undefined, undefined, dir, dir} (>= semantics)', () => {
    // Kills: `>` instead of `>=` (the X row would be undefined); an off-by-one that
    // commits at X-1; and any impl that commits the instant a key goes down (which is
    // exactly today's `active()` behaviour and the r2 defect).
    const X = 150;
    const held = new HeldDirections(X);
    held.press('East', 1000);
    expect(held.committedActive(1000)).toBeUndefined(); // 0ms held
    expect(held.committedActive(1000 + X - 1)).toBeUndefined(); // X-1 ms held
    expect(held.committedActive(1000 + X)).toBe('East'); // X ms held — COMMITTED
    expect(held.committedActive(1000 + X + 1)).toBe('East'); // X+1 ms held

    // The SAME table against the ARGLESS constructor + the exported default, so a
    // default that silently disagrees with HOLD_COMMIT_MS cannot hide behind the
    // explicit-threshold rows above.
    const dflt = new HeldDirections();
    dflt.press('North', 5000);
    expect(dflt.committedActive(5000)).toBeUndefined();
    expect(dflt.committedActive(5000 + HOLD_COMMIT_MS - 1)).toBeUndefined();
    expect(dflt.committedActive(5000 + HOLD_COMMIT_MS)).toBe('North');
    expect(dflt.committedActive(5000 + HOLD_COMMIT_MS + 1)).toBe('North');
  });

  it('U-H2: nothing held → committedActive() is undefined at any time', () => {
    // Kills: an impl that returns a stale last-pressed dir when the stack is empty —
    // the "stuck walking after keyup" regression the M8.6c stack was built to prevent.
    const held = new HeldDirections(150);
    expect(held.committedActive(0)).toBeUndefined();
    expect(held.committedActive(1_000_000)).toBeUndefined();
    held.press('East', 0);
    held.release('East');
    expect(held.committedActive(1_000_000)).toBeUndefined(); // released, however long ago
  });

  it('U-H3 BITES: a duplicate press does NOT refresh the stamp — the FIRST press governs', () => {
    // Kills: `press` implemented as an unconditional `set` (map) or as
    // remove-then-push (stack) — an OS key-repeat or a re-entrant keydown would then
    // restart the commit window on every repeat tick and a held key would NEVER commit,
    // silently killing continuous movement. shell/input.ts filters `e.repeat`, but the unit
    // must be idempotent on its own (the existing no-dup tooth above is the `active()`
    // half of the same invariant).
    const held = new HeldDirections(150);
    held.press('East', 0);
    held.press('East', 100); // duplicate press of an already-held dir
    expect(held.committedActive(150)).toBe('East'); // FIRST stamp (0) governs → committed
    expect(held.committedActive(149)).toBeUndefined(); // …and not one ms earlier
  });

  it('U-H4 BITES: two-key fallback keeps the older key ORIGINAL stamp (no fresh window on release)', () => {
    // THE precise killer for the `activeSince`-scalar mutant family: an impl that stamps
    // "when the active dir last changed" restarts A's window at the moment B is released,
    // so a long-held A would have to be re-earned for another 150ms — a visible stutter
    // mid-walk every time the player brushes a second arrow key. THIS is the
    // parameter-free kill.
    const held = new HeldDirections(150);
    held.press('North', 0); // A, committed long before B appears
    held.press('South', 1000); // B becomes active (its own window opens at 1150)
    held.release('South'); // …and B is released at t=1050, before it ever commits
    expect(held.active()).toBe('North'); // fallback (pre-existing semantics)
    // t=1060 is only 60ms after B was pressed, but A has been held for 1060ms: A's
    // ORIGINAL stamp (0) governs, so the walk resumes IMMEDIATELY, not 150ms later.
    expect(held.committedActive(1060)).toBe('North');
  });

  it('U-H5 BITES: a newly-pressed key does not inherit the older key commitment', () => {
    // Kills the "any held dir that has been held >= X" mis-binding (e.g. a scan over the
    // whole stack, or `#stack.find(e => now - e.pressedAtMs >= X)`): North has been held
    // for over a second and IS committed, but it is no longer the ACTIVE dir; East is
    // active and NOT yet committed. The correct answer is undefined — the player just
    // changed direction and no continuation may fire until East earns its own window.
    // The mis-binding would keep walking NORTH after the player turned east.
    const held = new HeldDirections(150);
    held.press('North', 0);
    held.press('East', 1000);
    expect(held.active()).toBe('East');
    expect(held.committedActive(1100)).toBeUndefined(); // East uncommitted; North not active
    expect(held.committedActive(1150)).toBe('East'); // East earns its OWN window
  });

  it('U-H6 BITES: clear() then press starts a FRESH window', () => {
    // Kills: a parallel stamp map that `clear()` forgets to empty. The shell calls
    // held.clear() on blur and on every overlay open/close and on reconnect
    // (shell/inputState.ts, shell/frames.ts, shell/movement.ts); a surviving stamp means the first key pressed
    // after an overlay closes would be INSTANTLY committed and could double-move.
    const held = new HeldDirections(150);
    held.press('East', 0);
    held.clear();
    held.press('East', 60);
    expect(held.committedActive(120)).toBeUndefined(); // 60ms into the FRESH window
    expect(held.committedActive(210)).toBe('East'); // 150ms into the FRESH window
  });

  it('U-H7 BITES: release-then-repress of the SAME dir starts a FRESH window (stale-stamp killer)', () => {
    // THE red-team mutant this tooth exists for: a parallel `Map<dir, pressedAtMs>` whose
    // `release` splices `#stack` but leaves the map entry behind. `active()` stays correct,
    // every legacy tooth stays green, and `committedActive` returns the dir IMMEDIATELY on
    // a re-tap of a direction the player walked in earlier — a guaranteed double-move on
    // the second tap. The fix keeps the stamp INSIDE the stack entry so eviction is
    // structural.
    const held = new HeldDirections(150);
    held.press('East', 0);
    expect(held.committedActive(500)).toBe('East'); // long-held: committed
    held.release('East');
    held.press('East', 600); // the re-tap
    expect(held.committedActive(650)).toBeUndefined(); // 50ms into the FRESH window
    expect(held.committedActive(750)).toBe('East'); // 150ms into the FRESH window
  });

  it('U-H8 BUDGET PIN: 140 <= HOLD_COMMIT_MS and HOLD_COMMIT_MS + 1000/30 + 1 < STEP_MS (wasm)', () => {
    // The threshold is squeezed from BOTH sides and neither bound is arbitrary:
    //
    // CEILING (< STEP_MS, 200 today): the frame loop sends a walk's second step on the frame the
    // first predicted slide ends, and only for a committed direction, so a commit later than
    // that frame leaves a deliberate walk standing between its first slide and its second. The
    // pin keeps a margin under STEP_MS: the threshold plus one frame at the slowest supported
    // refresh rate (1000/30 ≈ 33.3ms) plus a millisecond = 184.3ms.
    //
    // FLOOR (>= 140): a tap must be fully covered or the r2 defect survives. The sweep
    // measured taps up to 140ms as safe in EVERY (fps × tickPhase × scenario) cell, so
    // the threshold may never drop below that without re-opening the defect.
    //
    // Kills: any future "tuning" of HOLD_COMMIT_MS that silently breaks one of the two
    // constraints while every behavioural tooth still happens to pass on its own grid —
    // AND a game-core STEP_MS retune that leaves HOLD_COMMIT_MS behind: STEP_MS is read
    // from the built wasm's step_ms() export, never a literal.
    const stepMs = wasmStepMs();
    expect(stepMs, 'step_ms() must be a live cadence').toBeGreaterThan(0);
    expect(HOLD_COMMIT_MS + 1000 / 30 + 1).toBeLessThan(stepMs);
    expect(HOLD_COMMIT_MS).toBeGreaterThanOrEqual(140);
  });
});

// ================================================================================
// 4b. isHeld — MEMBERSHIP in the held set, deliberately NOT the
//     stack top.
//
// WHY IT EXISTS: KEY_DIR binds TWO key codes to each direction (ArrowRight AND KeyD →
// East). main.ts's keydown fired `step(dir)` unconditionally, so pressing the second
// code while the direction was already held via the first fired a SECOND ungated first
// step — a same-direction double-move. ADR-0148 disclosed it as residual 1b; ADR-0158
// named it (its residual 3) the SOLE remaining same-direction double-move path. The fix
// is `if (!held.isHeld(dir)) step(dir);` — a pure NOT-EMIT, nothing cancelled, no
// predictor state written.
//
// THE CONTRACT (ADR-0187 (a)): `isHeld(dir)` is `#stack.some(e => e.dir === dir)` — the
// SAME predicate `press()` already uses for its no-dup guard, so a mutation that breaks
// one breaks the other and also reds U-H3 above.
// ================================================================================

describe('[14r-e] HeldDirections.isHeld (ADR-0187): membership in the held set', () => {
  it('U-DK1: lifecycle — false when empty, true after press, false after release and after clear', () => {
    // Kills: a stub `isHeld() { return false; }` (the dedup never fires — the defect
    // survives untouched) and a stub `isHeld() { return true; }` (the FIRST press of a
    // direction would stop emitting at all, i.e. movement dies on the first keypress).
    // Also kills an isHeld that reads a parallel structure release()/clear() forgets to
    // evict: after a release the dir must be emittable again, which is exactly what
    // preserves the ADR-0148 F3 freeze-escape (release + re-press).
    const held = new HeldDirections();
    expect(held.isHeld('East')).toBe(false); // nothing held
    held.press('East', 1000);
    expect(held.isHeld('East')).toBe(true);
    expect(held.isHeld('West')).toBe(false); // a DIFFERENT dir is unaffected

    // A second, different dir must not evict the first from the held SET.
    held.press('North', 1010);
    expect(held.isHeld('East')).toBe(true);
    expect(held.isHeld('North')).toBe(true);

    held.release('East');
    expect(held.isHeld('East')).toBe(false);
    expect(held.isHeld('North')).toBe(true); // release is per-dir, not a wipe

    held.clear();
    expect(held.isHeld('North')).toBe(false);
    expect(held.isHeld('East')).toBe(false);
  });

  it('U-DK2 BITES: isHeld is MEMBERSHIP, not stack-top — East is held while North is active', () => {
    // ★ THE MUTANT THIS TOOTH EXISTS FOR: `isHeld(dir) { return this.active() === dir; }`.
    // It type-checks, it passes U-DK1 (which only ever has one dir on top when it asks),
    // and it is WRONG in the exact situation the fix is about: the player holds
    // ArrowRight (East), presses ArrowUp (North goes on TOP), then presses KeyD — the
    // second East code. A stack-top check answers "East is not held", the keydown emits,
    // and the double-move is back for anyone who plays with two hands.
    //
    // It is also the shape ADR-0187 rejects in "Alternatives considered", and it would
    // red the ADR-0158 whole-file `held.active(` === 0 tooth in main.wiring.test.ts.
    const held = new HeldDirections();
    held.press('East', 0);
    held.press('North', 10); // North is now the stack top / active dir
    expect(held.active()).toBe('North'); // precondition: East is NOT the active dir
    expect(held.isHeld('East')).toBe(true); // …and is nevertheless still HELD
    expect(held.isHeld('North')).toBe(true);
    expect(held.isHeld('South')).toBe(false); // never pressed — the negative control
  });

  it('U-DK3: isHeld is duration-INDEPENDENT — true immediately, while committedActive is still undefined', () => {
    // Kills: `isHeld` implemented on top of the hold-commit threshold (e.g.
    // `committedActive(now) === dir`, or any variant that takes a `nowMs`). Under that
    // shape the dedup would not engage until 150ms after the first code went down, so a
    // realistic two-code press (the two codes land within a few ms of each other) would
    // still double-move — the fix would look present and do nothing.
    // The two properties are ORTHOGONAL: `isHeld` answers "is this direction physically
    // down", `committedActive` answers "has the top dir earned a CONTINUATION". This
    // tooth pins that they disagree at t+0, which is where the dedup has to work.
    const held = new HeldDirections(150);
    held.press('East', 500);
    expect(held.isHeld('East')).toBe(true); // held at the very instant of the press
    expect(held.committedActive(500)).toBeUndefined(); // …but nowhere near committed
    expect(held.committedActive(649)).toBeUndefined(); // 149ms: still below the threshold
    expect(held.isHeld('East')).toBe(true); // membership never depended on the clock
    expect(held.committedActive(650)).toBe('East'); // the threshold does its own job
    expect(held.isHeld('East')).toBe(true);
  });
});

// ================================================================================
// 4c. snapshot / restore — the pure seam that lets the WARP arm's
//     prediction rebuild keep the player's held keys.
//
// THE DEFECT (ADR-0152 residual #4): `resetPredictionState()` calls `held.clear()`,
// and switchZone calls it on every zone change. The keydown handler ignores `e.repeat`,
// so a key that is PHYSICALLY still down is never re-registered — walking through a zone
// boundary mid-hold stops the player dead until release + re-press.
//
// THE CONTRACT (ADR-0192 Decision 1):
//   `snapshot()` returns an opaque, COPIED capture of the held stack (order + each
//   entry's ORIGINAL press stamp). `restore(snap)` REPLACES the stack with copies of
//   that capture. It never re-stamps and never merges.
// Both halves matter: preserving the ORIGINAL stamps is what makes a warp neither a free
// re-commit (a mid-tap hold must still earn its window from the original press) nor a
// fresh 150ms halt (an already-committed hold resumes on the first post-warp frame).
//
// ================================================================================

const ALL_DIRS: readonly WasmDirection[] = ['North', 'South', 'East', 'West'];

/** Everything an outside caller can learn about a HeldDirections, as plain data.
 *  `restore(snapshot())` must be the IDENTITY on this observation — that is the whole
 *  contract, and expressing it as one comparable value is what makes U-W8 a property
 *  rather than a hand-picked pair of assertions. */
interface HeldObservation {
  readonly active: WasmDirection | undefined;
  readonly held: readonly boolean[];
  readonly committed: readonly (WasmDirection | undefined)[];
}
function observeHeld(h: HeldDirections, probesMs: readonly number[]): HeldObservation {
  return {
    active: h.active(),
    held: ALL_DIRS.map((d) => h.isHeld(d)),
    committed: probesMs.map((t) => h.committedActive(t)),
  };
}

describe('[13r-f] HeldDirections.snapshot/restore (ADR-0192)', () => {
  it('U-W1: round-trip — a held dir survives clear() when it was captured first', () => {
    // Kills: the DEFECT ITSELF as a unit (no seam at all), and a `restore` that is a no-op
    // stub — after the rebuild the player is holding East and the tracker says nothing is
    // held, so no held step can ever be sent and movement halts at the boundary.
    const held = new HeldDirections();
    held.press('East', 1000);
    const snap = held.snapshot();
    held.clear(); // ← resetPredictionState()
    expect(held.active(), 'precondition: the rebuild really does empty the stack').toBeUndefined();
    held.restore(snap);
    expect(held.active()).toBe('East');
    expect(held.isHeld('East')).toBe(true);
  });

  it('U-W2 BITES: the ORIGINAL press stamp survives the capture — boundary table at ±1ms', () => {
    // ★ THE STAMP TOOTH. The press happens at t=1000 and the capture/restore happen
    // CONCEPTUALLY LATER (nonzero press→warp gap — AM6): if `restore` re-stamped entries to
    // "now", the commit window would restart and the player would suffer a fresh 150ms halt
    // at every boundary, which is the defect wearing a different hat (ADR-0192 Decision 3).
    // The two probes straddle the threshold measured from the ORIGINAL press, so:
    //   - a RE-STAMP to any later instant reds the `1000 + X` probe (still uncommitted), and
    //   - a stamp of 0 (or any earlier instant) reds the `1000 + X - 1` probe (committed too
    //     early — a free re-commit, i.e. the ADR-0158 double-move handed back).
    // Only the verbatim original stamp satisfies BOTH.
    const held = new HeldDirections();
    held.press('East', 1000);
    const snap = held.snapshot();
    held.clear();
    held.restore(snap);
    expect(held.committedActive(1000 + HOLD_COMMIT_MS - 1)).toBeUndefined();
    expect(held.committedActive(1000 + HOLD_COMMIT_MS)).toBe('East');
    // …and the un-restored control: the same instance re-pressed at the RESTORE instant
    // would commit only at 1050 + X. The two tables must disagree, or the tooth is blind.
    const restamped = new HeldDirections();
    restamped.press('East', 1050);
    expect(restamped.committedActive(1000 + HOLD_COMMIT_MS)).toBeUndefined();
  });

  it('U-W3 BITES: a MID-TAP hold stays uncommitted across the capture (no free re-commit)', () => {
    // ADR-0192 Decision 3, the other direction of U-W2: a key pressed 1ms before the warp
    // must NOT be instantly eligible for a continuation afterwards.
    // Kills: `restore` writing `pressedAtMs: 0` (or any sentinel), which makes every restored
    // entry read as "held since the epoch" — a guaranteed extra tile on every warp taken
    // during a tap, i.e. Drew's r2 double-move re-opened at the zone boundary.
    const held = new HeldDirections(150);
    held.press('East', 1000);
    const snap = held.snapshot();
    held.clear();
    held.restore(snap);
    expect(held.committedActive(1100)).toBeUndefined(); // 100ms after the ORIGINAL press
    expect(held.committedActive(1150)).toBe('East'); // …and committed exactly at 150ms
  });

  it('U-W4 BITES: stack ORDER survives, and the BURIED key keeps its own stamp', () => {
    // Kills: a `restore` that rebuilds the stack in reverse (active() would answer 'North'
    // — the player would walk the wrong way out of the boundary), and any impl that collapses
    // the per-entry stamps onto one shared value (the buried North's 1000 stamp is what makes
    // the post-release fallback resume IMMEDIATELY instead of stuttering a fresh window —
    // U-H4's invariant, now across a rebuild).
    const held = new HeldDirections(150);
    held.press('North', 1000); // buried
    held.press('East', 1010); // stack top
    const snap = held.snapshot();
    held.clear();
    held.restore(snap);
    expect(held.active()).toBe('East'); // ORDER: the top is still the top
    expect(held.isHeld('North')).toBe(true); // …and the buried key is still held
    held.release('East');
    expect(held.active()).toBe('North'); // fallback to the still-held key
    expect(held.committedActive(1149)).toBeUndefined(); // North's OWN stamp (1000) governs…
    expect(held.committedActive(1160)).toBe('North'); // …so it resumes on its own window
  });

  it('U-W5 BITES: snapshot is a COPY (not an alias) and restore REPLACES (not merges)', () => {
    // ★ AM6. The probe deliberately perturbs the LIVE instance with press()/release() AFTER
    // the capture — never with clear(), which REASSIGNS the internal array and would leave an
    // aliased snapshot untouched (a false negative that hides the bug).
    //
    // (i) Kills: `snapshot() { return this.#stack; }` (ADR-0192 rejected alternative #4) —
    //     the returned array is the live one, so the South press lands INSIDE the capture and
    //     comes back through restore. Also kills MERGE semantics (rejected alternative #5):
    //     a merge would keep South on top and the player would walk south out of the warp.
    const a = new HeldDirections(150);
    a.press('East', 1000);
    const snapA = a.snapshot();
    a.press('South', 2000); // perturb the LIVE stack after the capture
    a.restore(snapA);
    expect(a.isHeld('South')).toBe(false);
    expect(a.isHeld('East')).toBe(true);
    expect(a.active()).toBe('East');
    expect(a.committedActive(1150)).toBe('East'); // East's ORIGINAL 1000 stamp, still

    // (ii) The mirror image: a release AFTER the capture must not reach into the capture.
    //     Kills: an entry-level alias (`this.#stack.slice()` sharing entry OBJECTS is fine,
    //     but returning the live array means `release`'s filter rebuilds it) — restore would
    //     then bring back an EMPTY stack and the player would still be frozen.
    //     Restoring a released key is SAFE here by ADR-0192's synchrony argument: capture and
    //     restore run in one synchronous block, so no keyup can interleave in production.
    const b = new HeldDirections(150);
    b.press('East', 1000);
    const snapB = b.snapshot();
    b.release('East');
    expect(b.active(), 'precondition: the live release really did empty the stack').toBeUndefined();
    b.restore(snapB);
    expect(b.isHeld('East')).toBe(true);
    expect(b.committedActive(1150)).toBe('East');
  });

  it('U-W6 BITES: after restore, a release still evicts — and a re-press opens a FRESH window', () => {
    // The U-H7 stale-stamp killer, now across a rebuild. Kills: a `restore` that writes the
    // stamps into a PARALLEL map (or any structure `release` does not evict) — `active()`
    // stays correct, every other tooth here stays green, and the next re-tap of that
    // direction commits INSTANTLY: a guaranteed double-move on the first tap after a warp.
    const held = new HeldDirections(150);
    held.press('East', 1000);
    const snap = held.snapshot();
    held.clear();
    held.restore(snap);
    held.release('East');
    expect(held.active()).toBeUndefined(); // the restored entry is evictable, not sticky
    expect(held.committedActive(9999)).toBeUndefined();
    held.press('East', 3000); // the re-tap
    expect(held.committedActive(3149)).toBeUndefined(); // 149ms into the FRESH window
    expect(held.committedActive(3150)).toBe('East'); // 150ms into the FRESH window
  });

  it('U-W7 BITES: an EMPTY snapshot restored onto a NON-EMPTY stack wipes it; restore is idempotent', () => {
    // ★ AM6 — the empty-onto-EMPTY fixture is the known blind spot (a no-op `restore` passes
    // it), so the replace proof is done the only way that bites: onto a POPULATED instance.
    // Kills: merge semantics, and a `restore` that early-returns on an empty capture — either
    // one leaves the pre-rebuild keys latched. In production this is AC-5's "nothing held"
    // case: a warp with no key down must leave the tracker empty, not resurrect the last hold.
    const empty = new HeldDirections(150);
    const emptySnap = empty.snapshot();
    const held = new HeldDirections(150);
    held.press('East', 1000);
    held.press('North', 1010);
    expect(held.active(), 'precondition: the target instance is NOT empty').toBe('North');
    held.restore(emptySnap);
    expect(held.active()).toBeUndefined();
    for (const d of ALL_DIRS) {
      expect(held.isHeld(d), `restoring an EMPTY capture must leave ${d} unheld`).toBe(false);
    }
    expect(held.committedActive(999_999)).toBeUndefined();

    // IDEMPOTENCE: restoring the same capture twice is observationally one restore. Kills a
    // restore that APPENDS: the second call would double every entry, and then a single
    // release would leave a duplicate behind — the no-dup invariant the M8.6c stack exists
    // to hold (`press` of an already-held dir is a no-op for exactly this reason).
    const twice = new HeldDirections(150);
    twice.press('North', 1000);
    twice.press('East', 1010);
    const snap = twice.snapshot();
    twice.clear();
    twice.restore(snap);
    const afterOne = observeHeld(twice, [1010, 1149, 1160, 1500]);
    twice.restore(snap);
    expect(observeHeld(twice, [1010, 1149, 1160, 1500])).toEqual(afterOne);
    twice.release('East');
    expect(twice.isHeld('East'), 'ONE release must clear East — no duplicate entry survives').toBe(
      false,
    );
    expect(twice.active()).toBe('North');
  });

  it('U-W8 PROPERTY: restore(pre-taken snapshot) is observationally the pre-snapshot instance', () => {
    // The general statement of AC-1: for ANY reachable held state, capture → (arbitrary
    // perturbation) → clear → restore returns the instance to EXACTLY the observable state it
    // had at capture time — same active(), same isHeld() for all four dirs, same
    // committedActive() across a probe grid that straddles the threshold.
    //
    // Kills, in one shot, every shape the hand-written teeth above pin one at a time:
    // re-stamping, stamp-0, order reversal, merge, alias, partial copy, and any impl that is
    // only correct for a single held key. The perturbation phase (ops applied AFTER the
    // capture) is what makes the alias/merge kills hold in general rather than for one fixture.
    const dirArb = fc.constantFrom<WasmDirection>('North', 'South', 'East', 'West');
    type Op = { kind: 'press' | 'release'; dir: WasmDirection; dt: number };
    const opArb: fc.Arbitrary<Op> = fc.record({
      kind: fc.constantFrom<'press' | 'release'>('press', 'release'),
      dir: dirArb,
      dt: fc.integer({ min: 0, max: 300 }), // monotonic time: cumulative, never negative
    });
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 24 }),
        fc.array(opArb, { maxLength: 8 }),
        (ops, perturbation) => {
          const held = new HeldDirections();
          let t = 1000;
          for (const op of ops) {
            t += op.dt;
            if (op.kind === 'press') held.press(op.dir, t);
            else held.release(op.dir);
          }
          const probes = [t, t + HOLD_COMMIT_MS - 1, t + HOLD_COMMIT_MS, t + 400];
          const before = observeHeld(held, probes);

          const snap = held.snapshot();
          // Perturb the LIVE instance after the capture (aliasing / merge probe), then do
          // exactly what switchZone does: reset the tracker, then restore the capture.
          let pt = t;
          for (const op of perturbation) {
            pt += op.dt;
            if (op.kind === 'press') held.press(op.dir, pt);
            else held.release(op.dir);
          }
          held.clear();
          held.restore(snap);

          expect(observeHeld(held, probes)).toEqual(before);
        },
      ),
    );
  });
});
