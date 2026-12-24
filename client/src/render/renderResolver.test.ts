// render/renderResolver.test.ts — M8.6b acceptance suite (vitest, node-only).
//
// STEP_MS = 200 throughout. `now` is always injected (never calls performance.now).
//
// Proof-of-teeth: every critical assertion has an inline BAD-renderer
// model that kills a wrong implementation, making the assertion meaningful (not
// vacuous). Pattern mirrors slideClock.test.ts §"the test bites".

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { WasmCharacterState } from '../convert/convert';
import { ServerClock } from '../net/serverClock';
import type { StoredCharacter } from '../net/store';
import type { RemotePlayback } from '../shell/config';
import { CONTINUE_MAX_TILES, INTERP_FLAT_BUFFER_MS } from './config';
import { adaptiveInterpDelayMs, interpolateHistory } from './interpolation';
import { TileMap } from './map';
// Type-only: erased, so a missing module reds only the test that loads it.
import type { WatcherEvent, WatcherInput, WatcherRow, WatcherValues } from './remoteTimeline';
import {
  type RemoteBranch,
  type RemoteWhy,
  RenderResolver,
  type ResolveInput,
  remoteTimeline,
  walkableIn,
  warpIn,
  whyRemote,
} from './renderResolver';
// Standalone BITES fixture (§9 below) drives the pure SlideClock directly,
// alongside (not through) the RenderResolver, to prove the divergence-snap
// assertion is meaningful.
import { SlideClock } from './slideClock';

// ---------------------------------------------------------------------------
// Test-fixture helpers
// ---------------------------------------------------------------------------

const STEP_MS = 200;

/** Build a typed ResolveInput with safe defaults; callers override what they need.
 *  The explicit return type is the load-bearing use of the ResolveInput interface. */
function makeInput(overrides: Partial<ResolveInput>): ResolveInput {
  return {
    characters: [],
    ownEntityId: undefined,
    predicted: undefined,
    snapped: false,
    now: 0,
    ...overrides,
  };
}

/** Build a minimal StoredCharacter. The caller fills in what they need. */
function makeChar(
  entityId: bigint,
  latestTileX: number,
  latestTileY: number,
  latestReceivedAt: number,
  prevTileX?: number,
  prevTileY?: number,
  prevReceivedAt?: number,
): StoredCharacter {
  const latestSnap = {
    tileX: latestTileX,
    tileY: latestTileY,
    receivedAt: latestReceivedAt,
    writtenAtMs: 0,
    held: false,
  };
  const prevSnap =
    prevTileX !== undefined && prevReceivedAt !== undefined
      ? { tileX: prevTileX, tileY: prevTileY ?? 0, receivedAt: prevReceivedAt, writtenAtMs: 0 }
      : undefined;
  return {
    row: {
      entityId,
      zoneId: 1,
      tileX: latestTileX,
      tileY: latestTileY,
      facing: 'East',
      action: 'Walking',
      moveStartedAtMs: 0n,
      moveQueue: [],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    },
    receivedAt: latestReceivedAt,
    latest: latestSnap,
    prev: prevSnap,
    // Empty snapshots → resolver falls back to interpolate(prev, latest, fixedDelay)
    // (ADR-0090 backward compat for pre-ADR-0090 fixtures).
    snapshots: [],
    jitterEwma: 0,
  };
}

/** Build a minimal WasmCharacterState at a given tile. */
function makePredicted(
  x: number,
  y: number,
  action: WasmCharacterState['action'] = 'Walking',
  facing: WasmCharacterState['facing'] = 'South',
): WasmCharacterState {
  return { pos: { x, y }, facing, action, move_started_at: 0 };
}

const OWN_ID = 1n;
const REMOTE_ID = 2n;

// ---------------------------------------------------------------------------
// 1. Own entity — fractional mid-motion + the bite (the core proof-of-teeth)
// ---------------------------------------------------------------------------
// This is the central anti-stutter proof: the own character renders at a
// FRACTIONAL sub-tile position during a slide, NOT at the raw integer tile.
// A renderer that feeds `predicted.pos.x` directly returns integer 1 mid-slide
// and FAILS the fractional assertion — proving the assertion is meaningful.

describe('RenderResolver — own entity slide clock: fractional mid-motion', () => {
  it('own entity x is fractional ≈ 0.5 at the midpoint of a 0→1 slide', () => {
    // Drive a real tile change so the SlideClock actually starts.
    // Sequence:
    //   now=0  predicted=(0,0)  snapped=false  → seeds clock at tile (0,0)
    //   now=0  predicted=(1,0)  snapped=false  → setTarget → slide 0→1 starts at t=0
    //   now=100 predicted=(1,0) snapped=false  → positionAt(100) mid-slide → x≈0.5

    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0); // authoritative position irrelevant for own path

    // Seed at tile (0,0)
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(0, 0),
        now: 0,
      }),
    );

    // Change predicted tile to (1,0) — this starts the slide from 0→1 at t=0
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 0),
        now: 0,
      }),
    );

    // Mid-slide at now=100: should be at x≈0.5
    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 0),
        now: 100,
      }),
    );

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own, 'own entity must be in the output').toBeDefined();
    expect(own!.x).toBeCloseTo(0.5, 3);
    expect(Number.isInteger(own!.x)).toBe(false);
  });

  it('BITES: a raw-integer renderer returns integer 1 mid-slide, failing the fractional assertion', () => {
    // Model the BAD renderer: it feeds `predicted.pos.x` directly, which is the
    // target integer tile. At the same state (mid-slide, now=100), it yields 1.
    // This proves the fractional assertion above is NOT vacuous — a wrong impl fails it.
    const predicted = makePredicted(1, 0);
    const rawX = predicted.pos.x; // raw integer tile — what a naive renderer does
    expect(rawX).toBe(1);
    expect(Number.isInteger(rawX)).toBe(true);
    // The fractional assertion WOULD fail: Number.isInteger(rawX) === true, not false.
    // A RenderResolver using raw tile integers can never pass the assertion above.
  });
});

// ---------------------------------------------------------------------------
// 2. Own entity — mid-slide stays fractional (kills "snapTo every frame" impl)
// ---------------------------------------------------------------------------
// If the resolver mistakenly called snapTo() on every frame (instead of setTarget),
// the clock would jump to tile 1 immediately and positionAt would return integer 1.
// This test catches that bug: after a single 0→1 tile change with snapped=false,
// the mid-slide position must be strictly between 0 and 1 (fractional).

describe('RenderResolver — own entity slide: not snapTo on every frame', () => {
  it('snapped=false: own position is strictly between 0 and 1 mid-slide (not integer 1)', () => {
    // A "snapTo every frame" implementation would yield integer 1 here and fail.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // Seed at (0,0)
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(0, 0),
      snapped: false,
      now: 0,
    });

    // Tile change: 0→1 at t=0 with snapped=false (should call setTarget, NOT snapTo)
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(1, 0),
      snapped: false,
      now: 0,
    });

    // Mid-slide at now=100: position MUST be fractional (between 0 and 1 exclusive)
    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(1, 0),
      snapped: false,
      now: 100,
    });

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    // strictly between 0 and 1 — a snapTo-every-frame impl would land on integer 1
    expect(own!.x).toBeGreaterThan(0);
    expect(own!.x).toBeLessThan(1);
    expect(Number.isInteger(own!.x)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Own entity — snapped=true jumps immediately (no animated backlog)
// ---------------------------------------------------------------------------
// When snapped=true, the resolver must call snapTo() (not setTarget()), so the
// own position equals the target tile immediately — no fractional slide.

describe('RenderResolver — own entity slide: snapped=true teleports to target', () => {
  it('snapped=true: own position equals the target tile immediately (integer, no slide)', () => {
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // Seed at (0,0)
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(0, 0),
      snapped: true,
      now: 0,
    });

    // Large tile change with snapped=true: snapTo should place us at (5,0) instantly
    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(5, 0),
      snapped: true,
      now: 0,
    });

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    // snapTo: position equals the target tile, no animated backlog
    expect(own!.x).toBe(5);
    expect(own!.y).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Own entity absent / predicted undefined — no throw, falls to interpolation
// ---------------------------------------------------------------------------
// When predicted is undefined, the own entity must fall through to the
// interpolation path (not throw). Integer result when prev is undefined.

describe('RenderResolver — own entity absent / predicted undefined', () => {
  it('predicted=undefined: does NOT throw, renders own entity via interpolation', () => {
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 3, 4, 0); // no prev

    expect(() => {
      const entities = resolver.resolve({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: undefined,
        snapped: false,
        now: 500,
      });
      const own = entities.find((e) => e.entityId === OWN_ID);
      expect(own).toBeDefined();
      // Falls to interpolation; no prev → sits on latest (integer)
      expect(own!.x).toBe(3);
      expect(own!.y).toBe(4);
    }).not.toThrow();
  });

  it('ownEntityId=undefined: does NOT throw, all entities use interpolation', () => {
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 2, 2, 0);

    expect(() => {
      const entities = resolver.resolve({
        characters: [char],
        ownEntityId: undefined,
        predicted: makePredicted(9, 9),
        snapped: false,
        now: 500,
      });
      expect(entities.length).toBeGreaterThan(0);
    }).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 5. Remote entity — fractional interpolation + the bite
// ---------------------------------------------------------------------------
// Remote entities use the interpolation path (not the slide clock).
// With prev.receivedAt=0, latest.receivedAt=200, stepMs=200 → interpDelayMs=200,
// choosing now=300 → renderTime = 300 - 200 = 100, which is between 0 and 200.
// The result is linearly interpolated to x≈0.5 (FRACTIONAL).
//
// BITE: a raw-latest renderer yields integer 1, failing the fractional assertion.
// DISTINCT receivedAt values are required: equal timestamps degenerate to latest (integer).

describe('RenderResolver — remote entity fractional interpolation', () => {
  it('remote x is fractional ≈ 0.5 at renderTime=100 between snapshots', () => {
    // interpDelayMs(200) === 200   [1.0 × 200]
    // now=300 → renderTime = 300 - 200 = 100
    // prev={tileX:0, receivedAt:0}, latest={tileX:1, receivedAt:200}
    // lerp at t=100 between 0 and 200 → alpha=0.5 → x=0.5 (FRACTIONAL)
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(REMOTE_ID, 1, 0, 200, 0, 0, 0); // distinct receivedAt: 0 vs 200

    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID, // different from REMOTE_ID → remote path
      predicted: makePredicted(0, 0),
      snapped: false,
      now: 300,
    });

    const remote = entities.find((e) => e.entityId === REMOTE_ID);
    expect(remote, 'remote entity must be in the output').toBeDefined();
    expect(remote!.x).toBeCloseTo(0.5, 3);
    expect(Number.isInteger(remote!.x)).toBe(false);
  });

  it('BITES: a raw-latest renderer returns integer 1, failing the fractional assertion', () => {
    // Model the BAD renderer: feeds c.latest.tileX directly (no interpolation buffer).
    // At the same state, it yields 1 (integer), not 0.5.
    // This proves the fractional assertion above is NOT vacuous — a wrong impl fails it.
    const char = makeChar(REMOTE_ID, 1, 0, 200, 0, 0, 0);
    const rawX = char.latest.tileX; // raw latest snapshot tile — what a naive renderer does
    expect(rawX).toBe(1);
    expect(Number.isInteger(rawX)).toBe(true);
    // The fractional assertion WOULD fail: Number.isInteger(rawX) === true, not false.
  });
});

// ---------------------------------------------------------------------------
// 6. Remote entity — hold-not-extrapolate
// ---------------------------------------------------------------------------
// Past the latest snapshot, the remote position must HOLD at latest (never
// extrapolate). With now=600, renderTime = 600-200 = 400 > latest.receivedAt=200
// → must return x=1 (held at latest), NOT x > 1.

describe('RenderResolver — remote entity hold-not-extrapolate', () => {
  it('remote position holds at latest past the latest snapshot (no overshoot)', () => {
    // now=600 → renderTime = 600 - 200 = 400 > latest.receivedAt=200 → HOLD at x=1
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(REMOTE_ID, 1, 0, 200, 0, 0, 0);

    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(0, 0),
      snapped: false,
      now: 600,
    });

    const remote = entities.find((e) => e.entityId === REMOTE_ID);
    expect(remote).toBeDefined();
    // Held at latest: x must equal 1, never extrapolated beyond it
    expect(remote!.x).toBe(1);
    expect(remote!.y).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7. action/facing passthrough
// ---------------------------------------------------------------------------
// Own entity takes action/facing from predicted; remote takes them from c.row.

describe('RenderResolver — action/facing passthrough', () => {
  it('own entity uses predicted.action and predicted.facing', () => {
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);
    // row has action='Walking', facing='East' (from makeChar defaults)
    // predicted has action='Jumping', facing='North'
    const predicted = makePredicted(0, 0, 'Jumping', 'North');

    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted,
      snapped: false,
      now: 0,
    });

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    expect(own!.action).toBe('Jumping'); // from predicted, not from c.row
    expect(own!.facing).toBe('North'); // from predicted, not from c.row
  });

  it('remote entity uses c.row.action and c.row.facing', () => {
    // Build a remote char with distinct row action/facing from predicted
    const char: StoredCharacter = {
      row: {
        entityId: REMOTE_ID,
        zoneId: 1,
        tileX: 0,
        tileY: 0,
        facing: 'West', // the authoritative facing for this remote
        action: 'Idle', // the authoritative action for this remote
        moveStartedAtMs: 0n,
        moveQueue: [],
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      receivedAt: 0,
      latest: { tileX: 0, tileY: 0, receivedAt: 0, writtenAtMs: 0 },
      prev: undefined,
      snapshots: [],
      jitterEwma: 0,
    };

    const resolver = new RenderResolver(STEP_MS);
    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID, // OWN_ID ≠ REMOTE_ID → remote path
      predicted: makePredicted(0, 0, 'Jumping', 'North'), // predicted is for the own, irrelevant
      snapped: false,
      now: 0,
    });

    const remote = entities.find((e) => e.entityId === REMOTE_ID);
    expect(remote).toBeDefined();
    expect(remote!.action).toBe('Idle'); // from c.row, not from predicted
    expect(remote!.facing).toBe('West'); // from c.row, not from predicted
  });
});

// ---------------------------------------------------------------------------
// 8. reset() — drops the own slide clock
// ---------------------------------------------------------------------------
// After driving a slide, reset() must drop the clock so a fresh seed-and-change
// reproduces a fresh slide starting at the new seeded origin (no stale origin from
// before the reset).

describe('RenderResolver — reset() drops the own slide clock', () => {
  it('after reset(), a fresh seed-and-change starts a fresh slide with no stale origin', () => {
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // Drive a slide from (0,0) → (5,0)
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(0, 0),
      snapped: false,
      now: 0,
    });
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(5, 0),
      snapped: false,
      now: 0,
    });

    // reset() — must drop the clock
    resolver.reset();

    // Fresh seed at (2,0) after the reset (simulates reconnect → new authoritative)
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(2, 0),
      snapped: false,
      now: 1000, // a new wall-clock epoch after reconnect
    });

    // Tile change (2,0) → (3,0) at t=1000
    resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(3, 0),
      snapped: false,
      now: 1000,
    });

    // Mid-slide at now=1100: should be ≈2.5 (fresh slide from 2→3), NOT ≈5.5
    // If the stale clock survived the reset it would interpolate from the old
    // origin (5) → wrong position; the assertion below would fail.
    const entities = resolver.resolve({
      characters: [char],
      ownEntityId: OWN_ID,
      predicted: makePredicted(3, 0),
      snapped: false,
      now: 1100,
    });

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    // Fresh slide 2→3 at mid-point: x ≈ 2.5
    expect(own!.x).toBeCloseTo(2.5, 3);
    // Must NOT be near 5 (stale pre-reset origin)
    expect(own!.x).toBeLessThan(4);
    expect(own!.x).toBeGreaterThan(2);
  });
});

// ---------------------------------------------------------------------------
// 9. ptc5g — own-path position-divergence snap (Chebyshev > 1 tile ⇒ snap, not slide)
// ---------------------------------------------------------------------------
// EARS criterion ptc5g-2: when a NEW authoritative own-target arrives that is
// more than 1 tile away (Chebyshev = max(|dx|,|dy|)) from the slide clock's
// CURRENT target, the own path must SNAP (jump instantly) instead of gliding —
// folded into the existing `snapped` branch of RenderResolver.resolve.
// T2/T3 pin the boundary so the fix cannot over-snap (1-tile and 1-tile-diagonal
// steps must keep sliding).

describe('RenderResolver — ptc5g: position-divergence snap (Chebyshev > 1 tile)', () => {
  it('T1 CORE: a >1-tile authoritative jump SNAPS instead of gliding', () => {
    // Sequence:
    //   now=0   predicted=(0,0)  snapped=false → seeds #ownClock at tile (0,0)
    //   now=0   predicted=(10,0) snapped=false → chebyshev((10,0),(0,0)) = 10 > 1
    //           → must SNAP (jump), not setTarget (glide)
    //   now=100 predicted=(10,0) snapped=false → sample
    //
    // the large-jump branch calls snapTo instead, so the
    // origin is already (10,0) by t=0; positionAt(100) = 10 (instant, correct).
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // Seed at tile (0,0)
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(0, 0),
        snapped: false,
        now: 0,
      }),
    );

    // Large jump: chebyshev((10,0), (0,0)) = 10 > 1 → must snap
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(10, 0),
        snapped: false,
        now: 0,
      }),
    );

    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(10, 0),
        snapped: false,
        now: 100,
      }),
    );

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own, 'own entity must be in the output').toBeDefined();
    expect(own!.x).toBe(10);
    expect(own!.y).toBe(0);
    expect(Number.isInteger(own!.x)).toBe(true);
  });

  it('T2 COMPANION: an exactly-1-tile step STILL slides (no false snap)', () => {
    // chebyshev((1,0), (0,0)) = 1, which is NOT > 1 → must keep sliding.
    // A fix that snapped on `>= 1` instead of `> 1` would break this test — the
    // anti-over-snap anchor.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(0, 0),
        snapped: false,
        now: 0,
      }),
    );

    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 0),
        snapped: false,
        now: 0,
      }),
    );

    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 0),
        snapped: false,
        now: 100,
      }),
    );

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    expect(own!.x).toBeCloseTo(0.5, 3);
    expect(own!.x).toBeGreaterThan(0);
    expect(own!.x).toBeLessThan(1);
    expect(Number.isInteger(own!.x)).toBe(false);
  });

  it('T3 METRIC TOOTH: a 1-tile diagonal step slides (pins Chebyshev, not Manhattan)', () => {
    // chebyshev((1,1), (0,0)) = max(|1|,|1|) = 1 → NOT > 1 → must keep sliding.
    // A wrong implementation using MANHATTAN distance (|dx|+|dy| = 2) would treat
    // this as a >1 jump and snap straight to integer (1,1) — this test bites that
    // wrong metric.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(0, 0),
        snapped: false,
        now: 0,
      }),
    );

    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 1),
        snapped: false,
        now: 0,
      }),
    );

    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 1),
        snapped: false,
        now: 100,
      }),
    );

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    expect(own!.x).toBeCloseTo(0.5, 3);
    expect(own!.y).toBeCloseTo(0.5, 3);
    expect(Number.isInteger(own!.x)).toBe(false);
  });

  it('T4 BITES (inline mutation proof for T1): a setTarget-only clock GLIDES across the jump', () => {
    // Models the OLD (pre-ptc5g) mechanism directly on the pure SlideClock: a
    // clock that only ever calls setTarget (never snapTo) glides across a
    // 10-tile jump instead of snapping. This proves the T1 snap assertion is
    // meaningful — removing the `> 1` divergence branch (i.e. reverting to
    // always-setTarget) re-fails T1's `own.x === 10` assertion, landing back
    // on 5 exactly as this fixture demonstrates.
    const clock = new SlideClock(STEP_MS, { x: 0, y: 0 }, 0); // seeded at (0,0)
    clock.setTarget({ x: 10, y: 0 }, 0); // OLD behavior: setTarget, not snapTo

    const mid = clock.positionAt(100);

    expect(mid.x).toBeCloseTo(5, 3);
    expect(mid.x).not.toBe(10);
  });

  it('T5 REFERENT TOOTH: a mid-slide continuation compares against .target, not positionAt(now) (slides, no false snap)', () => {
    // ADR-0141 sub-decision 1: the divergence check must compare the new
    // authoritative target against the slide clock's CURRENT COMMITTED TARGET
    // (`.target`), NOT its animated `positionAt(now)`. This test discriminates
    // the two referents (symmetric with T3's metric pin, but for the referent
    // instead of the metric).
    //
    // Sequence:
    //   now=0   predicted=(0,0) snapped=false → seeds #ownClock at (0,0)
    //   now=0   predicted=(1,0) snapped=false → chebyshev((1,0),(0,0))=1, not >1
    //           → slides; slide 0→1 starts at t=0 (target becomes (1,0))
    //   now=150 predicted=(2,0) snapped=false → MID-slide sample; positionAt(150)
    //           on the in-flight 0→1 slide would be 0.75 (NOT yet at target 1).
    //
    // SHIPPED semantics (compare vs `.target` = (1,0)):
    //   chebyshev((2,0), (1,0)) = 1, NOT > 1 → setTarget (slide continues).
    //   setTarget re-roots the origin at the current animated position (0.75),
    //   so resolve() returns own.x ≈ 0.75 (FRACTIONAL, GREEN).
    //
    // REJECTED alternative (compare vs `positionAt(150)` = (0.75, 0)):
    //   chebyshev((2,0), (0.75,0)) = 1.25 > 1 → would wrongly snapTo → own.x
    //   would be integer 2 — a fragmented multi-frame delivery force-snapped
    //   mid-slide, which is exactly the "memoryless-by-committed-target"
    //   semantics ADR-0141 rejects (consecutive ≤1-tile targets should each
    //   slide, never snap, even if sampled mid-animation).
    //
    // So this test is GREEN on the shipped (target-referent) code and RED if
    // someone ever swaps `.target` for `positionAt(now)` in the divergence check.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // Seed at (0,0)
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(0, 0),
        snapped: false,
        now: 0,
      }),
    );

    // Normal step: chebyshev((1,0),(0,0))=1 → slides; slide 0→1 starts at t=0
    resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(1, 0),
        snapped: false,
        now: 0,
      }),
    );

    // MID-slide (positionAt(150) on the 0→1 slide would be 0.75). New target (2,0).
    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted: makePredicted(2, 0),
        snapped: false,
        now: 150,
      }),
    );

    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own).toBeDefined();
    expect(Number.isInteger(own!.x)).toBe(false);
    expect(own!.x).toBeLessThan(2);
    expect(own!.x).toBeCloseTo(0.75, 3);
  });
});

// ---------------------------------------------------------------------------
// 10. resolver wiring + evolving-D bounded wobble
// ---------------------------------------------------------------------------
//
// These two tests drive the REAL AuthoritativeStore(200) through the REAL
// RenderResolver(200) instead of hand-built StoredCharacter fixtures, because the
// SEAM is the thing under test: the store's idle-gated EWMA feeds the resolver's
// adaptive delay, and the resolver must forward its own `#stepMs` into
// `interpolateHistory`. Every fixture in §§1-9 above uses `snapshots: []` and takes
// the legacy 2-snapshot fallback — they are deliberately left untouched.
import { AuthoritativeStore, type StoreCharacter } from '../net/store';

describe('11r-f resolver wiring + evolving-D (ADR-0171)', () => {
  const NPC_ID = 7n;
  const FRAME_MS = 16;

  /** An authoritative character row shaped as the SDK boundary converter emits it. */
  function row(entityId: bigint, tileX: number, tileY: number): StoreCharacter {
    return {
      entityId,
      zoneId: 1,
      tileX,
      tileY,
      facing: 'East',
      action: 'Walking',
      moveStartedAtMs: 0n,
      moveQueue: [],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held: false,
    };
  }

  /** Resolve one frame for a NON-own entity (ownEntityId undefined → remote path)
   *  and return its rendered x. `currentZoneId` is omitted → no zone filtering. */
  function renderX(store: AuthoritativeStore, resolver: RenderResolver, now: number): number {
    const entities = resolver.resolve({
      characters: [...store.characters()],
      ownEntityId: undefined,
      predicted: undefined,
      snapped: false,
      now,
    });
    const npc = entities.find((e) => e.entityId === NPC_ID);
    expect(npc, 'the remote NPC must be in the resolver output').toBeDefined();
    return npc!.x;
  }

  it('(xviii) E1 LIVENESS: resolve() renders a post-idle 1-tile step as one <= stepMs slide', () => {
    // THE TEST THAT KILLS "renderResolver.ts does not pass stepMs" (its sibling (xix)
    // depends on the same wiring, but this is the headline E1 walk). Every test in
    // interpolation.test.ts calls `interpolateHistory` DIRECTLY, so all of them stay
    // green if the one-line consumer wiring is reverted or
    // never written — the fix would be inert in production and only this describe
    // would notice. Do not delete it as "an integration duplicate of case (v)".
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);

    // The NPC has stood on (5,5) since t=1000.
    store.upsertCharacter(row(NPC_ID, 5, 5), 1000);

    let resumeApplied = false;
    const times: number[] = [];
    const xs: number[] = [];
    // The 16 ms frame grid starts at 5920, so the resume row lands on a frame.
    for (let now = 5920; now <= 6460; now += FRAME_MS) {
      // The resume row lands on the wire at wall-clock 6000, on a frame.
      // Interval 5000 > 3 x 200 → the D1 gate keeps jitterEwma at 0 → delay = 280.
      if (!resumeApplied && now >= 6000) {
        store.upsertCharacter(row(NPC_ID, 6, 5), 6000);
        resumeApplied = true;
      }
      times.push(now);
      xs.push(renderX(store, resolver, now));
    }
    expect(resumeApplied).toBe(true);
    expect(store.character(NPC_ID)!.jitterEwma).toBe(0); // precondition: idle is not jitter

    expect(xs[0]).toBe(5); // rests on the old tile until the slide window opens
    expect(xs[xs.length - 1]).toBe(6); // fully arrived by the end of the walk
    expect(xs[xs.length - 1]! - xs[0]!).toBe(1); // exactly one tile of travel

    let maxDelta = 0;
    for (let i = 1; i < xs.length; i++) {
      expect(xs[i]!).toBeGreaterThanOrEqual(xs[i - 1]!); // never back-steps
      maxDelta = Math.max(maxDelta, Math.abs(xs[i]! - xs[i - 1]!));
    }
    // <= 0.08 tile per 16 ms frame. Today the resume frame moves ~0.90 tile in one
    // frame (delay clamped to 500 → renderTime 5500 → a = 0.9 on the raw span).
    expect(maxDelta).toBeLessThanOrEqual(FRAME_MS / STEP_MS + 1e-9);

    // and the transition completes inside one step (+ one frame of sampling slack)
    const lastOnOldTile = xs.lastIndexOf(5);
    const firstOnNewTile = xs.indexOf(6);
    expect(lastOnOldTile).toBeGreaterThanOrEqual(0);
    expect(firstOnNewTile).toBeGreaterThan(lastOnOldTile);
    expect(times[firstOnNewTile]! - times[lastOnOldTile]!).toBeLessThanOrEqual(STEP_MS + FRAME_MS);
  });

  it('(xix) T-A: an EWMA bump one frame after the resume back-steps <= 0.2 tile and never below the old tile', () => {
    // Pins the ACCEPTED residual of ADR-0171 (Consequences → "bounded evolving-D
    // wobble") and its closed form. RenderResolver recomputes the adaptive delay
    // EVERY frame, so an arrival that moves the EWMA moves `renderTime` backward;
    // inside a re-anchored (stepMs-wide) window that reads as a back-step of
    // min(a_before, dD/stepMs) tiles — worst case 0.2 tile, floored at `prev` by the
    // dead zone. This is the same wobble class ordinary brackets already exhibit
    // (ADR-0090 accepted it); the test exists so the bound cannot silently grow.
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);

    // Arrivals sit 80 ms (INTERP_FLAT_BUFFER_MS) earlier than the frames' 200 ms-delay layout,
    // so the render clock lands where a 200 ms delay would put it.
    store.upsertCharacter(row(NPC_ID, 0, 0), 920); // A: idle on (0,0)
    store.upsertCharacter(row(NPC_ID, 1, 0), 5920); // B: resume step; interval 5000 → GATED
    expect(store.character(NPC_ID)!.jitterEwma).toBe(0); // precondition (today: 600)

    // Frame 1 — clean estimator → delay 280 → renderTime 5759.9.
    // Bracket A->B, rawSpan 5000 > 400 → window [5720, 5920] → a = 39.9/200 = 0.1995.
    const before = renderX(store, resolver, 6039.9);
    expect(before).toBeCloseTo(0.1995, 6);

    // C arrives 40 ms after B — the closed-form worst case. Interval 40 <= 600 →
    // ADMITTED; deviation |40-200| = 160 → ewma = 0.125*160 + 0.875*0 = 20
    // → delay = clamp(200 + 80 + 2*20, 100, 500) = 320.
    store.upsertCharacter(row(NPC_ID, 2, 0), 5960);
    expect(store.character(NPC_ID)!.jitterEwma).toBe(20);

    // Frame 2 — renderTime 6040.1 - 320 = 5720.1: STILL the A->B bracket, now only
    // 0.1 ms into its window → the interpolated target is a = 0.0005. The render clock stepped
    // backward 40 ms.
    // Named intentional change (np-a): B and C are a straight walk, on which the drawn position
    // never moves backward, so the remote waits at `before` for its target instead of stepping
    // back to 0.0005; it moves at most one tile per STEP_MS, i.e. 0.2 / 200 = 0.001 tile here.
    const after = renderX(store, resolver, 6040.1);
    expect(after).toBeGreaterThanOrEqual(before);
    expect(after - before).toBeLessThanOrEqual(0.2 / STEP_MS + 1e-9);

    expect(before - after).toBeLessThanOrEqual(0.2 + 1e-3); // the pinned closed-form bound
    expect(after).toBeGreaterThanOrEqual(0); // dead-zone floor: never behind `prev`
  });

  it('(x) T-B: a uniform 700 ms cadence renders hold-then-slide per step, EWMA frozen at base delay', () => {
    // PINS A DELIBERATE SHAPE, NOT A BUG. ADR-0171 Consequences → "Slow-cadence
    // movers render hold-then-slide, deliberately". An entity whose rows arrive
    // uniformly every 700 ms (> 2 x stepMs) renders as rest → one stepMs slide per
    // step: exactly the own player's SlideClock motion language (slide stepMs, rest
    // until the next step).
    // The pre-fix "smooth crawl" (one tile of continuous drift per 700 ms) is the
    // DEFECT class the spec names, not a virtue.
    //
    // Every interval here is > 3 x stepMs, so the D1 gate freezes the EWMA at 0.
    // That is BY DESIGN, not lost adaptation: the re-anchor makes wide-bracket
    // rendering independent of the span, so no delay adaptation is needed there, and
    // the delay stays at its 280 ms base (200 + the flat buffer) instead of inflating toward the 500 ms
    // clamp. Sustained NETWORK degradation does not produce this shape — a stalled
    // connection burst-delivers (small intra-burst intervals still update the EWMA,
    // case (xii) in store.test.ts) or delivers a multi-tile delta that trips
    // shouldSnap (M12.5d-2, case (xv)).
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);

    // tile x = 0 @1000, 1 @1700, 2 @2400, 3 @3100, 4 @3800 — every interval 700 ms.
    const ARRIVALS = [1000, 1700, 2400, 3100, 3800];
    store.upsertCharacter(row(NPC_ID, 0, 0), ARRIVALS[0]!); // first sight

    let nextArrival = 1;
    const times: number[] = [];
    const xs: number[] = [];
    for (let now = 1000; now <= 4100; now += FRAME_MS) {
      while (nextArrival < ARRIVALS.length && now >= ARRIVALS[nextArrival]!) {
        const at = ARRIVALS[nextArrival]!;
        store.upsertCharacter(row(NPC_ID, nextArrival, 0), at);
        // CLAUSE 1 — the gate fires on EVERY arrival (700 > 3 x 200), so the estimate
        // never leaves 0 and the delay never leaves its 280 ms base (200 + the flat buffer).
        // WRONG IMPL KILLED: a gate that admits intervals above 3 x stepMs. Today the
        // ungated EWMA walks 62.5 -> 117.1875 -> 165.0390625 -> 206.9091796875
        // (deviation |700-200| = 500 every time), clamping the delay at 500 ms from
        // the second arrival onward — sustained lag inflation from pure cadence.
        expect(store.character(NPC_ID)!.jitterEwma).toBe(0);
        // CLAUSE 2a — sampled at the arrival wall clock plus the flat buffer, renderTime
        // sits on the dead-zone edge (next - stepMs), so the render is EXACTLY the OLD tile:
        // the character holds first and slides after. An implementation that slides
        // across the whole 700 ms bracket is already fractional here.
        expect(renderX(store, resolver, at + INTERP_FLAT_BUFFER_MS)).toBe(nextArrival - 1);
        nextArrival++;
      }
      times.push(now);
      xs.push(renderX(store, resolver, now));
    }
    expect(nextArrival).toBe(ARRIVALS.length); // every arrival was applied
    expect(store.character(NPC_ID)!.jitterEwma).toBe(0); // still frozen after the walk

    // CLAUSE 3 — no pop anywhere in the walk, bracket SEAMS included.
    // WRONG IMPL KILLED: today the per-frame delay grows with the ungated EWMA
    // (405 -> 500 ms), stepping renderTime 95 ms backward at an arrival —
    // a ~0.14-tile lurch on the 700 ms raw span, above the 0.08 per-frame budget.
    let maxDelta = 0;
    for (let i = 1; i < xs.length; i++) {
      maxDelta = Math.max(maxDelta, Math.abs(xs[i]! - xs[i - 1]!));
    }
    expect(maxDelta).toBeLessThanOrEqual(FRAME_MS / STEP_MS + 1e-9);

    // CLAUSE 2b — hold-then-slide per bracket: every 1-tile step has a real rest
    // plateau on the previous tile and completes within one stepMs (+ up to one
    // frame of sampling slack at each end, the same allowance as the property walk
    // in interpolation.test.ts). Under the legacy whole-bracket crawl there is no
    // exact-integer plateau at all between the first and last tiles.
    for (let tile = 1; tile < ARRIVALS.length; tile++) {
      const lastOnPrevTile = xs.lastIndexOf(tile - 1);
      const firstOnTile = xs.indexOf(tile);
      expect(lastOnPrevTile).toBeGreaterThanOrEqual(0); // the rest plateau exists
      expect(firstOnTile).toBeGreaterThan(lastOnPrevTile); // ... and precedes the slide
      expect(times[firstOnTile]! - times[lastOnPrevTile]!).toBeLessThanOrEqual(
        STEP_MS + 2 * FRAME_MS,
      );
    }
    expect(xs[0]).toBe(0); // starts at rest on the first tile
    expect(xs[xs.length - 1]).toBe(4); // and ends at rest on the last
  });

  it('(H-E) BITES: the resolver forwards its OWN stepMs, not a hardcoded 200', () => {
    // Kills `interpolateHistory(c.snapshots, now - delay, 200)` — a wiring cheat
    // verified live to pass every other test in the repository, because EVERY other
    // resolver fixture (this describe included) constructs RenderResolver(200) and so
    // cannot tell the field from the literal. This one runs at stepMs = 50.
    //
    // A hand-built StoredCharacter (the §§1-9 idiom) rather than a real store: at
    // stepMs=50 the store's own gate ADMITS the 150 ms interval (150 <= 3 x 50) and
    // moves jitterEwma off 0 — store behaviour, not the wiring under test. Pinning
    // jitterEwma = 0 isolates the one argument this test exists for.
    //
    // Ring span 1150 - 1000 = 150 ms:
    //   correct (stepMs = 50): 150 >  2 x 50  = 100 → RE-ANCHOR, window [1100, 1150]
    //   cheat   (literal 200): 150 >  2 x 200 = 400 is FALSE → legacy lerp over 150 ms
    // delay = adaptiveInterpDelayMs(0, 50) = clamp(50 + 80 + 0, 25, 125) = 125 (the upper
    // clamp) under BOTH, so the third argument is the only difference between them.
    const resolver50 = new RenderResolver(50);
    const remote: StoredCharacter = {
      row: {
        entityId: NPC_ID,
        zoneId: 1,
        tileX: 1,
        tileY: 0,
        facing: 'East',
        action: 'Walking',
        moveStartedAtMs: 0n,
        moveQueue: [],
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      receivedAt: 1150,
      latest: { tileX: 1, tileY: 0, receivedAt: 1150, writtenAtMs: 0 },
      prev: { tileX: 0, tileY: 0, receivedAt: 1000, writtenAtMs: 0 },
      snapshots: [
        { tileX: 0, tileY: 0, receivedAt: 1000, writtenAtMs: 0 },
        { tileX: 1, tileY: 0, receivedAt: 1150, writtenAtMs: 0 },
      ],
      jitterEwma: 0,
    };
    const at = (now: number): number => {
      const out = resolver50.resolve({
        characters: [remote],
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
      });
      const npc = out.find((e) => e.entityId === NPC_ID);
      expect(npc, 'the remote must be in the resolver output').toBeDefined();
      return npc!.x;
    };

    // The delay is 50 + 80 (INTERP_FLAT_BUFFER_MS) = 130, clamped to 2.5 x 50 = 125.
    // now 1200 → renderTime 1075 <= lower 1100 → dead zone → EXACTLY the old tile.
    //   200-literal cheat: legacy a = (1075 - 1000)/150 = 0.5 → x = 0.5.
    expect(at(1200)).toBe(0);
    // now 1250 → renderTime 1125, inside the re-anchored window:
    //   a = (1125 - 1100)/50 = 0.5 → x = 0.5.
    //   200-literal cheat: a = (1125 - 1000)/150 = 0.8333... → x = 0.8333333333333334.
    expect(at(1250)).toBe(0.5);
  });
});

