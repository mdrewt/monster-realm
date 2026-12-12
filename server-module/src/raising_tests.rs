//! `raising_tests` — unit tests for the pure `evaluate_care` seam
//! (server-module/src/raising.rs).
//!
//! Declared from `raising.rs` as:
//!   `#[cfg(test)] #[path = "raising_tests.rs"] mod raising_tests;`
//! so `super` resolves to the `raising` module — giving access to
//! `evaluate_care` and `CARE_COOLDOWN_MS` by name.
//!
//! EARS criteria covered:
//!   - Care cooldown: boundary is `<`, not `<=` (equal-to-cooldown is ALLOWED).
//!   - Safe-direction clock: future last_care_at_ms only over-rejects (no bypass).
//!   - Elapsed from nonzero base works correctly.
//!
//! EG2 adds, at the bottom of this file, the essence-graph raising
//! layer: `apply_quality_time_credit`, `grant_essence`, `evaluate_essence_train`,
//! `evaluate_consume_crystalized`, the revised `care` semantics, and the
//! source-scan pins for the two new reducers' guard/tail discipline.
//!
//! Each test carries a `// kills:` comment naming which wrong implementation it
//! catches. Reference consts symbolically so they survive tuning.

use super::*;

// ---------------------------------------------------------------------------
// evaluate_train seam unit tests
//
// EARS criteria covered:
//   - WHEN train_stat is None THEN Err containing "not a training food".
//   - WHEN train_stat is Some(stat) THEN delegate to focus_train and return
//     equivalent result (same evs + same derived_stats).
//   - WHEN focus_train returns StatAtCap THEN evaluate_train returns Err.
//   - WHEN focus_train returns BudgetExhausted THEN evaluate_train returns Err.
//   - WHEN focus_train returns NoEffect (amount==0) THEN evaluate_train returns Err.
//   - Red-team F1: simultaneous per-stat and budget headroom of exactly 1 each —
//     must not panic (the .expect() in focus_train's top-off).
//   - Property: seam is a faithful pass-through for all valid (Some(stat), amount) pairs.
// ---------------------------------------------------------------------------

use game_core::focus_train;
use game_core::{EVs, IVs, Level, Nature, NatureKind, StatBlock, StatKind};
use proptest::prelude::*;

/// Bulbasaur-like base stats fixture (matches the game-core `raising::rules_tests` canonical fixture).
fn train_base() -> StatBlock {
    StatBlock {
        hp: 45,
        attack: 49,
        defense: 49,
        speed: 65,
        sp_attack: 65,
        sp_defense: 45,
    }
}

fn train_ivs() -> IVs {
    IVs::new(15, 15, 15, 15, 15, 15).unwrap()
}

fn train_hardy() -> Nature {
    Nature::new(NatureKind::Hardy)
}

fn train_lv50() -> Level {
    Level::new(50).unwrap()
}

// ---------------------------------------------------------------------------
// evaluate_train — example-based
// ---------------------------------------------------------------------------

/// evaluate_train with train_stat=None returns Err whose message
/// contains "not a training food".
/// kills: an impl that unwraps None / treats a no-stat item as trainable
///        (would panic or return a misleading error variant).
#[test]
fn evaluate_train_rejects_non_training_food() {
    let base = train_base();
    let ivs = train_ivs();
    let evs = EVs::zero();
    let nature = train_hardy();
    let level = train_lv50();

    let result = evaluate_train(&base, &ivs, &evs, &nature, level, None, 10);
    assert!(
        result.is_err(),
        "evaluate_train with train_stat=None must return Err (item is not a training food)"
    );
    let msg = result.unwrap_err();
    assert!(
        msg.contains("not a training food"),
        "error message must contain \"not a training food\"; got: {:?}",
        msg
    );
}

/// evaluate_train(Some(Attack), amount=10, fresh EVs) must return
/// a FocusTrainResult equal to calling focus_train directly (delegation parity).
/// kills: an inline EV/stat computation instead of delegating to focus_train
///        (any formula divergence surfaces as a value mismatch).
#[test]
fn evaluate_train_delegates_to_focus_train() {
    let base = train_base();
    let ivs = train_ivs();
    let evs = EVs::zero();
    let nature = train_hardy();
    let level = train_lv50();

    let seam_result = evaluate_train(
        &base,
        &ivs,
        &evs,
        &nature,
        level,
        Some(StatKind::Attack),
        10,
    );

    let oracle = focus_train(&base, &ivs, &evs, &nature, level, StatKind::Attack, 10)
        .expect("direct focus_train must succeed for fresh EVs, Attack, amount=10");

    match seam_result {
        Ok(r) => {
            assert_eq!(
                r, oracle,
                "evaluate_train(Some(Attack), 10) must return the SAME FocusTrainResult as \
                 focus_train(Attack, 10) — delegation parity; seam must not fork the math"
            );
        }
        Err(e) => {
            panic!(
                "evaluate_train(Some(Attack), 10) must be Ok (fresh EVs, plenty of headroom); \
                 got Err: {:?}",
                e
            );
        }
    }
}

/// evaluate_train surfaces StatAtCap as Err when Attack EV is already 252.
/// kills: failure to map FocusTrainError::StatAtCap to Err (would let a maxed stat
///        consume food — the reducer would burn the item for zero effect).
#[test]
fn evaluate_train_maps_stat_at_cap() {
    let base = train_base();
    let ivs = train_ivs();
    // Attack is at 252 (per-stat cap).
    let evs = EVs::new(0, 252, 0, 0, 0, 0).unwrap();
    let nature = train_hardy();
    let level = train_lv50();

    let result = evaluate_train(
        &base,
        &ivs,
        &evs,
        &nature,
        level,
        Some(StatKind::Attack),
        10,
    );
    assert!(
        result.is_err(),
        "evaluate_train must return Err when Attack EV is at cap (252); \
         a passing Ok would let the reducer consume the food for zero EV gain"
    );
}

/// evaluate_train surfaces BudgetExhausted as Err when total EVs == 510
/// but Attack is below per-stat cap.
/// kills: failure to map FocusTrainError::BudgetExhausted (would let a budget-
///        exhausted monster consume food without gaining EVs).
#[test]
fn evaluate_train_maps_budget_exhausted() {
    let base = train_base();
    let ivs = train_ivs();
    // total = 252 + 6 + 252 = 510, Attack < 252.
    let evs = EVs::new(252, 6, 252, 0, 0, 0).unwrap();
    assert_eq!(evs.total(), 510, "fixture sanity: total must be 510");
    assert!(
        evs.get(StatKind::Attack) < 252,
        "fixture sanity: Attack must be below per-stat cap"
    );
    let nature = train_hardy();
    let level = train_lv50();

    let result = evaluate_train(
        &base,
        &ivs,
        &evs,
        &nature,
        level,
        Some(StatKind::Attack),
        10,
    );
    assert!(
        result.is_err(),
        "evaluate_train must return Err when total EVs is 510 (BudgetExhausted); \
         a passing Ok would let a fully-trained monster consume food without effect"
    );
}

/// evaluate_train surfaces NoEffect as Err when train_amount==0.
/// kills: a 0-amount that silently succeeds as a no-op (would consume the food
///        without changing any EV, a silent money-sink for the player).
#[test]
fn evaluate_train_maps_no_effect() {
    let base = train_base();
    let ivs = train_ivs();
    let evs = EVs::zero();
    let nature = train_hardy();
    let level = train_lv50();

    let result = evaluate_train(&base, &ivs, &evs, &nature, level, Some(StatKind::Attack), 0);
    assert!(
        result.is_err(),
        "evaluate_train(Some(Attack), amount=0) must return Err (NoEffect); \
         an Ok here would let the reducer consume a food item for literally zero benefit"
    );
}

/// simultaneous per-stat and budget headroom of exactly 1.
/// EVs: hp=251 (headroom 1), attack=252 (at cap), defense=6 (total=509, budget headroom 1).
/// Training Hp with amount=10: grant = min(10, 252-251, 510-509) = min(10, 1, 1) = 1.
/// After: hp=252, total=510 — both constraints hit simultaneously. Must not panic.
/// Also asserts: Hp==252, total==510, Attack==252 unchanged, Defense==6 unchanged.
/// kills: a focus_train .expect("by construction") that panics when BOTH headrooms are
///        exactly 1 at the same time.
#[test]
fn evaluate_train_double_cap_simultaneous_topoff() {
    let base = train_base();
    let ivs = train_ivs();
    // hp=251, attack=252, defense=6 → total=509, per-stat Hp headroom=1, budget headroom=1.
    let evs = EVs::new(251, 252, 6, 0, 0, 0).unwrap();
    assert_eq!(evs.total(), 509, "fixture sanity: total must be 509");
    assert_eq!(evs.get(StatKind::Hp), 251, "fixture sanity: Hp must be 251");
    assert_eq!(
        evs.get(StatKind::Attack),
        252,
        "fixture sanity: Attack must be at cap"
    );
    let nature = train_hardy();
    let level = train_lv50();

    let result = evaluate_train(&base, &ivs, &evs, &nature, level, Some(StatKind::Hp), 10);

    // Must succeed (Hp has headroom of 1, budget has headroom of 1 → grant=1).
    let r = result.expect(
        "evaluate_train(Some(Hp), 10) with simultaneous per-stat+budget headroom of 1 \
         must not panic and must return Ok (grant=1)",
    );

    // Hp topped off to 252.
    assert_eq!(
        r.evs.get(StatKind::Hp),
        252,
        "Hp EV must be exactly 252 after top-off (was 251, grant=1)"
    );
    // Total at 510.
    assert_eq!(
        r.evs.total(),
        510,
        "total EVs must be exactly 510 after simultaneous top-off"
    );
    // Non-target EVs unchanged.
    assert_eq!(
        r.evs.get(StatKind::Attack),
        252,
        "Attack EV must be unchanged at 252"
    );
    assert_eq!(
        r.evs.get(StatKind::Defense),
        6,
        "Defense EV must be unchanged at 6"
    );
}

// ---------------------------------------------------------------------------
// evaluate_train — property-based (delegation parity)
// ---------------------------------------------------------------------------

/// Strategy for valid EVs (each ≤ 252, total ≤ 510).
fn arb_evs_for_train() -> impl Strategy<Value = EVs> {
    (
        0u16..=252,
        0u16..=252,
        0u16..=252,
        0u16..=252,
        0u16..=252,
        0u16..=252,
    )
        .prop_filter("total must be <= 510", |(a, b, c, d, e, f)| {
            a + b + c + d + e + f <= 510
        })
        .prop_map(|(hp, atk, def, spd, spa, spd2)| EVs::new(hp, atk, def, spd, spa, spd2).unwrap())
}

/// Strategy for any StatKind (all six variants).
fn arb_statkind_for_train() -> impl Strategy<Value = StatKind> {
    prop_oneof![
        Just(StatKind::Hp),
        Just(StatKind::Attack),
        Just(StatKind::Defense),
        Just(StatKind::Speed),
        Just(StatKind::SpAttack),
        Just(StatKind::SpDefense),
    ]
}

