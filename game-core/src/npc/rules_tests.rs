//! NPC rules: `npc_decide` wander/return-home behavior.
//!
//! EARS criteria covered:
//!   Determinism — same (current, home, radius, facing, npc_id, tick, map) → same Option<Direction>
//!   Outside-radius — deterministic toward-home direction (L1 Manhattan, dominant axis),
//!                    answered EVERY tick per npc_decide call (the server gates call
//!                    frequency with npc_step_due), never None except when the
//!                    toward-home tile is shallow water
//!   Within-radius / at-boundary — seeded wander (varies over ticks, stays sometimes)
//!   Known-answer — exact splitmix64 output pinned for several (npc_id, tick, facing) vectors
//!     G1 — no legal-direction result is ever a wall or outside the radius (headline tooth)
//!     G2 — continue-facing: a still-legal facing is returned unchanged
//!     G3 — homing (outside-radius) answers every tick per npc_decide call (the
//!          server gates call frequency with npc_step_due), never None except
//!          when the toward-home tile is shallow water
//!     G4 — known-answer vectors pin the hash/salt/legality interaction
//!     G4b — known-answer vectors pin the 1-in-K "continue" re-roll (fixes the
//!           absorbing-state metronome bug: unconditional continue-when-legal
//!           on the shipped elder_oak pocket never leaves the y=5 row)
//!     G5 — behavioural bound: zero bumps, bounded reversal rate over a long walk
//!     G6 — unchanged contracts (radius=0, determinism, toward_home axis/tiebreak) still hold
//!     G7 — full-coverage: driven from the real start state, the NPC must visit
//!          EVERY legal tile, not orbit a subset forever
//!
//! qf-5 (QF5.2) wander cadence — `npc_step_due(npc_id, tick)`:
//!   QF5.2 — an NPC SHALL be due to step on exactly one movement tick in every
//!           window of `NPC_STEP_TICKS` consecutive ticks (5 x STEP_MS 200 ms = 1 s),
//!           with a phase offset by `npc_id`; the rule is wrapping and deterministic.
//!   (The composed cadence-gated wander is proven by the server-module `nh_qf5_*`
//!   tests, which own the composition.)
//!
//! qf-5 (QF5.1) conversation pin — `in_talk_range(a, b)`:
//!   QF5.1 — a conversation pins its NPC only while the owner is within
//!           `TALK_RANGE` (Manhattan 2, inclusive) of it; the range rule lives in
//!           game-core, exact in i64 (no overflow at i32 extremes).

use crate::npc::npc_decide;
use crate::npc::rules::{in_talk_range, npc_step_due, NPC_STEP_TICKS};
use crate::types::{
    dir_from_code, ActionState, CharacterState, Direction, Millis, MoveInput, TilePos,
};
use crate::world::{apply_move, zone_0, STEP_MS};

use proptest::prelude::*;
use std::collections::HashSet;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

fn pos(x: i32, y: i32) -> TilePos {
    TilePos { x, y }
}

// ---------------------------------------------------------------------------
// Test 1 — Determinism (example-based)
// kills: any impl that reads a clock, global RNG, or other non-injected entropy
//        source (e.g. std::time, OsRng, rand::thread_rng). Calling twice with
//        identical arguments would return different values if any mutable global
//        is consumed.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_deterministic() {
    // Within-radius scenario: distance=1 < radius=3
    let map = zone_0();
    let current = pos(5, 6);
    let home = pos(5, 5);
    let r1 = npc_decide(current, home, 3, Direction::North, 42, 7, &map);
    let r2 = npc_decide(current, home, 3, Direction::North, 42, 7, &map);
    assert_eq!(
        r1, r2,
        "npc_decide must return the same result for identical inputs"
    );
}

// ---------------------------------------------------------------------------
// Test 2 — Determinism (property-based)
// kills: any impl where calling twice gives different results — catches subtle
//        global state (thread-local RNG counters, lazy statics seeded from OS).
// ---------------------------------------------------------------------------

proptest! {
    #[test]
    fn npc_decide_deterministic_property(
        cx in any::<i32>(),
        cy in any::<i32>(),
        hx in any::<i32>(),
        hy in any::<i32>(),
        radius in 0u8..=30u8,
        facing_code in 0u8..4,
        npc_id in any::<u64>(),
        tick in any::<u64>(),
    ) {
        let current = TilePos { x: cx, y: cy };
        let home = TilePos { x: hx, y: hy };
        let facing = dir_from_code(facing_code).expect("facing_code in 0..4 is valid");
        let map = zone_0();
        let r1 = npc_decide(current, home, radius, facing, npc_id, tick, &map);
        let r2 = npc_decide(current, home, radius, facing, npc_id, tick, &map);
        prop_assert_eq!(
            r1, r2,
            "npc_decide must return the same result for identical inputs (no mutable global state)"
        );
    }
}

// ---------------------------------------------------------------------------
// Test 3 — Outside radius moves toward home on X axis (pure East)
// kills: an impl that uses a random direction even when outside the wander
//        radius (any seeded-random path applied here is a correctness bug).
//        the homing branch is UNCHANGED — no facing/map influence.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_outside_radius_moves_toward_home_x_axis() {
    // home=(5,5), current=(0,5): dx=5, dy=0, distance=5 > radius=3
    // dx > dy → dominant axis is X, home is to the East
    let map = zone_0();
    let result = npc_decide(pos(0, 5), pos(5, 5), 3, Direction::North, 1, 0, &map);
    assert_eq!(
        result,
        Some(Direction::East),
        "NPC at (0,5) with home (5,5) and radius 3 must move East (outside radius, dominant X)"
    );
}

// ---------------------------------------------------------------------------
// Test 4 — Outside radius moves toward home on Y axis (pure North)
// kills: an impl that picks X axis even when dy > dx, or one that returns
//        South instead of North (screen-coord sign error: North = decreasing y).
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_outside_radius_moves_toward_home_y_axis() {
    // home=(5,5), current=(5,10): dx=0, dy=5, distance=5 > radius=3
    // dy > dx → dominant axis is Y, home is North (y decreases toward home)
    let map = zone_0();
    let result = npc_decide(pos(5, 10), pos(5, 5), 3, Direction::East, 1, 0, &map);
    assert_eq!(
        result,
        Some(Direction::North),
        "NPC at (5,10) with home (5,5) and radius 3 must move North (outside radius, dominant Y)"
    );
}

// ---------------------------------------------------------------------------
// Test 5 — Outside radius, dominant dx > dy picks East
// kills: an impl that picks Y axis when dx > dy, or that ties differently.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_outside_radius_moves_toward_home_northeast() {
    // home=(10,3), current=(3,3): dx=7, dy=0, distance=7 > radius=4
    // dx=7 > dy=0 → dominant axis is X → East
    let map = zone_0();
    let result = npc_decide(pos(3, 3), pos(10, 3), 4, Direction::South, 99, 0, &map);
    assert_eq!(
        result,
        Some(Direction::East),
        "NPC at (3,3) with home (10,3) and radius 4 must move East (dx=7 > dy=0)"
    );
}

// ---------------------------------------------------------------------------
// Test 6 — Within radius varies over ticks (wander is not always the same)
// kills: an impl that always returns the same direction for within-radius
//        (e.g. hardcoded Some(North) or constant modulo bias) — and, under
//        ADR-0159 D2, an impl that collapses the legal set incorrectly (e.g.
//        always L[0]).
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_within_radius_varies_over_ticks() {
    // home=(5,5), current=(5,5): distance=0 < radius=5
    // facing=South is ILLEGAL at (5,5) on the real zone-0 grid (wall directly
    // south of home), so every non-stay tick is forced through the hash-pick
    // branch (never continue-facing) — preserving the "must see >=2 distinct
    // outcomes" property under the new legality-aware algorithm.
    let map = zone_0();
    let home = pos(5, 5);
    let current = pos(5, 5); // at home, always within any positive radius
    let results: Vec<Option<Direction>> = (0u64..20)
        .map(|tick| npc_decide(current, home, 5, Direction::South, 1, tick, &map))
        .collect();

    let distinct_count = {
        let mut seen = std::collections::BTreeSet::new();
        for r in &results {
            seen.insert(format!("{:?}", r));
        }
        seen.len()
    };

    assert!(
        distinct_count >= 2,
        "within-radius wander must produce at least 2 distinct outcomes over 20 ticks, got: {:?}",
        results
    );
}

// ---------------------------------------------------------------------------
// Test 7 — At exact radius boundary treated as within (uses wander, not return)
// kills: an impl that uses strict `>` for the boundary check instead of `>=`,
//        causing an NPC at exactly `radius` distance to walk toward home when
//        it should wander freely (spec says "within wander radius" is distance ≤ radius).
//
// `current = (5,8)` is on the 28x20 zone-0 grid (wap-8), but under the
// legality-aware wander path it has no legal step: North (5,7) is a bush, and
// South (5,9), East (6,8) and West (4,8) all lie at Manhattan 4 from home,
// outside the radius-3 disc. So the legal set L is empty and the result is
// ALWAYS `None` across all 20 ticks. the assertion below (`!all_north`) is still exactly the right
// tooth: an impl that wrongly treats distance==radius as "outside" would
// deterministically return `Some(Direction::North)` on EVERY tick (toward_home doesn't
// consult ticks), which the assertion below still catches. All-`None` correctly passes;
// all-`Some(North)` correctly fails.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_at_radius_boundary_treated_as_within() {
    // home=(5,5), current=(5,8): Manhattan distance = 3 = radius = 3
    // At exact boundary → must NOT always return the same toward-home value
    let map = zone_0();
    let home = pos(5, 5);
    let current = pos(5, 8); // distance = |5-5| + |8-5| = 3 = radius
    let radius = 3u8;

    // If this were "outside" logic, every call would return Some(North).
    // If this is "inside/boundary" logic, results are governed by legality
    // (here: always None, since (5,8) has no legal in-disc step on the real map).
    let results: Vec<Option<Direction>> = (0u64..20)
        .map(|tick| npc_decide(current, home, radius, Direction::South, 7, tick, &map))
        .collect();

    let all_north = results.iter().all(|r| *r == Some(Direction::North));
    assert!(
        !all_north,
        "distance==radius should use wander path (not return-to-home): all 20 ticks returned \
         Some(North), indicating outside-radius logic was applied to the boundary case"
    );
}

