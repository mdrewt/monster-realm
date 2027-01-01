//! Raising rules: focus training (EV top-off, re-derive, reject precedence) and the care cooldown.
//!
//! EARS criteria covered:
//!   Criterion A — focus_train (EV top-off → re-derive; reject precedence)
//!   Criterion B — reset_bond_on_trade (trade-time bond reset, 21r-e)
//!
//! Each test carries a `/// kills:` comment naming which wrong implementation it
//! catches.

use crate::monster::rules::derive_stats;
use crate::monster::types::{EVs, IVs, Level, Nature, NatureKind, StatBlock, StatKind};
use crate::raising::rules::{reset_bond_on_trade, TrainerBond};
use crate::raising::{focus_train, is_cooldown_ready, FocusTrainError, CARE_COOLDOWN_MS};

use proptest::prelude::*;

// ---------------------------------------------------------------------------
// Shared fixture helpers
// ---------------------------------------------------------------------------

/// Bulbasaur-like base stats, the canonical test fixture across raising tests.
fn base_bulba() -> StatBlock {
    StatBlock {
        hp: 45,
        attack: 49,
        defense: 49,
        speed: 65,
        sp_attack: 65,
        sp_defense: 45,
    }
}

/// IVs all set to 15 — the canonical mid-point fixture.
fn ivs_all_15() -> IVs {
    IVs::new(15, 15, 15, 15, 15, 15).unwrap()
}

fn lv50() -> Level {
    Level::new(50).unwrap()
}

fn adamant() -> Nature {
    Nature::new(NatureKind::Adamant)
}

fn hardy() -> Nature {
    Nature::new(NatureKind::Hardy)
}

// ---------------------------------------------------------------------------
// CRITERION A — focus_train (example-based)
// ---------------------------------------------------------------------------

// Test 1
/// Top-off exact-to-cap, not off-by-one.
/// kills: an impl that adds `amount` unconditionally (252+5=257), or one that
/// grants 0 instead of clamping to the per-stat headroom.
#[test]
fn focus_train_topoff_exact_to_per_stat_cap() {
    // EVs: attack=251, total=251 — lots of budget headroom, only 1 per-stat gap.
    let evs = EVs::new(0, 251, 0, 0, 0, 0).unwrap();
    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        5, // ask for 5, only 1 fits
    )
    .expect("should succeed: stat has 1 EV gap");

    // Grant clamped to min(5, 252-251, 510-251) = min(5, 1, 259) = 1.
    assert_eq!(
        result.evs.get(StatKind::Attack),
        252,
        "attack EV must be exactly 252 (not 256 or 251)"
    );
}

// Test 2
/// Per-stat headroom limits grant when it is tighter than budget headroom.
/// kills: an impl that uses only total-budget headroom (ignoring per-stat cap).
#[test]
fn focus_train_per_stat_headroom_limits_grant() {
    // EVs: attack=250, total=250 — per-stat gap = 2, budget gap = 260.
    let evs = EVs::new(0, 250, 0, 0, 0, 0).unwrap();
    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        10, // ask for 10, only 2 fit per-stat
    )
    .expect("should succeed: stat has 2 EV gap");

    // Grant = min(10, 252-250, 510-250) = min(10, 2, 260) = 2.
    assert_eq!(
        result.evs.get(StatKind::Attack),
        252,
        "attack EV must be exactly 252"
    );
}

// Test 3
/// Budget headroom is the binding constraint, not per-stat headroom.
/// kills: a per-stat-only impl that computes grant=100 → new EVs total 609 → invalid.
/// This fixture is THE critical one: a per-stat-only impl would produce invalid EVs.
#[test]
fn focus_train_budget_headroom_limits_grant() {
    // EVs: hp=100, attack=252, defense=157, total=509.
    // Per-stat gap for Hp = 252-100 = 152. Budget gap = 510-509 = 1.
    // Therefore grant = min(100, 152, 1) = 1.
    let evs = EVs::new(100, 252, 157, 0, 0, 0).unwrap();
    assert_eq!(evs.total(), 509, "fixture sanity: total must be 509");

    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Hp,
        100,
    )
    .expect("should succeed: budget has 1 gap");

    assert_eq!(
        result.evs.get(StatKind::Hp),
        101,
        "Hp EV must be exactly 101 (budget was the binding constraint, grant=1)"
    );
    assert_eq!(
        result.evs.total(),
        510,
        "total EVs must be exactly 510 after grant"
    );
}

// Test 4
/// Budget near-cap with gap of 2: expect regression for `.expect()` callers.
/// kills: an impl that panics on near-full budgets, or one that grants 0 when 2 fit.
#[test]
fn focus_train_near_cap_budget_gap_two() {
    // EVs: attack=252, defense=252, speed=4, total=508; Hp gap = 252, budget gap = 2.
    let evs = EVs::new(0, 252, 252, 4, 0, 0).unwrap();
    assert_eq!(evs.total(), 508, "fixture sanity: total must be 508");

    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Hp,
        2,
    )
    .expect("should succeed: budget has 2 gap");

    assert_eq!(result.evs.total(), 510, "total must reach exactly 510");
    assert_eq!(
        result.evs.get(StatKind::Hp),
        2,
        "Hp EV must be exactly 2 (grant=min(2,252,2)=2)"
    );
}

