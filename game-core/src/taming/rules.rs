//! Taming rule functions — encounter triggering, weighted species selection,
//! the encounter countdown (a step's cost, the budget draw, the replay over
//! pending inputs), and recruit-chance arithmetic. All pure and deterministic.
//!
//! Probabilities use **per-mille** (0–1000) integer arithmetic — no floats. The
//! countdown's costs and budgets are Q16 fixed point, from an integer logarithm.
//! Roll values are injected parameters (the server passes `ctx.random()`);
//! nothing here touches a clock or RNG source.

use crate::monster::types::Level;
use crate::types::{CharacterState, EncounterKind, MoveInput, TilePos};
use crate::world::{apply_move, encounter_step_kind, warp_step, TileMap};

use super::types::{
    CostState, EncounterContent, EncounterHint, EncounterTable, Mover, PredictedStop, WildSpawn,
};

/// Splitmix32-style mixing function (same algorithm as `monster::rolls::splitmix32`
/// and `lib::tick_seed`). Used to split ONE encounter seed into independent
/// sub-rolls so a hit/miss outcome never shifts a later draw.
fn splitmix32(state: &mut u32) -> u32 {
    *state = state.wrapping_add(0x9E37_79B9);
    let mut z = *state;
    z = (z ^ (z >> 16)).wrapping_mul(0x85EB_CA6B);
    z = (z ^ (z >> 13)).wrapping_mul(0xC2B2_AE35);
    z ^ (z >> 16)
}

/// Returns `true` if a step triggers a wild encounter.
///
/// `threshold` is per-mille: 0 = never, 1000 = always.
/// `roll` is a raw u32 from the injected RNG.
///
/// Formula: `roll % 1000 < threshold`.
/// Note: modulo 1000 introduces ~0.007% per-bucket bias on a u32 input —
/// acceptable for a game probability gate.
#[must_use]
pub fn encounter_triggers(roll: u32, threshold: u16) -> bool {
    roll % 1000 < u32::from(threshold)
}

/// Select the `species_id` to spawn from `table` given a raw `roll` and the
/// player's current `player_level`.
///
/// Only entries whose `min_level <= player_level <= max_level` are eligible.
/// Among eligible entries the selection is weighted by `entry.weight`; the
/// roll selects within `sum(eligible weights)`.
///
/// Returns `None` if no eligible entries exist (empty table or all filtered).
#[must_use]
pub fn roll_encounter(table: &EncounterTable, roll: u32, player_level: Level) -> Option<u32> {
    let pl = player_level.as_u8();

    // Collect eligible entries (level-range filter)
    let eligible: Vec<_> = table.entries.iter().filter(|e| e.holds(pl)).collect();

    // Checked sum: a zone with enough max-weight entries could overflow u32.
    // On overflow, treat the table as unselectable (None) rather than panic
    // (debug) or silently wrap (release) into a wrong species pick.
    let total_weight: u32 = eligible
        .iter()
        .try_fold(0u32, |acc, e| acc.checked_add(u32::from(e.weight)))?;
    if total_weight == 0 {
        return None;
    }

    let mut target = roll % total_weight;
    for entry in &eligible {
        let w = u32::from(entry.weight);
        if target < w {
            return Some(entry.species_id);
        }
        target -= w;
    }

    // Unreachable if weights are positive and total_weight > 0,
    // but return the last eligible entry as a safe fallback.
    eligible.last().map(|e| e.species_id)
}

/// Resolve a step onto an encounter tile of `kind` into a wild spawn. Pure, total,
/// deterministic. Composes the `encounter_triggers` gate on the zone's rate for
/// `kind` with `resolve_spawn`.
///
/// The trigger roll is the first of the ONE `seed`'s sub-rolls
/// (`encounter_sub_rolls`); `resolve_spawn` reads the others, so a hit or a miss
/// never shifts the spawn's draws.
/// - `!encounter_triggers(trigger_roll, table.rate_of(kind))` → `None` (a rate of 0,
///   and a kind the table does not list, is always `None`).
/// - otherwise exactly `resolve_spawn(table, seed, player_level)`.
#[must_use]
pub fn resolve_encounter(
    table: &EncounterTable,
    kind: EncounterKind,
    seed: u32,
    player_level: Level,
) -> Option<WildSpawn> {
    let [trigger_roll, ..] = encounter_sub_rolls(seed);
    if !encounter_triggers(trigger_roll, table.rate_of(kind)) {
        return None;
    }
    resolve_spawn(table, seed, player_level)
}