// ---------------------------------------------------------------------------
// 11. reduced motion
// ---------------------------------------------------------------------------
// SOURCE OF TRUTH: M23-accessibility.spec.md §2.5 — under the OS reduced-motion
// preference the renderer draws every character AT its logical tile: the own
// character at the PREDICTED tile, remotes at their AUTHORITATIVE row tile. No
// sub-tile slide, no interpolation buffer, no dependence on `now`. `reduceMotion` is
// injected the way `now` is — a ResolveInput field — never a media query read from
// inside the renderer.
//
// FIXTURE NOTE (plan §5 AP1/AP4): makeChar builds row === latest, and the own-path
// tests above additionally keep predicted === row — a MONOCULTURE that cannot tell
// "renders the predicted tile" from "renders the authoritative row" or "renders the
// interpolated snapshot". The decoupled fixtures below are describe-local and
// deliberately violate the store's row/snapshot agreement for exactly that reason.
// makeInput / makeChar / makePredicted are used but never modified.

describe('m23-s7 reduced motion (A11Y-27)', () => {
  /** Resolve ONE own-path frame and return the own entity's rendered position.
   *  Fails loud when the own entity is missing — a filtered-out entity must never
   *  read as a passing position assertion. */
  function ownPos(
    resolver: RenderResolver,
    char: StoredCharacter,
    predicted: WasmCharacterState,
    now: number,
    reduceMotion: boolean,
  ): { readonly x: number; readonly y: number } {
    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID,
        predicted,
        snapped: false,
        now,
        reduceMotion,
      }),
    );
    const own = entities.find((e) => e.entityId === OWN_ID);
    expect(own, 'the own entity must be in the resolver output').toBeDefined();
    return { x: own!.x, y: own!.y };
  }

  /** Resolve ONE remote-path frame and return the remote entity's rendered position. */
  function remotePos(
    resolver: RenderResolver,
    char: StoredCharacter,
    now: number,
    reduceMotion: boolean,
  ): { readonly x: number; readonly y: number } {
    const entities = resolver.resolve(
      makeInput({
        characters: [char],
        ownEntityId: OWN_ID, // != REMOTE_ID -> the remote path
        predicted: makePredicted(0, 0),
        snapped: false,
        now,
        reduceMotion,
      }),
    );
    const remote = entities.find((e) => e.entityId === REMOTE_ID);
    expect(remote, 'the remote entity must be in the resolver output').toBeDefined();
    return { x: remote!.x, y: remote!.y };
  }

  /** An OWN character whose authoritative row sits wherever the caller says — used
   *  to park the row far away from the predicted tile. */
  function ownRowAt(tileX: number, tileY: number): StoredCharacter {
    return {
      row: {
        entityId: OWN_ID,
        zoneId: 1,
        tileX,
        tileY,
        facing: 'East',
        action: 'Walking',
        moveStartedAtMs: 0n,
        moveQueue: [],
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      receivedAt: 0,
      latest: { tileX, tileY, receivedAt: 0, writtenAtMs: 0 },
      prev: undefined,
      snapshots: [],
      jitterEwma: 0,
    };
  }

  const REMOTE_PREV = { tileX: 4, tileY: 5, receivedAt: 0, writtenAtMs: 0 };
  const REMOTE_LATEST = { tileX: 5, tileY: 5, receivedAt: 200, writtenAtMs: 0 };

  /** The DECOUPLED remote fixture. The authoritative row sits on
   *  (9,9) while every snapshot sits on (4,5)/(5,5).
   *
   *  WHY it violates a production invariant on purpose: the store keeps `row` and
   *  `latest` in agreement (makeChar copies one into the other), so with a faithful
   *  fixture "renders c.row" and "renders the newest snapshot" are indistinguishable
   *  — and the reduced-motion arm is specified to read c.row. Pulling them apart is
   *  the only way this suite can see which field the new arm actually uses. Each
   *  test asserts the decoupling itself before it asserts on the render. */
  function remoteDecoupled(withHistory: boolean): StoredCharacter {
    return {
      row: {
        entityId: REMOTE_ID,
        zoneId: 1,
        tileX: 9,
        tileY: 9,
        facing: 'East',
        action: 'Walking',
        moveStartedAtMs: 0n,
        moveQueue: [],
        ackedSeq: 0n,
        writtenAtMs: 0n,
        held: false,
      },
      receivedAt: 200,
      latest: REMOTE_LATEST,
      prev: REMOTE_PREV,
      // withHistory=true -> the ADR-0090 interpolateHistory arm; false -> the legacy
      // 2-snapshot interpolate arm. Both must be bypassed under reduced motion.
      snapshots: withHistory ? [REMOTE_PREV, REMOTE_LATEST] : [],
      jitterEwma: 0,
    };
  }

  it('S7T-OWN-PRED: the own entity renders the PREDICTED tile, never the authoritative row', () => {
    // THE desync-critical cheat this kills: an own path that reads
    // `c.row.tileX/tileY` under reduceMotion. Every other own-path test in this file
    // drives predicted and row to the same tile, so none of them can see it — this is
    // the only own fixture where the two disagree.
    const resolver = new RenderResolver(STEP_MS);
    const char = ownRowAt(9, 9);
    // fixture self-check: the row really does disagree with the predicted tile
    expect(char.row.tileX).not.toBe(3);
    expect(char.row.tileY).not.toBe(7);

    // Frame 1 — the lazy clock seed and the reduced-motion frame in one: exactly the
    // predicted tile. TODAY (RED): the own path renders the slide clock, which is
    // seeded at the predicted tile too, so this first frame alone is NOT the tooth —
    // frame 2 is.
    expect(ownPos(resolver, char, makePredicted(3, 7), 0, true)).toEqual({ x: 3, y: 7 });

    // Frame 2 — 100 s later, nothing else changed: STILL exactly the predicted tile.
    // Under reduced motion the rendered position is a function of the predicted tile
    // ALONE and never of `now`.
    const later = ownPos(resolver, char, makePredicted(3, 7), 100000, true);
    expect(later).toEqual({ x: 3, y: 7 });

    // SECOND DATA POINT — NEGATIVE tiles on a fresh resolver, so the
    // clock is seeded from scratch. WRONG IMPLS KILLED that positive-only fixtures
    // cannot see: a clamp-to-zero (`Math.max(0, x)`), an abs(), or a
    // floor-toward-zero of the predicted tile.
    const negResolver = new RenderResolver(STEP_MS);
    const negChar = ownRowAt(9, 9);
    const seeded = ownPos(negResolver, negChar, makePredicted(-2, -5), 0, true);
    expect(seeded).toEqual({ x: -2, y: -5 });

    // ... and a 1-tile step under reduced motion lands ON the new tile immediately.
    const stepped = ownPos(negResolver, negChar, makePredicted(-1, -5), 100, true);
    expect(stepped).toEqual({ x: -1, y: -5 });
    const settled = ownPos(negResolver, negChar, makePredicted(-1, -5), 200, true);
    expect(settled).toEqual({ x: -1, y: -5 });
  });

  it('S7T-OWN-FREEZE: reduced motion KEEPS the slide clock tracking — a frozen clock lands a tile behind on resume', () => {
    // THE SHARPEST TOOTH IN THIS SLICE. The cheat it kills:
    //   if (reduceMotion) { pos = tile; }          // <-- never touches #ownClock
    //   else { ...the normal snapTo/setTarget path... }
    // That cheat passes every "renders the exact tile while reduced motion is on"
    // assertion in this file and only shows itself on the frame AFTER the user turns
    // reduced motion back off — as a phantom step the player never took.
    //
    // WHY THE LAG MUST BE EXACTLY ONE TILE: with a 2-tile lag the resume frame trips
    // the ptc5g divergence snap (chebyshev > SNAP_DIVERGENCE_TILES = 1) and the cheat
    // lands on the right tile anyway — such a fixture looks green and proves nothing.
    // At exactly 1 tile, chebyshev === 1 is NOT > 1, so the stale clock takes the
    // ordinary setTarget path and slides in from where it was frozen.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // f1 — reduced motion OFF: seed the clock at (0,0) at t=0.
    expect(ownPos(resolver, char, makePredicted(0, 0), 0, false)).toEqual({ x: 0, y: 0 });

    // f2 — reduced motion ON, one tile east at t=200: exactly the predicted tile.
    //   correct impl: snapTo((1,0), 200) -> origin === target === (1,0)
    //   frozen-clock cheat: also (1,0) here — it passes this line.
    expect(ownPos(resolver, char, makePredicted(1, 0), 200, true)).toEqual({ x: 1, y: 0 });

    // f3 — reduced motion OFF again at t=400, SAME predicted tile (1,0):
    //   correct impl: chebyshev((1,0), target=(1,0)) === 0 -> setTarget is a no-op and
    //     positionAt(400) is still exactly (1,0);
    //   frozen-clock cheat: the target is the stale (0,0), chebyshev === 1 (NOT > 1),
    //     so setTarget((1,0), 400) re-roots the origin at (0,0) and RESTARTS the slide
    //     -> positionAt(400) === 0. THIS is the assertion that bites.
    expect(ownPos(resolver, char, makePredicted(1, 0), 400, false)).toEqual({ x: 1, y: 0 });

    // f4 — steady state half a step later: still exactly (1,0). The cheat's restarted
    // slide reads 0.5 here (100/200 of one tile).
    expect(ownPos(resolver, char, makePredicted(1, 0), 500, false)).toEqual({ x: 1, y: 0 });
  });

  it('S7T-OWN-MIDSLIDE: the same 0->1 step renders the integer target with reduced motion and 0.5 without', () => {
    // The A/B pair. Kills BOTH halves of the flag bug space in one test:
    //   flag IGNORED  -> the reduced-motion arm reads 0.5 (the slide), red below;
    //   flag INVERTED -> the plain arm reads 1 (no slide), red below.
    // The final `not.toBe` makes the pair load-bearing: an implementation that
    // returned the same number for both flag values fails it even if one arm happens
    // to match its expectation.
    const seedThenStep = (reduceMotion: boolean): { readonly x: number; readonly y: number } => {
      const resolver = new RenderResolver(STEP_MS);
      const char = makeChar(OWN_ID, 0, 0, 0);
      ownPos(resolver, char, makePredicted(0, 0), 0, reduceMotion); // seed at (0,0)
      ownPos(resolver, char, makePredicted(1, 0), 0, reduceMotion); // step 0->1 at t=0
      return ownPos(resolver, char, makePredicted(1, 0), 100, reduceMotion); // mid-slide
    };

    const reduced = seedThenStep(true);
    const normal = seedThenStep(false);

    // Reduced motion: exactly the target tile, no sub-tile fraction at all.
    expect(reduced).toEqual({ x: 1, y: 0 });
    expect(Number.isInteger(reduced.x)).toBe(true);

    // Normal motion: the pre-S7 half-step. EXACT, not approximate — STEP_MS is 200
    // and 100/200 is 0.5 exactly in IEEE-754, so there is no rounding slack to hide
    // an off-by-a-frame implementation in.
    expect(normal).toEqual({ x: 0.5, y: 0 });
    expect(Number.isInteger(normal.x)).toBe(false);

    expect(reduced.x).not.toBe(normal.x); // the flag actually discriminates
  });

  it('S7T-OWN-RESUME: turning reduced motion OFF mid-walk RESUMES the slide from the integer tile (no teleport)', () => {
    // resolve() calls positionAt with the SAME `now` it just passed to setTarget, so
    // the transition frame ALWAYS renders the slide's origin. The tooth is therefore
    // "origin at f2, half a tile at f3", not "half a tile at f2".
    //
    // WHAT THIS PROVES: reduced motion leaves the clock's ORIGIN and TARGET on the
    // integer tile, so the first normal frame after it is turned off starts a clean
    // one-tile slide. WRONG IMPLS KILLED: an own path that bypasses the clock while
    // reduced motion is on and then teleports (f2 reads 2 — its stale clock is two
    // tiles behind, which trips the ptc5g divergence snap), and one that resumes by
    // jumping to the new tile instead of sliding to it (f3 reads 2, not 1.5).
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 1, 0, 0);

    // f0 — reduced motion OFF: seed the clock at (0,0) at t=0.
    expect(ownPos(resolver, char, makePredicted(0, 0), 0, false)).toEqual({ x: 0, y: 0 });

    // f1 — reduced motion ON, one tile east at t=100: exactly the tile, mid-step.
    expect(ownPos(resolver, char, makePredicted(1, 0), 100, true)).toEqual({ x: 1, y: 0 });

    // f2 — reduced motion OFF at t=300, predicted steps to (2,0): the new slide STARTS
    // here, so this frame renders its origin — exactly the integer tile 1. No
    // back-step, no half-tile: reduced motion left the clock ON the tile it reported.
    expect(ownPos(resolver, char, makePredicted(2, 0), 300, false)).toEqual({ x: 1, y: 0 });

    // f3 — t=400, half a STEP_MS into that slide: exactly 1.5, i.e. it SLID. Exact,
    // not close-to: 100/200 = 0.5 in IEEE-754 and 1 + 1*0.5 = 1.5 exactly.
    expect(ownPos(resolver, char, makePredicted(2, 0), 400, false)).toEqual({ x: 1.5, y: 0 });
  });

  it('S7T-OWN-JUMP: turning reduced motion ON mid-slide jumps to the predicted tile immediately', () => {
    // INTENDED BEHAVIOUR, pinned so nobody "fixes" it: a user who turns reduced
    // motion on mid-step wants motion to stop NOW. Finishing the in-flight 0.5 tile
    // would be animating after the preference said not to; jumping the remaining
    // fraction is one instantaneous position change, which is what the preference
    // asks for. (The complementary direction, off -> on -> off, is the clock-tracking
    // test above.)
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    ownPos(resolver, char, makePredicted(0, 0), 0, false); // seed at (0,0)
    ownPos(resolver, char, makePredicted(1, 0), 0, false); // step 0->1 at t=0

    // mid-slide, reduced motion still OFF: exactly half a tile (the precondition that
    // makes the next line meaningful — without it "jumped to 1" could just be a slide
    // that had already finished).
    expect(ownPos(resolver, char, makePredicted(1, 0), 100, false)).toEqual({ x: 0.5, y: 0 });

    // the SAME `now`, reduced motion ON: no time has passed, yet the position is the
    // whole tile. WRONG IMPL KILLED: a "let the current slide finish" arm that keeps
    // returning 0.5 until t=200.
    expect(ownPos(resolver, char, makePredicted(1, 0), 100, true)).toEqual({ x: 1, y: 0 });
  });

  it('S7T-REM-ROW-HIST: with snapshot history, a remote renders its AUTHORITATIVE row tile, regardless of now', () => {
    // Kills: returning `latest` (5,5), returning `prev` (4,5), and returning anything
    // interpolated between them; and it proves `now`-independence, which is what
    // "no motion" means for a remote.
    const resolver = new RenderResolver(STEP_MS);
    const c = remoteDecoupled(true);

    // FIXTURE SELF-CHECK — the decoupling is the whole point of this
    // fixture, so assert it before asserting on the render. If a future refactor of
    // this helper re-coupled row and snapshots, these lines fail instead of quietly
    // making the test vacuous.
    expect(c.snapshots.length).toBe(2); // really the interpolateHistory arm
    expect(c.row.tileX).not.toBe(c.latest.tileX);
    expect(c.row.tileY).not.toBe(c.latest.tileY);
    expect(c.row.tileX).not.toBe(c.prev!.tileX);
    expect(c.row.tileY).not.toBe(c.prev!.tileY);

    // now=0 -> renderTime = 0 - 200 = -200, before the oldest snapshot,
    // so the buffer clamps to (4,5); now=500 and now=100000 are past the newest, so
    // it HOLDs at (5,5). None of the three is (9,9).
    expect(remotePos(resolver, c, 0, true)).toEqual({ x: 9, y: 9 });
    expect(remotePos(resolver, c, 500, true)).toEqual({ x: 9, y: 9 });
    expect(remotePos(resolver, c, 100000, true)).toEqual({ x: 9, y: 9 });
  });

  it('S7T-REM-ROW-LEGACY: with an empty snapshot ring, a remote still renders its AUTHORITATIVE row tile', () => {
    // The legacy prev/latest arm (ADR-0090 backward compat) is a SECOND interpolation
    // call site. WRONG IMPL KILLED: a reduced-motion arm placed inside the
    // `snapshots.length > 0` branch only — every fixture in §§1-9 of this file uses
    // `snapshots: []`, so a one-arm fix would leave the whole legacy path animating.
    const resolver = new RenderResolver(STEP_MS);
    const c = remoteDecoupled(false);

    // FIXTURE SELF-CHECK — same decoupling, different arm.
    expect(c.snapshots.length).toBe(0); // really the legacy interpolate arm
    expect(c.row.tileX).not.toBe(c.latest.tileX);
    expect(c.row.tileY).not.toBe(c.latest.tileY);
    expect(c.row.tileX).not.toBe(c.prev!.tileX);

    // now=0 clamps to prev (4,5); now=500 and now=100000 HOLD at (5,5).
    expect(remotePos(resolver, c, 0, true)).toEqual({ x: 9, y: 9 });
    expect(remotePos(resolver, c, 500, true)).toEqual({ x: 9, y: 9 });
    expect(remotePos(resolver, c, 100000, true)).toEqual({ x: 9, y: 9 });
  });

  it('S7T-ZONE: reduced motion does not bypass the zone filter — off-zone characters stay out', () => {
    // WRONG IMPL KILLED: a reduced-motion arm hoisted ABOVE the
    // `currentZoneId` continue (or above the isOwn split). The store also holds the zone the
    // player has just left while its set lingers, so that lands another zone's characters on
    // screen — a visible cross-zone leak that only shows up in production.
    const resolver = new RenderResolver(STEP_MS);
    const own = ownRowAt(9, 9); // zoneId 1
    const remote = remoteDecoupled(true); // zoneId 1

    const offZone = resolver.resolve(
      makeInput({
        characters: [own, remote],
        ownEntityId: OWN_ID,
        predicted: makePredicted(3, 7),
        snapped: false,
        now: 500,
        currentZoneId: 2, // neither character is in zone 2
        reduceMotion: true,
      }),
    );
    expect(offZone).toEqual([]);
    expect(offZone.find((e) => e.entityId === OWN_ID)).toBeUndefined();
    expect(offZone.find((e) => e.entityId === REMOTE_ID)).toBeUndefined();

    // ANTI-VACUITY: the same call with the MATCHING zone renders both characters, so
    // the emptiness above is the filter doing its job and not a broken fixture, a
    // throw, or a resolver that dropped everything.
    const onZone = resolver.resolve(
      makeInput({
        characters: [own, remote],
        ownEntityId: OWN_ID,
        predicted: makePredicted(3, 7),
        snapped: false,
        now: 500,
        currentZoneId: 1,
        reduceMotion: true,
      }),
    );
    expect(onZone.length).toBe(2);
    // ... and both are still rendered the reduced-motion way (own = predicted tile,
    // remote = row tile), so this test also fails on a resolver that survives the
    // filter but forgets the flag.
    const ownOut = onZone.find((e) => e.entityId === OWN_ID);
    const remoteOut = onZone.find((e) => e.entityId === REMOTE_ID);
    expect(ownOut).toBeDefined();
    expect(remoteOut).toBeDefined();
    expect({ x: ownOut!.x, y: ownOut!.y }).toEqual({ x: 3, y: 7 });
    expect({ x: remoteOut!.x, y: remoteOut!.y }).toEqual({ x: 9, y: 9 });
  });

  it('S7T-FACING: reduced motion keeps own action/facing from predicted and remote action/facing from the row', () => {
    // The RM arm changes POSITION only. WRONG IMPL KILLED: an arm that returns early
    // with a whole RenderEntity of its own and copies the wrong sprite state into it
    // (own action/facing sourced from c.row, or remote sourced from `predicted`) —
    // the own character would animate the server's stale walk cycle instead of the
    // predicted one, which is the same desync class as reading c.row for position.
    const resolver = new RenderResolver(STEP_MS);
    const own = ownRowAt(9, 9); // row: action 'Walking', facing 'East'
    const remote = remoteDecoupled(false); // row: action 'Walking', facing 'East'
    const remoteIdle: StoredCharacter = {
      ...remote,
      row: { ...remote.row, action: 'Idle', facing: 'West' },
    };

    const entities = resolver.resolve(
      makeInput({
        characters: [own, remoteIdle],
        ownEntityId: OWN_ID,
        predicted: makePredicted(3, 7, 'Jumping', 'North'),
        snapped: false,
        now: 500,
        reduceMotion: true,
      }),
    );

    const ownOut = entities.find((e) => e.entityId === OWN_ID);
    const remoteOut = entities.find((e) => e.entityId === REMOTE_ID);
    expect(ownOut).toBeDefined();
    expect(remoteOut).toBeDefined();

    expect(ownOut!.action).toBe('Jumping'); // from predicted, never from c.row
    expect(ownOut!.facing).toBe('North');
    expect(remoteOut!.action).toBe('Idle'); // from c.row, never from predicted
    expect(remoteOut!.facing).toBe('West');

    // and the positions still follow the reduced-motion contract, so this test reds
    // pre-impl for the right reason instead of passing on the untouched passthrough.
    expect({ x: ownOut!.x, y: ownOut!.y }).toEqual({ x: 3, y: 7 });
    expect({ x: remoteOut!.x, y: remoteOut!.y }).toEqual({ x: 9, y: 9 });
  });

  it('S7T-BACKCOMPAT: an input with NO reduceMotion field renders exactly the pre-S7 fractional position', () => {
    // The optional-field ratchet. GREEN both before and after
    // the implementation, on purpose: it is what proves the new field is genuinely
    // optional with a `false` default, so the ~30 existing inline ResolveInput
    // literals in this file and the single production call site in main.ts keep their
    // byte-identical behaviour.
    // WRONG IMPLS KILLED: `reduceMotion = true` as the default; a REQUIRED field
    // (which would make `undefined` fall through as falsy today but is unfixable
    // inside this slice's touch set); and any restructuring of the pinned line-91
    // condition that changes what a plain step does.
    const resolver = new RenderResolver(STEP_MS);
    const char = makeChar(OWN_ID, 0, 0, 0);

    // NOTE: these three calls deliberately do NOT go through the ownPos helper — the
    // helper always passes the field, and the whole point here is its ABSENCE.
    const frame = (now: number, x: number): { readonly x: number; readonly y: number } => {
      const entities = resolver.resolve(
        makeInput({
          characters: [char],
          ownEntityId: OWN_ID,
          predicted: makePredicted(x, 0),
          snapped: false,
          now,
        }),
      );
      const own = entities.find((e) => e.entityId === OWN_ID);
      expect(own, 'the own entity must be in the resolver output').toBeDefined();
      return { x: own!.x, y: own!.y };
    };

    frame(0, 0); // seed at (0,0)
    frame(0, 1); // step 0->1 at t=0
    // exactly 0.5 — the same value §1 of this file has pinned since M8.6b
    expect(frame(100, 1)).toEqual({ x: 0.5, y: 0 });
  });
});

// ---------------------------------------------------------------------------
// 12. np-a: a remote on a straight walk keeps walking between late steps
// ---------------------------------------------------------------------------
//
// Rows go through a REAL AuthoritativeStore(200) into RenderResolver(200), frame by frame, at
// the adaptive delay the store's jitter estimate gives (every scenario says how its delay is
// set). The contract the expected values are worked from, per remote per frame:
//   delay = adaptiveInterpDelayMs(jitterEwma, 200); renderTime = now - delay; window = 600 ms
//   walk  = walkOf(positionChanges, turnedInPlace, now, 200, 600)
//   target: interpolateHistory(snapshots, renderTime, 200, walk ? 600 : undefined); when the
//     walk is straight, renderTime > latest.receivedAt and `walkable(latest + ahead)`, instead
//     latest + min(0.5, (renderTime - latest.receivedAt) / cadence) along the walk
//   position: the target on first sight / after a snap / after reset() / on a clock earlier than
//     the last frame's / when it is REMOTE_SNAP_TILES (2) or more (Manhattan) from the last drawn
//     position, else the last drawn position moved toward it by at most (now - lastNow) / 200
//     tiles (a frame at the same `now` stays put); then, on a straight walk, any component of
//     the move backward along the walk is removed
//   action: 'Walking' for an Idle row while the remote is not drawn on the row's tile
// "Timing facts" for the base walk A@1000 (0,0), B@1200 (1,0), C@1400 (2,0), all East, delay
// 280: the render clock passes C at now 1680; continuation adds one tile per 200 ms up to +0.5
// at 1780; the window ends at 2000 (C's arrival + 600); the settle back takes 100 ms. A row
// meant to land while the walk is continued at +0.5 arrives at 1790 (390 ms after C).