proptest! {
    /// evaluate_train(Some(stat), amount) is a faithful pass-through for
    /// focus_train — for every valid EV state, stat, and amount in 0..=300, the seam
    /// returns exactly the same Ok/Err as focus_train (with error mapped to String).
    /// kills: any divergence between evaluate_train and the SSOT rule, including an
    ///        impl that performs its own EV arithmetic instead of delegating.
    #[test]
    fn evaluate_train_delegation_property(
        evs in arb_evs_for_train(),
        stat in arb_statkind_for_train(),
        amount in 0u16..=300u16,
    ) {
        let base = train_base();
        let ivs = train_ivs();
        let nature = train_hardy();
        let level = train_lv50();

        let seam = evaluate_train(&base, &ivs, &evs, &nature, level, Some(stat), amount);
        let oracle = focus_train(&base, &ivs, &evs, &nature, level, stat, amount);

        match (seam, oracle) {
            (Ok(s), Ok(o)) => {
                prop_assert_eq!(
                    s,
                    o,
                    "evaluate_train(Some(stat), amount) Ok must equal focus_train Ok — \
                     seam must be a faithful pass-through, not fork the math"
                );
            }
            (Err(_seam_e), Err(_oracle_e)) => {
                // Both Err: parity is satisfied (the seam correctly surfaces the focus_train error).
                // We do NOT compare the string to the FocusTrainError enum repr because the
                // mapping is impl-defined; we only require that Ok/Err agree.
            }
            (Ok(s), Err(e)) => {
                prop_assert!(
                    false,
                    "evaluate_train returned Ok({:?}) but focus_train returned Err({:?}) — seam is too lenient",
                    s,
                    e
                );
            }
            (Err(seam_e), Ok(o)) => {
                prop_assert!(
                    false,
                    "evaluate_train returned Err({:?}) but focus_train returned Ok({:?}) — seam is too strict",
                    seam_e,
                    o
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Cooldown boundary — spec: `<` not `<=`
// ---------------------------------------------------------------------------

/// Cooldown exactly elapsed (== CARE_COOLDOWN_MS) MUST be Ok.
/// kills: an impl that uses `<=` (strict-greater-than) instead of `<` for the
/// cooldown gate — `<=` would reject at exactly the boundary, producing Err
/// where the spec requires Ok.
/// Spec: "IF the cooldown has not elapsed THEN reject" — at exactly the boundary
/// the cooldown HAS elapsed, so Ok is required.
#[test]
fn cooldown_boundary_exact_is_ok() {
    // last_care_at_ms = 0, now_ms = CARE_COOLDOWN_MS: elapsed == CARE_COOLDOWN_MS.
    // With `<` in the gate: elapsed < CARE_COOLDOWN_MS is FALSE → allowed → Ok.
    // With `<=` in the gate: elapsed <= CARE_COOLDOWN_MS is TRUE → rejected → Err (WRONG).
    let result = evaluate_care(0, CARE_COOLDOWN_MS);
    assert!(
        result.is_ok(),
        "evaluate_care(last=0, now=CARE_COOLDOWN_MS) must be Ok \
         (elapsed == CARE_COOLDOWN_MS is exactly at the boundary — operator must be < not <=); \
         got Err: {:?}",
        result.err()
    );
}

/// One millisecond before the boundary MUST be Err (cooldown not yet elapsed).
/// kills: an impl that uses `<` correctly for the >= comparison but has an
/// off-by-one in the subtraction (e.g. `now - last < COOLDOWN - 1`).
#[test]
fn cooldown_boundary_one_ms_before_is_err() {
    // last_care_at_ms = 0, now_ms = CARE_COOLDOWN_MS - 1: elapsed = CARE_COOLDOWN_MS - 1.
    // With correct `<`: elapsed < CARE_COOLDOWN_MS is TRUE → rejected → Err.
    let result = evaluate_care(0, CARE_COOLDOWN_MS - 1);
    assert!(
        result.is_err(),
        "evaluate_care(last=0, now=CARE_COOLDOWN_MS-1) must be Err \
         (cooldown not yet elapsed — exactly one ms short of the boundary); \
         got Ok: {:?}",
        result.ok()
    );
}

// ---------------------------------------------------------------------------
// Elapsed from a nonzero base
// ---------------------------------------------------------------------------

/// Elapsed from a nonzero last_care_at_ms baseline must compute correctly:
/// elapsed is `now.saturating_sub(last_care_at_ms)`, here exactly CARE_COOLDOWN_MS.
/// kills: an impl that subtracts in the wrong order (`last - now` = -CARE_COOLDOWN_MS
/// → Err), or one that requires elapsed strictly greater than the cooldown (→ Err).
/// An impl that ignores the base and compares `now` alone passes here (`1000 +
/// CARE_COOLDOWN_MS` is not below the cooldown); game-core's
/// `is_cooldown_ready_nonzero_base_boundary` kills it with its one-short case.
#[test]
fn cooldown_elapsed_from_nonzero_base_is_ok() {
    // last_care_at_ms = 1000, now_ms = 1000 + CARE_COOLDOWN_MS.
    // elapsed = CARE_COOLDOWN_MS → allowed.
    let result = evaluate_care(1000, 1000 + CARE_COOLDOWN_MS);
    assert!(
        result.is_ok(),
        "evaluate_care(last=1000, now=1000+CARE_COOLDOWN_MS) must be Ok \
         (elapsed == CARE_COOLDOWN_MS from nonzero base); \
         got Err: {:?}",
        result.err()
    );
}

// ---------------------------------------------------------------------------
// Safe-direction clock: future last_care_at_ms only over-rejects
// ---------------------------------------------------------------------------

/// A last_care_at_ms in the future (relative to now_ms) is refused — it never
/// bypasses the cooldown. `game_core::is_cooldown_ready` computes elapsed as
/// `now.saturating_sub(last)` on i64: 0i64.saturating_sub(10_000) = -10_000,
/// which is < CARE_COOLDOWN_MS → Err.
/// kills: an impl that reads the negative elapsed as unsigned (e.g.
/// `(now - last) as u64`), turning a future timestamp into a huge elapsed that
/// passes the gate. Wrapping subtraction also gives -10_000 on these operands,
/// so this test does not tell it apart from saturation: the two differ only
/// when the true difference falls outside the i64 range.
#[test]
fn future_last_care_at_ms_only_over_rejects() {
    // now_ms = 0, last_care_at_ms = 10_000 (last care is "in the future").
    // elapsed = 0i64.saturating_sub(10_000) = -10_000 < CARE_COOLDOWN_MS → Err.
    // The invariant: this call must be Err (never Ok — a future timestamp must not bypass gate).
    let result = evaluate_care(10_000, 0);
    assert!(
        result.is_err(),
        "evaluate_care(last=10_000, now=0) must be Err \
         (last_care_at_ms is in the future relative to now — safe-direction: \
         over-reject is fine, but the gate must never be bypassed); \
         got Ok: {:?}",
        result.ok()
    );
}

// ---------------------------------------------------------------------------
// evaluate_heal pure seam unit tests
//
// The function checks only the cooldown gate (no bond/hp arithmetic).
// Pattern mirrors evaluate_care: both delegate to `game_core::is_cooldown_ready`,
// which is not ready while `now.saturating_sub(last) < cooldown` (i64).
//
// EARS criteria covered:
//   - Boundary is `<` not `<=` (elapsed == cooldown is ALLOWED).
//   - One ms before boundary is REJECTED (cooldown check present and correct).
//   - Future last_heal_at_ms only over-rejects, never bypasses the gate.
// ---------------------------------------------------------------------------

/// Cooldown the evaluate_heal boundary cases run against; any positive value keeps each boundary meaningful.
const HEAL_TEST_COOLDOWN_MS: i64 = 30_000;

/// evaluate_heal allows the heal action when elapsed == cooldown exactly.
/// kills: an impl that uses `<=` instead of `<` — `<=` would reject at exactly
/// the boundary where the spec requires the action to be ALLOWED.
/// Spec: "IF the heal cooldown has not elapsed THEN reject" — at elapsed ==
/// HEAL_TEST_COOLDOWN_MS the cooldown HAS elapsed, so Ok is required.
#[test]
fn evaluate_heal_passes_when_cooldown_elapsed() {
    // last_heal_at_ms = 0, now = HEAL_TEST_COOLDOWN_MS → elapsed == HEAL_TEST_COOLDOWN_MS.
    // With strict `<`: elapsed < HEAL_TEST_COOLDOWN_MS is FALSE → allowed → Ok.
    // With `<=`:        elapsed <= HEAL_TEST_COOLDOWN_MS is TRUE  → rejected → Err (WRONG).
    let result = evaluate_heal(0, HEAL_TEST_COOLDOWN_MS, HEAL_TEST_COOLDOWN_MS);
    assert!(
        result.is_ok(),
        "evaluate_heal(last=0, now=HEAL_TEST_COOLDOWN_MS, cooldown=HEAL_TEST_COOLDOWN_MS) must be Ok \
         (elapsed == cooldown is exactly at the boundary — operator must be < not <=); \
         got Err: {:?}",
        result.err()
    );
}

/// evaluate_heal rejects when one ms remains on the cooldown.
/// kills: missing cooldown check entirely (always returns Ok), or an off-by-one
/// where the impl uses `< cooldown - 1` instead of `< cooldown`.
#[test]
fn evaluate_heal_rejects_when_within_cooldown() {
    // elapsed = HEAL_TEST_COOLDOWN_MS - 1 → one ms short of the boundary → must reject.
    let result = evaluate_heal(0, HEAL_TEST_COOLDOWN_MS - 1, HEAL_TEST_COOLDOWN_MS);
    assert!(
        result.is_err(),
        "evaluate_heal(last=0, now=HEAL_TEST_COOLDOWN_MS-1, cooldown=HEAL_TEST_COOLDOWN_MS) must be Err \
         (cooldown not yet elapsed — exactly one ms short of the boundary); \
         got Ok: {:?}",
        result.ok()
    );
}

/// A last_heal_at_ms in the future (relative to now) is refused — it never
/// bypasses the gate. elapsed = 0i64.saturating_sub(10_000) = -10_000, which is
/// < HEAL_TEST_COOLDOWN_MS → Err.
/// kills: an impl that reads the negative elapsed as unsigned, or that returns
/// Ok whenever last > now. Wrapping or unchecked subtraction also gives -10_000
/// here, so this test does not tell it apart from saturation: the two differ
/// only when the true difference falls outside the i64 range.
#[test]
fn evaluate_heal_rejects_future_last_heal() {
    // now = 0, last_heal_at_ms = 10_000 (last heal is "in the future" relative to now).
    // elapsed = 0i64.saturating_sub(10_000) = -10_000 < HEAL_TEST_COOLDOWN_MS → Err.
    // Safe direction: over-reject acceptable; gate bypass by a future timestamp is never OK.
    let result = evaluate_heal(10_000, 0, HEAL_TEST_COOLDOWN_MS);
    assert!(
        result.is_err(),
        "evaluate_heal(last=10_000, now=0, cooldown=HEAL_TEST_COOLDOWN_MS) must be Err \
         (last_heal_at_ms is in the future relative to now — safe-direction: \
         over-reject is fine, but the gate must never be bypassed); \
         got Ok: {:?}",
        result.ok()
    );
}

/// CARE_COOLDOWN_MS must equal exactly 6 hours in milliseconds (21_600_000).
///
/// Kills the `*` operator mutations in `game_core::CARE_COOLDOWN_MS`'s
/// `6 * 60 * 60 * 1000` initializer:
///   - replace a `*` with `+`: e.g. 6 + 60 * 60 * 1000 = 3_600_006 (wrong)
///   - replace a `*` with `/`: e.g. 6 / 60 * 60 * 1000 = 0 (wrong, int division)
///
/// Behavioral assertion: the cooldown policy is exactly 6 hours (21_600_000 ms).
/// A wrong constant means players can care every few milliseconds or effectively never.
#[test]
fn care_cooldown_ms_is_six_hours_in_milliseconds() {
    assert_eq!(
        CARE_COOLDOWN_MS, 21_600_000i64,
        "CARE_COOLDOWN_MS must be exactly 6 hours (21,600,000 ms); \
         any mutation of the `*` operators in `6 * 60 * 60 * 1000` produces a wrong value. \
         Kills: replace a * with + (→ e.g. 3,600,006 ms ≈ 1 h), replace a * with / (→ e.g. 0 ms — always free). \
         The cooldown policy is 6h = 6 * 60 * 60 * 1000 ms."
    );
}

// ===========================================================================
// Care and train must be blocked mid-battle
//
// EARS criterion: WHEN a player calls `care` or `train` WHILE they are in an
// Ongoing battle in EITHER role (side-A wild/PvP or side-B PvP), THE SYSTEM
// SHALL reject with Err("cannot care/train during an ongoing battle").
//
// Rationale: a mid-battle `train` raises ev_hp → the level-up heal formula
// `level_up_healed_hp(current_hp, snapshot_old_max, live_new_max)` grants
// extra HP proportional to the EV bump, creating a bounded HP-laundering path
// (see ADR-0136 §2 and Test 4 differential below).
//
// ===========================================================================

/// Minimal Battle row builder.
/// Only `state.outcome` and `opponent_identity` are read by
/// `is_in_ongoing_battle_either_role`; teams can be empty.
fn ongoing_battle(
    player: spacetimedb::Identity,
    opponent: spacetimedb::Identity,
) -> crate::schema::Battle {
    crate::schema::Battle {
        battle_id: 1,
        player_identity: player,
        opponent_identity: opponent,
        state: game_core::BattleState {
            side_a: game_core::BattleSide {
                active: 0,
                team: vec![],
            },
            side_b: game_core::BattleSide {
                active: 0,
                team: vec![],
            },
            outcome: game_core::BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        },
        party_monster_ids: vec![],
        opponent_monster_ids: vec![],
        created_at_ms: 0,
    }
}

/// both-role predicate scenarios: pins the semantics that the
/// guard relies on.
///
/// Four sub-assertions covering:
///   (a) Wild side-A: player arm fires on an Ongoing wild battle → true.
///   (b) PvP side-B: opponent arm fires when `me` is non-WILD opponent → true.
///   (c) No battle: both arms empty → false.
///   (d) Wild sentinel as opponent: opponent arm skips WILD_IDENTITY → false.
///
/// Kills any regression to `is_in_ongoing_battle_either_role` that:
///   - drops the opponent arm (b fails → false instead of true).
///   - drops the `!= WILD_IDENTITY` refinement (d fails → true instead of false).
///   - returns always-true (c fails).
///   - returns always-false (a fails).
#[test]
fn both_role_predicate_scenarios() {
    let me = spacetimedb::Identity::from_byte_array([7u8; 32]);
    let other = spacetimedb::Identity::from_byte_array([3u8; 32]);
    let wild = crate::WILD_IDENTITY;

    // (a) Wild side-A: `me` is player_identity of an Ongoing wild battle.
    // Player arm fires; opponent arm empty.
    let row_a = ongoing_battle(me, wild);
    assert!(
        crate::guards::is_in_ongoing_battle_either_role(
            std::iter::once(&row_a),
            std::iter::empty::<&crate::schema::Battle>(),
        ),
        "ptc5a Test 3(a) FAIL: player arm with Ongoing wild battle must return true; \
         kills: dropped-player-arm impl"
    );

    // (b) PvP side-B: `me` is opponent_identity of an Ongoing PvP battle (non-WILD opponent).
    // Player arm empty; opponent arm fires because `me` != WILD_IDENTITY.
    let row_b = ongoing_battle(other, me);
    assert!(
        crate::guards::is_in_ongoing_battle_either_role(
            std::iter::empty::<&crate::schema::Battle>(),
            std::iter::once(&row_b),
        ),
        "ptc5a Test 3(b) FAIL: opponent arm with Ongoing battle where opponent==me (non-WILD) \
         must return true; kills: dropped-opponent-arm impl (the ADR-0122 gap)"
    );

    // (c) No battle: both arms empty → false.
    assert!(
        !crate::guards::is_in_ongoing_battle_either_role(
            std::iter::empty::<&crate::schema::Battle>(),
            std::iter::empty::<&crate::schema::Battle>(),
        ),
        "ptc5a Test 3(c) FAIL: empty both arms must return false; kills: always-true impl"
    );

    // (d) Wild sentinel as opponent: opponent arm has row with opponent==WILD_IDENTITY.
    // The `!= WILD_IDENTITY` refinement must skip this row → false.
    let row_d = ongoing_battle(other, wild);
    assert!(
        !crate::guards::is_in_ongoing_battle_either_role(
            std::iter::empty::<&crate::schema::Battle>(),
            std::iter::once(&row_d),
        ),
        "ptc5a Test 3(d) FAIL: opponent arm with opponent==WILD_IDENTITY must return false; \
         pins the != WILD_IDENTITY refinement (ADR-0122 D1); \
         kills: impl that drops the wild-sentinel exclusion"
    );
}

/// differential level-up-heal: documents the magnitude of the
/// HP-laundering vector that the guard closes.
///
/// A mid-battle `train` bumps ev_hp by 64 EV. When the monster then levels up
/// inside the battle, `level_up_healed_hp(current_hp, snapshot_old_max, live_new_max)`
/// uses the LIVE (post-train) new_max rather than the snapshot (pre-train) new_max —
/// granting extra HP beyond what an unmodified level-up would provide.
///
/// Assertion 1: `healed_laundered > healed_baseline` — the mid-battle EV bump
/// WOULD inflate the in-battle level-up heal (the vector is real and bounded).
///
/// Assertion 2: `is_in_ongoing_battle_either_role` returns true for a wild-battle
/// scenario — the guard REJECTS care/train mid-battle, so the laundered value
/// is unreachable and post-level-up current_hp cannot exceed `healed_baseline`.
#[test]
fn differential_level_up_heal_documents_laundering_vector() {
    use game_core::combat::xp::level_up_healed_hp;
    use game_core::derive_stats;

    let base = train_base(); // Bulbasaur-like: hp=45
    let ivs = train_ivs(); // all 15
    let nature = train_hardy(); // neutral (no modifier)
    let lv50 = train_lv50(); // Level 50
    let lv51 = game_core::Level::new(51).unwrap();

    let untrained = game_core::EVs::zero();
    // 64 EV in HP — the amount a single training session grants (common food amount).
    let trained = game_core::EVs::new(64, 0, 0, 0, 0, 0).unwrap();

    // HP at battle start (level 50, no EVs yet — the snapshot the server should use).
    let snapshot_old_max = derive_stats(&base, &ivs, &untrained, &nature, lv50).hp;

    // Level-up HP WITHOUT mid-battle train (the legitimate path).
    let baseline_new_max = derive_stats(&base, &ivs, &untrained, &nature, lv51).hp;

    // Level-up HP WITH mid-battle train applied (the illegitimate laundering path).
    let laundered_new_max = derive_stats(&base, &ivs, &trained, &nature, lv51).hp;

    let current_hp: u16 = 20; // low HP — monster took damage in battle

    let healed_baseline = level_up_healed_hp(current_hp, snapshot_old_max, baseline_new_max);
    let healed_laundered = level_up_healed_hp(current_hp, snapshot_old_max, laundered_new_max);

    // Assertion 1: the laundering path grants strictly MORE HP — the vector is real.
    assert!(
        healed_laundered > healed_baseline,
        "ptc5a Test 4 assertion 1 FAIL: expected healed_laundered ({}) > healed_baseline ({}); \
         with ev_hp bumped from 0 to 64 before level-up, derive_stats produces a larger stat_hp \
         → level_up_healed_hp grants extra HP proportional to the EV delta. \
         This quantifies the laundering vector (ADR-0136 §2). \
         [snapshot_old_max={}, baseline_new_max={}, laundered_new_max={}]",
        healed_laundered,
        healed_baseline,
        snapshot_old_max,
        baseline_new_max,
        laundered_new_max,
    );

    // Assertion 2: the guard rejects the caller mid-battle (closure).
    // A player in a wild Ongoing battle cannot invoke care/train, so `laundered_new_max`
    // is unreachable and in-battle current_hp cannot exceed `healed_baseline` after level-up.
    let me = spacetimedb::Identity::from_byte_array([7u8; 32]);
    let wild_row = ongoing_battle(me, crate::WILD_IDENTITY);
    assert!(
        crate::guards::is_in_ongoing_battle_either_role(
            std::iter::once(&wild_row),
            std::iter::empty::<&crate::schema::Battle>(),
        ),
        "ptc5a Test 4 assertion 2 FAIL: is_in_ongoing_battle_either_role must return true \
         for a player in an Ongoing wild battle — the guard REJECTS care/train mid-battle \
         (ADR-0136 closure), ensuring the laundered HP value ({}) is unreachable and \
         post-level-up current_hp cannot exceed the no-mid-train baseline ({}). \
         ptc5a-2 differential: extra heal = {} HP.",
        healed_laundered,
        healed_baseline,
        healed_laundered.saturating_sub(healed_baseline),
    );
}

// ###########################################################################
// EG2 — the essence-graph raising layer.
//
// SHAPE OF THE SUITE. The ms-level accrual rule is exercised DIRECTLY on the pure
// `apply_quality_time_credit(&mut Monster, now)` seam with hand-built rows.
//
// NOTE ON THE CONSTANTS. ADR-0175 calls all five pacing magnitudes playtest
// placeholders and the SHAPE the decision. The hand-computed expectations below
// are written against the placeholder values, so each value is pinned exactly
// ONCE, in the test whose arithmetic depends on it, with a `RETUNE` note —
// retuning is then a deliberate two-line edit (constant + its one pin), never a
// silent behaviour change. Everything else references the consts symbolically.
// Exception: ESSENCE_SOFT_CAP is game-core SSOT and is pinned there
// too; the RETUNE note in its soft-cap clamp test below names those pins.
// ###########################################################################

use crate::schema::Monster;
use game_core::Affinity;

/// One UTC day in ms — the `day(ms) = ms / 86_400_000` bucket ADR-0175 D1 uses
/// for the Quality-Time daily window. Spelled locally so the fixtures below can
/// straddle a day boundary on purpose.
const EG2_DAY_MS: i64 = 86_400_000;

/// A Quality-Time anchor sitting 1 h into UTC day 10 — far enough from both day
/// edges that every "same day" fixture below genuinely stays inside one day.
const QT_ANCHOR: i64 = 10 * EG2_DAY_MS + 3_600_000;

/// A `Monster` row with boring, known values in every column.
///
/// Distinct nonzero stats mean an accidental write to the wrong column shows up
/// as a value mismatch rather than a silent pass. Mirrors the shape
/// `marshal_tests.rs::m7b_test_monster_row` uses; kept local because that one is
/// private to its own module.
fn eg2_monster() -> Monster {
    Monster {
        monster_id: 77,
        owner_identity: spacetimedb::Identity::from_byte_array([9u8; 32]),
        species_id: 1,
        nickname: "Quill".to_string(),
        level: 12,
        xp: 340,
        iv_hp: 11,
        iv_attack: 12,
        iv_defense: 13,
        iv_speed: 14,
        iv_sp_attack: 15,
        iv_sp_defense: 16,
        nature_kind: NatureKind::Hardy,
        ev_hp: 4,
        ev_attack: 8,
        ev_defense: 12,
        ev_speed: 16,
        ev_sp_attack: 20,
        ev_sp_defense: 24,
        stat_hp: 120,
        stat_attack: 55,
        stat_defense: 45,
        stat_speed: 70,
        stat_sp_attack: 50,
        stat_sp_defense: 40,
        current_hp: 90,
        party_slot: 0,
        last_care_at_ms: 0,
        essence_fire: 0,
        essence_water: 0,
        essence_plant: 0,
        essence_electric: 0,
        essence_earth: 0,
        essence_wind: 0,
        essence_light: 0,
        essence_dark: 0,
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
        last_essence_train_at_ms: 0,
    }
}

/// A `Monster` row whose four Quality-Time columns carry exactly the given
/// state: `(anchor, window_ms, accum_ms, ticks_total)`.
fn qt_monster(anchor: i64, window_ms: u32, accum_ms: u32, ticks_total: u32) -> Monster {
    let mut m = eg2_monster();
    m.quality_time_window_start_ms = anchor;
    m.quality_time_window_ms = window_ms;
    m.quality_time_accum_ms = accum_ms;
    m.quality_time_ticks_total = ticks_total;
    m
}

/// The four Quality-Time columns as one tuple, for whole-state assertions:
/// `(window_start_ms, window_ms, accum_ms, ticks_total)`.
///
/// Asserting the WHOLE tuple (not one field at a time) is what makes the
/// "nothing else moved" claims in the tests below real teeth: an impl that
/// credits the right ticks while also clobbering the day window fails.
fn qt_state(m: &Monster) -> (i64, u32, u32, u32) {
    (
        m.quality_time_window_start_ms,
        m.quality_time_window_ms,
        m.quality_time_accum_ms,
        m.quality_time_ticks_total,
    )
}

/// The 8 flat essence columns in `Affinity::ALL` order (Fire..Dark).
fn essence_columns(m: &Monster) -> [u32; 8] {
    [
        m.essence_fire,
        m.essence_water,
        m.essence_plant,
        m.essence_electric,
        m.essence_earth,
        m.essence_wind,
        m.essence_light,
        m.essence_dark,
    ]
}

/// A crystalized-essence `ItemDef` (the EG3-6 shape: essence fields set, both
/// other roles `None` per validation rule R9).
fn essence_item(affinity: Affinity, amount: u32) -> game_core::ItemDef {
    game_core::ItemDef {
        id: 4,
        name: "Tidewell Shard".to_string(),
        description: "A crystalized shard humming with essence.".to_string(),
        recruit_bonus: 0,
        train_stat: None,
        train_amount: 0,
        sell_price: 200,
        cure_status: None,
        essence_affinity: Some(affinity),
        essence_amount: amount,
    }
}

/// A TRAINING-food `ItemDef` — a perfectly valid item that is NOT crystalized
/// essence (`essence_affinity: None`). The EG2-10 wrong-item fixture.
fn training_food_item() -> game_core::ItemDef {
    game_core::ItemDef {
        id: 2,
        name: "Protein Cube".to_string(),
        description: "Focus-training food.".to_string(),
        recruit_bonus: 0,
        train_stat: Some(StatKind::Attack),
        train_amount: 64,
        sell_price: 40,
        cure_status: None,
        essence_affinity: None,
        essence_amount: 0,
    }
}

// ===========================================================================
// `apply_quality_time_credit`: bounded-gap active-playtime
//
// The rule, restated from ADR-0175 D1 (this is the contract the 10 tests below
// encode, in the order the impl must evaluate it):
//   anchor = quality_time_window_start_ms; gap = now.saturating_sub(anchor)
//   now < anchor                 → re-anchor only, no credit, true
//   gap < QT_MIN_WRITE_GAP_MS    → NOTHING mutated (anchor KEPT), false
//   gap > QT_IDLE_GAP_MS         → re-anchor only, no credit, true
//   else: day(now) != day(anchor) ⇒ window_ms = 0
//         creditable = min(gap, QT_DAILY_CAP_MS - window_ms), floored at 0
//         creditable == 0 ⇒ re-anchor only, true
//         window_ms += c; accum_ms += c;
//         ticks_total = ticks_total.saturating_add(accum_ms / QT_TICK_MS);
//         accum_ms %= QT_TICK_MS; anchor = now; true
// ===========================================================================

/// A call at EXACTLY the anchor is the zero-gap no-op, not the backwards-clock
/// branch: nothing is mutated and it reports `false` (no row write).
///
/// kills: the backwards-clock test widened from `<` to `<=` (a same-instant
/// call reports a write).
#[test]
fn a_call_at_the_anchor_is_a_no_op() {
    let mut m = qt_monster(QT_ANCHOR, 1_000, 17_000, 7);
    assert!(
        !apply_quality_time_credit(&mut m, QT_ANCHOR),
        "a zero gap writes nothing"
    );
    assert_eq!(qt_state(&m), (QT_ANCHOR, 1_000, 17_000, 7));
}

/// A gap inside the idle window credits, converts whole ticks, and
/// re-anchors.
///
/// kills: an impl that never advances the anchor (every later call would
///        re-credit the same elapsed span — unbounded free ticks); an impl that
///        converts ms to ticks with the wrong divisor; an impl that banks the
///        credit in `accum_ms` but never converts it to a tick.
#[test]
fn credits_gap_within_idle_window() {
    // RETUNE: this fixture's "60 s ⇒ exactly 1 tick" arithmetic is the ONLY
    // place QT_TICK_MS's value is pinned. Change both together, deliberately.
    assert_eq!(
        QT_TICK_MS, 60_000,
        "fixture precondition (ADR-0175 D1): 1 tick == 1 active minute"
    );

    let now = QT_ANCHOR + 60_000;
    let mut m = qt_monster(QT_ANCHOR, 0, 0, 0);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(
        wrote,
        "a credited call must return true so the ctx shell writes the row back"
    );
    assert_eq!(
        qt_state(&m),
        (now, 60_000, 0, 1),
        "TEETH (EG2-8, ADR-0175 D1): a 60 s gap inside the idle window must \
         credit 60 s to the day window, convert to exactly 1 tick, leave a 0 ms \
         remainder, and RE-ANCHOR to `now`. Expected \
         (anchor, window_ms, accum_ms, ticks) = (now, 60_000, 0, 1)."
    );
}

/// EG2-8 / EG2-9 (the no-idle-accrual invariant at the unit level): a gap LONGER
/// than `QT_IDLE_GAP_MS` credits NOTHING — the player was away.
///
/// This is the unit-level half of the no-idle-accrual invariant: the `nh`
/// time-skip test at the end of this file proves the SCHEDULED tick grows
/// nothing, and this proves that even a genuine player call cannot launder
/// away-from-keyboard time into Quality Time.
///
/// kills: an impl with no idle bound at all (10 idle minutes would credit 10
///        ticks — leave the game running overnight and the top Quality-Time tier
///        arrives free); an impl that clamps the gap to the idle bound instead of
///        dropping it (would still credit 2 ticks here).
#[test]
fn reanchors_without_credit_beyond_idle_gap() {
    // RETUNE: the only pin of QT_IDLE_GAP_MS's value (see credits_gap... above).
    assert_eq!(
        QT_IDLE_GAP_MS, 120_000,
        "fixture precondition (ADR-0175 D1): 2 min of silence means 'away'"
    );

    let now = QT_ANCHOR + 600_000; // 10 minutes — far beyond the idle bound.
    let mut m = qt_monster(QT_ANCHOR, 1_000, 17_000, 7);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(
        wrote,
        "the re-anchor must be persisted (true) — otherwise the stale anchor \
         makes the NEXT call look idle too, and an idle bound that never resets \
         locks the monster out of Quality Time forever"
    );
    assert_eq!(
        qt_state(&m),
        (now, 1_000, 17_000, 7),
        "TEETH (EG2-8/EG2-9, ADR-0175 D1): a gap beyond QT_IDLE_GAP_MS must move \
         the anchor to `now` and change NOTHING else — no window, no accum, no \
         ticks. Idle time NEVER credits."
    );
}

/// The first-ever call on a fresh monster (anchor 0) only anchors.
///
/// A brand-new row carries `quality_time_window_start_ms = 0`, so the gap is the
/// whole Unix epoch — it lands in the idle branch BY CONSTRUCTION.
///
/// kills: an impl that special-cases anchor 0 by crediting the elapsed span —
///        `now / QT_TICK_MS` is ~29 million ticks, so the very first `care` would
///        saturate `quality_time_ticks_total` and hand out the top Quality-Time
///        tier to a monster that has never been played with.
#[test]
fn first_call_only_anchors() {
    let now = 1_700_000_000_000i64; // a realistic wall clock, ~2023-11.
    let mut m = qt_monster(0, 0, 0, 0);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(wrote, "the first call must persist its fresh anchor");
    assert_eq!(
        qt_state(&m),
        (now, 0, 0, 0),
        "TEETH (EG2-8, ADR-0175 D1): the first-ever call must ONLY anchor — zero \
         window, zero accum, zero ticks. The epoch-sized gap is idle by \
         construction, not a jackpot."
    );
}

/// A backwards server clock re-anchors and credits nothing.
///
/// The `now < anchor` test must be evaluated FIRST — before the min-write-gap
/// test — because `now.saturating_sub(anchor)` on i64 is negative for a
/// backwards clock (-10_000 here), which is below `QT_MIN_WRITE_GAP_MS` and
/// would otherwise be read as "sub-threshold, keep the anchor".
///
/// kills: an impl that orders the min-write-gap check first — the anchor stays
///        in the FUTURE, so every later call keeps reading a negative gap and
///        the monster silently stops earning Quality Time until wall-clock time
///        catches up. Wrapping or unchecked subtraction gives the same -10_000
///        gap, so an impl using it without the `now < anchor` branch fails the
///        same way.
#[test]
fn reanchors_on_backwards_clock() {
    let now = QT_ANCHOR - 10_000; // the server clock stepped backwards.
    let mut m = qt_monster(QT_ANCHOR, 500, 1_234, 3);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(
        wrote,
        "the backwards-clock re-anchor must be persisted (true) — leaving a \
         future anchor in the row is the lockout described above"
    );
    assert_eq!(
        qt_state(&m),
        (now, 500, 1_234, 3),
        "TEETH (EG2-8, ADR-0175 D1): `now < anchor` must re-anchor to `now` and \
         change NOTHING else. Expected the anchor to move BACK to now={now}."
    );
}

/// Credit accumulates across calls and converts to whole ticks, keeping
/// the sub-tick remainder.
///
/// Two sub-cases: one that lands exactly on a tick boundary, and one that must
/// leave a nonzero remainder behind.
///
/// kills: an impl that zeroes `accum_ms` after conversion instead of taking the
///        remainder (sub-case B would lose 50 s of real playtime EVERY call —
///        a monster played in short bursts could never tick); an impl that
///        converts the GAP alone and ignores the banked accumulator (sub-case A
///        would produce 1 tick, not 2).
#[test]
fn converts_whole_ticks_and_keeps_remainder() {
    // A: 50 s banked + a 70 s gap = 120 s ⇒ exactly 2 ticks, remainder 0.
    let now_a = QT_ANCHOR + 70_000;
    let mut a = qt_monster(QT_ANCHOR, 0, 50_000, 0);
    assert!(apply_quality_time_credit(&mut a, now_a));
    assert_eq!(
        qt_state(&a),
        (now_a, 70_000, 0, 2),
        "TEETH (EG2-8): 50_000 ms banked + a 70_000 ms gap is 120_000 ms of \
         active time — exactly 2 ticks with a 0 ms remainder. An impl that \
         converts only the gap would report 1."
    );

    // B: 10 s banked + a 100 s gap = 110 s ⇒ 1 tick, remainder 50 s.
    let now_b = QT_ANCHOR + 100_000;
    let mut b = qt_monster(QT_ANCHOR, 0, 10_000, 4);
    assert!(apply_quality_time_credit(&mut b, now_b));
    assert_eq!(
        qt_state(&b),
        (now_b, 100_000, 50_000, 5),
        "TEETH (EG2-8): 10_000 + 100_000 = 110_000 ms is 1 whole tick with a \
         50_000 ms REMAINDER that must be carried, not discarded. An impl that \
         resets accum_ms to 0 silently burns 50 s of real playtime here."
    );
}

/// A sub-threshold gap is a PURE no-op that returns false — and the kept
/// anchor means the batched time is credited in full by the next call.
///
/// The hot path is `enqueue_move`, which fires roughly once per tile-step for
/// EVERY party monster; without this gate each step would write up to 6 monster
/// rows plus their public projections. Returning false is what lets the ctx shell
/// skip the DB write entirely.
///
/// kills: (a) an impl that re-anchors on the sub-threshold call (it would return
///        the right `false` but silently DISCARD 3 s of real playtime per call —
///        under sustained movement almost all Quality Time would evaporate);
///        (b) an impl that returns true (a DB write on every single step, the
///        exact churn the threshold exists to prevent).
#[test]
fn below_min_write_gap_is_a_pure_noop_returning_false() {
    // RETUNE: the only pin of QT_MIN_WRITE_GAP_MS's value.
    assert_eq!(
        QT_MIN_WRITE_GAP_MS, 5_000,
        "fixture precondition (ADR-0175 D1): sub-5 s calls batch, never write"
    );

    let mut m = qt_monster(QT_ANCHOR, 4_000, 3_000, 2);

    // Call 1 — 3 s after the anchor: below the write threshold.
    let wrote = apply_quality_time_credit(&mut m, QT_ANCHOR + 3_000);
    assert!(
        !wrote,
        "TEETH (EG2-8, ADR-0175 D1): a sub-QT_MIN_WRITE_GAP_MS call must return \
         FALSE so the caller performs no DB write at all"
    );
    assert_eq!(
        qt_state(&m),
        (QT_ANCHOR, 4_000, 3_000, 2),
        "TEETH (EG2-8, ADR-0175 D1): the sub-threshold call must mutate NOTHING \
         — the ANCHOR ESPECIALLY must stay at its old value so the skipped time \
         batches instead of being lost"
    );

    // Call 2 — 10 s after the ORIGINAL anchor: the full 10 s must credit.
    let now2 = QT_ANCHOR + 10_000;
    let wrote2 = apply_quality_time_credit(&mut m, now2);
    assert!(
        wrote2,
        "a 10 s gap is above the write threshold — must return true"
    );
    assert_eq!(
        qt_state(&m),
        (now2, 14_000, 13_000, 2),
        "TEETH (EG2-8, ADR-0175 D1): the follow-up call must credit the FULL \
         10_000 ms measured from the ORIGINAL anchor (window 4_000+10_000, accum \
         3_000+10_000). An impl that re-anchored on the skipped call would credit \
         only 7_000 ms here — 3 s of real playtime lost per sub-threshold call."
    );
}

/// A gap of EXACTLY `QT_MIN_WRITE_GAP_MS` CREDITS — the no-write rule is
/// strict `<`, so the threshold value itself is on the crediting side.
///
/// Deliberately the same starting row as
/// `below_min_write_gap_is_a_pure_noop_returning_false` so the pair brackets the
/// boundary: at +3_000 ms nothing happens at all, at +5_000 ms the full 5 s
/// credits. Both directions of the comparison are now pinned, exactly as
/// `cooldown_boundary_exact_is_ok` / `cooldown_boundary_one_ms_before_is_err`
/// bracket the care cooldown.
///
/// kills: a `<=` written where ADR-0175 D1 specifies `<` — the sub-threshold
///        branch would swallow this call, returning false and dropping 5 s of
///        real playtime on a call that is supposed to be a normal credit. That
///        mutant is invisible to every other test in this file: the sibling test
///        below the threshold and the crediting tests well above it both pass
///        under it.
#[test]
fn min_write_gap_boundary_exactly_credits() {
    let now = QT_ANCHOR + QT_MIN_WRITE_GAP_MS;
    let mut m = qt_monster(QT_ANCHOR, 4_000, 3_000, 2);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(
        wrote,
        "TEETH (EG2-8, ADR-0175 D1): a gap of EXACTLY QT_MIN_WRITE_GAP_MS is NOT \
         below the threshold (the rule is `gap < QT_MIN_WRITE_GAP_MS`), so this \
         call must credit and return true"
    );
    assert_eq!(
        qt_state(&m),
        (now, 9_000, 8_000, 2),
        "TEETH (EG2-8, ADR-0175 D1): the boundary gap must credit the FULL \
         5_000 ms (window 4_000+5_000, accum 3_000+5_000, still short of a tick) \
         and re-anchor. A `<=` in the threshold test leaves the row untouched at \
         (QT_ANCHOR, 4_000, 3_000, 2)."
    );
}

/// once the day window is full, a further gap credits
/// nothing AND writes nothing: `apply_quality_time_credit` must return `false`
/// with the row completely untouched.
///
/// THE DEFECT THIS NOW GATES. The capped branch re-anchors
/// and returns `true`, so `accrue_quality_time` performs an
/// unconditional private-row update whose ONLY change is an invisible clock
/// anchor — no tick, no window, no accum, nothing a player or a gate can
/// observe. On the hottest reducer in the game, roughly one
/// call per tile-step per party monster — that is a wasted row write every ~5 s
/// per party monster for the whole remainder of the UTC day, for every capped
/// monster. THE FIX: `return false` in that branch, and do NOT re-anchor.
///
/// THE OLD `kills:` RATIONALE, AND WHY IT DOES NOT BLOCK THE FIX. It read: an
/// impl that keeps the old anchor when capped leaves a stale anchor that "makes
/// the next call look IDLE, so the first post-midnight gap would be dropped
/// instead of credited". That is NOT refuted — it is BOUNDED, and the bound is
/// what makes the trade sound:
///
///   1. MUTUAL EXCLUSION (independently re-verified in the hardening round over
///      ~500M call evaluations, never once violated). `creditable ==
///      gap.min(headroom)` and `gap >= QT_MIN_WRITE_GAP_MS = 5_000 > 0` at this
///      point, so `creditable == 0` iff `headroom == 0` iff `window_ms >= CAP`.
///      The day-rollover branch of `apply_quality_time_credit` (the
///      `day_epoch_utc(now) != day_epoch_utc(anchor)` test) sets `window_ms = 0`, which
///      forces `headroom == CAP` and therefore `creditable > 0`. The two branches
///      can NEVER both be taken on one call, so `return false` here drops exactly
///      ONE mutation — the re-anchor — and can never suppress a day reset.
///   2. THE RESIDUAL IS BOUNDED AT <= 4 QT TICKS, IN EITHER DIRECTION, PER UTC
///      ROLLOVER.
///      An independent Python port
///      searching ~500M call evaluations found divergence up to +/-4. Minimised
///      witness: 44 calls across one UTC rollover with `anchor = 83_466_084`,
///      `accum = 34_456`, `window = QT_DAILY_CAP_MS` — old behaviour credits 0
///      ticks, new credits 3. Four ticks, both directions, per rollover, against
///      an unconditional hot-path row write per party monster per ~5 s for the
///      rest of every capped day.
///   3. THE SURVIVING ROLLOVER PATH IS INDEPENDENTLY TESTED.
///      [`daily_cap_resets_on_next_utc_day`] (below) exercises a real
///      day-straddling credit and is UNCHANGED by this slice, as is
///      [`daily_cap_resets_after_an_idle_overnight_gap`], which owns the common
///      "capped, gone overnight, back the next day" shape.
///
/// Anchor staleness is separately bounded by the idle branch — see
/// [`capped_and_active_still_reanchors_at_the_idle_bound`], which brackets that
/// bound exactly.
///
/// kills: (a) an impl with no daily cap at all (the 60 s gap would credit another
///        tick); (b) the SHIPPED capped branch, which re-anchors and returns
///        `true` — a pure hot-path row write with no observable effect; (c) a
///        half fix that returns `false` but still re-anchors (the caller skips the
///        write, so the in-memory re-anchor is silently discarded and the two
///        disagree about the row's state — the anchor assertion catches it).
#[test]
fn daily_cap_stops_credit() {
    // RETUNE: the only pin of QT_DAILY_CAP_MS's value.
    assert_eq!(
        QT_DAILY_CAP_MS, 7_200_000,
        "fixture precondition (ADR-0175 D1): 2 h of credit per UTC day"
    );
    let cap = u32::try_from(QT_DAILY_CAP_MS)
        .expect("QT_DAILY_CAP_MS must fit the u32 quality_time_window_ms column");

    let now = QT_ANCHOR + 60_000; // same UTC day as the anchor.
    assert_eq!(
        QT_ANCHOR / EG2_DAY_MS,
        now / EG2_DAY_MS,
        "fixture sanity (12r-e E3): the call must stay INSIDE the anchor's UTC day \
         — a rollover would reset the window and make `creditable` positive, so \
         this fixture would never reach the capped branch at all"
    );
    assert!(
        now - QT_ANCHOR <= QT_IDLE_GAP_MS,
        "fixture sanity (12r-e E3): the gap must stay within the idle bound, or the \
         idle branch would return before the capped branch is ever evaluated"
    );

    let mut m = qt_monster(QT_ANCHOR, cap, 0, 120);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(
        !wrote,
        "TEETH (12r-e E3): a call whose creditable amount is 0 (day window already \
         at QT_DAILY_CAP_MS) must return FALSE so `accrue_quality_time` performs NO \
         DB write. RED at HEAD: it returns true, and the ctx shell then runs an \
         unconditional `ctx.db.monster().monster_id().update(m)` that changes \
         only the invisible clock anchor — on `movement.rs:181`, the hottest reducer in the game, that is \
         one wasted row write per party monster per ~5 s for the rest of the UTC \
         day. The re-anchor it persists buys at most 4 QT ticks in either \
         direction across a single UTC rollover (measured over ~500M call \
         evaluations; an earlier estimate of 2 was wrong), and the day-reset branch \
         is mutually exclusive with this one, so nothing else is lost — see this \
         test's doc block for the proof and the minimised witness."
    );
    assert_eq!(
        qt_state(&m),
        (QT_ANCHOR, cap, 0, 120),
        "TEETH (12r-e E3): the capped call must mutate NOTHING — the ANCHOR \
         ESPECIALLY must stay at its old value. Returning `false` while still \
         re-anchoring in place is the worst of both worlds: the caller skips the \
         write, so the mutation is discarded anyway, and the next reader of this \
         `&mut Monster` sees an anchor the database never received. RED at HEAD, \
         which reads (QT_ANCHOR + 60_000, cap, 0, 120). (EG2-8 still holds too: \
         with the window at QT_DAILY_CAP_MS, ticks and accum must not move — one \
         marathon session must not walk the whole tier ladder.)"
    );
}

/// a capped monster's anchor staleness is bounded by
/// the IDLE branch, and the bound is EXACTLY `QT_IDLE_GAP_MS`.
///
/// This is what replaces the property [`daily_cap_stops_credit`]'s old
/// `assert!(wrote)` was reaching for. That assertion tried to guarantee "a capped
/// row's anchor never goes stale"; it bought that with an unconditional hot-path
/// row write. The real guarantee — the one that costs nothing — is that staleness
/// is CAPPED: once the gap exceeds `QT_IDLE_GAP_MS` the idle branch
/// re-anchors and returns `true`, entirely independently of
/// the daily cap. So a capped monster's anchor can never lag `now` by more than
/// `QT_IDLE_GAP_MS` while the player is still playing.
///
/// The test BRACKETS the bound with two calls on identical fresh capped rows, so
/// it pins the comparator's strictness rather than merely observing a re-anchor:
///
/// - `gap == QT_IDLE_GAP_MS` — NOT idle (the rule is strict `>`), so it falls
///   through to the capped branch: `false`, nothing moves at all, staleness
///   still growing.
/// - `gap == QT_IDLE_GAP_MS + 1` — idle: `true`, the anchor moves to `now`, and
///   still no credit, because idle time never credits.
///
/// kills: (a) a fix that also swallows the IDLE branch's re-anchor for capped
///        rows — the anchor would then never advance while capped, staleness
///        would be unbounded, and after midnight the row would look idle forever;
///        (b) an idle comparator written `>=`, which would make the bound
///        `QT_IDLE_GAP_MS - 1` and is invisible to the second half alone;
///        (c) an idle branch that credits (the window/accum/ticks equality).
#[test]
fn capped_and_active_still_reanchors_at_the_idle_bound() {
    let cap = u32::try_from(QT_DAILY_CAP_MS)
        .expect("QT_DAILY_CAP_MS must fit the u32 quality_time_window_ms column");

    let at_bound = QT_ANCHOR + QT_IDLE_GAP_MS;
    let past_bound = QT_ANCHOR + QT_IDLE_GAP_MS + 1;
    assert_eq!(
        QT_ANCHOR / EG2_DAY_MS,
        past_bound / EG2_DAY_MS,
        "fixture sanity (12r-e E3): both calls must stay inside the anchor's UTC \
         day — a rollover would zero the window and neither call would be capped"
    );

    // --- Exactly AT the bound: not idle, capped ⇒ no write, nothing moves ----
    let mut at = qt_monster(QT_ANCHOR, cap, 0, 120);
    let wrote_at = apply_quality_time_credit(&mut at, at_bound);
    assert!(
        !wrote_at,
        "TEETH (12r-e E3, lower bracket): a gap of EXACTLY QT_IDLE_GAP_MS is NOT \
         idle (the rule is strict `gap > QT_IDLE_GAP_MS`), so a capped row falls \
         through to the daily-cap branch and must return FALSE — no DB write. RED \
         at HEAD: it returns true after re-anchoring. This half is what makes the \
         bound TIGHT: without it, `capped rows re-anchor` would be satisfied by an \
         impl that re-anchors everywhere and the second half would prove nothing \
         about the boundary."
    );
    assert_eq!(
        qt_state(&at),
        (QT_ANCHOR, cap, 0, 120),
        "TEETH (12r-e E3, lower bracket): at exactly the idle bound a capped row \
         must be untouched — anchor included. RED at HEAD, which reads \
         (QT_ANCHOR + QT_IDLE_GAP_MS, cap, 0, 120)."
    );

    // --- One ms PAST the bound: idle ⇒ re-anchor, still no credit ------------
    let mut past = qt_monster(QT_ANCHOR, cap, 0, 120);
    let wrote_past = apply_quality_time_credit(&mut past, past_bound);
    assert!(
        wrote_past,
        "TEETH (12r-e E3, upper bracket / FENCE): one ms PAST QT_IDLE_GAP_MS the \
         idle branch must still fire for a CAPPED row and persist the re-anchor \
         (true). This is the fence on the 12r-e fix: the daily-cap branch returning \
         `false` must not be generalised into `capped rows never write`. If the \
         idle re-anchor were also suppressed, a capped row's anchor would never \
         advance — staleness would be unbounded instead of bounded by \
         QT_IDLE_GAP_MS, and after the next midnight every call would still \
         classify as idle, so the monster would never credit again."
    );
    assert_eq!(
        qt_state(&past),
        (past_bound, cap, 0, 120),
        "TEETH (12r-e E3, upper bracket): the idle re-anchor moves the anchor to \
         `now` and changes NOTHING else — idle time never credits, and a capped \
         window must not be reset by the idle branch either (only a UTC-day \
         rollover resets it). Together with the lower bracket this pins the bound \
         on anchor staleness at EXACTLY QT_IDLE_GAP_MS."
    );
}

/// Crossing into a new UTC day resets the day window, so credit flows
/// again.
///
/// The fixture straddles the day-10/day-11 boundary with a gap still inside the
/// idle window: 60 s before midnight to 30 s after.
///
/// kills: an impl that never resets `quality_time_window_ms` (a monster that hit
///        the cap once would be capped FOREVER — Quality Time would stop
///        accruing permanently); an impl that resets the window but forgets to
///        add the new credit to it (window would read 0 and the cap would be
///        unenforceable for the rest of the day).
#[test]
fn daily_cap_resets_on_next_utc_day() {
    let cap = u32::try_from(QT_DAILY_CAP_MS)
        .expect("QT_DAILY_CAP_MS must fit the u32 quality_time_window_ms column");

    let anchor = 11 * EG2_DAY_MS - 60_000; // 60 s before the day-11 boundary.
    let now = 11 * EG2_DAY_MS + 30_000; // 30 s after it — a 90 s gap.
    assert_ne!(
        anchor / EG2_DAY_MS,
        now / EG2_DAY_MS,
        "fixture sanity: the anchor and now must fall in DIFFERENT UTC days"
    );

    let mut m = qt_monster(anchor, cap, 0, 120);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(wrote, "a credited call must return true");
    assert_eq!(
        qt_state(&m),
        (now, 90_000, 30_000, 121),
        "TEETH (EG2-8, ADR-0175 D1): day(now) != day(anchor) must RESET the day \
         window to 0 before crediting, so the full 90_000 ms gap credits: window \
         = 90_000 (not cap, not 0), accum 90_000 ⇒ 1 tick with a 30_000 ms \
         remainder."
    );
}

/// **the realistic rollover: an IDLE overnight gap must
/// still reset the day window.** A capped day plus a night away must not become a
/// permanent lifetime cap.
///
/// THE BUG THIS GATES: the day-rollover reset sits BELOW the idle-branch early
/// return. The overwhelmingly common rollover is not a 90-second straddle of
/// midnight — it is "play until the 2 h cap on day N, log off, come back on day
/// N+1". That path takes the idle branch, which re-anchors into day N+1 and returns
/// WITHOUT touching `quality_time_window_ms`. From then on `day(now) ==
/// day(anchor)` on every subsequent call, so the reset condition can never fire
/// again: the 2 h daily cap silently degrades into a permanent LIFETIME cap and
/// Quality-Time tiers 3 and 4 become unreachable for that monster, forever.
///
/// THE FIX: hoist the day-rollover reset ABOVE the idle branch — and BELOW the
/// min-write-gap short-circuit, which must keep mutating nothing at all (pinned by
/// `below_min_write_gap_is_a_pure_noop_returning_false`).
///
/// WHAT IS ASSERTED: only the observable contract. Step 2 credits NOTHING (an idle
/// gap never credits — that rule is not being relaxed) and re-anchors;
/// `quality_time_window_ms` is deliberately NOT asserted there, because whether the
/// reset lands eagerly during step 2 or lazily at step 3 is implementation detail.
/// Step 3 is where the contract bites: a normal 60 s active gap on the new day must
/// credit normally, ending with `window_ms` at exactly 60_000.
///
/// kills: the shipped ordering (day reset below the idle branch) — the permanent
///        cap lockout. Neither existing day-window pin sees it:
///        `reanchors_without_credit_beyond_idle_gap` uses a SAME-day idle gap, and
///        `daily_cap_resets_on_next_utc_day` uses a 90 s crediting straddle — the
///        one rollover shape the buggy ordering happens to handle. Both stay green
///        under the fix.
#[test]
fn daily_cap_resets_after_an_idle_overnight_gap() {
    let cap = u32::try_from(QT_DAILY_CAP_MS)
        .expect("QT_DAILY_CAP_MS must fit the u32 quality_time_window_ms column");

    let anchor = 10 * EG2_DAY_MS + 79_200_000; // 22:00 UTC, day 10 — cap reached.
    let now_idle = anchor + 12 * 3_600_000; // 10:00 UTC, day 11 — a 12 h gap.
    let now_active = now_idle + 60_000; // one active minute later, same day 11.

    assert_ne!(
        anchor / EG2_DAY_MS,
        now_idle / EG2_DAY_MS,
        "fixture sanity: the overnight gap must cross a UTC day boundary"
    );
    assert_eq!(
        now_idle / EG2_DAY_MS,
        now_active / EG2_DAY_MS,
        "fixture sanity: steps 2 and 3 must fall on the SAME UTC day, so only a \
         reset performed at (or before) step 2 can let step 3 credit"
    );
    assert!(
        now_idle - anchor > QT_IDLE_GAP_MS,
        "fixture sanity: the overnight gap must land in the IDLE branch"
    );

    // Day 10 ended with the window at the cap and 15 s banked toward the next tick.
    let mut m = qt_monster(anchor, cap, 15_000, 120);

    // Step 2 — the player returns the next morning. Idle time never credits.
    let wrote_idle = apply_quality_time_credit(&mut m, now_idle);
    assert!(
        wrote_idle,
        "the overnight re-anchor must be persisted (true) — this is the write \
         that carries the day rollover into the row"
    );
    assert_eq!(
        m.quality_time_window_start_ms, now_idle,
        "TEETH (EG2-8): the idle overnight gap must re-anchor to `now`"
    );
    assert_eq!(
        m.quality_time_accum_ms, 15_000,
        "TEETH (EG2-9): idle time must credit NOTHING — the banked remainder is \
         untouched"
    );
    assert_eq!(
        m.quality_time_ticks_total, 120,
        "TEETH (EG2-9): idle time must credit NOTHING — no new ticks overnight"
    );
    // `quality_time_window_ms` is intentionally NOT asserted here: eager reset
    // (0 now) and lazy reset (still `cap`, cleared at step 3) are both acceptable
    // shapes. Step 3 asserts the behaviour they must share.

    // Step 3 — one ordinary active minute on the NEW day. This must credit.
    let wrote_active = apply_quality_time_credit(&mut m, now_active);
    assert!(
        wrote_active,
        "a 60 s active gap on the new day is a normal credited call"
    );
    assert_eq!(
        qt_state(&m),
        (now_active, 60_000, 15_000, 121),
        "TEETH (ADR-0175 D1, day-reset-above-the-idle-branch): after an IDLE \
         overnight gap the day window must be reset, so this ordinary 60 s active \
         gap credits in full — window_ms exactly 60_000 (a FRESH day's window, not \
         the carried-over cap), one new tick (120 ⇒ 121), the 15_000 ms remainder \
         carried. With the reset below the idle branch the window is still at \
         QT_DAILY_CAP_MS here, creditable computes to 0, and this reads \
         (now, cap, 15_000, 120): the 2 h DAILY cap has silently become a \
         permanent LIFETIME cap and tiers 3-4 are unreachable for this monster."
    );
}

/// `quality_time_ticks_total` saturates instead of wrapping or panicking.
///
/// The fixture also sits EXACTLY on the idle bound (`gap == QT_IDLE_GAP_MS`),
/// which ADR-0175 D1 specifies as still-credited (the idle test is strictly
/// greater-than).
///
/// kills: (a) a plain `+` on the tick counter — `cargo test` builds with
///        overflow checks on, so a near-max counter would PANIC inside a reducer
///        and abort the transaction; (b) an idle test written as `>=`, which
///        would drop this exactly-at-the-bound gap and leave the counter at
///        u32::MAX - 1.
#[test]
fn saturates_ticks_total() {
    let now = QT_ANCHOR + QT_IDLE_GAP_MS; // exactly at the bound ⇒ still credits.
    let mut m = qt_monster(QT_ANCHOR, 0, 0, u32::MAX - 1);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(wrote, "a credited call must return true");
    assert_eq!(
        qt_state(&m),
        (now, 120_000, 0, u32::MAX),
        "TEETH (EG2-8, ADR-0175 D1): 120_000 ms is 2 ticks, but the counter has \
         room for 1 — it must SATURATE at u32::MAX, never wrap and never panic. \
         A ticks_total of u32::MAX - 1 here instead means the idle bound was \
         written as `>=` and this exactly-at-the-bound gap was wrongly dropped."
    );
}

/// When the day window is PARTLY full, exactly the remaining headroom is
/// credited — not the whole gap, and not zero.
///
/// kills: an impl that credits `min(gap, cap)` instead of
///        `min(gap, cap - window_ms)` (the 100 s gap would credit in full and the
///        day would run 70 s over its cap, every time — the cap would leak);
///        an impl that treats "window non-empty" as "capped" and credits 0.
#[test]
fn partial_cap_credit() {
    let cap = u32::try_from(QT_DAILY_CAP_MS)
        .expect("QT_DAILY_CAP_MS must fit the u32 quality_time_window_ms column");
    let window = cap - 30_000; // exactly 30 s of headroom left today.

    let now = QT_ANCHOR + 100_000; // a 100 s gap — more than the headroom.
    let mut m = qt_monster(QT_ANCHOR, window, 0, 50);
    let wrote = apply_quality_time_credit(&mut m, now);

    assert!(wrote, "a credited call must return true");
    assert_eq!(
        qt_state(&m),
        (now, cap, 30_000, 50),
        "TEETH (EG2-8, ADR-0175 D1): creditable = min(gap, cap - window) = \
         min(100_000, 30_000) = 30_000 — the window lands EXACTLY on the cap, \
         accum takes 30_000 (short of a tick, so ticks stay 50)."
    );
}

// ===========================================================================
// `grant_essence`: clamp, never reject
// ===========================================================================

/// `grant_essence` writes the ONE column matching the affinity and leaves
/// the other seven untouched — exercised for all 8 affinities.
///
/// kills: a mis-wired match arm (e.g. `Light => essence_dark`) — the whole-array
///        assertion pins the exact column per affinity, which a single-affinity
///        smoke test would miss; a `for` loop over all columns; a non-exhaustive
///        match with a catch-all no-op arm (that affinity's grant would vanish).
#[test]
fn adds_to_the_matching_affinity_only() {
    for (idx, affinity) in Affinity::ALL.iter().enumerate() {
        let mut m = eg2_monster();
        grant_essence(&mut m, *affinity, 7);

        let mut expected = [0u32; 8];
        expected[idx] = 7;

        assert_eq!(
            essence_columns(&m),
            expected,
            "TEETH (EG2-3, EG1-1): grant_essence(.., {affinity:?}, 7) must add 7 \
             to index {idx} of the Fire..Dark column order and leave the other \
             seven at 0. A wrong match arm shows up here as a shifted array."
        );
    }
}

/// The soft cap CLAMPS — it never rejects, and never overshoots.
///
/// kills: an impl that returns/propagates an error at the cap (EG1-1 says
///        "saturating_add on grant, soft cap, never reject" — a reject would let
///        a battle win fail wholesale on a maxed pool); an impl with no cap at
///        all (1_010 here); an impl that clamps to the wrong bound.
#[test]
fn clamps_at_soft_cap_999_without_reject() {
    // RETUNE: a LOCAL pin of ESSENCE_SOFT_CAP's value,
    // re-exported from game-core. The SSOT pins live there:
    // `essence_soft_cap_is_999` (game-core/src/currency.rs) and the R14 boundary
    // fixtures, `r14_essence_amount_999_accepted` / `r14_essence_amount_1000_rejected`
    // among them (game-core/src/content.rs). Retune order per currency.rs: content
    // first, then the constant, then the pins, this one and the 990 + 20 below included.
    assert_eq!(
        ESSENCE_SOFT_CAP, 999,
        "fixture precondition: the essence soft cap is 999 per pool"
    );

    let mut m = eg2_monster();
    m.essence_fire = 990;
    grant_essence(&mut m, Affinity::Fire, 20);

    assert_eq!(
        m.essence_fire, 999,
        "TEETH (EG2-3, EG1-1): 990 + 20 must CLAMP to ESSENCE_SOFT_CAP (999), \
         not reject and not land on 1_010"
    );
    assert_eq!(
        essence_columns(&m),
        [999, 0, 0, 0, 0, 0, 0, 0],
        "the clamp must not spill into any other pool"
    );
}

/// The add SATURATES before the clamp — a near-u32::MAX pool cannot panic.
///
/// Integer overflow checks are ON in a debug build (which is what `cargo test`
/// builds), so a plain `+` here would panic and abort the whole reducer
/// transaction rather than clamping.
///
/// kills: `m.essence_x = (m.essence_x + amount).min(CAP)` — the inner add
///        overflows and PANICS in a debug build (and wraps to a tiny value in
///        release, silently DELETING a nearly-full pool).
#[test]
fn saturates_before_clamp() {
    let mut m = eg2_monster();
    m.essence_water = u32::MAX - 3;
    grant_essence(&mut m, Affinity::Water, 100);

    assert_eq!(
        m.essence_water, 999,
        "TEETH (EG2-3): the grant must saturating_add THEN clamp — result 999, \
         with no overflow panic and no wrap-around to a near-zero pool"
    );
}

// ===========================================================================
// `evaluate_essence_train`: the shared 5 h cooldown seam
// ===========================================================================

/// A call inside the cooldown is rejected.
///
/// kills: a missing cooldown gate entirely (essence_train would be spammable and
///        the 999 cap reachable in one session, collapsing evolution pacing);
///        an off-by-one that admits the last millisecond.
#[test]
fn rejects_within_cooldown() {
    // RETUNE: the only pin of ESSENCE_TRAIN_COOLDOWN_MS's value (5 h).
    assert_eq!(
        ESSENCE_TRAIN_COOLDOWN_MS, 18_000_000,
        "fixture precondition: the essence-training cooldown is 5 h in ms"
    );

    let msg = match evaluate_essence_train(0, ESSENCE_TRAIN_COOLDOWN_MS - 1) {
        Ok(()) => panic!(
            "TEETH (EG2-3): evaluate_essence_train(last=0, now=cooldown-1) must \
             be Err — one ms short of the boundary is still on cooldown"
        ),
        Err(e) => e,
    };
    assert!(
        msg.contains("cooldown"),
        "the rejection must name the cooldown so the client can explain the \
         refusal; got: {msg:?}"
    );
}

/// Elapsed EXACTLY equal to the cooldown is allowed.
///
/// This is `game_core::is_cooldown_ready`'s documented `>=` boundary — the same
/// SSOT predicate `care` and `heal_party` use.
///
/// kills: an open-coded `elapsed > COOLDOWN` (or `<=` reject) that re-derives the
///        boundary instead of delegating, silently making every essence-training
///        cooldown 1 ms longer than the shared predicate says.
#[test]
fn allows_at_exact_boundary() {
    let result = evaluate_essence_train(1_000, 1_000 + ESSENCE_TRAIN_COOLDOWN_MS);
    assert!(
        result.is_ok(),
        "TEETH (EG2-3): elapsed == ESSENCE_TRAIN_COOLDOWN_MS (from a NONZERO \
         base) must be Ok — the boundary is `>=`, per game_core::is_cooldown_ready. \
         Got Err: {:?}",
        result.err()
    );
}

/// A monster that has never essence-trained (anchor 0) may train now.
///
/// `last_essence_train_at_ms` defaults to 0 exactly like `last_care_at_ms`
/// (schema.rs: "0 = epoch, cooldown elapsed, first train allowed").
///
/// kills: an impl that treats a 0 anchor as "no record ⇒ reject" (no monster
///        could EVER essence-train — the feature would be dead on arrival); an
///        impl that compares `now < COOLDOWN` instead of the elapsed span.
#[test]
fn zero_anchor_first_train_allowed() {
    let result = evaluate_essence_train(0, 1_700_000_000_000);
    assert!(
        result.is_ok(),
        "TEETH (EG2-3): a fresh monster (last_essence_train_at_ms = 0) must be \
         allowed to train. Got Err: {:?}",
        result.err()
    );
}

// ===========================================================================
// `evaluate_consume_crystalized`: the decision that runs
// BEFORE `consume_one`
// ===========================================================================

/// EG2-10 (proof-of-teeth, half 1): a wrong item — a perfectly valid TRAINING
/// food, `essence_affinity: None` — is rejected.
///
/// Because this decision seam runs BEFORE `consume_one` (pinned textually by
/// `consume_body_has_item_escrow_and_decision_before_consume`), an `Err` here is
/// exactly the "item NOT consumed" half of EG2-10.
///
/// kills: an impl that unwraps `essence_affinity` (panics, aborting the reducer);
///        an impl that defaults a missing affinity to Fire (feeding any item
///        would grant essence); an impl that grants `essence_amount` of 0 and
///        returns Ok — which BURNS the player's training food for nothing.
#[test]
fn rejects_item_without_essence_affinity() {
    let item = training_food_item();
    // Cooldown fully elapsed, so the ONLY possible reason to reject is the item.
    let result = evaluate_consume_crystalized(&item, 0, ESSENCE_TRAIN_COOLDOWN_MS);

    assert!(
        result.is_err(),
        "TEETH (EG2-10): an item with essence_affinity = None must be REJECTED \
         even with the cooldown fully elapsed — it is not crystalized essence. \
         Got Ok: {:?}",
        result.ok()
    );
}

/// Consumption shares `essence_train`'s cooldown clock.
///
/// kills: an impl that skips the cooldown for items (a player could chain-consume
///        every purchased crystal in one transaction burst — the exact
///        zero-time-gating hole EG2-4 calls out by name).
#[test]
fn rejects_within_shared_cooldown() {
    let item = essence_item(Affinity::Water, 100);
    let msg = match evaluate_consume_crystalized(&item, 0, ESSENCE_TRAIN_COOLDOWN_MS - 1) {
        Ok(granted) => panic!(
            "TEETH (EG2-4): a valid crystal inside the shared cooldown must be \
             rejected; got Ok({granted:?})"
        ),
        Err(e) => e,
    };
    assert!(
        msg.contains("cooldown"),
        "the rejection must name the cooldown, not the item; got: {msg:?}"
    );
}

/// The accepted case returns the ITEM's affinity and the ITEM's amount.
///
/// kills: an impl that returns `ESSENCE_TRAIN_AMOUNT` (5) instead of the item's
///        `essence_amount` (100) — EG3-8 sizes a crystal to fully clear an
///        authored gate in one feed, so a 5-point grant would quietly break the
///        item's whole "one-shot unlock" purpose; an impl that returns the
///        monster's own affinity, or a hardcoded one.
#[test]
fn ok_returns_affinity_and_amount() {
    let item = essence_item(Affinity::Water, 100);
    let result = evaluate_consume_crystalized(&item, 0, ESSENCE_TRAIN_COOLDOWN_MS);

    match result {
        Ok(pair) => {
            assert_eq!(
                pair,
                (Affinity::Water, 100),
                "TEETH (EG2-4): the seam must hand back the ITEM's affinity and \
                 the ITEM's essence_amount verbatim"
            );
        }
        Err(e) => panic!(
            "TEETH (EG2-4): a crystalized-essence item with the cooldown elapsed \
             must be accepted; got Err: {e:?}"
        ),
    }
}

/// The consumption boundary is the SAME instant as `essence_train`'s —
/// one clock, one constant, asserted side by side.
///
/// kills: an impl that gives `consume_crystalized_essence` its own private
///        cooldown constant (or its own open-coded predicate). The two calls
///        below share `last`/`now`, so any divergence in the constant or the
///        boundary operator makes exactly one of them disagree.
#[test]
fn shared_cooldown_boundary_allowed() {
    let item = essence_item(Affinity::Fire, 100);
    let last = 1_000i64;
    let now = last + ESSENCE_TRAIN_COOLDOWN_MS;

    let consume = evaluate_consume_crystalized(&item, last, now);
    assert!(
        consume.is_ok(),
        "TEETH (EG2-4): elapsed == ESSENCE_TRAIN_COOLDOWN_MS must be allowed for \
         consumption too. Got Err: {:?}",
        consume.err()
    );
    assert!(
        evaluate_essence_train(last, now).is_ok(),
        "TEETH (EG2-4): at the SAME (last, now) the training seam must agree — \
         item-consumption and training share ONE clock and ONE constant"
    );
}

// ===========================================================================
// the REKEY exists-predicate for `heal_cooldown`, exercised
// against REAL rows instead of against its own source text.
//
// The test below runs the shipped predicate against the in-memory host
// (native_host_tests) and pins its answer to the rows that actually exist,
// which no source scan can do.
// ===========================================================================

/// `raising::has_heal_cooldown` must answer from the CURRENT
/// rows of `heal_cooldown`, for the ASKED owner — false with no row, false
/// while only a stranger owns one, true once the owner owns one, false again
/// once the owner's row is gone (while the stranger's row survives). The paired
/// `accounts::account_has_game_data` assertions pin the `heal_cooldown`
/// disjunct of the six-way `||` chain that decides whether a guest holds game
/// data.
///
/// kills:
///   - `{ let _ = <the cooldown read>; false }`:
///     the owner-row assertion goes red while every source scan stays green.
///   - the inverted hollow, `{ let _ = <the cooldown read>; true }`: the
///     empty-table assertion goes red.
///   - a body that answers does-the-table-hold-ANY-row instead of
///     does-THIS-owner-hold-one: the stranger-only assertion goes red, and so
///     does the post-removal assertion (the stranger's row is still there).
///   - a body that reads the anchor VALUE instead of row presence (for example
///     last_heal_at_ms greater than zero): the owner row seeded below carries a
///     zero anchor, so that reading goes red on the owner-row assertion.
///   - a latched or memoised answer that never returns to false once it has
///     seen a row: the post-removal assertion goes red.
///   - deleting the `heal_cooldown` disjunct from
///     `accounts::account_has_game_data`: the paired account assertion goes red
///     while the direct predicate assertion stays green.
#[test]
fn rb41_has_heal_cooldown_tracks_real_cooldown_rows() {
    let fx = crate::native_host_tests::fixture();
    let t = fx.table::<HealCooldown>("heal_cooldown", "owner_identity", |r| r.owner_identity);
    let ctx = fx.ctx();
    let owner = Identity::from_byte_array([15u8; 32]);
    let stranger = Identity::from_byte_array([16u8; 32]);

    assert!(
        !crate::raising::has_heal_cooldown(&ctx, owner),
        "has_heal_cooldown must be false for an owner with no cooldown row: the table is empty \
         here, so a true answer means the return value is not derived from the table read"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be false while the owner owns no row in ANY REKEY table: \
         no row of any kind has been seeded yet"
    );

    t.seed(&HealCooldown {
        owner_identity: stranger,
        last_heal_at_ms: 0,
    });
    assert!(
        !crate::raising::has_heal_cooldown(&ctx, owner),
        "has_heal_cooldown must stay false when the ONLY cooldown row belongs to a different \
         owner: the predicate answers per-owner, never table-is-non-empty"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must stay false when the only seeded row belongs to a stranger: \
         a guest claim keys on the CALLER identity, not on global table population"
    );

    // A zero anchor is a legal cooldown row (epoch = cooldown elapsed). Row
    // PRESENCE is the whole predicate, so this row must count.
    t.seed(&HealCooldown {
        owner_identity: owner,
        last_heal_at_ms: 0,
    });
    assert!(
        crate::raising::has_heal_cooldown(&ctx, owner),
        "has_heal_cooldown must report true while the owner holds a cooldown row, whatever the \
         anchor value; a body that reads the table and then returns a constant false (the \
         ADR-0222 known-limit hollow) fails exactly here. Indexes the generated code asked the \
         host for: {:?}",
        fx.requested_indexes()
    );
    assert!(
        crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be true through its heal_cooldown disjunct while the owner \
         holds a cooldown row and nothing else; a deleted disjunct fails exactly here. Indexes \
         the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    assert_eq!(
        t.remove(owner),
        1,
        "the owner had exactly one cooldown row to remove: a different count means the seeded \
         state was not the state this test reasons about"
    );
    assert!(
        !crate::raising::has_heal_cooldown(&ctx, owner),
        "has_heal_cooldown must return to false once the owner's cooldown row is gone: the \
         answer tracks live rows, so it can never latch on a row that no longer exists"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must return to false once the owner's last REKEY-table row is \
         gone: this is the state in which a guest claim is allowed to proceed"
    );
    assert!(
        crate::raising::has_heal_cooldown(&ctx, stranger),
        "removing the owner's row must leave the stranger's row untouched: without this the \
         negative above could be explained by an emptied table rather than by owner scoping. \
         Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
}

// ===========================================================================
// the para-4.7 deletion gate on `heal_party`.
//
// E1: WHEN `raising::heal_party` writes an ERASE-policy table
// for a mid-grace or terminal caller THE SYSTEM SHALL refuse BEFORE the write.
// `heal_party` debits `player_wallet` through the shop's own `spend_currency`
// (its Step 6 cost debit), consumes `inventory`, writes `monster` /
// `monster_pub` and `heal_cooldown` — four ERASE-policy
// tables the cascade is about to erase, so §4.7's trigger predicate selects it
// exactly as it selected `buy` / `sell` ("the builder does not get to re-decide
// this").
//
// THREE WITNESSES, ONE CRITERION:
//   * the EXECUTED five-state matrix — the verdict really does change with the
//     CALLER's own account row;
//   * the SOURCE pins — the facts execution cannot see: the fully-qualified
//     spelling, `?;`, brace depth zero, the statement boundary, the FROZEN
//     prefix above the gate, the ordering against the first write, the tag;
//   * the FILE census — what this slice deliberately leaves open, mechanically.
//     nothing in this file is left open: the four
//     raising writers carry their own first-statement gates (pinned and executed
//     in `guards_tests.rs`), and the census counts all five gates.
//
// SCAN SUBSTRATE. Every scan reuses THIS file's existing helpers only
// (`RAISING_SOURCE`, `strip_raising_comments`, `blank_heal_scan_strings`,
// `assert_no_heal_scan_landmines`, `reducer_body`, `eg2_scan_body`) — no third
// stripper.
//
// HONEST LIMITS, stated once for the block. The source pins read text, never
// behaviour. The executed matrix reads behaviour but stops at the first guard
// PAST the gate, the heal-location lookup: the `heal_location_row` index is
// never registered, an unregistered index yields no rows in this host, and
// every write syscall ABORTS the process (uncatchable, so `#[should_panic]` is
// not available). What it proves is that a
// deletion-gated caller is REFUSED exactly where an admitted one is let
// through — not that a wallet moved.
// ===========================================================================

/// Seed the one `player` row `heal_party`'s Step 1 joined check needs.
///
/// The handle is registered against the SAME fixture the caller's account handle
/// comes from — rows live in the host store, not in the handle. The row is a
/// plain struct literal, the house pattern for `Player`: unlike `Account` it has
/// no pure constructor to route through and carries no legal-state invariant.
fn rb80_seed_player(fx: &crate::native_host_tests::Fixture, me: Identity) {
    let players = fx.table::<crate::schema::Player>("player", "identity", |r| r.identity);
    players.seed(&crate::schema::Player {
        identity: me,
        entity_id: 7,
        name: String::new(),
        online: true,
        discriminator: 0,
        lead_level: 0,
    });
}

/// A mid-grace account row for somebody who is NOT the caller.
///
/// Seeded once and never removed, so the account table is never empty of
/// deleting rows. Without it a TABLE-keyed gate — refuse if ANYBODY is deleting
/// — is observationally identical to the caller-keyed one in all five states.
/// `remove` and `find` are `Identity`-keyed, so this row never disturbs the
/// per-state `remove(me) == 1` assertions.
fn rb80_seed_deleting_stranger(
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
) {
    let stranger = Identity::from_byte_array([9u8; 32]);
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, String::new(), 0),
        1,
    ));
}

/// `heal_party` refuses a deletion-gated caller, ADMITS
/// everybody else, and answers from the CALLER's own row.
///
/// The shipped reducer runs through five account
/// states with the exact verdict pinned in each: no row, `Active`,
/// `PendingDeletion`, `PendingDeletion` + the terminal marker, and row removed.
/// The three admitted states are the positive control and they are what make
/// the two refused states mean anything. A mid-grace STRANGER row is present in
/// all five, so the admitted states additionally prove the gate keys on
/// `ctx.sender()`.
///
/// WHY THE ADMITTED STATES ERR, and why that is the honest claim. The
/// `heal_location_row` index is never registered and an unregistered index
/// yields no rows in this host, so the heal-location lookup finds nothing and the
/// reducer stops there — ONE guard past the gate and well before the reach
/// check, the spend, the consume and the cooldown upsert. Every write syscall
/// ABORTS the process (uncatchable, so `#[should_panic]` is unavailable), which
/// is exactly why this test can assert
/// REFUSALS and admissions and nothing deeper. The ordinary error is pinned
/// EXACTLY rather than as any-error: otherwise a regression in the joined check
/// (which returns a different error) would masquerade as a pass in all three
/// admitted states and the whole positive control would go quietly vacuous.
///
/// kills: M1 (the dropped gate) · M5 (a discarded verdict) · M8 (an unreachable
/// placement) · M11 (a constant reject in `guards` — the three admitted states)
/// · M12 (inverted polarity, invisible to every source pin here — the `Active`
/// and no-row states would return the deletion reject, a total heal outage for
/// every honest player) · a row-EXISTS-keyed fake (`is_some()` instead of the
/// status test — the `Active` state) · a TABLE-WIDE or any-row-pending fake (the
/// three admitted states, while the stranger is mid-grace; written as a real
/// iteration it aborts the process on the unmodelled scan syscall instead — also
/// a failure, and a louder one) · a latched or memoised answer (the removed-row
/// state).
#[test]
fn rb80_heal_party_is_refused_only_while_the_caller_is_deletion_gated() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    rb80_seed_player(&fx, me);

    let call = || crate::raising::heal_party(&ctx, 1);

    let ordinary: Result<(), String> = Err("heal location not found".to_string());
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());

    let active = crate::accounts::new_account_row(me, String::new(), 0);
    let pending = crate::accounts::requested_deletion(active.clone(), 1);
    let terminal = crate::accounts::terminal_account(pending.clone(), 2);

    rb80_seed_deleting_stranger(&acct);

    // --- State 1: no account row for the caller (a guest) -------------------
    let got = call();
    assert_eq!(
        got,
        ordinary,
        "rb-80 E1 FAIL (admitted state, no account row): `heal_party` returned {got:?} for a \
         joined caller with NO account row, while a STRANGER's row is mid-grace. A caller who \
         never authenticated is not inside the deletion gate and must be admitted into the \
         ordinary guard chain; the expected error is the heal-location lookup's, and pinning \
         it EXACTLY is what stops a regression in the joined check from masquerading as a pass. A \
         deletion reject here means the gate answers from the TABLE rather than from the \
         caller's own row. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, Active account): `heal_party` returned {got:?} for a \
         caller whose account row is `Active` (a stranger's row is mid-grace). This is the \
         ordinary player, and refusing them is a TOTAL HEAL OUTAGE that every source pin in this \
         slice would report as correctly gated — the call text is byte-identical whichever way \
         the decision runs. It is also exactly what a row-EXISTS-keyed fake produces, what an \
         any-row-pending TABLE scan produces, and what an inverted branch produces."
    );

    // --- State 3: mid-grace (PendingDeletion) --------------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one `Active` account row was seeded for the CALLER and must be \
         removed before the next state is pushed — `seed` appends rather than upserting, so a \
         miscount would leave two rows for one identity and the unique-index lookup would assert \
         instead of answering. `remove` is Identity-keyed, so the stranger's row is deliberately \
         untouched and must never be counted here."
    );
    acct.seed(&pending);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, mid-grace): `heal_party` returned {got:?} for a caller \
         whose account is `PendingDeletion`; it must return the module's single static deletion \
         reject. THIS IS THE RED STATE AT HEAD — at HEAD `heal_party` carries no deletion gate, \
         so a mid-grace account still spends currency and burns items into and out of tables the \
         cascade is about to erase. The expected value is compared against the CONSTANT, never a \
         re-typed literal, so a reworded reason cannot drift silently into text no client ever \
         receives."
    );

    // --- State 4: terminal (PendingDeletion + the marker) -------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one `PendingDeletion` account row was seeded for the CALLER and \
         must be removed before the terminal row is pushed (`seed` appends, it never upserts; \
         the stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&terminal);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, terminal): `heal_party` returned {got:?} for a caller \
         whose account carries the M22 terminal marker. An already-erased account has no wallet, \
         no inventory and no monsters left — the cascade deleted them — so a heal here would \
         recreate rows the deletion just removed. The pure decision is an explicit disjunction \
         (`accounts::should_reject_for_deletion`) precisely so this state is fail-closed even on \
         the illegal `Active`-plus-marker shape."
    );

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture: exactly one terminal account row was seeded for the CALLER and must be \
         removable; the stranger's mid-grace row stays."
    );
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, row removed): `heal_party` returned {got:?} once the \
         caller's account row was gone again (the stranger's mid-grace row is still there). The \
         verdict must track LIVE rows FOR THE CALLER: an answer that latches on a row it has \
         already seen — a memoised predicate, a cached decision, a process-wide flag — would keep \
         refusing this identity forever, and an any-row-pending answer would refuse it because of \
         somebody else. No state above can distinguish either of those from a correct gate on \
         its own."
    );
}

