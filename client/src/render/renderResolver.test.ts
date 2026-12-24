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
import {
  AuthoritativeStore,
  FEED_KEPT,
  type StoreCharacter,
  type StoredCharacter,
  type StoreMoveEvent,
} from '../net/store';
import { INTERP_FLAT_BUFFER_MS } from './config';
import { TileMap } from './map';
// Type-only: erased, so a missing module reds only the test that loads it.
import type { WatcherEvent, WatcherInput, WatcherRow, WatcherValues } from './remoteTimeline';
import {
  type RemoteBranch,
  type RemoteWhy,
  RenderResolver,
  type ResolveInput,
  type WatcherSource,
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

/** Build a minimal StoredCharacter on a tile. The caller fills in what they need. */
function makeChar(entityId: bigint, tileX: number, tileY: number): StoredCharacter {
  return {
    row: {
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
    },
  };
}

/** The watcher dependencies of a resolver whose characters are hand-built: no store, so every
 *  feed is empty, and a watcher starts on the row it is handed. A frame with no clock reading
 *  never reads it. */
const NO_FEED: WatcherSource = { turnMs: 150, feed: () => [] };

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

    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0); // authoritative position irrelevant for own path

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
// 4. Own entity absent / predicted undefined — no throw, drawn as a remote
// ---------------------------------------------------------------------------
// When predicted is undefined, the own entity must fall through to the
// remote path (not throw). With no clock reading it stands on its row's tile.

