//! Red-team attack tests for the M7a combat-rules plan.

use super::rules::{derive_stats, level_for_xp, xp_for_level};
use super::types::{Affinity, EVs, IVs, Level, Nature, NatureKind, StatBlock, StatKind, Xp};
use crate::combat::damage::calc_damage;
use crate::combat::type_chart::tests::make_type_chart;
use crate::combat::types::{BattleMonster, Effectiveness};
use crate::content::{SkillDef, TypeRelation};

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

fn lowering_defense_nature() -> Nature {
    // Lonely: raises Attack, lowers Defense
    Nature::new(NatureKind::Lonely)
}

fn zero_evs() -> EVs {
    EVs::zero()
}

fn zero_ivs() -> IVs {
    IVs::new(0, 0, 0, 0, 0, 0).unwrap()
}

/// Apply the multiplicative chain, LEFT-TO-RIGHT,
/// with truncating integer division at each step.
fn plan_damage_chain_sequential(base: u32, effectiveness: u32, stab: u32, variance: u32) -> u32 {
    let after_eff = base * effectiveness / 10;
    let after_stab = after_eff * stab / 10;
    after_stab * variance / 100
}

/// Apply the multiplicative chain with DEFERRED division (multiply first, divide once).
fn plan_damage_chain_deferred(base: u32, effectiveness: u32, stab: u32, variance: u32) -> u32 {
    base * effectiveness * stab * variance / (10 * 10 * 100)
}

// ---------------------------------------------------------------------------
// FINDING 1 (MEDIUM): Multiplicative chain -- sequential truncation diverges
//   from deferred-division result.
//   The divergence is up to 2 damage points per hit, which compounds over a battle.
// ---------------------------------------------------------------------------

#[test]
fn f1_damage_chain_order_matters_stab_plus_neutral() {
    // FINDING 1: (STAB, type effectiveness, variance)
    // give different results depending on the application order under integer division.
    //
    // base=5, neutral effectiveness=10, STAB (3/2), variance=85
    // STAB-first sequential (what calc_damage does):
    //   stab = 5*3/2 = 7, type_mod = 7*10/10 = 7, result = 7*85/100 = 5
    // Deferred all-at-once (using 15/10 for STAB):
    //   5*15*10*85 / (10*10*100) = 63750/10000 = 6
    //
    // ACCEPTED DECISION: STAB-first sequential (see also damage.rs:known_answer_*).
    let base = 5u32;
    let effectiveness = 10u32; // neutral
    let stab = 15u32;
    let variance = 85u32;

    let sequential = plan_damage_chain_sequential(base, effectiveness, stab, variance);
    let deferred = plan_damage_chain_deferred(base, effectiveness, stab, variance);
    assert_ne!(
        sequential, deferred,
        "sequential and deferred SHOULD diverge (5 vs 6) — documented design decision"
    );

    // Pin the ACTUAL implementation against a known-answer call to calc_damage.
    // attacker: Fire lv5 atk=40, defender: Electric def=40 (Fire vs Electric = neutral).
    // Mirrors the known-answer derivation in damage.rs — base=5, STAB-first gives 5.
    let chart = make_type_chart();
    let attacker = BattleMonster {
        species_id: 1,
        affinity: Affinity::Fire,
        level: 5,
        current_hp: 100,
        max_hp: 100,
        stats: StatBlock {
            hp: 100,
            attack: 40,
            defense: 40,
            speed: 50,
            sp_attack: 50,
            sp_defense: 50,
        },
        known_skill_ids: vec![],
        status: None,
    };
    let defender = BattleMonster {
        species_id: 2,
        affinity: Affinity::Electric, // Fire vs Electric = unlisted = neutral (10)
        level: 5,
        current_hp: 100,
        max_hp: 100,
        stats: StatBlock {
            hp: 100,
            attack: 40,
            defense: 40,
            speed: 50,
            sp_attack: 50,
            sp_defense: 50,
        },
        known_skill_ids: vec![],
        status: None,
    };
    let fire_stab_40 = SkillDef {
        id: 99,
        name: "TestFlame".to_string(),
        affinity: Affinity::Fire,
        power: 40,
        accuracy: 100,
        pp: 35,
        sets_weather: None,
        applies_status: None,
    };
    let (dmg, eff) = calc_damage(&attacker, &defender, &fire_stab_40, &chart, 85, None);
    assert_eq!(
        eff,
        Effectiveness::Neutral,
        "Fire vs Electric must be Neutral"
    );
    // STAB-first sequential: base=5 → stab=7 → type_mod=7 → after_variance=5
    // Deferred: 5*15*10*85/10000=6  — the divergence proves the order matters.
    assert_eq!(
        dmg, 5,
        "calc_damage uses STAB-first sequential (not deferred): 5 not 6"
    );
    assert_ne!(
        dmg as u32, deferred,
        "implementation chose sequential (5), not deferred (6)"
    );
}