// ===========================================================================
// Native-host behavioural suite.
//
// The SHIPPED reducers run through `Fixture::run_as(_at)` with a real sender and
// clock. HOST LIMIT: no transaction rollback, so every rejection is asserted as
// refusal BEFORE any write (the store byte-identical).
//
// heal_party's authorization is the sender-scoped player lookup + spend (every row it
// touches is keyed by `ctx.sender()`, so there is no separate ownership guard); these
// tests pin that.
//
// heal_party's currency cost (its price, its trade lock and its order against the
// item debit) is asserted through `pay_and_heal` with an injected heal-location
// definition. heal_party's own read of the content cache is exercised only with the
// shipped heal location, which charges no currency.
// ===========================================================================
mod nh {
    use crate::marshal::pub_from_monster;
    use crate::movement::{movement_tick, MovementTickSchedule};
    use crate::native_host_tests::{fixture, Fixture, Handle, DEFAULT_DATABASE_IDENTITY};
    use crate::raising::{
        accrue_quality_time, care, consume_crystalized_essence, essence_train, evaluate_train,
        heal_party, train, CARE_COOLDOWN_MS, ESSENCE_SOFT_CAP, ESSENCE_TRAIN_COOLDOWN_MS,
        QT_IDLE_GAP_MS, QT_TICK_MS,
    };
    use crate::schema::{
        Battle, Character, HealCooldown, HealLocationRow, Inventory, ItemRow, Monster, MonsterPub,
        Player, SpeciesRow, TradeOffer,
    };
    use crate::PARTY_SLOT_NONE;
    use game_core::{
        ActionState, Affinity, BattleOutcome, Direction, StatKind, TradeItem, TradeStatus,
    };
    use spacetimedb::sats::bsatn::to_vec;
    use spacetimedb::{Identity, ReducerContext, ScheduleAt, Timestamp};