describe('RenderResolver — own entity absent / predicted undefined', () => {
  it('predicted=undefined: does NOT throw, renders own entity as a remote', () => {
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 3, 4);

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
      // Falls to the remote path; no clock reading → stands on its row's tile (integer)
      expect(own!.x).toBe(3);
      expect(own!.y).toBe(4);
    }).not.toThrow();
  });

  it('ownEntityId=undefined: does NOT throw, all entities are drawn as remotes', () => {
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 2, 2);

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
// 7. action/facing passthrough
// ---------------------------------------------------------------------------
// Own entity takes action/facing from predicted; remote takes them from c.row.

describe('RenderResolver — action/facing passthrough', () => {
  it('own entity uses predicted.action and predicted.facing', () => {
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);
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
    };

    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
// 11. reduced motion
// ---------------------------------------------------------------------------
// SOURCE OF TRUTH: M23-accessibility.spec.md §2.5 — under the OS reduced-motion
// preference the renderer draws every character AT its logical tile: the own
// character at the PREDICTED tile, remotes at their AUTHORITATIVE row tile. No
// sub-tile slide, no watcher timeline, no dependence on `now`. `reduceMotion` is
// injected the way `now` is — a ResolveInput field — never a media query read from
// inside the renderer.
//
// FIXTURE NOTE (plan §5 AP1/AP4): the own-path tests above keep predicted === row — a
// MONOCULTURE that cannot tell "renders the predicted tile" from "renders the
// authoritative row". The own fixture below parks the row far from the predicted tile, and
// the remote test with a clock reading draws a remote its watcher holds mid-step, for
// exactly that reason.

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
    };
  }

  /** A remote whose authoritative row sits on (9,9), a tile no own-path fixture uses. */
  function remoteAtNine(): StoredCharacter {
    return makeChar(REMOTE_ID, 9, 9);
  }

  it('S7T-OWN-PRED: the own entity renders the PREDICTED tile, never the authoritative row', () => {
    // THE desync-critical cheat this kills: an own path that reads
    // `c.row.tileX/tileY` under reduceMotion. Every other own-path test in this file
    // drives predicted and row to the same tile, so none of them can see it — this is
    // the only own fixture where the two disagree.
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const negResolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
      const resolver = new RenderResolver(STEP_MS, NO_FEED);
      const char = makeChar(OWN_ID, 0, 0);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 1, 0);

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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

  it('S7T-REM-ROW: a remote its watcher draws mid-step renders its AUTHORITATIVE row tile, regardless of now', () => {
    // Kills: returning the watcher's position (mid-step between (4,5) and (5,5)), returning
    // the tile the step left, and it proves `now`-independence, which is what "no motion"
    // means for a remote. Server time is wall time and Delta 40 ms, so the render time is the
    // frame clock less 120 ms.
    const remoteRow = (tileX: number, slot: number, written: number): StoreCharacter => ({
      ...makeChar(REMOTE_ID, tileX, 5).row,
      moveStartedAtMs: BigInt(slot),
      writtenAtMs: BigInt(written),
    });
    const build = () => {
      const store = new AuthoritativeStore(STEP_MS);
      const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
      const frame = (now: number, reduceMotion: boolean) => {
        const entities = resolver.resolve(
          makeInput({
            characters: [...store.characters()],
            ownEntityId: OWN_ID,
            predicted: makePredicted(0, 0),
            now,
            reduceMotion,
            timeline: { serverNowMs: now, deltaMs: 40 },
          }),
        );
        const remote = entities.find((e) => e.entityId === REMOTE_ID);
        expect(remote, 'the remote entity must be in the resolver output').toBeDefined();
        return { x: remote!.x, y: remote!.y };
      };
      // (4,5), then a step to (5,5) slotted at 1200, known before its slot.
      store.upsertCharacter(remoteRow(4, 900, 1000), 1020);
      frame(1020, false);
      store.upsertCharacter(remoteRow(5, 1200, 1210), 1230);
      for (let now = 1030; now <= 1410; now += 10) frame(now, false);
      return { frame };
    };

    // FIXTURE SELF-CHECK: at 1420 (render time 1300) the watcher draws the remote halfway
    // through its step. Without it "the row tile" could just be where the watcher stands.
    expect(build().frame(1420, false)).toEqual({ x: 4.5, y: 5 });

    for (const now of [1420, 1920, 101_420]) {
      expect(build().frame(now, true), `reduced motion at ${now}`).toEqual({ x: 5, y: 5 });
    }
  });

  it('S7T-ZONE: reduced motion does not bypass the zone filter — off-zone characters stay out', () => {
    // WRONG IMPL KILLED: a reduced-motion arm hoisted ABOVE the
    // `currentZoneId` continue (or above the isOwn split). The store also holds the zone the
    // player has just left while its set lingers, so that lands another zone's characters on
    // screen — a visible cross-zone leak that only shows up in production.
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const own = ownRowAt(9, 9); // zoneId 1
    const remote = remoteAtNine(); // zoneId 1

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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const own = ownRowAt(9, 9); // row: action 'Walking', facing 'East'
    const remote = remoteAtNine(); // row: action 'Walking', facing 'East'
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const char = makeChar(OWN_ID, 0, 0);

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
// 12. walkableIn: the walkability predicate a frame hands the resolver
// ---------------------------------------------------------------------------

describe('walkableIn: the walkability predicate over a zone grid', () => {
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
});

// ---------------------------------------------------------------------------
// 13. whyRemote: the resolver's own account of how each remote was drawn
// ---------------------------------------------------------------------------
//
// Every branch test asserts the reported branch together with the drawn-position fact that
// defines it, so a branch read from anything but what the resolver did fails. A frame handed no
// clock reading draws a remote on its row's tile (place, then hold); the tests that need a
// watcher's branch build their resolver on the store's feed and hand every frame a clock
// reading: server time is wall time and Delta 40 ms, so the render time is the frame clock less
// 120 ms.

describe('whyRemote: the branch, delay and last cause of each remote drawn', () => {
  const MOVER = 9n;
  const STANDER = 8n;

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
      held: true,
    };
  }

  /** A row on the server timeline: its step's slot and the time it was written. */
  function stamped(
    entityId: bigint,
    tileX: number,
    tileY: number,
    slot: number,
    written: number,
  ): StoreCharacter {
    return {
      ...row(entityId, tileX, tileY),
      moveStartedAtMs: BigInt(slot),
      writtenAtMs: BigInt(written),
    };
  }

  /** A resolver whose watchers read the feeds of `store`. */
  function watching(store: AuthoritativeStore): RenderResolver {
    return new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
  }

  /** The clock reading of the frame at `now`: server time is wall time, Delta 40 ms. */
  function clockAt(now: number): Partial<ResolveInput> {
    return { timeline: { serverNowMs: now, deltaMs: 40 } };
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

  /** MOVER on (4,5), then a step to (5,5) slotted at 1200 and known before its slot, drawn by
   *  its watcher every 10 ms to 1410. The frame at 1420 (render time 1300) is halfway through
   *  the step: x 4.5. STANDER rests on (8,8) throughout. */
  function midStep(): { readonly store: AuthoritativeStore; readonly resolver: RenderResolver } {
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(stamped(STANDER, 8, 8, 900, 1000), 1020);
    store.upsertCharacter(stamped(MOVER, 4, 5, 900, 1000), 1020);
    const resolver = watching(store);
    frame(resolver, store, 1020, MOVER, clockAt(1020));
    store.upsertCharacter(stamped(MOVER, 5, 5, 1200, 1210), 1230);
    for (let now = 1030; now <= 1410; now += 10) frame(resolver, store, now, MOVER, clockAt(now));
    return { store, resolver };
  }

  // --- place and hold: a frame with no clock reading ------------------------------------------

  it('a remote drawn for the first time reports place; the next frame of the same entry and tile reports hold [wr261204-v.4]', () => {
    // Both frames draw (5,5) from the same store entry: only the frame before tells them apart.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const first = frame(resolver, store, 1000, MOVER);
    const second = frame(resolver, store, 1010, MOVER);
    expect(second.w.character).toBe(first.w.character);
    expect([first.e.x, first.e.y]).toEqual([5, 5]);
    expect([second.e.x, second.e.y]).toEqual([5, 5]);
    expect(first.w.branch).toBe('place');
    expect(second.w.branch).toBe('hold');
  });

  // --- reduced motion ---------------------------------------------------------------------

  it('under reduced motion a remote reports reduced-motion with delay 0, drawn on its row tile while its watcher would draw it mid-step [wr261204-v.4]', () => {
    const plain = midStep();
    const walked = frame(plain.resolver, plain.store, 1420, MOVER, clockAt(1420));
    expect(walked.e.x).toBe(4.5);
    expect(walked.w.branch).toBe('known');
    const { store, resolver } = midStep();
    const { e, w } = frame(resolver, store, 1420, MOVER, { ...clockAt(1420), reduceMotion: true });
    expect(e.x).toBe(5);
    expect(e.y).toBe(5);
    expect(w.branch).toBe('reduced-motion');
    expect(w.delayMs).toBe(0);
  });

  it('a first-ever frame under reduced motion has cause first-frame [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const { w } = frame(resolver, store, 1300, MOVER, { reduceMotion: true });
    expect(w.lastCause).toEqual({
      at: 1300,
      from: undefined,
      to: 'reduced-motion',
      cause: 'first-frame',
    });
  });

  it('the first frame after reduced motion turns off reports place, caused by reduced-motion [wr261204-v.4]', () => {
    // The reduced-motion frames drop the watcher that had the remote mid-step (x 4.5 at 1420).
    // The clock frame after them starts a watcher on the newest row: drawn on (5,5) at once.
    const { store, resolver } = midStep();
    frame(resolver, store, 1420, MOVER, { ...clockAt(1420), reduceMotion: true });
    frame(resolver, store, 1430, MOVER, { ...clockAt(1430), reduceMotion: true });
    const { e, w } = frame(resolver, store, 1440, MOVER, clockAt(1440));
    expect([e.x, e.y]).toEqual([5, 5]);
    expect(w.branch).toBe('place');
    expect(w.lastCause).toEqual({
      at: 1440,
      from: 'reduced-motion',
      to: 'place',
      cause: 'reduced-motion',
    });
  });

  it('turning reduced motion on over the same store entry is caused by reduced-motion, not the clock [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
   *  the 1300 frame, with no clock reading, puts it on the new tile. */
  function standThenStep(): {
    readonly store: AuthoritativeStore;
    readonly resolver: RenderResolver;
    readonly stepped: Seen;
  } {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5), 1200);
    return { store, resolver, stepped: frame(resolver, store, 1300, MOVER) };
  }

  it("a remote's first frame records a first-frame change at the frame clock [wr261204-v.4]", () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const { w } = frame(resolver, store, 1234, MOVER);
    expect(w.lastCause).toEqual({ at: 1234, from: undefined, to: 'place', cause: 'first-frame' });
  });

  it('a branch change on a frame that reads a new store entry is caused by the row [wr261204-v.4]', () => {
    const { stepped } = standThenStep();
    expect(stepped.e.x).toBe(6);
    expect(stepped.w.branch).toBe('place');
    expect(stepped.w.lastCause).toEqual({
      at: 1300,
      from: 'hold',
      to: 'place',
      cause: 'row',
    });
  });

  it('a branch change over the same store entry is caused by the clock [wr261204-v.4]', () => {
    // No row after 1200: the 1310 frame reads the 1300 frame's entry, and keeps the remote on
    // the tile that frame put it on.
    const { store, resolver, stepped } = standThenStep();
    const held = frame(resolver, store, 1310, MOVER);
    expect(held.w.character).toBe(stepped.w.character);
    expect(held.e.x).toBe(6);
    expect(held.w.branch).toBe('hold');
    expect(held.w.lastCause).toEqual({
      at: 1310,
      from: 'place',
      to: 'hold',
      cause: 'clock',
    });
  });

  it('the last change is carried unchanged over later frames of the same branch [wr261204-v.4]', () => {
    const { store, resolver } = standThenStep();
    const change = { at: 1310, from: 'place', to: 'hold', cause: 'clock' };
    expect(frame(resolver, store, 1310, MOVER).w.lastCause).toEqual(change);
    for (const now of [1320, 1330, 1340]) {
      const { w } = frame(resolver, store, now, MOVER);
      expect(w.branch, `branch at ${now}`).toBe('hold');
      expect(w.lastCause, `last change at ${now}`).toEqual(change);
    }
  });

  // --- keying -----------------------------------------------------------------------------

  it('two remotes in one frame each report their own branch and store entry [wr261204-v.4]', () => {
    // STANDER rests on (8,8); MOVER is halfway through its step from (4,5) to (5,5).
    const { store, resolver } = midStep();
    const out = draw(resolver, [...store.characters()], 1420, clockAt(1420));
    const stander = account(entity(out, STANDER));
    const mover = account(entity(out, MOVER));
    expect(stander.branch).toBe('stand');
    expect(stander.character).toBe(store.character(STANDER));
    expect(mover.branch).toBe('known');
    expect(mover.character).toBe(store.character(MOVER));
  });

  it('an entity object from an older frame keeps that frame account after later frames [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const first = frame(resolver, store, 1000, MOVER);
    const later = frame(resolver, store, 1010, MOVER);
    expect(later.w.branch).toBe('hold');
    const old = whyRemote(first.e);
    expect(old?.branch).toBe('place');
    expect(old?.lastCause.at).toBe(1000);
  });

  it('a structurally equal copy of a drawn entity has no account [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const { e } = frame(resolver, store, 1000, MOVER);
    expect(whyRemote(e)).toBeDefined();
    expect(whyRemote({ ...e })).toBeUndefined();
  });

  it('the own character drawn from the slide clock has no account; a remote in the same frame has one [wr261204-v.4]', () => {
    const store = new AuthoritativeStore(STEP_MS);
    store.upsertCharacter(row(OWN_ID, 5, 5), 1000);
    store.upsertCharacter(row(MOVER, 0, 0), 1000);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    const { w } = frameOf(resolver, handed, 1000);
    expect(w.character).toBe(handed);
    expect(w.character).not.toBe(store.character(MOVER));
  });

  // --- causes and holds that a coarser account would mislabel --------------------------------

  it('a row arriving on the frame reduced motion turns on is a reduced-motion change, not a row change [wr261204-v.4]', () => {
    // The 1020 frame reads a new store entry AND turns reduced motion on: reduced motion wins.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER, { reduceMotion: true });
    const back = frame(resolver, store, 1020, MOVER);
    expect([back.e.x, back.e.y]).toEqual([5, 5]);
    expect(back.w.branch).toBe('place');
    const next = frame(resolver, store, 1030, MOVER);
    expect([next.e.x, next.e.y]).toEqual([5, 5]);
    expect(next.w.branch).toBe('hold');
  });

  it('a row stamped in the same millisecond as the entry the last frame read still causes a row change [wr261204-v.4]', () => {
    // (6,5) arrives at 1200 and the 1200 frame reads it: put on (6,5). A same-tile row lands in
    // that same millisecond after the frame: a new entry with the same arrival stamp. The 1290
    // frame keeps the remote on its tile: the change of branch is the row's.
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5) }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
    frame(resolver, store, 1000, MOVER);
    frame(resolver, store, 1010, MOVER);
    store.upsertCharacter(row(MOVER, 6, 5), 1200);
    const read = frame(resolver, store, 1200, MOVER);
    expect(read.e.x).toBe(6);
    expect(read.w.branch).toBe('place');
    store.upsertCharacter(row(MOVER, 6, 5, 'East', 'Idle'), 1200);
    const entry = store.character(MOVER)!;
    expect(entry).not.toBe(read.w.character);
    expect(entry.rowReceivedAt).toBe(read.w.character.rowReceivedAt);
    const { e, w } = frame(resolver, store, 1290, MOVER);
    expect(e.x).toBe(6);
    expect(w.lastCause).toEqual({ at: 1290, from: 'place', to: 'hold', cause: 'row' });
  });

  it('after a same-tile row that leaves the branch unchanged, the account holds the new store entry [wr261204-v.4]', () => {
    const store = storeWith([{ at: 1000, row: row(MOVER, 5, 5, 'East', 'Idle') }]);
    const resolver = new RenderResolver(STEP_MS, NO_FEED);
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
});

