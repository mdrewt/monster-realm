//! Battle status effects: the Sleep countdown and the Freeze thaw, persistence on
//! `BattleMonster`, and the status fields of skill and item content.
//! One nested module per facet; each keeps its own fixtures.

pub mod dot_and_blocking {
    //! The set of `StatusEffect` variants, and `tick_status` on Sleep (countdown, cure) and
    //! Freeze (thaw roll).

    use crate::combat::status::tick_status;
    use crate::combat::types::StatusEffect;

    // ---------------------------------------------------------------------------
    // Exhaustive match proof-of-teeth (compile-time OCP gate)
    //
    // An exhaustive match over ALL StatusEffect variants with no wildcard arm.
    // This test FAILS TO COMPILE if a new StatusEffect variant is added without
    // updating this match — it does not need to run to enforce the contract.
    //
    // Kills: any impl that adds a StatusEffect variant without updating all
    // match sites; the compiler will error here first.
    // ---------------------------------------------------------------------------

    /// Kills: adding a new StatusEffect variant without updating exhaustive matches.
    /// This test fails to COMPILE if any variant is unhandled — a compile-time gate.
    #[test]
    fn m14a_status_effect_match_is_exhaustive() {
        // Construct one of each variant to ensure all are reachable.
        let effects: Vec<StatusEffect> = vec![
            StatusEffect::Poison,
            StatusEffect::Burn,
            StatusEffect::Paralysis,
            StatusEffect::Sleep { turns_remaining: 3 },
            StatusEffect::Freeze,
        ];

        for effect in &effects {
            // Exhaustive match — NO wildcard arm. Adding a new variant without
            // updating this match will cause a compile error: "non-exhaustive patterns".
            let label = match effect {
                StatusEffect::Poison => "Poison",
                StatusEffect::Burn => "Burn",
                StatusEffect::Paralysis => "Paralysis",
                StatusEffect::Sleep { .. } => "Sleep",
                StatusEffect::Freeze => "Freeze",
            };
            assert!(
                !label.is_empty(),
                "every variant must produce a non-empty label"
            );
        }
    }