describe('np-a remote continuation and slew (real store into the resolver)', () => {
  const EPS = 1e-9;
  const OPEN = (): boolean => true;

  type Facing = StoreCharacter['facing'];
  type Action = StoreCharacter['action'];

  function row(
    entityId: bigint,
    tileX: number,
    tileY: number,
    facing: Facing = 'East',
    action: Action = 'Walking',
    zoneId = 1,
    // A player walking with a direction held: its walk is continued (wr261204-w.5).
    held = true,
  ): StoreCharacter {
    return {
      entityId,
      zoneId,
      tileX,
      tileY,
      facing,
      action,
      moveStartedAtMs: 0n,
      moveQueue: [],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      held,
    };
  }

  interface Arrival {
    readonly at: number;
    readonly row: StoreCharacter;
  }
  interface Drawn {
    readonly now: number;
    readonly x: number;
    readonly y: number;
    readonly action: string;
    /** The stored character the frame was resolved from. */
    readonly c: StoredCharacter;
  }
  interface RunOpts {
    readonly from: number;
    readonly to: number;
    readonly frameMs: number;
    readonly walkable?: (tileX: number, tileY: number) => boolean;
    /** Hand the resolver `{ ...stored, jitterEwma: 0 }`: delay pinned at one STEP_MS plus the flat buffer. */
    readonly pinDelay?: boolean;
  }

  /** Apply each arrival at its own wall clock, before the first frame at or after it, and
   *  resolve a frame every `frameMs` from `from` to `to`. Returns every entity's frames. */
  function run(arrivals: readonly Arrival[], o: RunOpts): Map<bigint, Drawn[]> {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    let next = 0;
    const out = new Map<bigint, Drawn[]>();
    for (let i = 0; o.from + i * o.frameMs <= o.to; i++) {
      const now = o.from + i * o.frameMs;
      while (next < queue.length && queue[next]!.at <= now) {
        store.upsertCharacter(queue[next]!.row, queue[next]!.at);
        next++;
      }
      const held = [...store.characters()];
      const characters = o.pinDelay === true ? held.map((c) => ({ ...c, jitterEwma: 0 })) : held;
      const entities = resolver.resolve({
        characters,
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
        walkable: o.walkable,
      });
      for (const c of characters) {
        const e = entities.find((d) => d.entityId === c.row.entityId);
        expect(e, `entity ${c.row.entityId} drawn at ${now}`).toBeDefined();
        const list = out.get(c.row.entityId) ?? [];
        list.push({ now, x: e!.x, y: e!.y, action: e!.action, c });
        out.set(c.row.entityId, list);
      }
    }
    expect(next, 'every arrival was applied').toBe(queue.length);
    return out;
  }

  function track(m: Map<bigint, Drawn[]>, id: bigint): Drawn[] {
    const t = m.get(id);
    expect(t, `frames for ${id}`).toBeDefined();
    return t!;
  }

  function frameAt(t: readonly Drawn[], now: number): Drawn {
    const f = t.find((d) => d.now === now);
    expect(f, `a frame at ${now}`).toBeDefined();
    return f!;
  }

  /** One East step per arrival time: tile k at times[k], on row y. */
  function walkEast(id: bigint, times: readonly number[], y = 0, x0 = 0): Arrival[] {
    return times.map((at, k) => ({ at, row: row(id, x0 + k, y) }));
  }

  /** No sampled move faster than one tile per STEP_MS (Manhattan), from frame `from` on. */
  function expectBoundedSpeed(t: readonly Drawn[], label: string, from = 1): void {
    for (let i = Math.max(1, from); i < t.length; i++) {
      const a = t[i - 1]!;
      const b = t[i]!;
      const moved = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
      expect(
        moved,
        `${label}: ${a.now}->${b.now} moved (${a.x}, ${a.y}) -> (${b.x}, ${b.y})`,
      ).toBeLessThanOrEqual((b.now - a.now) / STEP_MS + EPS);
    }
  }

  /** Manhattan distance from p to the axis-aligned segment a-b. */
  function toSegment(
    p: { readonly x: number; readonly y: number },
    a: { readonly tileX: number; readonly tileY: number },
    b: { readonly tileX: number; readonly tileY: number },
  ): number {
    const cx = Math.min(Math.max(p.x, Math.min(a.tileX, b.tileX)), Math.max(a.tileX, b.tileX));
    const cy = Math.min(Math.max(p.y, Math.min(a.tileY, b.tileY)), Math.max(a.tileY, b.tileY));
    return Math.abs(p.x - cx) + Math.abs(p.y - cy);
  }

  /** Whether p lies on the polyline through the ring's tiles (the authoritative path). */
  function onPath(
    p: { readonly x: number; readonly y: number },
    ring: readonly { readonly tileX: number; readonly tileY: number }[],
  ): boolean {
    if (ring.length === 1) return toSegment(p, ring[0]!, ring[0]!) <= EPS;
    for (let i = 1; i < ring.length; i++) {
      if (toSegment(p, ring[i - 1]!, ring[i]!) <= EPS) return true;
    }
    return false;
  }

  // --- np-a.1 -------------------------------------------------------------------------------

  it("keeps walking past its newest tile, in the walk's direction, once the render clock passes it [np-a.1]", () => {
    // Steps exactly STEP_MS apart: every jitter sample deviates 0, the estimate stays 0 and the
    // delay is pinned at adaptiveInterpDelayMs(0, 200) = 280 (the 80 ms flat buffer included).
    // The render clock passes C (1400) at now 1680. The cadence is max(200, 1400 - 1200) = 200,
    // so x = 2 + (now - 1680) / 200 up to the 0.5 cap at 1780, then 2.5 to the end of the window
    // (2000). The 10 ms frames move 0.05 tile each: exactly the slew budget, so the drawn
    // position is the continued target.
    const t = track(
      run(walkEast(9n, [1000, 1200, 1400]), { from: 1000, to: 2000, frameMs: 10, walkable: OPEN }),
      9n,
    );
    for (const f of t) expect(adaptiveInterpDelayMs(f.c.jitterEwma, STEP_MS)).toBe(280);
    for (const f of t.filter((d) => d.now >= 1680 && d.now <= 1780)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(2 + (f.now - 1680) / 200, 9);
      expect(f.y).toBeCloseTo(0, 12);
    }
    for (const f of t.filter((d) => d.now >= 1780 && d.now <= 2000)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(2.5, 9);
    }
  });

  it("continues at the walk's own observed cadence, not at one tile per STEP_MS [np-a.1]", () => {
    // Steps 300 ms apart: A@1000, B@1300, C@1600; the resolver is handed jitterEwma 0, so the
    // delay is pinned at 280 (200 + the 80 ms flat buffer). Cadence = max(200, 1600 - 1300) = 300 ms per tile.
    // Before C, each new bracket starts ahead of the held position and the slew
    // (0.05 / 10 ms frame) closes the gap before the render clock passes C.
    // The render clock passes C at now 1880; then x = 2 + (now - 1880) / 300 (e.g. 2.2667 at
    // 1960; a one-tile-per-STEP_MS continuation would read 2.4 there), capped at 2.5 from 2030 to
    // the end of the window (1600 + 600 = 2200).
    const t = track(
      run(walkEast(9n, [1000, 1300, 1600]), {
        from: 1000,
        to: 2200,
        frameMs: 10,
        walkable: OPEN,
        pinDelay: true,
      }),
      9n,
    );
    for (const f of t.filter((d) => d.now >= 1880 && d.now <= 2030)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(2 + (f.now - 1880) / 300, 9);
    }
    for (const f of t.filter((d) => d.now >= 2030 && d.now <= 2200)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(2.5, 9);
    }
  });

  // --- np-a.2 -------------------------------------------------------------------------------

  it('is drawn at most half a tile (Manhattan) past its newest tile, and does reach that half tile [np-a.2]', () => {
    // Cadence 200 (natural, delay 280) and cadence 300 (pinned delay 280), each at 10 ms and
    // 50 ms frames. The cap is reached at 1780 (cadence 200) / 2030 (cadence 300) and held to
    // the window's end, so either frame grid samples it.
    const cases = [
      { times: [1000, 1200, 1400], pinDelay: false, to: 2000 },
      { times: [1000, 1300, 1600], pinDelay: true, to: 2200 },
    ];
    for (const k of cases) {
      for (const frameMs of [10, 50]) {
        const t = track(
          run(walkEast(9n, k.times), {
            from: 1000,
            to: k.to,
            frameMs,
            walkable: OPEN,
            pinDelay: k.pinDelay,
          }),
          9n,
        );
        let farthest = Number.NEGATIVE_INFINITY;
        for (const f of t) {
          const past = f.x - f.c.latest.tileX;
          farthest = Math.max(farthest, past);
          if (past > 0) {
            const d = Math.abs(f.x - f.c.latest.tileX) + Math.abs(f.y - f.c.latest.tileY);
            expect(
              d,
              `cadence case ${k.times}, ${frameMs} ms frames, at ${f.now}`,
            ).toBeLessThanOrEqual(0.5 + EPS);
          }
        }
        expect(farthest, `cadence case ${k.times}, ${frameMs} ms frames`).toBeGreaterThanOrEqual(
          0.5 - EPS,
        );
      }
    }
  });

  it('holds short of a tile the walkability predicate rejects, while a walk toward an accepted tile is continued [np-a.2]', () => {
    // Two remotes walk east in step: 9n on row 0 toward (3,0), which the predicate rejects; 10n on
    // row 1 toward (3,1), which it accepts. Delay 280 (steps exactly 200 apart).
    const walkable = (x: number, y: number): boolean => !(x === 3 && y === 0);
    const m = run(
      [...walkEast(9n, [1000, 1200, 1400], 0), ...walkEast(10n, [1000, 1200, 1400], 1)],
      {
        from: 1000,
        to: 2000,
        frameMs: 10,
        walkable,
      },
    );
    const blocked = track(m, 9n);
    const open = track(m, 10n);
    for (const f of blocked) {
      expect(f.x, `9n never past its newest tile (at ${f.now})`).toBeLessThanOrEqual(2 + EPS);
    }
    expect(frameAt(blocked, 2000).x).toBeCloseTo(2, 9);
    expect(Math.max(...open.map((f) => f.x)), '10n is continued').toBeCloseTo(2.5, 9);
  });

  it('is never continued without a walkability predicate [np-a.2]', () => {
    const t = track(
      run(walkEast(9n, [1000, 1200, 1400]), { from: 1000, to: 2000, frameMs: 10 }),
      9n,
    );
    for (const f of t) expect(f.x, `x at ${f.now}`).toBeLessThanOrEqual(2 + EPS);
    expect(frameAt(t, 2000).x).toBeCloseTo(2, 9);
  });

  it('walkableIn agrees with TileMap.isWalkable on every tile of a grid and on its border [np-a.2]', () => {
    // An 8 x 3 grid (even width) whose pattern is not symmetric under an x/y swap, row-major
    // (# walkable). Off-grid coordinates land on other rows' indices: (-1, 2) reads index 15, a
    // walkable tile of row 1, and (0, 0.5) on width 8 reads index 4, a walkable tile of row 0.
    //   y=0: # . # . # # . .
    //   y=1: . # # . . # . #
    //   y=2: # # . # . # # .
    const walkable = [...'#.#.##...##..#.###.#.##.'].map((ch) => ch === '#');
    const raw = {
      zone_id: 3,
      width: 8,
      height: 3,
      walkable,
      grass: walkable.map(() => false),
    };
    const map = TileMap.fromRaw(raw);
    const pred = walkableIn(raw);
    let trues = 0;
    for (let y = -1; y <= 3; y++) {
      for (let x = -1; x <= 8; x++) {
        expect(pred(x, y), `(${x}, ${y})`).toBe(map.isWalkable(x, y));
        if (pred(x, y)) trues++;
      }
    }
    expect(trues, 'every walkable tile inside the grid, and no other').toBe(13);
    // A fractional coordinate is never a tile.
    for (const [x, y] of [
      [1.5, 0],
      [0, 1.5],
      [0, 0.5],
      [0, 0.25],
      [-0.5, 1],
    ] as const) {
      expect(pred(x, y), `(${x}, ${y})`).toBe(false);
      expect(map.isWalkable(x, y)).toBe(false);
    }
  });

  it('a walk toward the edge of the map is not continued off it; one toward the inside is [np-a.2]', () => {
    // A 4 x 2 open grid through walkableIn. 9n walks east on row 0 to (3,0): the tile ahead,
    // (4,0), is outside the map. 10n walks west on row 1 to (1,1): the tile ahead, (0,1), is
    // inside, so it is continued to x = 0.5.
    const grid = { width: 4, height: 2, walkable: Array.from({ length: 8 }, () => true) };
    const m = run(
      [
        ...walkEast(9n, [1000, 1200, 1400], 0, 1),
        { at: 1000, row: row(10n, 3, 1, 'West') },
        { at: 1200, row: row(10n, 2, 1, 'West') },
        { at: 1400, row: row(10n, 1, 1, 'West') },
      ],
      { from: 1000, to: 2000, frameMs: 10, walkable: walkableIn(grid) },
    );
    const edge = track(m, 9n);
    for (const f of edge) expect(f.x, `9n at ${f.now}`).toBeLessThanOrEqual(3 + EPS);
    expect(frameAt(edge, 2000).x).toBeCloseTo(3, 9);
    expect(Math.min(...track(m, 10n).map((f) => f.x)), '10n is continued west').toBeCloseTo(0.5, 9);
  });

  // --- np-a.3 -------------------------------------------------------------------------------

  /** A small seeded LCG (Numerical Recipes constants): deterministic arrival jitter. */
  function lcg(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s;
    };
  }

  const STEPS = 24;
  const SETTLED_FROM = 16; // sample from the 17th step on
  const exact400 = Array.from({ length: STEPS }, (_, k) => 1000 + 400 * k);
  const alternating: number[] = [1000];
  for (let k = 1; k < STEPS; k++) alternating.push(alternating[k - 1]! + (k % 2 === 1 ? 390 : 410));
  const rand = lcg(0x5eed);
  const seeded = Array.from({ length: STEPS }, (_, k) =>
    k === 0 ? 1000 : 1000 + 400 * k + ((rand() % 21) - 10),
  );

  /** A straight walk east with an Idle same-tile row 200 ms after each step. */
  function walkWithIdleRows(id: bigint, times: readonly number[]): Arrival[] {
    const out: Arrival[] = [];
    times.forEach((at, k) => {
      out.push({ at, row: row(id, k, 0, 'East', 'Walking') });
      out.push({ at: at + 200, row: row(id, k, 0, 'East', 'Idle') });
    });
    return out;
  }

  for (const [name, times] of [
    ['exactly 400 ms', exact400],
    ['alternating 390 / 410 ms', alternating],
    ['400 ms +- seeded 10 ms', seeded],
  ] as const) {
    it(`steps two STEP_MS apart (${name}) with Idle rows between them advance without a 100 ms stand-still, drawn Walking [np-a.3]`, () => {
      // Every step interval deviates ~200 ms from STEP_MS, so the estimate climbs toward 200 and
      // the delay reaches its 500 ms cap within a dozen steps; sampling starts at step 16.
      // Settled: renderTime = now - 500 trails the newest step (next step <= 420 ms later) by more
      // than 80 ms, every bracket spans 380..420 ms (<= the 600 ms walk span, so it is lerped,
      // never re-anchored), and the lerp moves at most 16 / 380 = 0.042 tile per 16 ms frame,
      // inside the 0.08 slew budget: the drawn position rises every frame. It is never on the
      // row's tile (it trails it by more than a quarter tile), so an Idle row is drawn Walking.
      // Frames run one 16 ms frame past the last scheduled arrival (the Idle row 200 ms after
      // the last step), so every arrival is applied. Sampling stops at that Idle row: with the
      // delay at 500 the render clock is then still 300 ms short of the last step, so the walk
      // is still under way (interpolated, never held) over the whole sampled range.
      const lastStep = times[STEPS - 1]!;
      const t = track(
        run(walkWithIdleRows(9n, times), {
          from: times[0]!,
          to: lastStep + 200 + 16,
          frameMs: 16,
          walkable: OPEN,
        }),
        9n,
      );
      const sampled = t.filter((f) => f.now >= times[SETTLED_FROM]! && f.now <= lastStep + 200);
      expect(
        sampled.length,
        'ANTI-VACUITY: frames sampled after the estimate settles',
      ).toBeGreaterThan(100);
      const last = sampled[sampled.length - 1]!;
      expect(last.now, 'the last sample is after the last step arrived').toBeGreaterThan(lastStep);

      // The drawn position first: it advances every frame and is drawn Walking.
      let runStart = sampled[0]!;
      let longestStill = 0;
      for (let i = 1; i < sampled.length; i++) {
        const a = sampled[i - 1]!;
        const b = sampled[i]!;
        expect(b.x, `never backward (${a.now} -> ${b.now})`).toBeGreaterThanOrEqual(a.x - EPS);
        expect(b.y).toBeCloseTo(0, 12);
        const still = Math.abs(b.x - a.x) + Math.abs(b.y - a.y) <= EPS;
        if (!still) runStart = b;
        longestStill = Math.max(longestStill, b.now - runStart.now);
      }
      expect(longestStill, 'longest stand-still (ms)').toBeLessThan(100);
      expect(last.x - sampled[0]!.x, 'advances along the walk').toBeGreaterThan(6);
      for (const f of sampled) expect(f.action, `action at ${f.now}`).toBe('Walking');

      // The store side of the same criterion: one snapshot per tile, and an estimate taken from
      // the step intervals alone has settled the delay at its 500 ms cap.
      expect(
        last.c.snapshots.map((sn) => sn.tileX),
        'one snapshot per tile',
      ).toEqual([STEPS - 4, STEPS - 3, STEPS - 2, STEPS - 1]);
      for (const f of sampled) {
        expect(
          adaptiveInterpDelayMs(f.c.jitterEwma, STEP_MS),
          `the delay has settled at its cap by ${f.now}`,
        ).toBe(500);
      }
    });
  }

  // --- np-a.4 -------------------------------------------------------------------------------

  it('with no position change within the window, returns to the newest tile within one STEP_MS, no faster than one tile per STEP_MS, and then shows the row action [np-a.4]', () => {
    // The base walk (delay 280) plus an Idle row on C's tile at 1600. Continued to 2.5 by 1780;
    // the window ends at 2000 (C + 600); from 2010 the target is C's tile and the 0.05-per-frame
    // slew brings 2.5 back to 2 by 2100, inside 2000 + STEP_MS. Drawn Walking while off the
    // tile, Idle once on it.
    const t = track(
      run([...walkEast(9n, [1000, 1200, 1400]), { at: 1600, row: row(9n, 2, 0, 'East', 'Idle') }], {
        from: 1000,
        to: 2400,
        frameMs: 10,
        walkable: OPEN,
      }),
      9n,
    );
    expect(Math.max(...t.map((f) => f.x)), 'ANTI-VACUITY: it was continued').toBeCloseTo(2.5, 9);
    expectBoundedSpeed(t, 'settle');
    const back = t.find((f) => f.now > 2000 && Math.abs(f.x - 2) <= EPS);
    expect(back, 'back on the newest tile').toBeDefined();
    expect(back!.now).toBeLessThanOrEqual(2000 + STEP_MS);
    for (const f of t.filter((d) => d.now >= 2000 + STEP_MS)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(2, 9);
      expect(f.y).toBeCloseTo(0, 12);
      expect(f.action, `action at ${f.now}`).toBe('Idle');
    }
    for (const f of t.filter((d) => d.now >= 1700 && d.now <= 2000)) {
      expect(f.action, `action off the tile at ${f.now}`).toBe('Walking');
    }
  });

  it('a walk at two STEP_MS per step that stops settles back onto its last tile the same way [np-a.4]', () => {
    // 16 steps 400 ms apart with Idle rows (delay settled at 500 by the end); the last step is
    // tile 15 at 7000, its Idle row at 7200. The render clock passes 7000 at now 7500 and the
    // remote is continued at the 400 ms cadence until the window ends at 7600 (+0.25 tile);
    // then it returns to 15 well before 7600 + STEP_MS and shows Idle.
    const times = exact400.slice(0, 16);
    const t = track(
      run(walkWithIdleRows(9n, times), { from: 1000, to: 8200, frameMs: 16, walkable: OPEN }),
      9n,
    );
    expect(
      Math.max(...t.filter((f) => f.now > 7000).map((f) => f.x)),
      'ANTI-VACUITY: it was continued past tile 15',
    ).toBeGreaterThan(15.1);
    expectBoundedSpeed(t, 'walk and settle');
    for (const f of t.filter((d) => d.now >= 7600 + STEP_MS)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(15, 9);
      expect(f.action, `action at ${f.now}`).toBe('Idle');
    }
  });

  // --- np-a.5 -------------------------------------------------------------------------------

  for (const [name, contradiction] of [
    ['a reversal', row(9n, 1, 0, 'West')],
    ['a perpendicular turn', row(9n, 2, 1, 'South')],
    ['a same-tile turn', row(9n, 2, 0, 'North', 'Idle')],
  ] as const) {
    it(`after ${name} it stays within half a tile of its last segment, moves no faster than one tile per STEP_MS and reaches the authoritative path within one STEP_MS [np-a.5]`, () => {
      // The base walk, continued to 2.5 by 1780; the contradicting row arrives at 1790.
      // Reversal: D (1,0) West. Interval 390 -> estimate 23.75 -> delay 327.5; a turn, so not
      //   continued; the target is the C->D lerp, 2 - 62.5/390 = 1.84 at 1790, heading for 1.
      // Perpendicular: D (2,1) South, the same delay; the target (2, 0.16) at 1790; the slew goes
      //   x first (its corner (2,0) is a tile centre), so it walks back along y = 0 to (2,0).
      // Same-tile turn: (2,0) facing North; no snapshot, no jitter sample; the target holds C.
      // Each way the drawn position goes from (2.5, 0) to x = 2 in 10 frames (1880), on the path.
      const t = track(
        run([...walkEast(9n, [1000, 1200, 1400]), { at: 1790, row: contradiction }], {
          from: 1000,
          to: 2400,
          frameMs: 10,
          walkable: OPEN,
        }),
        9n,
      );
      expect(frameAt(t, 1780).x, 'ANTI-VACUITY: continued when the row arrives').toBeCloseTo(
        2.5,
        9,
      );
      const after = t.filter((f) => f.now >= 1790);
      for (const f of after) {
        const ring = f.c.snapshots;
        const d = toSegment(f, ring[ring.length - 2]!, ring[ring.length - 1]!);
        expect(
          d,
          `distance from the last segment at ${f.now} (${f.x}, ${f.y})`,
        ).toBeLessThanOrEqual(0.5 + EPS);
      }
      expectBoundedSpeed(
        t.filter((f) => f.now >= 1780),
        name,
      );
      const reached = after.find((f) => onPath(f, f.c.snapshots));
      expect(reached, 'reaches the authoritative path').toBeDefined();
      expect(reached!.now).toBeLessThanOrEqual(1790 + STEP_MS);
    });
  }

  // --- np-a.6 -------------------------------------------------------------------------------

  for (const dAt of [1790, 1850, 1990]) {
    it(`a same-direction step arriving while continued (${dAt - 1400} ms after the last) never draws it backward [np-a.6]`, () => {
      // The base walk, continued to 2.5 by 1780, then D (3,0) East at dAt. 1850 and 1990 make
      // brackets of 450 and 590 ms, past REANCHOR_SPAN_STEPS (2) x STEP_MS = 400.
      // D at 1790: interval 390 -> estimate 23.75 -> delay 327.5; the C->D target is 2.16 at 1790,
      //   behind the drawn 2.5, which therefore waits (it is not past the newest tile, 3) until
      //   the target passes 2.5 at 1922.5, then walks on, continued to 3.5 by 2312.5.
      // D at 1850: delay 342.5, cadence 450, at 3.5 by 2417.5. D at 1990: delay 377.5, cadence
      //   590, at 3.38 on its last frame. Each is still continued at its last frame, dAt + 600.
      const t = track(
        run(walkEast(9n, [1000, 1200, 1400, dAt]), {
          from: 1000,
          to: dAt + 600,
          frameMs: 10,
          walkable: OPEN,
        }),
        9n,
      );
      expect(frameAt(t, dAt - 10).x, 'ANTI-VACUITY: continued when D arrives').toBeCloseTo(2.5, 9);
      const walked = t.filter((f) => f.now >= 1600);
      for (let i = 1; i < walked.length; i++) {
        const a = walked[i - 1]!;
        const b = walked[i]!;
        expect(b.x, `never backward (${a.now}: ${a.x} -> ${b.now}: ${b.x})`).toBeGreaterThanOrEqual(
          a.x - EPS,
        );
        expect(b.y).toBeCloseTo(0, 12);
      }
      expect(walked[walked.length - 1]!.x, 'walks on past D').toBeGreaterThan(3);
    });
  }

  it('a south walk with a late same-direction step is never drawn backward along y [np-a.6]', () => {
    // The base walk turned south: (0,0)@1000, (0,1)@1200, (0,2)@1400, continued to y = 2.5 by
    // 1780; D (0,3) at 1790. The C->D target is y = 2.16 at 1790 (delay 327.5), behind the drawn
    // 2.5, so the remote waits; continued to 3.5 by 2312.5.
    const south = [1000, 1200, 1400, 1790].map((at, k) => ({ at, row: row(9n, 0, k, 'South') }));
    const t = track(run(south, { from: 1000, to: 2390, frameMs: 10, walkable: OPEN }), 9n);
    expect(frameAt(t, 1780).y, 'ANTI-VACUITY: continued when D arrives').toBeCloseTo(2.5, 9);
    const walked = t.filter((f) => f.now >= 1600);
    for (let i = 1; i < walked.length; i++) {
      const a = walked[i - 1]!;
      const b = walked[i]!;
      expect(b.y, `never backward (${a.now}: ${a.y} -> ${b.now}: ${b.y})`).toBeGreaterThanOrEqual(
        a.y - EPS,
      );
      expect(b.x).toBeCloseTo(0, 12);
    }
    expect(walked[walked.length - 1]!.y, 'walks on past D').toBeGreaterThan(3);
  });

  it('a burst of steps followed by a late step never draws it backward, not even by a jump to the target [np-a.6]', () => {
    // First sight (0,0) at 0, then East steps to x = 1..7 arriving at 1442, 1852, four at 3516
    // (one burst) and 3968; 18 ms frames from 1012, so one frame falls in [3963.2, 3968): after
    // the render clock reaches 3516 and before the 3968 step arrives (the 3964 frame).
    // Estimate: 26.25 after 1852 (410 ms), the burst's first step gated (1664 ms), then three
    // 0 ms samples: 47.97, 66.97, 83.60 (delay 447.2 with the 80 ms flat buffer). The burst leaves the ring [3,4,5,6], all stamped 3516;
    // the render clock clamps to the oldest snapshot (3) until it reaches 3516 at 3963.2, when
    // the target (6, continued) is 2+ tiles ahead and the remote is drawn at it (6.004 at 3964).
    // The step at 3968 evicts 3 and moves the estimate to 104.65 (delay 489.3): at 3982 the render
    // clock (3492.7) is before the new oldest snapshot, so the target is 4, two tiles back. The
    // straight walk (East, 0 then 452 ms apart) drops that backward move; a frame or two later
    // the target is ahead again. Checked from the burst to the end of the window after the last
    // step (3968 + 600).
    const times = [1442, 1852, 3516, 3516, 3516, 3516, 3968];
    const arrivals = [
      { at: 0, row: row(9n, 0, 0) },
      ...times.map((at, k) => ({ at, row: row(9n, k + 1, 0) })),
    ];
    const t = track(run(arrivals, { from: 1012, to: 4568, frameMs: 18, walkable: OPEN }), 9n);
    // ANTI-VACUITY: the case this test exists for happens. The remote is drawn at the far target
    // at 3964, and at 3982 the plain interpolation target falls two tiles behind it.
    expect(adaptiveInterpDelayMs(frameAt(t, 3964).c.jitterEwma, STEP_MS)).toBeCloseTo(447.2, 1);
    expect(frameAt(t, 3964).x, 'drawn at the far target').toBeGreaterThan(6);
    const behind = frameAt(t, 3982);
    const target = interpolateHistory(
      behind.c.snapshots,
      3982 - adaptiveInterpDelayMs(behind.c.jitterEwma, STEP_MS),
      STEP_MS,
    );
    expect(target.x, 'the target falls behind the drawn position').toBeLessThan(behind.x - 1.5);
    const checked = t.filter((f) => f.now >= 3516 && f.now <= 3968 + 600);
    expect(checked.length, 'ANTI-VACUITY: frames from the burst on').toBeGreaterThan(50);
    for (let i = 1; i < checked.length; i++) {
      const a = checked[i - 1]!;
      const b = checked[i]!;
      expect(b.x, `never backward (${a.now}: ${a.x} -> ${b.now}: ${b.x})`).toBeGreaterThanOrEqual(
        a.x - EPS,
      );
    }
    expect(checked[checked.length - 1]!.x, 'walks on past the last step').toBeGreaterThan(7);
  });

  // --- the jump to a far target (REMOTE_SNAP_TILES = 2) ---------------------------------------

  it('a remote two or more tiles behind its target is drawn at the target on that frame [np-a.5]', () => {
    // First sight (0,0)@1000, then three one-tile steps in one burst at 3000. The first is gated
    // (2000 ms idle); the two burst intervals (0 ms, deviation 200) give 25, then 46.875: delay
    // 373.75 (with the 80 ms flat buffer). Ring [0@1000, 1@3000, 2@3000, 3@3000]. The 0->1
    // bracket is re-anchored to [2800, 3000], so x = (renderTime - 2800) / 200 from now 3173.75,
    // 0.05 per 10 ms frame (the slew budget): 0.98125 at 3370. At 3380 the render clock (3006.25) reaches 3000 and the
    // target is the newest snapshot, 3: 2.02 tiles away, so the remote is drawn at 3 at once.
    // No walkability predicate: never continued.
    const arrivals = [
      { at: 1000, row: row(9n, 0, 0) },
      { at: 3000, row: row(9n, 1, 0) },
      { at: 3000, row: row(9n, 2, 0) },
      { at: 3000, row: row(9n, 3, 0) },
    ];
    const t = track(run(arrivals, { from: 1000, to: 3600, frameMs: 10 }), 9n);
    expect(adaptiveInterpDelayMs(frameAt(t, 3380).c.jitterEwma, STEP_MS)).toBe(373.75);
    expect(frameAt(t, 3370).x).toBeCloseTo(0.98125, 9);
    expect(frameAt(t, 3380).x, 'drawn at the far target on the frame it jumps').toBeCloseTo(3, 9);
  });

  it('a remote less than two tiles behind its target is walked there at no more than one tile per STEP_MS [np-a.5]', () => {
    // As above with a two-step burst: ring [0@1000, 1@3000, 2@3000], estimate 25, delay 330.
    // x = (renderTime - 2800) / 200 from now 3130: 0.95 at 3320. At 3330 the render clock reaches
    // 3000 and the target is 2, 1.05 tiles away: walked, 1.0 at 3330, on 2 by 3530.
    const arrivals = [
      { at: 1000, row: row(9n, 0, 0) },
      { at: 3000, row: row(9n, 1, 0) },
      { at: 3000, row: row(9n, 2, 0) },
    ];
    const t = track(run(arrivals, { from: 1000, to: 3600, frameMs: 10 }), 9n);
    expect(adaptiveInterpDelayMs(frameAt(t, 3330).c.jitterEwma, STEP_MS)).toBe(330);
    expect(frameAt(t, 3320).x).toBeCloseTo(0.95, 9);
    expect(frameAt(t, 3330).x, 'walked toward the near target').toBeCloseTo(1, 9);
    expectBoundedSpeed(t, 'two-step burst');
    expect(frameAt(t, 3600).x).toBeCloseTo(2, 9);
  });

  // --- the action rule ----------------------------------------------------------------------

  it('a same-tile row with another action than Idle is drawn with that action while the remote is off its tile [np-a.4]', () => {
    // The base walk, continued to 2.5 by 1780; a same-tile row (2,0) facing East with action
    // Jumping at 1790 (not a turn: the walk stays continued, at 2.5, to the window's end, 2000).
    const t = track(
      run(
        [...walkEast(9n, [1000, 1200, 1400]), { at: 1790, row: row(9n, 2, 0, 'East', 'Jumping') }],
        { from: 1000, to: 2000, frameMs: 10, walkable: OPEN },
      ),
      9n,
    );
    for (const f of t.filter((d) => d.now >= 1790)) {
      expect(f.x, `off its tile at ${f.now}`).toBeCloseTo(2.5, 9);
      expect(f.action, `action at ${f.now}`).toBe('Jumping');
    }
  });

  // --- a turn in place ends the straight walk ------------------------------------------------

  it('after a turn in place and back, the remote is never drawn off its tile again [np-a.5]', () => {
    // The base walk to (2,0) at 1400, then same-tile Idle rows facing South at 1600 and East
    // again at 1800, and one more East row at 1900 (an ordinary write with an unchanged facing,
    // inside the window that ends at 2000). The South row lands at 1600 and the render clock
    // passes C at 1680 (at 1670 it is 1390, x 1.95, still short of C): from then the walk is a
    // turn in place (not continuable); neither facing East again nor a later row with the same
    // facing undoes it. The target holds (2,0); the drawn position is on it from 1680 on.
    const t = track(
      run(
        [
          ...walkEast(9n, [1000, 1200, 1400]),
          { at: 1600, row: row(9n, 2, 0, 'South', 'Idle') },
          { at: 1800, row: row(9n, 2, 0, 'East', 'Idle') },
          { at: 1900, row: row(9n, 2, 0, 'East', 'Idle') },
        ],
        { from: 1000, to: 2400, frameMs: 10, walkable: OPEN },
      ),
      9n,
    );
    expect(frameAt(t, 1670).x, 'still short of C at 1670').toBeCloseTo(1.95, 9);
    for (const f of t.filter((d) => d.now >= 1680)) {
      expect(f.x, `on its tile at ${f.now}`).toBeCloseTo(2, 9);
      expect(f.y).toBeCloseTo(0, 12);
      expect(f.action, `action at ${f.now}`).toBe('Idle');
    }
  });

  // --- reset() and a clock that moves backward ---------------------------------------------

  /** The base walk through a real store, frames every 10 ms from 1000 to `until` (continued to
   *  2.5 by 1780; the window ends at 2000, then it settles back: 2.45 at 2010). Returns the
   *  store, the resolver and a one-frame resolver for remote 9n. */
  function baseWalkUntil(until: number): {
    readonly frame: (now: number) => number;
    readonly resolver: RenderResolver;
  } {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue = walkEast(9n, [1000, 1200, 1400]);
    const frame = (now: number): number => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      const out = resolver.resolve({
        characters: [...store.characters()],
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
        walkable: OPEN,
      });
      const e = out.find((d) => d.entityId === 9n);
      expect(e, `drawn at ${now}`).toBeDefined();
      return e!.x;
    };
    for (let now = 1000; now <= until; now += 10) frame(now);
    return { frame, resolver };
  }

  it('after reset(), the next frame draws a remote at its target instead of walking it there [np-a.4]', () => {
    // At 2010 the window has ended (2010 - 1400 > 600): the target is (2,0) and the drawn
    // position, walking back from 2.5 at 0.05 per frame, is 2.45. After reset() the 2020 frame
    // has no last drawn position, so it draws the target, 2 (walking on would give 2.40).
    const w = baseWalkUntil(2000);
    expect(w.frame(2010), 'precondition: settling back from 2.5').toBeCloseTo(2.45, 9);
    w.resolver.reset();
    expect(w.frame(2020), 'drawn at the target after reset()').toBeCloseTo(2, 9);
    expect(w.frame(2030)).toBeCloseTo(2, 9);
  });

  it('a frame whose clock is earlier than the last frame draws the remote at its target, and later frames walk on [np-a.4]', () => {
    // At 2010 the target is (2,0) and the drawn position 2.45. A frame at 2005 (a clock 5 ms
    // earlier): 2005 - 1400 = 605 > 600, so the target is still (2,0), and the frame draws it
    // exactly. A negative travel budget, (2005 - 2010) / 200 = -0.025, would instead move the
    // remote away from its target, to 2.475. The next forward frame (2015) stays on (2,0).
    const w = baseWalkUntil(2000);
    expect(w.frame(2010), 'precondition: settling back from 2.5').toBeCloseTo(2.45, 9);
    expect(w.frame(2005), 'drawn at the target for the earlier clock').toBeCloseTo(2, 9);
    expect(w.frame(2015), 'later frames walk on from there').toBeCloseTo(2, 9);
  });

  // --- a walk that turns every step ----------------------------------------------------------

  it('a walk that turns a corner every step keeps moving: no 100 ms stand-still once the estimate settles [np-a.3]', () => {
    // East, South, East, South, ... from (0,0), steps 450 ms apart (24 steps). Walking (one-tile
    // steps within the window) but never straight, so never continued; brackets of 450 ms are
    // inside the 600 ms walk span, so they are lerped, not re-anchored. Every interval deviates
    // 250 ms: the delay reaches its 500 ms cap after 5 samples. Settled, the render clock trails
    // the newest step by 50 ms or more, and the lerp moves 16 / 450 = 0.036 tile per frame,
    // inside the 0.08 slew budget: the drawn position moves every frame.
    const N = 24;
    const arrivals: Arrival[] = [{ at: 1000, row: row(9n, 0, 0) }];
    for (let k = 1; k <= N; k++) {
      const east = k % 2 === 1;
      arrivals.push({
        at: 1000 + 450 * k,
        row: row(9n, Math.ceil(k / 2), Math.floor(k / 2), east ? 'East' : 'South'),
      });
    }
    const lastAt = 1000 + 450 * N;
    const t = track(run(arrivals, { from: 1000, to: lastAt, frameMs: 16, walkable: OPEN }), 9n);
    const sampled = t.filter((f) => f.now >= 1000 + 450 * 12);
    expect(
      sampled.length,
      'ANTI-VACUITY: frames sampled after the estimate settles',
    ).toBeGreaterThan(100);
    for (const f of sampled) {
      expect(adaptiveInterpDelayMs(f.c.jitterEwma, STEP_MS), `delay at ${f.now}`).toBe(500);
    }
    let runStart = sampled[0]!;
    let longestStill = 0;
    for (let i = 1; i < sampled.length; i++) {
      const a = sampled[i - 1]!;
      const b = sampled[i]!;
      const still = Math.abs(b.x - a.x) + Math.abs(b.y - a.y) <= EPS;
      if (!still) runStart = b;
      longestStill = Math.max(longestStill, b.now - runStart.now);
    }
    expect(longestStill, 'longest stand-still (ms)').toBeLessThan(100);
    const first = sampled[0]!;
    const last = sampled[sampled.length - 1]!;
    expect(last.x + last.y - (first.x + first.y), 'advances along the walk').toBeGreaterThan(8);
  });

  // --- np-a.7 -------------------------------------------------------------------------------

  /** The held baseline for a frame: interpolation at the adaptive delay, then HOLD. */
  function heldBaseline(f: Drawn): { readonly x: number; readonly y: number } {
    return interpolateHistory(
      f.c.snapshots,
      f.now - adaptiveInterpDelayMs(f.c.jitterEwma, STEP_MS),
      STEP_MS,
    );
  }

  function expectHeldBaseline(frames: readonly Drawn[], label: string): void {
    for (const f of frames) {
      const want = heldBaseline(f);
      expect(f.x, `${label}: x at ${f.now}`).toBeCloseTo(want.x, 9);
      expect(f.y, `${label}: y at ${f.now}`).toBeCloseTo(want.y, 9);
      expect(f.x, `${label}: never past the newest tile at ${f.now}`).toBeLessThanOrEqual(
        f.c.latest.tileX + EPS,
      );
    }
  }

  it('a lone step after a long idle renders as a held remote: one STEP_MS slide, then HOLD on the new tile [np-a.7]', () => {
    // (5,5) since 1000, one step to (6,5) at 6000: one position change, not a walk. The idle gap
    // is gated out of the estimate, delay 280; the re-anchored slide moves 16/200 = 0.08 tile
    // per 16 ms frame, exactly the slew budget, so the drawn position is the held baseline.
    const t = track(
      run(
        [
          { at: 1000, row: row(9n, 5, 5) },
          { at: 6000, row: row(9n, 6, 5) },
        ],
        { from: 5900, to: 6450, frameMs: 16, walkable: OPEN },
      ),
      9n,
    );
    expectHeldBaseline(t, 'lone step');
    expect(t[t.length - 1]!.x).toBeCloseTo(6, 9);
  });

  it('two same-direction steps 1000 ms apart (an NPC wandering) render as a held remote and come to rest on the newest tile [np-a.7]', () => {
    // 1000 ms between position changes is more than the 600 ms window: not a walk. Every interval
    // is gated (> 600), delay 280; each step is a hold-then-slide (0.08 tile / frame).
    // The Idle row at 3100 lands mid-slide: drawn Walking until the remote is on (2,0) at 3280.
    const t = track(
      run([...walkEast(9n, [1000, 2000, 3000]), { at: 3100, row: row(9n, 2, 0, 'East', 'Idle') }], {
        from: 1000,
        to: 3600,
        frameMs: 16,
        walkable: OPEN,
      }),
      9n,
    );
    expectHeldBaseline(t, 'wander');
    for (const f of t) {
      const onTile = Math.abs(f.x - f.c.row.tileX) <= EPS && Math.abs(f.y - f.c.row.tileY) <= EPS;
      const want = f.c.row.action === 'Idle' && !onTile ? 'Walking' : f.c.row.action;
      expect(f.action, `action at ${f.now}`).toBe(want);
    }
    for (const f of t.filter((d) => d.now >= 3280)) {
      expect(f.x).toBeCloseTo(2, 9);
      expect(f.action).toBe('Idle');
    }
  });

  it('after a zone change it renders as a held remote: drawn on the new tile at once, then interpolation and HOLD [np-a.7]', () => {
    // The base walk in zone 1, then (3,0)@1600 and (4,0)@1800 in zone 2. The zone change is a
    // snap (the record empties), so the second zone-2 step is a lone step: interpolated
    // 3 -> 4 over 1880..2080 at delay 280, then HOLD at 4, never continued.
    const t = track(
      run(
        [
          ...walkEast(9n, [1000, 1200, 1400]),
          { at: 1600, row: row(9n, 3, 0, 'East', 'Walking', 2) },
          { at: 1800, row: row(9n, 4, 0, 'East', 'Walking', 2) },
        ],
        { from: 1000, to: 2400, frameMs: 16, walkable: OPEN },
      ),
      9n,
    );
    const zone2 = t.filter((f) => f.c.row.zoneId === 2);
    expect(zone2.length, 'ANTI-VACUITY: frames after the zone change').toBeGreaterThan(40);
    expect(zone2[0]!.x, 'drawn on the new zone tile at once').toBeCloseTo(3, 9);
    expectHeldBaseline(zone2, 'zone change');
    expect(zone2[zone2.length - 1]!.x).toBeCloseTo(4, 9);
  });

  // --- wr261204-w.5: the newest row's `held` gates the continued walk ------------------------
  //
  // The base walk A@1000 (0,0), B@1200 (1,0), C@1400 (2,0), delay 280: the render clock passes C
  // at 1680, a continued walk reaches the cap at 1780 and the window ends at 2000.

  /** The base walk East of `id` on row `y`, every row's `held` as given. */
  function baseWalk(id: bigint, held: boolean, y = 0): Arrival[] {
    return [1000, 1200, 1400].map((at, k) => ({
      at,
      row: row(id, k, y, 'East', 'Walking', 1, held),
    }));
  }

  it('a straight walk whose newest row is held is drawn past its tile, by more than 0 and at most CONTINUE_MAX_TILES, inside the window [wr261204-w.5]', () => {
    const t = track(
      run(baseWalk(9n, true), { from: 1000, to: 2000, frameMs: 10, walkable: OPEN }),
      9n,
    );
    for (const f of t) {
      expect(
        f.x - f.c.latest.tileX,
        `at most the cap past its tile at ${f.now}`,
      ).toBeLessThanOrEqual(CONTINUE_MAX_TILES + EPS);
      expect(f.y).toBeCloseTo(0, 12);
    }
    expect(frameAt(t, 1730).x, 'a quarter tile past at 1730').toBeCloseTo(2.25, 9);
    for (const f of t.filter((d) => d.now >= 1780 && d.now <= 2000)) {
      expect(f.x, `at the cap at ${f.now}`).toBeCloseTo(2 + CONTINUE_MAX_TILES, 9);
    }
  });

  it('the same walk whose rows are not held is never drawn past its tile on any frame, and holds on it [wr261204-w.5]', () => {
    const t = track(
      run(baseWalk(9n, false), { from: 1000, to: 2400, frameMs: 10, walkable: OPEN }),
      9n,
    );
    for (const f of t) {
      expect(f.x, `never past its newest tile at ${f.now}`).toBeLessThanOrEqual(
        f.c.latest.tileX + EPS,
      );
      expect(f.y).toBeCloseTo(0, 12);
    }
    expect(frameAt(t, 1670).x, 'still short of C at 1670').toBeCloseTo(1.95, 9);
    for (const f of t.filter((d) => d.now >= 1680)) {
      expect(f.x, `on its newest tile at ${f.now}`).toBeCloseTo(2, 9);
    }
  });

  it('a north walk whose rows are not held is never drawn past its tile, while the same walk held is continued north [wr261204-w.5]', () => {
    // (0,3)@1000, (0,2)@1200, (0,1)@1400 facing North: the render clock passes (0,1) at 1680.
    const north = (held: boolean): Arrival[] =>
      [1000, 1200, 1400].map((at, k) => ({
        at,
        row: row(9n, 0, 3 - k, 'North', 'Walking', 1, held),
      }));
    const free = track(
      run(north(false), { from: 1000, to: 2400, frameMs: 10, walkable: OPEN }),
      9n,
    );
    for (const f of free) {
      expect(f.y, `never past its newest tile at ${f.now}`).toBeGreaterThanOrEqual(
        f.c.latest.tileY - EPS,
      );
      expect(f.x).toBeCloseTo(0, 12);
    }
    expect(frameAt(free, 1670).y, 'still short of (0,1) at 1670').toBeCloseTo(1.05, 9);
    for (const f of free.filter((d) => d.now >= 1680)) {
      expect(f.y, `on its newest tile at ${f.now}`).toBeCloseTo(1, 9);
    }
    const held = track(run(north(true), { from: 1000, to: 2000, frameMs: 10, walkable: OPEN }), 9n);
    expect(Math.min(...held.map((f) => f.y)), 'the held walk is continued north').toBeCloseTo(
      1 - CONTINUE_MAX_TILES,
      9,
    );
  });

  it('a row that is not held and turns in place ends a continued walk on the frame it arrives: drawn on the tile, not walked back [wr261204-w.5]', () => {
    // Continued to 2.5 by 1780; at 1790 a same-tile row (2,0) facing North, Idle, not held: the
    // player tapped North and let go, so the walk is no longer straight.
    const t = track(
      run([...baseWalk(9n, true), { at: 1790, row: row(9n, 2, 0, 'North', 'Idle', 1, false) }], {
        from: 1000,
        to: 2400,
        frameMs: 10,
        walkable: OPEN,
      }),
      9n,
    );
    expect(frameAt(t, 1780).x, 'ANTI-VACUITY: continued when the row arrives').toBeCloseTo(
      2 + CONTINUE_MAX_TILES,
      9,
    );
    for (const f of t.filter((d) => d.now >= 1790)) {
      expect(f.x, `on its tile at ${f.now}`).toBeCloseTo(2, 9);
      expect(f.y).toBeCloseTo(0, 12);
    }
  });

  it('a row that is not held for the same tile ends a continued walk on the frame it arrives: drawn on the tile from then on, never past it and never behind it [wr261204-w.5]', () => {
    // Continued to 2.5 by 1780; at 1790 a same-tile row (2,0) East Walking, not held.
    const t = track(
      run([...baseWalk(9n, true), { at: 1790, row: row(9n, 2, 0, 'East', 'Walking', 1, false) }], {
        from: 1000,
        to: 2400,
        frameMs: 10,
        walkable: OPEN,
      }),
      9n,
    );
    expect(frameAt(t, 1780).x, 'ANTI-VACUITY: continued when the row arrives').toBeCloseTo(
      2 + CONTINUE_MAX_TILES,
      9,
    );
    const after = t.filter((f) => f.now >= 1790);
    expect(after.length, 'frames after the row').toBeGreaterThan(60);
    for (const f of after) {
      expect(f.x, `not past its tile at ${f.now}`).toBeLessThanOrEqual(2 + EPS);
      expect(f.x, `not behind its tile at ${f.now}`).toBeGreaterThanOrEqual(2 - EPS);
      expect(f.y).toBeCloseTo(0, 12);
    }
  });

  it('rows that are not held still interpolate between tiles: the remote walks forward to its newest tile at the delay [wr261204-w.5]', () => {
    // Delay 280: from 1280 to 1680 the render clock runs from A to C, x = (now - 1280) / 200.
    const t = track(
      run(baseWalk(9n, false), { from: 1000, to: 2000, frameMs: 10, walkable: OPEN }),
      9n,
    );
    for (const f of t.filter((d) => d.now >= 1280 && d.now <= 1680)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo((f.now - 1280) / 200, 9);
    }
    expect(frameAt(t, 1580).x, 'between B and C').toBeCloseTo(1.5, 9);
    expect(frameAt(t, 2000).x, 'on its newest tile').toBeCloseTo(2, 9);
  });

  it('an NPC that is never held holds on its tile while a held player walking beside it is continued [wr261204-w.5]', () => {
    // 10n (an NPC, held false) on row 0 and 11n (a player, held true) on row 1 walk in step.
    const m = run([...baseWalk(10n, false, 0), ...baseWalk(11n, true, 1)], {
      from: 1000,
      to: 2400,
      frameMs: 10,
      walkable: OPEN,
    });
    const npc = track(m, 10n);
    const player = track(m, 11n);
    for (const f of npc) {
      expect(f.x, `the NPC never past its tile at ${f.now}`).toBeLessThanOrEqual(
        f.c.latest.tileX + EPS,
      );
    }
    expect(frameAt(npc, 1670).x, 'the NPC still short of its tile at 1670').toBeCloseTo(1.95, 9);
    for (const f of npc.filter((d) => d.now >= 1680)) {
      expect(f.x, `the NPC on its tile at ${f.now}`).toBeCloseTo(2, 9);
    }
    expect(frameAt(player, 1800).x, 'the player is continued').toBeCloseTo(
      2 + CONTINUE_MAX_TILES,
      9,
    );
  });
});