// Test 5
/// Non-target EVs are all left unchanged by focus_train.
/// kills: an impl that accidentally zeroes or recalculates sibling EVs.
#[test]
fn focus_train_nontarget_evs_unchanged() {
    // EVs: hp=10, attack=20, defense=30, speed=40, sp_attack=50, sp_defense=60 — total=210.
    let evs = EVs::new(10, 20, 30, 40, 50, 60).unwrap();
    assert_eq!(evs.total(), 210, "fixture sanity: total must be 210");

    // Train Attack by 5 (grant=min(5,252-20,510-210)=5).
    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        5,
    )
    .expect("should succeed");

    assert_eq!(result.evs.get(StatKind::Attack), 25, "attack EV must be 25");
    assert_eq!(
        result.evs.get(StatKind::Hp),
        10,
        "hp EV must be unchanged at 10"
    );
    assert_eq!(
        result.evs.get(StatKind::Defense),
        30,
        "defense EV must be unchanged at 30"
    );
    assert_eq!(
        result.evs.get(StatKind::Speed),
        40,
        "speed EV must be unchanged at 40"
    );
    assert_eq!(
        result.evs.get(StatKind::SpAttack),
        50,
        "sp_attack EV must be unchanged at 50"
    );
    assert_eq!(
        result.evs.get(StatKind::SpDefense),
        60,
        "sp_defense EV must be unchanged at 60"
    );
}

// Test 6
/// StatAtCap is returned when the target stat is already at 252.
/// kills: an impl that returns BudgetExhausted or Ok when per-stat cap is hit.
#[test]
fn focus_train_rejects_stat_at_cap() {
    // EVs: attack=252, total=252 — attack already maxed.
    let evs = EVs::new(0, 252, 0, 0, 0, 0).unwrap();

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        1,
    )
    .expect_err("should fail: attack EV is at cap");

    assert_eq!(
        err,
        FocusTrainError::StatAtCap,
        "must be StatAtCap, not BudgetExhausted or NoEffect"
    );
}

// Test 7
/// BudgetExhausted is returned when total is 510 but target stat is below 252.
/// kills: an impl that returns StatAtCap when per-stat has headroom but budget is full.
#[test]
fn focus_train_rejects_budget_exhausted() {
    // EVs: attack=252, defense=252, speed=6, total=510; Hp=0 (below per-stat cap).
    let evs = EVs::new(0, 252, 252, 6, 0, 0).unwrap();
    assert_eq!(evs.total(), 510, "fixture sanity: total must be 510");
    assert!(
        evs.get(StatKind::Hp) < 252,
        "fixture sanity: Hp has per-stat headroom"
    );

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Hp,
        1,
    )
    .expect_err("should fail: budget is at 510");

    assert_eq!(
        err,
        FocusTrainError::BudgetExhausted,
        "must be BudgetExhausted (not StatAtCap — Hp has per-stat headroom)"
    );
}

// Test 8
/// NoEffect is returned when amount is 0, even with valid EVs.
/// kills: an impl that returns Ok for amount=0 (grant=0 → no-op writes).
#[test]
fn focus_train_rejects_no_effect_amount_zero() {
    let evs = EVs::new(0, 100, 0, 0, 0, 0).unwrap();

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        0,
    )
    .expect_err("should fail: amount is 0");

    assert_eq!(
        err,
        FocusTrainError::NoEffect,
        "must be NoEffect for amount=0"
    );
}

// Test 9
/// Precedence: amount=0 wins over StatAtCap (NoEffect is checked FIRST).
/// kills: an impl that checks StatAtCap before NoEffect, returning StatAtCap for amount=0.
#[test]
fn focus_train_noeffect_precedes_stat_at_cap() {
    // Attack is at cap (252) AND amount is 0 — NoEffect must win.
    let evs = EVs::new(0, 252, 0, 0, 0, 0).unwrap();

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack,
        0, // amount=0 — NoEffect guard fires first
    )
    .expect_err("should fail");

    assert_eq!(
        err,
        FocusTrainError::NoEffect,
        "amount=0 must produce NoEffect even when stat is also at cap (NoEffect checked first)"
    );
}

// ---------------------------------------------------------------------------
// CRITERION A — focus_train SSOT (re-derive oracle tests)
// ---------------------------------------------------------------------------

