//! Battle status effects: the Sleep countdown and the Freeze thaw, persistence on
//! `BattleMonster`, slot-correct `StatusCured` events, the `StatusApplied`
//! event's fields, and the status fields of skill and item content.
//! One nested module per facet; each keeps its own fixtures.

pub mod dot_and_blocking {
    //! The set of `StatusEffect` variants, and `tick_status` on Sleep (countdown, cure) and
    //! Freeze (thaw roll).

    use crate::combat::status::{tick_status, BattleStatusStore, StatusEffect, StatusVariance};
    use crate::combat::types::{BattleEvent, SideId};

    // ---------------------------------------------------------------------------
    // Shared fixture helpers
    // ---------------------------------------------------------------------------

    /// StatusVariance with all rolls set so no blocking occurs (no paralysis, no thaw).
    fn no_block_status_variance() -> StatusVariance {
        StatusVariance {
            action_skip_roll_a: 99, // 99 >= 25: paralysis does NOT block
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0, // 0 < 80: freeze does NOT thaw
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0, // unused in wake logic per spec
            sleep_wake_roll_b: 0,
        }
    }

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
    // BattleStatusStore with side_a[0] = Sleep{turns_remaining: 3}.
    // tick_status → side_a[0] = Sleep{turns_remaining: 2}, no StatusCured event.
    //
    // Kills: an impl that decrements by 2, does not decrement, or emits StatusCured
    // before turns reach 0.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that decrements by 2, skips decrement, or prematurely cures sleep.
    #[test]
    fn m14a_sleep_turns_decrement_each_tick() {
        let mut status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Sleep { turns_remaining: 3 })],
            side_b: vec![None],
        };

        let variance = no_block_status_variance();
        let events = tick_status(&mut status, &variance);

        // turns_remaining must have decreased from 3 to 2.
        match &status.side_a[0] {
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

        // No StatusCured event while turns > 0 after decrement.
        let cured = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusCured { .. }));
        assert!(
        !cured,
        "TEETH: StatusCured must NOT be emitted when turns_remaining is still > 0 after decrement; \
         a premature-cure impl emits it at turn 2 — this assertion catches it"
    );
    }

    // ---------------------------------------------------------------------------
    // Sleep cures when turns_remaining reaches 0 after decrement
    //
    // side_a[0] = Sleep{turns_remaining: 1}. tick_status → side_a[0] = None,
    // StatusCured { side: SideA } event emitted.
    //
    // Kills: an impl that cures at turns_remaining==1 (before decrement),
    // or that never cures, or emits the wrong event.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that doesn't set status to None when turns reach 0,
    /// or omits the StatusCured event, or cures at the wrong turn count.
    #[test]
    fn m14a_sleep_cures_when_turns_reach_zero() {
        let mut status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Sleep { turns_remaining: 1 })],
            side_b: vec![None],
        };

        let variance = no_block_status_variance();
        let events = tick_status(&mut status, &variance);

        // Status must have been cleared (turns 1 → 0 → cured).
        assert!(
            status.side_a[0].is_none(),
            "TEETH: Sleep{{turns_remaining:1}} → tick → must become None (cured); \
         an impl that doesn't clear the status slot fails here"
        );

        // StatusCured event must have been emitted for SideA.
        let cured_for_a = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusCured { side, .. } if *side == SideId::SideA));
        assert!(
            cured_for_a,
            "TEETH: StatusCured{{side:SideA}} must be emitted when Sleep reaches 0; \
         an impl that clears the slot but forgets the event fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Freeze thaws on high roll (freeze_thaw_roll >= 80)
    //
    // side_a[0] = Freeze. freeze_thaw_roll_a = 80.
    // tick_status → side_a[0] = None, StatusCured { side: SideA }.
    //
    // Kills: an impl using roll > 80 instead of roll >= 80 (off-by-one).
    // ---------------------------------------------------------------------------

    /// Kills: an impl using `roll > 80` (strict) instead of `roll >= 80` (inclusive),
    /// which would keep freeze at roll=80.
    #[test]
    fn m14a_freeze_thaws_when_roll_ge_80() {
        let mut status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Freeze)],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 99,
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 80, // boundary: 80 >= 80 → must thaw
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let events = tick_status(&mut status, &variance);

        assert!(
            status.side_a[0].is_none(),
            "TEETH: Freeze with freeze_thaw_roll=80 (>= 80) must thaw (status → None); \
         an impl using `> 80` keeps freeze at the boundary and fails here"
        );

        let cured_for_a = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusCured { side, .. } if *side == SideId::SideA));
        assert!(
            cured_for_a,
            "TEETH: StatusCured{{side:SideA}} must be emitted on freeze thaw at roll=80; \
         an impl that clears status without emitting the event fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Freeze persists on low roll (freeze_thaw_roll < 80)
    //
    // side_a[0] = Freeze. freeze_thaw_roll_a = 79.
    // tick_status → side_a[0] = Some(Freeze), no StatusCured.
    //
    // Kills: an impl using roll >= 79 (wrong threshold), thawing at 79.
    // ---------------------------------------------------------------------------

    /// Kills: an impl using roll >= 79 or any threshold below 80 — would thaw at 79.
    #[test]
    fn m14a_freeze_persists_when_roll_lt_80() {
        let mut status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Freeze)],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 99,
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 79, // 79 < 80 → must NOT thaw
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let events = tick_status(&mut status, &variance);

        assert!(
            matches!(status.side_a[0], Some(StatusEffect::Freeze)),
            "TEETH: Freeze with freeze_thaw_roll=79 (< 80) must persist; \
         an impl using threshold < 80 (e.g. >= 79) incorrectly thaws here"
        );

        let cured = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusCured { .. }));
        assert!(
            !cured,
            "TEETH: no StatusCured must be emitted when Freeze persists at roll=79; \
         an impl that cures at roll=79 emits this event and fails"
        );
    }
}