    use crate::raising::pay_and_heal;
    use crate::schema::PlayerWallet;
    use game_core::HealLocationDef;

    const T0: i64 = 1_750_000_000_000;
    /// Content item ids (game-core/content/items): 1 bait, 2 Attack food,
    /// 4 crystalized Water essence (+100).
    const BAIT: u32 = 1;
    const FOOD: u32 = 2;
    const NOT_FOOD: u32 = 3;
    const WATER_ESSENCE: u32 = 4;

    fn a() -> Identity {
        Identity::from_byte_array([0xA1; 32])
    }
    fn b() -> Identity {
        Identity::from_byte_array([0xB2; 32])
    }
    fn c() -> Identity {
        Identity::from_byte_array([0xC3; 32])
    }
    fn at(ms: i64) -> Timestamp {
        Timestamp::from_micros_since_unix_epoch(ms * 1000)
    }

    fn monster(monster_id: u64, owner: Identity, party_slot: u8) -> Monster {
        Monster {
            monster_id,
            owner_identity: owner,
            species_id: 1,
            nickname: format!("m{monster_id}"),
            level: 7,
            xp: 120,
            iv_hp: 10,
            iv_attack: 11,
            iv_defense: 12,
            iv_speed: 13,
            iv_sp_attack: 14,
            iv_sp_defense: 15,
            nature_kind: game_core::NatureKind::Hardy,
            ev_hp: 4,
            ev_attack: 5,
            ev_defense: 6,
            ev_speed: 7,
            ev_sp_attack: 8,
            ev_sp_defense: 9,
            stat_hp: 40,
            stat_attack: 20,
            stat_defense: 20,
            stat_speed: 20,
            stat_sp_attack: 20,
            stat_sp_defense: 20,
            current_hp: 5,
            party_slot,
            last_care_at_ms: 0,
            essence_fire: 10,
            essence_water: 3,
            essence_plant: 0,
            essence_electric: 1,
            essence_earth: 0,
            essence_wind: 0,
            essence_light: 2,
            essence_dark: 0,
            trust_favorable_count: 9,
            trust_unfavorable_count: 1,
            trust_favorable_battle_day_epoch: 3,
            quality_time_ticks_total: 44,
            quality_time_accum_ms: 0,
            quality_time_window_ms: 0,
            quality_time_window_start_ms: 0,
            last_essence_train_at_ms: 0,
        }
    }

