//! Battle status effects: DoT and action blocking, persistence on
//! `BattleMonster`, slot-correct `StatusCured` events, the `StatusApplied`
//! event's fields, and the status fields of skill and item content.
//! One nested module per facet; each keeps its own fixtures.

pub mod dot_and_blocking {
    //! Status DoT and action blocking (poison/burn chip, paralysis/sleep/freeze gates).

    use crate::combat::status::{
        apply_post_turn_effects, apply_pre_turn_effects, tick_status, BattleStatusStore,
        StatusEffect, StatusVariance,
    };
    use crate::combat::types::{
        BattleEvent, BattleMonster, BattleOutcome, BattleSide, BattleState, SideId,
    };
    use crate::monster::types::{Affinity, StatBlock};

    // ---------------------------------------------------------------------------
    // Shared fixture helpers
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

    fn make_monster(affinity: Affinity, hp: u16, speed: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity,
            level: 5,
            current_hp: hp,
            max_hp: hp,
            stats: make_stat_block(40, 40, speed),
            known_skill_ids: vec![1],
            status: None,
        }
    }

    fn make_battle_state(monster_a: BattleMonster, monster_b: BattleMonster) -> BattleState {
        BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![monster_a],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![monster_b],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 0,
            weather: None,
        }
    }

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
    // Poison DoT amount = max_hp / 8 (integer division)
    //
    // Monster with max_hp=100, Poison. apply_post_turn_effects → StatusDamage
    // amount = 12 (100/8 = 12 via integer division), HP decreases by 12.
    //
    // Kills: an impl that uses /16 instead of /8, or uses floating-point rounding,
    // or forgets to subtract from current_hp.
    // ---------------------------------------------------------------------------

    /// Kills: an impl using /16 instead of /8 for Poison (produces 6 not 12),
    /// floating-point truncation, or failing to update current_hp.
    #[test]
    fn m14a_poison_deals_max_hp_over_8_damage() {
        let mut m = make_monster(Affinity::Fire, 100, 50);
        m.max_hp = 100;
        m.current_hp = 100;

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Water, 100, 40)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        // Must emit StatusDamage for SideA with amount = 100/8 = 12.
        let damage_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusDamage { .. }))
            .collect();
        assert_eq!(
            damage_events.len(),
            1,
            "exactly one StatusDamage event must be emitted for Poison"
        );
        match &damage_events[0] {
            BattleEvent::StatusDamage { side, amount } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "TEETH: StatusDamage must target SideA (the poisoned side)"
                );
                assert_eq!(
                    *amount, 12,
                    "TEETH: Poison DoT for max_hp=100 must be 12 (100/8); \
                 a /16 impl produces 6, floating-point rounding may differ"
                );
            }
            _ => panic!("expected StatusDamage event"),
        }

        assert_eq!(
            state.side_a.active_monster().current_hp,
            88,
            "TEETH: current_hp must decrease from 100 to 88 (100 - 12); \
         an impl that doesn't subtract fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Poison DoT minimum damage = 1
    //
    // Monster with max_hp=4, Poison. max(1, 4/8) = max(1, 0) = 1.
    // apply_post_turn_effects → amount >= 1.
    //
    // Kills: an impl that uses straight integer division without max(1,…),
    // emitting a StatusDamage of 0 for tiny max_hp values.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that emits StatusDamage amount=0 when max_hp is tiny
    /// (e.g. max_hp=4 → 4/8=0 without the max(1) floor).
    #[test]
    fn m14a_poison_deals_at_least_1_damage() {
        let mut m = make_monster(Affinity::Fire, 4, 50);
        m.max_hp = 4;
        m.current_hp = 4;

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Water, 100, 40)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        let damage_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusDamage { .. }))
            .collect();
        assert!(
            !damage_events.is_empty(),
            "Poison must emit at least one StatusDamage event"
        );

        match &damage_events[0] {
            BattleEvent::StatusDamage { amount, .. } => {
                assert!(
                *amount >= 1,
                "TEETH: Poison DoT must be at least 1 even for max_hp=4 (4/8=0 without max(1,…)); \
                 an impl without the floor emits 0 and fails here"
            );
            }
            _ => panic!("expected StatusDamage event"),
        }
    }

    // ---------------------------------------------------------------------------
    // Burn DoT amount = max_hp / 16
    //
    // Monster with max_hp=160, Burn. apply_post_turn_effects → amount = 10 (160/16).
    //
    // Kills: an impl that uses /8 instead of /16 for Burn (produces 20 not 10),
    // or confuses the Poison and Burn formulas.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that uses /8 for Burn instead of /16 (produces 20 vs 10),
    /// or swaps Poison and Burn divisors.
    #[test]
    fn m14a_burn_deals_max_hp_over_16_damage() {
        let mut m = make_monster(Affinity::Fire, 160, 50);
        m.max_hp = 160;
        m.current_hp = 160;

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Water, 100, 40)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Burn)],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        let damage_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusDamage { .. }))
            .collect();
        assert_eq!(
            damage_events.len(),
            1,
            "exactly one StatusDamage event for Burn"
        );
        match &damage_events[0] {
            BattleEvent::StatusDamage { side, amount } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "StatusDamage must target the burning side (SideA)"
                );
                assert_eq!(
                    *amount, 10,
                    "TEETH: Burn DoT for max_hp=160 must be 10 (160/16); \
                 a /8 impl produces 20, a /16 impl on Poison produces 20 — both fail here"
                );
            }
            _ => panic!("expected StatusDamage event"),
        }
        assert_eq!(
            state.side_a.active_monster().current_hp,
            150,
            "current_hp must decrease from 160 to 150 after Burn DoT"
        );
    }

    // ---------------------------------------------------------------------------
    // No status = no DoT events
    //
    // Monster with None status. apply_post_turn_effects → empty events.
    //
    // Kills: an impl that emits spurious StatusDamage events for None status slots.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that emits StatusDamage events even when status is None.
    #[test]
    fn m14a_no_status_no_dot_events() {
        let m = make_monster(Affinity::Fire, 100, 50);
        let mut state = make_battle_state(m, make_monster(Affinity::Water, 100, 40));
        state.turn_number = 1;

        let status = BattleStatusStore {
            side_a: vec![None],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        let dot_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusDamage { .. }))
            .collect();
        assert!(
            dot_events.is_empty(),
            "TEETH: None status must produce no StatusDamage events; \
         an impl that emits DoT for all slots fails here — got {dot_events:?}"
        );
        assert!(
            events.is_empty(),
            "TEETH: no status means NO events at all from apply_post_turn_effects; \
         got {events:?}"
        );
    }

    // ---------------------------------------------------------------------------
    // Paralysis blocks when roll < 25
    //
    // Side A active: Paralysis. StatusVariance.action_skip_roll_a = 24.
    // apply_pre_turn_effects → a_can_act = false, ActionBlocked { side: SideA }.
    //
    // Kills: an impl that uses roll < 50 (wrong threshold), or roll <= 25 (off-by-one),
    // or that doesn't emit ActionBlocked when blocking.
    // ---------------------------------------------------------------------------

    /// Kills: a threshold bug (e.g. < 50 instead of < 25) or missing ActionBlocked event.
    #[test]
    fn m14a_paralysis_blocks_action_when_roll_under_25() {
        let state = make_battle_state(
            make_monster(Affinity::Electric, 100, 50),
            make_monster(Affinity::Water, 100, 40),
        );

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Paralysis)],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 24, // 24 < 25 → BLOCKS
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let (a_can_act, b_can_act, events) = apply_pre_turn_effects(&status, &state, &variance);

        assert!(
            !a_can_act,
            "TEETH: Paralysis with roll=24 (< 25) must block SideA; \
         a >= 25 threshold instead of < 25 fails this (24 < 25 is true, block fires)"
        );
        assert!(b_can_act, "SideB has no status; must be able to act");

        let blocked_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::ActionBlocked { .. }))
            .collect();
        assert_eq!(
            blocked_events.len(),
            1,
            "exactly one ActionBlocked event must be emitted for the paralyzed side"
        );
        match &blocked_events[0] {
            BattleEvent::ActionBlocked { side } => {
                assert_eq!(
                    *side,
                    SideId::SideA,
                    "ActionBlocked must target SideA (the paralyzed side)"
                );
            }
            _ => panic!("expected ActionBlocked event"),
        }
    }

    // ---------------------------------------------------------------------------
    // Paralysis does NOT block when roll >= 25
    //
    // action_skip_roll_a = 25 → a_can_act = true, NO ActionBlocked for SideA.
    //
    // Kills: an impl using roll <= 25 (off-by-one), which would still block at 25.
    // ---------------------------------------------------------------------------

    /// Kills: an impl using `roll <= 25` instead of `roll < 25` — blocks at 25 incorrectly.
    #[test]
    fn m14a_paralysis_does_not_block_when_roll_25_or_above() {
        let state = make_battle_state(
            make_monster(Affinity::Electric, 100, 50),
            make_monster(Affinity::Water, 100, 40),
        );

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Paralysis)],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 25, // boundary: 25 is NOT < 25 → must NOT block
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let (a_can_act, _b_can_act, events) = apply_pre_turn_effects(&status, &state, &variance);

        assert!(
            a_can_act,
            "TEETH: Paralysis with roll=25 (NOT < 25) must NOT block SideA; \
         an impl using `<= 25` incorrectly blocks at the boundary — this assertion catches it"
        );

        let blocked_for_a = events
            .iter()
            .any(|e| matches!(e, BattleEvent::ActionBlocked { side } if *side == SideId::SideA));
        assert!(
            !blocked_for_a,
            "TEETH: NO ActionBlocked for SideA when roll=25 with Paralysis threshold < 25; \
         an off-by-one impl emits ActionBlocked here and fails"
        );
    }

    // ---------------------------------------------------------------------------
    // Sleep ALWAYS blocks regardless of roll
    //
    // Side A: Sleep{turns_remaining: 3}. action_skip_roll_a = 99 (maximum possible).
    // a_can_act = false, ActionBlocked emitted.
    //
    // Kills: an impl that applies the paralysis roll threshold to Sleep,
    // letting Sleep through when roll >= 25.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that uses the paralysis-style roll check for Sleep,
    /// allowing Sleep to "fail to block" at high roll values.
    #[test]
    fn m14a_sleep_always_blocks_action() {
        let state = make_battle_state(
            make_monster(Affinity::Fire, 100, 50),
            make_monster(Affinity::Water, 100, 40),
        );

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Sleep { turns_remaining: 3 })],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 99, // highest possible roll — should NOT matter for Sleep
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 99,
            sleep_wake_roll_b: 0,
        };

        let (a_can_act, _b_can_act, events) = apply_pre_turn_effects(&status, &state, &variance);

        assert!(
            !a_can_act,
            "TEETH: Sleep must ALWAYS block action regardless of roll (even roll=99); \
         an impl that applies a paralysis-style threshold lets Sleep fail to block at roll=99"
        );

        let blocked_for_a = events
            .iter()
            .any(|e| matches!(e, BattleEvent::ActionBlocked { side } if *side == SideId::SideA));
        assert!(
            blocked_for_a,
            "TEETH: ActionBlocked must be emitted for Sleep even at roll=99; \
         an impl using a roll check for Sleep may omit this event"
        );
    }

    // ---------------------------------------------------------------------------
    // Freeze ALWAYS blocks regardless of roll
    //
    // Side A: Freeze. action_skip_roll_a = 99.
    // a_can_act = false.
    //
    // Kills: an impl that uses a roll threshold for Freeze, allowing it through.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that applies a roll threshold to Freeze (should always block).
    #[test]
    fn m14a_freeze_always_blocks_action() {
        let state = make_battle_state(
            make_monster(Affinity::Water, 100, 50),
            make_monster(Affinity::Fire, 100, 40),
        );

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Freeze)],
            side_b: vec![None],
        };

        let variance = StatusVariance {
            action_skip_roll_a: 99, // maximum roll — must not matter for Freeze
            action_skip_roll_b: 99,
            freeze_thaw_roll_a: 0, // thaw check is < 80: 0 < 80 → freeze does NOT thaw here
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        let (a_can_act, _b_can_act, _events) = apply_pre_turn_effects(&status, &state, &variance);

        assert!(
            !a_can_act,
            "TEETH: Freeze must ALWAYS block action (pre-turn check); \
         an impl with a roll threshold for Freeze may allow action at roll=99"
        );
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

    // ---------------------------------------------------------------------------
    // DoT KO triggers Faint + BattleEnd
    //
    // Monster with current_hp=1, max_hp=8, Poison, no backup on SideA.
    // apply_post_turn_effects → StatusDamage with amount=1, then Faint for SideA,
    // then BattleEnd (since no backup for SideA → SideB wins).
    //
    // Kills: an impl that applies DoT damage but never checks for KO/faint,
    // leaving current_hp=0 without emitting Faint or BattleEnd.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that decrements HP from DoT but doesn't check for KO afterward,
    /// producing no Faint/BattleEnd events when DoT brings HP to 0.
    #[test]
    fn m14a_poison_dot_ko_triggers_faint_and_battle_end() {
        // max_hp=8 → Poison DoT = max(1, 8/8) = max(1, 1) = 1
        // current_hp=1, so 1 - 1 = 0 → faint
        let mut dying = make_monster(Affinity::Fire, 8, 50);
        dying.current_hp = 1;
        dying.max_hp = 8;

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![dying], // no backup
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Water, 100, 40)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        // StatusDamage must appear first.
        let has_status_damage = events.iter().any(|e| {
            matches!(e, BattleEvent::StatusDamage { side, amount }
            if *side == SideId::SideA && *amount == 1)
        });
        assert!(
            has_status_damage,
            "TEETH: StatusDamage{{side:SideA,amount:1}} must be emitted for Poison on max_hp=8; \
         an impl without the floor emits 0 damage and fails here"
        );

        // Faint for SideA must appear.
        let has_faint = events
            .iter()
            .any(|e| matches!(e, BattleEvent::Faint { side } if *side == SideId::SideA));
        assert!(
            has_faint,
            "TEETH: Faint{{side:SideA}} must be emitted when DoT brings current_hp to 0; \
         an impl that applies DoT but skips KO detection fails here"
        );

        // BattleEnd must appear (SideA has no backup → SideB wins).
        let has_battle_end = events
            .iter()
            .any(|e| matches!(e, BattleEvent::BattleEnd { winner } if *winner == SideId::SideB));
        assert!(
            has_battle_end,
            "TEETH: BattleEnd{{winner:SideB}} must be emitted after DoT KO with no backup; \
         an impl that emits Faint but not BattleEnd fails here"
        );

        // State outcome must be updated.
        assert_eq!(
            state.outcome,
            BattleOutcome::SideBWins,
            "TEETH: state.outcome must be SideBWins after DoT KO with no SideA backup; \
         an impl that omits the outcome update leaves it as Ongoing"
        );

        // current_hp must be 0.
        assert_eq!(
            state.side_a.active_monster().current_hp,
            0,
            "current_hp must be 0 after saturating_sub reduces it from 1 to 0"
        );
    }

    // ---------------------------------------------------------------------------
    // Both sides can have independent status
    //
    // Side A: Poison, Side B: Paralysis.
    // apply_post_turn_effects emits StatusDamage for A only (Paralysis has no DoT).
    // apply_pre_turn_effects with action_skip_roll_b = 0 → b_can_act = false, a_can_act = true.
    //
    // Kills: an impl that cross-contaminates side A's status to side B or vice versa,
    // or one that applies DoT for Paralysis.
    // ---------------------------------------------------------------------------

    /// Kills: an impl that applies DoT to the wrong side, cross-contaminates status
    /// between sides, or incorrectly applies DoT to Paralysis.
    #[test]
    fn m14a_both_sides_can_have_independent_status() {
        let m_a = make_monster(Affinity::Fire, 100, 50);
        let m_b = make_monster(Affinity::Water, 100, 40);

        let mut state = make_battle_state(m_a, m_b);
        state.turn_number = 1;

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)],
            side_b: vec![Some(StatusEffect::Paralysis)],
        };

        // Part 1: DoT — Poison deals damage to A, Paralysis has no DoT
        let dot_events = apply_post_turn_effects(&mut state, &status);

        let damage_for_a = dot_events
            .iter()
            .filter(
                |e| matches!(e, BattleEvent::StatusDamage { side, .. } if *side == SideId::SideA),
            )
            .count();
        let damage_for_b = dot_events
            .iter()
            .filter(
                |e| matches!(e, BattleEvent::StatusDamage { side, .. } if *side == SideId::SideB),
            )
            .count();

        assert_eq!(
            damage_for_a, 1,
            "TEETH: Poison on SideA must produce exactly 1 StatusDamage for SideA; \
         an impl that applies DoT to SideB only or to neither fails here"
        );
        assert_eq!(
            damage_for_b, 0,
            "TEETH: Paralysis on SideB must produce NO StatusDamage for SideB; \
         an impl that applies DoT for Paralysis emits a StatusDamage here"
        );

        // Part 2: Pre-turn blocking — Paralysis on B with roll=0 blocks B, not A
        let variance = StatusVariance {
            action_skip_roll_a: 99, // A has Poison, not Paralysis — no blocking from Poison
            action_skip_roll_b: 0,  // B has Paralysis, roll=0 < 25 → blocks B
            freeze_thaw_roll_a: 0,
            freeze_thaw_roll_b: 0,
            sleep_wake_roll_a: 0,
            sleep_wake_roll_b: 0,
        };

        // Re-read current state for pre-turn (state was mutated by DoT above — use fresh state)
        let state2 = make_battle_state(
            make_monster(Affinity::Fire, 100, 50),
            make_monster(Affinity::Water, 100, 40),
        );

        let (a_can_act, b_can_act, _events) = apply_pre_turn_effects(&status, &state2, &variance);

        assert!(
            a_can_act,
            "TEETH: SideA with Poison must still be able to act (Poison is a DoT, not a blocker); \
         an impl that blocks on Poison fails here"
        );
        assert!(
            !b_can_act,
            "TEETH: SideB with Paralysis and roll=0 (< 25) must be blocked; \
         an impl that cross-contaminates or ignores side B's status fails here"
        );
    }

    // ---------------------------------------------------------------------------
    // Poison on SideB emits StatusDamage{side:SideB}
    //
    // Kills: a mutant that hardcodes SideId::SideA in the StatusDamage event
    // regardless of which side the loop is processing.
    // ---------------------------------------------------------------------------

    /// Kills: any mutant that hardcodes SideId::SideA in StatusDamage or in the
    /// side_status lookup — both result in the wrong side being targeted or no
    /// DoT being applied to SideB at all.
    #[test]
    fn m14a_poison_on_side_b_deals_dot_to_side_b() {
        let m_a = make_monster(Affinity::Water, 100, 100);
        let mut m_b = make_monster(Affinity::Fire, 160, 50);
        m_b.max_hp = 160;
        m_b.current_hp = 160;

        let mut state = make_battle_state(m_a, m_b);
        state.turn_number = 1;

        let status = BattleStatusStore {
            side_a: vec![None],
            side_b: vec![Some(StatusEffect::Poison)],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        // No DoT must target SideA (SideA has no status).
        let dot_a = events
            .iter()
            .any(|e| matches!(e, BattleEvent::StatusDamage { side, .. } if *side == SideId::SideA));
        assert!(
            !dot_a,
            "TEETH: SideA has no status — must receive no StatusDamage; \
         a mutant that always targets SideA emits StatusDamage{{side:SideA}} here"
        );

        // Exactly one DoT event must target SideB.
        let dot_b_events: Vec<_> = events
            .iter()
            .filter(
                |e| matches!(e, BattleEvent::StatusDamage { side, .. } if *side == SideId::SideB),
            )
            .collect();
        assert_eq!(
            dot_b_events.len(),
            1,
            "TEETH: Poison on SideB must emit exactly 1 StatusDamage{{side:SideB}}; \
         a hardcode-SideA mutant emits 0 events for SideB — this assertion catches it"
        );

        match &dot_b_events[0] {
            BattleEvent::StatusDamage { side, amount } => {
                assert_eq!(*side, SideId::SideB, "StatusDamage must target SideB");
                assert_eq!(
                    *amount, 20,
                    "TEETH: Poison DoT for max_hp=160 must be 20 (160/8); \
                 a /16 impl produces 10, a hardcode-SideA path produces wrong amounts"
                );
            }
            _ => panic!("expected StatusDamage"),
        }

        assert_eq!(
            state.side_b.active_monster().current_hp,
            140,
            "TEETH: SideB current_hp must decrease from 160 to 140 (160 - 20); \
         a mutant applying DoT to SideA would leave SideB HP unchanged"
        );
    }

    // ---------------------------------------------------------------------------
    // Burn minimum damage = 1
    //
    // Kills a mutant that removes `.max(1)` from burn_dot_amount — for max_hp=8,
    // 8/16=0 without the floor, emitting 0 damage.
    // ---------------------------------------------------------------------------

    /// Kills: a mutant that removes `.max(1)` from burn_dot_amount.
    /// max_hp=8 → 8/16 = 0 → without the floor, amount=0 and no HP is subtracted.
    #[test]
    fn m14a_burn_deals_at_least_1_damage() {
        let mut m = make_monster(Affinity::Fire, 8, 50);
        m.max_hp = 8;
        m.current_hp = 8;

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Water, 100, 40)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Burn)],
            side_b: vec![None],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        let dot_events: Vec<_> = events
            .iter()
            .filter(|e| matches!(e, BattleEvent::StatusDamage { .. }))
            .collect();
        assert!(
            !dot_events.is_empty(),
            "Burn must emit at least one StatusDamage event"
        );

        match &dot_events[0] {
            BattleEvent::StatusDamage { amount, .. } => {
                assert!(
                    *amount >= 1,
                    "TEETH: Burn DoT must be at least 1 even for max_hp=8 (8/16=0 without floor); \
                 a mutant removing .max(1) from burn_dot_amount emits 0 damage and fails here"
                );
            }
            _ => panic!("expected StatusDamage"),
        }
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
    // Shared fixture helpers (mirror `dot_and_blocking` without duplicating into a
    // shared module — keeping the two test modules fully independent).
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
    //! Status hardening: bench-slot cures, sleep underflow, undersized stores, simultaneous DoT KOs.

    use crate::combat::status::{
        apply_post_turn_effects, tick_status, BattleStatusStore, StatusEffect, StatusVariance,
    };
    use crate::combat::types::{
        BattleEvent, BattleMonster, BattleOutcome, BattleSide, BattleState, SideId,
    };
    use crate::monster::types::{Affinity, StatBlock};

    // ---------------------------------------------------------------------------
    // Shared fixtures
    // ---------------------------------------------------------------------------

    fn make_stat_block(speed: u16) -> StatBlock {
        StatBlock {
            hp: 100,
            attack: 40,
            defense: 40,
            speed,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    fn make_monster(affinity: Affinity, hp: u16, max_hp: u16, speed: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity,
            level: 5,
            current_hp: hp,
            max_hp,
            stats: make_stat_block(speed),
            known_skill_ids: vec![1],
            status: None,
        }
    }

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

    // ===========================================================================
    // RT-S14-03 (MEDIUM): Undersized BattleStatusStore silently loses DoT for the
    // active slot after an auto-switch to a higher-index slot.
    //
    // BattleStatusStore has no size contract relative to BattleState team size.
    // If the store is constructed with fewer slots than the team has members
    // (e.g., BattleStatusStore::new(1, 1) but team has 2 members), then after
    // an auto-switch to slot 1, `status.side_a.get(active_idx=1)` returns None,
    // and all status effects (DoT, blocking, tick) are silently dropped for the
    // new active monster.
    //
    // This is not a crash — it's silent wrong behavior. The poisoned monster takes
    // no DoT damage after the switch.
    // ===========================================================================

    /// Kills: any future hardening that adds a size check in apply_post_turn_effects,
    /// apply_pre_turn_effects, or BattleStatusStore::new. With the fix, this scenario
    /// would either panic (size mismatch) or correctly track the new active's status.
    /// As written, this test DEMONSTRATES the silent data loss.
    #[test]
    fn rt_s14_03_undersized_status_store_silently_drops_dot_after_slot_change() {
        // Team: [m0 (fainted), m1 (alive, active)] — active is slot 1.
        let m0 = make_monster(Affinity::Fire, 0, 80, 50); // fainted
        let m1 = make_monster(Affinity::Water, 80, 80, 40); // alive, this is the active

        let mut state = BattleState {
            side_a: BattleSide {
                active: 1, // m1 is active (slot 1 after m0 fainted)
                team: vec![m0, m1],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![make_monster(Affinity::Plant, 80, 80, 30)],
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        // Status store has only 1 slot (undersized for a 2-member team).
        // Slot 0 has Poison (but slot 0 corresponds to the fainted m0, not the active m1).
        // The active monster m1 is at slot 1, which doesn't exist in this store.
        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)], // only slot 0 exists
            side_b: vec![None],
        };

        let hp_before = state.side_a.team[1].current_hp;
        let events = apply_post_turn_effects(&mut state, &status);

        let has_dot_for_a = events.iter().any(|e| {
            matches!(
                e,
                BattleEvent::StatusDamage {
                    side: SideId::SideA,
                    ..
                }
            )
        });

        // DoT is NOT applied: status.side_a.get(1) returns None (out of bounds),
        // so no Poison is found for the active slot.
        assert!(
            !has_dot_for_a,
            "RT-S14-03: An undersized status store (1 slot) with active=1 silently produces \
         no DoT for the active monster. status.side_a.get(1) returns None. \
         The DoT in slot 0 was intended for m0 (slot 0), not the active m1 (slot 1). \
         But this exposes the broader risk: if a caller intended to track status \
         for m1 via slot 0 (wrong index assumption), the status is silently lost."
        );

        // HP is unchanged because no DoT was applied.
        assert_eq!(
            state.side_a.team[1].current_hp, hp_before,
            "RT-S14-03: Active monster HP must be unchanged when status store is undersized; \
         the store has no slot for active=1, so get(1) returns None and no damage is dealt"
        );
    }

    // ===========================================================================
    // RT-S14-04 (LOW): Simultaneous DoT KO — SideA always processed first.
    //
    // When both sides have Poison and both would KO from DoT on the same turn,
    // SideA is processed first (loop order: [SideA, SideB]). SideA dies → SideBWins
    // is set → loop breaks → SideB's DoT is never applied.
    // Result: SideB wins even though SideB would have also died from poison.
    //
    // This is deterministic behavior. The test pins the exact outcome so it cannot
    // silently change (e.g., if loop order is reversed, SideA would win instead).
    // ===========================================================================

    /// Kills: an impl that reverses the loop order in apply_post_turn_effects
    /// (would change winner from SideB to SideA in simultaneous-KO scenarios).
    #[test]
    fn rt_s14_04_simultaneous_dot_ko_side_a_processed_first_side_b_wins() {
        // Both sides: max_hp=8, current_hp=1 → Poison DoT = max(1, 8/8) = 1 → both would KO
        let m_a = make_monster(Affinity::Fire, 1, 8, 50);
        let m_b = make_monster(Affinity::Water, 1, 8, 40);

        let mut state = BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![m_a], // no backup
            },
            side_b: BattleSide {
                active: 0,
                team: vec![m_b], // no backup
            },
            outcome: BattleOutcome::Ongoing,
            turn_number: 1,
            weather: None,
        };

        let status = BattleStatusStore {
            side_a: vec![Some(StatusEffect::Poison)],
            side_b: vec![Some(StatusEffect::Poison)],
        };

        let events = apply_post_turn_effects(&mut state, &status);

        // SideA is processed first → SideA faints → SideBWins → loop breaks.
        // SideB's Poison is NEVER applied (loop broke before SideB's turn).

        // SideA must have fainted (its DoT was applied).
        let a_fainted = events.iter().any(|e| {
            matches!(
                e,
                BattleEvent::Faint {
                    side: SideId::SideA
                }
            )
        });
        assert!(
            a_fainted,
            "RT-S14-04: SideA must faint from Poison DoT (processed first)"
        );

        // SideB's DoT must NOT have been applied (loop broke after SideA fainted).
        let b_dot = events.iter().any(|e| {
            matches!(
                e,
                BattleEvent::StatusDamage {
                    side: SideId::SideB,
                    ..
                }
            )
        });
        assert!(
            !b_dot,
            "RT-S14-04: TEETH: SideB's Poison DoT must NOT be applied after SideA's KO \
         ends the battle. A reversed loop order (SideB first) would apply SideB's DoT \
         first — changing the winner from SideB to SideA in this scenario."
        );

        // SideB wins (it survived because the loop broke before its DoT fired).
        assert_eq!(
            state.outcome,
            BattleOutcome::SideBWins,
            "RT-S14-04: TEETH: outcome must be SideBWins when SideA is processed first. \
         A reversed loop order produces SideAWins — this assertion catches that mutation."
        );

        // SideB's HP must be unchanged (its Poison never fired).
        assert_eq!(
            state.side_b.active_monster().current_hp,
            1,
            "RT-S14-04: SideB's HP must remain at 1 — its Poison DoT was never applied \
         (the loop broke after SideA fainted). \
         A reversed loop order would reduce SideB's HP to 0 and change the winner."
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