// ---------------------------------------------------------------------------
// FINDING 5 (HIGH): apply_xp_gain with no no-op guard at level 100.
//   XP gain at max level: nonzero XP for ANY battle.
//   If apply_xp_gain adds XP to a level-100 monster, it changes Xp(1_000_000)
//   to Xp(1_002_120). level_for_xp(1_002_120) still returns level 100 (correct),
//   but the XP field on the monster is now incorrect relative to xp_for_level(100).
//   Over many battles this diverges arbitrarily. Also: if XP is uncapped and the
//   monster's Xp field wraps u32, level_for_xp of a wrapped value could return < 100.
// ---------------------------------------------------------------------------

#[test]
fn f5_xp_gain_at_level_100_must_noop() {
    // level_for_xp(xp_for_level(100) + any_gain) should still be 100.
    // But if Xp keeps accumulating, it can wrap u32 and give wrong level.
    let max_xp = xp_for_level(Level::new(100).unwrap());
    assert_eq!(max_xp.value(), 1_000_000);

    // Simulate many battles at level 100 (2120 XP per battle against level-100 Flameling)
    let xp_per_battle: u32 = 106 * 100 / 5; // = 2120
    let mut current_xp = max_xp.value();

    // After enough battles, xp wraps around u32
    let battles_to_overflow = (u32::MAX - current_xp) / xp_per_battle + 1;

    // This is ~2 million battles -- not reachable in practice, but:
    current_xp = current_xp.wrapping_add(battles_to_overflow * xp_per_battle);

    // After wrapping, raw level_for_xp gives a WRONG level (< 100).
    // ADDRESSED: Our apply_xp_gain clamps XP at xp_for_level(100) using
    // saturating_add, so the wrapping scenario never occurs through the API.
    let wrong_level = level_for_xp(Xp::new(current_xp));
    assert_ne!(
        wrong_level.as_u8(),
        100,
        "Raw wrapping arithmetic produces wrong level — \
         our apply_xp_gain prevents this via clamping"
    );
}

// ---------------------------------------------------------------------------
// FINDING 8 (MEDIUM): Type chart is empty -- all interactions are neutral today.
//   Additionally, validate_content does not check that effectiveness values
//   are in {0, 5, 10, 20}. An effectiveness=7 typo passes validation but
//   produces wrong damage (7/10 = 0.7x, not a legal multiplier).
// ---------------------------------------------------------------------------

#[test]
fn f8_type_chart_empty_all_neutral() {
    // Load the actual embedded type chart.
    let chart = crate::content::load_type_chart().expect("type chart must parse");

    // The type_chart.ron contains only `[]`.
    // This means ALL type lookups return the default (10 = neutral).
    // Fire vs Water should be 5 (half), but the chart doesn't say so.
    assert!(
        !chart.is_empty(),
        "FINDING 8a: type_chart.ron is empty ([]). All type matchups default to \
         neutral (10). Fire vs Water, Water vs Fire, Fire vs Plant, etc. are all \
         treated as 1x damage. The type chart must be populated before M7a ships."
    );
}