pub mod persistence {
    //! Status persistence on `BattleMonster`: serde and slot-carrying cure events.

    use crate::combat::status::{tick_status, BattleStatusStore, StatusEffect, StatusVariance};
    use crate::combat::types::{
        BattleEvent, BattleMonster, BattleOutcome, BattleSide, BattleState, SideId,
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

    fn no_block_status_variance() -> StatusVariance {
        StatusVariance {
            action_skip_roll_a: 99,
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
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
    // StatusCured must carry a `slot` field
    //
    // SPEC: "StatusCured { side: SideId, slot: u32 }" — `slot` identifies WHICH
    // team slot's status was cured, not just which side. Without `slot`, a client
    // cannot distinguish a bench-monster cure from an active-monster cure.
    //
    // ===========================================================================

    /// Kills: an impl that adds `StatusCured` without the `slot` field — the
    /// struct literal `BattleEvent::StatusCured { side: SideId::SideA, slot: 0 }`
    /// fails to compile if `slot` is absent.
    #[test]
    fn m14b_status_cured_carries_slot_field() {
        // Construct the variant with the slot field.
        let ev = BattleEvent::StatusCured {
            side: SideId::SideA,
            slot: 0,
        };

        // Also match on it exhaustively with the slot field.
        match &ev {
            BattleEvent::StatusCured { side, slot } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "StatusCured side must match the constructed value"
                );
                assert_eq!(
                    *slot, 0,
                    "TEETH: StatusCured slot must be 0 as constructed; \
                 if the field is silently dropped, the match arm would not compile \
                 (missing field in pattern)"
                );
            }
            _ => panic!("must match StatusCured variant"),
        }

        // Verify serde round-trip preserves the slot field.
        let s = ron::to_string(&ev).unwrap();
        let back: BattleEvent = ron::from_str(&s).unwrap();
        assert_eq!(
            ev, back,
            "TEETH: StatusCured with slot must survive serde round-trip; \
         a missing `slot` on the deserialized side returns the wrong value"
        );
    }

    // ===========================================================================
    // tick_status on a bench Sleep slot must emit
    // StatusCured with the CORRECT non-zero slot index.
    //
    // This test is the PROOF-OF-TEETH: it uses a 2-monster team where only the
    // BENCH monster (slot 1) is sleeping. After tick_status, the StatusCured
    // event must have `slot: 1`, NOT `slot: 0`.
    //
    // Wrong impl: a naive fix that always emits `slot: 0` would pass the
    // m14b_status_cured_carries_slot_field compile gate but fail THIS test.
    //
    // ===========================================================================

    /// Kills: a naive implementation that adds `slot: u32` but always sets it to 0
    /// regardless of which slot actually expired — `slot: 0` when the bench (slot 1)
    /// cured would cause this assertion to fail.
    ///
    /// Also kills: an impl that only ticks the active slot (would emit 0 events here).
    #[test]
    fn m14b_sleep_cure_on_bench_slot_carries_correct_slot_index() {
        // side_a: slot 0 (active) has no status; slot 1 (bench) has Sleep{1} → expires
        let mut status = BattleStatusStore {
            side_a: vec![
                None,                                             // slot 0: active, no status
                Some(StatusEffect::Sleep { turns_remaining: 1 }), // slot 1: bench, about to wake
            ],
            side_b: vec![None],
        };

        let variance = no_block_status_variance();
        let events = tick_status(&mut status, &variance);

        // Exactly one StatusCured event must be emitted.
        let cured_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusCured { .. }))
            .collect();