/// The sub-rolls of ONE encounter seed, in order: the trigger roll, the species
/// roll, the level roll and the individuality seed. The single place an
/// encounter seed is split.
fn encounter_sub_rolls(seed: u32) -> [u32; 4] {
    let mut state = seed;
    [
        splitmix32(&mut state),
        splitmix32(&mut state),
        splitmix32(&mut state),
        splitmix32(&mut state),
    ]
}

/// The wild a triggered encounter spawns. Pure, total, deterministic.
///
/// Reads the species roll, the level roll and the individuality seed of the ONE
/// `seed` (`encounter_sub_rolls`); the trigger roll is `resolve_encounter`'s and
/// is not read here.
/// - `roll_encounter(table, species_roll, player_level)` → `None` if no eligible
///   species (e.g. player out of every band) propagates as `None`.
/// - The spawned `level` lies within the chosen entry's `[min_level, max_level]`.
/// - `individuality_seed` is a fixed sub-roll of the INPUT seed, independent of the
///   species/level outcome.
#[must_use]
pub fn resolve_spawn(table: &EncounterTable, seed: u32, player_level: Level) -> Option<WildSpawn> {
    let [_, species_roll, level_roll, individuality_seed] = encounter_sub_rolls(seed);

    let species_id = roll_encounter(table, species_roll, player_level)?;

    // Find the chosen entry for its level band (species_id is unique per zone
    let entry = table.entries.iter().find(|e| e.species_id == species_id)?;
    let lo = entry.min_level.as_u8();
    let hi = entry.max_level.as_u8();
    // Inclusive band pick. `hi >= lo` for any valid entry (Level::new ordering is
    // not enforced here, so guard the span to avoid a modulo-by-zero / underflow).
    let span = u32::from(hi.saturating_sub(lo)) + 1;
    let level_u8 = lo.saturating_add((level_roll % span) as u8);
    let level = Level::new(level_u8).ok()?;

    Some(WildSpawn {
        species_id,
        level,
        individuality_seed,
    })
}

/// `ln 2` in Q64: `round(ln 2 × 2^64)`.
const LN2_Q64: u128 = 0xB172_17F7_D1CF_79AC;

/// The fractional bits `log2_q` produces. At 56 the product with `LN2_Q64` stays
/// inside `u128` (a difference of logs below `2^61` times a constant below `2^64`).
const LOG2_FRAC_BITS: u32 = 56;

/// The shift that takes `log2 × ln 2` (Q56 times Q64) down to Q16.
const NEG_LN_SHIFT: u32 = LOG2_FRAC_BITS + 48;

/// `log2(x)` in Q56, truncated. Integer only: the mantissa is squared
/// `LOG2_FRAC_BITS` times in Q63 and each squaring yields one bit of the fraction
/// (1 when the square reaches 2, read off as the bit above the mantissa and then
/// shifted back out).
///
/// Every squaring drops less than one unit of the mantissa's last place, so the
/// result is below the exact value by less than `2^-55`.
///
/// # Panics
/// Panics when `x` is 0. `neg_ln_q16`, the one caller, passes at least 1.
fn log2_q(x: u64) -> u128 {
    let whole = x.ilog2();
    let mut mantissa = u128::from(x) << (63 - whole);
    let mut frac: u128 = 0;
    for _ in 0..LOG2_FRAC_BITS {
        mantissa = (mantissa * mantissa) >> 63;
        let carry = mantissa >> 64;
        frac = (frac << 1) + carry;
        mantissa >>= carry;
    }
    (u128::from(whole) << LOG2_FRAC_BITS) + frac
}