// ---------------------------------------------------------------------------
// 13. whyRemote: the resolver's own account of how each remote was drawn
// ---------------------------------------------------------------------------
//
// Every branch test asserts the reported branch together with the drawn-position fact that
// defines it, so a branch read from anything but what the resolver did fails. Delay 280 unless a
// test says otherwise (the store's jitter estimate stays 0 for steps exactly 200 ms apart).

describe('whyRemote: the branch, delay and last cause of each remote drawn', () => {
  const MOVER = 9n;
  const STANDER = 8n;
  const OPEN = (): boolean => true;

  type Facing = StoreCharacter['facing'];
  type Action = StoreCharacter['action'];
  type Drawn = ReturnType<RenderResolver['resolve']>[number];

  interface Arrival {
    readonly at: number;
    readonly row: StoreCharacter;
  }
  interface Seen {
    readonly e: Drawn;
    readonly w: RemoteWhy;
  }

  function row(
    entityId: bigint,
    tileX: number,
    tileY: number,
    facing: Facing = 'East',
    action: Action = 'Walking',
    zoneId = 1,
  ): StoreCharacter {
    return {
      entityId,
      zoneId,
      tileX,
      tileY,
      facing,
      action,
      moveStartedAtMs: 0n,
      moveQueue: [],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      // A player walking with a direction held: its walk is continued (wr261204-w.5).
      held: true,
    };
  }

  function draw(
    resolver: RenderResolver,
    characters: readonly StoredCharacter[],
    now: number,
    extra: Partial<ResolveInput> = {},
  ): Drawn[] {
    return resolver.resolve(makeInput({ characters, now, ...extra }));
  }

  function entity(out: readonly Drawn[], id: bigint): Drawn {
    const e = out.find((d) => d.entityId === id);
    expect(e, `entity ${id} drawn`).toBeDefined();
    return e!;
  }

  function account(e: Drawn): RemoteWhy {
    const w = whyRemote(e);
    expect(w, `an account for entity ${e.entityId}`).toBeDefined();
    return w!;
  }

  /** One frame over everything the store holds; returns remote `id` and its account. */
  function frame(
    resolver: RenderResolver,
    store: AuthoritativeStore,
    now: number,
    id: bigint,
    extra: Partial<ResolveInput> = {},
  ): Seen {
    const e = entity(draw(resolver, [...store.characters()], now, extra), id);
    return { e, w: account(e) };
  }

  /** One frame over a single hand-built character; returns it and its account. */
  function frameOf(resolver: RenderResolver, c: StoredCharacter, now: number): Seen {
    const e = entity(draw(resolver, [c], now), c.row.entityId);
    return { e, w: account(e) };
  }

  /** A store holding the given rows of MOVER, each applied at its own arrival time. */
  function storeWith(arrivals: readonly Arrival[]): AuthoritativeStore {
    const store = new AuthoritativeStore(STEP_MS);
    for (const a of arrivals) store.upsertCharacter(a.row, a.at);
    return store;
  }

  /** MOVER walks East A(0,0)@1000, B(1,0)@1200, C(2,0)@1400 (plus `more`), drawn every 10 ms
   *  from 1000 to `until`. Continued from now 1680 up to 2.5 at 1780; the window ends at 2000. */
  function walkEastUntil(
    until: number,
    walkable: ResolveInput['walkable'],
    more: readonly Arrival[] = [],
  ): {
    readonly store: AuthoritativeStore;
    readonly step: (now: number) => Seen;
    readonly seen: readonly Seen[];
  } {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue: Arrival[] = [
      { at: 1000, row: row(MOVER, 0, 0) },
      { at: 1200, row: row(MOVER, 1, 0) },
      { at: 1400, row: row(MOVER, 2, 0) },
      ...more,
    ].sort((a, b) => a.at - b.at);
    const seen: Seen[] = [];
    const step = (now: number): Seen => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      const s = frame(resolver, store, now, MOVER, { walkable });
      seen.push(s);
      return s;
    };
    for (let now = 1000; now <= until; now += 10) step(now);
    return { store, step, seen };
  }

  // --- hold, and the delay in use -----------------------------------------------------------

  /** Rows (4,5)@1000 and (5,5)@1200; at now 2000 the render clock (2000 - delay) is past the
   *  newest row for every delay, so the target is the newest tile. The second frame is walked
   *  onto the tile it was already drawn on: 'hold', at `delay`. */
  function expectHeldPastNewestAt(jitter: number, delay: number): void {
    const stored = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1200, row: row(MOVER, 5, 5) },
    ]).character(MOVER)!;
    const c: StoredCharacter = { ...stored, jitterEwma: jitter };
    const resolver = new RenderResolver(STEP_MS);
    frameOf(resolver, c, 2000);
    const { e, w } = frameOf(resolver, c, 2010);
    expect(w.branch).toBe('hold');
    expect(e.x).toBe(5);
    expect(e.y).toBe(5);
    expect(w.delayMs).toBe(delay);
  }

  // Pins the default delay: 200 + the 80 ms flat buffer.
  it('a ring character with jitter 0 past its newest row is held on its tile at a delay of 280 ms [wr261204-v.4] [wr261204-y14.1]', () => {
    expectHeldPastNewestAt(0, 280);
  });

  it.each([
    { jitter: 50, delay: 380 },
    { jitter: -100, delay: 100 },
    { jitter: 1000, delay: 500 },
  ])('a ring character with jitter $jitter past its newest row is held on its tile at a delay of $delay ms [wr261204-v.4]', ({
    jitter,
    delay,
  }) => {
    expectHeldPastNewestAt(jitter, delay);
  });

  it('the delay reported is the one the frame was drawn at: jitter 50 draws the ring 380 ms back [wr261204-v.4]', () => {
    // At now 1480 a 380 ms delay (with the 80 ms flat buffer) puts the render clock at 1100,
    // halfway from (4,5)@1000 to (5,5)@1200: x 4.5. At 280 ms it would be the newest tile, x 5.
    const stored = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1200, row: row(MOVER, 5, 5) },
    ]).character(MOVER)!;
    const c: StoredCharacter = { ...stored, jitterEwma: 50 };
    const resolver = new RenderResolver(STEP_MS);
    frameOf(resolver, c, 1470);
    const { e, w } = frameOf(resolver, c, 1480);
    expect(w.delayMs).toBe(380);
    expect(e.x).toBeCloseTo(4.5, 9);
    expect(w.branch).toBe('interpolate');
  });

  it('a legacy character (no snapshot ring) is held at the fixed 200 ms delay, whatever its jitter [wr261204-v.4]', () => {
    // prev (4,5)@800, latest (5,5)@1000, snapshots empty: the two-snapshot path at the fixed
    // delay. Its jitter (50) would give 380 on the ring path; the legacy path ignores it.
    const c: StoredCharacter = { ...makeChar(MOVER, 5, 5, 1000, 4, 5, 800), jitterEwma: 50 };
    expect(c.snapshots.length).toBe(0);
    const resolver = new RenderResolver(STEP_MS);
    frameOf(resolver, c, 1400);
    const { e, w } = frameOf(resolver, c, 1410);
    expect(w.delayMs).toBe(200);
    expect(w.branch).toBe('hold');
    expect(e.x).toBe(5);
    expect(e.y).toBe(5);
  });

  // --- interpolate, and the holds before the newest row --------------------------------------

  it('a remote drawn strictly between two held rows reports interpolate [wr261204-v.4]', () => {
    // (4,5)@1000, (5,5)@1200. At 1390 the render clock is 1110: x 4.55, between the rows.
    const store = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1200, row: row(MOVER, 5, 5) },
    ]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1380, MOVER);
    const { e, w } = frame(resolver, store, 1390, MOVER);
    expect(e.x).toBeGreaterThan(4);
    expect(e.x).toBeLessThan(5);
    expect(e.x).toBeCloseTo(4.55, 9);
    expect(w.branch).toBe('interpolate');
  });

  it('a remote clamped at its oldest row (the render clock before it) reports hold, on the oldest tile [wr261204-v.4]', () => {
    // (4,5)@1000, (5,5)@1100: the 100 ms interval deviates 100 from a step, jitter 12.5, delay
    // 305. At 1110 the render clock is 805, before the oldest row: drawn on (4,5), not (5,5).
    const store = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1100, row: row(MOVER, 5, 5) },
    ]);
    expect(store.character(MOVER)!.latest.tileX).toBe(5);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1100, MOVER);
    const { e, w } = frame(resolver, store, 1110, MOVER);
    expect(e.x).toBe(4);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('hold');
  });

  it('a remote in the dead zone of an idle gap reports hold on the older tile, and interpolate once the slide opens [wr261204-v.4]', () => {
    // (4,5)@1000, then (5,5)@2000: a 1000 ms bracket (more than two steps, one position change:
    // no walk) re-anchors to [1800, 2000]. At now 2080 the render clock is 1800, on the dead
    // zone's edge: drawn on (4,5). At 2180 (render clock 1900) it is halfway: x 4.5.
    const store = storeWith([{ at: 1000, row: row(MOVER, 4, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1990, MOVER);
    store.upsertCharacter(row(MOVER, 5, 5), 2000);
    const dead = frame(resolver, store, 2080, MOVER);
    expect(dead.e.x).toBe(4);
    expect(dead.w.branch).toBe('hold');
    const sliding = frame(resolver, store, 2180, MOVER);
    expect(sliding.e.x).toBeCloseTo(4.5, 9);
    expect(sliding.w.branch).toBe('interpolate');
  });

  // --- continue ---------------------------------------------------------------------------

  it('a straight walk past its newest arrival, toward a walkable tile, reports continue, drawn past the newest tile [wr261204-v.4]', () => {
    // At 1730 the render clock is 1450, 50 ms past C(2,0)@1400: continued to 2.25.
    const { seen } = walkEastUntil(1730, OPEN);
    const { e, w } = seen[seen.length - 1]!;
    expect(e.x).toBeGreaterThan(2);
    expect(e.x).toBeCloseTo(2.25, 9);
    expect(e.y).toBe(0);
    expect(w.branch).toBe('continue');
  });

  it('the same walk with the next tile not walkable reports hold, on the newest tile [wr261204-v.4]', () => {
    const blocked = (x: number, y: number): boolean => !(x === 3 && y === 0);
    const { seen } = walkEastUntil(1710, blocked);
    const { e, w } = seen[seen.length - 1]!;
    expect(e.x).toBe(2);
    expect(e.y).toBe(0);
    expect(w.branch).toBe('hold');
  });

  it('the same walk with no walkability predicate reports hold, on the newest tile [wr261204-v.4]', () => {
    const { seen } = walkEastUntil(1710, undefined);
    const { e, w } = seen[seen.length - 1]!;
    expect(e.x).toBe(2);
    expect(e.y).toBe(0);
    expect(w.branch).toBe('hold');
  });

  // --- slew -------------------------------------------------------------------------------

  it('a target the step budget cannot reach in the frame reports slew, drawn short of it [wr261204-v.4]', () => {
    // Continued to 2.5 by 1780; a same-tile row facing South at 1790 is a turn in place: the
    // target falls back to (2,0), half a tile away, and a 10 ms frame walks 0.05 of it: 2.45.
    const w = walkEastUntil(1780, OPEN, [{ at: 1790, row: row(MOVER, 2, 0, 'South', 'Idle') }]);
    expect(w.seen[w.seen.length - 1]!.e.x).toBeCloseTo(2.5, 9);
    const { e, w: why } = w.step(1790);
    expect(e.x).toBeGreaterThan(2);
    expect(e.x).toBeCloseTo(2.45, 9);
    expect(why.branch).toBe('slew');
  });

  it("a slew that reaches its target reports the target's kind, never place [wr261204-v.4]", () => {
    // From 2.05 at 1710, the 1810 frame has a 0.5-tile budget and reaches (2,0): held there.
    const w = walkEastUntil(1700, OPEN, [{ at: 1710, row: row(MOVER, 2, 0, 'South', 'Idle') }]);
    expect(w.step(1710).w.branch).toBe('slew');
    const { e, w: why } = w.step(1810);
    expect(e.x).toBe(2);
    expect(e.y).toBe(0);
    expect(why.branch).toBe('hold');
  });

  it('a target that steps back along a straight walk reports slew, and the remote does not move backward [wr261204-v.4]', () => {
    // Drawn at 2.5 at 1780. D(3,0) arrives 390 ms after C: jitter 23.75, delay 327.5, render
    // clock 1462.5 at 1790, inside C..D: the target is 2 + 62.5 / 390 (about 2.16), behind the
    // drawn position. The remote waits at 2.5 instead of walking back toward it.
    const w = walkEastUntil(1780, OPEN, [{ at: 1790, row: row(MOVER, 3, 0) }]);
    const before = w.seen[w.seen.length - 1]!.e.x;
    expect(before).toBeCloseTo(2.5, 9);
    const { e, w: why } = w.step(1790);
    expect(e.x).toBeGreaterThanOrEqual(before - 1e-9);
    expect(e.x).toBeCloseTo(2.5, 9);
    expect(why.branch).toBe('slew');
  });

  // --- place ------------------------------------------------------------------------------

  it('a remote drawn for the first time reports place; the next frame of the same entry and tile reports hold [wr261204-v.4]', () => {
    // Both frames draw (5,5) from the same store entry: only the frame before tells them apart.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    const first = frame(resolver, store, 1000, MOVER);
    const second = frame(resolver, store, 1010, MOVER);
    expect(second.w.character).toBe(first.w.character);
    expect([first.e.x, first.e.y]).toEqual([5, 5]);
    expect([second.e.x, second.e.y]).toEqual([5, 5]);
    expect(first.w.branch).toBe('place');
    expect(second.w.branch).toBe('hold');
  });

  it('a remote 2 tiles (Manhattan) from its new target reports place, drawn exactly on the target [wr261204-v.4]', () => {
    // A diagonal step (5,5) -> (6,6) is no store snap (one tile per axis) but 2 tiles Manhattan.
    // At 1480 the render clock (1200) has reached the new row. From 1190 to 1480 the step budget
    // is 1.45 tiles, so a walked remote would fall short.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1190, MOVER);
    store.upsertCharacter(row(MOVER, 6, 6), 1200);
    expect(store.character(MOVER)!.prev).toBeDefined();
    const { e, w } = frame(resolver, store, 1480, MOVER);
    expect(e.x).toBe(6);
    expect(e.y).toBe(6);
    expect(w.branch).toBe('place');
  });

  it('a one-tile step under the same frames is walked onto its target: hold, not place [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1190, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5), 1200);
    const { e, w } = frame(resolver, store, 1480, MOVER);
    expect(e.x).toBe(6);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('hold');
  });

  it('a store snap (no prev) one tile from where it was drawn reports place, drawn on the new tile [wr261204-v.4]', () => {
    // A zone change one tile over: the store drops prev. Walked, 20 ms would move it 0.1 tile.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1190, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5, 'East', 'Walking', 2), 1200);
    expect(store.character(MOVER)!.prev).toBeUndefined();
    const { e, w } = frame(resolver, store, 1210, MOVER);
    expect(e.x).toBe(6);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('place');
  });

  it('a frame whose clock ran backward, drawn elsewhere before, reports place on the target [wr261204-v.4]', () => {
    // At 2010 the window has ended: target (2,0), drawn 2.45 settling back. A frame at 2005
    // draws the target at once.
    const w = walkEastUntil(2010, OPEN);
    const settling = w.seen[w.seen.length - 1]!;
    expect(settling.e.x).toBeCloseTo(2.45, 9);
    expect(settling.w.branch).toBe('slew');
    const { e, w: why } = w.step(2005);
    expect(e.x).toBe(2);
    expect(why.branch).toBe('place');
  });

  // --- reduced motion ---------------------------------------------------------------------

  it('under reduced motion a remote reports reduced-motion with delay 0, drawn on its row tile while the ring would interpolate [wr261204-v.4]', () => {
    const store = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1200, row: row(MOVER, 5, 5) },
    ]);
    const c = store.character(MOVER)!;
    expect(interpolateHistory(c.snapshots, 1300 - 200, STEP_MS).x).toBe(4.5);
    const resolver = new RenderResolver(STEP_MS);
    const { e, w } = frame(resolver, store, 1300, MOVER, { reduceMotion: true });
    expect(e.x).toBe(5);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('reduced-motion');
    expect(w.delayMs).toBe(0);
  });

  it('a first-ever frame under reduced motion has cause first-frame [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    const { w } = frame(resolver, store, 1300, MOVER, { reduceMotion: true });
    expect(w.lastCause).toEqual({
      at: 1300,
      from: undefined,
      to: 'reduced-motion',
      cause: 'first-frame',
    });
  });

  it('the first frame after reduced motion turns off reports place, caused by reduced-motion [wr261204-v.4]', () => {
    // At 1390 the render clock is 1110 (a 280 ms delay): the target is x 4.55, drawn there at once.
    const store = storeWith([
      { at: 1000, row: row(MOVER, 4, 5) },
      { at: 1200, row: row(MOVER, 5, 5) },
    ]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1370, MOVER, { reduceMotion: true });
    frame(resolver, store, 1380, MOVER, { reduceMotion: true });
    const { e, w } = frame(resolver, store, 1390, MOVER);
    expect(e.x).toBeCloseTo(4.55, 9);
    expect(w.branch).toBe('place');
    expect(w.lastCause).toEqual({
      at: 1390,
      from: 'reduced-motion',
      to: 'place',
      cause: 'reduced-motion',
    });
  });

  it('turning reduced motion on over the same store entry is caused by reduced-motion, not the clock [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    expect(frame(resolver, store, 1010, MOVER).w.branch).toBe('hold');
    const { w } = frame(resolver, store, 1020, MOVER, { reduceMotion: true });
    expect(w.lastCause).toEqual({
      at: 1020,
      from: 'hold',
      to: 'reduced-motion',
      cause: 'reduced-motion',
    });
  });

  // --- lastCause --------------------------------------------------------------------------

  /** MOVER stands on (5,5) from 1000 (frames 1000 place, 1010 hold), steps to (6,5) at 1200;
   *  the 1300 frame interpolates (render clock 1020: x 5.1). */
  function standThenStep(): {
    readonly store: AuthoritativeStore;
    readonly resolver: RenderResolver;
    readonly stepped: Seen;
  } {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5), 1200);
    return { store, resolver, stepped: frame(resolver, store, 1300, MOVER) };
  }

  it("a remote's first frame records a first-frame change at the frame clock [wr261204-v.4]", () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    const { w } = frame(resolver, store, 1234, MOVER);
    expect(w.lastCause).toEqual({ at: 1234, from: undefined, to: 'place', cause: 'first-frame' });
  });

  it('a branch change on a frame that reads a new store entry is caused by the row [wr261204-v.4]', () => {
    const { stepped } = standThenStep();
    expect(stepped.e.x).toBeCloseTo(5.1, 9); // render clock 1300 − 280 = 1020
    expect(stepped.w.branch).toBe('interpolate');
    expect(stepped.w.lastCause).toEqual({
      at: 1300,
      from: 'hold',
      to: 'interpolate',
      cause: 'row',
    });
  });

  it('a branch change over the same store entry is caused by the clock [wr261204-v.4]', () => {
    // No row after 1200: the 1310 and 1500 frames read the 1300 frame's entry. At 1500 the
    // render clock (1220) is past the newest row: held on (6,5).
    const { store, resolver, stepped } = standThenStep();
    frame(resolver, store, 1310, MOVER);
    const held = frame(resolver, store, 1500, MOVER);
    expect(held.w.character).toBe(stepped.w.character);
    expect(held.e.x).toBe(6);
    expect(held.w.branch).toBe('hold');
    expect(held.w.lastCause).toEqual({
      at: 1500,
      from: 'interpolate',
      to: 'hold',
      cause: 'clock',
    });
  });

  it('the last change is carried unchanged over later frames of the same branch [wr261204-v.4]', () => {
    const { store, resolver } = standThenStep();
    frame(resolver, store, 1310, MOVER);
    const change = { at: 1500, from: 'interpolate', to: 'hold', cause: 'clock' };
    expect(frame(resolver, store, 1500, MOVER).w.lastCause).toEqual(change);
    for (const now of [1510, 1520, 1530]) {
      const { w } = frame(resolver, store, now, MOVER);
      expect(w.branch, `branch at ${now}`).toBe('hold');
      expect(w.lastCause, `last change at ${now}`).toEqual(change);
    }
  });

  it("the last change's to is the reported branch on every frame of a walk, a turn and a stop [wr261204-v.4]", () => {
    const w = walkEastUntil(2100, OPEN, [{ at: 1710, row: row(MOVER, 2, 0, 'South', 'Idle') }]);
    const branches = new Set<RemoteBranch>();
    for (const { e, w: why } of w.seen) {
      branches.add(why.branch);
      expect(why.lastCause.to, `at x ${e.x}`).toBe(why.branch);
    }
    expect([...branches].sort()).toEqual(['continue', 'hold', 'interpolate', 'place', 'slew']);
  });

  // --- keying -----------------------------------------------------------------------------

  it('two remotes in one frame each report their own branch and store entry [wr261204-v.4]', () => {
    // STANDER holds on (5,5); MOVER is between (0,0)@1000 and (1,0)@1200 at render clock 1030.
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(row(STANDER, 5, 5), 1000);
    store.upsertCharacter(row(MOVER, 0, 0), 1000);
    store.upsertCharacter(row(MOVER, 1, 0), 1200);
    const resolver = new RenderResolver(STEP_MS);
    draw(resolver, [...store.characters()], 1300);
    const out = draw(resolver, [...store.characters()], 1310);
    const stander = account(entity(out, STANDER));
    const mover = account(entity(out, MOVER));
    expect(stander.branch).toBe('hold');
    expect(stander.character).toBe(store.character(STANDER));
    expect(mover.branch).toBe('interpolate');
    expect(mover.character).toBe(store.character(MOVER));
  });

  it('an entity object from an older frame keeps that frame account after later frames [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    const first = frame(resolver, store, 1000, MOVER);
    const later = frame(resolver, store, 1010, MOVER);
    expect(later.w.branch).toBe('hold');
    const old = whyRemote(first.e);
    expect(old?.branch).toBe('place');
    expect(old?.lastCause.at).toBe(1000);
  });

  it('a structurally equal copy of a drawn entity has no account [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    const { e } = frame(resolver, store, 1000, MOVER);
    expect(whyRemote(e)).toBeDefined();
    expect(whyRemote({ ...e })).toBeUndefined();
  });

  it('the own character drawn from the slide clock has no account; a remote in the same frame has one [wr261204-v.4]', () => {
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(row(OWN_ID, 5, 5), 1000);
    store.upsertCharacter(row(MOVER, 0, 0), 1000);
    const resolver = new RenderResolver(STEP_MS);
    const out = draw(resolver, [...store.characters()], 1000, {
      ownEntityId: OWN_ID,
      predicted: makePredicted(5, 5),
    });
    expect(whyRemote(entity(out, OWN_ID))).toBeUndefined();
    expect(whyRemote(entity(out, MOVER))).toBeDefined();
  });

  it('the own character with no predicted state is drawn as a remote and has an account [wr261204-v.4]', () => {
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(row(OWN_ID, 5, 5), 1000);
    const resolver = new RenderResolver(STEP_MS);
    const out = draw(resolver, [...store.characters()], 1000, {
      ownEntityId: OWN_ID,
      predicted: undefined,
    });
    const w = account(entity(out, OWN_ID));
    expect(w.branch).toBe('place');
    expect(w.character).toBe(store.character(OWN_ID));
  });

  it('after reset() the next frame starts a remote over with a first-frame change [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    expect(frame(resolver, store, 1010, MOVER).w.branch).toBe('hold');
    resolver.reset();
    const { w } = frame(resolver, store, 1020, MOVER);
    expect(w.lastCause).toEqual({ at: 1020, from: undefined, to: 'place', cause: 'first-frame' });
  });

  it('a remote missing from one frame comes back with a first-frame change [wr261204-v.4]', () => {
    // The 1020 frame draws zone 2 only (a bystander there): MOVER, in zone 1, is not drawn.
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(row(MOVER, 5, 5), 1000);
    store.upsertCharacter(row(STANDER, 1, 1, 'East', 'Idle', 2), 1000);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER, { currentZoneId: 1 });
    expect(frame(resolver, store, 1010, MOVER, { currentZoneId: 1 }).w.branch).toBe('hold');
    const away = draw(resolver, [...store.characters()], 1020, { currentZoneId: 2 });
    expect(away.map((d) => d.entityId)).toEqual([STANDER]);
    const { w } = frame(resolver, store, 1030, MOVER, { currentZoneId: 1 });
    expect(w.lastCause).toEqual({ at: 1030, from: undefined, to: 'place', cause: 'first-frame' });
  });

  it('the account holds the very character object handed to resolve [wr261204-v.4]', () => {
    // A copy of the store entry is handed in: the account holds the copy, not the store's entry.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const handed: StoredCharacter = { ...store.character(MOVER)! };
    const resolver = new RenderResolver(STEP_MS);
    const { w } = frameOf(resolver, handed, 1000);
    expect(w.character).toBe(handed);
    expect(w.character).not.toBe(store.character(MOVER));
  });

  // --- causes, holds and slews that a coarser account would mislabel ------------------------

  it('a row arriving on the frame reduced motion turns on is a reduced-motion change, not a row change [wr261204-v.4]', () => {
    // The 1020 frame reads a new store entry AND turns reduced motion on: reduced motion wins.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    expect(frame(resolver, store, 1010, MOVER).w.branch).toBe('hold');
    store.upsertCharacter(row(MOVER, 5, 5, 'North', 'Idle'), 1015);
    const { e, w } = frame(resolver, store, 1020, MOVER, { reduceMotion: true });
    expect([e.x, e.y]).toEqual([5, 5]);
    expect(w.character).toBe(store.character(MOVER));
    expect(w.lastCause).toEqual({
      at: 1020,
      from: 'hold',
      to: 'reduced-motion',
      cause: 'reduced-motion',
    });
  });

  it('a row arriving on the frame reduced motion turns off is a reduced-motion change, not a row change [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER, { reduceMotion: true });
    frame(resolver, store, 1010, MOVER, { reduceMotion: true });
    store.upsertCharacter(row(MOVER, 5, 5, 'North', 'Idle'), 1015);
    const { e, w } = frame(resolver, store, 1020, MOVER);
    expect([e.x, e.y]).toEqual([5, 5]);
    expect(w.branch).toBe('place');
    expect(w.lastCause).toEqual({
      at: 1020,
      from: 'reduced-motion',
      to: 'place',
      cause: 'reduced-motion',
    });
  });

  it('a standing remote reports place on the frame reduced motion turns off and hold on the next [wr261204-v.4]', () => {
    // The reduced-motion frame records no drawn position, so the frame after it has nowhere to
    // walk from, even though the remote never moved.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER, { reduceMotion: true });
    const back = frame(resolver, store, 1020, MOVER);
    expect([back.e.x, back.e.y]).toEqual([5, 5]);
    expect(back.w.branch).toBe('place');
    const next = frame(resolver, store, 1030, MOVER);
    expect([next.e.x, next.e.y]).toEqual([5, 5]);
    expect(next.w.branch).toBe('hold');
  });

  it("a legacy character clamped on its prev row (render clock before prev's arrival) reports hold, on prev's tile [wr261204-v.4]", () => {
    // prev (4,5)@800, latest (5,5)@1000. At 710 the render clock is 510, before prev: drawn on
    // (4,5), which is a held row though not the newest.
    const c = makeChar(MOVER, 5, 5, 1000, 4, 5, 800);
    const resolver = new RenderResolver(STEP_MS);
    frameOf(resolver, c, 700);
    const { e, w } = frameOf(resolver, c, 710);
    expect(e.x).toBe(4);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('hold');
  });

  it('a target 2 or more tiles behind a straight walk is not jumped to: the remote waits, reported slew, never place [wr261204-v.4]', () => {
    // (1,0)..(4,0) arrive in a burst 10 ms apart after (0,0)@1000. Drawn at a pinned 100 ms delay
    // the remote is continued to 4.5 by 1990. At 2000 a pinned 500 ms delay puts the render clock
    // on the oldest held row, (1,0): 3.5 tiles behind, too far to walk to. The walk is still
    // straight, so the remote stays at 4.5 rather than being drawn back on the target.
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue: Arrival[] = [
      { at: 1000, row: row(MOVER, 0, 0) },
      { at: 1500, row: row(MOVER, 1, 0) },
      { at: 1510, row: row(MOVER, 2, 0) },
      { at: 1520, row: row(MOVER, 3, 0) },
      { at: 1530, row: row(MOVER, 4, 0) },
    ];
    const at = (now: number, jitter: number): Seen => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      const c: StoredCharacter = { ...store.character(MOVER)!, jitterEwma: jitter };
      const e = entity(draw(resolver, [c], now, { walkable: OPEN }), MOVER);
      return { e, w: account(e) };
    };
    let ahead = at(1000, -100);
    for (let now = 1010; now <= 1990; now += 10) ahead = at(now, -100);
    expect(ahead.e.x).toBeCloseTo(4.5, 9);
    expect(ahead.w.branch).toBe('continue');
    const back = at(2000, 1000);
    expect(back.w.delayMs).toBe(500);
    expect(back.e.x).toBeCloseTo(ahead.e.x, 12);
    expect(back.e.y).toBe(0);
    expect(back.w.branch).toBe('slew');
  });

  it('a branch change on the frame after a turn-in-place row is caused by the row [wr261204-v.4]', () => {
    // The turn is a same-tile row: it moves no snapshot, only the store entry is new.
    const w = walkEastUntil(1780, OPEN, [{ at: 1790, row: row(MOVER, 2, 0, 'South', 'Idle') }]);
    expect(w.seen[w.seen.length - 1]!.w.branch).toBe('continue');
    const { e, w: why } = w.step(1790);
    expect(e.x).toBeCloseTo(2.45, 9);
    expect(why.lastCause).toEqual({ at: 1790, from: 'continue', to: 'slew', cause: 'row' });
  });

  it('a row stamped in the same millisecond as the entry the last frame read still causes a row change [wr261204-v.4]', () => {
    // (6,5) arrives at 1200 and the 1200 frame reads it (render clock 920: still on (5,5)). A
    // same-tile row lands in that same millisecond after the frame: a new entry with the same
    // arrival stamp. The 1290 frame (render clock 1010) interpolates (5.05): the change is the
    // row's.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5), 1200);
    const read = frame(resolver, store, 1200, MOVER);
    expect(read.e.x).toBe(5);
    expect(read.w.branch).toBe('hold');
    store.upsertCharacter(row(MOVER, 6, 5, 'East', 'Idle'), 1200);
    const entry = store.character(MOVER)!;
    expect(entry).not.toBe(read.w.character);
    expect(entry.rowReceivedAt).toBe(read.w.character.rowReceivedAt);
    const { e, w } = frame(resolver, store, 1290, MOVER);
    expect(e.x).toBeCloseTo(5.05, 9);
    expect(w.lastCause).toEqual({ at: 1290, from: 'hold', to: 'interpolate', cause: 'row' });
  });

  it('after a same-tile row that leaves the branch unchanged, the account holds the new store entry [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5, 'East', 'Idle') }]);
    const resolver = new RenderResolver(STEP_MS);
    frame(resolver, store, 1000, MOVER);
    const before = frame(resolver, store, 1010, MOVER);
    store.upsertCharacter(row(MOVER, 5, 5, 'North', 'Idle'), 1015);
    const handed = store.character(MOVER)!;
    const out = draw(resolver, [handed], 1020);
    const e = entity(out, MOVER);
    const w = account(e);
    expect([e.x, e.y]).toEqual([5, 5]);
    expect(w.branch).toBe('hold');
    expect(w.lastCause).toEqual(before.w.lastCause);
    expect(w.character).toBe(handed);
    expect(w.character.row.facing).toBe('North');
    expect(w.character.rowReceivedAt).toBe(1015);
  });

  it('a remote short of its target only on the y axis reports slew [wr261204-v.4]', () => {
    // South (5,0)@1000, (5,1)@1200, (5,2)@1400: continued to y 2.5 by 1780. A same-tile row
    // facing East at 1785 ends the walk: the target is (5,2), drawn at x 5 (the target's x) and
    // y 2.45 after a 10 ms frame.
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue: Arrival[] = [
      { at: 1000, row: row(MOVER, 5, 0, 'South') },
      { at: 1200, row: row(MOVER, 5, 1, 'South') },
      { at: 1400, row: row(MOVER, 5, 2, 'South') },
      { at: 1785, row: row(MOVER, 5, 2, 'East', 'Idle') },
    ];
    const step = (now: number): Seen => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      return frame(resolver, store, now, MOVER, { walkable: OPEN });
    };
    let last = step(1000);
    for (let now = 1010; now <= 1780; now += 10) last = step(now);
    expect(last.e.y).toBeCloseTo(2.5, 9);
    expect(last.w.branch).toBe('continue');
    const { e, w } = step(1790);
    expect(e.x).toBe(5);
    expect(e.y).toBeGreaterThan(2);
    expect(e.y).toBeCloseTo(2.45, 9);
    expect(w.branch).toBe('slew');
  });
});