// Test 10
/// Nature-raised target exact value: derive_stats is the SSOT oracle.
/// Adamant raises Attack (×1.1). Training Attack from EV=0 to EV=4 crosses the EV/4
/// boundary (4/4=1 vs 0/4=0), so derived Attack must increase.
/// kills: an impl that forks the stat formula instead of delegating to derive_stats,
/// or one that forgets to apply the nature modifier to the newly trained stat.
///
/// Hand-computed oracle (base_bulba, ivs_all_15, adamant, lv50):
///   Attack with EV=0: (((2*49 + 15 + 0) * 50 / 100) + 5) * 11/10
///     = ((113 * 50 / 100) + 5) * 11/10
///     = (56 + 5) * 11/10 = 61 * 11/10 = 671/10 = 67
///   Attack with EV=4: (((2*49 + 15 + 1) * 50 / 100) + 5) * 11/10
///     = ((114 * 50 / 100) + 5) * 11/10
///     = (57 + 5) * 11/10 = 62 * 11/10 = 682/10 = 68
/// So 68 > 67 (non-vacuous).
#[test]
fn focus_train_ssot_nature_raised_target_exact_value() {
    let base = base_bulba();
    let ivs = ivs_all_15();
    let nature = adamant();
    let level = lv50();

    let pre_evs = EVs::zero();
    let pre_attack = derive_stats(&base, &ivs, &pre_evs, &nature, level).get(StatKind::Attack);

    let result = focus_train(
        &base,
        &ivs,
        &pre_evs,
        &nature,
        level,
        StatKind::Attack,
        4, // EV/4 boundary: 4/4=1, crossing from 0/4=0
    )
    .expect("should succeed: Attack has full headroom");

    assert_eq!(
        result.evs.get(StatKind::Attack),
        4,
        "attack EV must be exactly 4 after training"
    );

    // Oracle: derive_stats with the new EVs is the SSOT.
    let expected_evs = EVs::new(0, 4, 0, 0, 0, 0).unwrap();
    let expected_stats = derive_stats(&base, &ivs, &expected_evs, &nature, level);

    assert_eq!(
        result.derived_stats, expected_stats,
        "derived_stats must equal derive_stats(&base, &ivs, &new_evs, &nature, level)"
    );

    // Non-vacuity: training must have increased the Attack value.
    assert!(
        result.derived_stats.get(StatKind::Attack) > pre_attack,
        "training must increase derived Attack: pre={pre_attack}, post={}",
        result.derived_stats.get(StatKind::Attack)
    );

    // Exact oracle value from hand computation.
    assert_eq!(
        result.derived_stats.get(StatKind::Attack),
        68,
        "Attack with EV=4, adamant, lv50, base_bulba, ivs_all_15 must be exactly 68"
    );
}

// Test 11
/// HP target with nature ignored: HP stat is nature-independent.
/// Nature (Adamant) must not affect derived HP — a neutral and Adamant nature
/// must yield identical HP from the same HP EVs.
/// kills: an impl that mistakenly applies the nature multiplier to HP.
///
/// Hand-computed oracle (base_bulba, ivs_all_15, adamant, lv50, hp_ev=4):
///   HP = ((2*45 + 15 + 4/4) * 50 / 100) + 50 + 10
///      = ((90 + 15 + 1) * 50 / 100) + 60
///      = (106 * 50 / 100) + 60
///      = 53 + 60 = 113
#[test]
fn focus_train_ssot_hp_nature_independent() {
    let base = base_bulba();
    let ivs = ivs_all_15();
    let level = lv50();
    let pre_evs = EVs::zero();

    // Train HP by 4 using Adamant nature.
    let result_adamant = focus_train(&base, &ivs, &pre_evs, &adamant(), level, StatKind::Hp, 4)
        .expect("should succeed: Hp has full headroom");

    // Oracle: derive_stats with new EVs is SSOT.
    let new_evs = EVs::new(4, 0, 0, 0, 0, 0).unwrap();
    let oracle_adamant = derive_stats(&base, &ivs, &new_evs, &adamant(), level);
    let oracle_hardy = derive_stats(&base, &ivs, &new_evs, &hardy(), level);

    assert_eq!(
        result_adamant.derived_stats, oracle_adamant,
        "derived_stats must equal derive_stats with Adamant nature"
    );

    // HP is nature-independent: both natures must give the same HP.
    assert_eq!(
        oracle_adamant.get(StatKind::Hp),
        oracle_hardy.get(StatKind::Hp),
        "HP must be identical for Adamant and Hardy nature (HP ignores nature)"
    );

    // Exact oracle value from hand computation.
    assert_eq!(
        result_adamant.derived_stats.get(StatKind::Hp),
        113,
        "HP with EV=4, lv50, base_bulba, ivs_all_15 must be exactly 113 (nature-independent)"
    );
}

// Test 12
/// HP training never lowers derived HP (monotonic safety for deferral chains).
/// kills: an impl where the re-derive path accidentally decreases HP when training
/// (e.g., wrong EV field written, nature modifier misapplied to HP).
#[test]
fn focus_train_hp_monotonic_on_train() {
    let base = base_bulba();
    let ivs = ivs_all_15();
    let level = lv50();
    let old_evs = EVs::new(10, 0, 0, 0, 0, 0).unwrap();
    let nature = adamant();

    let pre_hp = derive_stats(&base, &ivs, &old_evs, &nature, level).get(StatKind::Hp);

    let result = focus_train(&base, &ivs, &old_evs, &nature, level, StatKind::Hp, 40)
        .expect("should succeed: Hp has headroom");

    assert!(
        result.derived_stats.get(StatKind::Hp) >= pre_hp,
        "training Hp must never lower derived HP: before={pre_hp}, after={}",
        result.derived_stats.get(StatKind::Hp)
    );
}

// Test 25
/// Guard-order precedence: StatAtCap PRECEDES BudgetExhausted when BOTH hold simultaneously.
/// Fixture: attack=252 (per-stat cap hit), total=510 (budget exhausted), amount=1.
/// Guard order: (1) NoEffect → (2) StatAtCap → (3) BudgetExhausted.
/// The simultaneous-double-cap state (cur==252 AND total==510) is the ONLY state where
/// swapping guards 2 and 3 produces a different observable result.
/// kills: an impl that checks total==510 (BudgetExhausted) BEFORE cur==252 (StatAtCap),
/// returning BudgetExhausted where StatAtCap is required.
#[test]
fn focus_train_stat_at_cap_precedes_budget_exhausted() {
    // attack=252, defense=252, speed=6 → total=510, attack is at per-stat cap.
    let evs = EVs::new(0, 252, 252, 6, 0, 0).unwrap();
    assert_eq!(evs.total(), 510, "fixture sanity: total must be 510");
    assert_eq!(
        evs.get(StatKind::Attack),
        252,
        "fixture sanity: Attack must be at per-stat cap"
    );

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs,
        &hardy(),
        lv50(),
        StatKind::Attack, // target is AT per-stat cap; total is ALSO at budget cap
        1,
    )
    .expect_err("should fail: Attack is at cap");

    assert_eq!(
        err,
        FocusTrainError::StatAtCap,
        "cur==252 AND total==510 AND amount>0 must produce StatAtCap (second guard), \
         NOT BudgetExhausted (third guard) — ADR-0058 §2 guard order is load-bearing"
    );
}