/// `round(-ln(num / den) × 2^16)` for `1 <= num <= den`, integer only: the
/// difference of the two base-2 logs times `ln 2`, rounded to Q16.
///
/// The value before rounding is within `2^-39` of a Q16 unit of the exact one. No
/// input either caller can pass lies that close to a rounding tie (the closest
/// draw, `u = 156_082_936`, is `4.6e-11` of a unit from one; the closest rate, 71,
/// is `3.4e-4` from one), so every result is the correctly rounded value.
fn neg_ln_q16(num: u64, den: u64) -> u32 {
    let log2_ratio = log2_q(den) - log2_q(num);
    // Half of the last kept unit, added before the shift, rounds to nearest.
    let q16 = (log2_ratio * LN2_Q64 + (1 << (NEG_LN_SHIFT - 1))) >> NEG_LN_SHIFT;
    // The largest value, at `num = 1` and `den = 2^32`, is 1,453,635.
    u32::try_from(q16).unwrap_or(u32::MAX)
}

/// The encounter budget one step onto a tile of per-mille rate `rate` costs:
/// `C(r) = round(-ln(1 - r/1000) × 2^16)`.
///
/// A budget drawn by `draw_budget` and walked down by `C(r)` per step empties
/// after a number of steps that is geometric with `p = r/1000`: the same
/// distribution as one `r`-per-mille roll per step.
///
/// - `0` costs 0.
/// - `1..=999` cost 66 up to 452,707, strictly increasing.
/// - `1000` and above cost `u32::MAX`, the limit of the formula. Content
///   validation (`validate_encounters`) refuses such a rate.
#[must_use]
pub fn encounter_cost(rate: u16) -> u32 {
    if rate >= 1000 {
        return u32::MAX;
    }
    neg_ln_q16(u64::from(1000 - rate), 1000)
}

/// An encounter budget from one uniform `u32` draw:
/// `round(-ln((u + 1) / 2^32) × 2^16)`, an exponential variate in the units of
/// `encounter_cost`.
///
/// `u + 1` puts the draw in `(0, 1]`, so the logarithm is finite for every `u`:
/// `u32::MAX` gives 0 and 0 gives 1,453,635, the largest budget.
#[must_use]
pub fn draw_budget(u: u32) -> u32 {
    neg_ln_q16(u64::from(u) + 1, 1 << 32)
}

/// The encounter budget one applied step costs: `encounter_cost` of the rate
/// `table` gives the encounter kind the step enters, when every condition below
/// holds, else 0.
///
/// - `mover` is a player;
/// - the step did not resolve as a warp;
/// - the step enters an encounter kind (`encounter_step_kind`: a bump and a turn
///   in place enter none, and neither does a step onto a `None` tile, whatever
///   rate `table` lists);
/// - some entry of `table` holds `lead_level` in its band (`lead_level` 0, a
///   player with no lead monster, is in no band).
///
/// A kind `table` lists no rate for, a rate of 0, and no table at all cost 0.
/// `map` and `table` are the ones of the zone the step is taken in; a step that
/// is not a warp never leaves its zone.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn encounter_step_cost(
    map: &TileMap,
    table: Option<&EncounterTable>,
    from: TilePos,
    to: TilePos,
    warped: bool,
    mover: Mover,
    lead_level: u8,
    cost_state: CostState,
) -> u32 {
    // No status changes a cost. A field added to `CostState` stops this line
    // compiling, which is where its effect on the cost belongs.
    let CostState {} = cost_state;
    let Some(table) = table else {
        return 0;
    };
    let kind = encounter_step_kind(from, to, map);
    if mover != Mover::Player || warped || kind == EncounterKind::None {
        return 0;
    }
    if !table.entries.iter().any(|e| e.holds(lead_level)) {
        return 0;
    }
    encounter_cost(table.rate_of(kind))
}