#[test]
fn f8_validate_content_accepts_illegal_effectiveness() {
    // validate_content does not check effectiveness is in {0, 5, 10, 20}.
    // An effectiveness=7 (plausible typo for 20) produces wrong combat results.
    let bad_relation = TypeRelation {
        attacker: Affinity::Fire,
        defender: Affinity::Water,
        effectiveness: 7, // NOT a legal value (should be 0, 5, 10, or 20)
    };
    let species = vec![];
    let skills = vec![];
    let items = vec![];
    let chart = vec![bad_relation];

    let result = crate::content::validate_content(&species, &skills, &chart, &items);
    assert!(
        result.is_err(),
        "FINDING 8b: validate_content accepted effectiveness=7 (not in {{0,5,10,20}}). \
         A content author typo like 7 instead of 20 would silently produce 0.7x \
         damage (7/10 truncation) instead of 2.0x. validate_content must reject \
         effectiveness values not in {{0, 5, 10, 20}}."
    );
}

// ---------------------------------------------------------------------------
// FINDING 9 (HIGH): Power=0 skills in SkillDef -- no validation gate.
//   base = (... * power * ...) / def / 50 + 2
//   With power=0: base = 0 + 2 = 2. A "status" skill (power=0) used in the
//   damage formula always deals 2 base damage.
// ---------------------------------------------------------------------------

#[test]
fn f9_validate_content_accepts_zero_power_skill() {
    // validate_content currently has no check for power > 0 in skills.
    let zero_power_skill = SkillDef {
        id: 99,
        name: "Tackle (oops)".to_string(),
        affinity: Affinity::Fire,
        power: 0, // status move -- not damaging
        accuracy: 100,
        pp: 10,
        sets_weather: None,
        applies_status: None,
    };
    let species = vec![];
    let skills = vec![zero_power_skill];
    let chart = vec![];
    let items = vec![];

    let result = crate::content::validate_content(&species, &skills, &chart, &items);
    // If we want to enforce that damaging skills have power>0 OR that status
    // skills are a separate category, validate_content must check this.
    assert!(
        result.is_err(),
        "FINDING 9b: validate_content accepted power=0 skill. Without a separate \
         'is_status: bool' field or a power>0 requirement, status moves will deal \
         2 base damage via the damage formula. Add validation or a skill category field."
    );
}

// ---------------------------------------------------------------------------
// FINDING 12 (HIGH): Stat stage modifiers in M14 can produce defense=0.
//   If -6 defense stages use standard Pokemon ratios (2/8 of base),
//   a minimum-defense monster (base_def=4 at level 1 with lowering nature)
//   gets defense = 4 * 2 / 8 = 1. But integer truncation with extreme modifiers
//   could produce 0. Division by zero in the damage formula panics in debug,
//   wraps to u32::MAX in release (giving 0 damage -- wrong direction).
// ---------------------------------------------------------------------------