// ---------------------------------------------------------------------------
// Test 8 — Stay probability: within radius, None appears at least once in 100 ticks
// kills: an impl that never returns None (always moves), violating the
//        1-in-5 stay probability (hash mod 5 == 0 → stay per the plan).
//        the stay roll happens BEFORE the legality/continue-facing
//        check, so this remains unaffected by facing/map.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_stay_sometimes() {
    // home=(5,5), current=(5,5): within any positive radius
    let map = zone_0();
    let home = pos(5, 5);
    let current = pos(5, 5);

    let none_count = (0u64..100)
        .filter(|&tick| npc_decide(current, home, 10, Direction::North, 42, tick, &map).is_none())
        .count();

    assert!(
        none_count >= 1,
        "within-radius wander must return None (stay) at least once in 100 ticks; \
         got 0 Nones — stay probability is broken (should be ~20/100 for 1-in-5 rate)"
    );
}

// ---------------------------------------------------------------------------
// Test 9 — Known-answer vector: outside-radius with npc_id=1, tick=0
// kills: any impl that changes the toward-home axis-selection logic for the
//        outside-radius path — the result must be Some(East) for this exact
//        fixture regardless of the hash/salt (no RNG used outside radius), and
//        regardless of `facing`/`map`.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_known_answer() {
    // npc_id=1, tick=0; home=(10,10), current=(0,10): dx=10, dy=0 → East (outside radius=3)
    let map = zone_0();
    let result = npc_decide(pos(0, 10), pos(10, 10), 3, Direction::West, 1, 0, &map);
    assert_eq!(
        result,
        Some(Direction::East),
        "npc_decide(pos(0,10), home=(10,10), radius=3, npc_id=1, tick=0) must be Some(East)"
    );
}

// ---------------------------------------------------------------------------
// Test 10 — Outside radius, larger dy chooses Y axis (South)
// kills: an impl that always picks the X axis regardless of which delta is
//        larger, or one that returns North (wrong sign: current.y=0 < home.y=5
//        means home is South in screen coords).
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_outside_radius_larger_dy_chooses_y_axis() {
    // home=(5,5), current=(5,0): dx=0, dy=5, distance=5 > radius=2
    // home.y=5 > current.y=0 → home is South (y increases toward home)
    let map = zone_0();
    let result = npc_decide(pos(5, 0), pos(5, 5), 2, Direction::West, 1, 0, &map);
    assert_eq!(
        result,
        Some(Direction::South),
        "NPC at (5,0) with home (5,5) and radius 2 must move South (dy=5 > dx=0, y increases)"
    );
}

// ---------------------------------------------------------------------------
// Test 11 — Known-answer within-radius: pins NPC_DECIDE_SALT and splitmix64 constants
// kills: any change to NPC_DECIDE_SALT or the splitmix64 avalanche constants that
//        silently alters the wander distribution — property tests won't catch this
//        because they only check determinism/direction-class invariants, not exact values.
//
// `facing=South` is used below so the wander STILL exercises the hash-pick branch (not
// continue-facing) — South is illegal at home (5,5) on the real zone-0 grid, so this
// vector still pins NPC_DECIDE_SALT/splitmix64
//
//   Independent oracle (Python model of npc_hash + the real shipped zone-0 grid):
//   npc_hash(1, 0) % 5 == 4 (not a stay); legal set at (5,5), radius=5, is
//   [North, East, West] (South is walled — the row directly south of home is
//   "###=######…" in content/zone_maps/000-core.ron, x=5 is '#'); (h >> 1) % 3 selects
//   index 1 = East.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_known_answer_within_radius() {
    // home=(5,5), current=(5,5): distance=0 <= radius=5 → wander path applies
    let map = zone_0();
    let result = npc_decide(pos(5, 5), pos(5, 5), 5, Direction::South, 1, 0, &map);
    assert_eq!(
        result,
        Some(Direction::East),
        "npc_decide at home (npc_id=1, tick=0, radius=5, facing=South-illegal) must return \
         Some(East) — change indicates NPC_DECIDE_SALT, splitmix64 constants, or the legal-set \
         construction were altered"
    );
}

// ---------------------------------------------------------------------------
// tick_seed aliasing — NPC A at tick T produces the same hash as NPC (A+k) at tick
// (T-k) for any k.
//
// Root cause: tick_seed(npc_id, tick, SALT) uses ADDITIVE mixing as its
// first step: (npc_id + tick + SALT + GOLDEN) & MASK.  Since addition is
// commutative and associative mod 2^64, two distinct (npc_id, tick) pairs
// that share the same sum produce byte-identical outputs from the downstream
// splitmix64 avalanche.
//
// Concrete proof:
//   tick_seed(5, 1000, S) == tick_seed(1000, 5, S) == tick_seed(502, 503, S)
//   — every pair where npc_id + tick == 1005 maps to the same hash.
//
// Gameplay impact:
//   • An NPC that wandered as "NPC 5 at tick 1000" will move in the exact
//     same direction as "NPC 1000 at tick 5".  If tick counts monotonically
//     from server start, NPC 0 at tick T will ALWAYS have its direction
//     pre-determined by the current tick value alone (tick_seed(T, 0, S) ==
//     tick_seed(0, T, S)).  An observer watching NPC-0's history can predict
//     the exact direction every NPC with id=T will take at tick=0.
//   • Content authors who rely on different NPCs behaving independently at
//     "the same moment" (same tick) will get correlated movement whenever
//     npc_id_a + tick == npc_id_b + tick (impossible — different tick means
//     different sum; but at the SAME tick, sequential npc_ids DO give
//     independent outputs because only npc_id changes, not the sum).
//   • The pathological case is cross-time aliasing: NPC behaviour seen at
//     tick T reveals the wander outcome for NPC at id=T+k at tick=tick-k.
//     A player who logs NPC positions can extrapolate future NPC positions
//     for NPCs they have never observed.
//
// two distinct (npc_id, tick) pairs that sum to the same value must produce
// DIFFERENT hashes (and therefore potentially different move decisions).
//
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_aliasing_distinct_id_tick_pairs_differ() {
    // Public-API (npc_decide-level) witness that distinct npc_ids diverge at
    // the SAME tick: home=(5,5), current=(5,5), radius=2, facing=South
    // (illegal at home -> forces the hash-pick branch). Oracle-backed
    // (independently derived, NOT read off any Rust impl):
    //   npc_id=1, tick=0 -> Some(East)
    //   npc_id=7, tick=0 -> Some(West)
    // If a commutative/degenerate hash aliased these two npc_ids together at
    // the same tick, both would produce the SAME direction.
    let map = zone_0();
    let current = pos(5, 5);
    let home = pos(5, 5);
    let radius = 2u8;

    let result_id1 = npc_decide(current, home, radius, Direction::South, 1, 0, &map);
    let result_id7 = npc_decide(current, home, radius, Direction::South, 7, 0, &map);
    assert_eq!(
        result_id1,
        Some(Direction::East),
        "oracle: npc_id=1,tick=0 -> Some(East)"
    );
    assert_eq!(
        result_id7,
        Some(Direction::West),
        "oracle: npc_id=7,tick=0 -> Some(West)"
    );
    assert_ne!(
        result_id1, result_id7,
        "RT-NPC-01: npc_id=1 and npc_id=7 at the SAME tick=0 (same position/facing) must \
         diverge; an aliasing hash would make two different NPCs move identically at the \
         same tick. Full hash-level non-commutativity proofs (reusing the original \
         (npc_id=1,tick=100)/(npc_id=100,tick=1) and sum-aliased (5,1000)/(1000,5)/(502,503) \
         fixtures) live in game-core/src/npc/rules.rs's `mod tests` — see \
         npc_hash_non_commutative_known_pair and npc_hash_sum_aliasing_pairs_do_not_all_collide."
    );
}

// ---------------------------------------------------------------------------
// radius=0 produces undefined/arbitrary "outside" behaviour rather than a
// defined "stationary NPC" contract.
//
//   "within radius → random direction"
//   "outside radius → toward home"
//
// With radius=0 and current==home, Manhattan distance==0 which equals the
// radius (0==0). Per the spec: "at exact radius → random (not return-to-home)".
// So current==home with radius=0 should use the within/wander path.
//
// But with radius=0 and current != home (distance >= 1 > 0 == radius):
// the NPC is ALWAYS outside radius → always moves toward home.
// A stationary NPC is modelled by NpcKind::Stationary (deferred) not radius=0.
//
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_radius_zero_current_outside_always_moves_toward_home() {
    // home=(5,5), current=(6,5): distance=1 > radius=0 → outside → toward home (West)
    let map = zone_0();
    let result = npc_decide(pos(6, 5), pos(5, 5), 0, Direction::North, 42, 99, &map);
    assert_eq!(
        result,
        Some(Direction::West),
        "RT-NPC-02: radius=0, current=(6,5), home=(5,5): distance=1 > 0 → outside radius \
         → must move West toward home. \
         Content pipeline (M12c) must validate Wanderer radius >= 1."
    );
}