// ---------------------------------------------------------------------------
// 14. Record and replay: rows at their arrival stamps redraw the same frames
// ---------------------------------------------------------------------------
//
// A scripted run goes through a real store and resolver; the log keeps every row with the
// arrival stamp the STORE holds for it, and every frame's drawn positions and account. The log is
// turned into plain data, so the replay (a fresh store and resolver fed the logged rows at the
// logged stamps, at the logged frame clocks) shares no object with the recorded run.

describe('record and replay through a fresh store and resolver', () => {
  const MOVER = 9n;
  const STANDER = 8n;

  type Facing = StoreCharacter['facing'];
  type Action = StoreCharacter['action'];

  function row(
    entityId: bigint,
    tileX: number,
    tileY: number,
    facing: Facing = 'East',
    action: Action = 'Walking',
  ): StoreCharacter {
    return {
      entityId,
      zoneId: 1,
      tileX,
      tileY,
      facing,
      action,
      moveStartedAtMs: 0n,
      moveQueue: [],
      ackedSeq: 0n,
      writtenAtMs: 0n,
      // A player walking with a direction held: its walk is continued (wr261204-w.5).
      held: true,
    };
  }

  interface Event {
    readonly at: number;
    readonly row: StoreCharacter;
  }

  /** The turn in place: a same-tile row facing South on (5,0), while MOVER, left behind by the
   *  burst, is still walked East toward that tile (drawn at about x 4.26). */
  const TURN_AT = 2150;
  /** A position row (4,0) that tooth (b) moves 40 ms later. */
  const SHIFT_AT = 1600;

  // Written in arrival order. MOVER walks East with uneven arrivals and Idle rows between steps,
  // (2,0) and (3,0) arrive 15 ms apart (a burst), it turns in place on (5,0), walks South to
  // (5,2) and stops (continued half a tile, then settles back), then jumps 4 tiles (a store
  // snap) and steps once more. STANDER never moves. The walk East (940 to 1810) is timed so that,
  // at the 280 ms default delay, the drawn remote reaches (5,0) after the turn at TURN_AT and
  // before the (5,1) row at 2350.
  const SCRIPT: readonly Event[] = [
    { at: 940, row: row(MOVER, 0, 0) },
    { at: 1000, row: row(STANDER, 20, 20, 'South', 'Idle') },
    { at: 1140, row: row(MOVER, 1, 0) },
    { at: 1155, row: row(MOVER, 1, 0, 'East', 'Idle') },
    { at: 1370, row: row(MOVER, 2, 0) },
    { at: 1385, row: row(MOVER, 3, 0) },
    { at: 1590, row: row(MOVER, 3, 0, 'East', 'Idle') },
    { at: SHIFT_AT, row: row(MOVER, 4, 0) },
    { at: 1810, row: row(MOVER, 5, 0) },
    { at: TURN_AT, row: row(MOVER, 5, 0, 'South', 'Idle') },
    { at: 2350, row: row(MOVER, 5, 1, 'South') },
    { at: 2560, row: row(MOVER, 5, 2, 'South') },
    { at: 2580, row: row(MOVER, 5, 2, 'South', 'Idle') },
    { at: 3000, row: row(STANDER, 20, 20, 'South', 'Idle') },
    { at: 4000, row: row(MOVER, 9, 2) },
    { at: 4210, row: row(MOVER, 10, 2) },
    { at: 4230, row: row(MOVER, 10, 2, 'East', 'Idle') },
  ];

  /** Uneven frame clocks, a 600 ms gap with no frame, and two frames inside the burst. */
  function frameClocks(): number[] {
    const deltas = [7, 16, 23, 11, 17, 9, 31, 14];
    const out: number[] = [1377, 1381];
    let i = 0;
    for (let t = 1000; t <= 3300; t += deltas[i++ % deltas.length]!) out.push(t);
    for (let t = 3900; t <= 4600; t += deltas[i++ % deltas.length]!) out.push(t);
    return [...new Set(out)].sort((a, b) => a - b);
  }
  const FRAMES = frameClocks();

  const WALKABLE = walkableIn({
    width: 30,
    height: 30,
    walkable: Array.from({ length: 900 }, () => true),
  });

  type PlainRow = Omit<
    StoreCharacter,
    'entityId' | 'moveStartedAtMs' | 'ackedSeq' | 'writtenAtMs'
  > & {
    readonly entityId: string;
    readonly moveStartedAtMs: string;
    readonly ackedSeq: string;
    readonly writtenAtMs: string;
  };
  interface RowLog {
    readonly row: PlainRow;
    readonly arrivedAt: number | undefined;
  }
  interface EntityLog {
    readonly entityId: string;
    readonly x: number;
    readonly y: number;
    readonly branch: RemoteBranch | undefined;
    readonly delayMs: number | undefined;
  }
  interface FrameLog {
    readonly now: number;
    readonly entities: readonly EntityLog[];
  }
  interface Run {
    readonly rows: readonly RowLog[];
    readonly frames: readonly FrameLog[];
  }

  function toPlain(r: StoreCharacter): PlainRow {
    return {
      ...r,
      entityId: r.entityId.toString(),
      moveStartedAtMs: r.moveStartedAtMs.toString(),
      ackedSeq: r.ackedSeq.toString(),
      writtenAtMs: r.writtenAtMs.toString(),
    };
  }

  function fromPlain(p: PlainRow): StoreCharacter {
    return {
      ...p,
      entityId: BigInt(p.entityId),
      moveStartedAtMs: BigInt(p.moveStartedAtMs),
      ackedSeq: BigInt(p.ackedSeq),
      writtenAtMs: BigInt(p.writtenAtMs),
    };
  }

  function plain<T>(x: T): T {
    return JSON.parse(JSON.stringify(x)) as T;
  }

  /** Apply each event before the first frame at or after it, resolve every frame, and log. */
  function play(events: readonly Event[], frames: readonly number[]): Run {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const queue = [...events].sort((a, b) => a.at - b.at);
    const rows: RowLog[] = [];
    const out: FrameLog[] = [];
    let next = 0;
    for (const now of frames) {
      while (next < queue.length && queue[next]!.at <= now) {
        const ev = queue[next]!;
        store.upsertCharacter(ev.row, ev.at);
        // The stamp is the store's, read back, never the script's.
        const arrivedAt = store.character(ev.row.entityId)?.rowReceivedAt;
        rows.push({ row: toPlain(ev.row), arrivedAt });
        next++;
      }
      const drawn = resolver.resolve({
        characters: [...store.characters()],
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
        currentZoneId: 1,
        walkable: WALKABLE,
      });
      out.push({
        now,
        entities: drawn.map((e) => {
          const w = whyRemote(e);
          return {
            entityId: e.entityId.toString(),
            x: e.x,
            y: e.y,
            branch: w?.branch,
            delayMs: w?.delayMs,
          };
        }),
      });
    }
    expect(next, 'every row was applied').toBe(queue.length);
    return { rows, frames: out };
  }

  function record(): Run {
    return plain(play(SCRIPT, FRAMES));
  }

  function replay(rec: Run): Run {
    return play(
      rec.rows.map((r) => ({ at: r.arrivedAt ?? Number.NaN, row: fromPlain(r.row) })),
      rec.frames.map((f) => f.now),
    );
  }

  function positions(run: Run): { now: number; drawn: { id: string; x: number; y: number }[] }[] {
    return plain(
      run.frames.map((f) => ({
        now: f.now,
        drawn: f.entities.map((e) => ({ id: e.entityId, x: e.x, y: e.y })),
      })),
    );
  }

  /** The recording with row `index` arriving at `at` instead. */
  function withArrival(rec: Run, index: number, at: number): Run {
    const copy = plain(rec);
    const rows = copy.rows.map((r, i) => (i === index ? { ...r, arrivedAt: at } : r));
    return { ...copy, rows };
  }

  it('every row the recording logs carries the arrival stamp the store gave it: the scripted arrival [wr261204-v.5]', () => {
    const rec = record();
    expect(rec.rows.length).toBe(SCRIPT.length);
    for (const r of rec.rows) expect(Number.isFinite(r.arrivedAt)).toBe(true);
    expect(rec.rows.map((r) => r.arrivedAt)).toEqual(SCRIPT.map((e) => e.at));
  });

  it('the replay draws every entity at the same position, with the same branch and delay, on every frame [wr261204-v.5]', () => {
    const rec = record();
    expect(rec.frames.length).toBeGreaterThanOrEqual(150);
    expect(plain(replay(rec).frames)).toEqual(rec.frames);
  });

  it('the recorded run is not trivial: five branches, every entity accounted for, fractional positions [wr261204-v.5]', () => {
    // reduced-motion is the one branch the script cannot reach: no frame asks for it.
    const rec = record();
    const branches = new Set<string>();
    let fractional = 0;
    for (const f of rec.frames) {
      expect(f.entities.length, `two remotes at ${f.now}`).toBe(2);
      for (const e of f.entities) {
        expect(e.branch, `a branch for ${e.entityId} at ${f.now}`).toBeDefined();
        branches.add(e.branch!);
        if (!Number.isInteger(e.x) || !Number.isInteger(e.y)) fractional++;
      }
    }
    expect([...branches].sort()).toEqual(['continue', 'hold', 'interpolate', 'place', 'slew']);
    expect(fractional).toBeGreaterThan(0);
  });

  it('a position row replayed 40 ms later changes the drawn positions [wr261204-v.5]', () => {
    const rec = record();
    const index = SCRIPT.findIndex((e) => e.at === SHIFT_AT);
    expect(rec.rows[index]!.row.tileX).toBe(4);
    const shifted = replay(withArrival(rec, index, SHIFT_AT + 40));
    expect(positions(shifted)).not.toEqual(positions(rec));
  });

  it('the turn in place replayed 190 ms later changes the drawn positions [wr261204-v.5]', () => {
    // The remote reaches (5,0) by the frame at 2303. With the turn already there it stops on
    // (5,0); with the turn still to come (2340, before the (5,1) row at 2350) the walk is
    // straight and it is drawn on past (5,0) at 2337.
    const rec = record();
    const index = SCRIPT.findIndex((e) => e.at === TURN_AT);
    expect(rec.rows[index]!.row.facing).toBe('South');
    expect(rec.rows[index]!.row.tileX).toBe(5);
    const late = replay(withArrival(rec, index, TURN_AT + 190));
    expect(positions(late)).not.toEqual(positions(rec));
    const moverAt = (run: Run): EntityLog | undefined =>
      run.frames.find((f) => f.now === 2337)?.entities.find((e) => e.entityId === MOVER.toString());
    const stopped = moverAt(rec);
    expect(stopped, 'MOVER drawn in the recording at 2337').toBeDefined();
    expect({ x: stopped!.x, y: stopped!.y }).toEqual({ x: 5, y: 0 });
    expect(moverAt(late)?.x).toBeGreaterThan(5);
  });

  it('replaying the same recording twice draws identical frames [wr261204-v.5]', () => {
    const rec = record();
    const first = plain(replay(rec).frames);
    const second = plain(replay(rec).frames);
    expect(second).toEqual(first);
    expect(first.length).toBe(FRAMES.length);
  });

  it('the replay draws the recorded frames while a second resolver draws another world between them [wr261204-v.5]', () => {
    // The second resolver draws a remote with MOVER's id standing far away (25,25), at every
    // replay frame's clock. Any drawn position or account shared between resolvers would make
    // the replay's walked frames start from (25,25) and be drawn on their targets instead.
    const rec = record();
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS);
    const other = new AuthoritativeStore(STEP_MS);
    other.upsertCharacter(row(MOVER, 25, 25, 'West', 'Idle'), 900);
    const otherResolver = new RenderResolver(STEP_MS);
    const queue = rec.rows.map((r) => ({ at: r.arrivedAt ?? Number.NaN, row: fromPlain(r.row) }));
    let next = 0;
    const frames: FrameLog[] = [];
    for (const { now } of rec.frames) {
      while (next < queue.length && queue[next]!.at <= now) {
        store.upsertCharacter(queue[next]!.row, queue[next]!.at);
        next++;
      }
      const drawn = resolver.resolve({
        characters: [...store.characters()],
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
        currentZoneId: 1,
        walkable: WALKABLE,
      });
      frames.push({
        now,
        entities: drawn.map((e) => {
          const w = whyRemote(e);
          return {
            entityId: e.entityId.toString(),
            x: e.x,
            y: e.y,
            branch: w?.branch,
            delayMs: w?.delayMs,
          };
        }),
      });
      const decoy = otherResolver.resolve({
        characters: [...other.characters()],
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now,
        currentZoneId: 1,
        walkable: WALKABLE,
      });
      expect(decoy.map((e) => [e.x, e.y])).toEqual([[25, 25]]);
    }
    expect(next, 'every row was applied').toBe(queue.length);
    expect(plain(frames)).toEqual(rec.frames);
  });
});