/// Where a wild battle starts if the server accepts `pending` after `row`, or
/// `None` if none of those inputs starts one. Pure and total.
///
/// `hint` is the countdown the row carries; without one the answer is `None`.
/// The inputs are replayed in order from `row` on the map of `row_zone`. Each one:
///
/// 1. moves the character with `apply_move`;
/// 2. ends the replay with `None` when it is a warp (`warp_step`: it moved onto a
///    warp tile), into another zone or within this one. The row the server
///    writes on arrival carries the countdown a replay goes on from, and an
///    arrival in another zone takes a grace that covers the inputs sent behind
///    the warp;
/// 3. takes its `encounter_step_cost` from `left` and 1 from `grace` (both stop
///    at 0);
/// 4. starts the battle when its cost is above 0 and `left` and `grace` are
///    both 0.
///
/// A zone `content` has no map for gives `None`.
#[must_use]
pub fn predicted_stop(
    row: &CharacterState,
    row_zone: u32,
    hint: Option<EncounterHint>,
    pending: &[MoveInput],
    content: &EncounterContent<'_>,
    lead_level: u8,
    cost_state: CostState,
) -> Option<PredictedStop> {
    let EncounterHint {
        mut left,
        mut grace,
    } = hint?;
    let map = content.maps.get(row_zone).ok()?;
    let table = content.tables.iter().find(|t| t.zone_id == row_zone);
    let mut state = *row;
    for (input_index, &input) in pending.iter().enumerate() {
        let next = apply_move(&state, input, map, state.move_started_at);
        if warp_step(state.pos, next.pos, map).is_some() {
            return None;
        }
        let cost = encounter_step_cost(
            map,
            table,
            state.pos,
            next.pos,
            false,
            Mover::Player,
            lead_level,
            cost_state,
        );
        left = left.saturating_sub(cost);
        grace = grace.saturating_sub(1);
        state = next;
        if cost > 0 && left == 0 && grace == 0 {
            return Some(PredictedStop {
                input_index,
                zone_id: row_zone,
                tile: state.pos,
            });
        }
    }
    None
}

/// Whether the wild battle of the step that put `row` on its tile is still to
/// start: `hint` has nothing left and no grace, and a step onto `row.pos` costs a
/// player of `lead_level` something in `row_zone`.
///
/// A countdown that has counted a costed step and stands at nothing left and no
/// grace has started its battle, so a row publishes that hint behind such a step
/// only while the step's countdown waits for its slot (`world::EFFECT_LEAD_MS`).
/// The step is taken to have entered `row.pos` from the tile behind `row.facing`:
/// a row whose latest input turned or bumped on an encounter tile reads the same,
/// and a caller that knows its latest input was no step does not ask.
#[must_use]
pub fn stop_owed(
    row: &CharacterState,
    row_zone: u32,
    hint: Option<EncounterHint>,
    content: &EncounterContent<'_>,
    lead_level: u8,
    cost_state: CostState,
) -> bool {
    if hint != Some(EncounterHint { left: 0, grace: 0 }) {
        return false;
    }
    let Ok(map) = content.maps.get(row_zone) else {
        return false;
    };
    let table = content.tables.iter().find(|t| t.zone_id == row_zone);
    // One step against the facing. At the edge of the coordinate range it is the
    // row's own tile, which costs nothing.
    let ahead = row.pos.step(row.facing);
    let behind = TilePos {
        x: row.pos.x.saturating_sub(ahead.x.saturating_sub(row.pos.x)),
        y: row.pos.y.saturating_sub(ahead.y.saturating_sub(row.pos.y)),
    };
    encounter_step_cost(
        map,
        table,
        behind,
        row.pos,
        false,
        Mover::Player,
        lead_level,
        cost_state,
    ) > 0
}