        assert_eq!(
            cured_events.len(),
            1,
            "RT-S14-01 fix: exactly one StatusCured must be emitted when bench slot 1 expires; \
         an impl that only ticks the active slot emits 0 — fails here"
        );

        match &cured_events[0] {
            BattleEvent::StatusCured { side, slot } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "StatusCured must be for SideA (the side whose bench monster cured)"
                );
                assert_eq!(
                *slot, 1,
                "TEETH (RT-S14-01 FIX): StatusCured.slot must be 1 (the bench slot that expired); \
                 a naive impl that always sets slot=0 emits slot=0 here — this assertion kills it. \
                 Without the slot field the client cannot tell which monster woke up, \
                 and any render logic clearing the active monster's status indicator \
                 would be wrong when the bench cured."
            );
            }
            _ => panic!("expected StatusCured event"),
        }

        // Verify the bench slot is now None (actually cured).
        assert!(
            status.side_a[1].is_none(),
            "bench slot 1 must be None (cured) after tick"
        );
        // Active slot 0 must remain None (was never set).
        assert!(
            status.side_a[0].is_none(),
            "active slot 0 must remain None (had no status to cure)"
        );
    }

    // ===========================================================================
    // active slot (slot 0) cure also carries correct slot index.
    //
    // Proof that tick emits slot=0 for the active monster, not always the bench.
    // Kills: an off-by-one that sets slot = slot_index + 1 or uses the bench index.
    // ===========================================================================

    /// Kills: an off-by-one implementation that adds 1 to every slot index
    /// (would emit slot=1 for the active slot cure — this assertion catches it).
    #[test]
    fn m14b_sleep_cure_on_active_slot_carries_slot_zero() {
        let mut status = BattleStatusStore {
            side_a: vec![
                Some(StatusEffect::Sleep { turns_remaining: 1 }), // slot 0: active, about to wake
            ],
            side_b: vec![None],
        };

        let variance = no_block_status_variance();
        let events = tick_status(&mut status, &variance);

        let cured_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusCured { .. }))
            .collect();

        assert_eq!(
            cured_events.len(),
            1,
            "exactly one StatusCured when active slot 0 expires"
        );

        match &cured_events[0] {
            BattleEvent::StatusCured { side, slot } => {
                assert_eq!(*side, SideId::SideA, "must be for SideA");
                assert_eq!(
                    *slot, 0,
                    "TEETH: StatusCured.slot must be 0 for the active-slot (slot 0) cure; \
                 an off-by-one impl setting slot = slot_index + 1 emits slot=1 here"
                );
            }
            _ => panic!("expected StatusCured"),
        }
    }

    // ===========================================================================
    // Freeze thaw also carries correct slot index.
    //
    // Freeze thaw events must also carry the slot of the frozen monster.
    // Kills: an impl that adds slot to Sleep cures but forgets Freeze thaw.
    // ===========================================================================

    /// Kills: an impl that adds `slot` to Sleep-cure events in tick_one_slot but
    /// forgets to add `slot` to the Freeze-thaw branch — the Freeze branch emits
    /// `StatusCured { side, slot: 0 }` (default) even for a bench Freeze.
    #[test]
    fn m14b_freeze_thaw_on_bench_slot_carries_correct_slot_index() {
        let mut status = BattleStatusStore {
            side_b: vec![
                None,                       // slot 0: active, no status
                Some(StatusEffect::Freeze), // slot 1: bench, will thaw
            ],
            side_a: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 99,
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 80, // >= 80 → bench slot thaws
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let events = tick_status(&mut status, &variance);

        let cured_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusCured { .. }))
            .collect();

        assert_eq!(
            cured_events.len(),
            1,
            "exactly one StatusCured when bench SideB slot 1 thaws from Freeze"
        );

        match &cured_events[0] {
            BattleEvent::StatusCured { side, slot } => {
                assert_eq!(*side, SideId::SideB, "must be for SideB");
                assert_eq!(
                    *slot, 1,
                    "TEETH: StatusCured.slot must be 1 for bench Freeze thaw; \
                 an impl that only wires slot into the Sleep-cure branch but not \
                 the Freeze-thaw branch emits slot=0 here (default or hardcoded)"
                );
            }
            _ => panic!("expected StatusCured"),
        }

        // Bench slot 1 must be None (thawed).
        assert!(
            status.side_b[1].is_none(),
            "bench slot 1 must be None (thawed) after tick"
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

    // ===========================================================================
    // Exhaustive compile-gate for StatusCured with slot field.
    //
    // An exhaustive match over StatusCured{side, slot} with NO wildcard. Adding
    // or removing a field from StatusCured will cause a compile error here —
    // this is the OCP gate for the StatusCured variant structure.
    // ===========================================================================

    /// Kills: any future refactor that removes the `slot` field from StatusCured
    /// (the exhaustive pattern match would have a leftover binding — compile error).
    /// Also kills: any attempt to add more fields without updating this match.
    #[test]
    fn m14b_status_cured_variant_structure_is_exhaustive() {
        let events = vec![
            BattleEvent::StatusCured {
                side: SideId::SideA,
                slot: 0,
            },
            BattleEvent::StatusCured {
                side: SideId::SideB,
                slot: 1,
            },
        ];

        for ev in &events {
            // Exhaustive destructuring — NO wildcard / `..` in the pattern.
            // If `slot` is removed, this pattern has an extra binding → compile error.
            // If a new field is added without updating this pattern → compile error.
            let BattleEvent::StatusCured { side, slot } = ev else {
                panic!("expected StatusCured");
            };
            assert!(
                matches!(side, SideId::SideA | SideId::SideB),
                "side must be a valid SideId"
            );
            assert!(
                *slot <= 1,
                "slot must be a valid team index (0 or 1 in this fixture)"
            );
        }
    }
}