// ===========================================================================
// gates
// ===========================================================================

// ---------------------------------------------------------------------------
// G1 — NO ILLEGAL MOVE (the headline tooth).
//
// For EVERY reachable position within elder_oak's real wander radius (home
// (5,5), wander_radius 2, real zone-0 grid) and every facing, over many ticks:
// whenever npc_decide returns Some(d) on the wander path, the target tile MUST
// be walkable AND still within wander_radius.
//
// kills: any regression to unrestricted 4-way choice.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_never_returns_illegal_move_on_real_zone_0_wander_positions() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius: u8 = 2;
    let directions = [
        Direction::North,
        Direction::South,
        Direction::East,
        Direction::West,
    ];

    for dx in -2i32..=2 {
        for dy in -2i32..=2 {
            if dx.abs() + dy.abs() > 2 {
                continue; // outside the diamond radius -- not a wander-path position
            }
            let current = pos(home.x + dx, home.y + dy);
            for &facing in &directions {
                for npc_id in 1u64..=5 {
                    for tick in 0u64..100 {
                        if let Some(d) =
                            npc_decide(current, home, radius, facing, npc_id, tick, &map)
                        {
                            let target = current.step(d);
                            assert!(
                                map.is_walkable(target),
                                "npc_decide returned Some({d:?}) from current={current:?} \
                                 home={home:?} facing={facing:?} npc_id={npc_id} tick={tick}, \
                                 but the target tile {target:?} is NOT walkable (wall bump) — \
                                 the wander path must never choose an illegal direction"
                            );
                            let dist = (i64::from(target.x) - i64::from(home.x)).abs()
                                + (i64::from(target.y) - i64::from(home.y)).abs();
                            assert!(
                                dist <= i64::from(radius),
                                "npc_decide returned Some({d:?}) from current={current:?} \
                                 home={home:?} facing={facing:?} npc_id={npc_id} tick={tick}, \
                                 but the target tile {target:?} is OUTSIDE wander_radius={radius} \
                                 (distance {dist})"
                            );
                        }
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// G2 — CONTINUE-FACING.
//
// When the current facing is legal (walkable + within radius), npc_decide
// must return Some(facing) unchanged (continue heading) rather than
// re-rolling.
//
// kills: an impl that drops the continue-facing check entirely and always
// hash-picks from L (ignoring `facing`), even when the current facing is
// still legal.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_continues_current_facing_when_legal() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius = 2u8;

    // North and East are legal at (5,5); tick=0 (h%5=4, not a stay).
    for facing in [Direction::North, Direction::East] {
        let result = npc_decide(home, home, radius, facing, 1, 0, &map);
        assert_eq!(
            result,
            Some(facing),
            "facing={facing:?} is legal at (5,5) (h%5=4, not a stay) — npc_decide must \
             continue the same heading, got {result:?}"
        );
    }
    // West is legal at (5,5); tick=1 (h%5=1, not a stay).
    let result = npc_decide(home, home, radius, Direction::West, 1, 1, &map);
    assert_eq!(
        result,
        Some(Direction::West),
        "facing=West is legal at (5,5) at tick=1 (h%5=1, not a stay) — npc_decide must \
         continue the same heading, got {result:?}"
    );
}

// ---------------------------------------------------------------------------
// G3 — HOMING IS PER-TICK.
//
// Outside the wander radius, npc_decide must return Some(toward_home) on
// EVERY tick and never None — the homing branch has no hash, no legality
// filter, no stay roll (unchanged). The one exception, a toward-home tile of
// shallow water, is covered by the wading tests at the end of this file.
//
// kills: any impl that mistakenly applies the legality filter (L-empty check)
// or the 1-in-5 stay roll to the `dist > wander_radius` branch, which could
// freeze a returning NPC forever outside its radius.
//
// the ORIGINAL fixture — current=(1,1), home=(5,5), r=2 — has toward_home =
// East, and (2,1) (the East step from (1,1)) is walkable, so a mutant that
// adds a legality filter to the homing branch produces the IDENTICAL answer
// (filtering never removes a legal choice when the only candidate is already
// legal). That mutant PASSED against this fixture. Fixed by adding a SECOND
// fixture below where toward_home's step target is a genuine on-map WALL, so
// a legality-filtered mutant is forced to diverge (either to `None`, because
// the empty legal set L has no fallback, or to some other direction chosen
// via the hash) from the correct, unconditional `Some(toward_home(...))`.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_homing_answers_every_tick_never_stalls() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius = 2u8;

    // Fixture A: current=(1,1), home=(5,5), r=2 -> dist=8>2, outside.
    // toward_home dx=4,dy=4 (tied -> X wins) -> East. (2,1) is walkable floor,
    // so this fixture alone does NOT distinguish "unconditional homing" from
    // "homing filtered through legality".
    let current_a = pos(1, 1);
    for tick in 0u64..4 {
        let result = npc_decide(current_a, home, radius, Direction::North, 1, tick, &map);
        assert_eq!(
            result,
            Some(Direction::East),
            "outside-radius homing must answer Some(East) every tick (tick={tick}), got {result:?}"
        );
    }

    // Fixture B: current=(5,2), home=(5,5), r=2.
    // Derivation from the real zone-0 grid (content/zone_maps/000-core.ron):
    //   dist((5,2),(5,5)) = |5-5| + |2-5| = 3 > radius(2) -> outside/homing.
    //   toward_home: dx=5-5=0, dy=5-2=3; |dx| < |dy| -> Y-axis dominant;
    //   dy=3>0 -> South (South = increasing y in screen coords).
    //   Step target = (5,2).step(South) = (5,3). Row y=3 of the grid is
    //   "#...##..=#…" -> index 5 (0-based) is '#' -- a genuine WALL, not an
    //   off-map coordinate.
    // The homing branch is UNCHANGED (no hash, no legality
    // filter, no stay roll), so npc_decide MUST still return Some(South)
    // here, on every tick, even though that exact tile is a wall (apply_move,
    // not npc_decide, is responsible for ever rejecting the step). A mutant
    // that legality-filters the homing branch has NO legal candidate at all
    // from (5,2) toward home along this axis and must diverge (to `None` or
    // to a hash-picked alternative) -- this fixture forces that divergence.
    let current_b = pos(5, 2);
    for tick in 0u64..4 {
        let result = npc_decide(current_b, home, radius, Direction::North, 1, tick, &map);
        assert_eq!(
            result,
            Some(Direction::South),
            "outside-radius homing from (5,2) toward home (5,5) must answer Some(South) \
             every tick (tick={tick}), even though the target tile (5,3) is a wall — the \
             homing branch must be unconditional (no legality filter); got {result:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// G4 — KNOWN-ANSWER VECTORS.
//
// Pins several exact oracle rows (home (5,5), radius 2, real zone-0 grid)
// derived independently from the spec + a Python model of npc_hash and the
// real shipped grid (NOT read off any Rust implementation).
//
// kills: any change to NPC_DECIDE_SALT, the splitmix64 avalanche constants, or
// the 1-in-5 stay threshold that silently alters the wander distribution —
// property tests alone would not catch this.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_known_answer_vectors_pin_hash_and_legality() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius = 2u8;

    // South is illegal at (5,5) -> hash-picks among [North, East, West];
    // npc_id=1, tick=0 picks East.
    assert_eq!(
        npc_decide(home, home, radius, Direction::South, 1, 0, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=South npc_id=1 tick=0 -> Some(East)"
    );
    // Same current/tick, DIFFERENT npc_id=7 -> different hash pick: West.
    // Proves NPC_DECIDE_SALT / splitmix64 constants are untouched (a changed
    // salt would shift this pick).
    assert_eq!(
        npc_decide(home, home, radius, Direction::South, 7, 0, &map),
        Some(Direction::West),
        "oracle: (5,5) facing=South npc_id=7 tick=0 -> Some(West)"
    );
    // Three independent 1-in-5 "stay" rows (h % 5 == 0) -> None. Proves the
    // stay rate/threshold is untouched.
    assert_eq!(
        npc_decide(home, home, radius, Direction::North, 1, 2, &map),
        None,
        "oracle: (5,5) facing=North npc_id=1 tick=2 -> None (stay)"
    );
    assert_eq!(
        npc_decide(home, home, radius, Direction::South, 1, 5, &map),
        None,
        "oracle: (5,5) facing=South npc_id=1 tick=5 -> None (stay)"
    );
    assert_eq!(
        npc_decide(home, home, radius, Direction::North, 1, 9, &map),
        None,
        "oracle: (5,5) facing=North npc_id=1 tick=9 -> None (stay)"
    );
    // (4,5) with facing East (legal there) at tick=3 continues East.
    assert_eq!(
        npc_decide(pos(4, 5), home, radius, Direction::East, 1, 3, &map),
        Some(Direction::East),
        "oracle: (4,5) facing=East npc_id=1 tick=3 -> Some(East) (continue-facing)"
    );
    // (5,4) with facing South at tick=4 -> stay (h % 5 == 0), even though
    // South IS legal from (5,4) (it steps to home (5,5), not the wall) —
    // proves the stay roll is checked BEFORE facing/legality.
    assert_eq!(
        npc_decide(pos(5, 4), home, radius, Direction::South, 1, 4, &map),
        None,
        "oracle: (5,4) facing=South npc_id=1 tick=4 -> None (stay, checked before legality)"
    );
}

// ---------------------------------------------------------------------------
// G4b — RE-ROLL KNOWN-ANSWER VECTORS.
//
// Desync-guard-audit finding: the shipped implementation has an ABSORBING
// STATE. "Continue whenever `facing` is legal" with NO voluntary re-roll means
// that once `facing` becomes East or West on elder_oak's real pocket (home
// (5,5), radius 2, zone 0), it can never change: every interior tile has E/W
// legal (continue always fires), and the two end tiles (3,5)/(7,5) force the
// exact reverse. Measured: the NPC oscillates along the y=5 row (5 of the 8
// legal tiles) and NEVER visits (4,4), (5,4), (6,4) — a metronome, not a
// wanderer (see G7 below for the full-coverage proof).
//
// The fix adds a THIRD, independent bit-slice: even when `facing` is legal,
// `(h >> 33) % NPC_CONTINUE_REROLL == 0` (K = 6) forces a re-roll via the
// existing `L[(h >> 1) % L.len()]` pick instead of continuing. `(h >> 33)` is
// deliberately disjoint from the stay-roll bits (`h % 5`) and the pick bits
// (`h >> 1`).
//
// These vectors are independently derived (home (5,5), radius 2, zone-0 grid;
// L = [North, East, West] there, South is walled) and PIN cases where
// `facing` IS legal but the correct output is still a re-roll — the exact
// scenario an unconditional-continue implementation can never produce.
//
// kills: an impl that ALWAYS re-rolls (ignores `facing` entirely): the
// trailing "control" pair proves continuation still happens when `(h >> 33) %
// 6 != 0`.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_known_answer_vectors_pin_the_continue_reroll() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius = 2u8;

    // facing legal (North, West both in L) but (h>>33)%6==0 -> REROLLED to
    // the hash-pick (East), NOT continued.
    assert_eq!(
        npc_decide(home, home, radius, Direction::North, 7, 5, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=North(legal) npc_id=7 tick=5: h%5=3 (not stay), \
         (h>>33)%6=0 -> REROLLED away from North to East, not continued"
    );
    assert_eq!(
        npc_decide(home, home, radius, Direction::West, 7, 5, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=West(legal) npc_id=7 tick=5: same (npc_id, tick) hash draw \
         as above (the hash does not depend on `facing`) -> REROLLED away from West to \
         East, not continued"
    );
    assert_eq!(
        npc_decide(home, home, radius, Direction::North, 7, 7, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=North(legal) npc_id=7 tick=7: h%5=4 (not stay), \
         (h>>33)%6=0 -> REROLLED away from North to East, not continued"
    );

    // Control pair, SAME position, discriminating the branch the other way:
    // facing IS continued when the (h>>33)%6 draw is non-zero, so the fix is
    // not "always reroll" either.
    assert_eq!(
        npc_decide(home, home, radius, Direction::East, 1, 6, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=East(legal) npc_id=1 tick=6: h%5=4 (not stay), \
         (h>>33)%6=5 (!=0) -> CONTINUED (paired with the North/West vectors above at \
         the SAME position to prove the branch genuinely discriminates)"
    );
    assert_eq!(
        npc_decide(home, home, radius, Direction::East, 1, 7, &map),
        Some(Direction::East),
        "oracle: (5,5) facing=East(legal) npc_id=1 tick=7: (h>>33)%6=3 (!=0) -> CONTINUED"
    );
}

// ---------------------------------------------------------------------------
// G5 — BEHAVIOURAL BOUND.
//
// Simulate a long walk (60 000 ticks) on the REAL zone-0 grid starting at
// elder_oak's home, driving the NPC's actual position/facing tick-by-tick
// (mirroring how movement.rs drives npc_decide + apply_move in production).
// Assert:
//   - bump count == 0 (exact).
//   - IMMEDIATE reversal rate < 28% of moves.
//   - the NPC never leaves its wander_radius.
//
//   rule                     tiles  rev%   bump%  meanRun   (60k ticks, real grid)
//   status quo (pre-slice)    13*   32.26  14.33  1.14      (*incl. out-of-radius)
//   always-continue (bug)      5    19.97   0.00  2.48
//   K=4                        8    25.88   0.00  1.68
//   K=6  <-- CHOSEN             8    24.05   0.00  1.84
//   K=8                        8    23.23   0.00  1.96
//   K=16                       8    21.75   0.00  2.16
//
// status quo 32.26% fails by 4.3pp; the K=6 fix's 24.05% passes by 4.0pp —
// comparable margin on both sides.
//
// METRIC (precise, do not re-introduce ambiguity here): a reversal is an
// IMMEDIATE reversal — a MOVE tick whose direction is the exact opposite of
// the PREVIOUS MOVE tick's direction, with NO intervening stay (`None`) tick
// between them. `last_move_dir` is therefore reset to `None` on every stay
// tick below: "move East, stay, stay, move West" is NOT a reversal.
//
// kills: any impl that ignores the map (status quo: 14.33% of ticks were
// bumps), or that is collision-aware but drops continue-facing entirely
// (measured 35.44% immediate-reversal rate — still over this bound).
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_behavioural_bound_zero_bumps_bounded_reversals_over_long_walk() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius = 2u8;
    let npc_id = 1u64;

    fn opposite(d: Direction) -> Direction {
        match d {
            Direction::North => Direction::South,
            Direction::South => Direction::North,
            Direction::East => Direction::West,
            Direction::West => Direction::East,
        }
    }

    let mut current = home;
    let mut facing = Direction::South;
    let mut bumps: u64 = 0;
    let mut moves: u64 = 0;
    let mut reversals: u64 = 0;
    // Reset to `None` on every stay tick (see METRIC note above) -- only a
    // MOVE immediately following another MOVE is eligible to count as a
    // reversal; a stay tick breaks the chain.
    let mut last_move_dir: Option<Direction> = None;

    for tick in 0u64..60_000 {
        if let Some(d) = npc_decide(current, home, radius, facing, npc_id, tick, &map) {
            let target = current.step(d);
            if map.is_walkable(target) {
                moves += 1;
                if let Some(prev) = last_move_dir {
                    if d == opposite(prev) {
                        reversals += 1;
                    }
                }
                last_move_dir = Some(d);
                current = target;
            } else {
                bumps += 1;
                // A bump is neither a move nor a stay for reversal-eligibility
                // purposes on the real grid this test targets bumps==0, so
                // this branch is exercised only by a still-buggy impl; reset
                // defensively so a bump can never be misread as "the previous
                // move" for the next tick's reversal check.
                last_move_dir = None;
            }
            facing = d; // apply_move always turns to face the input, even on a bump
        } else {
            // None (stay): position and facing are both unchanged, matching
            // movement.rs, which never calls apply_move when npc_decide
            // returns None. Breaks the reversal-eligibility chain (METRIC note).
            last_move_dir = None;
        }

        let dist = (i64::from(current.x) - i64::from(home.x)).abs()
            + (i64::from(current.y) - i64::from(home.y)).abs();
        assert!(
            dist <= i64::from(radius),
            "NPC left its wander_radius at tick {tick}: current={current:?} home={home:?} \
             dist={dist}"
        );
    }

    assert_eq!(
        bumps, 0,
        "expected ZERO wall-bumps over 60000 ticks on the real zone-0 grid \
         (status quo measured 14.33% of ticks as bumps); got {bumps} bumps"
    );
    assert!(
        moves > 0,
        "sanity: the simulation must have moved at least once"
    );
    #[allow(clippy::cast_precision_loss)] // bounded by MAX_TICKS (60_000); no precision concern
    let reversal_rate = reversals as f64 / moves as f64;
    assert!(
        reversal_rate < 0.28,
        "IMMEDIATE reversal rate must be < 28% of moves (status quo measured 32.26%, \
         the K=6 voluntary-reroll fix measured 24.05%, both at N=60000); got {:.4}% \
         ({reversals} reversals / {moves} moves)",
        reversal_rate * 100.0
    );
}

// ---------------------------------------------------------------------------
// G6 — UNCHANGED CONTRACTS still pass.
//
// wander_radius == 0 with current == home must still return None (the
// "pinned to home" special case).
//
// kills: an impl that, while adding legality-awareness, accidentally routes
// the radius==0 pinned-stay special case through the new legal-set logic
// (e.g. an empty L at radius=0 producing None for the WRONG reason, which
// would coincidentally still pass a weaker test — this test also confirms the
// SAME behaviour holds regardless of which facing is passed, proving the
// special case is checked before any facing/map consultation).
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_radius_zero_pinned_to_home_never_moves_regardless_of_facing() {
    let map = zone_0();
    let home = pos(5, 5);
    for facing in [
        Direction::North,
        Direction::South,
        Direction::East,
        Direction::West,
    ] {
        let result = npc_decide(home, home, 0, facing, 42, 7, &map);
        assert_eq!(
            result, None,
            "wander_radius=0 with current==home must always return None (pinned to home), \
             regardless of facing={facing:?}; got {result:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// G7 — FULL COVERAGE, NOT AN ABSORBING STATE.
//
// G1 sweeps every diamond position and asserts "IF Some(d) is returned, it's
// legal" — that is necessary but NOT sufficient: it never drives the NPC from
// its real start state, so it cannot see that a legality-correct decision
// function can still be a de-facto metronome if it always continues a legal
// facing. On elder_oak's real pocket (home (5,5), radius 2, zone 0) every
// interior tile has East/West legal, so once `facing` becomes East or West it
// NEVER changes again (the two end tiles, (3,5) and (7,5), force the exact
// reverse, which is still East/West).
//
// This test drives `npc_decide` + the REAL `apply_move` (not a hand-rolled
// step) from the REAL production start state — home (5,5), facing South,
// `action: Idle` — for 20 000 ticks (matching movement.rs's own tick-by-tick
// loop: `Some(dir)` -> `apply_move(...)`, `None` -> `continue` with state
// untouched, exactly as encoded here). It collects the SET of tiles visited
// and asserts it equals the full set of legal tiles, computed PROGRAMMATICALLY
// from the map + radius (not hardcoded), so the test stays honest if content
// ever changes.
//
// SCOPE NOTE — this gate bites the absorbing *class*, NOT the value of
// NPC_CONTINUE_REROLL. Any K in 1..~1000 passes this test (and K up to ~1000
// also passes the behavioural bound), because full coverage only needs the
// re-roll to fire *eventually*. K = 6 is pinned uniquely (within 2..32) by
// npc_decide_known_answer_vectors_pin_the_continue_reroll combined with the
// behavioural bound. Do NOT delete or loosen those vectors believing this
// test covers the constant — it does not.
// ---------------------------------------------------------------------------

#[test]
fn npc_decide_visits_every_legal_tile_from_real_start_state_not_an_absorbing_state() {
    let map = zone_0();
    let home = pos(5, 5);
    let radius: u8 = 2;

    // Expected set: computed PROGRAMMATICALLY from the map + radius (not
    // hardcoded), so this test stays honest if zone-0 content ever changes.
    let mut expected: HashSet<TilePos> = HashSet::new();
    let r = i32::from(radius);
    for dx in -r..=r {
        for dy in -r..=r {
            if dx.abs() + dy.abs() > r {
                continue; // outside the diamond radius
            }
            let candidate = pos(home.x + dx, home.y + dy);
            if map.is_walkable(candidate) {
                expected.insert(candidate);
            }
        }
    }
    // Sanity pin on elder_oak's real shipped config (documents the premise;
    // if content drifts this fails loud rather than silently passing a
    // smaller/larger coverage requirement).
    assert_eq!(
        expected.len(),
        8,
        "sanity: elder_oak's real wander pocket (home (5,5), radius 2, zone 0) must have \
         exactly 8 legal tiles per the desync-guard audit; got {} -- if zone-0 content \
         changed, re-derive this test's premise from the new grid",
        expected.len()
    );

    // Several npc_ids, not just one.
    for npc_id in 1u64..=8 {
        let mut state = CharacterState {
            pos: home,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at: Millis(0),
        };
        let mut visited: HashSet<TilePos> = HashSet::new();
        visited.insert(state.pos);

        for tick in 0u64..20_000 {
            match npc_decide(state.pos, home, radius, state.facing, npc_id, tick, &map) {
                Some(d) => {
                    state = apply_move(&state, MoveInput::Step(d), &map, Millis(0));
                    visited.insert(state.pos);
                }
                None => {
                    // Stay: movement.rs `continue`s without calling apply_move,
                    // so state (position AND facing) is left untouched here too.
                }
            }
        }

        assert_eq!(
            visited,
            expected,
            "npc_id={npc_id}: driven from the REAL start state (5,5) facing South for \
             20000 ticks on the real zone-0 grid, npc_decide must visit ALL {} legal tiles; \
             visited only {} -- an absorbing \"continue whenever legal, no re-roll\" bug \
             oscillates along the y=5 row and never reaches (4,4)/(5,4)/(6,4)",
            expected.len(),
            visited.len()
        );
    }
}

// ===========================================================================
// qf-5 — wander cadence (`npc_step_due`)
// ===========================================================================

// ---------------------------------------------------------------------------
// QF5.2 — the cadence window spans one second.
// kills: NPC_STEP_TICKS changed (e.g. 1, 4, 10) so "walk one tile, pause, repeat"
//        is no longer ~1 s per step at the 200 ms movement tick.
// ---------------------------------------------------------------------------

#[test]
fn qf5_2_npc_step_ticks_span_one_second() {
    let ticks = i64::try_from(NPC_STEP_TICKS).unwrap();
    assert_eq!(
        ticks * STEP_MS,
        1000,
        "NPC_STEP_TICKS ({NPC_STEP_TICKS}) x STEP_MS ({STEP_MS} ms) must span exactly 1000 ms"
    );
}

// ---------------------------------------------------------------------------
// QF5.2 — exactly one due tick per NPC_STEP_TICKS-wide window, spaced exactly
// NPC_STEP_TICKS apart; plus literal known-answer vectors.
// kills: a rule that is due every tick (cadence ignored), never due, due twice
//        per window (`% 5 <= 1`), spacing != NPC_STEP_TICKS (e.g. a hash-based
//        or `tick % 4`), a phase mutant (`% 5 == 1`), `wrapping_sub` / `tick *
//        npc_id` instead of `wrapping_add`, a non-wrapping `+` (panics under
//        overflow-checks for npc_id = u64::MAX), a widened (u128) sum that does
//        not wrap.
// ---------------------------------------------------------------------------

#[test]
fn qf5_2_npc_step_due_exactly_once_per_window() {
    let span: u64 = 200;
    // Bases start at tick 1: for npc_id = u64::MAX, tick 0 (MAX % 5 == 0) and tick
    // 1 (wraps to 0) are BOTH due — the single wrap seam — so a window straddling
    // it is out of scope here and pinned by the explicit vectors below.
    for &base in &[1u64, 8_750_000_000] {
        for &id in &[0u64, 1, 3, 4, 5, 901, u64::MAX] {
            let due: Vec<u64> = (base..base + span)
                .filter(|&t| npc_step_due(id, t))
                .collect();
            for start in base..=(base + span - NPC_STEP_TICKS) {
                let in_window = (start..start + NPC_STEP_TICKS)
                    .filter(|&t| npc_step_due(id, t))
                    .count();
                assert_eq!(
                    in_window, 1,
                    "npc_id={id} window starting at tick {start} must contain exactly one due tick"
                );
            }
            for pair in due.windows(2) {
                assert_eq!(
                    pair[1] - pair[0],
                    NPC_STEP_TICKS,
                    "npc_id={id}: consecutive due ticks {} and {} must be exactly NPC_STEP_TICKS apart",
                    pair[0],
                    pair[1]
                );
            }
            assert_eq!(
                u64::try_from(due.len()).unwrap(),
                span / NPC_STEP_TICKS,
                "npc_id={id}: {span} ticks must hold exactly span/NPC_STEP_TICKS due ticks"
            );
        }
    }

    // Literal known-answer vectors (independent of the formula under test).
    assert!(npc_step_due(3, 2), "3+2=5 is due");
    assert!(!npc_step_due(3, 3), "3+3=6 is not due");
    assert!(npc_step_due(0, 0), "0+0=0 is due");
    assert!(npc_step_due(0, 5), "0+5=5 is due");
    assert!(!npc_step_due(0, 1), "0+1=1 is not due");
    assert!(npc_step_due(901, 4), "901+4=905 is due");
    assert!(!npc_step_due(901, 0), "901+0=901 is not due");
    // 2^64-1 is divisible by 5, so (MAX, 0) is due; (MAX, 1) WRAPS to 0, also due.
    assert!(npc_step_due(u64::MAX, 0), "u64::MAX % 5 == 0 is due");
    assert!(
        npc_step_due(u64::MAX, 1),
        "u64::MAX + 1 wraps to 0 and is due (wrapping add, no panic, no widening)"
    );
}

// ---------------------------------------------------------------------------
// QF5.2 — the phase is seeded by npc_id (NPCs do not all step on one tick).
// kills: a phase that ignores npc_id (`tick % NPC_STEP_TICKS == 0`), which makes
//        every NPC in a zone step on the same tick; a nondeterministic rule.
// ---------------------------------------------------------------------------

#[test]
fn qf5_2_npc_step_due_phase_is_seeded_by_npc_id() {
    // At any fixed tick, of NPC_STEP_TICKS consecutive ids exactly one is due.
    for &tick in &[0u64, 1, 2, 3, 4, 1000, 8_750_000_003] {
        let due_ids: Vec<u64> = (0..NPC_STEP_TICKS)
            .filter(|&id| npc_step_due(id, tick))
            .collect();
        assert_eq!(
            due_ids.len(),
            1,
            "at tick {tick} exactly one of ids 0..NPC_STEP_TICKS is due, got {due_ids:?}"
        );
    }

    // Each id's due tick inside 0..NPC_STEP_TICKS is unique, and the set of those
    // ticks over all ids is pairwise distinct (every phase is used once).
    let mut due_tick_of_id: Vec<u64> = Vec::new();
    for id in 0..NPC_STEP_TICKS {
        let ticks: Vec<u64> = (0..NPC_STEP_TICKS)
            .filter(|&t| npc_step_due(id, t))
            .collect();
        assert_eq!(ticks.len(), 1, "id {id} has exactly one due tick in 0..N");
        // (id + tick) % N == 0  <=>  tick == (N - id % N) % N
        assert_eq!(
            ticks[0],
            (NPC_STEP_TICKS - id % NPC_STEP_TICKS) % NPC_STEP_TICKS,
            "id {id}: phase must be offset by npc_id"
        );
        due_tick_of_id.push(ticks[0]);
    }
    let distinct: HashSet<u64> = due_tick_of_id.iter().copied().collect();
    assert_eq!(
        distinct.len(),
        due_tick_of_id.len(),
        "ids 0..N must cover N distinct phases, got due ticks {due_tick_of_id:?}"
    );
}

// ---------------------------------------------------------------------------
// QF5.1 — `in_talk_range`: inclusive Manhattan distance <= TALK_RANGE (2).
// kills: strict `<` (boundary offsets (0,2)/(2,0)/(1,1) wrongly false), `<= 3`
//        (offsets at distance 3 wrongly true), Chebyshev distance ((2,1)/(1,2)
//        wrongly true), Euclidean/axis-only checks, an asymmetric (non-abs)
//        difference (negative offsets wrongly true/false), and i32 arithmetic
//        that overflows (panic) or wraps at the extremes.
// ---------------------------------------------------------------------------

#[test]
fn qf5_1_in_talk_range_is_inclusive_manhattan_two() {
    let a = pos(10, 10);
    // In range: same tile and every offset with |dx| + |dy| <= 2.
    for &(dx, dy) in &[
        (0, 0),
        (0, 2),
        (2, 0),
        (1, 1),
        (0, 1),
        (1, 0),
        (-2, 0),
        (0, -2),
        (-1, -1),
        (1, -1),
        (-1, 1),
        (-1, 0),
        (0, -1),
    ] {
        let b = pos(a.x + dx, a.y + dy);
        assert!(in_talk_range(a, b), "offset ({dx},{dy}) is within range");
        assert!(
            in_talk_range(b, a),
            "offset ({dx},{dy}) is symmetric (b, a)"
        );
    }
    // Out of range: Manhattan distance >= 3 (including Chebyshev-2 corners).
    for &(dx, dy) in &[
        (0, 3),
        (3, 0),
        (2, 1),
        (1, 2),
        (2, 2),
        (-3, 0),
        (0, -3),
        (-2, -1),
        (-1, -2),
        (2, -1),
        (-1, 2),
        (-2, -2),
        (5, 0),
    ] {
        let b = pos(a.x + dx, a.y + dy);
        assert!(!in_talk_range(a, b), "offset ({dx},{dy}) is out of range");
        assert!(
            !in_talk_range(b, a),
            "offset ({dx},{dy}) is out of range symmetric (b, a)"
        );
    }
    // Negative absolute coordinates behave identically (no abs-of-sum trick).
    assert!(
        in_talk_range(pos(-5, -5), pos(-4, -4)),
        "(-5,-5)~(-4,-4) is distance 2"
    );
    assert!(
        !in_talk_range(pos(-5, -5), pos(-4, -3)),
        "(-5,-5)~(-4,-3) is distance 3"
    );
    // Opposite-sign dx and dy must not cancel (|dx| + |dy|, not |dx + dy|).
    assert!(
        !in_talk_range(pos(0, 0), pos(2, -1)),
        "dx=2, dy=-1 must not cancel to 1"
    );
    // Extreme coordinates: i64 math, no overflow panic, far apart.
    assert!(!in_talk_range(pos(i32::MIN, 0), pos(i32::MAX, 0)));
    assert!(!in_talk_range(pos(i32::MAX, 0), pos(i32::MIN, 0)));
    assert!(!in_talk_range(
        pos(i32::MIN, i32::MIN),
        pos(i32::MAX, i32::MAX)
    ));
    // Adjacent at the extreme edge is still in range (no spurious wrap).
    assert!(in_talk_range(pos(i32::MAX, 0), pos(i32::MAX - 1, 0)));
    assert!(in_talk_range(pos(i32::MIN, 0), pos(i32::MIN + 2, 0)));
}

// ===========================================================================
// NPCs do not wade: `npc_decide` never answers a step onto shallow water,
// though a player may walk there.
// ===========================================================================

use crate::types::TileKind;
use crate::world::TileMap;

const WADE_DIRS: [Direction; 4] = [
    Direction::North,
    Direction::South,
    Direction::East,
    Direction::West,
];

/// 9x9, walls around, home (4,4); shallow water at (3,3) (4,3) (5,5), all inside
/// the radius-3 disc, (4,3) next to home.
const POND_ROWS: [&str; 9] = [
    "#########",
    "#.......#",
    "#.......#",
    "#..ww...#",
    "#.......#",
    "#....w..#",
    "#.......#",
    "#.......#",
    "#########",
];
/// `POND_ROWS` with floor where the water stands.
const DRY_ROWS: [&str; 9] = [
    "#########",
    "#.......#",
    "#.......#",
    "#.......#",
    "#.......#",
    "#.......#",
    "#.......#",
    "#.......#",
    "#########",
];
const POND_HOME: TilePos = TilePos { x: 4, y: 4 };
const POND_RADIUS: u8 = 3;
const POND_WATER: [(i32, i32); 3] = [(3, 3), (4, 3), (5, 5)];

fn npc_map(rows: &[&str]) -> TileMap {
    TileMap::from_rows(0, rows).expect("npc fixture art is valid")
}

fn is_shallow(map: &TileMap, p: TilePos) -> bool {
    map.terrain_at(p) == Some(TileKind::ShallowWater)
}

/// An idle character on `p`, facing South.
fn idle_at(p: TilePos) -> CharacterState {
    CharacterState {
        pos: p,
        facing: Direction::South,
        action: ActionState::Idle,
        move_started_at: Millis(0),
    }
}

/// The walk rule lands a step onto every shallow tile from its floor neighbour,
/// so whatever keeps an NPC off one is `npc_decide`.
fn assert_the_walk_rule_wades(map: &TileMap, water: &[(i32, i32)]) {
    for &(x, y) in water {
        let w = pos(x, y);
        assert!(is_shallow(map, w), "fixture: ({x},{y}) is shallow water");
        let landed = WADE_DIRS.iter().any(|&d| {
            let from = w.step(d);
            let back = match d {
                Direction::North => Direction::South,
                Direction::South => Direction::North,
                Direction::East => Direction::West,
                Direction::West => Direction::East,
            };
            map.is_walkable(from)
                && !is_shallow(map, from)
                && apply_move(&idle_at(from), MoveInput::Step(back), map, Millis(0)).pos == w
        });
        assert!(
            landed,
            "a step from land lands on the shallow tile ({x},{y})"
        );
    }
}

/// Drive NPC `npc_id` from `start` for `ticks` ticks the way the server does
/// (decide, then `apply_move` on `Some`), calling `visit` with the state before
/// each tick's decision and after the last one.
fn drive_npc(
    map: &TileMap,
    start: TilePos,
    home: TilePos,
    radius: u8,
    npc_id: u64,
    ticks: u64,
    mut visit: impl FnMut(&CharacterState, u64),
) {
    let mut state = idle_at(start);
    for tick in 0..ticks {
        visit(&state, tick);
        if let Some(d) = npc_decide(state.pos, home, radius, state.facing, npc_id, tick, map) {
            state = apply_move(&state, MoveInput::Step(d), map, Millis(0));
        }
    }
    visit(&state, ticks);
}

/// The disc tiles of `home` within `radius` that are walkable and not shallow.
fn dry_disc(map: &TileMap, home: TilePos, radius: u8) -> HashSet<TilePos> {
    let r = i32::from(radius);
    let mut tiles = HashSet::new();
    for dx in -r..=r {
        for dy in -r..=r {
            let p = pos(home.x + dx, home.y + dy);
            if dx.abs() + dy.abs() <= r && map.is_walkable(p) && !is_shallow(map, p) {
                tiles.insert(p);
            }
        }
    }
    tiles
}

/// Over 20 ids x 2,000 ticks the wandering NPC never stands on shallow water, and
/// at every visited tile no facing gets an answer that targets one.
/// kills: the wander legal set built from walkability alone; a filter that asks
/// the tile the NPC stands on instead of the target.
#[test]
fn an_npc_never_wanders_onto_shallow_water_wr261204u_3() {
    let map = npc_map(&POND_ROWS);
    assert_the_walk_rule_wades(&map, &POND_WATER);
    for npc_id in 1u64..=20 {
        drive_npc(
            &map,
            POND_HOME,
            POND_HOME,
            POND_RADIUS,
            npc_id,
            2_000,
            |s, tick| {
                assert!(
                    !is_shallow(&map, s.pos),
                    "npc {npc_id} on water {:?} at tick {tick}",
                    s.pos
                );
                for facing in WADE_DIRS {
                    if let Some(d) =
                        npc_decide(s.pos, POND_HOME, POND_RADIUS, facing, npc_id, tick, &map)
                    {
                        assert!(
                        !is_shallow(&map, s.pos.step(d)),
                        "npc {npc_id} at {:?} facing {facing:?} tick {tick} answers {d:?} onto water",
                        s.pos
                    );
                    }
                }
            },
        );
    }
}

/// With floor where the water stood, the same ids and ticks stand on every one of
/// those tiles; on the water map the NPC still reaches every dry tile of its disc.
/// kills: an NPC that never moves (the water walk would pass vacuously); a filter
/// that freezes the NPC or bars more than the water.
#[test]
fn the_same_walk_over_floor_reaches_the_tiles_water_held_wr261204u_3() {
    let dry = npc_map(&DRY_ROWS);
    let wet = npc_map(&POND_ROWS);
    assert_the_walk_rule_wades(&wet, &POND_WATER);
    let mut dry_seen: HashSet<TilePos> = HashSet::new();
    let mut wet_seen: HashSet<TilePos> = HashSet::new();
    for npc_id in 1u64..=20 {
        drive_npc(
            &dry,
            POND_HOME,
            POND_HOME,
            POND_RADIUS,
            npc_id,
            2_000,
            |s, _| {
                dry_seen.insert(s.pos);
            },
        );
        drive_npc(
            &wet,
            POND_HOME,
            POND_HOME,
            POND_RADIUS,
            npc_id,
            2_000,
            |s, _| {
                wet_seen.insert(s.pos);
            },
        );
    }
    for (x, y) in POND_WATER {
        assert!(
            dry_seen.contains(&pos(x, y)),
            "the floor walk stands on ({x},{y})"
        );
        assert!(
            !wet_seen.contains(&pos(x, y)),
            "the water walk never stands on ({x},{y})"
        );
    }
    let dry_disc_tiles = dry_disc(&wet, POND_HOME, POND_RADIUS);
    assert_eq!(
        dry_disc_tiles.len(),
        22,
        "fixture: 25 disc tiles less 3 of water"
    );
    assert_eq!(
        wet_seen, dry_disc_tiles,
        "the water walk reaches every dry disc tile"
    );
}

/// Facing a shallow neighbour inside the radius, the NPC never continues into it
/// over 5,000 (id, tick) pairs; with floor there it continues on most pairs.
/// kills: the continue branch asking walkability alone; a filter on the re-pick only.
#[test]
fn an_npc_facing_shallow_water_does_not_continue_into_it_wr261204u_3() {
    let wet = npc_map(&POND_ROWS);
    let dry = npc_map(&DRY_ROWS);
    assert_the_walk_rule_wades(&wet, &[(4, 3)]);
    let mut continued_on_floor = 0u32;
    for npc_id in 1u64..=50 {
        for tick in 0u64..100 {
            let wet_answer = npc_decide(
                POND_HOME,
                POND_HOME,
                POND_RADIUS,
                Direction::North,
                npc_id,
                tick,
                &wet,
            );
            assert_ne!(
                wet_answer,
                Some(Direction::North),
                "npc {npc_id} tick {tick} continues into the water (4,3)"
            );
            if npc_decide(
                POND_HOME,
                POND_HOME,
                POND_RADIUS,
                Direction::North,
                npc_id,
                tick,
                &dry,
            ) == Some(Direction::North)
            {
                continued_on_floor += 1;
            }
        }
    }
    assert!(
        continued_on_floor > 2_500,
        "control: with floor at (4,3) most pairs continue North, got {continued_on_floor}"
    );
}

/// Every neighbour shallow water or wall: `None` for every id, tick and facing;
/// with one neighbour turned to floor some tick answers toward it, and only it.
/// kills: a boxed-in NPC stepping into water; a legal set that drops the floor too.
#[test]
fn an_npc_boxed_in_by_shallow_water_and_walls_stays_wr261204u_3() {
    let boxed = npc_map(&["#####", "#.w.#", "#w.##", "#.w.#", "#####"]);
    let open = npc_map(&["#####", "#.w.#", "#w.##", "#...#", "#####"]);
    let home = pos(2, 2);
    assert_the_walk_rule_wades(&boxed, &[(2, 1), (1, 2), (2, 3)]);
    let mut south = 0u32;
    for npc_id in 1u64..=20 {
        for tick in 0u64..100 {
            for facing in WADE_DIRS {
                let answer = npc_decide(home, home, 3, facing, npc_id, tick, &boxed);
                assert_eq!(
                    answer, None,
                    "boxed npc {npc_id} tick {tick} facing {facing:?}"
                );
                match npc_decide(home, home, 3, facing, npc_id, tick, &open) {
                    Some(Direction::South) => south += 1,
                    None => {}
                    other => panic!("control: only South is open, got {other:?}"),
                }
            }
        }
    }
    assert!(
        south > 0,
        "control: the floor neighbour (2,3) is answered on some tick"
    );
}

/// Outside the radius with the toward-home tile shallow water: `None` every tick
/// and the NPC never wades over 500 driven ticks; floor there or a wall there
/// answers the toward-home direction every tick.
/// kills: homing stepping into water; homing filtered against walls too (stalls).
#[test]
fn a_homing_npc_does_not_step_onto_shallow_water_wr261204u_3() {
    let wet = npc_map(&["#######", "#..w..#", "#######"]);
    let dry = npc_map(&["#######", "#.....#", "#######"]);
    let walled = npc_map(&["#######", "#..#..#", "#######"]);
    let (home, current, radius) = (pos(1, 1), pos(4, 1), 1u8);
    assert_the_walk_rule_wades(&wet, &[(3, 1)]);
    for npc_id in 1u64..=10 {
        for tick in 0u64..50 {
            for facing in WADE_DIRS {
                assert_eq!(
                    npc_decide(current, home, radius, facing, npc_id, tick, &wet),
                    None,
                    "homing onto water (3,1): npc {npc_id} tick {tick} facing {facing:?}"
                );
                assert_eq!(
                    npc_decide(current, home, radius, facing, npc_id, tick, &dry),
                    Some(Direction::West),
                    "control: homing over floor"
                );
                assert_eq!(
                    npc_decide(current, home, radius, facing, npc_id, tick, &walled),
                    Some(Direction::West),
                    "control: homing toward a wall still answers"
                );
            }
        }
    }
    drive_npc(&wet, current, home, radius, 3, 500, |s, tick| {
        assert!(
            !is_shallow(&wet, s.pos),
            "homing npc on water at tick {tick}"
        );
    });
    let mut reached_home = false;
    drive_npc(&dry, current, home, radius, 3, 500, |s, _| {
        reached_home |= s.pos == pos(2, 1);
    });
    assert!(
        reached_home,
        "control: over floor the homing NPC walks back into its disc"
    );
}

/// Tall grass, path and sand are floor to the rule: homing toward one answers the
/// toward-home direction, every wander answer over the disc equals the all-floor
/// map's, and the walk stands on each such tile; the water map's answers differ.
/// kills: homing answering `None` unless the tile is floor or a wall, or on tall
/// grass, sand or path; a wander legal set that refuses an encounter-kind or
/// non-floor tile.
#[test]
fn shallow_water_is_the_only_walkable_class_an_npc_keeps_off_wr261204u_3() {
    let classes: [(&str, TileKind); 3] = [
        ("~", TileKind::TallGrass),
        ("=", TileKind::Path),
        (":", TileKind::Sand),
    ];
    let dry = npc_map(&DRY_ROWS);
    let mut disc: Vec<TilePos> = Vec::new();
    for x in 1..=7 {
        for y in 1..=7 {
            let p = pos(x, y);
            if (x - 4i32).abs() + (y - 4i32).abs() <= 3 {
                disc.push(p);
            }
        }
    }
    assert_eq!(disc.len(), 25, "fixture: the radius-3 disc has 25 tiles");
    for (glyph, kind) in classes {
        // Homing: (4,1) toward home (1,1) over the class tile (3,1).
        let mid = format!("#..{glyph}..#");
        let homing_map = npc_map(&["#######", mid.as_str(), "#######"]);
        assert!(
            homing_map.terrain_at(pos(3, 1)) == Some(kind),
            "fixture: (3,1) is {glyph}"
        );
        for npc_id in 1u64..=10 {
            for tick in 0u64..50 {
                for facing in WADE_DIRS {
                    assert_eq!(
                        npc_decide(pos(4, 1), pos(1, 1), 1, facing, npc_id, tick, &homing_map),
                        Some(Direction::West),
                        "homing over {glyph}: npc {npc_id} tick {tick} facing {facing:?}"
                    );
                }
            }
        }
        // Wander: the class pond answers exactly as the all-floor map.
        let rows: Vec<String> = POND_ROWS.iter().map(|r| r.replace('w', glyph)).collect();
        let row_refs: Vec<&str> = rows.iter().map(String::as_str).collect();
        let class_map = npc_map(&row_refs);
        for (x, y) in POND_WATER {
            assert!(
                class_map.terrain_at(pos(x, y)) == Some(kind) && class_map.is_walkable(pos(x, y)),
                "fixture: ({x},{y}) is walkable {glyph}"
            );
        }
        for &p in &disc {
            for facing in WADE_DIRS {
                for npc_id in 1u64..=20 {
                    for tick in 0u64..20 {
                        assert_eq!(
                            npc_decide(p, POND_HOME, POND_RADIUS, facing, npc_id, tick, &class_map),
                            npc_decide(p, POND_HOME, POND_RADIUS, facing, npc_id, tick, &dry),
                            "{glyph} at {p:?} facing {facing:?} npc {npc_id} tick {tick}"
                        );
                    }
                }
            }
        }
        let mut seen: HashSet<TilePos> = HashSet::new();
        for npc_id in 1u64..=20 {
            drive_npc(
                &class_map,
                POND_HOME,
                POND_HOME,
                POND_RADIUS,
                npc_id,
                2_000,
                |s, _| {
                    seen.insert(s.pos);
                },
            );
        }
        for (x, y) in POND_WATER {
            assert!(
                seen.contains(&pos(x, y)),
                "the walk stands on the {glyph} tile ({x},{y})"
            );
        }
    }
    // Control: the same comparison on the water map differs somewhere.
    let wet = npc_map(&POND_ROWS);
    assert_the_walk_rule_wades(&wet, &POND_WATER);
    let mut differing = 0u32;
    for &p in &disc {
        for facing in WADE_DIRS {
            for npc_id in 1u64..=20 {
                for tick in 0u64..20 {
                    if npc_decide(p, POND_HOME, POND_RADIUS, facing, npc_id, tick, &wet)
                        != npc_decide(p, POND_HOME, POND_RADIUS, facing, npc_id, tick, &dry)
                    {
                        differing += 1;
                    }
                }
            }
        }
    }
    assert!(
        differing > 0,
        "control: the water map's answers differ from the floor map's"
    );
}

/// Every shipped NPC's spawn and home tile is walkable and not shallow water, and
/// 2,000 driven ticks from its spawn never put it on shallow water.
/// kills: content seeding an NPC in water, where the wander rule cannot keep it out.
#[test]
fn no_shipped_npc_starts_or_homes_on_shallow_water_wr261204u_3() {
    let maps = crate::content::load_zone_maps().expect("zone maps load");
    let zone_0_map = crate::world::map_for(0, &maps).expect("zone 0 map");
    assert_the_walk_rule_wades(&zone_0_map, &[(4, 12)]);
    let npcs = crate::content::load_npc_defs().expect("npc defs load");
    assert!(npcs.len() >= 2, "shipped NPC rows: {}", npcs.len());
    for npc in &npcs {
        let map = crate::world::map_for(npc.zone_id, &maps).expect("the NPC's zone has a map");
        let spawn = pos(npc.spawn_x, npc.spawn_y);
        let home = pos(npc.home_x, npc.home_y);
        for (what, p) in [("spawn", spawn), ("home", home)] {
            assert!(
                map.is_walkable(p),
                "{} {what} {p:?} is walkable",
                npc.npc_id
            );
            assert!(
                !is_shallow(&map, p),
                "{} {what} {p:?} is not shallow water",
                npc.npc_id
            );
        }
        drive_npc(
            &map,
            spawn,
            home,
            npc.wander_radius,
            u64::from(npc.id),
            2_000,
            |s, tick| {
                assert!(
                    !is_shallow(&map, s.pos),
                    "{} on shallow water {:?} at tick {tick}",
                    npc.npc_id,
                    s.pos
                );
            },
        );
    }
}

// ===========================================================================
// The NPC slot rule: an NPC's latest move holds its slot for STEP_MS (200 ms)
// from the move's start; `npc_slot_free` is true once that slot has ended, or when
// the slot ends more than 750 ms after `now` (no clock reading `now` dated it).
// ===========================================================================

use crate::npc::rules::npc_slot_free;

/// A move that started at `start` frees its slot exactly 200 ms later, not a millisecond sooner.
/// kills: `>` for `>=` (200 ms wrongly held); a bound other than 200 (199 ms free, or 200 ms
/// held); the two arguments swapped; a rule that ignores `now` or always answers one way.
#[test]
fn npc_slot_free_opens_exactly_200_ms_after_the_move_started_wr261204_z2() {
    let start = 1_750_000_000_037i64;
    assert!(
        !npc_slot_free(Millis(start), Millis(start)),
        "the move's own instant: its slot is held"
    );
    assert!(
        !npc_slot_free(Millis(start), Millis(start + 199)),
        "199 ms after the start: its slot is held"
    );
    assert!(
        npc_slot_free(Millis(start), Millis(start + 200)),
        "200 ms after the start: its slot has ended"
    );
    assert!(
        npc_slot_free(Millis(start), Millis(start + 201)),
        "201 ms after the start: its slot has ended"
    );
    assert!(
        npc_slot_free(Millis(start), Millis(start + 1000)),
        "a second after the start: its slot has ended"
    );
}

/// A row whose move started at 0 is free at any real tick time, and from 200 ms on.
/// kills: a start of 0 read as "a slot that never ends"; `>` for `>=`; a bound other than 200.
#[test]
fn npc_slot_free_is_true_for_a_row_whose_move_started_at_zero_wr261204_z2() {
    assert!(
        npc_slot_free(Millis(0), Millis(1_750_000_000_037)),
        "a real tick time"
    );
    assert!(npc_slot_free(Millis(0), Millis(200)), "exactly 200 ms");
    assert!(!npc_slot_free(Millis(0), Millis(199)), "199 ms");
}

/// A move that starts at most 550 ms after `now` holds its slot: its slot ends at most 750 ms
/// after `now`, so a clock reading `now` could have dated it.
/// kills: a rule that frees every slot starting after `now`; a lead bound below 550 ms (or a
/// lead measured from the move's start instead of its slot's end); `>=` for `>` on the lead.
#[test]
fn npc_slot_free_holds_a_slot_starting_at_most_550_ms_ahead_wr261204_z2() {
    let start = 1_750_000_000_037i64;
    for ahead in [1i64, 199, 200, 201, 549, 550] {
        assert!(
            !npc_slot_free(Millis(start), Millis(start - ahead)),
            "now {ahead} ms before the move's start: its slot is held"
        );
    }
}

/// A move that starts more than 550 ms after `now` was not dated by a clock reading `now`:
/// it holds nothing, however far ahead it starts.
/// kills: a rule that holds a slot for any stamp in the future (an NPC frozen while the clock
/// runs behind its stamp); a lead bound above 550 ms; an absolute difference; a wrapping
/// subtraction.
#[test]
fn npc_slot_free_ignores_a_move_starting_more_than_550_ms_ahead_wr261204_z2() {
    let start = 1_750_000_000_037i64;
    for ahead in [551i64, 552, 1000, 3_600_000, 86_400_000, start] {
        assert!(
            npc_slot_free(Millis(start), Millis(start - ahead)),
            "now {ahead} ms before the move's start: the stamp holds nothing"
        );
    }
}

/// Pairs at the ends of `i64` answer by the rule and never panic.
/// kills: a plain `+` or `-` (an overflow panic under debug assertions); a wrapping `+` or `-`
/// (the wrong answer once a sum leaves `i64`).
#[test]
fn npc_slot_free_answers_by_the_rule_at_the_i64_extremes_wr261204_z2() {
    assert!(npc_slot_free(Millis(i64::MIN), Millis(i64::MAX)));
    assert!(npc_slot_free(Millis(-1), Millis(i64::MAX)));
    assert!(npc_slot_free(Millis(i64::MAX - 200), Millis(i64::MAX)));
    // A start far ahead of `now` holds nothing.
    assert!(npc_slot_free(Millis(i64::MAX), Millis(i64::MIN)));
    assert!(npc_slot_free(Millis(i64::MAX), Millis(-1)));
    assert!(npc_slot_free(Millis(1), Millis(i64::MIN)));
    // The slot and lead bounds at the low end.
    assert!(!npc_slot_free(Millis(i64::MIN), Millis(i64::MIN)));
    assert!(!npc_slot_free(Millis(i64::MIN), Millis(i64::MIN + 199)));
    assert!(npc_slot_free(Millis(i64::MIN), Millis(i64::MIN + 200)));
    assert!(!npc_slot_free(Millis(i64::MIN + 550), Millis(i64::MIN)));
    assert!(npc_slot_free(Millis(i64::MIN + 551), Millis(i64::MIN)));
    // The slot and lead bounds near the high end, below any saturation.
    let high = i64::MAX - 1_000;
    assert!(!npc_slot_free(Millis(high), Millis(high + 199)));
    assert!(npc_slot_free(Millis(high), Millis(high + 200)));
    assert!(!npc_slot_free(Millis(high), Millis(high - 550)));
    assert!(npc_slot_free(Millis(high), Millis(high - 551)));
}

/// The rule from its definition, in `i128`: the slot ends 200 ms after `last` and the lead
/// bound is 750 ms after `now`, each capped at `i64::MAX`; free once `now` reaches the end, or
/// when the end lies beyond the lead bound.
fn slot_free_oracle(last: i64, now: i64) -> bool {
    let cap = i128::from(i64::MAX);
    let end = (i128::from(last) + 200).min(cap);
    let lead = (i128::from(now) + 750).min(cap);
    i128::from(now) >= end || end > lead
}

proptest! {
    /// For any pair of times the rule matches its definition.
    /// kills: arithmetic that wraps or panics anywhere in `i64`; a slot bound other than 200; a
    /// lead bound other than 750 from `now`; a rule that holds a slot for any future stamp.
    #[test]
    fn npc_slot_free_matches_the_rule_for_any_pair_wr261204_z2(
        last in any::<i64>(),
        now in any::<i64>(),
    ) {
        prop_assert_eq!(
            npc_slot_free(Millis(last), Millis(now)),
            slot_free_oracle(last, now),
            "last={} now={}",
            last,
            now
        );
    }

    /// Near the slot's end and the lead bound the rule is held exactly for offsets -550..200.
    /// kills: `>` for `>=` at the slot's end; `>=` for `>` at the lead bound; either bound off by
    /// a few milliseconds.
    #[test]
    fn npc_slot_free_matches_the_rule_near_the_slot_end_and_lead_bound_wr261204_z2(
        last in (i64::MIN / 2)..(i64::MAX / 2),
        offset in -1_000i64..1_000,
    ) {
        let now = last + offset;
        prop_assert_eq!(
            npc_slot_free(Millis(last), Millis(now)),
            !(-550..STEP_MS).contains(&offset),
            "last={} offset={}",
            last,
            offset
        );
    }
}