    fn item(id: u32, train_stat: Option<StatKind>) -> ItemRow {
        ItemRow {
            id,
            name: format!("i{id}"),
            description: String::new(),
            recruit_bonus: 0,
            train_stat,
            train_amount: 10,
            sell_price: 0,
            cure_status: None,
        }
    }

    fn species1() -> SpeciesRow {
        SpeciesRow {
            id: 1,
            name: "s1".to_string(),
            base_hp: 30,
            base_attack: 31,
            base_defense: 32,
            base_speed: 33,
            base_sp_attack: 34,
            base_sp_defense: 35,
            affinity: Affinity::Fire,
            learnable_skill_ids: vec![1],
            ability: None,
            tier: 0,
        }
    }

    fn battle(player: Identity, opponent: Identity) -> Battle {
        let lead = game_core::BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 7,
            current_hp: 30,
            max_hp: 30,
            stats: game_core::StatBlock {
                hp: 30,
                attack: 20,
                defense: 20,
                speed: 20,
                sp_attack: 20,
                sp_defense: 20,
            },
            known_skill_ids: vec![1],
            status: None,
        };
        Battle {
            battle_id: 1,
            player_identity: player,
            opponent_identity: opponent,
            state: game_core::BattleState {
                side_a: game_core::BattleSide {
                    active: 0,
                    team: vec![lead.clone()],
                },
                side_b: game_core::BattleSide {
                    active: 0,
                    team: vec![lead],
                },
                outcome: BattleOutcome::Ongoing,
                turn_number: 1,
                weather: None,
            },
            party_monster_ids: vec![],
            opponent_monster_ids: vec![],
            created_at_ms: 0,
        }
    }

    fn offer(initiator: Identity, counterparty: Identity) -> TradeOffer {
        TradeOffer {
            trade_id: 1,
            initiator,
            counterparty,
            initiator_monster_ids: vec![],
            initiator_items: vec![],
            initiator_currency: 0,
            counterparty_monster_ids: vec![],
            counterparty_items: vec![],
            counterparty_currency: 0,
            initiator_cards: vec![],
            counterparty_cards: vec![],
            status: TradeStatus::Pending,
            created_at_ms: T0,
        }
    }

    struct World<'a> {
        monsters: Handle<'a, Monster, u64>,
        pubs: Handle<'a, MonsterPub, u64>,
        stacks: Handle<'a, Inventory>,
        items: Handle<'a, ItemRow, u32>,
        battles: Handle<'a, Battle>,
        offers: Handle<'a, TradeOffer>,
        players: Handle<'a, Player>,
        chars: Handle<'a, Character, u64>,
        locs: Handle<'a, HealLocationRow, u32>,
        cooldowns: Handle<'a, HealCooldown>,
    }

    /// Every table the growth reducers + heal_party touch. `writable = false`
    /// walls the monster rows: a write reached there aborts the test process.
    fn world(fx: &Fixture, writable: bool) -> World<'_> {
        let monsters = fx.table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id);
        let pubs = fx.table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id);
        let (monsters, pubs) = if writable {
            (monsters.writable().unique(), pubs.writable().unique())
        } else {
            (monsters, pubs)
        };
        let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
        let _ = fx.table_composite::<Monster, Identity, u8>(
            "monster",
            ["owner_identity", "party_slot"],
            |r| (r.owner_identity, r.party_slot),
        );
        let _ = fx
            .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .writable()
            .unique();
        let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
        let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
        let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
        species.seed(&species1());
        World {
            monsters,
            pubs,
            stacks: fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity),
            items: fx.table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id),
            battles: fx.table::<Battle>("battle", "player_identity", |r| r.player_identity),
            offers: fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator),
            players: fx.table::<Player>("player", "identity", |r| r.identity),
            chars: fx
                .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
                .writable()
                .unique(),
            locs: fx.table_keyed::<HealLocationRow, u32>("heal_location_row", "location_id", |r| {
                r.location_id
            }),
            cooldowns: fx
                .table::<HealCooldown>("heal_cooldown", "owner_identity", |r| r.owner_identity)
                .writable()
                .unique(),
        }
    }

    impl World<'_> {
        fn seed_monster(&self, m: &Monster) {
            self.pubs.seed(&pub_from_monster(m, 1));
            self.monsters.seed(m);
        }
        fn monster(&self, id: u64) -> Monster {
            self.monsters
                .rows()
                .into_iter()
                .find(|m| m.monster_id == id)
                .expect("monster row")
        }
        fn assert_pub_consistent(&self, id: u64) {
            let p = self
                .pubs
                .rows()
                .into_iter()
                .find(|m| m.monster_id == id)
                .expect("monster_pub row");
            assert_eq!(
                to_vec(&p).unwrap(),
                to_vec(&pub_from_monster(&self.monster(id), p.tier)).unwrap(),
                "monster_pub must equal pub_from_monster(monster) for {id}"
            );
        }
        /// Seeded stack ids start at 1000 so a host auto-inc never collides.
        fn stack(&self, owner: Identity, item_id: u32, count: u32) {
            self.stacks.seed(&Inventory {
                inv_id: 1000 + u64::from(owner.to_byte_array()[0]) * 100 + u64::from(item_id),
                owner_identity: owner,
                item_id,
                count,
            });
        }
        fn count(&self, owner: Identity, item_id: u32) -> u32 {
            self.stacks
                .rows()
                .iter()
                .filter(|r| r.owner_identity == owner && r.item_id == item_id)
                .map(|r| r.count)
                .sum()
        }
        fn join(&self, who: Identity, entity_id: u64, zone_id: u32) {
            self.players.seed(&Player {
                identity: who,
                entity_id,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            self.chars.seed(&Character {
                entity_id,
                zone_id,
                tile_x: 1,
                tile_y: 1,
                facing: Direction::South,
                action: ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                move_queue: vec![],
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            });
        }
        fn snapshot(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.monsters.rows()).unwrap(),
                to_vec(&self.pubs.rows()).unwrap(),
                to_vec(&self.stacks.rows()).unwrap(),
                to_vec(&self.cooldowns.rows()).unwrap(),
            ]
        }
    }

    type Call = fn(&ReducerContext) -> Result<(), String>;

    fn call_care(ctx: &ReducerContext) -> Result<(), String> {
        care(ctx, 11)
    }
    fn call_train(ctx: &ReducerContext) -> Result<(), String> {
        train(ctx, 11, FOOD)
    }
    fn call_essence(ctx: &ReducerContext) -> Result<(), String> {
        essence_train(ctx, 11, Affinity::Water)
    }
    fn call_consume(ctx: &ReducerContext) -> Result<(), String> {
        consume_crystalized_essence(ctx, 11, WATER_ESSENCE)
    }

    /// A world where every growth reducer would SUCCEED for A on monster 11.
    fn growth_world(fx: &Fixture) -> World<'_> {
        let w = world(fx, true);
        w.seed_monster(&monster(11, a(), 0));
        w.items.seed(&item(FOOD, Some(StatKind::Attack)));
        w.items.seed(&item(NOT_FOOD, None));
        w.stack(a(), FOOD, 3);
        w.stack(a(), WATER_ESSENCE, 2);
        w
    }

    /// Ownership, both-role battle and monster-escrow refusals for all four
    /// growth reducers — each refused with the store byte-identical — plus the
    /// same world's success control (so a guard that refused EVERYTHING fails).
    #[test]
    fn nh_growth_reducers_refuse_before_any_write() {
        let reducers: [(&str, Call, &str); 4] = [
            ("care", call_care, "cannot care during an ongoing battle"),
            ("train", call_train, "cannot train during an ongoing battle"),
            (
                "essence_train",
                call_essence,
                "cannot essence-train during an ongoing battle",
            ),
            (
                "consume_crystalized_essence",
                call_consume,
                "cannot consume essence during an ongoing battle",
            ),
        ];
        type Setup = fn(&World<'_>);
        for (name, call, battle_msg) in reducers {
            let cases: [(&str, Identity, Setup, &str); 5] = [
                ("non-owner", b(), |_| {}, "not owner"),
                (
                    "unknown monster",
                    a(),
                    |w| {
                        w.monsters.remove(11);
                        w.pubs.remove(11);
                    },
                    "monster not found",
                ),
                (
                    "in battle as player",
                    a(),
                    |w| w.battles.seed(&battle(a(), crate::WILD_IDENTITY)),
                    "",
                ),
                (
                    "in battle as PvP side B",
                    a(),
                    |w| w.battles.seed(&battle(b(), a())),
                    "",
                ),
                (
                    "monster escrowed",
                    a(),
                    |w| {
                        let mut o = offer(b(), a());
                        o.counterparty_monster_ids = vec![11];
                        w.offers.seed(&o);
                    },
                    "monster is in an active trade",
                ),
            ];
            for (label, caller, setup, want) in cases {
                let fx = fixture();
                let w = growth_world(&fx);
                setup(&w);
                let want = if want.is_empty() { battle_msg } else { want };
                let before = w.snapshot();
                let got = fx.run_as_at(caller, at(T0), call);
                assert_eq!(got, Err(want.to_string()), "{name} / {label}");
                assert_eq!(w.snapshot(), before, "{name} / {label}: nothing written");
            }
            let fx = fixture();
            let w = growth_world(&fx);
            w.battles.seed(&{
                let mut done = battle(b(), a());
                done.state.outcome = BattleOutcome::SideAWins;
                done
            });
            assert_eq!(
                fx.run_as_at(a(), at(T0), call),
                Ok(()),
                "{name}: control (completed battle only) must succeed"
            );
            w.assert_pub_consistent(11);
        }
    }

    /// care: the server-clock cooldown refuses one ms early (nothing written)
    /// and admits exactly at CARE_COOLDOWN_MS; success stamps the clock, adds one
    /// saturating Trust credit and dual-writes.
    #[test]
    fn nh_care_cooldown_boundary_and_success() {
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.last_care_at_ms = T0;
        w.seed_monster(&m);
        let before = w.snapshot();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + CARE_COOLDOWN_MS - 1), |ctx| care(ctx, 11)),
            Err("care cooldown not yet elapsed".to_string())
        );
        assert_eq!(w.snapshot(), before);

        let now = T0 + CARE_COOLDOWN_MS;
        assert_eq!(fx.run_as_at(a(), at(now), |ctx| care(ctx, 11)), Ok(()));
        let after = w.monster(11);
        assert_eq!(
            (after.last_care_at_ms, after.trust_favorable_count),
            (now, 10)
        );
        assert_eq!(after.current_hp, 5, "care is not a heal");
        w.assert_pub_consistent(11);

        drop(fx);
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.trust_favorable_count = u32::MAX;
        w.seed_monster(&m);
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| care(ctx, 11)), Ok(()));
        assert_eq!(w.monster(11).trust_favorable_count, u32::MAX, "saturating");
    }

    /// train: exactly one food leaves the CALLER's stack (a stranger's identical
    /// stack is untouched), EVs + stats take the focus_train result, current_hp
    /// is unchanged, and monster_pub follows.
    #[test]
    fn nh_train_spends_exactly_one_own_food() {
        let fx = fixture();
        let w = growth_world(&fx);
        w.stack(b(), FOOD, 5);
        let m = w.monster(11);
        let s = species1();
        let expected = evaluate_train(
            &game_core::StatBlock {
                hp: s.base_hp,
                attack: s.base_attack,
                defense: s.base_defense,
                speed: s.base_speed,
                sp_attack: s.base_sp_attack,
                sp_defense: s.base_sp_defense,
            },
            &game_core::IVs::new(10, 11, 12, 13, 14, 15).unwrap(),
            &game_core::EVs::new(4, 5, 6, 7, 8, 9).unwrap(),
            &game_core::Nature::new(m.nature_kind),
            game_core::Level::new(7).unwrap(),
            Some(StatKind::Attack),
            10,
        )
        .unwrap();

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| train(ctx, 11, FOOD)),
            Ok(())
        );
        assert_eq!((w.count(a(), FOOD), w.count(b(), FOOD)), (2, 5));
        let after = w.monster(11);
        assert_eq!(after.ev_attack, expected.evs.get(StatKind::Attack));
        assert!(after.ev_attack > 5, "the food granted EVs");
        assert_eq!(after.stat_attack, expected.derived_stats.attack);
        assert_eq!(after.stat_hp, expected.derived_stats.hp);
        assert_eq!(after.current_hp, 5, "training is not a heal");
        w.assert_pub_consistent(11);
    }

    /// The monster_pub row of monster 11, read straight from the store (never
    /// through `pub_from_monster`, which would make an anchor check circular).
    fn pub11(w: &World<'_>) -> MonsterPub {
        w.pubs
            .rows()
            .into_iter()
            .find(|p| p.monster_id == 11)
            .expect("monster_pub row 11")
    }

    /// qf-3 (QF3.2 / QF3.4): a successful care stamps the OWNER-VISIBLE pub row's
    /// care anchor with the server clock, and a cooldown rejection leaves the pub
    /// row byte-identical (reject never burns the cooldown, on the copy the client
    /// reads either).
    ///
    /// Kills: a care that rewrites only the private row (the pub anchor stays at
    /// the stale T0, which at now = T0 + CARE_COOLDOWN_MS already reads as
    /// elapsed, so the client shows Care ENABLED right after the care it just did
    /// and the server rejects the next press); a pub write that stamps the anchor with anything but the server clock
    /// (0, the pre-care value, or the private row's OLD anchor); and a rejection
    /// that rewrites the pub row on the way out (a refreshed stamp would push the
    /// client's hint out by a full cooldown on every early press).
    #[test]
    fn nh_care_stamps_the_pub_anchor_and_a_reject_leaves_the_pub_row_bytes() {
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.last_care_at_ms = T0;
        w.seed_monster(&m);
        let seeded = pub11(&w);
        assert_eq!(
            seeded.last_care_at_ms, T0,
            "fixture: the seeded pub row carries the monster's anchor T0"
        );
        let seeded_bytes = to_vec(&seeded).unwrap();

        let early = T0 + CARE_COOLDOWN_MS - 1;
        assert_eq!(
            fx.run_as_at(a(), at(early), |ctx| care(ctx, 11)),
            Err("care cooldown not yet elapsed".to_string())
        );
        let after_reject = pub11(&w);
        assert_eq!(
            after_reject.last_care_at_ms, T0,
            "a rejected care must leave the pub anchor at T0 (reject never burns the cooldown)"
        );
        assert_eq!(
            to_vec(&after_reject).unwrap(),
            seeded_bytes,
            "a rejected care must leave the pub row byte-identical"
        );

        let now = T0 + CARE_COOLDOWN_MS;
        assert_eq!(fx.run_as_at(a(), at(now), |ctx| care(ctx, 11)), Ok(()));
        assert_eq!(
            pub11(&w).last_care_at_ms,
            now,
            "a successful care must stamp the PUB row's anchor with the server clock, so the \
             owner's client sees the new cooldown"
        );
        assert_eq!(
            w.monster(11).last_care_at_ms,
            now,
            "and the private row's anchor, which the server's own check reads"
        );
        w.assert_pub_consistent(11);
    }

    /// qf-3 (QF3.2): a mirror site that is NOT care rewrites the pub row and
    /// PRESERVES the care anchor on both rows.
    ///
    /// Kills: a train that rebuilds the pub row by hand with the anchor at 0 (the
    /// client would read a cooling monster as ready); a train that stamps the care
    /// anchor (feeding would restart the care cooldown); and a vacuous pass where
    /// train never rewrote the pub row at all (nutrition_pct must move).
    #[test]
    fn nh_train_rewrites_the_pub_and_preserves_the_care_anchor() {
        let fx = fixture();
        let w = world(&fx, true);
        let anchor = T0 - 1_000;
        let mut m = monster(11, a(), 0);
        m.last_care_at_ms = anchor;
        w.seed_monster(&m);
        w.items.seed(&item(FOOD, Some(StatKind::Attack)));
        w.stack(a(), FOOD, 3);
        let seeded = pub11(&w);
        assert_eq!(
            seeded.last_care_at_ms, anchor,
            "fixture: the seeded pub anchor"
        );

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 12_345), |ctx| train(ctx, 11, FOOD)),
            Ok(())
        );
        let after = pub11(&w);
        assert_ne!(
            after.nutrition_pct, seeded.nutrition_pct,
            "fixture: train must have REWRITTEN the pub row (its EVs grew, so nutrition_pct \
             moved), otherwise the anchor check below proves nothing"
        );
        assert_eq!(
            after.last_care_at_ms, anchor,
            "train rewrote the pub row and must carry the care anchor forward unchanged"
        );
        assert_eq!(
            w.monster(11).last_care_at_ms,
            anchor,
            "train never stamps the care anchor on the private row"
        );
        w.assert_pub_consistent(11);
    }

    /// train refusals keep the food: a non-food item, a food stack fully
    /// reserved by an active offer, and a caller who owns none (only a stranger
    /// does) — each refused before any write.
    #[test]
    fn nh_train_refusals_never_burn_food() {
        type Setup = fn(&World<'_>);
        let cases: [(&str, u32, Setup, &str); 3] = [
            (
                "not a food",
                NOT_FOOD,
                |w| w.stack(a(), NOT_FOOD, 2),
                "item is not a training food",
            ),
            (
                "food escrowed",
                FOOD,
                |w| {
                    let mut o = offer(a(), b());
                    o.initiator_items = vec![TradeItem {
                        item_id: FOOD,
                        qty: 3,
                    }];
                    w.offers.seed(&o);
                },
                "item is in an active trade",
            ),
            (
                "only a stranger owns the food",
                FOOD,
                |w| {
                    w.stacks.remove(a());
                    w.stack(b(), FOOD, 5);
                },
                "not enough of that item",
            ),
        ];
        for (label, food, setup, want) in cases {
            let fx = fixture();
            let w = growth_world(&fx);
            setup(&w);
            let before = w.snapshot();
            let got = fx.run_as_at(a(), at(T0), |ctx| train(ctx, 11, food));
            assert_eq!(got, Err(want.to_string()), "{label}");
            assert_eq!(
                w.snapshot(),
                before,
                "{label}: nothing written, nothing burned"
            );
        }
    }

    /// essence_train: one ms early refuses; exactly at the 5 h cooldown +5 lands
    /// on the chosen pool ONLY; a pool near the soft cap clamps, never rejects.
    #[test]
    fn nh_essence_train_cooldown_pool_and_clamp() {
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.last_essence_train_at_ms = T0;
        w.seed_monster(&m);
        let before = w.snapshot();
        let early = T0 + ESSENCE_TRAIN_COOLDOWN_MS - 1;
        assert_eq!(
            fx.run_as_at(a(), at(early), |ctx| essence_train(
                ctx,
                11,
                Affinity::Water
            )),
            Err("essence training cooldown not yet elapsed".to_string())
        );
        assert_eq!(w.snapshot(), before);
        let now = T0 + ESSENCE_TRAIN_COOLDOWN_MS;
        assert_eq!(
            fx.run_as_at(a(), at(now), |ctx| essence_train(ctx, 11, Affinity::Water)),
            Ok(())
        );
        let after = w.monster(11);
        assert_eq!(
            after.essence_water,
            3 + crate::raising::ESSENCE_TRAIN_AMOUNT
        );
        assert_eq!(
            (
                after.essence_fire,
                after.essence_electric,
                after.essence_light
            ),
            (10, 1, 2),
            "only the chosen pool moves"
        );
        assert_eq!(after.last_essence_train_at_ms, now);
        w.assert_pub_consistent(11);

        drop(fx);
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.essence_water = ESSENCE_SOFT_CAP - 2;
        w.seed_monster(&m);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| essence_train(ctx, 11, Affinity::Water)),
            Ok(())
        );
        assert_eq!(w.monster(11).essence_water, ESSENCE_SOFT_CAP);
    }

    /// consume_crystalized_essence: success burns exactly one item and grants the
    /// ITEM's affinity/amount; it shares essence_train's clock (a train one ms
    /// before the cooldown is refused); a non-essence item is refused unburnt.
    #[test]
    fn nh_consume_crystalized_essence_grants_item_and_shares_the_clock() {
        let fx = fixture();
        let w = growth_world(&fx);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| consume_crystalized_essence(
                ctx,
                11,
                WATER_ESSENCE
            )),
            Ok(())
        );
        assert_eq!(w.count(a(), WATER_ESSENCE), 1);
        let after = w.monster(11);
        assert_eq!(
            (after.essence_water, after.last_essence_train_at_ms),
            (103, T0)
        );
        w.assert_pub_consistent(11);
        let before = w.snapshot();
        let early = T0 + ESSENCE_TRAIN_COOLDOWN_MS - 1;
        assert_eq!(
            fx.run_as_at(a(), at(early), |ctx| essence_train(ctx, 11, Affinity::Fire)),
            Err("essence training cooldown not yet elapsed".to_string()),
            "one shared clock"
        );
        assert_eq!(w.snapshot(), before);

        drop(fx);
        let fx = fixture();
        let w = growth_world(&fx);
        w.stack(a(), BAIT, 2);
        let before = w.snapshot();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| consume_crystalized_essence(
                ctx, 11, BAIT
            )),
            Err("item is not crystalized essence".to_string())
        );
        assert_eq!(w.snapshot(), before, "a wrong item is never burnt");
    }

    /// Heal location 1's tile, in zone 0 (`x != y`).
    const HEAL_TILE: (i32, i32) = (8, 3);

    /// Heal location 1 (zone 0) re-seeded with an ITEM cost so the spend is
    /// observable; the RON cache still prices it at 0 currency. A's and B's
    /// characters stand on the heal tile.
    fn heal_world(fx: &Fixture) -> World<'_> {
        let w = world(fx, true);
        w.locs.seed(&HealLocationRow {
            location_id: 1,
            zone_id: 0,
            tile_x: HEAL_TILE.0,
            tile_y: HEAL_TILE.1,
            cost_item_id: Some(NOT_FOOD),
            cost_qty: 1,
            cooldown_ms: 30_000,
            cost_currency: 0,
        });
        w.join(a(), 1, 0);
        w.join(b(), 2, 0);
        for entity_id in [1, 2] {
            w.place_char(entity_id, 0, HEAL_TILE.0, HEAL_TILE.1);
        }
        w.seed_monster(&monster(11, a(), 0));
        w.seed_monster(&monster(12, a(), PARTY_SLOT_NONE));
        w.seed_monster(&monster(21, b(), 0));
        w.stack(a(), NOT_FOOD, 2);
        w.stack(b(), NOT_FOOD, 2);
        w
    }

    /// Success heals ONLY the caller's party (boxed and stranger monsters keep
    /// their HP), spends the cost from the caller's own stack, dual-writes, and
    /// upserts the caller's cooldown row.
    #[test]
    fn nh_heal_party_heals_only_the_callers_party() {
        let fx = fixture();
        let w = heal_world(&fx);
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| heal_party(ctx, 1)), Ok(()));
        assert_eq!(
            w.monster(11).current_hp,
            40,
            "party monster healed to stat_hp"
        );
        assert_eq!(w.monster(12).current_hp, 5, "boxed monster untouched");
        assert_eq!(w.monster(21).current_hp, 5, "stranger's party untouched");
        w.assert_pub_consistent(11);
        assert_eq!((w.count(a(), NOT_FOOD), w.count(b(), NOT_FOOD)), (1, 2));
        let cd: Vec<(Identity, i64)> = w
            .cooldowns
            .rows()
            .iter()
            .map(|r| (r.owner_identity, r.last_heal_at_ms))
            .collect();
        assert_eq!(cd, vec![(a(), T0)]);

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 30_000), |ctx| heal_party(ctx, 1)),
            Ok(()),
            "exactly at cooldown_ms the heal is admitted"
        );
        assert_eq!(w.cooldowns.rows().len(), 1, "upsert, not a second row");
        assert_eq!(w.cooldowns.rows()[0].last_heal_at_ms, T0 + 30_000);
    }

    /// heal_party refusals, each before any write: unjoined caller, the heal
    /// tile's coordinates in another zone, in battle (PvP side B), one ms inside
    /// the location cooldown, and a caller without the cost item (a stranger's
    /// stack is never spent).
    #[test]
    fn nh_heal_party_refusals_write_nothing() {
        type Setup = fn(&World<'_>);
        let cases: [(&str, Identity, i64, Setup, &str); 5] = [
            ("unjoined", c(), T0, |_| {}, "not joined"),
            (
                "wrong zone",
                a(),
                T0,
                |w| w.place_char(1, 5, HEAL_TILE.0, HEAL_TILE.1),
                "the healer is not close enough",
            ),
            (
                "in battle as PvP side B",
                a(),
                T0,
                |w| w.battles.seed(&battle(b(), a())),
                "cannot heal during an ongoing battle",
            ),
            (
                "inside cooldown",
                a(),
                T0 + 29_999,
                |w| {
                    w.cooldowns.seed(&HealCooldown {
                        owner_identity: a(),
                        last_heal_at_ms: T0,
                    })
                },
                "heal cooldown not yet elapsed",
            ),
            (
                "no cost item",
                a(),
                T0,
                |w| {
                    w.stacks.remove(a());
                },
                "item not in inventory",
            ),
        ];
        for (label, caller, now, setup, want) in cases {
            let fx = fixture();
            let w = heal_world(&fx);
            setup(&w);
            let before = w.snapshot();
            let got = fx.run_as_at(caller, at(now), |ctx| heal_party(ctx, 1));
            assert_eq!(got, Err(want.to_string()), "{label}");
            assert_eq!(w.snapshot(), before, "{label}: nothing written");
        }
    }

    /// The one refusal `heal_party` gives a caller who is not at the heal tile.
    const HEALER_NOT_CLOSE: &str = "the healer is not close enough";

    /// `heal_party` serves only a caller whose character stands in the heal
    /// location's zone within TALK_RANGE (Manhattan 2, inclusive) of its tile; any
    /// other caller — too far, another zone, no character — gets one refusal and
    /// nothing is written (monsters, monster_pub, stacks, cooldowns and characters
    /// byte-identical; the location charges no currency, so no wallet is read).
    /// Each refused caller is then moved onto the tile in the same fixture and
    /// healed, so every refusal is of a heal that would otherwise succeed. The
    /// reach check comes after the location lookup and before the battle,
    /// cooldown and cost guards.
    ///
    /// kills:
    ///   - a reach check that compares only the zones: (3, 0), (0, -3), (2, 1) and
    ///     (-1, -2) in the heal zone are healed.
    ///   - `<` for `<=`: (2, 0) and (0, -2) are healed.
    ///   - Chebyshev distance: (2, 1) and (-1, -2) are Chebyshev 2, Manhattan 3.
    ///   - the zone dropped: the heal tile's coordinates and (1, 0) in zone 5.
    ///   - the reach check after the battle, cooldown or cost guard: a caller off
    ///     the tile who is also in battle, inside the cooldown or without the cost
    ///     item gets the reach text, and on the tile gets that guard's own text.
    ///   - the character read before the location lookup: an unknown location
    ///     answers `heal location not found` with no character row too.
    ///   - a text per cause: every off-tile caller is compared against the one
    ///     literal.
    #[test]
    fn heal_party_is_refused_off_the_heal_tile() {
        type Setup = fn(&World<'_>);
        /// Every row a heal could write, plus the characters.
        fn rows(w: &World<'_>) -> Vec<Vec<u8>> {
            let mut all = w.snapshot();
            all.push(to_vec(&w.chars.rows()).unwrap());
            all
        }
        /// A heal at `now` that succeeds: party monster 11 back to 40 HP, one cost
        /// item spent, A's cooldown stamped `now`.
        fn healed(fx: &Fixture, w: &World<'_>, now: i64, label: &str) {
            let held = w.count(a(), NOT_FOOD);
            assert_eq!(
                fx.run_as_at(a(), at(now), |ctx| heal_party(ctx, 1)),
                Ok(()),
                "{label}"
            );
            assert_eq!(w.monster(11).current_hp, 40, "{label}: party healed");
            assert_eq!(
                w.count(a(), NOT_FOOD),
                held - 1,
                "{label}: one cost item spent"
            );
            let cd: Vec<(Identity, i64)> = w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            assert_eq!(cd, vec![(a(), now)], "{label}: cooldown stamped");
        }
        /// A heal of `location_id` at `now`, refused with exactly `want`, writing nothing.
        fn refused(
            fx: &Fixture,
            w: &World<'_>,
            location_id: u32,
            now: i64,
            want: &str,
            label: &str,
        ) {
            let before = rows(w);
            assert_eq!(
                fx.run_as_at(a(), at(now), |ctx| heal_party(ctx, location_id)),
                Err(want.to_string()),
                "{label}"
            );
            assert_eq!(rows(w), before, "{label}: nothing written");
        }
        let (hx, hy) = HEAL_TILE;

        // On the tile, and at Manhattan 1 and exactly 2 from it.
        for (dx, dy) in [(0, 0), (1, 0), (0, -1), (2, 0), (0, -2), (-1, 1)] {
            let fx = fixture();
            let w = heal_world(&fx);
            w.place_char(1, 0, hx + dx, hy + dy);
            healed(&fx, &w, T0, &format!("({dx}, {dy}) from the heal tile"));
        }

        // (zone, offset from the tile); `None` is a caller with no character row.
        let off_tile: [(u32, Option<(i32, i32)>); 7] = [
            (0, Some((3, 0))),
            (0, Some((0, -3))),
            (0, Some((2, 1))),
            (0, Some((-1, -2))),
            (5, Some((0, 0))),
            (5, Some((1, 0))),
            (0, None),
        ];
        for (zone, offset) in off_tile {
            let label = format!("zone {zone}, offset {offset:?}");
            let fx = fixture();
            let w = heal_world(&fx);
            match offset {
                Some((dx, dy)) => w.place_char(1, zone, hx + dx, hy + dy),
                None => assert_eq!(w.chars.remove(1), 1, "fixture: A's character row"),
            }
            refused(&fx, &w, 1, T0, HEALER_NOT_CLOSE, &label);
            w.place_char(1, 0, hx, hy);
            healed(&fx, &w, T0, &format!("{label}, then on the tile"));
        }

        // Off the tile, the reach refusal comes before every later guard; on the
        // tile, that guard refuses with its own text.
        let armed: [(&str, i64, Setup, &str); 3] = [
            (
                "in battle as PvP side B",
                T0,
                |w| w.battles.seed(&battle(b(), a())),
                "cannot heal during an ongoing battle",
            ),
            (
                "inside the cooldown",
                T0 + 29_999,
                |w| {
                    w.cooldowns.seed(&HealCooldown {
                        owner_identity: a(),
                        last_heal_at_ms: T0,
                    })
                },
                "heal cooldown not yet elapsed",
            ),
            (
                "without the cost item",
                T0,
                |w| {
                    w.stacks.remove(a());
                },
                "item not in inventory",
            ),
        ];
        for (label, now, setup, later) in armed {
            let fx = fixture();
            let w = heal_world(&fx);
            setup(&w);
            w.place_char(1, 0, hx + 3, hy);
            let off = format!("{label}, off the tile");
            refused(&fx, &w, 1, now, HEALER_NOT_CLOSE, &off);
            w.place_char(1, 0, hx, hy);
            let on = format!("{label}, on the tile");
            refused(&fx, &w, 1, now, later, &on);
        }

        // An unknown location is answered before any look at the caller's character.
        let fx = fixture();
        let w = heal_world(&fx);
        let lost = "heal location not found";
        refused(&fx, &w, 77, T0, lost, "location 77, on the heal tile");
        w.place_char(1, 0, hx + 3, hy);
        refused(&fx, &w, 77, T0, lost, "location 77, off the heal tile");
        assert_eq!(w.chars.remove(1), 1, "fixture: A's character row");
        refused(&fx, &w, 77, T0, lost, "location 77, no character row");
        w.place_char(1, 0, hx, hy);
        healed(&fx, &w, T0, "location 1, on the heal tile");
    }

    /// `heal_party(location_id)` measures the caller against THE REQUESTED location's
    /// tile. Three locations: 1 at `HEAL_TILE` (8, 3) in zone 0, 2 at (20, 12) in zone 0
    /// (12 + 9 tiles away), and 3 on location 2's coordinates in zone 7; none charges
    /// currency. On location 2's tile, location 1 and location 3 are refused with the
    /// reach text and write nothing, then location 2 heals; on location 1's tile the
    /// mirror holds, and location 2 stays refused for reach inside location 1's cooldown.
    /// Standing on location 3's coordinates in zone 7, location 3 heals, so it is a live
    /// location.
    ///
    /// kills: reach judged against any heal location in the caller's zone (location 1
    /// is accepted from location 2's tile); against the nearest heal location (the same);
    /// against the first `heal_location_row` row; against a location on the same
    /// coordinates in another zone (location 3 accepted from location 2's tile).
    #[test]
    fn heal_party_measures_reach_against_the_requested_location() {
        const B_TILE: (i32, i32) = (20, 12);
        const OTHER_ZONE: u32 = 7;
        fn sites(fx: &Fixture) -> World<'_> {
            let w = heal_world(fx);
            for (location_id, zone_id) in [(2, 0), (3, OTHER_ZONE)] {
                w.locs.seed(&HealLocationRow {
                    location_id,
                    zone_id,
                    tile_x: B_TILE.0,
                    tile_y: B_TILE.1,
                    cost_item_id: Some(NOT_FOOD),
                    cost_qty: 1,
                    cooldown_ms: 30_000,
                    cost_currency: 0,
                });
            }
            w
        }
        fn rows(w: &World<'_>) -> Vec<Vec<u8>> {
            let mut all = w.snapshot();
            all.push(to_vec(&w.chars.rows()).unwrap());
            all
        }
        fn heal(fx: &Fixture, location_id: u32, now: i64) -> Result<(), String> {
            fx.run_as_at(a(), at(now), |ctx| heal_party(ctx, location_id))
        }
        fn refused(fx: &Fixture, w: &World<'_>, location_id: u32, now: i64, label: &str) {
            let before = rows(w);
            assert_eq!(
                heal(fx, location_id, now),
                Err(HEALER_NOT_CLOSE.to_string()),
                "{label}"
            );
            assert_eq!(rows(w), before, "{label}: nothing written");
        }
        fn healed(fx: &Fixture, w: &World<'_>, location_id: u32, label: &str) {
            let held = w.count(a(), NOT_FOOD);
            assert_eq!(heal(fx, location_id, T0), Ok(()), "{label}");
            assert_eq!(w.monster(11).current_hp, 40, "{label}: party healed");
            assert_eq!(w.count(a(), NOT_FOOD), held - 1, "{label}: cost spent");
            let cd: Vec<(Identity, i64)> = w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            assert_eq!(cd, vec![(a(), T0)], "{label}: cooldown written");
        }

        // On location 2's tile: 1 and 3 refused, then 2 heals.
        let fx = fixture();
        let w = sites(&fx);
        w.place_char(1, 0, B_TILE.0, B_TILE.1);
        refused(&fx, &w, 1, T0, "on 2's tile, asking for 1");
        refused(&fx, &w, 3, T0, "on 2's tile, asking for 3 (zone 7)");
        healed(&fx, &w, 2, "on 2's tile, asking for 2");
        drop(fx);

        // The mirror: on location 1's tile, 2 refused, then 1 heals; 2 is still refused
        // for reach inside the cooldown that heal started.
        let fx = fixture();
        let w = sites(&fx);
        w.place_char(1, 0, HEAL_TILE.0, HEAL_TILE.1);
        refused(&fx, &w, 2, T0, "on 1's tile, asking for 2");
        healed(&fx, &w, 1, "on 1's tile, asking for 1");
        refused(&fx, &w, 2, T0 + 1, "in 1's cooldown, asking for 2");
        drop(fx);

        // Location 3 is live: from its own coordinates in its own zone it heals.
        let fx = fixture();
        let w = sites(&fx);
        w.place_char(1, OTHER_ZONE, B_TILE.0, B_TILE.1);
        refused(&fx, &w, 2, T0, "on 3's tile, asking for 2");
        healed(&fx, &w, 3, "on 3's tile in zone 7, asking for 3");
    }

    impl World<'_> {
        /// Stand character `entity_id` on `(x, y)` in `zone_id`, replacing any row it had.
        fn place_char(&self, entity_id: u64, zone_id: u32, x: i32, y: i32) {
            self.chars.remove(entity_id);
            self.chars.seed(&Character {
                entity_id,
                zone_id,
                tile_x: x,
                tile_y: y,
                facing: Direction::South,
                action: ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                move_queue: vec![],
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            });
        }
    }

    /// EV-no-idle-accrual (M9: growth comes from ACTIVE play only), on the
    /// shipped ctx shell: an intent 60 s after the last one mints a Quality-Time
    /// tick; an intent after an idle gap longer than QT_IDLE_GAP_MS credits
    /// NOTHING (re-anchor only) and leaves monster_pub alone.
    #[test]
    fn nh_quality_time_accrues_only_under_active_play() {
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.quality_time_window_start_ms = T0;
        w.seed_monster(&m);

        let t1 = T0 + QT_TICK_MS;
        assert!(
            accrue_quality_time(&fx.ctx_at(at(t1)), 11),
            "active gap ticks"
        );
        assert_eq!(w.monster(11).quality_time_ticks_total, 45);
        w.assert_pub_consistent(11);

        let pubs_before = to_vec(&w.pubs.rows()).unwrap();
        let t2 = t1 + QT_IDLE_GAP_MS + 1;
        assert!(
            !accrue_quality_time(&fx.ctx_at(at(t2)), 11),
            "idle gap never ticks"
        );
        let after = w.monster(11);
        assert_eq!(after.quality_time_ticks_total, 45, "no idle credit");
        assert_eq!(
            after.quality_time_window_ms, 60_000,
            "window unchanged by idle time"
        );
        assert_eq!(after.quality_time_window_start_ms, t2, "re-anchored");
        assert_eq!(to_vec(&w.pubs.rows()).unwrap(), pubs_before);
    }

    /// EV-no-idle-accrual time-skip: with the monster rows WRITE-WALLED (any
    /// growth write aborts the process), the scheduled movement_tick runs as the
    /// module identity every hour for 48 simulated hours over a party whose
    /// owner sends no intent — it does its own work (normalises the character
    /// to Idle) and every monster / monster_pub row stays byte-identical. A
    /// non-scheduler caller is refused. Queue-draining moves reach the grass /
    /// encounter path, which the movement suite owns.
    #[test]
    fn nh_movement_tick_time_skip_never_grows_monsters() {
        let fx = fixture();
        let w = world(&fx, false);
        let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
        // The tick finds the zone's player through this index (the zone ticks
        // only while a player's character is in it).
        let _ = fx.table_keyed::<Player, u64>("player", "entity_id", |r| r.entity_id);
        w.join(a(), 1, 0);
        w.chars.remove(1);
        w.chars.seed(&Character {
            entity_id: 1,
            zone_id: 0,
            tile_x: 1,
            tile_y: 1,
            facing: Direction::South,
            action: ActionState::Walking,
            move_started_at_ms: 0,
            sprite_id: 0,
            move_queue: vec![],
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
        let mut m = monster(11, a(), 0);
        m.quality_time_window_start_ms = T0;
        w.seed_monster(&m);
        w.seed_monster(&monster(12, a(), 1));
        let growth_before = (
            to_vec(&w.monsters.rows()).unwrap(),
            to_vec(&w.pubs.rows()).unwrap(),
        );
        let sched = || MovementTickSchedule {
            id: 1,
            zone_id: 0,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| movement_tick(ctx, sched())),
            Err("movement_tick is scheduler-only".to_string())
        );
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        for hour in 1..=48 {
            let now = T0 + hour * 3_600_000;
            assert_eq!(
                fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched())),
                Ok(()),
                "hour {hour}"
            );
        }
        assert_eq!(
            w.chars.rows()[0].action,
            ActionState::Idle,
            "the tick ran its body (normalised the idle character)"
        );
        assert_eq!(
            (
                to_vec(&w.monsters.rows()).unwrap(),
                to_vec(&w.pubs.rows()).unwrap()
            ),
            growth_before,
            "48 h of scheduler ticks with no intent must not move any growth field"
        );
    }

    /// A Quality-Time credit that CROSSES a public tier band (49 -> 50 ticks)
    /// re-projects monster_pub; the unchanged-tier skip must never swallow a
    /// real tier change (the public row would advertise a stale tier).
    #[test]
    fn nh_quality_time_tier_crossing_reprojects_monster_pub() {
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.quality_time_ticks_total = 49;
        m.quality_time_window_start_ms = T0;
        w.seed_monster(&m);
        let tier_before = game_core::quality_time_tier_of(49);
        assert!(accrue_quality_time(&fx.ctx_at(at(T0 + QT_TICK_MS)), 11));
        assert_eq!(w.monster(11).quality_time_ticks_total, 50);
        let p = w
            .pubs
            .rows()
            .into_iter()
            .find(|p| p.monster_id == 11)
            .unwrap();
        assert_ne!(
            p.quality_time_tier, tier_before,
            "fixture must cross a band"
        );
        assert_eq!(p.quality_time_tier, game_core::quality_time_tier_of(50));
        w.assert_pub_consistent(11);
    }

    /// qf-3 (QF3.2): the Quality-Time tail's tier-crossing re-projection of
    /// monster_pub carries the care anchor forward unchanged, both when the tail
    /// runs on its own and when it runs as `care`'s tail right after care stamped
    /// the anchor (care's dual-write, then `accrue_quality_time` re-projecting the
    /// pub row because the tier crossed a band).
    ///
    /// Kills: a re-projection that zeroes the anchor (`new_pub.last_care_at_ms =
    /// 0;` after `pub_from_monster` in `accrue_quality_time`; it survived every
    /// other fixture because each one whose accrual crosses a band carries anchor
    /// 0, while in play the owner's client would read a cooling monster as ready
    /// and the server would reject the press); a tail that stamps the anchor with
    /// the accrual clock, on the pub row or the private row (Quality Time accrues
    /// while walking, so every walk would restart the care cooldown); and a
    /// vacuous pass where the pub row was never rewritten (the tier must cross
    /// the 49 -> 50 band and the private row must reach 50 ticks).
    #[test]
    fn nh_quality_time_tier_crossing_preserves_the_care_anchor() {
        // A distinct nonzero anchor: not T0, not 0, not any sibling i64 column.
        let anchor = T0 - 777_777;
        let tier_before = game_core::quality_time_tier_of(49);

        // 1. The tail on its own, at the accrual clock T0 + QT_TICK_MS.
        let fx = fixture();
        let w = world(&fx, true);
        let mut m = monster(11, a(), 0);
        m.quality_time_ticks_total = 49;
        m.quality_time_window_start_ms = T0;
        m.last_care_at_ms = anchor;
        w.seed_monster(&m);
        let seeded = pub11(&w);
        assert_eq!(
            seeded.last_care_at_ms, anchor,
            "fixture: the seeded pub row carries the anchor"
        );
        assert_eq!(
            seeded.quality_time_tier, tier_before,
            "fixture: the seeded pub row carries the 49-tick tier"
        );
        assert!(
            accrue_quality_time(&fx.ctx_at(at(T0 + QT_TICK_MS)), 11),
            "fixture: one full tick of credit advances the counter"
        );
        assert_eq!(w.monster(11).quality_time_ticks_total, 50);
        let after = pub11(&w);
        assert_ne!(
            after.quality_time_tier, tier_before,
            "anti-vacuity: the tier crossed a band, so the tail REWROTE the pub row"
        );
        assert_eq!(after.quality_time_tier, game_core::quality_time_tier_of(50));
        assert_eq!(
            after.last_care_at_ms, anchor,
            "the tier-crossing re-projection must carry the care anchor forward on the pub row \
             (neither 0 nor the accrual clock)"
        );
        assert_eq!(
            w.monster(11).last_care_at_ms,
            anchor,
            "Quality-Time accrual never touches the private row's care anchor"
        );
        w.assert_pub_consistent(11);

        // 2. The composition every successful care runs: care stamps `now` on both
        // rows, then its Quality-Time tail credits one tick (window opened exactly
        // QT_TICK_MS before `now`), crosses the band and re-projects the pub row.
        // `now` clears the cooldown measured from `anchor`.
        drop(fx);
        let fx = fixture();
        let w = world(&fx, true);
        let now = T0 + CARE_COOLDOWN_MS;
        let mut m = monster(11, a(), 0);
        m.quality_time_ticks_total = 49;
        m.quality_time_window_start_ms = now - QT_TICK_MS;
        m.last_care_at_ms = anchor;
        w.seed_monster(&m);
        assert_eq!(fx.run_as_at(a(), at(now), |ctx| care(ctx, 11)), Ok(()));
        assert_eq!(
            w.monster(11).quality_time_ticks_total,
            50,
            "fixture: care's Quality-Time tail credited exactly one tick"
        );
        let after = pub11(&w);
        assert_ne!(
            after.quality_time_tier, tier_before,
            "anti-vacuity: care's tail crossed a band, so it RE-PROJECTED the pub row after \
             care's own dual-write"
        );
        assert_eq!(
            after.last_care_at_ms, now,
            "the care stamp must survive the tail's re-projection of the pub row"
        );
        assert_eq!(w.monster(11).last_care_at_ms, now);
        w.assert_pub_consistent(11);
    }

    /// Claim re-key moves the caller's heal cooldown anchor verbatim (so a
    /// claim cannot reset the heal cooldown); erase removes it, owner-scoped.
    #[test]
    fn nh_heal_cooldown_rekey_and_erase() {
        let fx = fixture();
        let w = world(&fx, true);
        w.cooldowns.seed(&HealCooldown {
            owner_identity: a(),
            last_heal_at_ms: T0,
        });
        w.cooldowns.seed(&HealCooldown {
            owner_identity: b(),
            last_heal_at_ms: T0 + 1,
        });
        let rows = |w: &World<'_>| {
            let mut r: Vec<(Identity, i64)> = w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            r.sort_by_key(|x| x.1);
            r
        };
        let ctx = fx.ctx();
        crate::raising::rekey_heal_cooldown(&ctx, a(), c());
        assert_eq!(rows(&w), vec![(c(), T0), (b(), T0 + 1)]);
        crate::raising::erase_heal_cooldown(&ctx, c());
        assert_eq!(rows(&w), vec![(b(), T0 + 1)]);
    }

    // -----------------------------------------------------------------------
    // Item debits and trade locks: heal_party's item cost is taken in one
    // inventory write and refused before any write when the caller is short of it
    // or a trade lock leaves too little of it free; train and essence name a
    // shortfall when the caller holds none of the item. Locks are real
    // `trade_session` / `trade_offer` rows under the indexes the lock reads use.
    // -----------------------------------------------------------------------

    const ITEM_IN_TRADE: &str = "item is in an active trade";
    const NOT_ENOUGH_ITEM: &str = "not enough of that item";

    /// The `trade_session` table under both participant indexes (one row store).
    fn sessions(fx: &Fixture) -> Handle<'_, crate::schema::TradeSession> {
        let _ = fx.table::<crate::schema::TradeSession>("trade_session", "partner", |r| r.partner);
        fx.table::<crate::schema::TradeSession>("trade_session", "opener", |r| r.opener)
    }

    /// Session 1 between `opener` and `partner`; each side lists its `(item_id, qty)`
    /// items and is confirmed as given. No monsters, no currency.
    fn session(
        opener: Identity,
        opener_items: &[(u32, u32)],
        opener_confirmed: bool,
        partner: Identity,
        partner_items: &[(u32, u32)],
        partner_confirmed: bool,
    ) -> crate::schema::TradeSession {
        let offer = |items: &[(u32, u32)]| game_core::trading::TradeSessionOffer {
            monster_ids: vec![],
            items: items
                .iter()
                .map(|&(item_id, qty)| TradeItem { item_id, qty })
                .collect(),
            currency: 0,
            cards: vec![],
        };
        crate::schema::TradeSession {
            session_id: 1,
            opener,
            partner,
            opener_offer: offer(opener_items),
            partner_offer: offer(partner_items),
            opener_confirmed,
            partner_confirmed,
            revision: 1,
            created_at_ms: T0,
        }
    }

    /// The heal world plus the session and wallet tables a heal could read as a lock
    /// or write as a charge.
    struct CostWorld<'a> {
        w: World<'a>,
        sessions: Handle<'a, crate::schema::TradeSession>,
        wallets: Handle<'a, crate::schema::PlayerWallet>,
    }

    /// `heal_world` with location 1 costing `cost_qty` of `NOT_FOOD` (no currency in
    /// the content cache), A holding `held` of it (none when 0; B still holds 2), A's
    /// wallet at 100, and the session table registered and empty.
    fn cost_world(fx: &Fixture, cost_qty: u32, held: u32) -> CostWorld<'_> {
        let w = heal_world(fx);
        assert_eq!(w.locs.remove(1), 1, "fixture: heal location 1");
        w.locs.seed(&HealLocationRow {
            location_id: 1,
            zone_id: 0,
            tile_x: HEAL_TILE.0,
            tile_y: HEAL_TILE.1,
            cost_item_id: Some(NOT_FOOD),
            cost_qty,
            cooldown_ms: 30_000,
            cost_currency: 0,
        });
        assert_eq!(w.stacks.remove(a()), 1, "fixture: A's cost stack");
        if held > 0 {
            w.stack(a(), NOT_FOOD, held);
        }
        let wallets =
            fx.table::<crate::schema::PlayerWallet>("player_wallet", "owner_identity", |r| {
                r.owner_identity
            });
        wallets.seed(&crate::schema::PlayerWallet {
            owner_identity: a(),
            balance: 100,
        });
        CostWorld {
            w,
            sessions: sessions(fx),
            wallets,
        }
    }

    impl CostWorld<'_> {
        /// Monsters, monster_pub, stacks, cooldowns, sessions, offers and wallets.
        fn rows(&self) -> Vec<Vec<u8>> {
            let mut all = self.w.snapshot();
            all.push(to_vec(&self.sessions.rows()).expect("sessions encode"));
            all.push(to_vec(&self.w.offers.rows()).expect("offers encode"));
            all.push(to_vec(&self.wallets.rows()).expect("wallets encode"));
            all
        }

        /// A's `heal_party(1)` at T0 is refused with exactly `want` and nothing is
        /// written: every row byte-identical, no write syscall on any table a heal
        /// writes, party monster 11 still at 5 HP.
        fn refused(&self, fx: &Fixture, want: &str, label: &str) {
            let before = self.rows();
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| heal_party(ctx, 1)),
                Err(want.to_string()),
                "{label}"
            );
            assert_eq!(self.rows(), before, "{label}: nothing changed");
            for table in [
                "inventory",
                "monster",
                "monster_pub",
                "heal_cooldown",
                "player_wallet",
            ] {
                assert_eq!(fx.writes_to(table), 0, "{label}: no write to {table}");
            }
            assert_eq!(self.w.monster(11).current_hp, 5, "{label}: not healed");
        }

        /// A's `heal_party(1)` at T0 heals the party and takes exactly `cost` of A's
        /// `held` cost items in ONE inventory write; B's stack and the wallet are
        /// untouched and A's cooldown is stamped.
        fn healed(&self, fx: &Fixture, held: u32, cost: u32, label: &str) {
            let wallets_before = to_vec(&self.wallets.rows()).expect("wallets encode");
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| heal_party(ctx, 1)),
                Ok(()),
                "{label}"
            );
            assert_eq!(
                fx.writes_to("inventory"),
                1,
                "{label}: the cost is one inventory write"
            );
            assert_eq!(
                self.w.count(a(), NOT_FOOD),
                held - cost,
                "{label}: exactly {cost} spent"
            );
            assert_eq!(
                self.w.count(b(), NOT_FOOD),
                2,
                "{label}: B's stack untouched"
            );
            assert_eq!(self.w.monster(11).current_hp, 40, "{label}: party healed");
            let cd: Vec<(Identity, i64)> = self
                .w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            assert_eq!(cd, vec![(a(), T0)], "{label}: cooldown stamped");
            assert_eq!(
                to_vec(&self.wallets.rows()).expect("wallets encode"),
                wallets_before,
                "{label}: no currency charged"
            );
        }
    }

    /// A heal whose cost item the caller holds enough of, but a trade lock leaves too
    /// little of free, is refused with `"item is in an active trade"` before any write:
    /// monsters, monster_pub, stacks, cooldown, wallet, sessions and offers
    /// byte-identical, no write syscall. The lock is the caller's confirmed side of a
    /// session (as opener and as partner) or a legacy offer (as initiator and as
    /// counterparty). Controls in the same shape heal: the caller's side unconfirmed
    /// (the partner's confirmed side listing the item is not the caller's lock), a
    /// lock leaving exactly `cost_qty` free, and a lock on another item.
    ///
    /// kills:
    ///   - no lock check in heal_party (the locked item is consumed and the party
    ///     healed).
    ///   - a lock check after the cost debit or the heal (the stack or monster moved).
    ///   - only one lock source read (sessions or offers), or only one role.
    ///   - an unconfirmed side counted as a lock, or the partner's side read as the
    ///     caller's.
    ///   - `>=` for `>` (a lock leaving exactly cost_qty free is refused).
    ///   - the lock check run only when the stack holds MORE than cost_qty: a caller
    ///     holding exactly cost_qty, all of it locked, is healed and the locked stack
    ///     consumed (the exact-cost rows, session and offer locks alike).
    ///   - the lock compared without the item id (a lock on FOOD blocks NOT_FOOD).
    #[test]
    fn heal_party_refuses_a_cost_item_locked_by_a_confirmed_trade_session() {
        type Lock = fn(&CostWorld<'_>);
        let locked: [(&str, Lock); 4] = [
            ("A opened the session and confirmed 2", |cw| {
                cw.sessions
                    .seed(&session(a(), &[(NOT_FOOD, 2)], true, b(), &[], false))
            }),
            ("A is the partner and confirmed 2", |cw| {
                cw.sessions
                    .seed(&session(b(), &[], false, a(), &[(NOT_FOOD, 2)], true))
            }),
            ("a legacy offer A initiated lists 2", |cw| {
                let mut o = offer(a(), b());
                o.initiator_items = vec![TradeItem {
                    item_id: NOT_FOOD,
                    qty: 2,
                }];
                cw.w.offers.seed(&o);
            }),
            ("a legacy offer to A lists 2 of A's", |cw| {
                let mut o = offer(b(), a());
                o.counterparty_items = vec![TradeItem {
                    item_id: NOT_FOOD,
                    qty: 2,
                }];
                cw.w.offers.seed(&o);
            }),
        ];
        for (label, lock) in locked {
            let fx = fixture();
            let cw = cost_world(&fx, 2, 3);
            lock(&cw);
            cw.refused(&fx, ITEM_IN_TRADE, &format!("cost 2, 3 held, {label}"));
        }
        // The exact-cost boundary: A holds exactly the cost and every unit is locked.
        for (label, lock) in locked {
            let fx = fixture();
            let cw = cost_world(&fx, 2, 2);
            lock(&cw);
            cw.refused(
                &fx,
                ITEM_IN_TRADE,
                &format!("cost 2, exactly 2 held, {label}"),
            );
        }

        let free: [(&str, Lock); 4] = [
            ("nothing locked", |_| {}),
            ("A's side unconfirmed, B's confirmed side lists 3", |cw| {
                cw.sessions.seed(&session(
                    a(),
                    &[(NOT_FOOD, 2)],
                    false,
                    b(),
                    &[(NOT_FOOD, 3)],
                    true,
                ))
            }),
            ("A confirmed 1, leaving exactly 2 free", |cw| {
                cw.sessions
                    .seed(&session(a(), &[(NOT_FOOD, 1)], true, b(), &[], false))
            }),
            ("A confirmed 3 of another item", |cw| {
                cw.sessions
                    .seed(&session(a(), &[(FOOD, 3)], true, b(), &[], false))
            }),
        ];
        for (label, lock) in free {
            let fx = fixture();
            let cw = cost_world(&fx, 2, 3);
            lock(&cw);
            cw.healed(&fx, 3, 2, &format!("cost 2, 3 held, {label}"));
        }
    }

    /// A multi-unit item cost is taken in ONE inventory write: cost 3 of 5 leaves 2 on
    /// the same stack, cost 3 of exactly 3 deletes the stack in one write.
    ///
    /// kills: a per-unit `consume_one` loop (3 writes); a debit that takes 1 whatever
    /// `cost_qty` says; a drained cost stack left as an empty row.
    #[test]
    fn heal_party_takes_a_multi_unit_item_cost_in_one_inventory_write() {
        let fx = fixture();
        let cw = cost_world(&fx, 3, 5);
        cw.healed(&fx, 5, 3, "cost 3 of 5");
        drop(fx);

        let fx = fixture();
        let cw = cost_world(&fx, 3, 3);
        cw.healed(&fx, 3, 3, "cost 3 of exactly 3");
        assert!(
            !cw.w
                .stacks
                .rows()
                .iter()
                .any(|r| r.owner_identity == a() && r.item_id == NOT_FOOD),
            "the drained cost stack is deleted, not left at 0"
        );
    }

    /// A caller holding fewer cost items than the location asks is refused with
    /// `"not enough of that item"` before any write — with nothing locked, and also
    /// when the one held item is locked by a confirmed session side or a legacy offer
    /// (a shortfall is never reported as a trade). Holding exactly the cost heals.
    ///
    /// kills: a per-unit debit loop that spends the one held item before failing
    /// (the stack is gone and the inventory took a write); a shortfall answered with
    /// `"item not in inventory"` or the active-trade text; the lock checked before
    /// the raw holding.
    #[test]
    fn heal_party_short_of_the_cost_item_with_nothing_in_trade_gets_a_shortfall_reason() {
        type Lock = fn(&CostWorld<'_>);
        let cases: [(&str, Lock); 3] = [
            ("nothing locked", |_| {}),
            ("the 1 held is on A's confirmed session side", |cw| {
                cw.sessions
                    .seed(&session(a(), &[(NOT_FOOD, 1)], true, b(), &[], false))
            }),
            ("the 1 held is in a legacy offer", |cw| {
                let mut o = offer(a(), b());
                o.initiator_items = vec![TradeItem {
                    item_id: NOT_FOOD,
                    qty: 1,
                }];
                cw.w.offers.seed(&o);
            }),
        ];
        for (label, lock) in cases {
            let fx = fixture();
            let cw = cost_world(&fx, 2, 1);
            lock(&cw);
            cw.refused(&fx, NOT_ENOUGH_ITEM, &format!("cost 2, 1 held, {label}"));
            assert_eq!(cw.w.count(a(), NOT_FOOD), 1, "{label}: the 1 held is kept");
        }

        let fx = fixture();
        let cw = cost_world(&fx, 2, 2);
        cw.healed(&fx, 2, 2, "cost 2, exactly 2 held");
    }

    // -----------------------------------------------------------------------
    // pay_and_heal: the paying half of heal_party, over the location row and an
    // injected slice of heal-location definitions. The currency price is the
    // matching definition's; the item cost is the row's. Every fixture prices the
    // row's `cost_currency` differently from the definition so the two cannot be
    // confused, and B holds a wallet and a cost stack a heal by A never touches.
    // -----------------------------------------------------------------------

    const CURRENCY_IN_TRADE: &str = "currency is in an active trade";
    const NOT_ENOUGH_CURRENCY: &str = "not enough currency";
    /// The heal clock handed to `pay_and_heal`, apart from the T0 the fixture rows carry.
    const HEAL_AT: i64 = T0 + 4_242;
    /// The reducer context's clock during a `pay_and_heal` call: one millisecond off
    /// HEAL_AT, so a cooldown stamped from the context clock instead of `now` fails.
    const CONTEXT_CLOCK: i64 = HEAL_AT + 1;
    /// B's wallet balance.
    const B_BALANCE: u64 = 777;

    /// Heal location 1's row as `pay_and_heal` receives it: on the heal tile in zone 0,
    /// costing `cost_qty` of `cost_item_id`, naming `cost_currency`.
    fn heal_row(cost_item_id: Option<u32>, cost_qty: u32, cost_currency: u64) -> HealLocationRow {
        HealLocationRow {
            location_id: 1,
            zone_id: 0,
            tile_x: HEAL_TILE.0,
            tile_y: HEAL_TILE.1,
            cost_item_id,
            cost_qty,
            cooldown_ms: 30_000,
            cost_currency,
        }
    }

    /// A resolved definition pricing `location_id` at `cost_currency`. Its own item
    /// cost (4 FOOD, which nobody holds) differs from every row's.
    fn heal_def(location_id: u32, cost_currency: u64) -> HealLocationDef {
        HealLocationDef {
            location_id,
            zone_id: 0,
            tile_x: HEAL_TILE.0,
            tile_y: HEAL_TILE.1,
            cost_item_id: Some(FOOD),
            cost_qty: 4,
            cooldown_ms: 30_000,
            cost_currency,
        }
    }

    /// Session 1 between `opener` and `partner`, no items, each side offering the
    /// currency given and confirmed as given.
    fn currency_session(
        opener: Identity,
        opener_currency: u64,
        opener_confirmed: bool,
        partner: Identity,
        partner_currency: u64,
        partner_confirmed: bool,
    ) -> crate::schema::TradeSession {
        let mut s = session(
            opener,
            &[],
            opener_confirmed,
            partner,
            &[],
            partner_confirmed,
        );
        s.opener_offer.currency = opener_currency;
        s.partner_offer.currency = partner_currency;
        s
    }

    /// `cost_world` with location 1's stored row equal to `loc`, A holding `held`
    /// NOT_FOOD (B still 2), A's wallet at `balance`, B's at `B_BALANCE`, and the
    /// wallet table open to writes.
    fn priced_world<'a>(
        fx: &'a Fixture,
        loc: &HealLocationRow,
        held: u32,
        balance: u64,
    ) -> CostWorld<'a> {
        let cw = cost_world(fx, loc.cost_qty, held);
        assert_eq!(cw.w.locs.remove(1), 1, "fixture: heal location 1");
        cw.w.locs
            .seed(&heal_row(loc.cost_item_id, loc.cost_qty, loc.cost_currency));
        let _ = fx
            .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        assert_eq!(cw.wallets.remove(a()), 1, "fixture: A's wallet");
        for (owner_identity, balance) in [(a(), balance), (b(), B_BALANCE)] {
            cw.wallets.seed(&PlayerWallet {
                owner_identity,
                balance,
            });
        }
        cw
    }

    impl CostWorld<'_> {
        fn balance_of(&self, who: Identity) -> Option<u64> {
            self.wallets
                .rows()
                .iter()
                .find(|r| r.owner_identity == who)
                .map(|r| r.balance)
        }

        /// Sessions, offers, players, characters, heal locations and battles: rows a
        /// heal never writes.
        fn untouched_tables(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.sessions.rows()).expect("sessions encode"),
                to_vec(&self.w.offers.rows()).expect("offers encode"),
                to_vec(&self.w.players.rows()).expect("players encode"),
                to_vec(&self.w.chars.rows()).expect("characters encode"),
                to_vec(&self.w.locs.rows()).expect("locations encode"),
                to_vec(&self.w.battles.rows()).expect("battles encode"),
            ]
        }

        /// A's `pay_and_heal(loc, defs)` at HEAL_AT is refused with exactly `want` and
        /// nothing is written: every row byte-identical, no write syscall on any table
        /// a heal writes, party monster 11 still at 5 HP, no cooldown row.
        fn pay_refused(
            &self,
            fx: &Fixture,
            loc: &HealLocationRow,
            defs: &[HealLocationDef],
            want: &str,
            label: &str,
        ) {
            let before = (self.rows(), self.untouched_tables());
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(CONTEXT_CLOCK), |ctx| pay_and_heal(
                    ctx,
                    a(),
                    loc,
                    defs,
                    HEAL_AT
                )),
                Err(want.to_string()),
                "{label}"
            );
            assert_eq!(
                (self.rows(), self.untouched_tables()),
                before,
                "{label}: nothing changed"
            );
            for table in [
                "inventory",
                "monster",
                "monster_pub",
                "heal_cooldown",
                "player_wallet",
            ] {
                assert_eq!(fx.writes_to(table), 0, "{label}: no write to {table}");
            }
            assert_eq!(self.w.monster(11).current_hp, 5, "{label}: not healed");
            assert!(
                self.w.cooldowns.rows().is_empty(),
                "{label}: no cooldown row"
            );
        }

        /// A's `pay_and_heal(loc, defs)` at HEAL_AT succeeds and writes exactly this:
        /// `taken` off A's NOT_FOOD stack (one inventory write, none when 0), `charged`
        /// off A's wallet (one wallet write, none when 0), monster 11 and its pub row at
        /// full HP (40), and the cooldown table holding only `(A, HEAL_AT)`. Every
        /// other row of those tables (B's stack and wallet, the boxed and the
        /// stranger's monsters) and every other table is unchanged.
        fn pay_healed(
            &self,
            fx: &Fixture,
            loc: &HealLocationRow,
            defs: &[HealLocationDef],
            taken: u32,
            charged: u64,
            label: &str,
        ) {
            assert!(
                taken < self.w.count(a(), NOT_FOOD),
                "fixture: A holds more than {taken}"
            );
            assert_eq!(self.w.count(b(), NOT_FOOD), 2, "fixture: B's stack");
            assert_eq!(self.balance_of(b()), Some(B_BALANCE), "fixture: B's wallet");
            assert_eq!(self.w.monster(11).current_hp, 5, "fixture: 11 hurt");
            assert!(self.w.cooldowns.rows().is_empty(), "fixture: no cooldown");

            let mut stacks = self.w.stacks.rows();
            for r in &mut stacks {
                if r.owner_identity == a() && r.item_id == NOT_FOOD {
                    r.count -= taken;
                }
            }
            let mut wallets = self.wallets.rows();
            for r in &mut wallets {
                if r.owner_identity == a() {
                    r.balance -= charged;
                }
            }
            let mut monsters = self.w.monsters.rows();
            for m in &mut monsters {
                if m.monster_id == 11 {
                    m.current_hp = 40;
                }
            }
            let mut pubs = self.w.pubs.rows();
            for p in &mut pubs {
                if p.monster_id == 11 {
                    p.current_hp = 40;
                }
            }
            let untouched = self.untouched_tables();

            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(CONTEXT_CLOCK), |ctx| pay_and_heal(
                    ctx,
                    a(),
                    loc,
                    defs,
                    HEAL_AT
                )),
                Ok(()),
                "{label}"
            );
            assert_eq!(
                fx.writes_to("inventory"),
                u32::from(taken > 0),
                "{label}: inventory writes"
            );
            assert_eq!(
                fx.writes_to("player_wallet"),
                u32::from(charged > 0),
                "{label}: wallet writes"
            );
            assert_eq!(
                to_vec(&self.w.stacks.rows()).expect("stacks encode"),
                to_vec(&stacks).expect("stacks encode"),
                "{label}: exactly {taken} of A's NOT_FOOD taken, B's stack untouched"
            );
            assert_eq!(
                to_vec(&self.wallets.rows()).expect("wallets encode"),
                to_vec(&wallets).expect("wallets encode"),
                "{label}: exactly {charged} off A's wallet, B's untouched"
            );
            assert_eq!(
                to_vec(&self.w.monsters.rows()).expect("monsters encode"),
                to_vec(&monsters).expect("monsters encode"),
                "{label}: only party monster 11 healed"
            );
            assert_eq!(
                to_vec(&self.w.pubs.rows()).expect("pubs encode"),
                to_vec(&pubs).expect("pubs encode"),
                "{label}: monster_pub 11 healed with it"
            );
            let cd: Vec<(Identity, i64)> = self
                .w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            assert_eq!(cd, vec![(a(), HEAL_AT)], "{label}: cooldown stamped");
            assert_eq!(
                self.untouched_tables(),
                untouched,
                "{label}: other tables unchanged"
            );
        }
    }

    /// A location the injected definition prices at 60, whose row names no item and
    /// a price of 0, heals for exactly 60 off the caller's wallet: no inventory write,
    /// the party and its pub rows healed, the cooldown stamped, B untouched.
    ///
    /// kills: the price read from the row (nothing charged); the currency never spent;
    /// B's wallet debited; an item taken for an item-less location (the definition's
    /// FOOD or the held NOT_FOOD); the heal or the cooldown skipped.
    #[test]
    fn pay_and_heal_charges_the_definitions_price_without_an_item_cost_rb155_2() {
        let fx = fixture();
        let loc = heal_row(None, 0, 0);
        let cw = priced_world(&fx, &loc, 5, 100);
        cw.pay_healed(&fx, &loc, &[heal_def(1, 60)], 0, 60, "priced 60, no item");
        assert_eq!(cw.balance_of(a()), Some(40));
        assert_eq!(cw.w.count(a(), NOT_FOOD), 5);
    }

    /// A location priced at 60 that also costs 3 NOT_FOOD takes both in the one call:
    /// the stack drops 5 -> 2 in one inventory write and the wallet 100 -> 40.
    ///
    /// kills: the item debit skipped when a currency cost exists; the currency skipped
    /// when an item cost exists; the item cost read from the definition (4 FOOD, none
    /// held); a per-unit debit loop (3 inventory writes).
    #[test]
    fn pay_and_heal_takes_the_item_cost_and_the_currency_together_rb155_2() {
        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 5, 100);
        cw.pay_healed(&fx, &loc, &[heal_def(1, 60)], 3, 60, "60 and 3 of 5");
        assert_eq!(cw.balance_of(a()), Some(40));
        assert_eq!(cw.w.count(a(), NOT_FOOD), 2);
    }

    /// Spending exactly the free part is admitted: 100 held with 40 locked pays 60,
    /// 5 NOT_FOOD with 2 locked pays 3, and both at once.
    ///
    /// kills: `>=` for `>` against the free currency or the free item count; a lock
    /// subtracted twice.
    #[test]
    fn pay_and_heal_admits_a_cost_equal_to_the_free_amount_rb155_2() {
        type Lock = fn(&CostWorld<'_>);
        let arms: [(&str, Lock); 3] = [
            ("A's confirmed side locks 40 currency", |cw| {
                cw.sessions
                    .seed(&currency_session(a(), 40, true, b(), 0, false))
            }),
            ("A's confirmed side locks 2 NOT_FOOD", |cw| {
                cw.sessions
                    .seed(&session(a(), &[(NOT_FOOD, 2)], true, b(), &[], false))
            }),
            (
                "A's confirmed side locks 40 currency and 2 NOT_FOOD",
                |cw| {
                    let mut s = session(a(), &[(NOT_FOOD, 2)], true, b(), &[], false);
                    s.opener_offer.currency = 40;
                    cw.sessions.seed(&s);
                },
            ),
        ];
        for (label, lock) in arms {
            let fx = fixture();
            let loc = heal_row(Some(NOT_FOOD), 3, 0);
            let cw = priced_world(&fx, &loc, 5, 100);
            lock(&cw);
            cw.pay_healed(&fx, &loc, &[heal_def(1, 60)], 3, 60, label);
        }
    }

    /// Among several definitions the one whose `location_id` is the row's sets the
    /// price: 60, not the first (25) or the last (10).
    ///
    /// kills: the first or the last definition charged; the location ids compared with
    /// `!=`; the prices summed.
    #[test]
    fn pay_and_heal_charges_the_definition_of_the_rows_location_rb155_2() {
        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 5, 100);
        let defs = [heal_def(2, 25), heal_def(1, 60), heal_def(3, 10)];
        cw.pay_healed(&fx, &loc, &defs, 3, 60, "location 1 among 2, 1, 3");
        assert_eq!(cw.balance_of(a()), Some(40));
    }

    /// A definition pricing the location at 0, and a slice without the location, charge
    /// nothing although the row names 60; the row's item cost alone is taken.
    ///
    /// kills: the price read from the row; a non-matching definition charged; the item
    /// cost skipped when no currency is charged.
    #[test]
    fn pay_and_heal_at_a_free_or_unlisted_location_takes_only_the_item_cost_rb155_2() {
        let arms: [(&str, [HealLocationDef; 1]); 2] = [
            ("the definition prices location 1 at 0", [heal_def(1, 0)]),
            ("only location 2 is defined, at 60", [heal_def(2, 60)]),
        ];
        for (label, defs) in arms {
            let fx = fixture();
            let loc = heal_row(Some(NOT_FOOD), 3, 60);
            let cw = priced_world(&fx, &loc, 5, 100);
            cw.pay_healed(&fx, &loc, &defs, 3, 0, label);
            assert_eq!(cw.balance_of(a()), Some(100), "{label}");
        }
    }

    /// A balance covering the price of 60 whose free part does not is refused with the
    /// active-trade text before any write. 41 of 100 locked leaves 59 free, by A's
    /// confirmed session side (as opener and as partner), by a legacy offer (as
    /// initiator and as counterparty), or by a session side (20) and an offer (21)
    /// that each leave enough alone. Controls heal and are charged 60: A's side
    /// unconfirmed while B's confirmed side offers 41, and each of the 20 and 21 locks
    /// alone.
    ///
    /// kills: the currency-lock read dropped (escrow taken as 0); one lock source read
    /// (sessions or offers), or one role; an unconfirmed side counted as a lock, or
    /// the partner's side read as the caller's.
    #[test]
    fn pay_and_heal_refuses_a_price_the_currency_locked_in_trades_leaves_unpaid_rb155_2() {
        type Lock = fn(&CostWorld<'_>);
        let locked: [(&str, Lock); 5] = [
            ("A opened the session and confirmed 41", |cw| {
                cw.sessions
                    .seed(&currency_session(a(), 41, true, b(), 0, false))
            }),
            ("A is the partner and confirmed 41", |cw| {
                cw.sessions
                    .seed(&currency_session(b(), 0, false, a(), 41, true))
            }),
            ("a legacy offer A initiated holds 41", |cw| {
                let mut o = offer(a(), b());
                o.initiator_currency = 41;
                cw.w.offers.seed(&o);
            }),
            ("a legacy offer to A holds 41 of A's", |cw| {
                let mut o = offer(b(), a());
                o.counterparty_currency = 41;
                cw.w.offers.seed(&o);
            }),
            ("A's confirmed side holds 20 and A's offer 21", |cw| {
                cw.sessions
                    .seed(&currency_session(a(), 20, true, b(), 0, false));
                let mut o = offer(a(), b());
                o.initiator_currency = 21;
                cw.w.offers.seed(&o);
            }),
        ];
        for (label, lock) in locked {
            let fx = fixture();
            let loc = heal_row(None, 0, 0);
            let cw = priced_world(&fx, &loc, 5, 100);
            lock(&cw);
            cw.pay_refused(&fx, &loc, &[heal_def(1, 60)], CURRENCY_IN_TRADE, label);
        }

        let free: [(&str, Lock); 3] = [
            ("A's side unconfirmed, B's confirmed side offers 41", |cw| {
                cw.sessions
                    .seed(&currency_session(a(), 41, false, b(), 41, true))
            }),
            ("A's confirmed side alone holds 20", |cw| {
                cw.sessions
                    .seed(&currency_session(a(), 20, true, b(), 0, false))
            }),
            ("A's offer alone holds 21", |cw| {
                let mut o = offer(a(), b());
                o.initiator_currency = 21;
                cw.w.offers.seed(&o);
            }),
        ];
        for (label, lock) in free {
            let fx = fixture();
            let loc = heal_row(None, 0, 0);
            let cw = priced_world(&fx, &loc, 5, 100);
            lock(&cw);
            cw.pay_healed(&fx, &loc, &[heal_def(1, 60)], 0, 60, label);
        }
    }

    /// A price of 60 against a balance of 59 with nothing locked is refused with
    /// `"not enough currency"` before any write.
    ///
    /// kills: a shortfall answered with the active-trade text; the currency gate
    /// skipped (the debit's own refusal, or a heal).
    #[test]
    fn pay_and_heal_refuses_a_price_beyond_the_balance_rb155_2() {
        let fx = fixture();
        let loc = heal_row(None, 0, 0);
        let cw = priced_world(&fx, &loc, 5, 59);
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            NOT_ENOUGH_CURRENCY,
            "60 against 59",
        );
    }

    /// With the price of 60 fully affordable (100, nothing locked), an item refusal
    /// leaves the wallet byte-identical with no wallet write: 1 NOT_FOOD held against
    /// a cost of 3 (`"not enough of that item"`, the 1 kept), and 5 held with 3 on
    /// A's confirmed session side (`"item is in an active trade"`).
    ///
    /// kills: the currency spent before the item is debited; the item lock ignored
    /// when a currency cost exists.
    #[test]
    fn pay_and_heal_item_refusal_spends_no_currency_rb155_2() {
        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 1, 100);
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            NOT_ENOUGH_ITEM,
            "1 held of 3",
        );
        assert_eq!(cw.w.count(a(), NOT_FOOD), 1, "the 1 held is kept");
        assert_eq!(cw.balance_of(a()), Some(100), "wallet kept");
        drop(fx);

        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 5, 100);
        cw.sessions
            .seed(&session(a(), &[(NOT_FOOD, 3)], true, b(), &[], false));
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            ITEM_IN_TRADE,
            "5 held, 3 locked, cost 3",
        );
        assert_eq!(cw.balance_of(a()), Some(100), "wallet kept");
    }

    /// With a plentiful cost stack (5 against 3), a currency refusal takes no item:
    /// 59 against a price of 60 (`"not enough currency"`), and 100 with 41 on A's
    /// confirmed session side (`"currency is in an active trade"`).
    ///
    /// kills: the item debited before the currency cost is judged; the currency-lock
    /// read dropped when an item cost exists.
    #[test]
    fn pay_and_heal_currency_refusal_takes_no_item_rb155_2() {
        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 5, 59);
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            NOT_ENOUGH_CURRENCY,
            "59 against 60, 5 held",
        );
        assert_eq!(cw.w.count(a(), NOT_FOOD), 5, "the stack is kept");
        drop(fx);

        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 5, 100);
        cw.sessions
            .seed(&currency_session(a(), 41, true, b(), 0, false));
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            CURRENCY_IN_TRADE,
            "41 of 100 locked, 5 held",
        );
        assert_eq!(cw.w.count(a(), NOT_FOOD), 5, "the stack is kept");
    }

    /// Short of both costs (59 against 60, 1 NOT_FOOD against 3), the currency
    /// refusal is the one given.
    ///
    /// kills: the item cost judged ahead of the currency cost.
    #[test]
    fn pay_and_heal_short_of_both_costs_names_the_currency_rb155_2() {
        let fx = fixture();
        let loc = heal_row(Some(NOT_FOOD), 3, 0);
        let cw = priced_world(&fx, &loc, 1, 59);
        cw.pay_refused(
            &fx,
            &loc,
            &[heal_def(1, 60)],
            NOT_ENOUGH_CURRENCY,
            "59 against 60, 1 of 3",
        );
    }

    /// `train` and `consume_crystalized_essence` refuse a caller who holds none of the
    /// item — while a stranger holds plenty and nothing is locked — with
    /// `"not enough of that item"`, before any write. A stack the caller's confirmed
    /// session side locks in full is still refused with the active-trade text, and a
    /// lock leaving one free is admitted and spends exactly one.
    ///
    /// kills: the active-trade text for an empty holding (`escrowed >= count` with
    /// both 0); the stranger's stack counted as the caller's; a session lock ignored
    /// (the fully locked stack is spent); a lock that leaves one free refused.
    #[test]
    fn train_and_essence_without_the_item_say_not_enough_of_that_item() {
        let calls: [(&str, Call, u32, u32); 2] = [
            ("train", call_train, FOOD, 3),
            (
                "consume_crystalized_essence",
                call_consume,
                WATER_ESSENCE,
                2,
            ),
        ];
        let rows = |w: &World<'_>, s: &Handle<'_, crate::schema::TradeSession>| {
            let mut all = w.snapshot();
            all.push(to_vec(&s.rows()).expect("sessions encode"));
            all.push(to_vec(&w.offers.rows()).expect("offers encode"));
            all
        };
        for (name, call, item, held) in calls {
            let fx = fixture();
            let w = growth_world(&fx);
            let s = sessions(&fx);
            assert_eq!(w.stacks.remove(a()), 2, "fixture: A's two stacks");
            w.stack(b(), item, 5);
            let before = rows(&w, &s);
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), call),
                Err(NOT_ENOUGH_ITEM.to_string()),
                "{name}: A holds none, B holds 5"
            );
            assert_eq!(rows(&w, &s), before, "{name}: nothing changed");
            for table in ["inventory", "monster", "monster_pub"] {
                assert_eq!(fx.writes_to(table), 0, "{name}: no write to {table}");
            }
            drop(fx);

            let fx = fixture();
            let w = growth_world(&fx);
            let s = sessions(&fx);
            s.seed(&session(a(), &[(item, held)], true, b(), &[], false));
            let before = rows(&w, &s);
            assert_eq!(
                fx.run_as_at(a(), at(T0), call),
                Err(ITEM_IN_TRADE.to_string()),
                "{name}: all {held} held are locked"
            );
            assert_eq!(rows(&w, &s), before, "{name}, locked: nothing changed");
            drop(fx);

            let fx = fixture();
            let w = growth_world(&fx);
            let s = sessions(&fx);
            s.seed(&session(a(), &[(item, held - 1)], true, b(), &[], false));
            assert_eq!(
                fx.run_as_at(a(), at(T0), call),
                Ok(()),
                "{name}: one of {held} is free"
            );
            assert_eq!(w.count(a(), item), held - 1, "{name}: exactly one spent");
        }
    }

    // --- heal reach over the private walk ---------------------------------------
    // A caller whose latest slot starts more than `EFFECT_LEAD_MS` after now, or whose
    // intent row holds a pending effect, is moving and `heal_party` is refused "moving";
    // otherwise reach is judged on its private tile (its `character` row with no private
    // walk). Every call runs at `T0` in `heal_world`, heal location 1 on `HEAL_TILE`.

    const MOVING: &str = "moving";
    /// The heal tile, and a tile 3 east of it (out of reach).
    const ON_TILE: (i32, i32) = HEAL_TILE;
    const OFF_TILE: (i32, i32) = (HEAL_TILE.0 + 3, HEAL_TILE.1);

    /// A's private walk on `tile` of zone 0 whose latest slot, a step, starts at
    /// `slot_start_ms`.
    fn heal_walk(tile: (i32, i32), slot_start_ms: i64) -> crate::schema::MoveIntent {
        crate::schema::MoveIntent {
            entity_id: 1,
            queue: vec![],
            last_input_seq: 4,
            lock_allowance: 0,
            pending_relocation: None,
            held: None,
            held_until_ms: 0,
            pos: Some(game_core::TilePos {
                x: tile.0,
                y: tile.1,
            }),
            zone_id: 0,
            facing: Direction::South,
            action: ActionState::Walking,
            slot_start_ms,
            slot_dur_ms: game_core::STEP_MS,
            prev_kind: Some(game_core::MoveKind::Step(Direction::South)),
            stepped_since_press: false,
            pending_effect: None,
            prev_slot_start_ms: slot_start_ms - game_core::STEP_MS,
            run_open: false,
            event_debt: 0,
            event_debt_at_ms: 0,
        }
    }

    /// [`heal_walk`] holding a pending warp for a slot that started 50 ms ago.
    fn heal_warping(tile: (i32, i32)) -> crate::schema::MoveIntent {
        let slot_start_ms = T0 - 50;
        crate::schema::MoveIntent {
            pending_effect: Some(crate::schema::PendingEffect {
                kind: crate::schema::EffectKind::Warp,
                due_ms: slot_start_ms - game_core::EFFECT_LEAD_MS,
                slot_ms: slot_start_ms,
            }),
            ..heal_walk(tile, slot_start_ms)
        }
    }

    /// A's `heal_party(1)` at `T0` in a fresh `heal_world` with A's character on `public` and
    /// its intent row `walk` (`None`: no intent row). A refusal writes nothing (monsters,
    /// projections, stacks, cooldowns, characters and intent rows byte-identical); an accepted
    /// heal brings party monster 11 back to 40 HP and stamps A's cooldown.
    fn heal_walk_case(
        public: (i32, i32),
        walk: Option<crate::schema::MoveIntent>,
    ) -> Result<(), String> {
        let fx = fixture();
        let w = heal_world(&fx);
        w.place_char(1, 0, public.0, public.1);
        let intents = fx
            .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| {
                r.entity_id
            })
            .unique();
        if let Some(row) = walk {
            intents.seed(&row);
        }
        let rows = || {
            let mut all = w.snapshot();
            all.push(to_vec(&w.chars.rows()).unwrap());
            all.push(to_vec(&intents.rows()).unwrap());
            all
        };
        let before = rows();
        let got = fx.run_as_at(a(), at(T0), |ctx| heal_party(ctx, 1));
        if got.is_ok() {
            assert_eq!(w.monster(11).current_hp, 40, "the party is healed");
            let cd: Vec<(Identity, i64)> = w
                .cooldowns
                .rows()
                .iter()
                .map(|r| (r.owner_identity, r.last_heal_at_ms))
                .collect();
            assert_eq!(cd, vec![(a(), T0)], "the cooldown is stamped");
        } else {
            assert_eq!(rows(), before, "a refused heal writes nothing");
        }
        got
    }

    /// A's latest slot starting 1 ms past the effect lead refuses the heal "moving".
    #[test]
    fn a_heal_by_a_caller_whose_slot_starts_past_the_effect_lead_is_refused_moving_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let late = T0 + game_core::EFFECT_LEAD_MS + 1;
        assert_eq!(
            heal_walk_case(ON_TILE, Some(heal_walk(ON_TILE, late))),
            Err(MOVING.to_string())
        );
    }

    /// A slot starting exactly at the effect lead is not moving: the heal succeeds.
    #[test]
    fn a_heal_with_a_slot_exactly_at_the_effect_lead_succeeds_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let edge = T0 + game_core::EFFECT_LEAD_MS;
        assert_eq!(
            heal_walk_case(ON_TILE, Some(heal_walk(ON_TILE, edge))),
            Ok(())
        );
    }

    /// A pending effect on A's intent row, its slot already started, refuses the heal "moving".
    #[test]
    fn a_heal_with_a_pending_effect_is_refused_moving_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        assert_eq!(
            heal_walk_case(ON_TILE, Some(heal_warping(ON_TILE))),
            Err(MOVING.to_string())
        );
    }

    /// The slot started, the `character` row on the heal tile and the private tile 3 away: the
    /// heal gets the reach refusal.
    #[test]
    fn a_heal_is_refused_out_of_reach_on_a_far_private_tile_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        assert_eq!(
            heal_walk_case(ON_TILE, Some(heal_walk(OFF_TILE, T0 - 100))),
            Err(HEALER_NOT_CLOSE.to_string())
        );
    }

    /// The slot started, the `character` row 3 away and the private tile on the heal tile: the
    /// heal succeeds.
    #[test]
    fn a_heal_succeeds_on_a_near_private_tile_whatever_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        assert_eq!(
            heal_walk_case(OFF_TILE, Some(heal_walk(ON_TILE, T0 - 100))),
            Ok(())
        );
    }

    /// With the tick mode pinned, a slot past the effect lead is not moving and reach is the
    /// `character` row's: a far private tile heals, a far `character` row is refused.
    #[test]
    fn under_the_tick_mode_a_heal_is_judged_on_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let late = T0 + game_core::EFFECT_LEAD_MS + 1;
        assert_eq!(
            heal_walk_case(ON_TILE, Some(heal_walk(OFF_TILE, late))),
            Ok(()),
            "the character row on the tile"
        );
        assert_eq!(
            heal_walk_case(OFF_TILE, Some(heal_walk(ON_TILE, late))),
            Err(HEALER_NOT_CLOSE.to_string()),
            "the character row off the tile"
        );
    }

    /// A caller with no intent row is never moving and is judged on its `character` row.
    #[test]
    fn a_heal_with_no_intent_row_is_judged_on_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        assert_eq!(heal_walk_case(ON_TILE, None), Ok(()), "on the tile");
        assert_eq!(
            heal_walk_case(OFF_TILE, None),
            Err(HEALER_NOT_CLOSE.to_string()),
            "off the tile"
        );
    }
}