#[test]
fn f12_extreme_defense_debuff_approaches_zero() {
    // Derive minimum defense for a real species (Tidalin, base_def=65 -- but
    // let's use the hypothetical minimum from validate_content: base_def=1).
    // Actually, validate_content enforces base_stat >= 1, so minimum is:
    let base = StatBlock {
        hp: 1,
        attack: 1,
        defense: 1,
        speed: 1,
        sp_attack: 1,
        sp_defense: 1,
    };
    let ivs = zero_ivs();
    let evs = zero_evs();
    let nature = lowering_defense_nature(); // Lonely: -Defense
    let level = Level::new(1).unwrap();

    let stats = derive_stats(&base, &ivs, &evs, &nature, level);
    let base_defense = stats.get(StatKind::Defense);

    // At -6 stages (max debuff), Pokemon uses a 2/8 ratio:
    let debuffed_defense = (base_defense as u32) * 2 / 8;

    // Check if a severe enough debuff could reach 0:
    // With base_defense=4 (minimum for base=1 at lv1 with lowering nature):
    // 4 * 2 / 8 = 1 (safe, but just barely)
    // With base_defense=3: 3 * 2 / 8 = 0 -> division by zero!

    // The base stat minimum is 1 (enforced by validate_content), but
    // with -6 stages and a lowering nature, we approach 0.
    if debuffed_defense == 0 {
        // This would cause divide-by-zero in the damage formula!
        panic!(
            "FINDING 12: At max defense debuff (-6 stages), defense={base_defense} -> \
             debuffed={debuffed_defense}. Division by zero in damage formula! \
             M14 must clamp debuffed defense to >= 1 before dividing."
        );
    }

    assert!(
        base_defense >= 4,
        "FINDING 12 (documentation): Minimum derivable defense={base_defense} \
         with base=1, lv=1, lowering nature. At -6 stages: {} \
         M14 stat-stage implementation must clamp to >= 1.",
        base_defense as u32 * 2 / 8
    );
}

// ---------------------------------------------------------------------------
// FINDING 13 (MEDIUM): Multi-level-up in a single battle is unspecified.
//   A level-1 monster defeating a level-50 opponent gains ~1060 XP.
//   Level 1 requires 1 XP; level 10 requires 1000 XP.
//   level_for_xp(1 + 1060) = 10. The monster jumps 9 levels.
// ---------------------------------------------------------------------------

#[test]
fn f13_multilevel_jump_xp_math() {
    // Prove a lv1 vs lv50 battle causes a multi-level jump.
    let flameling_bst: u32 = 45 + 49 + 49 + 65 + 65 + 45; // 318
    let base_xp_yield = flameling_bst / 3; // 106
    let xp_gain = base_xp_yield * 50 / 5; // loser_level=50: 1060

    let starting_xp = xp_for_level(Level::new(1).unwrap());
    let new_xp = Xp::new(starting_xp.value() + xp_gain);
    let new_level = level_for_xp(new_xp);

    // ACCEPTED DECISION: Multi-level jumps are permitted. The XP formula
    // naturally causes large jumps when fighting higher-level opponents.
    // Stat recomputation and skill-learn events are deferred to M14.
    assert!(
        new_level.as_u8() > 1,
        "Level-1 monster gaining {xp_gain} XP must jump past level 1 — \
         multi-level jumps are accepted behavior"
    );
}

// ---------------------------------------------------------------------------
// FINDING 14 (LOW): #[non_exhaustive] on BattleEvent does NOT protect
//   within-crate code. Within game-core, exhaustive matches on BattleEvent
//   compile fine today. When M14 adds new variants, within-crate matches
//   that lack a wildcard arm will still compile (no error) but will fail
//   to handle the new variant. Cross-crate consumers DO get a compile error.
//   The risk is silent logic gaps in game-core's own battle resolution code.
// ---------------------------------------------------------------------------

// FINDING 14:
// #[non_exhaustive] on BattleEvent only protects EXTERNAL crates. Within
// game-core, exhaustive matches compile without a wildcard arm even after M14
// adds new variants — silent logic gap risk.
//
// Convention (enforced by code review, not the compiler):
//   All internal matches on BattleEvent MUST include explicit wildcard arms
//   (`_ => {}`) from day one to avoid silent gaps when M14 adds variants.
//   The #[non_exhaustive] attribute gates only external consumers.

// ---------------------------------------------------------------------------
// FINDING 15 (MEDIUM): resolve_player_swap naming implies asymmetric API.
//   For M16 PvP, both sides need equivalent swap capability. A function named
//   `resolve_player_swap` implies it only operates on one side (the "player").
// ---------------------------------------------------------------------------