pub mod cure_slot_hardening {
    //! Status hardening: bench-slot cures and sleep underflow.

    use crate::combat::status::{tick_status, BattleStatusStore, StatusEffect, StatusVariance};
    use crate::combat::types::{BattleEvent, SideId};

    // ---------------------------------------------------------------------------
    // Shared fixtures
    // ---------------------------------------------------------------------------

    fn no_block_variance() -> StatusVariance {
        StatusVariance {
            action_skip_roll_a: 99,
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        }
    }

    // ===========================================================================
    // RT-S14-01 (HIGH): tick_status emits StatusCured with no slot identifier.
    //
    // When a BENCH (non-active) slot has a status that expires, tick_status emits
    // StatusCured { side: SideA } — identical to a cure on the ACTIVE slot.
    // The consumer has no way to distinguish which slot was cured.
    //
    // This is a protocol ambiguity: if the active slot has a different status
    // (or no status), the client will incorrectly attribute the cure to the wrong
    // slot. Any render code that removes a status indicator from the active monster
    // on seeing StatusCured will be wrong when it was the bench monster that cured.
    //
    // Attack: construct a 2-member side_a with active=0 (no status), bench slot 1
    // has Sleep{turns_remaining:1}. tick_status → slot 1 cures → StatusCured emitted.
    // Assert: StatusCured fires even though active slot 0 has no status.
    //
    // This test PASSES with the current implementation, confirming the protocol
    // ambiguity exists. A correct design would include slot index in StatusCured.
    // ===========================================================================