/// The tile a watcher draws no continued step from, for a remote whose newest row
/// is `row` with `hint`: the row's own tile while its battle is still to start
/// (`stop_owed`), else the tile `predicted_stop` gives for one more step in the
/// faced direction, else none.
#[must_use]
pub fn stop_bound(
    row: &CharacterState,
    row_zone: u32,
    hint: Option<EncounterHint>,
    content: &EncounterContent<'_>,
    lead_level: u8,
    cost_state: CostState,
) -> Option<TilePos> {
    if stop_owed(row, row_zone, hint, content, lead_level, cost_state) {
        return Some(row.pos);
    }
    predicted_stop(
        row,
        row_zone,
        hint,
        &[MoveInput::Step(row.facing)],
        content,
        lead_level,
        cost_state,
    )
    .map(|stop| stop.tile)
}

/// The per-mille bonus applied per unit of missing-HP fraction.
///
/// At 0 HP the full factor (500 per-mille = 50 percentage points) is added
/// on top of the species' base recruit rate. This makes weakening — not luck
/// — the primary lever for recruiting.
pub const MISSING_HP_FACTOR: u32 = 500;

/// The species-agnostic baseline recruit rate (per-mille), applied before any
/// bait or missing-HP bonus. At full HP with no bait this is the only term, so
/// weakening — not luck — remains the primary lever (`MISSING_HP_FACTOR`
/// dominates). Tunable; per-species base rates are an M9 follow-up.
pub const RECRUIT_BASE_RATE: u16 = 80;

/// Compute the per-mille recruit chance.
///
/// Formula (all integer, u32 intermediates):
/// ```text
/// hp_bonus = (max_hp - current_hp) * MISSING_HP_FACTOR / max_hp
/// result   = min(1000, base_rate + bait_bonus + hp_bonus)
/// ```
///
/// Guards:
/// - `max_hp == 0` → skip the HP fraction (avoids divide-by-zero)
/// - `current_hp > max_hp` → treat as full HP (no missing-HP bonus)
/// - All arithmetic widened to `u32` before any operation to prevent overflow
/// - Result capped at 1000 (certainty)
#[must_use]
pub fn recruit_chance(max_hp: u16, current_hp: u16, base_rate: u16, bait_bonus: u16) -> u16 {
    debug_assert!(
        base_rate <= 1000 && bait_bonus <= 1000,
        "recruit_chance: base_rate ({base_rate}) and bait_bonus ({bait_bonus}) must each be <= 1000 (per-mille)"
    );
    let base = u32::from(base_rate);
    let bait = u32::from(bait_bonus);

    let hp_bonus = if max_hp == 0 || current_hp >= max_hp {
        0u32
    } else {
        let missing = u32::from(max_hp - current_hp);
        missing * MISSING_HP_FACTOR / u32::from(max_hp)
    };

    let total = base + bait + hp_bonus;
    total.min(1000) as u16
}

/// Returns `true` if the recruit attempt succeeds.
///
/// Formula: `roll % 1000 < chance`.
///
/// `chance` should be the output of [`recruit_chance`] (capped at 1000).
/// Values above 1000 always succeed (by arithmetic identity).
#[must_use]
pub fn attempt_recruit(chance: u16, roll: u32) -> bool {
    debug_assert!(chance <= 1000, "chance should be <= 1000; got {chance}");
    roll % 1000 < u32::from(chance)
}

#[cfg(test)]
mod m8_7c_tests {
    use super::*;
    use crate::taming::types::{EncounterEntry, EncounterTable, KindRate};

    /// Helper: construct a Level(1) without repeating the expect string.
    fn lvl1() -> Level {
        Level::new(1).expect("level 1 valid")
    }

    // -----------------------------------------------------------------------
    // T1 — EARS criterion: "WHEN roll_encounter sums entry weights THE SYSTEM
    //      SHALL NOT overflow u32 (checked/saturating fold returning None)."
    //
    // Kills: an impl that calls `.sum::<u32>()` (or equivalent unchecked fold)
    // on the eligible weights. In debug mode the unchecked sum panics (test
    // fails for wrong reason — panic, not assertion); in release mode the sum
    // wraps to a value < 4,295,032,830, `total_weight` ends up small, and
    // `roll % total_weight` selects a garbage entry → `Some(wrong_id)`.
    // Both failure modes are caught: panic collapses the test; a wrapped Some
    // is != None and the assert fires.
    //
    // Arithmetic: 65538 × 65535 = 4,295,032,830 > u32::MAX (4,294,967,295)
    // → the u32 sum overflows.
    // -----------------------------------------------------------------------