// ---------------------------------------------------------------------------
// evaluate_heal_currency pure seam — the heal_party currency gate.
//
// No shipped heal location charges currency (every RON `cost_currency` is 0) and
// the content cache is not injectable, so `heal_party` itself never prices a heal in
// a test. The seam's decision is tested here and the paying half that calls it
// (`pay_and_heal`) in `nh`. Oracles are literals written here.
// ---------------------------------------------------------------------------

mod heal_currency {
    use super::*;
    use game_core::HealLocationDef;

    const ESCROW_ERR: &str = "currency is in an active trade";
    const SHORT_ERR: &str = "not enough currency";

    fn def(location_id: u32, cost_currency: u64) -> HealLocationDef {
        HealLocationDef {
            location_id,
            zone_id: 0,
            tile_x: 0,
            tile_y: 0,
            cost_item_id: None,
            cost_qty: 0,
            cooldown_ms: 30_000,
            cost_currency,
        }
    }

    /// `(balance, escrowed)` reader that records whether it was consulted.
    fn run(
        defs: &[HealLocationDef],
        location_id: u32,
        balance: u64,
        escrowed: u64,
    ) -> (Result<Option<u64>, String>, bool) {
        let mut read = false;
        let r = evaluate_heal_currency(defs, location_id, || {
            read = true;
            (balance, escrowed)
        });
        (r, read)
    }