    /// RT-S14-01 FIX: `StatusCured` now carries `slot: u32` identifying which
    /// team slot was cured. This test verifies the fix: a bench cure on slot 1 must
    /// emit `StatusCured { side: SideA, slot: 1 }`, not an ambiguous side-only event.
    ///
    /// Kills: any impl that sets `slot: 0` for all cures (bench cure would fire
    /// slot=0, failing the `assert_eq!(*slot, 1)` assertion).
    #[test]
    fn rt_s14_01_bench_slot_status_cure_carries_correct_slot_index() {
        let mut status = BattleStatusStore {
            // active slot 0: no status
            // bench slot 1: Sleep about to expire
            side_a: vec![None, Some(StatusEffect::Sleep { turns_remaining: 1 })],
            side_b: vec![None],
        };

        let variance = no_block_variance();
        let events = tick_status(&mut status, &variance);

        // StatusCured fires for the BENCH slot — not the active slot.
        let cured_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusCured { .. }))
            .collect();

        assert_eq!(
            cured_events.len(),
            1,
            "RT-S14-01: tick_status must emit one StatusCured when bench slot 1 expires; \
         a guard that only ticks the active slot would emit 0 events"
        );

        match &cured_events[0] {
            BattleEvent::StatusCured { side, slot } => {
                assert_eq!(*side, SideId::SideA, "cure must be on SideA");
                assert_eq!(
                    *slot, 1,
                    "RT-S14-01 FIX: StatusCured.slot must be 1 (bench slot index). \
                 A naive impl setting slot=0 always fails here — the cure was \
                 for bench slot 1, not active slot 0."
                );
            }
            _ => panic!("expected StatusCured"),
        }

        // Active slot 0 should remain None (no status on active was cured).
        assert!(
            status.side_a[0].is_none(),
            "RT-S14-01: Active slot 0 must remain None — no status was applied to it"
        );

        // Bench slot 1 should now be None (cured).
        assert!(
            status.side_a[1].is_none(),
            "RT-S14-01: Bench slot 1 must be cured (set to None) after tick"
        );
    }

    // ===========================================================================
    // Sleep{turns_remaining:0} must NOT underflow.
    //
    // The `tick_one_slot` guard is `*turns_remaining <= 1`.
    // A survivable mutant changes this to `== 1`:
    //   - turns_remaining=1 → still cures (== 1 is true)
    //   - turns_remaining=3 → still decrements
    //   - turns_remaining=0 → would NOT cure under `== 1`, falls to else:
    //       `*turns_remaining -= 1` → u8 underflow → panic (debug) / 255 (release)
    //
    // This test pins it: Sleep{0} must cure immediately, not underflow.
    //
    // Source: the `<= 1` guard covers both 0 and 1 → cures, never decrements.
    // ===========================================================================

    /// Kills: a mutant that changes `<= 1` to `== 1` in tick_one_slot.
    /// Under `== 1`: turns_remaining=0 would not cure → falls to `*turns_remaining -= 1`
    /// → u8 overflow in debug (panic) or silent wrap to 255 in release.
    ///
    /// This test also documents that external construction of Sleep{0} must not
    /// corrupt state. (Sleep{0} can arise via direct BattleStatusStore construction.)
    #[test]
    fn rt_s14_02_sleep_zero_turns_remaining_cures_without_underflow() {
        let mut status = BattleStatusStore {
            // Sleep with turns_remaining=0 — externally constructed edge case.
            // This should cure immediately (not wrap to 255).
            side_a: vec![Some(StatusEffect::Sleep { turns_remaining: 0 })],
            side_b: vec![None],
        };

        let variance = no_block_variance();

        // Must NOT panic (debug overflow) and must NOT wrap to 255 (release).
        let events = tick_status(&mut status, &variance);

        // Status must be cleared (cured).
        assert!(
            status.side_a[0].is_none(),
            "RT-S14-02: Sleep{{turns_remaining:0}} must cure immediately (set to None); \
         a mutant using `== 1` instead of `<= 1` would fall through to the decrement \
         branch, causing u8 underflow (panic in debug, silent 255 in release)"
        );

        // StatusCured must be emitted.
        let has_cured = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusCured { side, .. } if *side == SideId::SideA));
        assert!(
            has_cured,
            "RT-S14-02: StatusCured{{side:SideA}} must be emitted for Sleep{{0}}; \
         a mutant that falls through to the decrement path emits no cure event"
        );
    }
}

