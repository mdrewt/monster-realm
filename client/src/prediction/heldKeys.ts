// heldKeys.ts — tiny pure held-direction tracking for the integrated loop (M8.6c),
// plus the hold-commit tap/hold discrimination: a stack-top dir is only
// eligible for CONTINUATION once it has been physically held for the commit threshold,
// which is what closes the r2 "one tap moves 2 tiles" defect. The keydown's FIRST input
// stays ungated — the threshold gates CONTINUATION only (the frame loop's held step in
// shell/movement.ts), never the press.
//
// Extracted so the held-key fallback is unit-testable — the shell is the thin wiring.
// No DOM, no clock: both times (press stamp and decision instant) are injected parameters.
import type { WasmDirection } from '../convert/convert';

/** One captured held entry (dir + its ORIGINAL press stamp). Not exported: callers
 *  hold snapshots opaquely and hand them back verbatim. */
interface HeldEntry {
  readonly dir: WasmDirection;
  readonly pressedAtMs: number;
}

/** Opaque capture of the held stack for the warp-arm preserve. */
export type HeldSnapshot = readonly HeldEntry[];

/**
 * The hold-commit threshold (ms): a held dir earns the frame loop's held step only after
 * being down this long. Squeezed from BOTH sides:
 *
 * CEILING — `X < STEP_MS(200)`: the frame loop sends a walk's second step on the frame the
 * press's own predicted slide ends (`heldStepMayGo` in shell/movement.ts), and only for a
 * committed dir. A commit later than that frame leaves the avatar standing between the
 * first slide and the second = visible stutter on every deliberate walk start.
 *
 * FLOOR — `>= 140`: tap coverage. maxSafeTap(X)=X measured across every
 * (fps × tickPhase × scenario) cell, and human taps run 50–150ms, so dropping below
 * 140 re-opens the r2 double-move on the longest ordinary taps.
 */
export const HOLD_COMMIT_MS = 150;

/**
 * Tracks currently-held movement directions as a most-recently-pressed stack so a
 * two-key hold falls back to the still-held key on release.
 * Each entry carries its own press stamp — INSIDE the stack entry, never a parallel
 * map — so release()/clear() evict the stamp by construction (a surviving
 * stale stamp is exactly the re-tap double-move mutant).
 */
export class HeldDirections {
  // Ordered array, last element = most-recently-pressed still-held dir. Bounded
  // domain (≤4 dirs), so the `some`/`filter` scans are O(1) in practice.
  #stack: HeldEntry[] = [];

  readonly #holdCommitMs: number;

  constructor(holdCommitMs: number = HOLD_COMMIT_MS) {
    this.#holdCommitMs = holdCommitMs;
  }

  /** Register `dir` as held + make it the active (most-recent), stamped `nowMs`. A
   *  press of an already-held dir is a no-op (no duplicate, no re-stamp — the FIRST
   *  stamp governs, so an OS key-repeat can never restart the commit window). [In real
   *  input this can't double-fire because the keydown e.repeat guard filters OS
   *  repeats — but keep it idempotent.] */
  press(dir: WasmDirection, nowMs: number): void {
    if (!this.isHeld(dir)) this.#stack.push({ dir, pressedAtMs: nowMs });
  }

  /** True iff `dir` is currently held via ANY key code — membership, NOT stack-top:
   *  a dir buried under a newer press is still held, so its second key code must not re-emit. */
  isHeld(dir: WasmDirection): boolean {
    return this.#stack.some((e) => e.dir === dir);
  }

  /** Remove `dir` from the held set (no-op if not held). Evicts its stamp with it. */
  release(dir: WasmDirection): void {
    this.#stack = this.#stack.filter((e) => e.dir !== dir);
  }

  /** Remove all held dirs — and all stamps (blur / reconnect). */
  clear(): void {
    this.#stack = [];
  }

  /** Capture the held stack (order + ORIGINAL press stamps) as entry COPIES — a
   *  snapshot never aliases the live stack, so later mutations can't drain it
   * */
  snapshot(): HeldSnapshot {
    return this.#stack.map((e) => ({ ...e }));
  }

  /** REPLACE the held stack with copies of `snap`'s entries — order and original
   *  stamps preserved, never re-stamped (a restore re-stamp would turn every zone
   *  warp into a fresh commit-window halt). Replace (not merge)
   *  is safe: capture and restore run in one synchronous block, so no key event can
   *  interleave — and merge would admit duplicate dirs. */
  restore(snap: HeldSnapshot): void {
    this.#stack = snap.map((e) => ({ ...e }));
  }

  /** The most-recently-pressed STILL-HELD dir, or undefined if none held. */
  active(): WasmDirection | undefined {
    return this.#stack[this.#stack.length - 1]?.dir;
  }

  /** The active (stack-top) dir iff it has been held for at least the commit
   *  threshold at `nowMs` (>= semantics), else undefined. The press timestamp is
   *  never INTERPRETED by a caller — callers learn committed-or-not; it leaves the
   *  class only inside an opaque snapshot() capture handed back verbatim. */
  committedActive(nowMs: number): WasmDirection | undefined {
    const top = this.#stack[this.#stack.length - 1];
    if (top === undefined) return undefined;
    return nowMs - top.pressedAtMs >= this.#holdCommitMs ? top.dir : undefined;
  }
}