    // kills: `==` -> `!=` in the location lookup (would price the wrong def / the
    // unknown location). Two defs with different ids and different prices.
    #[test]
    fn the_price_is_that_of_the_matching_location_only() {
        let defs = [def(1, 70), def(2, 20)];
        assert_eq!(run(&defs, 1, 1_000, 0).0, Ok(Some(70)));
        assert_eq!(run(&defs, 2, 1_000, 0).0, Ok(Some(20)));
    }

    // kills: `==` -> `!=` (a non-matching def would be priced for an unknown id).
    #[test]
    fn an_unknown_location_is_free_and_reads_nothing() {
        let defs = [def(1, 70), def(2, 20)];
        assert_eq!(run(&defs, 99, 0, 0), (Ok(None), false));
        assert_eq!(run(&[], 1, 0, 0), (Ok(None), false));
    }

    // kills: `cost > 0` -> `==`, `>=` (a zero cost would read the wallet and, with an
    // empty one, wrongly pass/fail; `>=` would return Some(0)), and `<`.
    #[test]
    fn a_free_location_spends_nothing_even_with_an_empty_wallet() {
        let defs = [def(1, 0)];
        assert_eq!(run(&defs, 1, 0, 0), (Ok(None), false));
        assert_eq!(run(&defs, 1, 0, 500), (Ok(None), false));
    }