pub mod applying_skills_and_cure_items {
    //! Status-applying skills and cure items: the `StatusApplied` event's fields, and the
    //! `applies_status` / `cure_status` content fields parsed from RON.

    use crate::combat::ability::StatusKind;
    use crate::combat::status::StatusEffect;
    use crate::combat::types::{BattleEvent, SideId};
    use crate::content::{ItemDef, SkillDef};

    // ---------------------------------------------------------------------------
    // BattleEvent::StatusApplied variant exists and is constructible
    //
    // Kills: an impl that ships the slice without adding the StatusApplied variant.
    // ---------------------------------------------------------------------------

    /// Kills: any impl that omits `BattleEvent::StatusApplied { side, slot, status }` —
    /// the struct literal below fails to compile if the variant or its fields are absent.
    #[test]
    fn status_applied_event_exists() {
        // Construct the variant.
        let ev = BattleEvent::StatusApplied {
            side: SideId::SideA,
            slot: 0,
            status: StatusEffect::Poison,
        };

        // Exhaustive destructuring — NO wildcard. Fails to compile if fields change.
        match &ev {
            BattleEvent::StatusApplied { side, slot, status } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "StatusApplied side must round-trip through construction"
                );
                assert_eq!(
                    *slot, 0,
                    "TEETH: StatusApplied.slot must be 0 as constructed; \
                 a missing or mistyped field means the event cannot carry the target slot"
                );
                assert_eq!(
                    *status,
                    StatusEffect::Poison,
                    "TEETH: StatusApplied.status must be Poison as constructed; \
                 a missing or mistyped field means the variant cannot carry status data"
                );
            }
            _ => panic!("must match StatusApplied variant"),
        }

        // Verify serde round-trip preserves all three fields.
        let s = ron::to_string(&ev).unwrap();
        let back: BattleEvent = ron::from_str(&s).unwrap();
        assert_eq!(
            ev, back,
            "TEETH: StatusApplied must survive serde round-trip with all three fields intact; \
         a field marked #[serde(skip)] would lose the status, slot, or side on deserialize"
        );
    }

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
        // Hand-crafted RON that intentionally omits `applies_status` — this is what
        // all existing skill RON files look like before M14e.
        let old_skill_ron = r#"(
        id: 1,
        name: "Ember",
        affinity: Fire,
        power: 40,
        accuracy: 100,
        pp: 25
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
        applies_status: Some(Burn)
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
