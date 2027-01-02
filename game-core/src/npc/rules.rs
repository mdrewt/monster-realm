//! NPC wander decision rules — pure & deterministic.
//!
//! `npc_decide` (asked only on `npc_step_due` ticks) mixes explicit `npc_id` and
//! `tick` with a non-commutative hash (RT-NPC-01 fix) so that two NPCs with the
//! same `npc_id + tick` sum produce different outputs. In addition,
//! the WANDER branch chooses only LEGAL steps (walkable, off shallow water, inside the radius),
//! so it never picks a wall; HOMING answers its heading unless it leads into shallow water.

use crate::types::{Direction, Millis, TileKind, TilePos};

/// Non-commutative salt for NPC wander decisions.
const NPC_DECIDE_SALT: u64 = 0xDEAD_BEEF_CAFE_1234;

/// Two-input, non-commutative hash for NPC wander.
///
/// RT-NPC-01 fix: `npc_id` is multiplied by a large odd constant *before*
/// adding `tick`, so `npc_hash(a, b) != npc_hash(b, a)` for a != b.
/// Downstream splitmix64 avalanche ensures high-quality output bits.
fn npc_hash(npc_id: u64, tick: u64) -> u64 {
    // Non-commutative: npc_id is multiplied first, then tick is added.
    // npc_id.wrapping_mul(K) + tick  !=  tick.wrapping_mul(K) + npc_id  (K != 1)
    let z = npc_id
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        .wrapping_add(tick)
        .wrapping_add(NPC_DECIDE_SALT);
    // splitmix64 finalization avalanche
    let z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    let z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// Manhattan (L1) distance between two tile positions.
///
/// Uses `i64` arithmetic to avoid overflow when coordinates span the full
/// `i32` range (proptest generates extreme values; `i32::MAX - i32::MIN`
/// overflows `i32` but fits `i64`).
pub(crate) fn manhattan_distance(a: TilePos, b: TilePos) -> i64 {
    let dx = (i64::from(a.x) - i64::from(b.x)).abs();
    let dy = (i64::from(a.y) - i64::from(b.y)).abs();
    dx + dy
}

/// Deterministic toward-home direction using dominant axis, X-axis tiebreak.
///
/// If `|dx| >= |dy|`, move along X (X wins on tie); otherwise move along Y.
/// Uses `i64` arithmetic to avoid overflow on extreme coordinates.
fn toward_home(current: TilePos, home: TilePos) -> Direction {
    let dx = i64::from(home.x) - i64::from(current.x);
    let dy = i64::from(home.y) - i64::from(current.y);

    if dx.abs() >= dy.abs() {
        // X-axis dominant (or tied — X wins)
        if dx > 0 {
            Direction::East
        } else {
            Direction::West
        }
    } else {
        // Y-axis dominant
        // Screen coords: North = decreasing y, South = increasing y
        if dy > 0 {
            Direction::South
        } else {
            Direction::North
        }
    }
}

/// Seeded NPC wander decision — collision- and radius-aware.
///
/// Returns `None` (stay) or `Some(direction)` to move.
///
/// # Logic
/// 1. `dist = manhattan_distance(current, home)`.
/// 2. **Homing** — if `dist > wander_radius` → `Some(toward_home(current, home))`:
///    every call, no hash, no stay roll. A wall in that direction is answered all
///    the same, and `apply_move` turns the NPC to face it and no-ops the step. The
///    one exception is shallow water, which `apply_move` would walk onto: when the
///    toward-home tile is shallow water the answer is `None`, and the NPC stays
///    where it stands, without turning, for as long as that tile is in the way.
/// 3. Else if `wander_radius == 0` → `None` (pinned to home).
/// 4. **Wander** — `h = npc_hash(npc_id, tick)` (raw `tick`, unchanged salt and
///    splitmix64 avalanche); `h % 5 == 0` → stay (`None`), the 1-in-5 rate.
/// 5. Build `L`, the LEGAL directions, iterating [`DIRECTION_ORDER`] (the
///    `Direction` declaration order): `d` is legal iff `current.step(d)` is
///    walkable on `map`, is not shallow water (an NPC does not wade) AND stays
///    within `wander_radius` of `home`.
///    `L` empty (boxed in) → `None`.
/// 6. **Continue** — if `facing` is in `L` AND the voluntary re-roll does not
///    fire (`(h >> 33) % NPC_CONTINUE_REROLL != 0`) → `Some(facing)`, continuing
///    the current heading. This is what lengthens runs and cuts immediate
///    reversals.
/// 7. **Re-pick** — otherwise (`facing` illegal, or the 1-in-
///    [`NPC_CONTINUE_REROLL`] voluntary re-roll fired) →
///    `Some(L[((h >> 1) as usize) % L.len()])`.
///
/// The voluntary re-roll is NOT optional polish: "continue whenever legal" with
/// no re-roll is an *absorbing state* — once `facing` is East or West at the
/// shipped config it can never change, so the NPC reaches only 5 of its 8 legal
/// tiles and degenerates into an E↔W metronome.
///
/// The three hash slices are disjoint on purpose — `h % 5` (stay), `h >> 33`
/// (re-roll) and `h >> 1` (pick) — so the three decisions do not correlate.
#[must_use]
pub fn npc_decide(
    current: TilePos,
    home: TilePos,
    wander_radius: u8,
    facing: Direction,
    npc_id: u64,
    tick: u64,
    map: &crate::world::TileMap,
) -> Option<Direction> {
    let dist = manhattan_distance(current, home);

    if dist > i64::from(wander_radius) {
        // Outside radius → deterministic toward-home (no hash, no stay roll); only
        // shallow water in that direction holds the NPC where it stands.
        let dir = toward_home(current, home);
        return (!is_shallow_water(map, current.step(dir))).then_some(dir);
    }
    // Special case: radius=0 means "pinned to home" — always stay when AT home.
    if wander_radius == 0 {
        return None;
    }
    let h = npc_hash(npc_id, tick);
    if h.is_multiple_of(5) {
        // 1-in-5 stay probability
        return None;
    }
    // Legal set L: walkable, not shallow water AND still inside the wander radius. Fixed-size
    // buffer sized off DIRECTION_ORDER (the set it is filled from, so the two
    // cannot drift) — no allocation in a pure rule.
    let mut legal = [Direction::North; DIRECTION_ORDER.len()];
    let mut n = 0usize;
    for d in DIRECTION_ORDER {
        let next = current.step(d);
        if map.is_walkable(next)
            && !is_shallow_water(map, next)
            && manhattan_distance(next, home) <= i64::from(wander_radius)
        {
            legal[n] = d;
            n += 1;
        }
    }
    let legal = &legal[..n];
    if legal.is_empty() {
        // Boxed in: every neighbour is a wall, shallow water or outside the radius.
        return None;
    }
    // Continue the current heading while it stays legal — but voluntarily
    // re-roll 1 decision in NPC_CONTINUE_REROLL, otherwise "continue while
    // legal" is an absorbing state. The `h >> 33` slice is
    // independent of both the stay roll (`h % 5`) and the pick (`h >> 1`).
    if legal.contains(&facing) && !(h >> 33).is_multiple_of(NPC_CONTINUE_REROLL) {
        return Some(facing);
    }
    Some(legal[((h >> 1) as usize) % legal.len()])
}

/// Whether `p` is shallow water: the one walkable class an NPC keeps off.
pub(crate) fn is_shallow_water(map: &crate::world::TileMap, p: TilePos) -> bool {
    map.terrain_at(p) == Some(TileKind::ShallowWater)
}

/// Compass directions in `Direction` declaration order — the stable iteration
/// order the legal set `L` is built in, so `L`'s indices are deterministic.
///
/// Declared strictly BELOW `npc_decide` on purpose: `.cargo/mutants.toml`
/// line-pins `npc/rules.rs:61:15` (the `if dy > 0 {` inside `toward_home`), so
/// nothing may be inserted above that line.
pub(crate) const DIRECTION_ORDER: [Direction; 4] = [
    Direction::North,
    Direction::South,
    Direction::East,
    Direction::West,
];

/// Voluntary re-roll rate for the continue-facing branch: 1 decision in 6
/// re-picks even though the current `facing` is still legal.
///
/// A FEEL constant K=4 →
/// 25.9 % immediate reversals / 1.68 mean run, **K=6 → 24.1 % / 1.84**, K=8 →
/// 23.2 % / 1.96, K=16 → 21.8 % / 2.16. Larger K buys longer runs but trends
/// back toward a degenerate pendulum; K=0 is the absorbing bug. It is COUPLED to
/// `wander_radius` (fitted at the shipped radius 2, sanity-checked at 5) — if
/// content ships a much larger radius or a much more open map, re-run the sweep.
///
/// Declared strictly BELOW `npc_decide` for the same reason as
/// [`DIRECTION_ORDER`]: nothing may be inserted above the `npc/rules.rs:61:15`
/// line-pin in `.cargo/mutants.toml`.
const NPC_CONTINUE_REROLL: u64 = 6;

/// Wander cadence (QF5.2): an NPC takes at most one step every `NPC_STEP_TICKS`
/// movement ticks — 5 × `STEP_MS` (200 ms) = one tile per second, walk then pause.
/// Combined with `npc_decide`'s 1-in-5 stay roll that is ~0.8 steps/s.
pub const NPC_STEP_TICKS: u64 = 5;

/// True on the movement ticks where NPC `npc_id` may take its wander step.
///
/// Exactly one tick in every window of [`NPC_STEP_TICKS`] consecutive ticks is
/// due. The phase is offset by `npc_id` so a zone's NPCs do not all step on the
/// same tick. Gates the whole decision, homing included: the server consults
/// [`npc_decide`] only on a due tick.
///
/// Declared BELOW `npc_decide` for the same reason as [`DIRECTION_ORDER`].
#[must_use]
pub fn npc_step_due(npc_id: u64, tick: u64) -> bool {
    tick.wrapping_add(npc_id).is_multiple_of(NPC_STEP_TICKS)
}

/// True when an NPC whose latest move started at `last_move_started` may start another at
/// `now`: that move's slot (a step's, [`STEP_MS`](crate::world::STEP_MS)) has ended, or it ends
/// later than `now + MAX_SLOT_LEAD_MS` and so was not dated by a clock that reads `now` (the
/// rule [`next_slot`](crate::world::next_slot) applies to a player's previous slot). The
/// server steps an NPC only then, so two movement ticks that share one value of the tick
/// counter cannot give it two overlapping slots.
#[must_use]
pub fn npc_slot_free(last_move_started: Millis, now: Millis) -> bool {
    let end = last_move_started.0.saturating_add(crate::world::STEP_MS);
    now.0 >= end || end > now.0.saturating_add(crate::world::MAX_SLOT_LEAD_MS)
}

/// True when `a` and `b` are within [`TALK_RANGE`](super::TALK_RANGE) tiles
/// (Manhattan, inclusive) — the talk proximity rule. The server uses it to treat a
/// conversation as live (QF5.1) only while its owner stays in range of the NPC.
#[must_use]
pub fn in_talk_range(a: TilePos, b: TilePos) -> bool {
    manhattan_distance(a, b) <= super::TALK_RANGE
}

// ===========================================================================
// in-file tests for the PRIVATE `toward_home` fn.
//
// `toward_home` is module-private, so the sibling `m12a_gating_tests` module
// cannot call it directly. `npc_decide` never routes `current == home` to
// `toward_home` (distance 0 <= any radius → wander path), so an npc_decide-shaped
// test CANNOT reach the `dx == 0` case. This in-file `mod tests { use super::*;
// }` is the only seam that kills it.
// ===========================================================================
#[cfg(test)]
mod tests {
    use super::*;

    /// kills: game-core/src/npc/rules.rs:53:15: replace > with >= in toward_home
    ///
    /// `toward_home(home, home)` has dx == 0 and dy == 0. `|dx| >= |dy|` (0 >= 0)
    /// takes the X branch; the real `dx > 0` is false → West. The `>`→`>=` flip
    /// makes `0 >= 0` true → East. Pinning West kills the flip.
    ///
    /// (Sibling 61:15 on the Y branch is provably equivalent — the Y branch
    /// requires |dx| < |dy| → dy != 0, so `dy > 0` and `dy >= 0` are
    /// indistinguishable — and is excluded via .cargo/mutants.toml, not tested.)
    #[test]
    fn toward_home_at_home_returns_west() {
        let home = TilePos { x: 5, y: 5 };
        assert_eq!(
            toward_home(home, home),
            Direction::West,
            "toward_home(home, home): dx==0 takes the X branch, `dx > 0` is false → \
             West. A `>`→`>=` flip (0 >= 0 true) would wrongly return East."
        );
    }

    /// Scans (npc_id, tick) within-radius inputs to verify that both North (arm 0,
    /// `(h >> 1) % 4 == 0`) and East (arm 2, `(h >> 1) % 4 == 2`) are reachable
    /// npc_decide outputs.
    ///
    /// If arm 0 is deleted, hash%4==0 falls to `_` → West; North never appears in
    /// the scan and `assert!(saw_north)` fails. If arm 2 is deleted, East falls to
    /// `_` → West; `assert!(saw_east)` fails.
    ///
    /// Setup: home == current (dist=0 ≤ wander_radius=10) → wander path, not
    /// toward-home. wander_radius != 0 → not pinned-stay → we reach the hash+pick.
    ///
    /// kills: an impl that always returns `L[0]` regardless of the hash (or one
    /// that indexes with `(h >> 1) % 4` against the real, shorter `L`, which can
    /// panic or silently alias two legal directions to the same output).
    #[test]
    fn npc_decide_arms_north_and_east_are_reachable() {
        let map = crate::world::zone_0();
        let home = TilePos { x: 5, y: 5 };
        let wander_radius = 10u8;
        let facing = Direction::South; // illegal at home -> forces the hash-pick branch
        let mut saw_north = false;
        let mut saw_east = false;
        'outer: for npc_id in 1u64..=100 {
            for tick in 0u64..=100 {
                match npc_decide(home, home, wander_radius, facing, npc_id, tick, &map) {
                    Some(Direction::North) => saw_north = true,
                    Some(Direction::East) => saw_east = true,
                    _ => {}
                }
                if saw_north && saw_east {
                    break 'outer;
                }
            }
        }
        assert!(
            saw_north,
            "npc_decide must produce North from some (npc_id, tick) within wander range; \
             an impl that always returns the first legal direction (or a fixed default) \
             would never produce North here"
        );
        assert!(
            saw_east,
            "npc_decide must produce East from some (npc_id, tick) within wander range; \
             an impl that always returns the first legal direction (or a fixed default) \
             would never produce East here"
        );
    }

    // -----------------------------------------------------------------------
    // RT-NPC-01 non-commutativity proofs.
    // -----------------------------------------------------------------------

    /// kills: RT-NPC-01 regression — additive/commutative mixing of
    /// `(npc_id, tick)`.
    #[test]
    fn npc_hash_non_commutative_known_pair() {
        assert_ne!(
            npc_hash(1, 100),
            npc_hash(100, 1),
            "npc_hash(1, 100) must differ from npc_hash(100, 1); an additive/commutative \
             mixing function would make these equal (RT-NPC-01)"
        );
    }

    /// kills: RT-NPC-01 regression — `tick_seed`-style additive aliasing across
    /// `(npc_id, tick)` pairs that share the same sum (`5 + 1000 == 1000 + 5 ==
    /// 502 + 503 == 1005`).
    #[test]
    fn npc_hash_sum_aliasing_pairs_do_not_all_collide() {
        let h_a = npc_hash(5, 1000); // sum = 1005
        let h_b = npc_hash(1000, 5); // sum = 1005 -- same sum, different pair
        let h_c = npc_hash(502, 503); // sum = 1005 -- same sum, different pair
        assert!(
            !(h_a == h_b && h_b == h_c),
            "npc_hash(5,1000)={h_a:#x}, npc_hash(1000,5)={h_b:#x}, npc_hash(502,503)={h_c:#x}: \
             pairs with the same (npc_id + tick) sum must NOT all collide to the same hash; \
             an additive mixing function would make all three identical (RT-NPC-01)"
        );
    }
}