// ---------------------------------------------------------------------------
// Watcher mode: on a frame with a clock reading a resolver draws each remote with its own
// RemoteWatcher on one RenderClock. Rows and events go through a real AuthoritativeStore; server
// time equals local time and Delta is 40 ms, so the render time is the frame clock less 40 less
// 80.
// ---------------------------------------------------------------------------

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

  function harness(arrivals: readonly Arrival[]) {
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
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

  it('walkable reaches the watcher: no implied step onto a tile the predicate rejects, and one onto a tile it accepts [np-a.2]', () => {
    // The held walk ends on (3,0). The predicate rejects (4,0), the tile ahead.
    const rejects = (x: number, y: number): boolean => !(x === 4 && y === 0);
    const blocked = harness(WALK).run(1020, 2160, { walkable: rejects });
    const plain = harness(WALK).run(1020, 2160);
    expect(Math.max(...blocked.map((s) => s.e.x))).toBeLessThanOrEqual(3 + EPS);
    expect(blocked[blocked.length - 1]!.e.x, 'stands on its newest tile').toBeCloseTo(3, 9);
    expect(plain[plain.length - 1]!.e.x, 'one implied tile past (3,0)').toBeCloseTo(4, 9);
  });

  it('without a walkability predicate no implied step is drawn [np-a.2]', () => {
    const seen = harness(WALK).run(1020, 2160, { walkable: undefined });
    for (const s of seen) expect(s.e.x, 'never past its newest tile').toBeLessThanOrEqual(3 + EPS);
    expect(seen[seen.length - 1]!.e.x).toBeCloseTo(3, 9);
  });

  it('through walkableIn, a walk toward the edge of the map draws no implied step off it; one toward the inside does [np-a.2]', () => {
    // The walk ends on (3,0): the last column of a 4-wide grid, one short of it on a 5-wide one.
    const grid = (width: number) =>
      walkableIn({ width, height: 1, walkable: Array.from({ length: width }, () => true) });
    const edge = harness(WALK).run(1020, 2160, { walkable: grid(4) });
    const inside = harness(WALK).run(1020, 2160, { walkable: grid(5) });
    expect(Math.max(...edge.map((s) => s.e.x))).toBeLessThanOrEqual(3 + EPS);
    expect(edge[edge.length - 1]!.e.x).toBeCloseTo(3, 9);
    expect(inside[inside.length - 1]!.e.x, 'one implied tile past (3,0)').toBeCloseTo(4, 9);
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

  it('a frame with no clock reading reports a delay of 0 and no watcher account: place when it puts the remote on its tile, hold while it keeps it there', () => {
    const h = harness(WALK.slice(0, 2));
    const first = h.frame(1100, { timeline: null });
    expect([first.w.delayMs, first.w.branch, first.w.watcher]).toEqual([0, 'place', undefined]);
    const next = h.frame(1110, { timeline: null });
    expect([next.w.delayMs, next.w.branch, next.w.watcher]).toEqual([0, 'hold', undefined]);
    // The row to (1,0) arrives at 1270.
    const moved = h.frame(1270, { timeline: null });
    expect([moved.e.x, moved.w.delayMs, moved.w.branch]).toEqual([1, 0, 'place']);
    expect(moved.w.lastCause).toEqual({ at: 1270, from: 'hold', to: 'place', cause: 'row' });
  });

  it('a timeline given as undefined, and an input without the field, draw every frame as a null timeline does', () => {
    const nows = [1020, 1036, 1100, 1270, 1280, 1400, 1470, 1500, 1670, 1700];
    const run = (extra: (now: number) => Partial<ResolveInput>) => {
      const h = harness(WALK);
      return nows.map((now) => {
        const { e, w } = h.frame(now, extra(now));
        return [e.x, e.y, e.action, e.facing, w.delayMs, w.branch, w.watcher];
      });
    };
    const nulled = run(() => ({ timeline: null }));
    expect(run(() => ({ timeline: undefined }))).toEqual(nulled);
    // `harness` always passes the field: this run builds its input without it.
    const store = new AuthoritativeStore(STEP_MS);
    const resolver = new RenderResolver(STEP_MS, { turnMs: 150, feed: (id) => store.feed(id) });
    const queue = [...WALK];
    const without = nows.map((now) => {
      while (queue.length > 0 && queue[0]!.at <= now) {
        const a = queue.shift()!;
        store.upsertCharacter(a.row!, a.at);
      }
      const input = makeInput({ characters: [...store.characters()], now, walkable: OPEN });
      expect('timeline' in input).toBe(false);
      const e = resolver.resolve(input).find((d) => d.entityId === ID)!;
      const w = whyRemote(e)!;
      return [e.x, e.y, e.action, e.facing, w.delayMs, w.branch, w.watcher];
    });
    expect(without).toEqual(nulled);
    // The runs cover a remote that moves: four tiles, and both branches of a frame with no clock.
    expect(new Set(nulled.map((f) => f[0]))).toEqual(new Set([0, 1, 2, 3]));
    expect(new Set(nulled.map((f) => f[5]))).toEqual(new Set(['place', 'hold']));
    // Control: the same frames with a clock reading are drawn by the watchers.
    expect(run((now) => ({ timeline: clockAt(now) }))).not.toEqual(nulled);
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

  it("the last change's to is the reported branch on every frame of a walk and a stop [wr261204-v.4]", () => {
    const h = harness(late([...WALK, STOP]));
    const branches = new Set<RemoteBranch>();
    for (const { e, w } of h.run(1080, 2360)) {
      branches.add(w.branch);
      expect(w.lastCause.to, `at x ${e.x}`).toBe(w.branch);
    }
    expect([...branches].sort()).toEqual(['implied', 'known', 'place', 'stand', 'withdraw']);
  });

  it('a resolver draws the same frames while a second resolver draws another world between them [wr261204-v.5]', () => {
    // The second resolver draws a remote with the same id standing far away (25,25), at every
    // frame's clock. Any watcher, drawn position or account shared between resolvers would move
    // the walk's frames.
    const seen = (s: Seen) => [s.e.x, s.e.y, s.e.action, s.e.facing, s.w.branch, s.w.delayMs];
    const alone = harness([...WALK, STOP])
      .run(1020, 2300)
      .map(seen);
    const h = harness([...WALK, STOP]);
    const other = new AuthoritativeStore(STEP_MS);
    other.upsertCharacter(wrow(25, 25, 900, 1000, false, 'West'), 1000);
    const otherResolver = new RenderResolver(STEP_MS, {
      turnMs: 150,
      feed: (id) => other.feed(id),
    });
    const beside: ReturnType<typeof seen>[] = [];
    for (let now = 1020; now <= 2300; now += 10) {
      beside.push(seen(h.frame(now)));
      const decoy = otherResolver.resolve(
        makeInput({
          characters: [...other.characters()],
          now,
          walkable: OPEN,
          timeline: clockAt(now),
        }),
      );
      expect(decoy.map((e) => [e.entityId, e.x, e.y])).toEqual([[ID, 25, 25]]);
    }
    expect(beside).toEqual(alone);
    expect(new Set(alone.map((f) => f[0])).size, 'the run moves').toBeGreaterThan(20);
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