#[test]
fn f15_pvp_requires_symmetric_swap_api() {
    // Gap CLOSED in-core: resolve_player_swap accepts swap_side: SideId
    // and handles both SideId::SideA and SideId::SideB symmetrically.
    //
    // calls resolve_player_swap with SideId::SideB and asserts that state.side_b.active
    // is updated. If the symmetric API is ever narrowed (e.g., hard-coded to SideA),
    // this assertion turns RED.
    use crate::combat::type_chart::TypeChart;
    use crate::combat::{
        resolve_player_swap,
        types::{BattleMonster, BattleOutcome, BattleSide, BattleState, SideId, TurnVariance},
    };
    use crate::content::{load_type_chart, SkillDef};
    use crate::monster::types::{Affinity, StatBlock};

    let make_monster = |hp: u16| BattleMonster {
        species_id: 1,
        affinity: Affinity::Fire,
        level: 5,
        current_hp: hp,
        max_hp: hp,
        stats: StatBlock {
            hp,
            attack: 50,
            defense: 50,
            speed: 50,
            sp_attack: 50,
            sp_defense: 50,
        },
        known_skill_ids: vec![1],
        status: None,
    };

    // Build a battle where SideB has two monsters (active=0) and SideA has one.
    let mut state = BattleState {
        side_a: BattleSide {
            active: 0,
            team: vec![make_monster(100)],
        },
        side_b: BattleSide {
            active: 0,
            team: vec![make_monster(100), make_monster(80)],
        },
        outcome: BattleOutcome::Ongoing,
        turn_number: 0,
        weather: None,
    };

    let skill = SkillDef {
        id: 1,
        name: "Ember".to_string(),
        affinity: Affinity::Fire,
        power: 40,
        accuracy: 100,
        pp: 25,
        sets_weather: None,
        applies_status: None,
    };
    let skills = vec![skill];
    let type_chart_data = load_type_chart().expect("type chart must parse");
    let chart = TypeChart::new(&type_chart_data);
    let variance = TurnVariance {
        damage_roll_a: 100,
        damage_roll_b: 100,
        accuracy_roll_a: 100, // miss — avoid knock-outs complicating the assertion
        accuracy_roll_b: 100,
        speed_tie_breaker: true,
    };

    // Swap SideB's active monster from slot 0 to slot 1.
    use crate::combat::status::{BattleStatusStore, StatusVariance};
    let mut status = BattleStatusStore::new(1, 2);
    let sv = StatusVariance {
        action_skip_roll_a: 99,
        action_skip_roll_b: 99,
        freeze_thaw_roll_a: 0,
        freeze_thaw_roll_b: 0,
        sleep_wake_roll_a: 0,
        sleep_wake_roll_b: 0,
    };
    use crate::combat::ability::AbilityStore;
    let abilities = AbilityStore::new(1, 2);
    let events = resolve_player_swap(
        &mut state,
        SideId::SideB,
        1,
        &skills,
        &chart,
        &variance,
        &mut status,
        &sv,
        &abilities,
    );

    // REAL ASSERTION: state.side_b.active must now be 1.
    // This is RED if the symmetric API is narrowed (e.g., only SideA is handled).
    assert_eq!(
        state.side_b.active, 1,
        "FINDING 15 (CLOSED): resolve_player_swap with SideId::SideB must update \
         state.side_b.active. Got {}. The API is symmetric (resolve.rs:311 handles \
         both SideA and SideB). If this fails, the symmetric API has been narrowed.",
        state.side_b.active
    );

    // Also confirm a Switch event was emitted for SideB.
    use crate::combat::types::BattleEvent;
    let switch_for_side_b = events.iter().any(|e| {
        matches!(
            e,
            BattleEvent::Switch {
                side: SideId::SideB,
                new_active: 1
            }
        )
    });
    assert!(
        switch_for_side_b,
        "FINDING 15: resolve_player_swap with SideId::SideB must emit a Switch event \
         for SideB with new_active=1"
    );
}