    // kills: `cost > 0` -> `<` / `==` for a priced location (gate would be skipped,
    // letting an unaffordable heal through); an empty wallet answered with the
    // active-trade text.
    #[test]
    fn a_priced_location_consults_the_wallet_and_rejects_when_broke() {
        let defs = [def(1, 50)];
        assert_eq!(run(&defs, 1, 0, 0), (Err(SHORT_ERR.to_string()), true));
    }

    // kills: `cost > balance` -> `>=` (rejects the exact-fit), `<` (rejects every
    // affordable heal), `==` (passes cost > balance); a plain shortfall answered with
    // the active-trade text.
    #[test]
    fn exactly_the_available_balance_is_affordable_one_more_is_not() {
        let defs = [def(1, 50)];
        assert_eq!(run(&defs, 1, 50, 0), (Ok(Some(50)), true));
        assert_eq!(run(&defs, 1, 49, 0), (Err(SHORT_ERR.to_string()), true));
        assert_eq!(run(&defs, 1, 51, 0), (Ok(Some(50)), true));
    }

    // Escrowed currency is not spendable: available = balance - escrowed.
    // kills: dropping/ignoring the escrow term (balance 100, escrow 60 => 40 free).
    #[test]
    fn escrowed_currency_reduces_what_is_available() {
        let defs = [def(1, 50)];
        assert_eq!(run(&defs, 1, 100, 50), (Ok(Some(50)), true));
        assert_eq!(run(&defs, 1, 100, 51), (Err(ESCROW_ERR.to_string()), true));
    }

    // An escrow larger than the balance saturates to 0 available (no underflow
    // wrap that would make everything affordable).
    #[test]
    fn escrow_exceeding_balance_leaves_nothing_available() {
        let defs = [def(1, 1)];
        assert_eq!(run(&defs, 1, 10, 25), (Err(ESCROW_ERR.to_string()), true));
    }

    /// A heal costing more than the RAW balance is a shortfall whatever is locked in
    /// trades; the active-trade text is given only when the balance covers the cost
    /// and the part not locked does not.
    ///
    /// kills: the escrow-netted balance compared first (every shortfall row reads
    /// the active-trade text); the lock ignored (covered-but-locked rows admitted);
    /// `>=` for `>` against the raw balance (the exact balance with nothing locked
    /// refused); a plain `balance - escrowed` (underflow when the lock exceeds the
    /// balance).
    #[test]
    fn heal_cost_beyond_the_balance_with_nothing_in_trade_says_not_enough_currency() {
        let defs = [def(1, 50)];
        /// `(balance, escrowed, expected result)` for a heal costing 50.
        type Row = (u64, u64, Result<Option<u64>, &'static str>);
        let rows: [Row; 9] = [
            (49, 0, Err(SHORT_ERR)),
            (0, 0, Err(SHORT_ERR)),
            (50, 0, Ok(Some(50))),
            (50, 1, Err(ESCROW_ERR)),
            (100, 51, Err(ESCROW_ERR)),
            (100, 50, Ok(Some(50))),
            (49, 1, Err(SHORT_ERR)),
            (10, 25, Err(SHORT_ERR)),
            (50, 60, Err(ESCROW_ERR)),
        ];
        for (balance, escrowed, want) in rows {
            assert_eq!(
                run(&defs, 1, balance, escrowed),
                (want.map_err(str::to_string), true),
                "cost 50, balance {balance}, escrowed {escrowed}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// whiteout_destination: where a whited-out character is put. Oracles are literals.
// ---------------------------------------------------------------------------

/// A free heal location `location_id` of `zone_id` on `(tile_x, tile_y)`.
fn wo_def(location_id: u32, zone_id: u32, tile_x: i32, tile_y: i32) -> game_core::HealLocationDef {
    game_core::HealLocationDef {
        location_id,
        zone_id,
        tile_x,
        tile_y,
        cost_item_id: None,
        cost_qty: 0,
        cooldown_ms: 30_000,
        cost_currency: 0,
    }
}

/// [`wo_def`] charging an item, currency and a long cooldown.
fn wo_priced(
    location_id: u32,
    zone_id: u32,
    tile_x: i32,
    tile_y: i32,
) -> game_core::HealLocationDef {
    game_core::HealLocationDef {
        cost_item_id: Some(5),
        cost_qty: 3,
        cooldown_ms: 9_000_000,
        cost_currency: 500,
        ..wo_def(location_id, zone_id, tile_x, tile_y)
    }
}

/// The destination from a zone holding several heal locations is the zone's lowest
/// `location_id`, whatever the slice order, the other zones' ids and the costs.
///
/// kills: the first def of the slice; the lowest id of all zones; the highest id of the zone;
/// the last def of the zone in the slice; the cheapest location of the zone.
#[test]
fn whiteout_destination_is_the_lowest_id_heal_location_of_the_zone_wr261204k_1() {
    let defs = [
        wo_def(9, 3, 1, 2),
        wo_def(1, 2, 5, 5),
        wo_priced(4, 3, 12, 7),
        wo_def(6, 3, 6, 6),
    ];
    assert_eq!(
        whiteout_destination(&defs, 3),
        crate::schema::Relocation {
            zone_id: 3,
            tile_x: 12,
            tile_y: 7,
        },
        "zone 3's lowest id is location 4 on (12, 7)"
    );
}

/// From a zone with no heal location the destination is the lowest `location_id` of all,
/// in that location's own zone.
///
/// kills: the world spawn when the zone has none; the first def of the slice; a fallback
/// that looks in zone 0 only; the asked zone kept with the location's tile.
#[test]
fn whiteout_destination_with_none_in_the_zone_is_the_lowest_id_overall_wr261204k_1() {
    let defs = [
        wo_def(8, 0, 2, 2),
        wo_priced(3, 4, 10, 11),
        wo_def(6, 0, 3, 3),
    ];
    assert_eq!(
        whiteout_destination(&defs, 5),
        crate::schema::Relocation {
            zone_id: 4,
            tile_x: 10,
            tile_y: 11,
        },
        "no location in zone 5: location 3 of zone 4 on (10, 11)"
    );
}

/// With no heal location at all the destination is the world spawn, zone 0 tile (1, 1),
/// from any zone.
///
/// kills: a panic on empty content; the asked zone kept with the spawn tile.
#[test]
fn whiteout_destination_with_no_heal_location_is_the_world_spawn_wr261204k_1() {
    let sp = game_core::spawn();
    assert_eq!(
        (sp.x, sp.y),
        (1, 1),
        "PRECONDITION: the world spawn is (1, 1)"
    );
    for zone in [0, 4] {
        assert_eq!(
            whiteout_destination(&[], zone),
            crate::schema::Relocation {
                zone_id: 0,
                tile_x: 1,
                tile_y: 1,
            },
            "from zone {zone} with no heal location: the spawn of zone 0"
        );
    }
}

/// Over the shipped heal locations every zone's destination is zone 0 tile (8, 3).
///
/// kills: a rule that keeps the asked zone; the spawn chosen over the shipped location.
#[test]
fn whiteout_destination_over_the_shipped_heal_locations_is_zone_0_tile_8_3_wr261204k_1() {
    let shipped = crate::content_cache::cached_heal_locations().expect("shipped heal locations");
    assert_eq!(
        shipped
            .iter()
            .map(|d| (d.location_id, d.zone_id, d.tile_x, d.tile_y))
            .collect::<Vec<_>>(),
        vec![(1, 0, 8, 3)],
        "PRECONDITION: one shipped heal location, id 1 in zone 0 on (8, 3)"
    );
    for zone in [0, 1, 77] {
        assert_eq!(
            whiteout_destination(shipped, zone),
            crate::schema::Relocation {
                zone_id: 0,
                tile_x: 8,
                tile_y: 3,
            },
            "from zone {zone}: the shipped heal tile"
        );
    }
}