    /// EARS C (M8.7c): total_weight overflow → None, not a wrapped/garbage species.
    /// Kills: any roll_encounter that uses `.sum::<u32>()` without overflow checking.
    #[test]
    fn roll_encounter_overflow_weight_sum_returns_none() {
        // 65538 eligible entries, each weight = u16::MAX (65535), same level band.
        // 65538 × 65535 = 4,295,032,830 which exceeds u32::MAX (4,294,967,295).
        let entries: Vec<EncounterEntry> = (0u32..65538)
            .map(|i| EncounterEntry {
                species_id: i,
                weight: u16::MAX,
                min_level: lvl1(),
                max_level: lvl1(),
            })
            .collect();

        let table = EncounterTable {
            zone_id: 99,
            rates: vec![KindRate {
                kind: EncounterKind::Grass,
                rate: 1000,
            }],
            entries,
        };

        // roll=0 is deterministic; any roll works since all weights are u16::MAX.
        // A correct checked fold detects the overflow and returns None.
        // An unchecked .sum() panics in debug or wraps+selects a wrong species in
        // release — the assert below catches the release-mode wrong-Some case.
        assert_eq!(
            roll_encounter(&table, 0, lvl1()),
            None,
            "TEETH: weight sum overflowing u32 must yield None, not a wrapped/garbage species"
        );
    }

    // -----------------------------------------------------------------------
    // T4 — EARS criterion: same as T1, but the boundary case where the sum is
    //      EXACTLY u32::MAX (no overflow). The correct checked fold MUST still
    //      proceed and select a species (non-regression: the fix must not be
    //      over-aggressive and return None for every large table).
    //
    // Arithmetic: 65537 × 65535 = 4,294,967,295 = u32::MAX (exact, no overflow).
    // A correct checked_add-based fold yields Some(u32::MAX) as total_weight
    // and continues normally.
    // -----------------------------------------------------------------------

    /// EARS C (M8.7c): exact-max weight sum (u32::MAX) must still select a species.
    /// Kills: an over-aggressive fix that returns None whenever total_weight is
    /// "large" rather than only when it genuinely overflows.
    #[test]
    fn roll_encounter_exact_max_weight_sum_returns_some() {
        // 65537 entries × 65535 weight = 4,294,967,295 = u32::MAX exactly.
        // A correct checked fold returns Some(u32::MAX) for the total and proceeds.
        let entries: Vec<EncounterEntry> = (0u32..65537)
            .map(|i| EncounterEntry {
                species_id: i,
                weight: u16::MAX,
                min_level: lvl1(),
                max_level: lvl1(),
            })
            .collect();

        let table = EncounterTable {
            zone_id: 98,
            rates: vec![KindRate {
                kind: EncounterKind::Grass,
                rate: 1000,
            }],
            entries,
        };

        // roll=0 is deterministic; total_weight = u32::MAX, target = 0 % u32::MAX = 0,
        // so the first entry (species_id=0) is selected. Assert the exact species
        // (stronger than is_some): kills both a false-None and a wrong-Some mutant.
        assert_eq!(
            roll_encounter(&table, 0, lvl1()),
            Some(0),
            "weight sum == u32::MAX (no overflow) must still select the first species"
        );
    }

    // -----------------------------------------------------------------------
    // T2 — EARS criterion: "THE recruit_chance pure fn SHALL debug_assert!(
    //      base_rate <= 1000 && bait_bonus <= 1000, …)"
    //
    // Kills: any recruit_chance that silently clamps or ignores out-of-range
    // base_rate (e.g. just passes 1001 through the min(1000, …) cap without
    // asserting). The assert must fire specifically on base_rate=1001.
    //
    // This test is debug-only (`#[cfg(debug_assertions)]`) because debug_assert!
    // compiles out in release — the contract is a dev-time fail-loud, not a
    // release panic. This mirrors attempt_recruit's existing debug_assert style.
    // -----------------------------------------------------------------------