describe('clock playback: a remote placed at its write stamps and read at serverNow - Delta - STEP_MS', () => {
  const ID = 7n;
  const ALWAYS = (): boolean => true;

  type Timeline = ResolveInput['timeline'];
  type Steps = NonNullable<StoredCharacter['positionChanges']>;
  type Drawn = ReturnType<RenderResolver['resolve']>[number];

  /** One snapshot: tile, write stamp `w` (server ms) and local arrival `at`. */
  interface Stamped {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly at: number;
  }

  /** A hand-built remote whose ring is `snaps` (oldest first), with the given position changes. */
  function stamped(snaps: readonly Stamped[], steps: Steps = []): StoredCharacter {
    const ring = snaps.map((s) => ({ tileX: s.x, tileY: s.y, receivedAt: s.at, writtenAtMs: s.w }));
    const latest = ring[ring.length - 1]!;
    return {
      row: {
        entityId: ID,
        zoneId: 1,
        tileX: latest.tileX,
        tileY: latest.tileY,
        facing: 'East',
        action: 'Walking',
        moveStartedAtMs: 0n,
        moveQueue: [],
        ackedSeq: 0n,
        writtenAtMs: BigInt(latest.writtenAtMs),
        // A player walking with a direction held: its walk is continued (wr261204-w.5).
        held: true,
      },
      receivedAt: latest.receivedAt,
      latest,
      prev: ring.length > 1 ? ring[ring.length - 2] : undefined,
      snapshots: ring,
      jitterEwma: 0,
      positionChanges: steps,
      turnedInPlace: false,
    };
  }

  /** The timeline whose render time is `t`, with Delta `deltaMs`. */
  function at(t: number, deltaMs = 40): Timeline {
    return { serverNowMs: t + deltaMs, deltaMs };
  }

  function drawOne(
    resolver: RenderResolver,
    c: StoredCharacter,
    now: number,
    timeline: Timeline,
    walkable?: ResolveInput['walkable'],
  ): Drawn {
    const out = resolver.resolve(makeInput({ characters: [c], now, timeline, walkable }));
    expect(out).toHaveLength(1);
    return out[0]!;
  }

  // A(0,0) written at 1000, B(1,0) at 1200, both arriving in one burst at 5000/5001.
  const BUNCHED = stamped([
    { x: 0, y: 0, w: 1000, at: 5000 },
    { x: 1, y: 0, w: 1200, at: 5001 },
  ]);

  // East walk written 1000/1200/1400, arriving 5000/5200/5400, steps 200 ms apart.
  const WALK_EAST = stamped(
    [
      { x: 0, y: 0, w: 1000, at: 5000 },
      { x: 1, y: 0, w: 1200, at: 5200 },
      { x: 2, y: 0, w: 1400, at: 5400 },
    ],
    [
      { dx: 1, dy: 0, arrivedAt: 5200 },
      { dx: 1, dy: 0, arrivedAt: 5400 },
    ],
  );

  // --- placement by write stamp ---------------------------------------------------------------

  it('a bunched pair is read between its write stamps: t 1300 (serverNow 1340, Delta 40) draws x 0.5', () => {
    const e = drawOne(new RenderResolver(STEP_MS), BUNCHED, 5010, at(1300, 40));
    expect(e.x).toBe(0.5);
    expect(e.y).toBe(0);
  });

  it.each([
    { t: 10_000, x: 0 },
    { t: 10_100, x: 0.5 },
    { t: 10_200, x: 1 },
  ])('a step from rest written at W=10000 (the row before 5000 ms earlier) draws x $x at t $t', ({
    t,
    x,
  }) => {
    const c = stamped([
      { x: 0, y: 0, w: 5000, at: 0 },
      { x: 1, y: 0, w: 10_000, at: 1000 },
    ]);
    const e = drawOne(new RenderResolver(STEP_MS), c, 1050, at(t));
    expect(e.x).toBe(x);
    expect(e.y).toBe(0);
  });

  it('a walking remote keeps the walk idle span: a 500 ms gap between write stamps is crossed at its own pace', () => {
    // Stamps 1000 -> 1500 is 500 ms, under the 600 ms walk window: r 1250 is halfway, x 1.5.
    const c = stamped(
      [
        { x: 0, y: 0, w: 800, at: 5000 },
        { x: 1, y: 0, w: 1000, at: 5300 },
        { x: 2, y: 0, w: 1500, at: 5800 },
      ],
      [
        { dx: 1, dy: 0, arrivedAt: 5300 },
        { dx: 1, dy: 0, arrivedAt: 5800 },
      ],
    );
    const e = drawOne(new RenderResolver(STEP_MS), c, 5900, at(1450), ALWAYS);
    expect(e.x).toBeCloseTo(1.5, 9);
    expect(e.y).toBe(0);
  });

  it('only the newest run of non-decreasing write stamps is read: stamps 3000, 1000, 1200 read as 1000, 1200', () => {
    const c = stamped([
      { x: 3, y: 0, w: 3000, at: 4000 },
      { x: 0, y: 0, w: 1000, at: 5000 },
      { x: 1, y: 0, w: 1200, at: 5001 },
    ]);
    const e = drawOne(new RenderResolver(STEP_MS), c, 5010, at(1300));
    expect(e.x).toBe(0.5);
    expect(e.y).toBe(0);
  });

  // --- continuation follows the write stamps ---------------------------------------------------

  it('a straight walk read 50 ms past its newest write stamp is continued a quarter tile', () => {
    // r = 1650 - 200 = 1450, 50 ms past W 1400 at a 200 ms cadence; local now is 100 ms after arrival.
    const e = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5500, at(1650), ALWAYS);
    expect(e.x).toBeCloseTo(2.25, 9);
    expect(e.y).toBe(0);
  });

  it('a straight walk read 200 ms past its newest write stamp is continued half a tile and no more', () => {
    const e = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5500, at(1800), ALWAYS);
    expect(e.x).toBeCloseTo(2.5, 9);
    expect(e.y).toBe(0);
  });

  it('a straight walk read before its newest write stamp is interpolated, however long ago the row arrived', () => {
    // Local now 5900 is 500 ms after the newest arrival; r = 1300 sits between stamps 1200 and 1400.
    const e = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5900, at(1500), ALWAYS);
    expect(e.x).toBeCloseTo(1.5, 9);
    expect(e.y).toBe(0);
  });

  it('a straight walk read exactly at its newest write stamp holds on the newest tile', () => {
    const e = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5900, at(1600), ALWAYS);
    expect(e.x).toBe(2);
    expect(e.y).toBe(0);
  });

  // --- a clock with no sample yet ----------------------------------------------------------------

  it('with a null timeline a remote targets its newest tile', () => {
    const c = stamped([
      { x: 0, y: 0, w: 1000, at: 5000 },
      { x: 1, y: 0, w: 1200, at: 5200 },
    ]);
    const e = drawOne(new RenderResolver(STEP_MS), c, 5300, null);
    expect(e.x).toBe(1);
    expect(e.y).toBe(0);
  });

  it('with a null timeline a straight walk is not continued past its newest tile', () => {
    const e = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5900, null, ALWAYS);
    expect(e.x).toBe(2);
    expect(e.y).toBe(0);
  });

  it('with a null timeline the account reports a delay of 0', () => {
    const e = drawOne(new RenderResolver(STEP_MS), BUNCHED, 5010, null);
    expect(whyRemote(e)?.delayMs).toBe(0);
  });

  it('with a timeline the account reports Delta as the delay', () => {
    const e = drawOne(new RenderResolver(STEP_MS), BUNCHED, 5010, at(1300, 40));
    expect(whyRemote(e)?.delayMs).toBe(40);
  });

  // --- the render time does not step back by up to STEP_MS -------------------------------------

  // Stamps 1200..1800 on x 0..3, arriving far after every local now (the arrival path reads x 0).
  const LADDER = stamped([
    { x: 0, y: 0, w: 1200, at: 50_000 },
    { x: 1, y: 0, w: 1400, at: 50_200 },
    { x: 2, y: 0, w: 1600, at: 50_400 },
    { x: 3, y: 0, w: 1800, at: 50_600 },
  ]);

  it('a render time 100 ms behind the last clock frame keeps the last render time', () => {
    const resolver = new RenderResolver(STEP_MS);
    expect(drawOne(resolver, LADDER, 10_000, at(2000, 40)).x).toBe(3);
    // Delta rose by 100: tTarget 1900 would read r 1700 (x 2.5); t stays 2000, r 1800 (x 3).
    expect(drawOne(resolver, LADDER, 11_000, at(1900, 140)).x).toBe(3);
  });

  it('a render time exactly STEP_MS behind the last clock frame keeps the last render time', () => {
    const resolver = new RenderResolver(STEP_MS);
    drawOne(resolver, LADDER, 10_000, at(2000));
    expect(drawOne(resolver, LADDER, 11_000, at(1800)).x).toBe(3);
  });

  it('a render time STEP_MS + 1 behind the last clock frame is taken', () => {
    const resolver = new RenderResolver(STEP_MS);
    drawOne(resolver, LADDER, 10_000, at(2000));
    // t 1799 -> r 1599, 199 ms into the 1400 -> 1600 bracket.
    expect(drawOne(resolver, LADDER, 11_000, at(1799)).x).toBeCloseTo(1.995, 9);
  });

  it('a render time 500 ms behind the last clock frame is taken', () => {
    const resolver = new RenderResolver(STEP_MS);
    drawOne(resolver, LADDER, 10_000, at(2000));
    // t 1500 -> r 1300, halfway from stamp 1200 to 1400.
    expect(drawOne(resolver, LADDER, 11_000, at(1500)).x).toBeCloseTo(0.5, 9);
  });

  it('reset() forgets the last render time', () => {
    const resolver = new RenderResolver(STEP_MS);
    drawOne(resolver, LADDER, 10_000, at(2000));
    resolver.reset();
    expect(drawOne(resolver, LADDER, 11_000, at(1900)).x).toBeCloseTo(2.5, 9);
  });

  it.each([
    { between: null, label: 'null' },
    { between: undefined, label: 'undefined' },
  ])('a frame with a $label timeline forgets the last render time', ({ between }) => {
    const resolver = new RenderResolver(STEP_MS);
    drawOne(resolver, LADDER, 10_000, at(2000));
    drawOne(resolver, LADDER, 11_000, between);
    expect(drawOne(resolver, LADDER, 12_000, at(1900)).x).toBeCloseTo(2.5, 9);
  });

  // --- slew and the legacy fallback stay on the local frame clock --------------------------------

  it('a server clock jumping 10 s between frames 16 ms apart moves the remote 16/200 of a tile', () => {
    const c = stamped([
      { x: 0, y: 0, w: 1000, at: 5000 },
      { x: 1, y: 0, w: 1200, at: 5200 },
    ]);
    const resolver = new RenderResolver(STEP_MS);
    // t 1000 reads r 800, clamped on the oldest tile; t 11000 reads the newest tile.
    expect(drawOne(resolver, c, 5100, at(1000)).x).toBe(0);
    const e = drawOne(resolver, c, 5116, at(11_000));
    expect(e.x).toBeCloseTo(16 / STEP_MS, 9);
    expect(e.y).toBe(0);
  });

  it('a character with no snapshot ring is drawn by the prev/latest fallback whatever the timeline', () => {
    // prev (0,0)@0, latest (1,0)@200: local now 300 reads 100, halfway.
    const c = makeChar(ID, 1, 0, 200, 0, 0, 0);
    const out = new RenderResolver(STEP_MS).resolve(
      makeInput({ characters: [c], now: 300, timeline: { serverNowMs: 99_999, deltaMs: 40 } }),
    );
    expect(out[0]!.x).toBeCloseTo(0.5, 9);
    expect(out[0]!.y).toBe(0);
  });

  it('a timeline given as undefined draws every frame exactly as an input without the field', () => {
    const nows = [5500, 5516, 5600, 5700, 5800, 5900, 6000, 6100];
    const plainRun = new RenderResolver(STEP_MS);
    const undefinedRun = new RenderResolver(STEP_MS);
    for (const now of nows) {
      const a = plainRun.resolve(makeInput({ characters: [WALK_EAST], now, walkable: ALWAYS }));
      const b = undefinedRun.resolve(
        makeInput({ characters: [WALK_EAST], now, walkable: ALWAYS, timeline: undefined }),
      );
      expect(b.map((e) => [e.x, e.y, e.action])).toEqual(a.map((e) => [e.x, e.y, e.action]));
      expect(b.map((e) => whyRemote(e)?.delayMs)).toEqual(a.map((e) => whyRemote(e)?.delayMs));
      expect(b.map((e) => whyRemote(e)?.branch)).toEqual(a.map((e) => whyRemote(e)?.branch));
    }
  });

  it('on the clock, a straight walk whose newest row is not held is drawn on its tile where the held walk is continued [wr261204-w.5]', () => {
    const free: StoredCharacter = { ...WALK_EAST, row: { ...WALK_EAST.row, held: false } };
    for (const t of [1650, 1800]) {
      const heldX = drawOne(new RenderResolver(STEP_MS), WALK_EAST, 5500, at(t), ALWAYS).x;
      expect(heldX, `ANTI-VACUITY: the held walk is continued at t ${t}`).toBeGreaterThan(2);
      const e = drawOne(new RenderResolver(STEP_MS), free, 5500, at(t), ALWAYS);
      expect(e.x, `on its tile at t ${t}`).toBe(2);
      expect(e.y).toBe(0);
    }
  });

  it('on the clock, a not-held walk past its newest stamp reports place (never slew) [wr261204-w red-team]', () => {
    const free: StoredCharacter = { ...WALK_EAST, row: { ...WALK_EAST.row, held: false } };
    for (const t of [1650, 1800]) {
      const e = drawOne(new RenderResolver(STEP_MS), free, 5500, at(t), ALWAYS);
      expect(whyRemote(e)?.branch, `branch at t ${t}`).toBe('place');
    }
  });
});

// ---------------------------------------------------------------------------
// wr261204-p.8: a row trace recorded on the wr261204-v rig, replayed at the flag's default
// ---------------------------------------------------------------------------
//
// The snapshot is master's adaptive renderer at 66d6e2ed on the same trace. A slice that changes
// how the adaptive renderer draws regenerates the snapshot (or retires this test). The flat
// buffer (INTERP_FLAT_BUFFER_MS) is the one change compared against it instead: frames drawn the
// buffer later, with the settle frames it moves pinned by index (valid for an 80 ms buffer only).

/** ['R', kind (0 insert, 1 update), entityId, zoneId, tileX, tileY, facing, action,
 *  moveStartedAtMs, writtenAtMs, arrivalMs, fromZoneId (an update's old zone; null on an insert)] */
type ReplayRow = [
  'R',
  number,
  string,
  number,
  number,
  number,
  string,
  string,
  string,
  string,
  number,
  number | null,
];
/** ['F', the `now` stepWorldFrame got] */
type ReplayFrame = ['F', number];
/** [x, y, action, facing, branch, delayMs] */
type ReplayDrawn = [number, number, string, string, string, number];
type ReplaySnapshotFrame = Record<string, ReplayDrawn>;
interface ReplayFixture {
  readonly source: string;
  readonly generatedBy: string;
  readonly stepMs: number;
  readonly zoneId: number;
  readonly map: { readonly width: number; readonly height: number; readonly walkable: string };
  readonly ownEntityId: string;
  readonly events: readonly (ReplayRow | ReplayFrame)[];
  readonly snapshot: readonly ReplaySnapshotFrame[];
}

describe('wr261204-p.8: a recorded rig trace replays at the default flag as master drew it', () => {
  let cached: ReplayFixture | undefined;
  /** The committed fixture; a missing file throws (ENOENT), so the tests fail, never skip. */
  const fixture = (): ReplayFixture => {
    cached ??= JSON.parse(
      readFileSync(new URL('./remoteReplay.fixture.json', import.meta.url), 'utf8'),
    ) as ReplayFixture;
    return cached;
  };

  /** Every frame's drawn entities, serialized as the snapshot was (JSON), and the clock's write
   *  samples at the end. Each frame is drawn `frameShiftMs` after its recorded clock. */
  function replay(
    playback: RemotePlayback,
    frameShiftMs = 0,
  ): {
    readonly frames: ReplaySnapshotFrame[];
    readonly samples: number;
  } {
    const fx = fixture();
    const store = new AuthoritativeStore(fx.stepMs);
    const clock = new ServerClock({ stepMs: fx.stepMs });
    const resolver = new RenderResolver(fx.stepMs);
    const walkable = walkableIn({
      width: fx.map.width,
      height: fx.map.height,
      walkable: [...fx.map.walkable].map((c) => c === '1'),
    });
    const own = BigInt(fx.ownEntityId);
    const frames: ReplaySnapshotFrame[] = [];
    for (const e of fx.events) {
      if (e[0] === 'R') {
        const [
          ,
          kind,
          id,
          zoneId,
          tileX,
          tileY,
          facing,
          action,
          started,
          written,
          arrivalMs,
          from,
        ] = e;
        const row: StoreCharacter = {
          entityId: BigInt(id),
          zoneId,
          tileX,
          tileY,
          facing: facing as StoreCharacter['facing'],
          action: action as StoreCharacter['action'],
          moveStartedAtMs: BigInt(started),
          moveQueue: [],
          ackedSeq: 0n,
          writtenAtMs: BigInt(written),
          // The trace records no hold; held true draws what master drew (wr261204-w.5).
          held: true,
        };
        // The own character is drawn by the slide clock, never by the remote path.
        if (row.entityId !== own) store.upsertCharacter(row, arrivalMs);
        if (kind === 1 && from === null) throw new Error(`fixture: an update of ${id} has no zone`);
        clock.offerRow(
          kind === 1 ? { kind: 'update', fromZoneId: from as number } : { kind: 'insert' },
          row,
          arrivalMs,
          fx.zoneId,
        );
      } else {
        const now = e[1] + frameShiftMs;
        const out = resolver.resolve({
          characters: store.characters(),
          ownEntityId: own,
          predicted: undefined,
          snapped: false,
          now,
          currentZoneId: fx.zoneId,
          reduceMotion: false,
          walkable,
          timeline: remoteTimeline(playback, clock, 1000 / 60, now),
        });
        const frame: Record<string, unknown[]> = {};
        for (const ent of out) {
          const why = whyRemote(ent);
          frame[String(ent.entityId)] = [
            ent.x,
            ent.y,
            ent.action,
            ent.facing,
            why?.branch ?? null,
            why?.delayMs ?? null,
          ];
        }
        frames.push(frame as ReplaySnapshotFrame);
      }
    }
    // The snapshot went through JSON: the same round trip here (a -0 reads as 0 on both sides).
    return {
      frames: JSON.parse(JSON.stringify(frames)) as ReplaySnapshotFrame[],
      samples: clock.sampleCount(),
    };
  }

  /** Every (frame, entity) where the two runs differ, as one line each. */
  function differences(
    got: readonly ReplaySnapshotFrame[],
    want: readonly ReplaySnapshotFrame[],
  ): { readonly frame: number; readonly line: string }[] {
    const out: { frame: number; line: string }[] = [];
    const n = Math.max(got.length, want.length);
    for (let i = 0; i < n; i += 1) {
      const g = got[i] ?? {};
      const w = want[i] ?? {};
      for (const id of new Set([...Object.keys(g), ...Object.keys(w)])) {
        const a = JSON.stringify(g[id] ?? null);
        const b = JSON.stringify(w[id] ?? null);
        if (a !== b) out.push({ frame: i, line: `frame ${i}, entity ${id}: ${a}, snapshot ${b}` });
      }
    }
    return out;
  }

  it('the flag at its default draws every remote where master`s renderer drew it, INTERP_FLAT_BUFFER_MS later [wr261204-p.8] [wr261204-y14.1]', async () => {
    // The snapshot predates the flat buffer: every frame drawn 80 ms later reads the same render
    // clock, so it draws the same positions and branches at a delay 80 ms longer (the largest
    // snapshot delay, 407 ms, stays under the 500 ms clamp). The one exception: a continued
    // walk's window is timed on the frame clock, so against the render clock it ends sooner, and
    // the settle-back after each of the three continued walks of the trace starts four or five
    // frames early: frames 314-322, 855-864 and 1357-1366. In each run the snapshot is first
    // still continued while this draw already slews back, then (in two runs) both slew, then this
    // draw holds Idle on the whole tile the snapshot still slews toward. Both lie between the
    // tile and the continued offset's cap along the walk, so they differ on one axis by less than
    // CONTINUE_MAX_TILES, and this draw is always the nearer to the tile.
    const { resolveRemotePlayback } = await import('../shell/config');
    const warn = vi.fn<(msg: string) => void>();
    const playback = resolveRemotePlayback(undefined, false, warn);
    const fx = fixture();
    const want = fx.snapshot.map((frame) =>
      Object.fromEntries(
        Object.entries(frame).map(([id, v]) => [
          id,
          v[5] === null ? v : [...v.slice(0, 5), (v[5] as number) + INTERP_FLAT_BUFFER_MS],
        ]),
      ),
    ) as ReplaySnapshotFrame[];
    const got = replay(playback, INTERP_FLAT_BUFFER_MS).frames;
    const span = (from: number, to: number): number[] =>
      Array.from({ length: to - from + 1 }, (_, k) => from + k);
    // The snapshot still continued while this draw slews back.
    const snapshotContinues = [...span(314, 317), ...span(855, 859), ...span(1357, 1361)];
    // On its tile while the snapshot slews toward it.
    const arrivedEarly = [...span(319, 322), ...span(860, 864), ...span(1363, 1366)];
    const settle = [...span(314, 322), ...span(855, 864), ...span(1357, 1366)];
    expect(differences(got, want).map((d) => d.frame)).toEqual(settle);
    for (const i of settle) {
      const [g, w] = [got[i]!['3']!, want[i]!['3']!];
      expect(g[3], `frame ${i}: facing`).toBe(w[3]);
      expect(g[5]).toBe(w[5]);
      expect(g[5], `frame ${i}: the snapshot's delay plus 80 ms`).toBe(
        (fx.snapshot[i]!['3']![5] as number) + 80,
      );
      const dx = Math.abs((g[0] as number) - (w[0] as number));
      const dy = Math.abs((g[1] as number) - (w[1] as number));
      expect(dx + dy, `frame ${i}`).toBeGreaterThan(0);
      expect(dx + dy, `frame ${i}`).toBeLessThan(CONTINUE_MAX_TILES);
      expect(Math.min(dx, dy), `frame ${i}: apart along the walk only`).toBe(0);
      if (arrivedEarly.includes(i)) {
        expect(w[4], `frame ${i}: the snapshot is still slewing`).toBe('slew');
        expect(g[4], `frame ${i}: arrived, so held`).toBe('hold');
        expect(g[2], `frame ${i}: on its tile, the row's action`).toBe('Idle');
        expect([g[0], g[1]], `frame ${i}: on a whole tile`).toEqual([
          Math.round(w[0] as number),
          Math.round(w[1] as number),
        ]);
      } else {
        expect(g[2], `frame ${i}: action`).toBe(w[2]);
        expect(g[4], `frame ${i}: the settle-back is a slew`).toBe('slew');
        expect(w[4], `frame ${i}: the snapshot`).toBe(
          snapshotContinues.includes(i) ? 'continue' : 'slew',
        );
        const tile = [Math.round(g[0] as number), Math.round(g[1] as number)];
        const off = (p: ReplayDrawn): number =>
          Math.abs((p[0] as number) - tile[0]!) + Math.abs((p[1] as number) - tile[1]!);
        expect(off(g), `frame ${i}: this draw nearer its tile`).toBeLessThan(off(w));
      }
    }
    const unchanged = (frames: readonly ReplaySnapshotFrame[]) =>
      frames.filter((_, i) => !settle.includes(i));
    expect(unchanged(got)).toEqual(unchanged(want));
    expect(warn).not.toHaveBeenCalled();
  });

  it('the clock playback differs from the snapshot in 100 frames or more, with 64 write samples or more [wr261204-p.8]', () => {
    const fx = fixture();
    const run = replay('clock');
    const frames = new Set(differences(run.frames, fx.snapshot).map((d) => d.frame));
    expect(frames.size).toBeGreaterThanOrEqual(100);
    expect(run.samples).toBeGreaterThanOrEqual(64);
  });

  it('the fixture is a long remote walk with mid-step frames, every branch and update rows [wr261204-p.8]', () => {
    const fx = fixture();
    const frameEvents = fx.events.filter((e) => e[0] === 'F');
    expect(frameEvents.length).toBeGreaterThanOrEqual(1_000);
    expect(fx.snapshot.length).toBe(frameEvents.length);
    const framesPerId = new Map<string, number>();
    let pairs = 0;
    let offInteger = 0;
    const branches = new Set<string>();
    for (const frame of fx.snapshot) {
      for (const [id, [x, y, , , branch]] of Object.entries(frame)) {
        framesPerId.set(id, (framesPerId.get(id) ?? 0) + 1);
        pairs += 1;
        if (!Number.isInteger(x) || !Number.isInteger(y)) offInteger += 1;
        branches.add(branch);
      }
    }
    expect(
      Math.max(0, ...framesPerId.values()),
      'one remote in 1,000 frames',
    ).toBeGreaterThanOrEqual(1_000);
    expect(offInteger / pairs, 'mid-step share of the drawn pairs').toBeGreaterThanOrEqual(0.1);
    for (const b of ['interpolate', 'hold', 'continue']) {
      expect(branches.has(b), `the branch ${b} occurs`).toBe(true);
    }
    expect(fx.map.walkable.length).toBe(fx.map.width * fx.map.height);
    const rows = fx.events.filter((e): e is ReplayRow => e[0] === 'R');
    expect(
      rows.filter((r) => r[1] === 1).length,
      'update rows in the trace',
    ).toBeGreaterThanOrEqual(64);
  });
});

// ---------------------------------------------------------------------------
// Red-team tests (wr261204-w): the not-held correction on every axis, and a forged held flag,
// through a real store and resolver.
// ---------------------------------------------------------------------------