// Test 26
/// Single-SSOT cap self-test: `focus_train`'s StatAtCap boundary and `EVs::new`'s
/// per-stat cap are now ONE shared constant imported from `monster::types`.
/// This test guards that the shared cap value (252) is consistently
/// enforced at both sites: training from cur=251 must succeed (StatAtCap not yet
/// hit), and training from the resulting cur=252 must return StatAtCap (boundary
/// reached). A wrong shared-cap value (e.g. 251) would cause the first call to
/// return StatAtCap prematurely; a wrong value (e.g. 253) would cause the second
/// call to return Ok and then panic when EVs::new rejects new_val=253.
/// kills: any impl where focus_train's cap boundary disagrees with EVs::new's
/// per-stat cap — i.e. the single shared constant is used inconsistently.
#[test]
fn focus_train_cap_const_agrees_with_evs_constructor() {
    // Confirm the cap boundary: training from cur=251 (one below cap) must succeed.
    let evs_near_cap = EVs::new(0, 251, 0, 0, 0, 0).unwrap();
    let result = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs_near_cap,
        &hardy(),
        lv50(),
        StatKind::Attack,
        1, // exactly fills the last slot
    )
    .expect("cur=251 with amount=1 must succeed: exactly one EV gap remains");

    assert_eq!(
        result.evs.get(StatKind::Attack),
        252,
        "attack EV must be exactly 252 after filling the last slot"
    );

    // Now confirm that training from cur=252 (exactly at cap) returns StatAtCap.
    let evs_at_cap = result.evs;
    assert_eq!(
        evs_at_cap.get(StatKind::Attack),
        252,
        "sanity: attack is now at cap"
    );

    let err = focus_train(
        &base_bulba(),
        &ivs_all_15(),
        &evs_at_cap,
        &hardy(),
        lv50(),
        StatKind::Attack,
        1,
    )
    .expect_err("cur=252 must be rejected: stat is at cap");

    assert_eq!(
        err,
        FocusTrainError::StatAtCap,
        "training a stat already at 252 must return StatAtCap — \
         const drift between rules.rs EV_PER_STAT_CAP and monster/types.rs would break this"
    );
}

// Test 27
/// EVs field mapping for ALL six StatKind variants — deterministic regression.
/// Iterates every target stat from a fixed start (EVs 10/20/30/40/50/60, total=210)
/// and asserts: (a) the target EV increases by exactly the grant (5), and (b) every
/// OTHER stat's EV is bitwise-identical to its start value.
///
/// kills: a field-swap bug in the internal `evs_with(target, new_val)` helper for
/// ANY specific stat — e.g. Defense and Speed fields transposed would be caught here
/// but NOT by proptest alone (no pinned seed → no guarantee that exact swap is hit).
/// Test 5 (`focus_train_nontarget_evs_unchanged`) covers Attack only; this test
/// closes the gap for Defense, Speed, SpAttack, and SpDefense.
#[test]
fn focus_train_all_stat_targets_field_mapping() {
    // Starting EVs: hp=10 atk=20 def=30 spd=40 spa=50 spd2=60  total=210.
    // Grant for each target = min(5, 252-start, 510-210) = min(5, ≥192, 300) = 5.
    let start_evs = EVs::new(10, 20, 30, 40, 50, 60).unwrap();
    assert_eq!(start_evs.total(), 210, "fixture sanity: total must be 210");

    let all_stats = [
        StatKind::Hp,
        StatKind::Attack,
        StatKind::Defense,
        StatKind::Speed,
        StatKind::SpAttack,
        StatKind::SpDefense,
    ];

    // Original value for each stat, in the same order as all_stats.
    let start_vals = [10u16, 20, 30, 40, 50, 60];

    for (i, &target) in all_stats.iter().enumerate() {
        let result = focus_train(
            &base_bulba(),
            &ivs_all_15(),
            &start_evs,
            &hardy(),
            lv50(),
            target,
            5,
        )
        .unwrap_or_else(|e| {
            panic!(
                "focus_train with target={:?} should succeed (budget+per-stat headroom), got {:?}",
                target, e
            )
        });

        // (a) The target EV increased by exactly 5.
        let expected_target_ev = start_vals[i] + 5;
        assert_eq!(
            result.evs.get(target),
            expected_target_ev,
            "target={:?}: EV must be {} (was {}+5), field mapping wrong",
            target,
            expected_target_ev,
            start_vals[i]
        );

        // (b) Every OTHER stat's EV is unchanged.
        for (j, &other) in all_stats.iter().enumerate() {
            if j == i {
                continue;
            }
            assert_eq!(
                result.evs.get(other),
                start_vals[j],
                "target={:?}: sibling {:?} EV must be unchanged at {} but got {} — \
                 field-swap in evs_with?",
                target,
                other,
                start_vals[j],
                result.evs.get(other)
            );
        }
    }
}

// ---------------------------------------------------------------------------
// CRITERION A — Determinism
// ---------------------------------------------------------------------------

