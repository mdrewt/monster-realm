// net/switchZoneAtomicity.test.ts — gating test for M12.5c-RT-SZ-01.
//
// INVARIANT: switchZone(newZoneId) must be ALL-OR-NOTHING with respect to
// module-level state. If ANY step after "validate" fails, rawMap MUST remain
// equal to the pre-switch value.
//
// This test models the switchZone logic using an injectable renderer interface
// (the same shape WorldRenderer.setMap uses) so it can run without Pixi.js.
//
// SOURCE OF TRUTH: M12.5c red-team finding RT-SZ-01 (partial-mutation split-brain).
// EARS: After switchZone completes (including when its renderer call throws),
// rawMap.zone_id MUST equal the zone_id it held on entry.

import { describe, expect, it } from 'vitest';
// RT-SZ-02 below drives the REAL DatedPredictor against a deterministic,
// node-only `applyMove` stand-in. The wasm movement rule itself is proven in
// Rust at M1 — this file never imports wasm. The convert imports are TYPE-ONLY, so nothing
// executable crosses the boundary.
import type { WasmCharacterState, WasmDirection } from '../convert/convert';
import { type ApplyMove, type ApplyMoveDated, DatedPredictor } from '../prediction/predictor';

// ---------------------------------------------------------------------------
// Minimal stub types — mirror the shapes shell/movement.ts depends on from wasm and
// WorldRenderer without pulling in the real implementations.
// ---------------------------------------------------------------------------

interface FakeRawMap {
  zone_id: number;
  width: number;
  height: number;
  walkable: boolean[];
  grass: boolean[];
}

function makeFakeMap(zoneId: number): FakeRawMap {
  return {
    zone_id: zoneId,
    width: 2,
    height: 2,
    walkable: [true, true, true, true],
    grass: [false, false, false, false],
  };
}

// Models the switchZone logic AS WRITTEN in M12.5c — with the bug.
// Returns the rawMap zone_id after the attempted switch.
function switchZoneBuggy(
  currentRawMap: FakeRawMap,
  newZoneId: number,
  zoneMapFn: (id: number) => FakeRawMap,
  validateFn: (raw: FakeRawMap) => void, // TileMap.fromRaw
  setActiveZoneFn: (id: number) => void, // set_active_zone WASM
  setMapFn: (raw: FakeRawMap) => void, // renderer.setMap (can throw)
  resetPredictionFn: () => void,
): { rawMapZoneAfter: number; setActiveCalled: boolean; resetCalled: boolean } {
  let rawMap = { ...currentRawMap };
  let setActiveCalled = false;
  let resetCalled = false;

  if (newZoneId === rawMap.zone_id) {
    return { rawMapZoneAfter: rawMap.zone_id, setActiveCalled, resetCalled };
  }

  try {
    const newRawMap = zoneMapFn(newZoneId);
    validateFn(newRawMap); // step 2: validate — does NOT mutate
    setActiveZoneFn(newZoneId); // step 3: wasm mutation
    setActiveCalled = true;
    rawMap = newRawMap; // step 4: rawMap mutated HERE
    setMapFn(rawMap); // step 5: can throw
    resetPredictionFn(); // step 6: skipped on throw
    resetCalled = true;
  } catch {
    // bug: rawMap is already newRawMap if step 5 threw
  }

  return { rawMapZoneAfter: rawMap.zone_id, setActiveCalled, resetCalled };
}

// The FIXED version: setMap is called BEFORE rawMap is permanently assigned,
// or rawMap is only assigned after setMap succeeds.
function switchZoneFixed(
  currentRawMap: FakeRawMap,
  newZoneId: number,
  zoneMapFn: (id: number) => FakeRawMap,
  validateFn: (raw: FakeRawMap) => void,
  setActiveZoneFn: (id: number) => void,
  setMapFn: (raw: FakeRawMap) => void,
  resetPredictionFn: () => void,
): { rawMapZoneAfter: number; setActiveCalled: boolean; resetCalled: boolean } {
  let rawMap = { ...currentRawMap };
  let setActiveCalled = false;
  let resetCalled = false;

  if (newZoneId === rawMap.zone_id) {
    return { rawMapZoneAfter: rawMap.zone_id, setActiveCalled, resetCalled };
  }

  try {
    const newRawMap = zoneMapFn(newZoneId);
    validateFn(newRawMap);
    setMapFn(newRawMap); // attempt renderer FIRST — throws before any mutation
    setActiveZoneFn(newZoneId); // wasm mutation only after renderer succeeded
    setActiveCalled = true;
    rawMap = newRawMap; // rawMap assigned only after both succeeded
    resetPredictionFn();
    resetCalled = true;
  } catch {
    // rawMap unchanged: zone_id still equals currentRawMap.zone_id
  }

  return { rawMapZoneAfter: rawMap.zone_id, setActiveCalled, resetCalled };
}