describe('a not-held row through a real store [wr261204-w red-team]', () => {
  const EPS = 1e-9;
  type Dir = StoreCharacter['facing'];
  const D: Record<string, { dx: number; dy: number }> = {
    East: { dx: 1, dy: 0 },
    West: { dx: -1, dy: 0 },
    North: { dx: 0, dy: -1 },
    South: { dx: 0, dy: 1 },
  };
  const row = (x: number, y: number, facing: Dir, held: boolean): StoreCharacter => ({
    entityId: 9n,
    zoneId: 1,
    tileX: x,
    tileY: y,
    facing,
    action: 'Walking',
    moveStartedAtMs: 0n,
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: 0n,
    held,
  });
  function play(arrivals: { at: number; row: StoreCharacter }[], from: number, to: number) {
    const store = new AuthoritativeStore(STEP_MS);
    const rs = new RenderResolver(STEP_MS);
    const q = [...arrivals].sort((a, b) => a.at - b.at);
    const out: { now: number; x: number; y: number; branch: string }[] = [];
    for (let now = from; now <= to; now += 10) {
      while (q.length && q[0]!.at <= now) {
        const a = q.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      const e = rs
        .resolve({
          characters: [...store.characters()],
          ownEntityId: undefined,
          predicted: undefined,
          snapped: false,
          now,
          walkable: () => true,
        })
        .find((d) => d.entityId === 9n)!;
      out.push({ now, x: e.x, y: e.y, branch: whyRemote(e)!.branch });
    }
    return out;
  }
  const walk = (dir: string, held: boolean) => {
    const { dx, dy } = D[dir]!;
    return [1000, 1200, 1400].map((at, k) => ({
      at,
      row: row(10 + k * dx, 10 + k * dy, dir as Dir, held),
    }));
  };

  it.each([
    'East',
    'West',
    'North',
    'South',
  ])('a held->not-held flip on the same tile draws %s remote back onto its tile, on every axis [wr261204-w red-team]', (dir) => {
    const { dx, dy } = D[dir]!;
    const tx = 10 + 2 * dx;
    const ty = 10 + 2 * dy;
    const t = play(
      [...walk(dir, true), { at: 1790, row: row(tx, ty, dir as Dir, false) }],
      1000,
      2400,
    );
    const at1780 = t.find((f) => f.now === 1780)!;
    expect((at1780.x - tx) * dx + (at1780.y - ty) * dy, 'continued before the flip').toBeCloseTo(
      CONTINUE_MAX_TILES,
      9,
    );
    for (const f of t.filter((d) => d.now >= 1790)) {
      expect(f.x, `x at ${f.now}`).toBeCloseTo(tx, 9);
      expect(f.y, `y at ${f.now}`).toBeCloseTo(ty, 9);
    }
  });

  it('a forged held:true on a stopped remote never draws it more than the cap past its tile, and not at all after the window [wr261204-w red-team]', () => {
    const forged: { at: number; row: StoreCharacter }[] = [];
    for (let at = 1450; at <= 4000; at += 100) forged.push({ at, row: row(12, 10, 'East', true) });
    const t = play([...walk('East', true), ...forged], 1000, 4100);
    for (const f of t) expect(f.x).toBeLessThanOrEqual(12 + CONTINUE_MAX_TILES + EPS);
    for (const f of t.filter((d) => d.now >= 2400)) expect(f.x, `x at ${f.now}`).toBeCloseTo(12, 9);
  });

  it('a not-held walk reports hold (never continue or slew) once it reaches its tile [wr261204-w red-team]', () => {
    const t = play(walk('East', false), 1000, 2400);
    for (const f of t.filter((d) => d.now >= 1700))
      expect(f.branch, `branch at ${f.now}`).toBe('hold');
  });
});

// ---------------------------------------------------------------------------
// Watcher mode: a resolver built with a feed draws each remote with its own RemoteWatcher on one
// RenderClock. Rows and events go through a real AuthoritativeStore; server time equals local
// time and Delta is 40 ms, so the render time is the frame clock less 40 less 80.
// ---------------------------------------------------------------------------
import { FEED_KEPT, type StoreMoveEvent } from '../net/store';

describe('watcher mode: remotes drawn by their watchers from the store feed', () => {
  const ID = 21n;
  const OWN = 20n;
  const DELTA = 40;
  const OPEN = (): boolean => true;
  const EPS = 1e-9;
  type Dir = StoreCharacter['facing'];
  type Drawn = ReturnType<RenderResolver['resolve']>[number];
  const WATCHER_BRANCHES: readonly string[] = [
    'known',
    'implied',
    'withdraw',
    'stand',
    'place',
    'reduced-motion',
  ];
  const SIX: readonly RemoteBranch[] = [
    'interpolate',
    'hold',
    'continue',
    'slew',
    'place',
    'reduced-motion',
  ];

  const wrow = (
    x: number,
    y: number,
    slot: number,
    written: number,
    held = true,
    facing: Dir = 'East',
    entityId = ID,
  ): StoreCharacter => ({
    entityId,
    zoneId: 1,
    tileX: x,
    tileY: y,
    facing,
    action: 'Walking',
    moveStartedAtMs: BigInt(slot),
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: BigInt(written),
    held,
  });
  const stop = (x: number, y: number, fromSlot: number, accepted: number): StoreMoveEvent => ({
    entityId: ID,
    zoneId: 1,
    seq: 9n,
    kind: 'StopReleased',
    dir: 'East',
    fromX: x,
    fromY: y,
    fromSlotMs: BigInt(fromSlot),
    prevDir: 'East',
    acceptedAtMs: BigInt(accepted),
  });

  interface Arrival {
    readonly at: number;
    readonly row?: StoreCharacter;
    readonly event?: StoreMoveEvent;
  }
  interface Seen {
    readonly e: Drawn;
    readonly w: RemoteWhy;
  }

  /** A held East walk: each step's slot 200 ms after the last, its row written 50 ms into the
   *  slot and arriving 20 ms after the write. */
  const WALK: readonly Arrival[] = [
    { at: 1020, row: wrow(0, 0, 900, 1000) },
    { at: 1270, row: wrow(1, 0, 1200, 1250) },
    { at: 1470, row: wrow(2, 0, 1400, 1450) },
    { at: 1670, row: wrow(3, 0, 1600, 1650) },
  ];
  /** The same walk released on (3,0): the stop dated at the end of the last slot. */
  const STOP: Arrival = { at: 1900, event: stop(3, 0, 1800, 1880) };
  /** `arrivals` reaching the client 60 ms later, a row 80 ms after its write: the render time of
   *  its first frame (serverNow - Delta 40 - the flat buffer 80) is 10 ms past its step's slot,
   *  so each step of the walk starts late and is drawn over 0.9 of a step. */
  const late = (arrivals: readonly Arrival[]): Arrival[] =>
    arrivals.map((a) => ({ ...a, at: a.at + 60 }));

  const clockAt = (now: number): ResolveInput['timeline'] => ({ serverNowMs: now, deltaMs: DELTA });

  function harness(arrivals: readonly Arrival[], withWatcher = true) {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = withWatcher
      ? new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) })
      : new RenderResolver(STEP_MS);
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    const deliver = (now: number): void => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        if (a.row) store.upsertCharacter(a.row, a.at);
        if (a.event) store.addMoveEvent(a.event, a.at);
      }
    };
    const frame = (now: number, extra: Partial<ResolveInput> = {}): Seen => {
      deliver(now);
      const out = resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          timeline: clockAt(now),
          ...extra,
        }),
      );
      const e = out.find((d) => d.entityId === ID);
      expect(e, `remote drawn at ${now}`).toBeDefined();
      const w = whyRemote(e!);
      expect(w, `an account at ${now}`).toBeDefined();
      return { e: e!, w: w! };
    };
    const run = (from: number, to: number, extra: Partial<ResolveInput> = {}): Seen[] => {
      const seen: Seen[] = [];
      for (let now = from; now <= to; now += 10) seen.push(frame(now, extra));
      return seen;
    };
    return { store, resolver, deliver, frame, run };
  }

  const toWatcherRow = (r: StoreCharacter): WatcherRow => ({
    zoneId: r.zoneId,
    tileX: r.tileX,
    tileY: r.tileY,
    facing: r.facing,
    held: r.held,
    slotMs: Number(r.moveStartedAtMs),
    writtenAtMs: Number(r.writtenAtMs),
  });
  const toWatcherEvent = (ev: StoreMoveEvent): WatcherEvent => ({
    kind: ev.kind,
    dir: ev.dir,
    prevDir: ev.prevDir,
    fromX: ev.fromX,
    fromY: ev.fromY,
    fromSlotMs: Number(ev.fromSlotMs),
    acceptedAtMs: Number(ev.acceptedAtMs),
  });

  it('a held straight walk is drawn by the watcher: its branch, Delta, target and a delay of serverNow minus render time', () => {
    const h = harness(late(WALK));
    h.run(1080, 1350);
    const { e, w } = h.frame(1360);
    expect(w.watcher, 'a watcher account').toBeDefined();
    const wt = w.watcher!;
    expect(WATCHER_BRANCHES).toContain(w.branch);
    expect(w.branch).toBe(wt.branch);
    expect(w.branch, 'mid-step on the first known step').toBe('known');
    expect(wt.deltaMs).toBe(40);
    // serverNow 1360 - Delta 40 - the flat buffer 80.
    expect(wt.targetMs).toBe(1240);
    expect(wt.renderTimeMs).toBe(1240);
    expect(w.delayMs).toBe(1360 - wt.renderTimeMs);
    expect(w.delayMs).toBe(120);
    // The step slotted at 1200 starts late at render time 1210 (its row's first frame, 1330)
    // and is drawn over 0.9 of 200 ms: 30 ms in at render time 1240.
    expect(e.x).toBeCloseTo(30 / (0.9 * 200), 9);
    expect(e.y).toBe(0);
    expect(e.facing).toBe('East');
    expect(e.action).toBe('Walking');
  });

  it('a remote standing between rows reports the watcher`s stand branch and its row`s Walking action as Idle', () => {
    const h = harness(WALK);
    const first = h.frame(1020);
    expect(first.w.branch).toBe('place');
    expect(first.w.lastCause.cause).toBe('first-frame');
    const { e, w } = h.frame(1100);
    expect(w.branch).toBe('stand');
    expect(w.watcher?.branch).toBe('stand');
    expect(e.x).toBe(0);
    expect(e.action).toBe('Idle');
  });

  it('the positions drawn over a run of frames equal replay of the same rows, events and frames [wr261204-y2.5]', async () => {
    const { replay } = await import('./remoteTimeline');
    const arrivals = [...WALK, STOP];
    const h = harness(arrivals);
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    const inputs: WatcherInput[] = [];
    const drawn: Seen[] = [];
    for (let now = 1020; now <= 2300; now += 10) {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        if (a.row) inputs.push({ type: 'row', row: toWatcherRow(a.row) });
        if (a.event) inputs.push({ type: 'event', event: toWatcherEvent(a.event) });
      }
      inputs.push({
        type: 'frame',
        frame: { wallMs: now, serverNowMs: now, deltaMs: DELTA, walkable: OPEN },
      });
      drawn.push(h.frame(now));
    }
    const expected = replay({ stepMs: 200, turnMs: 150 }, inputs);
    expect(expected).toHaveLength(drawn.length);
    for (const [i, d] of drawn.entries()) {
      const want = expected[i]!;
      const at = 1020 + 10 * i;
      expect({ x: d.e.x, y: d.e.y, facing: d.e.facing }, `frame ${at}`).toEqual({
        x: want.x,
        y: want.y,
        facing: want.facing,
      });
      expect(d.w.branch, `branch at ${at}`).toBe(want.why.branch);
      expect(d.w.watcher?.renderTimeMs, `render time at ${at}`).toBe(want.why.renderTimeMs);
      expect(d.w.watcher?.targetMs, `target at ${at}`).toBe(want.targetMs);
    }
    // The run moves: the comparison covers a walk, not a remote standing still.
    expect(new Set(drawn.map((d) => d.e.x)).size).toBeGreaterThan(20);
  });

  it('a stop event fed through the store ends the implied step on the stop tile, and its frame`s cause is event', () => {
    const h = harness(late([...WALK, STOP]));
    const before = h.run(1080, 1950);
    const last = before[before.length - 1]!;
    expect(last.w.branch, 'the implied step past (3,0) is drawn').toBe('implied');
    expect(last.e.x).toBeGreaterThan(3 + 0.1);
    const atStop = h.frame(1960);
    expect(atStop.w.lastCause.cause).toBe('event');
    expect(atStop.w.lastCause.at).toBe(1960);
    expect(atStop.w.watcher?.heldSetBy).toBe('StopReleased');
    expect(atStop.w.watcher?.held).toBe(false);
    expect(atStop.w.watcher?.stamps.eventFromSlotMs).toBe(1800);
    expect(atStop.w.watcher?.stamps.eventAcceptedAtMs).toBe(1880);
    for (const s of h.run(2060, 2360)) {
      expect(s.e.x, 'back on the stop tile').toBeCloseTo(3, 9);
      expect(s.e.y).toBe(0);
      expect(s.w.watcher?.impliedTile ?? null).toBeNull();
    }
  });

  it('a row that relocates the remote is drawn on its tile, and its frame`s cause is row', () => {
    const h = harness([...WALK, { at: 1710, row: wrow(9, 0, 1690, 1700) }]);
    const before = h.run(1020, 1700);
    expect(before[before.length - 1]!.w.branch).not.toBe('place');
    const { e, w } = h.frame(1710);
    expect(e.x).toBe(9);
    expect(e.y).toBe(0);
    expect(w.branch).toBe('place');
    expect(w.lastCause.cause).toBe('row');
  });

  it('isWarp reaches the watcher: no implied step off a warp tile, and one is drawn without it', () => {
    const onWarp = (x: number, y: number): boolean => x === 3 && y === 0;
    const warped = harness(WALK).run(1020, 2160, { isWarp: onWarp });
    const plain = harness(WALK).run(1020, 2160);
    const lastWarped = warped[warped.length - 1]!;
    const lastPlain = plain[plain.length - 1]!;
    expect(lastWarped.e.x, 'stands on the warp tile').toBeCloseTo(3, 9);
    expect(Math.max(...warped.map((s) => s.e.x))).toBeLessThanOrEqual(3 + EPS);
    expect(lastPlain.e.x, 'one implied tile past (3,0)').toBeCloseTo(4, 9);
  });

  it('a remote`s first watcher frame draws it on its newest row`s tile though the feed holds older rows, and never behind it', () => {
    const h = harness(WALK);
    h.deliver(1700);
    expect(h.store.feed(ID)).toHaveLength(4);
    const first = h.frame(1700);
    expect(first.e.x).toBe(3);
    expect(first.e.y).toBe(0);
    expect(first.w.lastCause.cause).toBe('first-frame');
    for (const s of h.run(1710, 2100)) {
      expect(s.e.x, 'no replay of the older rows, no implied step without a known step').toBe(3);
    }
  });

  it('a feed gap of more than FEED_KEPT items between two frames restarts the watcher on the newest row', () => {
    const between = (count: number): Arrival[] => {
      const out: Arrival[] = [];
      for (let i = 1; i < count; i += 1) out.push({ at: 1100 + i, row: wrow(0, 0, 900, 1000 + i) });
      out.push({ at: 1290, row: wrow(2, 0, 1250, 1260) });
      return out;
    };
    const r0: Arrival = { at: 1020, row: wrow(0, 0, 900, 1000) };

    const gap = harness([r0, ...between(FEED_KEPT + 8)]);
    gap.frame(1100);
    const restarted = gap.frame(1300);
    expect(restarted.e.x, 'restarted on the newest row').toBe(2);
    expect(restarted.w.branch).toBe('place');

    // Positive control: the same rows with no gap are fed and walked, not placed.
    const fed = harness([r0, ...between(FEED_KEPT - 2)]);
    fed.frame(1100);
    const walked = fed.frame(1300);
    expect(walked.e.x).toBeLessThan(1);
    expect(walked.w.branch).not.toBe('place');
  });

  it('timeline null draws the newest row`s tile, and the next clock frame places the remote there', () => {
    const h = harness(WALK.slice(0, 2));
    h.run(1020, 1390);
    const tiles = h.frame(1600, { timeline: null });
    expect(tiles.w.watcher).toBeUndefined();
    expect([tiles.e.x, tiles.e.y]).toEqual([1, 0]);
    const next = h.frame(1610);
    expect([next.e.x, next.e.y]).toEqual([1, 0]);
    expect(next.w.branch).toBe('place');
  });

  // With no clock reading a remote stands on its newest row's tile, facing as the row faces,
  // on every such frame: no slide toward a row that moved.
  it('frames with no server-clock reading draw a remote exactly on its newest row`s tile and facing, before and after the row moves [wr261204-z.3]', () => {
    const h = harness([
      { at: 1020, row: wrow(0, 0, 900, 1000, false, 'South') },
      { at: 1270, row: wrow(1, 0, 1200, 1250, false, 'North') },
    ]);
    const first = h.frame(1100, { timeline: null });
    expect([first.e.x, first.e.y, first.e.facing]).toEqual([0, 0, 'South']);
    for (const now of [1270, 1280, 1290]) {
      const { e } = h.frame(now, { timeline: null });
      expect([e.x, e.y, e.facing], `frame ${now}`).toEqual([1, 0, 'North']);
    }
  });

  // A resolver built with its watcher dependencies draws a remote through its watcher on a clock reading.
  it('a resolver built with its dependencies draws a remote through its watcher on a clock reading [wr261204-z.3]', () => {
    const h = harness(WALK);
    h.run(1020, 1350);
    const { w } = h.frame(1360);
    expect(w.watcher, 'a watcher account').toBeDefined();
    expect(WATCHER_BRANCHES).toContain(w.branch);
    expect(w.branch).toBe(w.watcher?.branch);
  });

  it('reduced motion draws the row`s tile with branch reduced-motion, and the next clock frame places the remote there', () => {
    const h = harness(WALK.slice(0, 2));
    h.run(1020, 1390);
    const reduced = h.frame(1600, { reduceMotion: true });
    expect([reduced.e.x, reduced.e.y]).toEqual([1, 0]);
    expect(reduced.w.branch).toBe('reduced-motion');
    const next = h.frame(1610);
    expect([next.e.x, next.e.y]).toEqual([1, 0]);
    expect(next.w.branch).toBe('place');
  });

  it('reset() drops the watchers: the next frame is a first frame on the newest row`s tile', () => {
    const h = harness(WALK);
    h.run(1020, 1500);
    h.resolver.reset();
    const { e, w } = h.frame(1510);
    expect(w.lastCause.cause).toBe('first-frame');
    expect(w.branch).toBe('place');
    expect(e.x).toBe(2);
  });

  it('the own character with a predicted state is drawn from the slide clock, with no watcher account', () => {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
    store.upsertCharacter(wrow(5, 5, 900, 1000, true, 'South', OWN), 1020);
    store.upsertCharacter(wrow(0, 0, 900, 1000), 1020);
    const out = resolver.resolve(
      makeInput({
        characters: [...store.characters()],
        ownEntityId: OWN,
        predicted: makePredicted(6, 5),
        now: 1020,
        walkable: OPEN,
        timeline: clockAt(1020),
      }),
    );
    const own = out.find((d) => d.entityId === OWN)!;
    const remote = out.find((d) => d.entityId === ID)!;
    expect(whyRemote(own)).toBeUndefined();
    expect([own.x, own.y]).toEqual([6, 5]);
    expect(whyRemote(remote)?.watcher).toBeDefined();
  });

  it('an NPC-like remote (held false, one step per row) is walked step by step with no implied step', () => {
    const NPC_WALK: readonly Arrival[] = late(WALK).map((a) => ({
      at: a.at,
      row: { ...a.row!, held: false },
    }));
    const h = harness(NPC_WALK);
    for (let now = 1080; now <= 2260; now += 10) {
      const s = h.frame(now);
      const newest = h.store.character(ID)!.row.tileX;
      expect(s.e.x, `never past the newest row at ${now}`).toBeLessThanOrEqual(newest + EPS);
      expect(s.w.watcher?.impliedTile ?? null, `no implied tile at ${now}`).toBeNull();
      if (now === 1360) expect(s.e.x, 'walked, not jumped').toBeCloseTo(30 / (0.9 * 200), 9);
      if (now === 1520) expect(s.e.x, 'stands between the rows').toBe(1);
    }
    expect(h.frame(2270).e.x).toBe(3);
  });

  it('without a feed, a frame with a clock reading is drawn by the existing playback: no watcher account, one of the six branches', () => {
    const h = harness(WALK, false);
    const seen = h.run(1020, 1700);
    for (const s of seen) {
      expect(s.w.watcher).toBeUndefined();
      expect(SIX).toContain(s.w.branch);
    }
  });

  it('a row and then an event fed before one frame make that frame`s cause event', () => {
    const h = harness([
      WALK[0]!,
      { at: 1400, row: wrow(1, 0, 1200, 1390) },
      { at: 1401, event: stop(1, 0, 1400, 1395) },
    ]);
    const before = h.run(1020, 1390);
    expect(before[before.length - 1]!.w.branch).toBe('stand');
    const { w } = h.frame(1410);
    expect(w.branch).not.toBe('stand');
    expect(w.lastCause.cause).toBe('event');
    expect(w.lastCause.at).toBe(1410);
  });

  it('after reset() the next clock frame`s render time is its own target: the render clock was dropped [wr261204-y2.18] [wr261204-y14.1]', () => {
    const h = harness(WALK);
    h.run(1020, 1500);
    h.resolver.reset();
    const { w } = h.frame(1510, { timeline: { serverNowMs: 500, deltaMs: DELTA } });
    // serverNow 500 - Delta 40 - the flat buffer 80.
    expect(w.watcher?.targetMs).toBe(380);
    expect(w.watcher?.renderTimeMs).toBe(380);
  });

  /** A resolver in watcher mode whose feed records every entity id it is asked for. */
  function recordingResolver() {
    const store = new AuthoritativeStore(STEP_MS);
    const reads: bigint[] = [];
    const resolver = new RenderResolver(STEP_MS, {
      turnMs: 150,
      feed: (id) => {
        reads.push(id);
        return store.feed(id);
      },
    });
    const at = (now: number, extra: Partial<ResolveInput> = {}): Drawn[] =>
      resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          timeline: clockAt(now),
          ...extra,
        }),
      );
    return { store, reads, at };
  }

  it('the own character with a predicted state never has its feed read; without a predicted state it is drawn by a watcher', () => {
    const r = recordingResolver();
    r.store.upsertCharacter(wrow(5, 5, 900, 1000, true, 'South', OWN), 1020);
    r.store.upsertCharacter(wrow(0, 0, 900, 1000), 1020);
    for (const now of [1020, 1030, 1040]) {
      const out = r.at(now, { ownEntityId: OWN, predicted: makePredicted(5, 5) });
      expect(whyRemote(out.find((d) => d.entityId === OWN)!), `own at ${now}`).toBeUndefined();
    }
    expect(r.reads).toContain(ID);
    expect(r.reads).not.toContain(OWN);
    // Control: the same entity with no predicted state is a remote, read and drawn by a watcher.
    const out = r.at(1050, { ownEntityId: OWN, predicted: undefined });
    expect(r.reads).toContain(OWN);
    expect(whyRemote(out.find((d) => d.entityId === OWN)!)?.watcher).toBeDefined();
  });

  it('a remote whose row moves to another zone at a date the render time has passed is not drawn and its feed is not read again; back in the zone its first frame is a first-frame place [wr261204-y9.3]', () => {
    const r = recordingResolver();
    const zone1 = { currentZoneId: 1 };
    // Every row here was written before the render time of the frame it reaches.
    r.store.upsertCharacter(wrow(0, 0, 0, 100), 1020);
    r.at(1020, zone1);
    r.at(1030, zone1);
    expect(r.reads, 'read while in the zone').toContain(ID);
    r.store.upsertCharacter({ ...wrow(1, 0, 0, 900), zoneId: 2 }, 1040);
    const away = r.at(1050, zone1);
    expect(away.find((d) => d.entityId === ID)).toBeUndefined();
    const readsBefore = r.reads.length;
    r.at(1060, zone1);
    expect(r.reads.slice(readsBefore)).not.toContain(ID);
    r.store.upsertCharacter(wrow(1, 0, 0, 1000), 1125);
    const back = r.at(1130, zone1).find((d) => d.entityId === ID)!;
    const w = whyRemote(back)!;
    expect(w.branch).toBe('place');
    expect(w.lastCause.cause).toBe('first-frame');
    expect([back.x, back.y]).toEqual([1, 0]);
  });

  it.each<[string, boolean]>([
    ['first', true],
    ['second', false],
  ])('with the walker listed %s, the shared render time runs at wall speed while any watcher is compressing and at 1/0.9 once none is [wr261204-y2.18] [wr261204-y14.1]', (_order, walkerFirst) => {
    const WALKER = ID;
    const STILL = 22n;
    const WALL_MS = 16;
    const SERVER_MS = 24;
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
    const seeds = [
      wrow(0, 0, 900, 900, false, 'East', WALKER),
      wrow(5, 5, 900, 900, false, 'East', STILL),
    ];
    for (const s of walkerFirst ? seeds : [...seeds].reverse()) store.upsertCharacter(s, 1000);
    // Server time runs 24 ms per 16 ms frame: the target pulls ahead, so the clock is behind.
    const frame = (k: number) => {
      const out = resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now: 1060 + WALL_MS * k,
          walkable: OPEN,
          timeline: { serverNowMs: 1060 + SERVER_MS * k, deltaMs: DELTA },
        }),
      );
      const of = (id: bigint) => whyRemote(out.find((d) => d.entityId === id)!)!.watcher!;
      return { still: of(STILL), walker: of(WALKER) };
    };
    const rt = [frame(0).still.renderTimeMs];
    // serverNow 1060 - Delta 40 - the flat buffer 80.
    expect(rt[0]).toBe(940);
    // A late step: slot 900, first scheduled on frame 1, drawn over 0.9 × 200 ms.
    store.upsertCharacter(wrow(1, 0, 900, 960, false, 'East', WALKER), 1061);
    const first = frame(1);
    rt.push(first.still.renderTimeMs);
    expect(first.walker.renderTimeMs).toBe(first.still.renderTimeMs);
    expect(rt[1]! - rt[0]!, 'nothing compressing on the frame before').toBeCloseTo(
      WALL_MS / 0.9,
      9,
    );
    const step = first.walker.knownMoves.find((m) => m.kind === 'step' && m.toX === 1)!;
    expect(step.compressed).toBe(true);
    const end = step.startMs! + step.durationMs!;
    let slow = 0;
    let fast = 0;
    for (let k = 2; k <= 24; k += 1) {
      const { still } = frame(k);
      rt.push(still.renderTimeMs);
      expect(still.targetMs - still.renderTimeMs, `behind the target at ${k}`).toBeGreaterThan(0);
      const dt = rt[k]! - rt[k - 1]!;
      if (rt[k - 1]! < end) {
        expect(dt, `frame ${k}, the step unfinished`).toBeCloseTo(WALL_MS, 9);
        slow += 1;
      } else {
        expect(dt, `frame ${k}, nothing compressing`).toBeCloseTo(WALL_MS / 0.9, 9);
        fast += 1;
      }
    }
    expect(slow).toBeGreaterThanOrEqual(10);
    expect(fast).toBeGreaterThanOrEqual(5);
  });

  /** Two rows not held, resting on (1,0) from render time 1400. */
  const REST: readonly Arrival[] = [
    { at: 1020, row: wrow(0, 0, 900, 1000, false) },
    { at: 1270, row: wrow(1, 0, 1200, 1250, false) },
  ];

  it.each([
    1, 2, 3,
  ])('a remote removed and re-added between two frames, %i tile(s) on along its line, reads on in its kept feed: walked from where it was drawn, not placed [wr261204-y9.3]', (k) => {
    // REST with its first row written before the render time of its first frame.
    const h = harness([{ at: 1020, row: wrow(0, 0, 640, 840, false) }, REST[1]!]);
    const before = h.run(1020, 1600);
    const rest = before[before.length - 1]!;
    expect([rest.e.x, rest.e.y]).toEqual([1, 0]);
    h.store.removeCharacter(ID);
    h.store.upsertCharacter(wrow(1 + k, 0, 1600, 1600, false), 1605);
    // The kept feed goes on: the two old items, then the new row.
    expect(h.store.feed(ID).map((i) => i.n)).toEqual([1, 2, 3]);
    const { e, w } = h.frame(1610);
    expect(w.branch).not.toBe('place');
    expect([e.x, e.y]).toEqual([1, 0]);
    expect(h.frame(2600).e.x).toBe(1 + k);
  });

  it('with exactly FEED_KEPT items since the last frame the watcher restarts on the newest row; with FEED_KEPT - 1 it reads on', () => {
    const between = (count: number): Arrival[] => {
      const out: Arrival[] = [];
      for (let i = 1; i < count; i += 1) out.push({ at: 1100 + i, row: wrow(0, 0, 900, 1000 + i) });
      out.push({ at: 1290, row: wrow(2, 0, 1250, 1260) });
      return out;
    };
    const r0: Arrival = { at: 1020, row: wrow(0, 0, 900, 1000) };

    const full = harness([r0, ...between(FEED_KEPT)]);
    full.frame(1100);
    full.deliver(1300);
    // The item the last frame read (n = 1) has just left the feed.
    expect(full.store.feed(ID)[0]?.n).toBe(2);
    const restarted = full.frame(1300);
    expect(restarted.w.branch).toBe('place');
    expect(restarted.e.x).toBe(2);

    const kept = harness([r0, ...between(FEED_KEPT - 1)]);
    kept.frame(1100);
    const walked = kept.frame(1300);
    expect(walked.w.branch).not.toBe('place');
    expect(walked.e.x).toBeLessThan(1);
  });

  it('warpIn is true exactly on the from tiles of the grid`s warps', () => {
    const isWarp = warpIn({ warps: [{ from: { x: 2, y: 3 } }, { from: { x: 5, y: 0 } }] });
    for (let y = -1; y <= 6; y += 1) {
      for (let x = -1; x <= 6; x += 1) {
        const want = (x === 2 && y === 3) || (x === 5 && y === 0);
        expect(isWarp(x, y), `(${x},${y})`).toBe(want);
      }
    }
  });

  it('warpIn is false everywhere for a grid with no warps', () => {
    for (const grid of [{}, { warps: [] }]) {
      const isWarp = warpIn(grid);
      for (let y = -1; y <= 6; y += 1) {
        for (let x = -1; x <= 6; x += 1) expect(isWarp(x, y), `(${x},${y})`).toBe(false);
      }
    }
  });
});

describe('watcher mode: the stop bound of a remote`s rows', () => {
  const ID = 21n;
  const DELTA = 40;
  const OPEN = (): boolean => true;
  /** The tile the server starts a wild battle on, along the walk. */
  const FIRE = { x: 3, y: 0 } as const;
  type Bound = { readonly x: number; readonly y: number } | undefined;
  type Drawn = ReturnType<RenderResolver['resolve']>[number];

  const brow = (x: number, slot: number, written: number): StoreCharacter => ({
    entityId: ID,
    zoneId: 1,
    tileX: x,
    tileY: 0,
    facing: 'East',
    action: 'Walking',
    moveStartedAtMs: BigInt(slot),
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: BigInt(written),
    held: true,
  });

  interface Arrival {
    readonly at: number;
    readonly row: StoreCharacter;
  }
  interface Seen {
    readonly now: number;
    readonly e: Drawn;
    readonly w: RemoteWhy;
  }

  /** A held East walk onto the fire tile, each row arriving 20 ms after its write. */
  const HELD_WALK: readonly Arrival[] = [
    { at: 1020, row: brow(0, 900, 1000) },
    { at: 1270, row: brow(1, 1200, 1250) },
    { at: 1470, row: brow(2, 1400, 1450) },
    { at: 1670, row: brow(3, 1600, 1650) },
  ];

  function rig(arrivals: readonly Arrival[], stopBound?: (row: StoreCharacter) => Bound) {
    const store = new AuthoritativeStore(STEP_MS);
    const feed = (id: bigint) => store.feed(id);
    const resolver = new RenderResolver(
      STEP_MS,
      stopBound === undefined ? { turnMs: 150, feed } : { turnMs: 150, feed, stopBound },
    );
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    const frame = (now: number): Seen => {
      while (queue.length > 0 && (queue[0]?.at ?? Number.POSITIVE_INFINITY) <= now) {
        const a = queue.shift();
        if (a !== undefined) store.upsertCharacter(a.row, a.at);
      }
      const out = resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          timeline: { serverNowMs: now, deltaMs: DELTA },
        }),
      );
      const e = out.find((d) => d.entityId === ID);
      if (e === undefined) throw new Error(`remote not drawn at ${now}`);
      const w = whyRemote(e);
      if (w === undefined) throw new Error(`no account at ${now}`);
      return { now, e, w };
    };
    const run = (from: number, to: number): Seen[] => {
      const seen: Seen[] = [];
      for (let now = from; now <= to; now += 10) seen.push(frame(now));
      return seen;
    };
    return { store, frame, run };
  }

  // Runs from 1080 start at render time 960 (now - 40 - 80), before the first row's write (1000).
  const maxX = (seen: readonly Seen[]): number => Math.max(...seen.map((s) => s.e.x));
  const onFire = (row: StoreCharacter): Bound =>
    row.tileX === FIRE.x && row.tileY === FIRE.y ? { x: FIRE.x, y: FIRE.y } : undefined;

  // A bound on the remote's known tile keeps it there; the same feed without one walks past.
  it('draws no implied step off the bound tile, and one without a bound [wr261204-m.4]', () => {
    const bounded = rig(HELD_WALK, vi.fn(onFire)).run(1080, 2360);
    expect(maxX(bounded)).toBe(3);
    for (const s of bounded.filter((b) => b.now >= 1960)) {
      expect(s.w.watcher?.impliedTile, `no implied tile at ${s.now}`).toBeNull();
      expect(s.e.x, `on the fire tile at ${s.now}`).toBe(3);
    }

    const plain = rig(HELD_WALK).run(1080, 2360);
    expect(maxX(plain), 'the control draws past the fire tile').toBeGreaterThan(3 + 0.5);
    expect(plain[plain.length - 1]?.w.watcher?.impliedTile).toEqual({ x: 4, y: 0 });
  });

  // A bound one tile ahead allows the implied step onto it, then holds the remote there.
  it('draws the implied step onto a bound one tile ahead and none past it [wr261204-m.4]', () => {
    const ahead = (row: StoreCharacter): Bound =>
      row.tileX === FIRE.x - 1 || row.tileX === FIRE.x ? { x: FIRE.x, y: FIRE.y } : undefined;
    // Each row arriving 80 ms after its write: the step to (2,0) is known late and ends at render
    // time 1590 (frame 1710), before the (3,0) row arrives at 1730.
    const lateWalk = HELD_WALK.map((a) => ({ ...a, at: a.at + 60 }));
    const seen = rig(lateWalk, vi.fn(ahead)).run(1080, 2360);
    const before = seen.filter((s) => s.now < 1730);
    expect(
      before.some((s) => s.w.watcher?.impliedTile?.x === 3 && s.w.watcher?.impliedTile?.y === 0),
      'the implied step onto the bound tile is drawn before its row',
    ).toBe(true);
    expect(maxX(seen)).toBe(3);
  });

  // The bound is asked once per row the watcher is given, with that row, and never per frame.
  it('asks the bound once for each row given to the watcher [wr261204-m.4]', () => {
    const bound = vi.fn(onFire);
    const r = rig(HELD_WALK, bound);
    r.frame(1020);
    expect(bound).toHaveBeenCalledTimes(1);
    expect(bound).toHaveBeenNthCalledWith(1, HELD_WALK[0]?.row);
    r.run(1030, 1700);
    expect(bound).toHaveBeenCalledTimes(4);
    for (const [i, a] of HELD_WALK.entries()) expect(bound).toHaveBeenNthCalledWith(i + 1, a.row);
    r.run(1710, 1800);
    expect(bound, 'ten frames with no new row ask nothing').toHaveBeenCalledTimes(4);
  });

  // The newest row's answer replaces the earlier one: an undefined answer frees the implied step.
  it('keeps the answer of the newest row only [wr261204-m.4]', () => {
    const LATER = 1960;
    const arrivals = [...HELD_WALK, { at: LATER + 20, row: brow(3, 1600, LATER) }];
    const bound = vi.fn(
      (row: StoreCharacter): Bound => (row.writtenAtMs === BigInt(LATER) ? undefined : onFire(row)),
    );
    const r = rig(arrivals, bound);
    const held = r.run(1080, LATER + 10);
    expect(maxX(held), 'held on the fire tile while its row is the newest').toBe(3);
    const freed = r.run(LATER + 20, 2460);
    expect(bound).toHaveBeenCalledTimes(5);
    expect(bound).toHaveBeenLastCalledWith(arrivals[4]?.row);
    expect(maxX(freed), 'the implied step from the later row is drawn').toBeGreaterThan(3 + 0.5);
    expect(freed[freed.length - 1]?.w.watcher?.impliedTile).toEqual({ x: 4, y: 0 });
  });
});

// ---------------------------------------------------------------------------
// Watcher mode, zone changes: a remote leaving the drawn zone is drawn on to its warp tile or to
// its date; one entering is drawn from its arrival. Rows, events and deletes go through a real
// AuthoritativeStore; server time equals local time and Delta is 40 ms, so a frame's render time
// is renderTarget(now, 40).
// ---------------------------------------------------------------------------
import { arrivalMs, LEAVE_WAIT_MAX_STEPS, renderTarget } from './remoteTimeline';

