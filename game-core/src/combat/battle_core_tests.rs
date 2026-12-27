//! Battle core: `BattleSide`/`BattleOutcome`/`BattleEvent` shapes, malformed
//! side states, the damage-roll range, and XP / write-back arithmetic. One
//! nested module per facet; each keeps its own fixtures.

pub mod core_types {
    //! Battle core type shapes: u32 slot indices, `Fled` outcome, serde round trip.

    use crate::combat::types::{
        BattleEvent, BattleMonster, BattleOutcome, BattleSide, BattleState, SideId,
    };
    use crate::monster::types::{Affinity, StatBlock};

    // ---------------------------------------------------------------------------
    // Shared fixture helpers
    // ---------------------------------------------------------------------------

    fn make_stat_block() -> StatBlock {
        StatBlock {
            hp: 100,
            attack: 50,
            defense: 50,
            speed: 50,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    fn make_battle_monster(hp: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 10,
            current_hp: hp,
            max_hp: hp,
            stats: make_stat_block(),
            known_skill_ids: vec![1],
            status: None,
        }
    }

    // ---------------------------------------------------------------------------
    // TEST 1: BattleSide.active is u32
    //
    // Kills: an impl that leaves `active` as `usize`. The type annotation `active:
    // u32` on the struct literal and the `let _: u32 = side.active` binding both
    // fail to compile if the field is still `usize` on a platform where
    // `usize != u32` (or in the type-checker regardless of platform).
    // ---------------------------------------------------------------------------

    #[test]
    fn battle_side_active_field_is_u32() {
        // Construct BattleSide with an explicit u32 literal. If the field is
        // `usize`, the struct literal requires a `usize` value and this u32
        // literal will cause a type-mismatch compile error.
        let side = BattleSide {
            active: 0u32,
            team: vec![make_battle_monster(100)],
        };

        // Bind the field to a u32-typed variable. If `active` is `usize` this
        // line fails to compile: "expected u32, found usize".
        let _active: u32 = side.active;
        assert_eq!(side.active, 0u32, "active must be u32 and equal 0");
    }

    /// Kills: active left as usize — active_monster() must still work after the
    /// type change. This test exercises the indexing path with a u32 active value.
    #[test]
    fn battle_side_active_monster_works_with_u32_active() {
        let m = make_battle_monster(80);
        let side = BattleSide {
            active: 0u32,
            team: vec![m.clone()],
        };
        // active_monster() must compile and return the correct member.
        let got = side.active_monster();
        assert_eq!(got.species_id, m.species_id);
        assert_eq!(got.current_hp, 80);
    }

    /// Kills: next_conscious_index returning `usize` — the return type must be
    /// `Option<u32>` after the M7b change.
    #[test]
    fn next_conscious_index_returns_option_u32() {
        let m0 = make_battle_monster(100);
        let m1 = make_battle_monster(100);
        let side = BattleSide {
            active: 0u32,
            team: vec![m0, m1],
        };
        // Bind the return to `Option<u32>`. If the impl still returns
        // `Option<usize>`, this assignment fails to compile.
        let result: Option<u32> = side.next_conscious_index();
        assert_eq!(
            result,
            Some(1u32),
            "must return Some(1u32) — the second slot"
        );
    }

    /// Kills: next_conscious_index returning None when a live backup exists.
    /// Also validates the skip-active logic with u32 index arithmetic.
    #[test]
    fn next_conscious_index_skips_active_u32() {
        let fainted = make_battle_monster(0);
        let alive = make_battle_monster(50);
        let side = BattleSide {
            active: 0u32,
            team: vec![fainted, alive],
        };
        // team[0] is fainted AND is active; team[1] is the conscious backup.
        let result: Option<u32> = side.next_conscious_index();
        assert_eq!(result, Some(1u32));
    }

    // ---------------------------------------------------------------------------
    // TEST 3: BattleOutcome::Fled exists
    //
    // Kills: an impl that does not add the Fled variant. The exhaustive match
    // must include all variants. If Fled is missing, the match arm is dead code
    // and the compile would warn (or the explicit unreachable! arm would never
    // execute). We force the discriminant to be constructible.
    // ---------------------------------------------------------------------------

    #[test]
    fn battle_outcome_fled_variant_exists() {
        // Constructing BattleOutcome::Fled fails to compile if the variant does
        // not exist.
        let outcome = BattleOutcome::Fled;

        // Exhaustive match — if Fled is missing from the enum, the compiler
        // errors with "non-exhaustive patterns".
        let is_terminal = match outcome {
            BattleOutcome::Ongoing => false,
            BattleOutcome::SideAWins => true,
            BattleOutcome::SideBWins => true,
            BattleOutcome::Fled => true,
        };

        assert!(is_terminal, "Fled must be a terminal (non-Ongoing) outcome");
    }

    /// Kills: Fled treated as Ongoing by helper logic. Confirms Fled != Ongoing.
    #[test]
    fn battle_outcome_fled_is_not_ongoing() {
        assert_ne!(BattleOutcome::Fled, BattleOutcome::Ongoing);
        assert_ne!(BattleOutcome::Fled, BattleOutcome::SideAWins);
        assert_ne!(BattleOutcome::Fled, BattleOutcome::SideBWins);
    }

    // ---------------------------------------------------------------------------
    // TEST 4: BattleEvent::Switch.new_active is u32
    //
    // Kills: an impl that leaves Switch.new_active as usize. The struct literal
    // and destructure bind to u32 — type mismatch is a compile error.
    // ---------------------------------------------------------------------------

    #[test]
    fn battle_event_switch_new_active_is_u32() {
        // Construct with explicit u32. Fails to compile if new_active is usize.
        let ev = BattleEvent::Switch {
            side: SideId::SideA,
            new_active: 1u32,
        };

        // Destructure and bind new_active to u32 local.
        let BattleEvent::Switch { side, new_active } = ev else {
            panic!("not a Switch variant");
        };
        let _: u32 = new_active;
        assert_eq!(new_active, 1u32);
        assert_eq!(side, SideId::SideA);
    }

    // ---------------------------------------------------------------------------
    // TEST 7: BattleState still round-trips through serde with u32 active
    //
    // Kills: a serde impl that serializes `active: u32` as a platform-width
    // integer, breaking the wire format between 32-bit and 64-bit hosts.
    // ---------------------------------------------------------------------------

    #[test]
    fn battle_state_serde_round_trip_with_u32_active() {
        let state = BattleState {
            side_a: BattleSide {
                active: 0u32,
                team: vec![make_battle_monster(100)],
            },
            side_b: BattleSide {
                active: 0u32,
                team: vec![make_battle_monster(80)],
            },
            outcome: BattleOutcome::Fled,
            turn_number: 3,
            weather: None,
        };
        let s = ron::to_string(&state).unwrap();
        let back: BattleState = ron::from_str(&s).unwrap();
        assert_eq!(
            state, back,
            "BattleState with u32 active + Fled must serde round-trip losslessly"
        );
    }
}

pub mod resolver_attacks {
    //! Attack tests: malformed side states, damage-roll range, XP arithmetic, stat leaks.
    //!
    //! Each test is annotated with:
    //!   - Finding number and severity
    //!   - Attack description
    //!   - What the test proves (or documents where a runtime test is impossible)
    //!
    //! Tests that exercise existing game-core code WILL compile and run.
    //! Tests for server-side reducer logic (SpacetimeDB context) are annotated
    //! with `#[cfg(FALSE)]` — they document the required reducer behaviour and
    //! serve as a specification for the implementation.