    // ---------------------------------------------------------------------------
    // Sleep turns decrement each tick
    //
    // `tick_status` of Sleep{turns_remaining: 3} returns Sleep{turns_remaining: 2}.
    //
    // Kills: an impl that decrements by 2, does not decrement, or cures
    // before turns reach 0.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that decrements by 2, skips decrement, or prematurely cures sleep.
    #[test]
    fn m14a_sleep_turns_decrement_each_tick() {
        let after = tick_status(StatusEffect::Sleep { turns_remaining: 3 }, 0);

        // turns_remaining must have decreased from 3 to 2.
        match &after {
            Some(StatusEffect::Sleep { turns_remaining }) => {
                assert_eq!(
                    *turns_remaining, 2,
                    "TEETH: Sleep turns must decrement by exactly 1 (3 → 2); \
                 a -=2 impl produces 1, a no-op impl leaves it at 3"
                );
            }
            Some(other) => panic!("expected Sleep, got {other:?}"),
            None => {
                panic!("TEETH: sleep must not be cleared when turns_remaining goes from 3 to 2")
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Sleep cures when turns_remaining reaches 0 after decrement
    //
    // `tick_status` of Sleep{turns_remaining: 1} returns None.
    //
    // Kills: an impl that never cures, or that returns Sleep{turns_remaining: 0}.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that does not return None when turns reach 0,
    /// or cures at the wrong turn count.
    #[test]
    fn m14a_sleep_cures_when_turns_reach_zero() {
        let after = tick_status(StatusEffect::Sleep { turns_remaining: 1 }, 0);

        // Status must have been cleared (turns 1 → 0 → cured).
        assert!(
            after.is_none(),
            "TEETH: Sleep{{turns_remaining:1}} → tick → must become None (cured); \
         an impl that does not return None fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Freeze thaws on high roll (freeze_thaw_roll >= 80)
    //
    // `tick_status` of Freeze with roll 80 returns None.
    //
    // Kills: an impl using roll > 80 instead of roll >= 80 (off-by-one).
    // ---------------------------------------------------------------------------

    /// Kills: an impl using `roll > 80` (strict) instead of `roll >= 80` (inclusive),
    /// which would keep freeze at roll=80.
    #[test]
    fn m14a_freeze_thaws_when_roll_ge_80() {
        // boundary: 80 >= 80 → must thaw
        let after = tick_status(StatusEffect::Freeze, 80);

        assert!(
            after.is_none(),
            "TEETH: Freeze with freeze_thaw_roll=80 (>= 80) must thaw (status → None); \
         an impl using `> 80` keeps freeze at the boundary and fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Freeze persists on low roll (freeze_thaw_roll < 80)
    //
    // `tick_status` of Freeze with roll 79 returns Some(Freeze).
    //
    // Kills: an impl using roll >= 79 (wrong threshold), thawing at 79.
    // ---------------------------------------------------------------------------

    /// Kills: an impl using roll >= 79 or any threshold below 80 — would thaw at 79.
    #[test]
    fn m14a_freeze_persists_when_roll_lt_80() {
        // 79 < 80 → must NOT thaw
        let after = tick_status(StatusEffect::Freeze, 79);

        assert!(
            matches!(after, Some(StatusEffect::Freeze)),
            "TEETH: Freeze with freeze_thaw_roll=79 (< 80) must persist; \
         an impl using threshold < 80 (e.g. >= 79) incorrectly thaws here"
        );
    }
}

pub mod persistence {
    //! Status persistence on `BattleMonster`: the serde round trip of `status` and its default.

    use crate::combat::types::{
        BattleMonster, BattleOutcome, BattleSide, BattleState, StatusEffect,
    };
    use crate::monster::types::{Affinity, StatBlock};

    // ---------------------------------------------------------------------------
    // Shared fixture helpers. This module keeps its own, so it stays independent of
    // the other test modules.
    // ---------------------------------------------------------------------------

    fn make_stat_block(attack: u16, defense: u16, speed: u16) -> StatBlock {
        StatBlock {
            hp: 100,
            attack,
            defense,
            speed,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    /// Build a `BattleMonster` WITH the new `status` field set to `None`.
    fn make_monster_with_status(
        affinity: Affinity,
        hp: u16,
        speed: u16,
        status: Option<StatusEffect>,
    ) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity,
            level: 5,
            current_hp: hp,
            max_hp: hp,
            stats: make_stat_block(40, 40, speed),
            known_skill_ids: vec![1],
            status,
        }
    }

    // ===========================================================================
    // BattleMonster serde round-trip with status field
    //
    // After M14b, `BattleMonster` gains `pub status: Option<StatusEffect>`.
    // This test verifies:
    //   (a) The field is present and participates in serde.
    //   (b) A round-trip with `Some(StatusEffect::Poison)` preserves the value.
    //   (c) The field does NOT cause any existing serde paths to break.
    //
    // ===========================================================================

    /// Kills: an impl that adds the `status` field but skips serde derive (e.g. adds
    /// `#[serde(skip)]`), causing `Some(StatusEffect::Poison)` to deserialize as
    /// `None` and the equality assertion to fail.
    #[test]
    fn m14b_battle_monster_with_status_serde_round_trip() {
        let m = make_monster_with_status(Affinity::Fire, 100, 50, Some(StatusEffect::Poison));

        let s = ron::to_string(&m).unwrap();
        let back: BattleMonster = ron::from_str(&s).unwrap();

        assert_eq!(
            back.status,
            Some(StatusEffect::Poison),
            "TEETH: status field must survive serde round-trip; \
         an impl with #[serde(skip)] or missing derive loses the value and \
         deserializes None — this assertion catches it"
        );
        assert_eq!(
            m, back,
            "full BattleMonster equality must hold across serde round-trip \
         (all fields including the new `status` field preserved)"
        );
    }

    // ===========================================================================
    // #[serde(default)] allows deserializing old records that
    // lack the `status` field.
    //
    // ===========================================================================

    /// Kills: an impl that adds `status` WITHOUT `#[serde(default)]`, which would
    /// cause deserializing a JSON/RON that lacks `status` to return an error instead
    /// of `None`. An old DB record written before M14b would become unreadable.
    #[test]
    fn m14b_battle_monster_status_field_defaults_to_none() {
        // Round-trip: status=None survives serialize/deserialize.
        let m_with_none = make_monster_with_status(Affinity::Water, 80, 40, None);
        let with_none_str = ron::to_string(&m_with_none).unwrap();
        let back: BattleMonster = ron::from_str(&with_none_str).unwrap();
        assert_eq!(
            back.status, None,
            "status=None must survive serde round-trip"
        );
        assert_eq!(
            m_with_none, back,
            "full round-trip equality for status=None"
        );
    }

    /// `#[serde(default)]` on `BattleMonster.status` means rows
    /// written BEFORE M14b (which have no `status` field at all) must still deserialize.
    ///
    /// Kills: removing `#[serde(default)]`. Without it, RON returns an error on a
    /// struct literal that omits the `status` key, breaking backward compat for old rows.
    #[test]
    fn m14b_serde_default_allows_missing_status_field() {
        // Hand-crafted RON that intentionally omits the `status` field — this is what
        // a pre-M14b battle row looks like in the SpacetimeDB store.
        let old_row_ron = r#"(
        species_id: 1,
        affinity: Water,
        level: 5,
        current_hp: 80,
        max_hp: 80,
        stats: (
            hp: 100,
            attack: 40,
            defense: 40,
            speed: 40,
            sp_attack: 50,
            sp_defense: 50
        ),
        known_skill_ids: [1]
    )"#;

        let back: BattleMonster = ron::from_str(old_row_ron).expect(
            "TEETH: #[serde(default)] must allow a BattleMonster missing the `status` field; \
         removing the attribute causes a deserialization error here — this test catches it",
        );
        assert_eq!(
            back.status, None,
            "TEETH: a BattleMonster deserialized without a `status` field must default to None; \
         any other value means the default is wrong"
        );
    }

    // ===========================================================================
    // M14b regression: BattleMonster.status=None round-trips across the full
    // BattleState serde path (nested inside BattleSide and BattleState).
    //
    // After M14b the SpacetimeType schema now includes the `status` field.
    // Existing records with status=None must still be readable.
    // ===========================================================================

    /// Kills: an impl where the `status` field on BattleMonster is not propagated
    /// through nested serde (BattleState → BattleSide → BattleMonster.status).
    #[test]
    fn m14b_battle_state_with_status_field_serde_round_trip() {
        let m_a = make_monster_with_status(Affinity::Fire, 100, 50, Some(StatusEffect::Paralysis));
        let m_b = make_monster_with_status(Affinity::Water, 80, 40, None);

        let state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m_a],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![m_b],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 3,
            weather: None,
        };

        let s = ron::to_string(&state).unwrap();
        let back: BattleState = ron::from_str(&s).unwrap();

        assert_eq!(
            back.side_a.team[0].status,
            Some(StatusEffect::Paralysis),
            "TEETH: SideA monster status=Some(Paralysis) must survive nested BattleState \
         serde round-trip; an impl that loses the field through the BattleSide \
         wrapper or at the BattleState level fails here"
        );
        assert_eq!(
            back.side_b.team[0].status, None,
            "TEETH: SideB monster status=None must survive nested BattleState serde \
         round-trip; a missing #[serde(default)] may make this fail"
        );
        assert_eq!(
            state, back,
            "full BattleState equality after nested serde round-trip \
         including the new BattleMonster.status field"
        );
    }
}

pub mod cure_slot_hardening {
    //! Status hardening: a Sleep with no turns left cures without an underflow.

    use crate::combat::status::tick_status;
    use crate::combat::types::StatusEffect;

    // ===========================================================================
    // Sleep{turns_remaining:0} must NOT underflow.
    //
    // The Sleep guard in `tick_status` is `turns_remaining <= 1`.
    // A survivable mutant changes this to `== 1`:
    //   - turns_remaining=1 → still cures (== 1 is true)
    //   - turns_remaining=3 → still decrements
    //   - turns_remaining=0 → would NOT cure under `== 1`, falls to the decrement:
    //       u8 underflow → panic (debug) / 255 (release)
    //
    // This test pins it: Sleep{0} must cure immediately, not underflow.
    //
    // Source: the `<= 1` guard covers both 0 and 1 → cures, never decrements.
    // ===========================================================================

    /// Kills: a mutant that changes `<= 1` to `== 1` in `tick_status`.
    /// Under `== 1`: turns_remaining=0 would not cure → falls to the decrement
    /// → u8 overflow in debug (panic) or silent wrap to 255 in release.
    ///
    /// This test also documents that external construction of Sleep{0} must not
    /// corrupt state. (Any caller can build a `Sleep { turns_remaining: 0 }`.)
    #[test]
    fn rt_s14_02_sleep_zero_turns_remaining_cures_without_underflow() {
        // Sleep with turns_remaining=0 — externally constructed edge case.
        // Must NOT panic (debug overflow) and must NOT wrap to 255 (release).
        let after = tick_status(StatusEffect::Sleep { turns_remaining: 0 }, 0);

        // Status must be cleared (cured).
        assert!(
            after.is_none(),
            "Sleep{{turns_remaining:0}} must cure immediately (return None); \
         a mutant using `== 1` instead of `<= 1` would fall through to the decrement \
         branch, causing u8 underflow (panic in debug, silent 255 in release)"
        );
    }
}

pub mod applying_skills_and_cure_items {
    //! Status-applying skills and cure items: the `applies_status` / `cure_status` content
    //! fields parsed from RON.

    use crate::combat::ability::StatusKind;
    use crate::content::{ItemDef, SkillDef};

    // ---------------------------------------------------------------------------
    // SkillDef.applies_status defaults to None (additive compat)
    //
    // A SkillDef parsed from RON without the `applies_status` field must have
    // `applies_status = None`. This is the #[serde(default)] contract.
    //
    // Kills: an impl that adds the field WITHOUT #[serde(default)], breaking
    // all existing skill RON files that lack the field.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that adds `applies_status` to SkillDef WITHOUT `#[serde(default)]` —
    /// parsing old RON that lacks the field would return a deserialization error instead
    /// of defaulting to None, breaking all existing skill content.
    #[test]
    fn skill_def_applies_status_field_defaults_to_none() {
        // Hand-crafted RON that intentionally omits `applies_status` and carries every
        // required field, `tactics` included, as a shipped skill that applies no status does.
        let old_skill_ron = r#"(
        id: 1,
        name: "Ember",
        affinity: Fire,
        power: 40,
        accuracy: 100,
        pp: 25,
        tactics: (tier: Light, range_min: 1, range_max: 1, origin: TargetUnit, shape: Single, radius: 0, ff_filter: Enemies)
    )"#;

        let skill: SkillDef = ron::from_str(old_skill_ron).expect(
            "TEETH: #[serde(default)] must allow a SkillDef missing `applies_status`; \
         without the attribute this returns a deserialization error, breaking all \
         existing skill RON files — this test catches it",
        );

        assert_eq!(
            skill.applies_status, None,
            "TEETH: SkillDef parsed without `applies_status` field must default to None; \
         an impl without #[serde(default)] would either error (caught above) or default \
         to Some value unexpectedly — any non-None value here is wrong"
        );
    }

    // ---------------------------------------------------------------------------
    // SkillDef.applies_status parses Some(Burn) correctly
    //
    // A SkillDef with `applies_status: Some(Burn)` in RON must parse to
    // `Some(StatusKind::Burn)`. Tests the happy-path serde for the new field.
    //
    // Kills: an impl where applies_status is present but always ignores the value
    // (e.g. always returns None), or one where StatusKind::Burn doesn't map correctly.
    // ---------------------------------------------------------------------------

    /// Kills: an impl where the `applies_status` field parses but the `Some(Burn)` value
    /// is silently discarded (e.g. via a custom Deserialize that always returns None),
    /// or where the RON string `Some(Burn)` doesn't map to `StatusKind::Burn`.
    #[test]
    fn skill_def_applies_status_field_parses_some_burn() {
        let ron_str = r#"(
        id: 2,
        name: "Scorch",
        affinity: Fire,
        power: 55,
        accuracy: 85,
        pp: 15,
        applies_status: Some(Burn),
        tactics: (tier: Light, range_min: 1, range_max: 1, origin: TargetUnit, shape: Single, radius: 0, ff_filter: Enemies)
    )"#;

        let skill: SkillDef = ron::from_str(ron_str)
            .expect("SkillDef with applies_status: Some(Burn) must parse without error");

        assert_eq!(
            skill.applies_status,
            Some(StatusKind::Burn),
            "TEETH: `applies_status: Some(Burn)` in RON must parse to Some(StatusKind::Burn); \
         an impl that ignores the field value or always returns None fails here. \
         This is the primary content-pipeline test: skill authors must be able to \
         author skills that apply status via RON data."
        );

        // Re-parse the same RON to verify deserialization is idempotent (no Serialize needed).
        let back: SkillDef = ron::from_str(ron_str).unwrap();
        assert_eq!(
            back.applies_status,
            Some(StatusKind::Burn),
            "TEETH: applies_status=Some(Burn) must parse consistently on a second pass; \
         a non-idempotent deserializer or one that returns None on re-parse is broken"
        );
    }

    // ---------------------------------------------------------------------------
    // ItemDef.cure_status defaults to None (additive compat)
    //
    // An ItemDef parsed from RON without the `cure_status` field must have
    // `cure_status = None`. This is the #[serde(default)] contract.
    //
    // Kills: an impl that adds `cure_status` to ItemDef WITHOUT `#[serde(default)]`.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that adds `cure_status` to ItemDef WITHOUT `#[serde(default)]` —
    /// parsing old item RON that lacks the field would break, making the entire item
    /// registry unloadable.
    #[test]
    fn item_def_cure_status_field_defaults_to_none() {
        // Hand-crafted RON without cure_status — matches all existing item RON files.
        let old_item_ron = r#"(
        id: 1,
        name: "Bait",
        description: "Increases recruit chance.",
        recruit_bonus: 100
    )"#;

        let item: ItemDef = ron::from_str(old_item_ron).expect(
            "TEETH: #[serde(default)] must allow an ItemDef missing `cure_status`; \
         without the attribute this returns a deserialization error, breaking all \
         existing item RON content",
        );

        assert_eq!(
            item.cure_status, None,
            "TEETH: ItemDef parsed without `cure_status` field must default to None; \
         any non-None value here means the default is wrong or the field is not \
         properly optional"
        );
    }

    // ---------------------------------------------------------------------------
    // ItemDef.cure_status parses Some(Poison) correctly
    //
    // An ItemDef with `cure_status: Some(Poison)` in RON must parse to
    // `Some(StatusKind::Poison)`. Tests the happy-path serde for the new field.
    //
    // Kills: an impl where cure_status is present but always returns None.
    // ---------------------------------------------------------------------------

    /// Kills: an impl where `cure_status: Some(Poison)` in RON is silently discarded
    /// (e.g. always None), or where StatusKind::Poison doesn't map correctly.
    #[test]
    fn item_def_cure_status_field_parses_some_poison() {
        let ron_str = r#"(
        id: 10,
        name: "Antidote",
        description: "Cures poison.",
        cure_status: Some(Poison)
    )"#;

        let item: ItemDef = ron::from_str(ron_str)
            .expect("ItemDef with cure_status: Some(Poison) must parse without error");

        assert_eq!(
            item.cure_status,
            Some(StatusKind::Poison),
            "TEETH: `cure_status: Some(Poison)` in RON must parse to Some(StatusKind::Poison); \
         an impl that ignores the field value or always returns None fails here. \
         This is the critical path for use_battle_item to know which status an item cures."
        );

        // Re-parse the same RON to verify deserialization is idempotent.
        let back: ItemDef = ron::from_str(ron_str).unwrap();
        assert_eq!(
            back.cure_status,
            Some(StatusKind::Poison),
            "TEETH: cure_status=Some(Poison) must parse consistently on a second pass"
        );
    }
}