describe('watcher mode: a remote whose zone changes', () => {
  const ID = 31n;
  const BYSTANDER = 32n;
  const DELTA = 40;
  const ZONE = 1;
  const AWAY = 2;
  const EPS = 1e-9;
  const OPEN = (): boolean => true;
  /** The drawn zone's warp tile, one East of (2,0). */
  const onDoor = (x: number, y: number): boolean => x === 3 && y === 0;
  type Drawn = ReturnType<RenderResolver['resolve']>[number];

  const zrow = (
    x: number,
    y: number,
    slot: number,
    written: number,
    o: Partial<StoreCharacter> = {},
  ): StoreCharacter => ({
    entityId: ID,
    zoneId: ZONE,
    tileX: x,
    tileY: y,
    facing: 'East',
    action: 'Walking',
    moveStartedAtMs: BigInt(slot),
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: BigInt(written),
    held: false,
    ...o,
  });
  /** The StopWarp of the drawn zone: from the warp tile, dated at the end of the door step. */
  const stopWarp = (): StoreMoveEvent => ({
    entityId: ID,
    zoneId: ZONE,
    seq: 7n,
    kind: 'StopWarp',
    dir: 'East',
    fromX: 3,
    fromY: 0,
    fromSlotMs: 1600n,
    prevDir: 'East',
    acceptedAtMs: 1350n,
  });

  interface Arrival {
    readonly at: number;
    readonly row?: StoreCharacter;
    readonly event?: StoreMoveEvent;
    readonly remove?: bigint;
    readonly reset?: true;
  }

  /** Placed on (0,0) by an old row, then steps to (1,0) and (2,0) slotted 1000 and 1200, each
   *  known before its slot and drawn over it (1000–1200, 1200–1400). */
  const TO_DOOR: readonly Arrival[] = [
    { at: 1000, row: zrow(0, 0, 0, 100) },
    { at: 1070, row: zrow(1, 0, 1000, 1050) },
    { at: 1270, row: zrow(2, 0, 1200, 1250) },
  ];
  /** The warp: the other zone's row (the door step slotted 1400, written 1350) and the StopWarp,
   *  or the delete of a client that holds only the zone left; all reach the store at 1370. */
  const WARP_ROW: Arrival = { at: 1370, row: zrow(7, 7, 1400, 1350, { zoneId: AWAY }) };
  const STOP: Arrival = { at: 1370, event: stopWarp() };
  const REMOVE: Arrival = { at: 1370, remove: ID };
  /** The door step's end: slot 1400 plus a step. */
  const DOOR_STEP_END = 1400 + STEP_MS;

  const renderAt = (now: number): number => renderTarget(now, DELTA, INTERP_FLAT_BUFFER_MS);
  /** The first frame (every 10 ms from 1000) whose render time is at or past `ms`. */
  const firstFrameAt = (ms: number): number => {
    let now = 1000;
    while (renderAt(now) < ms) now += 10;
    return now;
  };

  function harness(arrivals: readonly Arrival[]) {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    const deliver = (now: number): void => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        if (a.row !== undefined) store.upsertCharacter(a.row, a.at);
        if (a.event !== undefined) store.addMoveEvent(a.event, a.at);
        if (a.remove !== undefined) store.removeCharacter(a.remove);
        if (a.reset === true) store.reset();
      }
    };
    const frame = (now: number, extra: Partial<ResolveInput> = {}): Drawn[] => {
      deliver(now);
      return resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          isWarp: onDoor,
          timeline: { serverNowMs: now, deltaMs: DELTA },
          currentZoneId: ZONE,
          ...extra,
        }),
      );
    };
    const of = (out: readonly Drawn[], id = ID): Drawn[] => out.filter((d) => d.entityId === id);
    const run = (from: number, to: number): { now: number; mine: Drawn[] }[] => {
      const seen: { now: number; mine: Drawn[] }[] = [];
      for (let now = from; now <= to; now += 10) seen.push({ now, mine: of(frame(now)) });
      return seen;
    };
    /** The one entity of the remote on the frame at `now`. */
    const one = (now: number): Drawn => {
      const mine = of(frame(now));
      expect(mine, `the remote drawn once at ${now}`).toHaveLength(1);
      return mine[0]!;
    };
    return { store, frame, of, run, one };
  }

  /** Drawn on every frame up to the one at rest on the warp tile, along its walk, then never. */
  function expectDrawnOntoTheDoor(seen: readonly { now: number; mine: Drawn[] }[]): void {
    const lastDrawn = firstFrameAt(DOOR_STEP_END);
    for (const s of seen) {
      if (s.now <= lastDrawn) {
        expect(s.mine, `drawn once at ${s.now}`).toHaveLength(1);
        expect(s.mine[0]!.x, `never past the warp tile at ${s.now}`).toBeLessThanOrEqual(3 + EPS);
        expect(s.mine[0]!.y, `y at ${s.now}`).toBe(0);
      } else expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
    }
    const at = (now: number): Drawn => seen.find((s) => s.now === now)!.mine[0]!;
    expect(at(firstFrameAt(1500)).x, 'half way along the door step').toBeCloseTo(2.5, 9);
    expect([at(lastDrawn).x, at(lastDrawn).y]).toEqual([3, 0]);
  }

  it.each<[string, readonly Arrival[]]>([
    ['the StopWarp after the row', [WARP_ROW, STOP]],
    ['the StopWarp before the row', [STOP, WARP_ROW]],
  ])('a remote whose row moves to another zone (%s) is drawn along its walk onto the warp tile, then not drawn and given no new watcher [wr261204-y9.1]', (_name, burst) => {
    const h = harness([...TO_DOOR, ...burst]);
    expectDrawnOntoTheDoor(h.run(1000, 2400));
    expect(h.store.character(ID)?.row.zoneId, 'its row stays in the store').toBe(AWAY);
  });

  it.each<[string, readonly Arrival[]]>([
    ['the StopWarp before the delete', [STOP, REMOVE]],
    ['the StopWarp after the delete', [REMOVE, STOP]],
  ])('a remote deleted from the store with its StopWarp (%s) is drawn along its walk onto the warp tile, then not drawn [wr261204-y9.1]', (_name, burst) => {
    const h = harness([...TO_DOOR, ...burst]);
    expectDrawnOntoTheDoor(h.run(1000, 2400));
  });

  it('a remote kept after its row left has the watcher`s position and facing, Walking while it moves, its row`s resting action at rest, and an account naming the last StoredCharacter of the drawn zone [wr261204-y9.1]', () => {
    const h = harness([...TO_DOOR, WARP_ROW, STOP]);
    h.run(1000, 1360);
    const lastInZone = h.store.character(ID);
    expect(lastInZone?.row.zoneId).toBe(ZONE);
    h.run(1370, firstFrameAt(1500) - 10);
    const moving = h.one(firstFrameAt(1500));
    expect([moving.x, moving.y, moving.facing, moving.action]).toEqual([2.5, 0, 'East', 'Walking']);
    expect(whyRemote(moving)?.character).toBe(lastInZone);
    h.run(firstFrameAt(1500) + 10, firstFrameAt(DOOR_STEP_END) - 10);
    const rest = h.one(firstFrameAt(DOOR_STEP_END));
    expect([rest.x, rest.y, rest.action]).toEqual([3, 0, 'Idle']);
    expect(whyRemote(rest)?.character).toBe(lastInZone);
  });

  it('a remote deleted with no event is drawn until the render time reaches the server time of the frame that first missed it, and not after [wr261204-y9.3]', () => {
    const DELETED_AT = 1500;
    const h = harness([
      { at: 1000, row: zrow(5, 5, 0, 100) },
      { at: DELETED_AT, remove: ID },
    ]);
    // The frame at DELETED_AT is the first without the row: its server time dates the change.
    const goneFrom = firstFrameAt(DELETED_AT);
    expect(goneFrom, 'the change takes effect after the frame that received it').toBeGreaterThan(
      DELETED_AT,
    );
    for (const s of h.run(1000, 2400)) {
      if (s.now < goneFrom) {
        expect(s.mine, `drawn at ${s.now}`).toHaveLength(1);
        expect([s.mine[0]!.x, s.mine[0]!.y]).toEqual([5, 5]);
      } else expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
    }
  });

  it('an arriving remote is not drawn before the render time reaches its warp step`s end and is drawn on its row`s tile from then, walking its known move; a restarted remote beside it is drawn on every frame [wr261204-y9.2]', () => {
    // The bystander's watcher restarts at 1370: more than FEED_KEPT items arrive after 1360.
    const gap: Arrival[] = [];
    for (let i = 0; i < FEED_KEPT + 8; i += 1)
      gap.push({ at: 1360 + (i + 1) / 100, row: zrow(0, 9, 0, 100 + i, { entityId: BYSTANDER }) });
    gap.push({ at: 1369, row: zrow(1, 9, 1350, 1360, { entityId: BYSTANDER }) });
    const h = harness([
      { at: 1000, row: zrow(0, 9, 0, 100, { entityId: BYSTANDER }) },
      ...gap,
      { at: 1370, row: zrow(5, 5, 1400, 1350) },
      {
        at: 1610,
        event: {
          ...stopWarp(),
          kind: 'Move',
          fromX: 5,
          fromY: 5,
          fromSlotMs: 1600n,
          acceptedAtMs: 1590n,
        },
      },
    ]);
    const firstDrawn = firstFrameAt(1400 + STEP_MS);
    for (let now = 1000; now <= 1900; now += 10) {
      const out = h.frame(now);
      expect(h.of(out, BYSTANDER), `the bystander drawn at ${now}`).toHaveLength(1);
      const mine = h.of(out);
      if (now < firstDrawn) expect(mine, `not drawn at ${now}`).toHaveLength(0);
      else expect(mine, `drawn at ${now}`).toHaveLength(1);
      if (now === firstDrawn) expect([mine[0]?.x, mine[0]?.y]).toEqual([5, 5]);
      if (now === firstDrawn + 100)
        expect(mine[0]?.x, 'half way along its move').toBeCloseTo(5.5, 9);
    }
  });

  it('on the frame currentZoneId changes, a departing remote kept on the frame before and a remote of the zone left are not drawn, though their rows stay in the store [wr261204-y9.3]', () => {
    const h = harness([
      ...TO_DOOR,
      { at: 1000, row: zrow(0, 9, 0, 100, { entityId: BYSTANDER }) },
      WARP_ROW,
      STOP,
    ]);
    h.run(1000, 1390);
    const before = h.frame(1400);
    expect(h.of(before), 'the departing remote is kept on the frame before').toHaveLength(1);
    expect(h.of(before, BYSTANDER)).toHaveLength(1);
    const moved = h.frame(1410, { currentZoneId: 3 });
    expect(h.of(moved)).toHaveLength(0);
    expect(h.of(moved, BYSTANDER)).toHaveLength(0);
    expect(h.store.character(ID)).toBeDefined();
    expect(h.store.character(BYSTANDER)).toBeDefined();
  });

  it('a door bounce: the departing remote is drawn until gone, never two entities for its id on a frame, then drawn on its new row`s tile from that row`s arrival [wr261204-y9.1]', () => {
    const BACK = zrow(4, 0, 1480, 1470, { facing: 'West' });
    const h = harness([...TO_DOOR, WARP_ROW, STOP, { at: 1500, row: BACK }]);
    const lastDeparting = firstFrameAt(DOOR_STEP_END);
    const backFrom = firstFrameAt(1480 + STEP_MS);
    expect(backFrom).toBeGreaterThan(lastDeparting + 10);
    for (const s of h.run(1000, 2000)) {
      expect(s.mine.length, `at most one entity at ${s.now}`).toBeLessThanOrEqual(1);
      if (s.now >= 1370 && s.now <= lastDeparting) {
        expect(s.mine, `the departing remote at ${s.now}`).toHaveLength(1);
        expect(s.mine[0]!.x, `never past the warp tile at ${s.now}`).toBeLessThanOrEqual(3 + EPS);
        expect(s.mine[0]!.y).toBe(0);
        if (s.now === lastDeparting) expect(s.mine[0]!.x).toBe(3);
      } else if (s.now > lastDeparting && s.now < backFrom) {
        expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
      } else if (s.now >= backFrom) {
        expect(s.mine, `back at ${s.now}`).toHaveLength(1);
        expect([s.mine[0]!.x, s.mine[0]!.y], `back at ${s.now}`).toEqual([4, 0]);
      }
    }
  });

  it('a watched remote whose feed is emptied by store.reset() is drawn until the render time reaches that frame`s server time and is gone within LEAVE_WAIT_MAX_STEPS steps [wr261204-y9.3]', () => {
    const RESET_AT = 1500;
    const h = harness([
      { at: 1000, row: zrow(5, 5, 0, 100) },
      { at: RESET_AT, reset: true },
    ]);
    const goneFrom = firstFrameAt(RESET_AT);
    const bound = renderAt(RESET_AT) + LEAVE_WAIT_MAX_STEPS * STEP_MS;
    for (const s of h.run(1000, 2400)) {
      if (renderAt(s.now) >= bound) expect(s.mine, `no ghost at ${s.now}`).toHaveLength(0);
      if (s.now < goneFrom) {
        expect(s.mine, `drawn at ${s.now}`).toHaveLength(1);
        expect([s.mine[0]!.x, s.mine[0]!.y]).toEqual([5, 5]);
      } else expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
    }
  });

  it.each<[string, Partial<ResolveInput>]>([
    ['reduced-motion', { reduceMotion: true }],
    ['no-clock-reading', { timeline: null }],
  ])('on a %s frame a remote whose row is in another zone is not drawn, though its watcher kept it on the frame before [wr261204-y9.3]', (_name, extra) => {
    const h = harness([...TO_DOOR, WARP_ROW, STOP]);
    h.run(1000, 1380);
    expect(h.of(h.frame(1390)), 'kept by its watcher').toHaveLength(1);
    expect(h.of(h.frame(1400, extra))).toHaveLength(0);
  });

  /** The render time a store row takes effect when it enters or leaves a zone. */
  const arrival = (r: StoreCharacter): number =>
    arrivalMs({ slotMs: Number(r.moveStartedAtMs), writtenAtMs: Number(r.writtenAtMs) }, STEP_MS);

  it('a remote whose arrival row and next step reach the store in one frame gap is first drawn on the arrival row`s tile from that row`s arrival, then walks to the next tile [wr261204-y9.2]', () => {
    const ARRIVE = zrow(5, 5, 1400, 1300);
    const NEXT = zrow(6, 5, 1600, 1400);
    const h = harness([
      { at: 1000, row: zrow(0, 9, 0, 100, { entityId: BYSTANDER }) },
      { at: 1405, row: ARRIVE },
      { at: 1406, row: NEXT },
    ]);
    const firstDrawn = firstFrameAt(arrival(ARRIVE));
    const halfWay = firstFrameAt(arrival(ARRIVE) + STEP_MS / 2);
    for (let now = 1000; now <= 2000; now += 10) {
      const out = h.frame(now);
      expect(h.of(out, BYSTANDER), `the bystander drawn at ${now}`).toHaveLength(1);
      const mine = h.of(out);
      if (now < firstDrawn) expect(mine, `not drawn at ${now}`).toHaveLength(0);
      else expect(mine, `drawn at ${now}`).toHaveLength(1);
      if (now === firstDrawn)
        expect([mine[0]?.x, mine[0]?.y], 'first drawn on the arrival tile').toEqual([5, 5]);
      if (now === halfWay) {
        expect(mine[0]?.y).toBe(5);
        expect(mine[0]?.x, 'half way to the next tile').toBeCloseTo(5.5, 9);
      }
    }
  });

  it('a remote back in the zone after it was removed and gone starts on its new row, not on an old row of the zone still in its kept feed [wr261204-y9.2]', () => {
    const NEW = zrow(5, 5, 1600, 1500);
    const h = harness([
      { at: 1000, row: zrow(0, 0, 0, 100) },
      { at: 1100, remove: ID },
      { at: 1500, row: NEW },
    ]);
    const firstDrawn = firstFrameAt(arrival(NEW));
    const seen = h.run(1000, 2200);
    expect(
      h.store.feed(ID).map((i) => i.kind),
      'the old row is still in the feed',
    ).toEqual(['row', 'row']);
    expect(seen.find((s) => s.now === 1490)?.mine, 'gone after its removal').toHaveLength(0);
    for (const s of seen)
      if (s.now >= 1500 && s.now < firstDrawn)
        expect(s.mine, `not drawn before its new row takes effect, at ${s.now}`).toHaveLength(0);
    const back = seen.find((s) => s.now === firstDrawn)?.mine ?? [];
    expect(back.map((e) => [e.x, e.y])).toEqual([[5, 5]]);
  });

  it('a door bounce: the departing remote rests on the last row of the stay it left and its account names that StoredCharacter; after the hand-over, the new row`s [wr261204-y9.1]', () => {
    const BACK = zrow(4, 0, 1480, 1470, { facing: 'West', action: 'Jumping' });
    const h = harness([...TO_DOOR, WARP_ROW, STOP, { at: 1500, row: BACK }]);
    h.run(1000, 1360);
    const lastInZone = h.store.character(ID);
    expect(lastInZone?.row.action).toBe('Walking');
    h.run(1370, 1490);
    const lastDeparting = firstFrameAt(DOOR_STEP_END);
    for (let now = 1500; now < lastDeparting; now += 10)
      expect(whyRemote(h.one(now))?.character, `the stay's row at ${now}`).toBe(lastInZone);
    const rest = h.one(lastDeparting);
    expect([rest.x, rest.y, rest.action]).toEqual([3, 0, 'Idle']);
    expect(whyRemote(rest)?.character).toBe(lastInZone);
    const backFrom = firstFrameAt(arrival(BACK));
    h.run(lastDeparting + 10, backFrom - 10);
    const back = h.one(backFrom);
    expect([back.x, back.y, back.action]).toEqual([4, 0, 'Jumping']);
    expect(whyRemote(back)?.character).toBe(h.store.character(ID));
  });

  it('a departed remote whose kept feed loses the items its watcher read to a burst of events is never drawn off its route and is gone within LEAVE_WAIT_MAX_STEPS steps [wr261204-y9.3]', () => {
    const burst: Arrival[] = [];
    for (let i = 0; i < FEED_KEPT + 8; i += 1)
      burst.push({
        at: 1370,
        event: {
          ...stopWarp(),
          kind: 'Move',
          seq: BigInt(100 + i),
          fromX: 9,
          fromY: 9,
          fromSlotMs: BigInt(1400 + i),
        },
      });
    const h = harness([...TO_DOOR, REMOVE, ...burst]);
    const bound = renderAt(1370) + LEAVE_WAIT_MAX_STEPS * STEP_MS;
    for (const s of h.run(1000, 2400)) {
      expect(s.mine.length, `at most one entity at ${s.now}`).toBeLessThanOrEqual(1);
      for (const e of s.mine) {
        expect(e.y, `on its route at ${s.now}`).toBe(0);
        expect(e.x, `on its route at ${s.now}`).toBeGreaterThanOrEqual(0);
        expect(e.x, `on its route at ${s.now}`).toBeLessThanOrEqual(3 + EPS);
      }
      if (renderAt(s.now) >= bound) expect(s.mine, `no ghost at ${s.now}`).toHaveLength(0);
    }
    expect(h.store.feed(ID)[0]?.n, 'the feed lost the rows the watcher read').toBeGreaterThan(
      TO_DOOR.length + 1,
    );
  });

  it('a remote that bounces twice keeps its first departing watcher: drawn onto the warp tile before anything else of it is drawn [wr261204-y9.1]', () => {
    const h = harness([
      ...TO_DOOR,
      WARP_ROW,
      { at: 1380, row: zrow(2, 0, 1180, 1380) },
      { at: 1390, row: zrow(7, 7, 1190, 1390, { zoneId: AWAY }) },
      { at: 1400, row: zrow(1, 0, 1200, 1400, { facing: 'West' }) },
    ]);
    h.run(1000, 1360);
    let prevX = Number.NEGATIVE_INFINITY;
    let reached = false;
    for (let now = 1370; now <= 2000 && !reached; now += 10) {
      const e = h.one(now);
      expect(e.y, `y at ${now}`).toBe(0);
      expect(e.x, `walking on toward the warp tile at ${now}`).toBeGreaterThanOrEqual(prevX);
      expect(e.x, `never past the warp tile at ${now}`).toBeLessThanOrEqual(3 + EPS);
      prevX = e.x;
      reached = e.x === 3;
    }
    expect(reached, 'drawn on the warp tile').toBe(true);
  });

  it('a move event of another zone for a remote kept after its row left is not fed to its watcher: drawn onto the warp tile, never on that event`s tile [wr261204-y9.1]', () => {
    const away: Arrival = {
      at: 1380,
      event: {
        ...stopWarp(),
        zoneId: AWAY,
        kind: 'Move',
        seq: 8n,
        fromX: 9,
        fromY: 9,
        fromSlotMs: 1500n,
        acceptedAtMs: 1380n,
      },
    };
    const h = harness([...TO_DOOR, WARP_ROW, STOP, away]);
    expectDrawnOntoTheDoor(h.run(1000, 2400));
  });

  it('a door bounce whose new row takes effect before the departing remote goes is drawn on every frame across the hand-over [wr261204-y9.1]', () => {
    // BACK's slot ended before its write, so it takes effect at its write (1500): before the
    // render time of the frame the departing remote goes (the one after it rests on the warp
    // tile, at DOOR_STEP_END or later), so the new watcher is drawable on that very frame.
    const BACK = zrow(4, 0, 1280, 1500, { facing: 'West' });
    expect(arrival(BACK)).toBeLessThan(DOOR_STEP_END);
    const h = harness([...TO_DOOR, WARP_ROW, STOP, { at: 1510, row: BACK }]);
    const seen = h.run(1000, 2000);
    for (const s of seen) expect(s.mine, `one entity at ${s.now}`).toHaveLength(1);
    const handedOver = seen.find((s) => s.now > firstFrameAt(DOOR_STEP_END));
    expect([handedOver?.mine[0]?.x, handedOver?.mine[0]?.y], 'the new row`s tile').toEqual([4, 0]);
  });

  it('a remote held in another zone and never drawn is first drawn when its row of the drawn zone takes effect, not on receipt [wr261204-y9.2]', () => {
    const HERE = zrow(4, 4, 1000, 1350);
    const h = harness([
      { at: 1000, row: zrow(7, 7, 0, 100, { zoneId: AWAY }) },
      { at: 1400, row: HERE },
    ]);
    const firstDrawn = firstFrameAt(arrival(HERE));
    expect(firstDrawn, 'it takes effect after the frame that receives it').toBeGreaterThan(1400);
    for (const s of h.run(1000, 1700)) {
      if (s.now < firstDrawn) expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
      else {
        expect(s.mine, `drawn at ${s.now}`).toHaveLength(1);
        expect([s.mine[0]?.x, s.mine[0]?.y]).toEqual([4, 4]);
      }
    }
  });

  it('the stop bound is never asked of a row of another zone [wr261204-y9.1]', () => {
    const store = new AuthoritativeStore(STEP_MS);
    const stopBound = vi.fn((_row: StoreCharacter): undefined => undefined);
    const resolver = new RenderResolver(STEP_MS, {
      turnMs: 150,
      feed: (id) => store.feed(id),
      stopBound,
    });
    const BACK = zrow(4, 0, 1480, 1470, { facing: 'West' });
    const queue: Arrival[] = [...TO_DOOR, WARP_ROW, STOP, { at: 1500, row: BACK }];
    for (let now = 1000; now <= 2000; now += 10) {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        if (a.row !== undefined) store.upsertCharacter(a.row, a.at);
        if (a.event !== undefined) store.addMoveEvent(a.event, a.at);
      }
      resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          isWarp: onDoor,
          timeline: { serverNowMs: now, deltaMs: DELTA },
          currentZoneId: ZONE,
        }),
      );
    }
    expect(stopBound, 'asked of the bounce`s new row').toHaveBeenCalledWith(BACK);
    for (const [r] of stopBound.mock.calls) expect(r.zoneId, 'a row of the drawn zone').toBe(ZONE);
  });

  it('a bounce whose departing remote walks a compressed door step holds the render time at wall speed while its target is ahead [wr261204-y9.1]', () => {
    // The warp row reaches the store late, at render time 1440: the door step it tells of starts
    // on that frame, after its slot 1400, and is drawn compressed.
    const BACK = zrow(4, 0, 1380, 1495, { facing: 'West' });
    const h = harness([...TO_DOOR, { ...WARP_ROW, at: 1560 }, { at: 1560, row: BACK }]);
    h.run(1000, 1550);
    const door = whyRemote(h.one(1560))?.watcher?.knownMoves.find((m) => m.toX === 3);
    expect([door?.compressed, door?.startMs], 'a compressed door step').toEqual([
      true,
      renderAt(1560),
    ]);
    const AHEAD = 100;
    const aheadAt = (now: number) => {
      const mine = h.of(h.frame(now, { timeline: { serverNowMs: now + AHEAD, deltaMs: DELTA } }));
      expect(mine, `drawn once at ${now}`).toHaveLength(1);
      return whyRemote(mine[0]!)!.watcher!;
    };
    const a = aheadAt(1570);
    const b = aheadAt(1580);
    expect(b.targetMs, 'the target is ahead of the render time').toBeGreaterThan(
      b.renderTimeMs + 50,
    );
    expect(b.renderTimeMs - a.renderTimeMs, 'wall speed').toBeCloseTo(10, 9);
  });

  /** The server's leave event of the drawn zone from (5,5), dated `atMs` on the server timeline. */
  const leaveEvent = (atMs: number, o: Partial<StoreMoveEvent> = {}): StoreMoveEvent => ({
    entityId: ID,
    zoneId: ZONE,
    seq: 9n,
    kind: 'Leave',
    dir: 'East',
    fromX: 5,
    fromY: 5,
    fromSlotMs: BigInt(atMs),
    prevDir: 'East',
    acceptedAtMs: BigInt(atMs),
    ...o,
  });
  /** A remote standing on (5,5); its row leaves the drawn zone at REMOVED_AT, so the frame at
   *  REMOVED_AT is the first to miss it, and its leave is dated LEFT_AT, before that frame. */
  const STANDING: Arrival = { at: 1000, row: zrow(5, 5, 0, 100) };
  const REMOVED_AT = 1500;
  const LEFT_AT = 1450;
  const REMOVE_IT: Arrival = { at: REMOVED_AT, remove: ID };
  const LEAVE: Arrival = { at: REMOVED_AT, event: leaveEvent(LEFT_AT) };
  /** The remote's row in another zone the client holds, taking effect after REMOVED_AT. */
  const AWAY_ROW = zrow(7, 7, 1000, 1600, { zoneId: AWAY });

  /** Drawn once on (5,5) on every frame before `goneFrom`, and not drawn from it on. */
  function expectDrawnUntil(
    seen: readonly { now: number; mine: Drawn[] }[],
    goneFrom: number,
  ): void {
    for (const s of seen) {
      if (s.now < goneFrom) {
        expect(s.mine, `drawn at ${s.now}`).toHaveLength(1);
        expect([s.mine[0]!.x, s.mine[0]!.y], `on its tile at ${s.now}`).toEqual([5, 5]);
      } else expect(s.mine, `not drawn at ${s.now}`).toHaveLength(0);
    }
  }

  it.each<[string, readonly Arrival[]]>([
    ['the Leave before the delete', [LEAVE, REMOVE_IT]],
    ['the Leave after the delete', [REMOVE_IT, LEAVE]],
  ])('a remote deleted with its Leave (%s) is drawn on the frame that first misses its row and until the render time reaches the Leave`s date, not after [wr261204-y13.2]', (_name, burst) => {
    const goneFrom = firstFrameAt(LEFT_AT);
    expect(goneFrom, 'drawn on the frame that first misses its row').toBeGreaterThan(REMOVED_AT);
    expect(goneFrom, 'gone before the delete-only date').toBeLessThan(firstFrameAt(REMOVED_AT));
    const h = harness([STANDING, ...burst]);
    expectDrawnUntil(h.run(1000, 2400), goneFrom);
  });

  it('the same delete with no Leave (a lost event, an older server) is drawn until the render time reaches the server time of the frame that first missed it [wr261204-y13.2]', () => {
    const h = harness([STANDING, REMOVE_IT]);
    expectDrawnUntil(h.run(1000, 2400), firstFrameAt(REMOVED_AT));
  });

  it('a Leave of another zone than the drawn one is not fed: the deleted remote is dated as with no Leave [wr261204-y13.2]', () => {
    const h = harness([
      STANDING,
      { at: REMOVED_AT, event: leaveEvent(LEFT_AT, { zoneId: AWAY }) },
      REMOVE_IT,
    ]);
    expectDrawnUntil(h.run(1000, 2400), firstFrameAt(REMOVED_AT));
  });

  it.each<[string, readonly Arrival[]]>([
    ['the Leave before the row', [LEAVE, { at: REMOVED_AT, row: AWAY_ROW }]],
    ['the Leave after the row', [{ at: REMOVED_AT, row: AWAY_ROW }, LEAVE]],
  ])('a remote whose row moves to another zone the client holds, with its Leave (%s), is drawn until the Leave`s date, not the row`s arrival [wr261204-y13.2]', (_name, burst) => {
    expect(arrival(AWAY_ROW), 'the row alone dates it later').toBeGreaterThan(REMOVED_AT);
    const h = harness([STANDING, ...burst]);
    expectDrawnUntil(h.run(1000, 2400), firstFrameAt(LEFT_AT));
    expect(h.store.character(ID)?.row.zoneId, 'its row stays in the store').toBe(AWAY);
  });

  it('a deleted remote whose kept feed lost the items its watcher read is dated as with no Leave, though its Leave is the newest item of that feed [wr261204-y13.2]', () => {
    const burst: Arrival[] = [];
    for (let i = 0; i < FEED_KEPT + 8; i += 1)
      burst.push({
        at: REMOVED_AT,
        event: {
          ...stopWarp(),
          kind: 'Move',
          seq: BigInt(100 + i),
          fromX: 9,
          fromY: 9,
          fromSlotMs: BigInt(1400 + i),
        },
      });
    const h = harness([STANDING, REMOVE_IT, ...burst, LEAVE]);
    expectDrawnUntil(h.run(1000, 2400), firstFrameAt(REMOVED_AT));
    const kept = h.store.feed(ID);
    expect(
      kept.some((item) => item.kind === 'row'),
      'the feed lost the row the watcher read',
    ).toBe(false);
    const newest = kept[kept.length - 1];
    expect(newest?.kind === 'event' ? newest.event.kind : undefined).toBe('Leave');
  });
});

describe('watcher mode: the watcher values a resolver is built with', () => {
  const ID = 21n;
  const DELTA = 40;
  const OPEN = (): boolean => true;
  type Drawn = ReturnType<RenderResolver['resolve']>[number];
  interface Arrival {
    readonly at: number;
    readonly row: StoreCharacter;
  }

  const walkRow = (x: number, slot: number, written: number): StoreCharacter => ({
    entityId: ID,
    zoneId: 1,
    tileX: x,
    tileY: 0,
    facing: 'East',
    action: 'Walking',
    moveStartedAtMs: BigInt(slot),
    moveQueue: [],
    ackedSeq: 0n,
    writtenAtMs: BigInt(written),
    held: true,
  });

  /** A held East walk whose rows arrive 20 ms into their slots: every step is known before its
   *  slot at a buffer of 80 ms or 120 ms, so none starts late. */
  const ON_TIME: readonly Arrival[] = [
    { at: 820, row: walkRow(0, 800, 810) },
    ...[1, 2, 3, 4, 5, 6].map((i) => {
      const slot = 800 + 200 * i;
      return { at: slot + 20, row: walkRow(i, slot, slot + 10) };
    }),
  ];
  /** A held East walk whose second row arrives 130 ms into its slot: at the 80 ms buffer the step
   *  slotted at 1200 starts late, at render time 1210. */
  const LATE: readonly Arrival[] = [
    { at: 1020, row: walkRow(0, 900, 1000) },
    { at: 1330, row: walkRow(1, 1200, 1250) },
  ];

  /** The remote drawn every 10 ms from `from` to `to` on a steady clock: server time is wall
   *  time and Delta 40 ms. */
  function drawRun(
    arrivals: readonly Arrival[],
    values: Partial<WatcherValues> | undefined,
    from: number,
    to: number,
  ): Map<number, Drawn> {
    const store = new AuthoritativeStore(STEP_MS);
    const source = { turnMs: 150, feed: (id: bigint) => store.feed(id) };
    const resolver = new RenderResolver(
      STEP_MS,
      values === undefined ? source : { ...source, values },
    );
    const queue = [...arrivals].sort((a, b) => a.at - b.at);
    const out = new Map<number, Drawn>();
    for (let now = from; now <= to; now += 10) {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row, a.at);
      }
      const drawn = resolver.resolve(
        makeInput({
          characters: [...store.characters()],
          now,
          walkable: OPEN,
          timeline: { serverNowMs: now, deltaMs: DELTA },
        }),
      );
      const e = drawn.find((d) => d.entityId === ID);
      if (e !== undefined) out.set(now, e);
    }
    return out;
  }

  it('a resolver with bufferMs 120 draws a remote as one without values draws it 40 ms of wall time earlier [wr261204-y12.1] [wr261204-y14.1]', () => {
    const plain = drawRun(ON_TIME, undefined, 820, 2200);
    const later = drawRun(ON_TIME, { bufferMs: 120 }, 820, 2200);
    const xs = new Set<number>();
    for (let now = 1100; now <= 2100; now += 10) {
      const a = plain.get(now);
      const b = later.get(now + 40);
      expect(a, `drawn at ${now}`).toBeDefined();
      expect(b, `drawn at ${now + 40}`).toBeDefined();
      expect(b!.x, `x at ${now} and ${now + 40}`).toBeCloseTo(a!.x, 9);
      expect(b!.y).toBe(a!.y);
      expect(whyRemote(b!)?.watcher?.renderTimeMs).toBeCloseTo(
        whyRemote(a!)?.watcher?.renderTimeMs ?? Number.NaN,
        9,
      );
      xs.add(a!.x);
    }
    expect(xs.size, 'the comparison covers a walk').toBeGreaterThan(20);
  });

  it('a resolver with bufferMs 120 draws a walking remote 40 ms of render time behind one without values at the same frame [wr261204-y12.1] [wr261204-y14.1]', () => {
    const plain = drawRun(ON_TIME, undefined, 820, 1360).get(1360);
    const later = drawRun(ON_TIME, { bufferMs: 120 }, 820, 1360).get(1360);
    // Render time 1240 is 40 ms into the step slotted at 1200; render time 1200 is its start.
    expect(whyRemote(plain!)?.watcher?.renderTimeMs).toBe(1240);
    expect(whyRemote(later!)?.watcher?.renderTimeMs).toBe(1200);
    expect(plain!.x).toBeCloseTo(1 + 40 / 200, 9);
    expect(later!.x).toBeCloseTo(1, 9);
  });

  it('a resolver with compress 1 draws a late step over a full 200 ms step, one without values over 180 ms [wr261204-y12.1] [wr261204-y14.1]', () => {
    const stepOf = (values: Partial<WatcherValues> | undefined) => {
      const e = drawRun(LATE, values, 1020, 1360).get(1360);
      const step = whyRemote(e!)?.watcher?.knownMoves.find(
        (m) => m.kind === 'step' && m.fromX === 0 && m.toX === 1,
      );
      expect(step, 'the late step').toBeDefined();
      return { e: e!, step: step! };
    };
    const full = stepOf({ compress: 1 });
    expect(full.step.startMs).toBe(1210);
    expect(full.step.durationMs).toBeCloseTo(200, 9);
    expect(full.e.x).toBeCloseTo(30 / 200, 9);
    const plain = stepOf(undefined);
    expect(plain.step.startMs).toBe(1210);
    expect(plain.step.durationMs).toBeCloseTo(0.9 * 200, 9);
    expect(plain.e.x).toBeCloseTo(30 / (0.9 * 200), 9);
  });
});

/** The recorded watcher case `remoteTimeline.test.ts` replays, as far as this suite reads it. */
interface RecordedTimelineCase {
  readonly opts: {
    readonly stepMs: number;
    readonly turnMs: number;
    readonly bufferMs: number;
    readonly compress: number;
  };
  readonly map: { readonly width: number; readonly height: number; readonly walkable: string };
  readonly warps: readonly (readonly [number, number])[];
  readonly inputs: readonly (
    | { readonly type: 'row'; readonly row: WatcherRow }
    | { readonly type: 'event'; readonly event: WatcherEvent }
    | {
        readonly type: 'frame';
        readonly frame: {
          readonly wallMs: number;
          readonly serverNowMs: number;
          readonly deltaMs: number;
          readonly stopBound?: { readonly x: number; readonly y: number };
          readonly reduceMotion?: boolean;
        };
      }
  )[];
  readonly draws: readonly {
    readonly x: number;
    readonly y: number;
    readonly facing: string;
    readonly phase: string;
  }[];
}

describe('the recorded watcher case through a store and a resolver', () => {
  const ID = 31n;

  // Fed through AuthoritativeStore and RenderResolver, the recorded inputs draw the one remote
  // where the recording drew it on every frame.
  it('a store and a resolver draw the recorded remote at every recorded draw [wr261204-z.5]', () => {
    const rc = JSON.parse(
      readFileSync(new URL('./remoteTimeline.fixture.json', import.meta.url), 'utf8'),
    ) as RecordedTimelineCase;
    const { width, height, walkable } = rc.map;
    const open = (x: number, y: number): boolean =>
      x >= 0 && y >= 0 && x < width && y < height && walkable[y * width + x] === '1';
    const warp = (x: number, y: number): boolean =>
      rc.warps.some(([wx, wy]) => wx === x && wy === y);
    // Each row arrives at the wall time of the first frame after it; its stop bound is that
    // frame's.
    const nextFrame = (from: number) => {
      for (let j = from; j < rc.inputs.length; j += 1) {
        const input = rc.inputs[j]!;
        if (input.type === 'frame') return input.frame;
      }
      return undefined;
    };
    const rowKey = (r: StoreCharacter): string =>
      `${r.zoneId}:${r.tileX}:${r.tileY}:${r.moveStartedAtMs}:${r.writtenAtMs}`;
    const bounds = new Map<string, { readonly x: number; readonly y: number }>();
    const store = new AuthoritativeStore(rc.opts.stepMs);
    const resolver = new RenderResolver(rc.opts.stepMs, {
      turnMs: rc.opts.turnMs,
      feed: (id) => store.feed(id),
      stopBound: (row) => bounds.get(rowKey(row)),
      values: { bufferMs: rc.opts.bufferMs, compress: rc.opts.compress },
    });
    let zoneId = 0;
    let lastWall = 0;
    let frameIndex = 0;
    for (const [i, input] of rc.inputs.entries()) {
      if (input.type === 'row') {
        const at = nextFrame(i)?.wallMs ?? lastWall;
        zoneId = input.row.zoneId;
        const row: StoreCharacter = {
          entityId: ID,
          zoneId: input.row.zoneId,
          tileX: input.row.tileX,
          tileY: input.row.tileY,
          facing: input.row.facing,
          action: 'Walking',
          moveStartedAtMs: BigInt(input.row.slotMs),
          moveQueue: [],
          ackedSeq: 0n,
          writtenAtMs: BigInt(input.row.writtenAtMs),
          held: input.row.held,
        };
        const bound = nextFrame(i)?.stopBound;
        if (bound !== undefined) bounds.set(rowKey(row), bound);
        store.upsertCharacter(row, at);
      } else if (input.type === 'event') {
        const ev = input.event;
        const event: StoreMoveEvent = {
          entityId: ID,
          zoneId,
          seq: 0n,
          kind: ev.kind,
          dir: ev.dir,
          fromX: ev.fromX,
          fromY: ev.fromY,
          fromSlotMs: BigInt(ev.fromSlotMs),
          prevDir: ev.prevDir,
          acceptedAtMs: BigInt(ev.acceptedAtMs),
        };
        store.addMoveEvent(event, nextFrame(i)?.wallMs ?? lastWall);
      } else {
        const f = input.frame;
        lastWall = f.wallMs;
        const drawn = resolver.resolve(
          makeInput({
            characters: [...store.characters()],
            now: f.wallMs,
            walkable: open,
            isWarp: warp,
            timeline: { serverNowMs: f.serverNowMs, deltaMs: f.deltaMs },
            ...(f.reduceMotion === undefined ? {} : { reduceMotion: f.reduceMotion }),
          }),
        );
        const e = drawn.find((d) => d.entityId === ID);
        const want = rc.draws[frameIndex];
        expect(want, `a recorded draw for frame ${frameIndex}`).toBeDefined();
        if (want?.phase === 'present') {
          expect(
            e === undefined ? undefined : { x: e.x, y: e.y, facing: e.facing },
            `frame ${frameIndex}`,
          ).toEqual({ x: want.x, y: want.y, facing: want.facing });
        } else {
          expect(e, `frame ${frameIndex}: not drawn`).toBeUndefined();
        }
        frameIndex += 1;
      }
    }
    expect(frameIndex).toBe(rc.draws.length);
  });
});