// Test 18
/// Same inputs → same outputs for focus_train.
/// kills: any impl that reads global mutable state, the system clock, or thread-local RNG.
#[test]
fn rules_are_deterministic() {
    let base = base_bulba();
    let ivs = ivs_all_15();
    let evs = EVs::new(0, 50, 0, 0, 0, 0).unwrap();
    let nature = hardy();
    let level = lv50();

    let r1 = focus_train(&base, &ivs, &evs, &nature, level, StatKind::Attack, 10);
    let r2 = focus_train(&base, &ivs, &evs, &nature, level, StatKind::Attack, 10);
    assert_eq!(r1, r2, "focus_train must be deterministic");
}

// ---------------------------------------------------------------------------
// CRITERION A — Property-based (focus_train) — mirrors monster/rules.rs strategies
// ---------------------------------------------------------------------------

/// Strategy for valid IVs (each in [0, 31]).
fn arb_ivs() -> impl Strategy<Value = IVs> {
    (0u8..=31, 0u8..=31, 0u8..=31, 0u8..=31, 0u8..=31, 0u8..=31)
        .prop_map(|(hp, atk, def, spd, spa, spd2)| IVs::new(hp, atk, def, spd, spa, spd2).unwrap())
}

/// Strategy for valid EVs (each ≤ 252, total ≤ 510).
fn arb_evs() -> impl Strategy<Value = EVs> {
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

/// Strategy for Nature (one of 25 kinds).
fn arb_nature() -> impl Strategy<Value = Nature> {
    (0u8..25).prop_map(Nature::from_index)
}

/// Strategy for Level ([1, 100]).
fn arb_level() -> impl Strategy<Value = Level> {
    (1u8..=100).prop_map(|v| Level::new(v).unwrap())
}

/// Strategy for realistic base stats ([1, 255] per stat).
fn arb_base_stats() -> impl Strategy<Value = StatBlock> {
    (
        1u16..=255,
        1u16..=255,
        1u16..=255,
        1u16..=255,
        1u16..=255,
        1u16..=255,
    )
        .prop_map(|(hp, atk, def, spd, spa, spd2)| StatBlock {
            hp,
            attack: atk,
            defense: def,
            speed: spd,
            sp_attack: spa,
            sp_defense: spd2,
        })
}

/// Strategy for any StatKind (all six variants).
fn arb_statkind() -> impl Strategy<Value = StatKind> {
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
    // Test 19
    /// focus_train never panics for any combination of valid inputs and arbitrary amount.
    /// kills: an impl that panics on any EV arithmetic path (e.g., overflow in grant
    /// computation, or an unwrap() on EVs::new with a total that would be >510).
    #[test]
    fn focus_train_never_panics(
        base in arb_base_stats(),
        ivs in arb_ivs(),
        evs in arb_evs(),
        nature in arb_nature(),
        level in arb_level(),
        target in arb_statkind(),
        amount in 0u16..=u16::MAX,
    ) {
        // Must not panic — result (Ok or Err) is irrelevant here.
        let _ = focus_train(&base, &ivs, &evs, &nature, level, target, amount);
    }

    // Test 20
    /// On Ok, both the per-stat cap (252) and total cap (510) are never exceeded.
    /// kills: an impl that only applies one cap (per-stat but not total, or vice versa).
    #[test]
    fn focus_train_ok_caps_never_exceeded(
        base in arb_base_stats(),
        ivs in arb_ivs(),
        evs in arb_evs(),
        nature in arb_nature(),
        level in arb_level(),
        target in arb_statkind(),
        amount in 1u16..=u16::MAX,
    ) {
        if let Ok(result) = focus_train(&base, &ivs, &evs, &nature, level, target, amount) {
            prop_assert!(
                result.evs.get(target) <= 252,
                "per-stat cap violated: target EV = {}",
                result.evs.get(target)
            );
            prop_assert!(
                result.evs.total() <= 510,
                "total cap violated: total EVs = {}",
                result.evs.total()
            );
        }
    }

    // Test 21
    /// On Ok, every EV is non-decreasing — training never reduces any EV.
    /// kills: an impl that accidentally zeroes sibling EVs or re-derives them.
    #[test]
    fn focus_train_ok_evs_monotone_nondecreasing(
        base in arb_base_stats(),
        ivs in arb_ivs(),
        evs in arb_evs(),
        nature in arb_nature(),
        level in arb_level(),
        target in arb_statkind(),
        amount in 1u16..=u16::MAX,
    ) {
        let all_stats = [
            StatKind::Hp,
            StatKind::Attack,
            StatKind::Defense,
            StatKind::Speed,
            StatKind::SpAttack,
            StatKind::SpDefense,
        ];
        if let Ok(result) = focus_train(&base, &ivs, &evs, &nature, level, target, amount) {
            for k in all_stats {
                prop_assert!(
                    result.evs.get(k) >= evs.get(k),
                    "EV for {:?} decreased: before={}, after={}",
                    k,
                    evs.get(k),
                    result.evs.get(k)
                );
            }
        }
    }

    // Test 22
    /// SSOT property: on Ok, grant is >= 1 AND derived_stats == derive_stats(new_evs).
    /// kills: an impl that returns Ok with grant=0, or one that duplicates the stat
    /// formula instead of calling derive_stats (any formula divergence is caught here).
    #[test]
    fn focus_train_ok_ssot_and_positive_grant(
        base in arb_base_stats(),
        ivs in arb_ivs(),
        evs in arb_evs(),
        nature in arb_nature(),
        level in arb_level(),
        target in arb_statkind(),
        amount in 1u16..=u16::MAX,
    ) {
        if let Ok(result) = focus_train(&base, &ivs, &evs, &nature, level, target, amount) {
            // Grant was >= 1 (otherwise it would have returned Err).
            prop_assert!(
                result.evs.get(target) > evs.get(target),
                "Ok result must have a positive grant (target EV did not increase)"
            );
            // SSOT: derived_stats == derive_stats with the resulting EVs.
            let expected = derive_stats(&base, &ivs, &result.evs, &nature, level);
            prop_assert_eq!(
                result.derived_stats,
                expected,
                "derived_stats must equal derive_stats(&base, &ivs, &result.evs, &nature, level)"
            );
        }
    }

    // Test 23
    /// Branch classification: the exact error variant matches the guard order.
    /// Guard order (load-bearing): NoEffect (amount==0) FIRST; StatAtCap SECOND; BudgetExhausted THIRD.
    /// kills: any impl that checks caps before the amount guard, or swaps StatAtCap and BudgetExhausted.
    #[test]
    fn focus_train_branch_classification(
        base in arb_base_stats(),
        ivs in arb_ivs(),
        evs in arb_evs(),
        nature in arb_nature(),
        level in arb_level(),
        target in arb_statkind(),
        amount in 0u16..=u16::MAX,
    ) {
        let result = focus_train(&base, &ivs, &evs, &nature, level, target, amount);
        if amount == 0 {
            // First guard: NoEffect regardless of cap state.
            prop_assert_eq!(
                result,
                Err(FocusTrainError::NoEffect),
                "amount==0 must produce NoEffect (first guard)"
            );
        } else if evs.get(target) == 252 {
            // Second guard: StatAtCap (only when amount > 0).
            prop_assert_eq!(
                result,
                Err(FocusTrainError::StatAtCap),
                "target EV==252, amount>0 must produce StatAtCap (second guard)"
            );
        } else if evs.total() == 510 {
            // Third guard: BudgetExhausted (only when target < 252 and amount > 0).
            prop_assert_eq!(
                result,
                Err(FocusTrainError::BudgetExhausted),
                "total==510, target<252, amount>0 must produce BudgetExhausted (third guard)"
            );
        } else {
            // Otherwise: Ok (there is both per-stat and budget headroom, and amount > 0).
            prop_assert!(
                result.is_ok(),
                "headroom exists and amount>0, expected Ok but got {:?}",
                result
            );
        }
    }
}

// ---------------------------------------------------------------------------
// CARE_COOLDOWN_MS constant + is_cooldown_ready
//
// ---------------------------------------------------------------------------

// Test e-1a
/// CARE_COOLDOWN_MS == 21_600_000 (6 h × 60 m × 60 s × 1000 ms).
///
/// kills: mutating `6*60*60*1000` — `*`→`+` gives 60_066, `*`→`/` gives 0.
#[test]
fn care_cooldown_ms_exact_value() {
    assert_eq!(
        CARE_COOLDOWN_MS, 21_600_000i64,
        "CARE_COOLDOWN_MS must be exactly 6*60*60*1000 = 21_600_000 ms (6 hours)"
    );
}

// Test e-1c — boundary: elapsed == cooldown → READY
/// is_cooldown_ready returns true when elapsed EXACTLY equals the cooldown.
///
/// kills: `>` instead of `>=` in the implementation — a strict-greater check
/// would flip this boundary to false (not-ready), meaning a player who waited
/// exactly the cooldown duration would be incorrectly rejected. This is the
/// dual of the prior strict-`<` reject in raising_tests.rs:378–410.
#[test]
fn is_cooldown_ready_exact_boundary_is_ready() {
    let cd = CARE_COOLDOWN_MS;
    assert!(
        is_cooldown_ready(0, cd, cd),
        "elapsed == cooldown must be READY (>=, not >): \
         is_cooldown_ready(0, {cd}, {cd}) must be true"
    );
}

// Test e-1d — boundary: elapsed == cooldown-1 → NOT READY
/// is_cooldown_ready returns false when one millisecond short of the cooldown.
///
/// kills: `>=`→`>` transposed the other way (always true), or a bare `true` stub,
/// or an impl that truncates to seconds (would make 21_599_999 ms pass as 21_600 s).
#[test]
fn is_cooldown_ready_one_below_boundary_is_not_ready() {
    let cd = CARE_COOLDOWN_MS;
    assert!(
        !is_cooldown_ready(0, cd - 1, cd),
        "elapsed == cooldown-1 must NOT be ready: \
         is_cooldown_ready(0, {}, {cd}) must be false",
        cd - 1
    );
}

// Test e-1e — future/skewed clock: last_ms > now_ms → NOT READY
/// is_cooldown_ready returns false when the clock appears to go backward
/// (last_ms > now_ms). saturating_sub(0, 10_000) = 0 < cd → not ready.
///
/// kills: a wrapping or plain subtraction `now_ms - last_ms` that would
/// underflow to a huge positive value when last_ms > now_ms, bypassing the
/// cooldown and granting an immediate re-care. Saturating sub is the safe
/// direction: a future-skewed clock can only over-reject, never under-reject.
#[test]
fn is_cooldown_ready_future_clock_is_not_ready() {
    let cd = CARE_COOLDOWN_MS;
    assert!(
        !is_cooldown_ready(10_000, 0, cd),
        "last_ms > now_ms must NOT be ready (saturating_sub: 0.saturating_sub(10000)=0 < cd): \
         is_cooldown_ready(10000, 0, {cd}) must be false"
    );
}

// Test e-1f — non-zero base: arbitrary last_ms offset
/// is_cooldown_ready works correctly from a non-zero base timestamp.
///
/// kills: an impl that hardcodes `last_ms == 0` (only tests from epoch),
/// or one that uses absolute now_ms rather than the elapsed difference.
#[test]
fn is_cooldown_ready_nonzero_base_boundary() {
    let cd = CARE_COOLDOWN_MS;
    let base = 1_000i64; // arbitrary non-zero last_ms

    // Exactly at the boundary from a non-zero base.
    assert!(
        is_cooldown_ready(base, base + cd, cd),
        "is_cooldown_ready({base}, {}, {cd}) must be true (elapsed == cooldown)",
        base + cd
    );

    // One millisecond short from a non-zero base.
    assert!(
        !is_cooldown_ready(base, base + cd - 1, cd),
        "is_cooldown_ready({base}, {}, {cd}) must be false (elapsed == cooldown-1)",
        base + cd - 1
    );
}

// Test e-1g — shared heal-sized cooldown (proves generic predicate, not care-only)
/// is_cooldown_ready returns the right answer for a heal-sized cooldown (30_000 ms).
///
/// kills: an impl that special-cases CARE_COOLDOWN_MS rather than being a
/// generic predicate shared by care AND heal.
#[test]
fn is_cooldown_ready_heal_sized_cooldown() {
    let heal_cd = 30_000i64;
    assert!(
        is_cooldown_ready(0, 30_000, heal_cd),
        "is_cooldown_ready(0, 30000, 30000) must be true (elapsed == cooldown)"
    );
    assert!(
        !is_cooldown_ready(0, 29_999, heal_cd),
        "is_cooldown_ready(0, 29999, 30000) must be false (elapsed < cooldown)"
    );
}

// Test e-1h — property: is_cooldown_ready agrees with saturating_sub reference.
// For all (last_ms, now_ms, cooldown_ms), the result equals
// `now_ms.saturating_sub(last_ms) >= cooldown_ms`.
//
// kills: any impl that diverges from the saturating-sub specification for any
// input — e.g. wrapping sub, signed absolute value, clamped-to-zero-but-wrong.
// (Message uses positional args: `prop_assert_eq!` expands through `concat!`, so
// inline `{var}` format captures are not permitted in the panic string.)
proptest! {
    #[test]
    fn is_cooldown_ready_matches_saturating_sub_spec(
        last_ms in 0i64..=i64::MAX / 2,
        now_ms  in 0i64..=i64::MAX / 2,
        cooldown_ms in 0i64..=CARE_COOLDOWN_MS * 2,
    ) {
        let expected = now_ms.saturating_sub(last_ms) >= cooldown_ms;
        let got = is_cooldown_ready(last_ms, now_ms, cooldown_ms);
        prop_assert_eq!(
            got,
            expected,
            "is_cooldown_ready({}, {}, {}) must equal now_ms.saturating_sub(last_ms) >= cooldown_ms = {}",
            last_ms,
            now_ms,
            cooldown_ms,
            expected
        );
    }
}

// ---------------------------------------------------------------------------
// CRITERION B — reset_bond_on_trade (21r-e)
//
// A trade hands the monster to a new trainer, so the bond the OLD trainer built
// — Trust counters and Quality-Time accumulators, all seven fields of
// `TrainerBond` — returns to the fresh-monster baseline: every field 0, whatever
// it held (decision #479). The server's `confirm_trade_session` consumes this rule
// (`trading_session::apply_swap`); the native-host `nh_21re_` tests in
// server-module/src/trading_tests.rs prove the wiring.
// ---------------------------------------------------------------------------

/// The fresh-monster baseline: every bond field 0. Spelled field by field (no
/// `Default`), so the oracle cannot inherit a wrong default from the impl.
fn t21re_zero_bond() -> TrainerBond {
    TrainerBond {
        trust_favorable_count: 0,
        trust_unfavorable_count: 0,
        trust_favorable_battle_day_epoch: 0,
        quality_time_ticks_total: 0,
        quality_time_accum_ms: 0,
        quality_time_window_ms: 0,
        quality_time_window_start_ms: 0,
    }
}

// Test 21r-e-A
/// Every one of the SEVEN bond fields comes back 0 — asserted field by field from
/// seven DISTINCT nonzero inputs (a large positive window anchor included), then
/// over a one-hot table where exactly ONE field is nonzero (value 1, so every
/// derived tier already reads baseline). The destructure names every field with
/// NO `..`: a field added to or removed from `TrainerBond` without a reset
/// decision is a compile error here.
/// kills: a no-op body; a reset that misses any one field; a reset that copies a
/// field from its neighbour (distinct inputs); an anchor or day epoch reset to
/// anything but 0; a CONDITIONAL reset that skips a bond it judges already
/// baseline / low tier, or keys on one "dirty" field (the one-hot rows).
#[test]
fn t21re_reset_bond_on_trade_zeroes_all_seven_fields() {
    let mut bond = TrainerBond {
        trust_favorable_count: 41,
        trust_unfavorable_count: 3,
        trust_favorable_battle_day_epoch: 20_254,
        quality_time_ticks_total: 162,
        quality_time_accum_ms: 7_777,
        quality_time_window_ms: 1_800_000,
        quality_time_window_start_ms: 1_750_000_000_000,
    };
    reset_bond_on_trade(&mut bond);
    let TrainerBond {
        trust_favorable_count,
        trust_unfavorable_count,
        trust_favorable_battle_day_epoch,
        quality_time_ticks_total,
        quality_time_accum_ms,
        quality_time_window_ms,
        quality_time_window_start_ms,
    } = bond;
    assert_eq!(
        trust_favorable_count, 0,
        "trust_favorable_count must reset to 0 on trade (seeded 41)"
    );
    assert_eq!(
        trust_unfavorable_count, 0,
        "trust_unfavorable_count must reset to 0 on trade (seeded 3)"
    );
    assert_eq!(
        trust_favorable_battle_day_epoch, 0,
        "trust_favorable_battle_day_epoch must reset to 0 on trade (seeded 20_254)"
    );
    assert_eq!(
        quality_time_ticks_total, 0,
        "quality_time_ticks_total must reset to 0 on trade (seeded 162)"
    );
    assert_eq!(
        quality_time_accum_ms, 0,
        "quality_time_accum_ms must reset to 0 on trade (seeded 7_777)"
    );
    assert_eq!(
        quality_time_window_ms, 0,
        "quality_time_window_ms must reset to 0 on trade (seeded 1_800_000)"
    );
    assert_eq!(
        quality_time_window_start_ms, 0,
        "quality_time_window_start_ms must reset to 0 on trade (seeded 1_750_000_000_000)"
    );

    let one_hot = [
        (
            "trust_favorable_count",
            TrainerBond {
                trust_favorable_count: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "trust_unfavorable_count",
            TrainerBond {
                trust_unfavorable_count: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "trust_favorable_battle_day_epoch",
            TrainerBond {
                trust_favorable_battle_day_epoch: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "quality_time_ticks_total",
            TrainerBond {
                quality_time_ticks_total: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "quality_time_accum_ms",
            TrainerBond {
                quality_time_accum_ms: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "quality_time_window_ms",
            TrainerBond {
                quality_time_window_ms: 1,
                ..t21re_zero_bond()
            },
        ),
        (
            "quality_time_window_start_ms",
            TrainerBond {
                quality_time_window_start_ms: 1,
                ..t21re_zero_bond()
            },
        ),
    ];
    for (field, mut row) in one_hot {
        assert_ne!(
            row,
            t21re_zero_bond(),
            "fixture sanity: the one-hot `{field}` row must not already be the baseline"
        );
        reset_bond_on_trade(&mut row);
        assert_eq!(
            row,
            t21re_zero_bond(),
            "one-hot `{field}`: a bond whose ONLY nonzero field is `{field}` (every derived \
             tier already baseline) must still reset to all-zero — a reset gated on the tier \
             or on another field leaves it dirty"
        );
    }
}

/// Zero-biased bond counter: 0 and `u32::MAX` are drawn as often as a small or an
/// arbitrary value, so a reset keyed on a threshold or a magnitude is hit.
fn t21re_arb_count() -> impl Strategy<Value = u32> {
    prop_oneof![Just(0u32), 1..10u32, any::<u32>(), Just(u32::MAX)]
}

/// Zero-biased window anchor: both extremes, both signs, 0 and a realistic ms clock.
fn t21re_arb_anchor() -> impl Strategy<Value = i64> {
    prop_oneof![
        Just(i64::MIN),
        Just(-1i64),
        Just(0i64),
        1..4_000_000_000_000i64,
        Just(i64::MAX),
    ]
}

// Test 21r-e-B — property over any bond (seeded, reproducible; no regression file
// is written, so a red run leaves the tree clean).
// (Messages use positional args: `prop_assert_eq!` expands through `concat!`.)
proptest! {
    #![proptest_config(ProptestConfig {
        cases: 512,
        rng_seed: proptest::test_runner::RngSeed::Fixed(479),
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    /// For ANY bond — each u32 drawn zero-biased from {0, 1..10, any, u32::MAX}, the
    /// anchor from {i64::MIN, -1, 0, 1..4e12, i64::MAX} — the reset returns exactly
    /// the all-zero bond.
    /// kills: a conditional or partial reset (skips when some field is already 0,
    /// below a threshold, or saturated at u32::MAX); a sign-dependent anchor reset
    /// (clamps a negative anchor, or only zeroes a positive one); a reset that
    /// computes a field from the others instead of writing 0.
    #[test]
    fn t21re_reset_bond_on_trade_zeroes_any_input(
        trust_favorable_count in t21re_arb_count(),
        trust_unfavorable_count in t21re_arb_count(),
        trust_favorable_battle_day_epoch in t21re_arb_count(),
        quality_time_ticks_total in t21re_arb_count(),
        quality_time_accum_ms in t21re_arb_count(),
        quality_time_window_ms in t21re_arb_count(),
        quality_time_window_start_ms in t21re_arb_anchor(),
    ) {
        let input = TrainerBond {
            trust_favorable_count,
            trust_unfavorable_count,
            trust_favorable_battle_day_epoch,
            quality_time_ticks_total,
            quality_time_accum_ms,
            quality_time_window_ms,
            quality_time_window_start_ms,
        };
        let mut bond = input;
        reset_bond_on_trade(&mut bond);
        prop_assert_eq!(
            bond,
            t21re_zero_bond(),
            "reset_bond_on_trade({:?}) must leave the all-zero bond",
            input
        );
    }
}