    /// EARS C (M8.7c): recruit_chance must debug_assert base_rate <= 1000.
    /// Kills: any impl that accepts base_rate=1001 without a panic in debug mode.
    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "recruit_chance")]
    fn recruit_chance_panics_on_out_of_range_base_rate() {
        // base_rate=1001 exceeds per-mille range; the impl must assert and panic.
        // The expected string "recruit_chance" must appear in the panic message.
        let _ = recruit_chance(100, 100, 1001, 0);
    }

    // -----------------------------------------------------------------------
    // T3 — EARS criterion: same as T2, but independently for bait_bonus=1001.
    //      Forces the impl to assert BOTH conditions independently, not just
    //      short-circuit on base_rate alone.
    //
    // Kills: an impl that only asserts base_rate (or uses a combined assert
    // where base_rate=0 passes and bait_bonus=1001 slips through).
    // -----------------------------------------------------------------------

    /// EARS C (M8.7c): recruit_chance must debug_assert bait_bonus <= 1000.
    /// Kills: any impl that only asserts base_rate and ignores bait_bonus.
    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "recruit_chance")]
    fn recruit_chance_panics_on_out_of_range_bait_bonus() {
        // bait_bonus=1001 exceeds per-mille range; base_rate=0 is valid.
        // The impl must still assert and panic — this arm is independent of T2.
        let _ = recruit_chance(100, 100, 0, 1001);
    }

    // -----------------------------------------------------------------------
    // Nightly mutation hardening (see monster/rolls.rs twin): known-answer
    // vectors for THIS module's private splitmix32 copy, plus the weighted
    // walk's subtraction step.
    // -----------------------------------------------------------------------

    /// Kills: all bit-mixing mutants inside this module's `splitmix32`.
    /// Same vectors as `monster::rolls` — same algorithm.
    #[test]
    fn splitmix32_known_answer_sequence() {
        let mut s: u32 = 0;
        assert_eq!(splitmix32(&mut s), 0x92CA_2F0E);
        assert_eq!(
            s, 0x9E37_79B9,
            "state advances by the golden-ratio constant"
        );
        assert_eq!(splitmix32(&mut s), 0x3CD6_E3F3);
        assert_eq!(splitmix32(&mut s), 0x1B14_7DCC);

        let mut s2: u32 = 0xDEAD_BEEF;
        assert_eq!(splitmix32(&mut s2), 0xD3CE_9097);
        assert_eq!(splitmix32(&mut s2), 0x6211_7CED);
        assert_eq!(splitmix32(&mut s2), 0xF2C8_0841);
    }

    /// Kills: the `target -= w` -> `+=`/`/=` mutants in `roll_encounter`.
    /// With three equal-weight entries, roll=1 lands in the
    /// SECOND bucket only if the walk subtracts each passed weight; the
    /// mutants fall through to the last-entry fallback instead.
    #[test]
    fn roll_encounter_weighted_walk_subtracts_passed_weights() {
        let entry = |species_id: u32| EncounterEntry {
            species_id,
            weight: 1,
            min_level: lvl1(),
            max_level: lvl1(),
        };
        let table = EncounterTable {
            zone_id: 0,
            rates: vec![KindRate {
                kind: EncounterKind::Grass,
                rate: 100,
            }],
            entries: vec![entry(101), entry(202), entry(303)],
        };
        assert_eq!(roll_encounter(&table, 0, lvl1()), Some(101));
        assert_eq!(roll_encounter(&table, 1, lvl1()), Some(202));
        assert_eq!(roll_encounter(&table, 2, lvl1()), Some(303));
        // Wrap-around: roll % total_weight
        assert_eq!(roll_encounter(&table, 4, lvl1()), Some(202));
    }
}