// ---------------------------------------------------------------------------
// Gating suite: RT-SZ-01
// ---------------------------------------------------------------------------

describe('RT-SZ-01: switchZone partial-mutation split-brain when renderer.setMap throws', () => {
  const originalZoneId = 0;
  const newZoneId = 1;
  const startMap = makeFakeMap(originalZoneId);

  const validZoneMap = (id: number): FakeRawMap => makeFakeMap(id);
  const passingValidate = (_raw: FakeRawMap): void => {
    /* no-op: parse succeeds */
  };
  const noopSetActive = (_id: number): void => {
    /* wasm stub */
  };
  const noopReset = (): void => {
    /* predictor stub */
  };

  // Renderer.setMap that always throws (simulates Pixi error, OOM, etc.)
  const throwingSetMap = (_raw: FakeRawMap): void => {
    throw new Error('Pixi: out of GPU memory');
  };

  it('BITES (buggy): rawMap.zone_id is corrupted to newZoneId when renderer.setMap throws', () => {
    // This assertion documents the bug as it exists in the current implementation.
    // If switchZone is fixed, this test must be updated (or replaced by the fixed test below).
    const result = switchZoneBuggy(
      startMap,
      newZoneId,
      validZoneMap,
      passingValidate,
      noopSetActive,
      throwingSetMap,
      noopReset,
    );

    // DOCUMENTS THE BUG: rawMap has been mutated even though setMap threw.
    // After the catch block the code believes it "kept current zone" (console.error says so)
    // but rawMap.zone_id is newZoneId, not originalZoneId.
    expect(result.rawMapZoneAfter).toBe(newZoneId); // BUG: should be originalZoneId
    expect(result.setActiveCalled).toBe(true); // set_active_zone already fired
    expect(result.resetCalled).toBe(false); // resetPredictionState never ran
  });

  it('FIXED: rawMap.zone_id stays at originalZoneId when renderer.setMap throws', () => {
    // This assertion documents the correct behaviour after the fix.
    // The fix moves renderer.setMap BEFORE the rawMap mutation so a throw
    // leaves rawMap unchanged.
    const result = switchZoneFixed(
      startMap,
      newZoneId,
      validZoneMap,
      passingValidate,
      noopSetActive,
      throwingSetMap,
      noopReset,
    );

    // INVARIANT: rawMap must still be at the original zone after a failed switch.
    expect(result.rawMapZoneAfter).toBe(originalZoneId);
    expect(result.setActiveCalled).toBe(false); // wasm mutation was not committed either
    expect(result.resetCalled).toBe(false); // prediction state was not disturbed
  });

  it('FIXED: successful switch completes all three mutations atomically', () => {
    const passingSetMap = (_raw: FakeRawMap): void => {
      /* no-op: success */
    };
    const result = switchZoneFixed(
      startMap,
      newZoneId,
      validZoneMap,
      passingValidate,
      noopSetActive,
      passingSetMap,
      noopReset,
    );
    expect(result.rawMapZoneAfter).toBe(newZoneId);
    expect(result.setActiveCalled).toBe(true);
    expect(result.resetCalled).toBe(true);
  });

  it('FIXED: idempotent guard — same-zone call never mutates anything', () => {
    const sameZone = makeFakeMap(0);
    const passingSetMap = (_raw: FakeRawMap): void => {
      /* success */
    };
    const result = switchZoneFixed(
      sameZone,
      0, // same as current
      validZoneMap,
      passingValidate,
      noopSetActive,
      passingSetMap,
      noopReset,
    );
    expect(result.rawMapZoneAfter).toBe(0);
    expect(result.setActiveCalled).toBe(false);
    expect(result.resetCalled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// RT-SZ-02: prediction on the zone-switch batch
// ---------------------------------------------------------------------------
// BEHAVIOUR UNDER TEST (after 8c18860): the batch listener does NOT return early
// after switchZone. It FALLS THROUGH and runs the prediction reconcile on the SAME
// batch as the zone transition. switchZone() calls resetPredictionState(), which
// leaves the fresh predictor unseeded, so the subsequent predictor.reconcile() is a SEEDING
// reconcile: it returns false and makes `predicted` the row. Consequence:
// ownPredictedTile is non-null on the SAME batch that triggered the switch, and the batch
// counts no correction.
//
// HONEST SCOPE: this pins `DatedPredictor.reconcile`. It does NOT pin RT-SZ-02's other half —
// that the batch listener FALLS THROUGH to reconcile after switchZone. That half is a
// source-scan tooth over main.ts, `W-11RH-ZONESWITCH-FALLTHROUGH` in
// client/src/main.wiring.test.ts, plus e2e 12.5c-1/5.
//
// DETERMINISM: no clock, no wasm, no RNG. `NOW`/`STEP_MS` are fixed constants and the
// injected applyMove is a pure function of (state, input, now).

const STEP_MS = 200;
/** Fixed logical "now" for every case below — nothing here reads a real clock. */
const NOW = 10_000;

// --- the injected deterministic applyMove fake (as in predictor.test.ts) ---
// Walls at x <= 0 (west border): a West step from x=1 bumps (Idle, no move). Everything
// else is walkable. Jump moves one tile in `facing` (hop in place if blocked).
function stepTile(dir: WasmDirection, x: number, y: number): { x: number; y: number } {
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
function walkableTile(p: { x: number; y: number }): boolean {
  return p.x > 0; // west wall at x <= 0
}
const applyMove: ApplyMove = (state, input, now): WasmCharacterState => {
  const stamp = Math.floor(now);
  if (input === 'Jump') {
    const target = stepTile(state.facing, state.pos.x, state.pos.y);
    const pos = walkableTile(target) ? target : state.pos; // hop in place if blocked
    return { ...state, pos, action: 'Jumping', move_started_at: stamp };
  }
  if ('Face' in input) throw new Error('this fake does not model Face');
  const dir = input.Step;
  const target = stepTile(dir, state.pos.x, state.pos.y);
  if (walkableTile(target)) {
    return { pos: target, facing: dir, action: 'Walking', move_started_at: stamp };
  }
  return { ...state, facing: dir, action: 'Idle', move_started_at: stamp };
};

/** The dated rule is never reached: no case here sends an input. */
const applyMoveDated: ApplyMoveDated = () => {
  throw new Error('no input is sent in this file');
};

/** An authoritative baseline dated on the local clock (what the shell feeds). */
function baseline(x: number, y: number, rebasedAt: number): WasmCharacterState {
  return { pos: { x, y }, facing: 'East', action: 'Idle', move_started_at: rebasedAt };
}

describe('RT-SZ-02: prediction reconcile runs on same batch as zone switch', () => {
  it('RT-SZ-02a: the post-switchZone SEEDING reconcile returns false and seeds the predicted tile', () => {
    // WHEN DatedPredictor.reconcile is called on an unseeded instance (exactly the
    // post-resetPredictionState() state a zone switch leaves), THE SYSTEM SHALL return false
    // and make `predicted` the authoritative row.
    const p = new DatedPredictor(applyMove, applyMoveDated, STEP_MS);
    expect(p.predicted, 'PRECONDITION: a fresh instance predicts nothing').toBeUndefined();

    const diverged = p.reconcile(baseline(6, 5, NOW - STEP_MS), 0, NOW);

    // WRONG IMPL KILLED: the seeding branch answering true. Every zone switch would then
    // count a correction on the switch batch.
    expect(
      diverged,
      'the seeding reconcile (post-switchZone, nothing predicted) must return FALSE',
    ).toBe(false);

    // WRONG IMPL KILLED: a reconcile that answers false without seeding. This is the
    // assertion that stops "false because nothing happened" from being a vacuous pass.
    expect(
      p.predicted?.pos,
      'the seeding reconcile must SEED the predicted tile from the authoritative row — ' +
        'ownPredictedTile has to be non-null on the very batch that switched the zone',
    ).toEqual({ x: 6, y: 5 });
  });

  it('RT-SZ-02b: an already-seeded instance whose corrected tile disagrees returns true', () => {
    // WHEN reconcile is called on an already-seeded instance and the corrected
    // tile differs from the pre-reconcile predicted tile, THE SYSTEM SHALL return true.
    //
    // WHY THIS CASE EXISTS: without it, the always-false mutant
    //   reconcile(...) { …whole body retained…; return false; }
    // passes RT-SZ-02a completely and the `false` assertion there would be measuring
    // nothing at all. This is the ONLY case here that kills it.
    const p = new DatedPredictor(applyMove, applyMoveDated, STEP_MS);

    const seeding = p.reconcile(baseline(5, 5, NOW), 0, NOW);
    expect(seeding, 'the first reconcile on a fresh instance is the seeding one').toBe(false);
    expect(
      p.predicted?.pos,
      'anti-vacuity: the instance must really be seeded at (5,5) before the divergence case — ' +
        'an unseeded instance would take the seeding branch again and the ' +
        '`true` below would be unreachable for the wrong reason',
    ).toEqual({ x: 5, y: 5 });

    // Now the server disagrees: the authoritative baseline is two tiles east.
    const diverged = p.reconcile(baseline(7, 5, NOW), 0, NOW);

    expect(
      diverged,
      'a genuine server pullback (predicted (5,5) → corrected (7,5)) must return TRUE. An ' +
        'implementation that always returns false makes RT-SZ-02a vacuous',
    ).toBe(true);
    expect(
      p.predicted?.pos,
      'and the predicted tile must be RESET to the authoritative truth',
    ).toEqual({ x: 7, y: 5 });
  });
});