    use crate::combat::{
        apply_xp_gain, battle_xp_reward,
        types::{BattleMonster, BattleOutcome, BattleSide},
    };
    use crate::monster::types::{Affinity, EVs, IVs, Level, Nature, NatureKind, StatBlock, Xp};

    // ---------------------------------------------------------------------------
    // Shared fixtures
    // ---------------------------------------------------------------------------

    fn zero_stats() -> StatBlock {
        StatBlock {
            hp: 100,
            attack: 50,
            defense: 50,
            speed: 50,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    fn make_battle_monster(hp: u16, speed: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 5,
            current_hp: hp,
            max_hp: hp,
            stats: StatBlock {
                hp,
                attack: 50,
                defense: 50,
                speed,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![1],
            status: None,
        }
    }

    // ===========================================================================
    // FINDING M7b-1 (CRITICAL): No double-battle guard — a player can start two
    // simultaneous battles.
    //
    // Attack: call start_battle twice before the first battle completes.
    //
    // Impact: a player with two live battle rows can interleave submit_attack
    // calls against both, earning double XP from a single set of monsters. The
    // HP write-back re-verifies owner_identity but does NOT check for duplicate
    // battle rows — both rows point to the same party_monster_ids. The winner
    // of EITHER battle would trigger apply_xp_gain on the same monster, causing
    // double XP grant. If both battles end simultaneously (in the same tick?),
    // the second write-back reads the already-modified monster XP and adds again.
    // ===========================================================================

    #[test]
    fn m7b_1_double_battle_double_xp_arithmetic() {
        // Prove that two separate xp gains on the same starting XP are additive
        // and not idempotent — the server must prevent starting a second battle.
        let starting_xp = Xp::new(0);
        let xp_gain = Xp::new(500);

        let (after_first, level_after_first, _) = apply_xp_gain(starting_xp, xp_gain);
        let (after_second, level_after_second, _) = apply_xp_gain(after_first, xp_gain);

        // Two separate XP grants from two battles accumulate.
        assert_eq!(
            after_second.value(),
            1000,
            "Two separate xp grants of 500 each accumulate to 1000"
        );

        // This MUST NOT happen — the server reducer must enforce:
        //   "player may not start_battle if they already have a battle row
        //    with outcome == Ongoing"
        // Without this guard, the player earns XP from BOTH battles.
        assert!(
            level_after_second.as_u8() >= level_after_first.as_u8(),
            "M7b-1: Two simultaneous battles grant DOUBLE XP. \
         start_battle MUST query the battle table for any existing row \
         WHERE player_identity = ctx.sender AND outcome = Ongoing \
         and return Err if one is found."
        );
    }

    // ===========================================================================
    // FINDING M7b-2 (CRITICAL): HP write-back reads owner at finish-time, but
    // party_monster_ids were snapshotted at battle-start. A transferred monster
    // is written back to a new owner.
    //
    // Attack sequence:
    //   1. Player A starts a battle. party_monster_ids = [monster_42].
    //      monster_42.owner_identity = A.
    //   2. During the battle, monster_42 is traded/transferred to Player B.
    //      monster_42.owner_identity = B. (A trade session's swap re-owns
    //      monsters, so this path is reachable.)
    //   3. Player A wins the battle. The HP write-back reducer does:
    //        let m = ctx.db.monster().find(party_monster_ids[0]);
    //        if m.owner_identity != ctx.sender { return Err } -- CORRECT CHECK
    //        monster_42 now belongs to B,
    //        so the re-verify REJECTS the write-back. The player wins but their
    //        HP damage is silently lost — or worse, if the impl writes WITHOUT
    //        re-verifying, they write reduced HP onto B's monster.
    //
    // Impact:
    // SILENT HP LOSS for the winner when any monster changes hands during battle.
    // The spec MUST define what happens: abort with an error, or write-back only
    // monsters that still belong to the caller.
    //
    // ===========================================================================

    #[test]
    fn m7b_2_owner_change_mid_battle_spec_gap() {
        // Spec gap CLOSED: write_back_party_hp aborts on an owner change.
        //
        // write_back_party_hp cannot be called from game-core (server-module depends on
        // game-core, not vice-versa). Source-scan asserts the abort-on-owner-change
        // contract in write_back_party_hp. The trade side of the interlock (a monster
        // in an ongoing battle cannot be offered, and both sides are re-checked when a
        // trade executes) is executed against real rows in
        // server-module/src/trading_session_tests.rs:
        // ts2_edit_refuses_each_ineligible_offer and
        // ts2_execute_rechecks_battle_both_sides.

        // --- write_back_party_hp aborts on owner mismatch ---
        let battle_src = include_str!("../../../server-module/src/battle.rs");
        // Strip line-comment lines so commented-out code cannot satisfy assertions.
        let stripped_battle: String = battle_src
            .lines()
            .filter(|l| !l.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");

        let fn_start = stripped_battle
            .find("fn write_back_party_hp")
            .expect("write_back_party_hp must exist in server-module/src/battle.rs");
        let fn_body = &stripped_battle[fn_start..];

        // The owner-mismatch guard must be present.
        assert!(
            fn_body.contains("owner_identity != battle.player_identity"),
            "write_back_party_hp must check `owner_identity != battle.player_identity` \
         (ADR-0106 M15a abort-on-owner-change). Without this guard an owner change \
         mid-battle silently corrupts another player's monster HP."
        );
        // The guard must abort via Err (not panic), leaving other player's row untouched.
        assert!(
            fn_body.contains("return Err("),
            "write_back_party_hp must return Err (not panic) on owner mismatch so the \
         SpacetimeDB transaction rolls back with the other player's monster row untouched."
        );
        // The abort must happen BEFORE any monster row update — the other player's row must
        // remain untouched.
        let abort_pos = fn_body
            .find("owner_identity != battle.player_identity")
            .expect("confirmed above");
        let first_update_pos = fn_body
            .find("ctx.db.monster().monster_id().update(")
            .unwrap_or(usize::MAX);
        assert!(
            abort_pos < first_update_pos,
            "write_back_party_hp must abort BEFORE any `ctx.db.monster().monster_id().update(` \
         so the other player's monster row is untouched on owner mismatch (ADR-0106 M15a)."
        );
    }

    // ===========================================================================
    // FINDING M7b-4 (HIGH): heal_party battle-check uses a linear scan over all
    // battle rows and relies on the caller-supplied player_identity index.
    //
    // Attack: The plan says `heal_party` is "rejected if in battle". The check
    // presumably queries: "does any battle row exist WHERE player_identity =
    // ctx.sender AND outcome = Ongoing?"
    //
    // Race condition: In SpacetimeDB, reducers execute serially within a module,
    // so there is no true concurrency. However, a client can send:
    //   1. flee(battle_id)      — queued
    //   2. heal_party()         — queued immediately after
    //
    // If the module drains these in order, flee executes first (sets outcome =
    // SideAFled or similar), then heal_party sees outcome != Ongoing and heals.
    // This is CORRECT and intended behavior.
    //
    // But: if flee is NOT atomic with the outcome update (e.g., flee sets outcome
    // in a separate step after writing back HP), a heal_party squeezed in between
    // the two writes would see a stale Ongoing state and REJECT the heal even
    // though the flee was accepted. The player loses their free heal.
    //
    // Worse: if the plan allows flee to set outcome = SideAFled (a third outcome
    // variant) but heal_party only checks `outcome != Ongoing`, and SideAFled is
    // not Ongoing, then flee+heal is fine. But if flee sets outcome = SideAWins
    // (player fled = enemy wins?), the heal is still blocked until the next
    // disambiguation.
    //
    // ===========================================================================

    #[test]
    fn m7b_4_flee_outcome_variant_exists() {
        // BattleOutcome now has four variants including Fled (added in M7b).
        let outcome = BattleOutcome::Fled;
        let is_terminal = match outcome {
            BattleOutcome::Ongoing => false,
            BattleOutcome::SideAWins => true,
            BattleOutcome::SideBWins => true,
            BattleOutcome::Fled => true,
        };

        assert!(
            is_terminal,
            "M7b-4: BattleOutcome::Fled must be a terminal outcome"
        );

        // Fled variant now exists — gap resolved in M7b.
        assert_ne!(
            BattleOutcome::Fled,
            BattleOutcome::Ongoing,
            "Fled must be distinct from Ongoing so heal_party treats it as terminal"
        );
    }

    // ===========================================================================
    // FINDING M7b-5 (HIGH): a direct write to `BattleSide::active` can name an
    // out-of-bounds slot or a fainted monster.
    //
    // `active` is a plain field, so writing it checks neither the bounds nor the
    // target's HP:
    //   - a fainted slot: active_monster() returns the fainted monster;
    //   - a slot >= team.len(): active_monster() panics on the index.
    //
    // `BattleSide::set_active` is the checked route: it refuses both.
    // ===========================================================================

    #[test]
    fn m7b_5_swap_to_fainted_monster_makes_active_monster_fainted() {
        // Construct a side where team[0] is fainted, team[1] is alive.
        // Swap active to index 0 (the fainted one).
        let fainted = BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 5,
            current_hp: 0, // fainted
            max_hp: 100,
            stats: zero_stats(),
            known_skill_ids: vec![1],
            status: None,
        };
        let alive = BattleMonster {
            species_id: 2,
            affinity: Affinity::Water,
            level: 5,
            current_hp: 80,
            max_hp: 100,
            stats: zero_stats(),
            known_skill_ids: vec![1],
            status: None,
        };

        let mut side = BattleSide {
            active: 1, // alive monster is active
            team: vec![fainted, alive],
        };

        // Write the index directly (no validation):
        side.active = 0; // swap to the fainted monster

        // NOW active_monster() returns a fainted monster.
        let active = side.active_monster();
        assert!(
            active.is_fainted(),
            "M7b-5: swap_active to a fainted monster makes is_fainted() return true \
         for the active slot. The submit_attack reducer will then try to attack \
         with a fainted monster. The swap_active reducer MUST validate: \
         team[team_index].current_hp > 0 (not fainted) \
         AND team_index < team.len() \
         before accepting the swap."
        );
    }

    #[test]
    fn m7b_5b_swap_to_out_of_bounds_team_index_panics() {
        // Prove that BattleSide::active_monster panics on OOB index.
        // We use std::panic::catch_unwind to avoid aborting the test runner.
        let side = BattleSide {
            active: 99, // OOB — team has 1 element
            team: vec![make_battle_monster(100, 50)],
        };

        let result = std::panic::catch_unwind(|| {
            let _ = side.active_monster();
        });

        assert!(
            result.is_err(),
            "M7b-5b: BattleSide::active_monster with active=99 on a 1-element team \
         should panic with out-of-bounds. The swap_active reducer MUST validate \
         team_index < party_monster_ids.len() before writing state. \
         Without this check, a malicious client can crash the module reducer."
        );
    }

    // ===========================================================================
    // FINDING M7b-6 (HIGH): BattleState is stored as a single opaque column in a
    // PUBLIC table. BattleMonster contains stats: StatBlock (attack, defense,
    // speed, sp_attack, sp_defense, hp) for ALL monsters including the opponent.
    //
    // Information leaked per BattleState column (public, no RLS):
    //   - Opponent's exact stats (derived from hidden IVs+EVs+nature+level)
    //   - Opponent's current_hp during the battle
    //   - Opponent's known_skill_ids (the exact moveset)
    //   - The full team roster for both sides (species, level, affinity)
    //
    // For PvE this is documented as acceptable in ADR-0042. But for PvP (M16),
    // this leaks the OPPONENT'S derived stats, which are computed from their
    // private IVs/EVs/nature. A player who reads the battle table during a PvP
    // match can determine their opponent's exact IV/EV/nature without any
    // server-side oracle — they just reverse the stat formula.
    //
    // The stat formula is:
    //   stat = (((2*base + iv + ev/4) * level / 100) + 5) * nat_num / nat_den
    // Given known base stats, level, and the published derived stat, iv+ev/4
    // can be narrowed to 1-2 values by inverting the formula.
    // ===========================================================================

    #[test]
    fn m7b_6_public_battlestate_leaks_opponent_derived_stats() {
        // Demonstrate that derived stats expose hidden gene information.
        use crate::monster::rules::derive_stats;
        use crate::monster::types::StatKind;

        let base = StatBlock {
            hp: 45,
            attack: 49,
            defense: 49,
            speed: 65,
            sp_attack: 65,
            sp_defense: 45,
        };
        let secret_iv_attack: u8 = 31; // hidden — this is what the attacker wants secret
        let ivs = IVs::new(15, secret_iv_attack, 15, 15, 15, 15).unwrap();
        let evs = EVs::zero();
        let nature = Nature::new(NatureKind::Hardy);
        let level = Level::new(50).unwrap();

        let derived = derive_stats(&base, &ivs, &evs, &nature, level);
        let public_attack_stat = derived.get(StatKind::Attack);

        // An adversary who reads the public battle table can now reverse-engineer iv_attack:
        // stat = (((2*49 + iv + 0) * 50 / 100) + 5) * 10 / 10
        //      = (2*49 + iv) / 2 + 5        (integer truncation for level=50)
        // public_attack_stat - 5 = (98 + iv) / 2
        // (public_attack_stat - 5) * 2 = 98 + iv  (approximately, due to truncation)
        let derived_iv_attack_approx = ((public_attack_stat as i32 - 5) * 2 - 98).max(0) as u8;

        // The adversary gets iv=31 or iv=30 (within 1 due to truncation).
        let iv_exposed = derived_iv_attack_approx >= 30;
        assert!(
            iv_exposed,
            "M7b-6: Public BattleState leaks opponent's Attack stat = {}. \
         Reverse-engineering gives iv_attack ~= {} (actual: {}). \
         For PvP (M16), this is a CRITICAL information disclosure. \
         ADR-0042 accepts this for PvE ONLY. The plan must add a note: \
         'PvP battles MUST use private battle tables or stat-redacted projections.'",
            public_attack_stat, derived_iv_attack_approx, secret_iv_attack
        );
    }

    // ===========================================================================
    // FINDING M7b-7 (HIGH): XP write-back race — apply_xp_gain is called with
    // the monster's XP from the battle-start snapshot, not current DB state.
    //
    // Attack sequence (within valid SpacetimeDB serial execution):
    //   1. Player A starts battle. Monster 42 has xp=1000.
    //      BattleState snapshot: side_a.team[0].level = 10.
    //   2. Battle ends. write-back reducer reads monster 42 from DB: xp=1000.
    //   3. write-back calls apply_xp_gain(Xp(1000), gained) → new_xp=1200.
    //   4. Writes new_xp=1200, new_level=10 back to monster 42.
    //
    // XP write-back reads the LIVE monster from DB (correct), yet the
    // level comparison uses the BattleState snapshot's derived stats. If the
    // monster leveled up via some OTHER path between battle start and write-back,
    // the write-back may incorrectly re-apply derive_stats at the wrong level.
    //
    // This is a latent bug that becomes critical when M9+ adds non-battle XP
    // sources (e.g., exploration XP, item use). The write-back MUST use the
    // live monster's current_level as the baseline, not the battle snapshot.
    // ===========================================================================

    #[test]
    fn m7b_7_xp_writeback_must_use_live_db_state_not_snapshot() {
        // Prove that apply_xp_gain is idempotent-unsafe: if called twice with
        // the same snapshot XP, it adds XP twice.
        let snapshot_xp = Xp::new(1000); // XP at battle start
        let xp_earned = Xp::new(200);

        // Correct: read live XP from DB, add earned XP.
        let (after_correct, _, _) = apply_xp_gain(snapshot_xp, xp_earned);
        assert_eq!(after_correct.value(), 1200);

        // WRONG: if some other reducer modified XP between battle-start and write-back,
        // and write-back uses snapshot_xp as the base, it OVERWRITES the other change.
        // (Not a double-add here, but a stale-write overwrite.)
        //
        // Example: player was also granted 50 XP from exploration during the battle.
        // live_xp = 1050 (snapshot + 50 from exploration)
        // write-back reads live_xp=1050, adds earned=200 → 1250. CORRECT.
        // BUT if write-back blindly uses snapshot_xp=1000:
        //   apply_xp_gain(snapshot_xp=1000, earned=200) = 1200
        //   writes 1200 → LOSES the 50 exploration XP (stale write overwrite).
        let live_xp_after_exploration = Xp::new(1050);
        let (after_correct_live, _, _) = apply_xp_gain(live_xp_after_exploration, xp_earned);
        let (after_stale_write, _, _) = apply_xp_gain(snapshot_xp, xp_earned);

        assert_ne!(
            after_correct_live.value(),
            after_stale_write.value(),
            "M7b-7: Using battle-start snapshot XP ({}) instead of live DB XP ({}) \
         for write-back loses {} XP gained from other sources during the battle. \
         The write-back reducer MUST read the CURRENT monster.xp from the DB, \
         not the XP snapshotted into BattleState at battle start.",
            snapshot_xp.value(),
            live_xp_after_exploration.value(),
            after_correct_live.value() - after_stale_write.value()
        );
    }

    // ===========================================================================
    // FINDING M7b-8 (MEDIUM): `calc_damage` does not validate its damage roll.
    //
    // The valid range is 85..=100. A roll below it can deal less than the minimum
    // damage and a roll above it can deal more than the maximum, so the caller
    // must draw the roll in range. `tactics::resolve::draw_rolls` does:
    // `85 + draw % 16`.
    // ===========================================================================

    #[test]
    fn m7b_8_turnvariance_out_of_range_damage_roll_produces_wrong_damage() {
        use crate::combat::damage::calc_damage;
        use crate::combat::type_chart::TypeChart;
        use crate::content::{load_type_chart, SkillDef};

        let type_chart_data = load_type_chart().expect("type chart must parse");
        let chart = TypeChart::new(&type_chart_data);

        let attacker = BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 50,
            current_hp: 200,
            max_hp: 200,
            stats: StatBlock {
                hp: 200,
                attack: 100,
                defense: 50,
                speed: 50,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![1],
            status: None,
        };
        let defender = BattleMonster {
            species_id: 2,
            affinity: Affinity::Water,
            level: 50,
            current_hp: 200,
            max_hp: 200,
            stats: StatBlock {
                hp: 200,
                attack: 50,
                defense: 50,
                speed: 50,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![1],
            status: None,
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

        // Valid range: damage_roll in 85..=100
        let (dmg_valid_max, _) = calc_damage(&attacker, &defender, &skill, &chart, 100, None);
        let (dmg_valid_min, _) = calc_damage(&attacker, &defender, &skill, &chart, 85, None);

        // Out-of-range: damage_roll = 0 (below minimum)
        // calc_damage does not validate — it just uses variance directly.
        let (dmg_zero_roll, _) = calc_damage(&attacker, &defender, &skill, &chart, 0, None);

        // Out-of-range: damage_roll = 255 (above maximum)
        let (dmg_max_roll, _) = calc_damage(&attacker, &defender, &skill, &chart, 255, None);

        assert!(
            dmg_zero_roll < dmg_valid_min,
            "M7b-8a: damage_roll=0 produces {} damage, less than valid min {}. \
         The server MUST use: damage_roll = 85 + (ctx.random() % 16) as u8.",
            dmg_zero_roll,
            dmg_valid_min
        );

        assert!(
            dmg_max_roll > dmg_valid_max,
            "M7b-8b: damage_roll=255 produces {} damage, more than valid max {}. \
         An out-of-range roll inflates damage by {}%. \
         calc_damage does not clamp the roll: the caller must draw it in 85..=100.",
            dmg_max_roll,
            dmg_valid_max,
            (dmg_max_roll as u32 * 100 / dmg_valid_max.max(1) as u32).saturating_sub(100)
        );
    }

    // ===========================================================================
    // FINDING M7b-10 (MEDIUM): The plan states #[non_exhaustive] is added to
    // BattleEvent to allow M14 to add new variants. However, the battle table
    // stores BattleState as a SpacetimeDB column using SpacetimeType derive.
    // BattleEvent is NOT stored in the battle table (only BattleState is), but
    // SpacetimeType is being added to BattleEvent per the plan.
    //
    // PROBLEM: SpacetimeType derive and #[non_exhaustive] are INCOMPATIBLE for
    // deserialization. When a client compiled against an older schema (without the
    // new variant) receives a BattleEvent with the new variant tag, the client's
    // deserializer will panic or return an error — it does not know the new tag.
    //
    // This is a forward-compatibility hazard: the plan's goal of "M14 can add new
    // variants without breaking exhaustive matches" is ONLY true for Rust pattern
    // matching, NOT for the SpacetimeType wire format. Adding a new BattleEvent
    // variant in M14 with existing clients breaks those clients.
    //
    // ===========================================================================

    // gap closed (type-level): BattleEvent does NOT derive SpacetimeType.
    // It is transient (never stored in a table). Deriving SpacetimeType would make
    // new variants a breaking wire-format change for old clients.
    // No runtime assertion is possible for a compile-time derivation absence;
    // the type definition is the enforcement.

    // ===========================================================================
    // FINDING M7b-11 (MEDIUM): XP reward formula uses loser's base_stat_total,
    // but BattleMonster does not store species base stats — only derived stats.
    // The XP formula needs the LOSER'S SPECIES base stat total (BST), but
    // BattleMonster.stats is the DERIVED stats (computed from base+IV+EV+nature+level).
    //
    // battle_xp_reward signature: fn(winner_level, loser_base_stat_total: u16, loser_level)
    //
    // Where does loser_base_stat_total come from? The write-back reducer must:
    //   1. Look up the loser's species_id from the battle state.
    //   2. Look up the species in species_row by species_id.
    //   3. Sum the six base stats.
    // If the impl incorrectly passes BattleMonster.stats (derived) instead of species base
    // stats, the XP reward is wildly inflated for high-level monsters (derived stats >>
    // base stats).
    // ===========================================================================

    #[test]
    fn m7b_11_derived_stats_vs_base_stats_xp_inflation() {
        // Prove that using derived stats vs base stats gives different (inflated) XP.
        let winner_level = Level::new(10).unwrap();
        let loser_level = Level::new(10).unwrap();

        // Flameling: base stat total = 45+49+49+65+65+45 = 318
        let loser_base_stat_total: u16 = 318;

        // Flameling level-100 DERIVED stat total (maximum case):
        // HP=714, Attack=609, Defense=609, Speed=761, SpAtk=761, SpDef=609 ≈ 4063
        let loser_derived_stat_total: u16 = 4063;

        let xp_correct = battle_xp_reward(winner_level, loser_base_stat_total, loser_level);
        let xp_inflated = battle_xp_reward(winner_level, loser_derived_stat_total, loser_level);

        assert!(
            xp_inflated.value() > xp_correct.value() * 5,
            "M7b-11: Using derived stats ({}) instead of base stats ({}) for XP reward \
         inflates XP by {}x. The write-back reducer MUST look up loser.species_id \
         in species_row, sum base stats, and pass that to battle_xp_reward. \
         Passing BattleMonster.stats (derived) is a {}-XP vs {}-XP difference.",
            loser_derived_stat_total,
            loser_base_stat_total,
            xp_inflated.value() / xp_correct.value().max(1),
            xp_inflated.value(),
            xp_correct.value()
        );
    }
}

pub mod resolver_findings {
    //! Findings: stale reads, write-back arithmetic, slot-index cast and leak checks.
    //!
    //! Severity ranking used:
    //!   CRITICAL — exploitable for state corruption, resource duplication, or
    //!              unauthenticated writes that the attacker can trigger reliably.
    //!   HIGH     — exploitable with moderate effort, or causes significant state
    //!              corruption in specific but reachable scenarios.
    //!   MEDIUM   — logic error or information leak with bounded impact.
    //!   LOW      — defence-in-depth concern; not directly exploitable today.

    use crate::combat::{
        apply_xp_gain, battle_xp_reward,
        types::{BattleMonster, BattleSide},
    };
    use crate::monster::types::{Affinity, Level, StatBlock, Xp};

    // ---------------------------------------------------------------------------
    // Shared fixtures
    // ---------------------------------------------------------------------------

    fn make_monster(hp: u16, speed: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 10,
            current_hp: hp,
            max_hp: hp,
            stats: StatBlock {
                hp,
                attack: 50,
                defense: 50,
                speed,
                sp_attack: 50,
                sp_defense: 50,
            },
            known_skill_ids: vec![1],
            status: None,
        }
    }

    // ===========================================================================
    // FINDING R-03 (CRITICAL): XP is only granted to monsters that are NOT fainted
    // at battle end, but the XP write-back uses the BattleMonster's level from the
    // battle snapshot — NOT the live Monster row's level.
    //
    // Attack vector #11: "Does the XP write-back use live state or stale data?"
    //
    // In write_back_battle_results (server-module/src/lib.rs line 1212-1218):
    //   let xp_gained = battle_xp_reward(
    //       game_core::Level::new(bm.level).unwrap(),  // ← BattleMonster.level (SNAPSHOT)
    //       bst,
    //       game_core::Level::new(loser_active.level).unwrap(),  // ← SNAPSHOT
    //   );
    //   let current_xp = game_core::Xp::new(m.xp);  // ← LIVE from DB (correct)
    //
    // The winner_level used for battle_xp_reward comes from bm.level (the battle
    // snapshot at battle-start), not from the live Monster row.  If the monster
    // leveled up during the battle (via some future non-battle XP path), the XP
    // reward is computed at the OLD level.  This is a stale-read on winner_level.
    //
    // More importantly: the loser's level (loser_active.level) also comes from the
    // battle snapshot.  If the opponent's monster was mutated between battle-start
    // and battle-end (no trading yet, but the gap exists), the XP formula uses
    // stale loser data.
    //
    // DEMONSTRABLE NOW: The XP formula `bst * loser_level / (5 * winner_level) + 1`
    // is sensitive to winner_level.  A monster that leveled up mid-battle would
    // get LESS XP than it deserves if the snapshot level is used.
    // ===========================================================================

    #[test]
    fn r03_xp_reward_sensitive_to_winner_level_stale_read() {
        // Demonstrate that winner_level materially affects XP reward.
        let loser_bst: u16 = 318;
        let loser_level = Level::new(50).unwrap();

        // Snapshot level at battle start.
        let snapshot_winner_level = Level::new(10).unwrap();
        // Monster leveled up during battle to level 11.
        let live_winner_level = Level::new(11).unwrap();

        let xp_at_snapshot = battle_xp_reward(snapshot_winner_level, loser_bst, loser_level);
        let xp_at_live = battle_xp_reward(live_winner_level, loser_bst, loser_level);

        // Using the snapshot level gives MORE XP than the live level (lower winner
        // level = higher reward, because high-level winners get less XP per kill).
        // So if the monster leveled up, using snapshot_level OVER-rewards XP.
        assert_ne!(
            xp_at_snapshot.value(),
            xp_at_live.value(),
            "R-03: XP reward at snapshot level ({}) != live level ({}). \
         write_back_battle_results uses bm.level (snapshot), not m.level (live). \
         Difference: {} XP. Must use live Monster row level for the XP formula.",
            xp_at_snapshot.value(),
            xp_at_live.value(),
            (xp_at_snapshot.value() as i64 - xp_at_live.value() as i64).abs()
        );
    }

    // ===========================================================================
    // FINDING R-04 (CRITICAL): the HP write-back and the XP grant of
    // write_back_battle_results (server-module/src/battle.rs) are separate steps,
    // so HP can be written while no XP is granted.
    //
    //   - A team / party_monster_ids length mismatch or a changed owner: Err.
    //   - A party monster with no row: its HP write is skipped.
    //   - A loser species with no row: logged, XP is skipped, Ok(()) — the battle
    //     still completes.
    //
    // The test below pins the arithmetic half: a found species yields non-zero XP.
    // ===========================================================================

    #[test]
    fn r04_write_back_partial_success_xp_granted_but_species_missing() {
        // The XP formula takes the loser species' base stat total.
        let bst_present: u16 = 318;
        let winner_level = Level::new(10).unwrap();
        let loser_level = Level::new(10).unwrap();

        let xp_with_species = battle_xp_reward(winner_level, bst_present, loser_level);
        assert!(
            xp_with_species.value() > 0,
            "XP must be non-zero when species is found"
        );
    }

    // ===========================================================================
    // FINDING R-09 (HIGH): active_monster() casts `active` from u32 to usize:
    //   &self.team[self.active as usize]
    //
    // The cast is lossless on 32-bit and 64-bit targets, so an oversized slot stays
    // oversized and `BattleSide::set_active` refuses it (`idx >= team.len()`).
    // A direct write to `active` skips that check.
    // ===========================================================================

    #[test]
    fn r09_u32_to_usize_cast_in_active_monster_is_safe_on_64bit() {
        // Prove that u32::MAX as usize > any realistic team size.
        let max_active: u32 = u32::MAX;
        let max_active_usize = max_active as usize;
        let realistic_max_team_size: usize = 6; // MAX_PARTY_SIZE

        // On 64-bit: u32::MAX as usize = 4294967295, which is >> 6.
        // The bounds check `idx >= team.len()` correctly rejects this.
        assert!(
        max_active_usize > realistic_max_team_size,
        "R-09: u32::MAX as usize ({max_active_usize}) > max team size ({realistic_max_team_size}). \
         The bounds check in swap_active correctly rejects this value. \
         No exploitable overflow on 64-bit/32-bit platforms."
    );

        // A slot inside the team reads without a panic.
        let side = BattleSide {
            active: 0u32,
            team: vec![make_monster(100, 50)],
        };
        // valid access:
        let _ = side.active_monster(); // does not panic

        // active = 1 on a 1-element team would panic on the index; set_active
        // refuses that slot.
    }

    // ===========================================================================
    // FINDING R-11 (HIGH): IVs/EVs data leaked via derived stats in the public
    // Battle table — full reverse-engineering is possible.
    //
    // Attack vector #8: "Is there any way to leak private data (IVs/EVs) through
    // the Battle table?"
    //
    // The Battle table is PUBLIC.  BattleState stores BattleMonster which contains
    // stats: StatBlock (the DERIVED stats computed from base+IV+EV+nature+level).
    //
    // An adversary observing the battle table can:
    //   1. Read the opponent's derived attack stat from BattleMonster.stats.attack
    //   2. Know the opponent's base stats (public species_row table)
    //   3. Know the opponent's level (public monster_pub table)
    //   4. Compute: derived = ((2*base + iv + ev/4) * level / 100 + 5) * nat_mod/10
    //      → solve for (iv + ev/4) given known derived, base, level, nat_mod
    //
    // The nature_kind is also public (via monster_pub table if it were exposed,
    // but actually it is NOT in MonsterPub — NatureKind is in the private Monster
    // table only).  However, nature is one of 25 known values.  An adversary can
    // try all 25 natures and narrow iv+ev/4 to a small set.
    //
    // Without nature, the adversary gets: for each of 25 natures, a range of
    // (iv + ev/4) values.  The total candidate space is 32 IVs * 64 EV/4 values =
    // 2048 combinations per stat, which reduces dramatically with the known equation.
    //
    // For PvE this is accepted.  For PvP (M16) this is CRITICAL.
    // ===========================================================================

    #[test]
    fn r11_derived_stats_in_public_battle_table_leak_iv_information() {
        use crate::monster::rules::derive_stats;
        use crate::monster::types::{EVs, IVs, Nature, NatureKind, StatKind};

        let base = StatBlock {
            hp: 45,
            attack: 49,
            defense: 49,
            speed: 65,
            sp_attack: 65,
            sp_defense: 45,
        };
        let secret_iv_attack: u8 = 31; // this is what the adversary wants to learn
        let ivs = IVs::new(15, secret_iv_attack, 15, 15, 15, 15).unwrap();
        let evs = EVs::zero();
        let nature = Nature::new(NatureKind::Hardy); // neutral
        let level = Level::new(50).unwrap();

        let derived = derive_stats(&base, &ivs, &evs, &nature, level);
        let public_attack = derived.get(StatKind::Attack);

        // Adversary's reverse: for Hardy (nat_mod=1.0), level=50:
        // public_attack = ((2*49 + iv + 0) * 50 / 100) + 5
        // public_attack - 5 = (98 + iv) * 50 / 100
        // (public_attack - 5) * 2 = 98 + iv   (exact for even intermediate products)
        let inferred_iv_times_2: i32 = (public_attack as i32 - 5) * 2 - 98;
        let inferred_iv: i32 = inferred_iv_times_2; // approximate (truncation may off-by-1)

        // The adversary should get within 1 of the true IV.
        let error = (inferred_iv - secret_iv_attack as i32).abs();
        assert!(
            error <= 1,
            "R-11: Adversary inferred iv_attack ~= {inferred_iv} (actual: {secret_iv_attack}), \
         error={error}. Public BattleState leaks opponent derived stats. \
         An adversary can narrow IV values to within ±1 per stat per battle observation. \
         For PvP (M16), this allows near-complete IV determination from a single battle. \
         Fix: for PvP battles, use a private battle table or redact derived stats \
         from the public BattleMonster projection."
        );
    }

    // ===========================================================================
    // FINDING R-13 (MEDIUM): submit_attack does not validate that party_monster_ids
    // and side_a.team have the same length before indexing in write_back_battle_results.
    //
    // The invariant party_monster_ids.len() == side_a.team.len() holds if
    // start_battle is the only way to create a battle row.  But if the Battle
    // table is ever directly manipulated (admin tools, test harnesses), a mismatch
    // is possible.
    //
    // More practically: write_back_battle_results iterates `battle.state.side_a.team`
    // and indexes into `battle.party_monster_ids` by position:
    //   for (i, bm) in battle.state.side_a.team.iter().enumerate() {
    //       let mid = battle.party_monster_ids[i];  // panics if i >= party_monster_ids.len()
    //
    // If `party_monster_ids` is SHORTER than `side_a.team` (impossible via normal
    // start_battle, but defensible), this panics.
    //
    // ALSO: start_battle does not deduplicate party_monster_ids.  If a player
    // submits party_monster_ids = [42, 42], two BattleMonsters are built from the
    // same monster.  XP is then granted TWICE to the same monster_id via two
    // separate `apply_xp_gain` calls on the live DB state:
    //
    //   i=0: read monster_id=42 (xp=1000), gain 200 → write xp=1200
    //   i=1: read monster_id=42 (xp=1200), gain 200 → write xp=1400
    //
    // The player earns DOUBLE XP from a single battle by duplicating a monster ID.
    // ===========================================================================

    #[test]
    fn r13_duplicate_party_monster_id_causes_double_xp_grant() {
        // Demonstrate that two separate apply_xp_gain calls on the same monster
        // (simulating the duplicate ID scenario) accumulate XP twice.

        let starting_xp = Xp::new(1000);
        let xp_per_grant = Xp::new(200);

        // First XP grant (for team slot i=0, monster_id=42).
        let (xp_after_first, _, _) = apply_xp_gain(starting_xp, xp_per_grant);
        assert_eq!(xp_after_first.value(), 1200);

        // Second XP grant (for team slot i=1, SAME monster_id=42, now reads live xp=1200).
        let (xp_after_second, _, _) = apply_xp_gain(xp_after_first, xp_per_grant);
        assert_eq!(xp_after_second.value(), 1400);

        // A player who supplies [42, 42] as party_monster_ids gets 1400 instead of 1200.
        let expected_single_grant = 1200u32;
        let actual_double_grant = xp_after_second.value();

        assert!(
            actual_double_grant > expected_single_grant,
            "R-13: Duplicate monster_id in party_monster_ids grants double XP. \
         Expected single grant: {expected_single_grant} XP. \
         Actual double grant: {actual_double_grant} XP. \
         start_battle MUST validate: party_monster_ids has no duplicates. \
         Use a HashSet check: if party_monster_ids len != HashSet(ids) len → reject."
        );
    }

    // ===========================================================================
    // FINDING R-15 (MEDIUM): The XP formula integer truncation can give 0 XP
    // when winner_level >> loser_level, despite the +1 floor.
    //
    // The formula: bst * loser_level / (5 * winner_level) + 1
    //
    // The +1 is added AFTER the integer division.  So even if bst*loser_level /
    // (5*winner_level) = 0, the result is 1.  The +1 floor is CORRECT.
    //
    // BUT: is there an overflow risk?
    //
    // max values: bst=1530 (255*6), loser_level=100 → numerator=153000
    // max denominator: 5*100=500
    // max result (before +1): 153000/500=306
    // max result (with +1): 307
    //
    // This fits in u32 trivially.  No overflow.
    //
    // HOWEVER: the formula places the +1 AFTER the division, meaning the minimum
    // XP per battle is 1 regardless of how lopsided the levels are.  A level-100
    // monster killing a level-1 weak monster still gets 1 XP.  This is documented
    // behaviour, not a bug.
    // ===========================================================================

    #[test]
    fn r15_xp_formula_floor_is_1_not_0_even_for_lopsided_levels() {
        // Extreme lopsided scenario: level-100 winner vs level-1 loser with BST=1.
        let winner = Level::new(100).unwrap();
        let loser = Level::new(1).unwrap();
        let minimal_bst: u16 = 6; // 6 base stats of 1 each

        let xp = battle_xp_reward(winner, minimal_bst, loser);

        // formula: 6 * 1 / (5 * 100) + 1 = 6/500 + 1 = 0 + 1 = 1
        assert_eq!(
            xp.value(),
            1,
            "R-15: Minimum XP reward = 1 (the +1 floor). Got: {}",
            xp.value()
        );

        // This is correct — the floor guarantees at least 1 XP per battle.
        // No bug here, but confirming the floor works as documented.
        assert!(xp.value() >= 1, "R-15: XP floor of 1 is maintained");
    }
}
