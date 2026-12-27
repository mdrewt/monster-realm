//! `guards` domain-submodule tests (M8.9c — test relocation).
//!
//! Extracted verbatim from the former inline `#[cfg(test)] mod tests` in
//! `guards.rs`; every assertion, fixture, and helper is unchanged. Declared
//! from `guards.rs` as `#[path = "guards_tests.rs"] mod guards_tests;`, so
//! `super` still resolves to `guards` exactly as the inline module did.

use super::*;

#[test]
fn validate_name_rejects_bad() {
    assert!(validate_name("  ").is_err());
    assert!(validate_name(&"x".repeat(25)).is_err());
    assert_eq!(validate_name("  Ash ").as_deref(), Ok("Ash"));
}

/// #27c: allowlist (letters/numbers/spaces on the NFC form) rejects the
/// spoofing classes the old control-char blocklist missed.
/// Kills: an impl that only rejects `char::is_control` (bidi overrides and
/// zero-width chars are Cf, NOT control — they passed the old check).
#[test]
fn validate_name_rejects_spoofing_characters() {
    // bidi override (RLO) — display-order spoof
    assert!(validate_name("Ash\u{202E}hsA").is_err());
    // bidi isolate
    assert!(validate_name("Ash\u{2066}x").is_err());
    // zero-width space / zero-width joiner — invisible-name impersonation
    assert!(validate_name("A\u{200B}sh").is_err());
    assert!(validate_name("A\u{200D}sh").is_err());
    // punctuation is outside the letters/numbers/spaces allowlist
    assert!(validate_name("Ash_K").is_err());
    // interior spaces stay allowed
    assert_eq!(validate_name("Ash Ketchum").as_deref(), Ok("Ash Ketchum"));
}

/// #27c: NFC — decomposed input canonicalizes to the composed spelling, so
/// two visually-identical names cannot coexist as distinct byte strings.
/// Kills: an impl that skips normalization (decomposed `e``\u{301}` would
/// either be stored raw or rejected, breaking the equality below).
#[test]
fn validate_name_nfc_normalizes() {
    let decomposed = "Pok\u{0065}\u{0301}mon"; // e + COMBINING ACUTE ACCENT
    let composed = "Pok\u{00E9}mon"; // precomposed é
    assert_eq!(validate_name(decomposed).as_deref(), Ok(composed));
    assert_eq!(validate_name(composed).as_deref(), Ok(composed));
    // non-Latin letters remain allowed (is_alphanumeric is Unicode-aware)
    assert!(validate_name("\u{30B5}\u{30C8}\u{30B7}").is_ok()); // katakana
}

/// The party-slot sentinel does not collide with any valid slot.
#[test]
fn party_slot_sentinel_outside_valid_range() {
    for slot in 0..MAX_PARTY_SIZE {
        assert_ne!(
            slot, PARTY_SLOT_NONE,
            "sentinel collides with valid slot {slot}"
        );
    }
}

/// check_party_size(0) must be Err — an empty party is
/// invalid; a tactical start (`start_wild_tactical` / `start_pvp_tactical`) with zero
/// monsters must be rejected.
/// Kills: an impl that uses `n > MAX_PARTY_SIZE` only (misses the lower
/// bound; `1..=MAX_PARTY_SIZE` is the valid range).
#[test]
fn party_size_cap_rejects_empty() {
    assert!(
        check_party_size(0).is_err(),
        "check_party_size(0) must be Err (empty party is not valid; range is 1..=MAX_PARTY_SIZE)"
    );
}

/// check_party_size(1) must be Ok — minimum valid party.
/// Kills: an impl that rejects any n < 2 (fencepost).
#[test]
fn party_size_cap_accepts_minimum() {
    assert!(
        check_party_size(1).is_ok(),
        "check_party_size(1) must be Ok (minimum valid party of 1)"
    );
}

/// check_party_size(MAX_PARTY_SIZE) must be Ok — the
/// maximum is inclusive.
/// Kills: an impl that uses `>= MAX_PARTY_SIZE` instead of `> MAX_PARTY_SIZE`
/// (off-by-one that rejects a full but legal party of 6).
#[test]
fn party_size_cap_accepts_max() {
    assert!(
        check_party_size(MAX_PARTY_SIZE as usize).is_ok(),
        "check_party_size(MAX_PARTY_SIZE) must be Ok (max is inclusive, not exclusive)"
    );
}

/// check_party_size(MAX_PARTY_SIZE + 1) must be Err —
/// one over the cap is rejected.
/// Kills: a clamp-not-reject impl that silently truncates to 6 and returns Ok.
#[test]
fn party_size_cap_rejects_oversized() {
    assert!(
        check_party_size(MAX_PARTY_SIZE as usize + 1).is_err(),
        "check_party_size(MAX_PARTY_SIZE + 1) must be Err (oversized party must be rejected, not clamped)"
    );
}

/// check_party_size(100) must be Err — far over the cap.
/// Kills: an impl that only rejects n exactly equal to MAX_PARTY_SIZE+1
/// rather than all n > MAX_PARTY_SIZE.
#[test]
fn party_size_cap_rejects_large() {
    assert!(
        check_party_size(100).is_err(),
        "check_party_size(100) must be Err (any n > MAX_PARTY_SIZE is rejected)"
    );
}

/// equal lengths must be Ok — the normal post-battle path.
/// Kills: an impl that always returns Err.
#[test]
fn team_coupling_accepts_equal_lengths() {
    assert!(
        check_team_coupling(3, 3).is_ok(),
        "check_team_coupling(3, 3) must be Ok (lengths match)"
    );
}

/// (1, 1) must be Ok — minimal valid single-monster battle.
/// Kills: a "both >= 3" mutation that only accepts larger counts, and an
/// impl that has an off-by-one requiring lengths > 1.
#[test]
fn team_coupling_accepts_minimal_valid() {
    assert!(
        check_team_coupling(1, 1).is_ok(),
        "check_team_coupling(1, 1) must be Ok (single monster on each side)"
    );
}

/// (6, 6) must be Ok — full party, all coupled.
/// Kills: an impl that only accepts small counts.
#[test]
fn team_coupling_accepts_max_party_equal() {
    assert!(
        check_team_coupling(6, 6).is_ok(),
        "check_team_coupling(6, 6) must be Ok (full party with matching ids)"
    );
}

/// team_len > ids_len must be Err — the team has MORE
/// monsters than recorded ids, so indexed access would panic.
/// Kills: an impl that only checks the other direction, or uses unchecked
///        indexing (team[i] where i >= ids.len() would panic).
#[test]
fn team_coupling_rejects_length_mismatch_team_longer() {
    assert!(
        check_team_coupling(3, 2).is_err(),
        "check_team_coupling(3, 2) must be Err (team has 3 members but only 2 ids — panic path)"
    );
}

/// team_len < ids_len must be Err — the ids list has MORE
/// entries than actual team members, indicating a consistency bug.
/// Kills: an impl that silently ignores trailing ids (wrong; an invariant
///        violation must surface as an Err, not a silent truncation).
#[test]
fn team_coupling_rejects_length_mismatch_ids_longer() {
    assert!(
        check_team_coupling(0, 1).is_err(),
        "check_team_coupling(0, 1) must be Err (0 team members but 1 id — invariant violation)"
    );
}

/// slot 0 is a valid party position; must be Ok.
/// Kills: an impl that rejects slot 0 (confuses the first slot with empty).
#[test]
fn check_monster_in_party_accepts_first_slot() {
    assert!(
        check_monster_in_party(0).is_ok(),
        "check_monster_in_party(0) must be Ok (slot 0 is a valid party position)"
    );
}

/// the last valid party slot (MAX_PARTY_SIZE - 1)
/// must be Ok.
/// Kills: an impl that rejects any slot >= MAX_PARTY_SIZE - 1.
#[test]
fn check_monster_in_party_accepts_last_valid_slot() {
    assert!(
        check_monster_in_party(MAX_PARTY_SIZE - 1).is_ok(),
        "check_monster_in_party(MAX_PARTY_SIZE - 1) must be Ok (last valid party slot)"
    );
}

/// PARTY_SLOT_NONE (255) signals a boxed monster
/// and must be Err — the PvP tactical start (`start_pvp_tactical`) must reject boxed monsters.
/// Kills: an impl that accepts all u8 values including the sentinel; an
///        impl that only rejects values > MAX_PARTY_SIZE (missing the exact
///        sentinel check); an impl that returns Ok(()) unconditionally.
#[test]
fn check_monster_in_party_rejects_party_slot_none() {
    assert!(
        check_monster_in_party(PARTY_SLOT_NONE).is_err(),
        "check_monster_in_party(PARTY_SLOT_NONE) must be Err (255 = boxed; must be rejected)"
    );
}

// ---------------------------------------------------------------------------
// `reject_if_in_battle` guard
//
// The function under test (must be added to guards.rs):
//   pub(crate) fn reject_if_in_battle(
//       battles: impl Iterator<Item = &Battle>,
//       monster_id: u64,
//   ) -> Result<(), String>
//
// WHEN `evolve` or `fuse` is called for a monster that is part
// of an ongoing battle THE SYSTEM SHALL reject with Err("monster is in an
// ongoing battle"). A completed battle (outcome != Ongoing) must NOT block.
//
// PROOF-OF-TEETH per test:
//   - test_reject_if_in_battle_accepts_when_no_battle: kills "always Err" impl.
//   - test_reject_if_in_battle_rejects_when_in_ongoing: kills "always Ok" impl /
//     impl that ignores the BattleOutcome check.
//   - test_reject_if_in_battle_accepts_when_battle_won: kills an impl that
//     rejects based solely on battle existence without checking the outcome.
// ---------------------------------------------------------------------------

use crate::schema::Battle;
use game_core::{BattleOutcome, BattleSide, BattleState};

/// Build a minimal `Battle` row with the given outcome and `party_monster_ids`.
fn make_test_battle(battle_id: u64, outcome: BattleOutcome, party_monster_ids: Vec<u64>) -> Battle {
    let dummy = game_core::BattleMonster {
        species_id: 1,
        affinity: game_core::Affinity::Fire,
        level: 10,
        current_hp: 50,
        max_hp: 50,
        stats: game_core::StatBlock {
            hp: 50,
            attack: 40,
            defense: 40,
            speed: 40,
            sp_attack: 40,
            sp_defense: 40,
        },
        known_skill_ids: vec![],
        status: None,
    };
    Battle {
        battle_id,
        player_identity: spacetimedb::Identity::from_byte_array([1u8; 32]),
        opponent_identity: spacetimedb::Identity::from_byte_array([0u8; 32]),
        state: BattleState {
            side_a: BattleSide {
                active: 0,
                team: vec![dummy.clone()],
            },
            side_b: BattleSide {
                active: 0,
                team: vec![dummy],
            },
            outcome,
            turn_number: 1,
            weather: None,
        },
        party_monster_ids,
        opponent_monster_ids: vec![],
        created_at_ms: 0,
    }
}

/// monster not in any battle → Ok (the guard must not reject).
/// PROOF-OF-TEETH: kills an impl that always returns Err (vacuous always-reject).
/// Without a correct happy-path test, an implementer could satisfy
/// `test_reject_if_in_battle_rejects_when_in_ongoing` with `return Err(...)` unconditionally.
#[test]
fn test_reject_if_in_battle_accepts_when_no_battle() {
    // No battles in the iterator — the monster is free.
    let battles: Vec<Battle> = vec![];
    let monster_id = 42u64;

    let result = reject_if_in_battle(battles.iter(), monster_id);

    assert!(
        result.is_ok(),
        "TEETH: monster not in any battle must return Ok; \
         kills: an always-Err impl that would block every evolve/fuse call; \
         got Err: {:?}",
        result.err()
    );
}

/// monster is in a battle with outcome=Ongoing → Err containing
/// "monster is in an ongoing battle".
/// PROOF-OF-TEETH: kills an impl that returns Ok unconditionally (missing the guard).
#[test]
fn test_reject_if_in_battle_rejects_when_in_ongoing() {
    let monster_id = 42u64;
    // Battle is ONGOING and includes monster 42 in its party.
    let battles = [make_test_battle(
        1,
        BattleOutcome::Ongoing,
        vec![monster_id],
    )];

    let result = reject_if_in_battle(battles.iter(), monster_id);

    assert!(
        result.is_err(),
        "TEETH: monster in an ongoing battle must return Err; \
         kills: an always-Ok impl (missing the reject_if_in_battle guard entirely); \
         this is the load-bearing safety check that prevents evolving/fusing an \
         escrowed monster mid-combat"
    );
    let msg = result.unwrap_err();
    assert!(
        msg.contains("ongoing battle"),
        "error message must contain \"ongoing battle\"; got: {:?}",
        msg
    );
}

/// monster is in a battle with outcome=SideAWins (battle is over) → Ok.
/// PROOF-OF-TEETH: kills an impl that rejects any monster present in ANY battle row,
/// without checking whether the battle is still ongoing. A completed battle must
/// never block evolution.
#[test]
fn test_reject_if_in_battle_accepts_when_battle_won() {
    let monster_id = 42u64;
    // Battle references monster 42 in its party BUT outcome is SideAWins (completed).
    let battles = [make_test_battle(
        1,
        BattleOutcome::SideAWins,
        vec![monster_id],
    )];

    let result = reject_if_in_battle(battles.iter(), monster_id);

    assert!(
        result.is_ok(),
        "TEETH: monster in a COMPLETED battle (SideAWins) must return Ok; \
         kills: an impl that rejects based solely on battle-row existence without \
         checking outcome (would permanently lock the monster after its first battle); \
         got Err: {:?}",
        result.err()
    );
}

/// validate_name accepts a string of exactly MAX_NAME_LEN characters.
/// `>` with `>=` in `name.chars().count() > MAX_NAME_LEN`,
/// which would incorrectly reject a name of exactly MAX_NAME_LEN length.
/// The spec: names UP TO MAX_NAME_LEN characters are valid (> is the correct operator).
#[test]
fn validate_name_accepts_exactly_max_name_len_chars() {
    // MAX_NAME_LEN = 24. A 24-char name is within the limit (> not >=).
    let name = "a".repeat(MAX_NAME_LEN);
    assert!(
        validate_name(&name).is_ok(),
        "validate_name({MAX_NAME_LEN}-char string) must be Ok; \
         the length check uses `> MAX_NAME_LEN` (strictly greater than), \
         so exactly MAX_NAME_LEN chars is allowed. \
         Mutant replaces `>` with `>=`, making this return Err (off-by-one rejection). \
         Got Err: {:?}",
        validate_name(&name).err()
    );
    // Verify the one-over boundary is still Err (regression guard).
    let too_long = "a".repeat(MAX_NAME_LEN + 1);
    assert!(
        validate_name(&too_long).is_err(),
        "validate_name({}-char string) must be Err (one over MAX_NAME_LEN)",
        MAX_NAME_LEN + 1
    );
}

// ===========================================================================
// is_ranked_pvp unit tests
//
// `is_ranked_pvp(&Battle) -> bool` is defined as:
//   player_identity != opponent_identity && opponent_identity != WILD_IDENTITY
//
// Home: guards.rs (the battle-authz guard family SSOT — require_owner lives here).
//
// Three cases:
//   1. Distinct players, non-wild opponent → true  (ranked PvP battle)
//   2. Self-battle (player == opponent)    → false (practice/friendly battle)
//   3. Wild battle (opponent == WILD)      → false (PvE wild encounter)
//
// ===========================================================================

/// Build a minimal Battle fixture for is_ranked_pvp tests.
/// Reuses the `make_test_battle` constructor already in this module and
/// injects custom player_identity / opponent_identity.
fn make_pvp_test_battle(
    player_identity: spacetimedb::Identity,
    opponent_identity: spacetimedb::Identity,
) -> Battle {
    // Reuse the existing helper with an Ongoing outcome and empty party.
    let mut b = make_test_battle(999, game_core::BattleOutcome::Ongoing, vec![]);
    b.player_identity = player_identity;
    b.opponent_identity = opponent_identity;
    b
}

/// distinct non-wild players → is_ranked_pvp returns true.
///
/// This is the core ranked-PvP classification: two different real players.
///
/// Kills: an impl that always returns false (missing the feature), or one that
/// uses `==` instead of `!=` (inverts both conditions), or one that only checks
/// one of the two conditions.
#[test]
fn m17a_is_ranked_pvp_distinct_players_non_wild_is_true() {
    let player = spacetimedb::Identity::from_byte_array([1u8; 32]);
    // Opponent: different from player AND different from WILD (all-zeros).
    let opponent = spacetimedb::Identity::from_byte_array([2u8; 32]);

    let battle = make_pvp_test_battle(player, opponent);

    assert!(
        is_ranked_pvp(&battle),
        "m17a-RL-6 FAIL: is_ranked_pvp must return true when player_identity ({:?}) \
         != opponent_identity ({:?}) AND opponent_identity != WILD_IDENTITY. \
         This is the ranked PvP classification (ADR-0119 D4). \
         Kills: always-false impl, inverted conditions, or single-condition check.",
        player,
        opponent
    );
}

/// self-battle (player == opponent) → is_ranked_pvp returns false.
///
/// Practice / sandbox battles use the caller's own identity as opponent.
/// They must never rate.
///
/// Kills: an impl that returns true for self-battles (would charge ratings for
/// practice grinding), or one that only checks the wild condition.
#[test]
fn m17a_is_ranked_pvp_self_battle_is_false() {
    let player = spacetimedb::Identity::from_byte_array([3u8; 32]);
    // opponent == player: practice/sandbox self-battle.
    let battle = make_pvp_test_battle(player, player);

    assert!(
        !is_ranked_pvp(&battle),
        "m17a-RL-6 FAIL: is_ranked_pvp must return false for a self-battle \
         (player_identity == opponent_identity — practice/sandbox). \
         Friendly battles must never rate (RL-6, ADR-0119 D4). \
         Kills: an impl that only checks opponent != WILD_IDENTITY and misses the \
         player == opponent short-circuit."
    );
}

/// wild battle (opponent == WILD_IDENTITY) → is_ranked_pvp returns false.
///
/// Wild encounters use the zero-byte sentinel as opponent_identity.
/// They must never rate.
///
/// Kills: an impl that returns true for wild battles (would charge ratings for
/// every wild encounter), or one that only checks player != opponent.
#[test]
fn m17a_is_ranked_pvp_wild_battle_is_false() {
    let player = spacetimedb::Identity::from_byte_array([4u8; 32]);
    // WILD_IDENTITY = all-zero bytes (crate constant).
    let wild = crate::WILD_IDENTITY;

    let battle = make_pvp_test_battle(player, wild);

    assert!(
        !is_ranked_pvp(&battle),
        "m17a-RL-6 FAIL: is_ranked_pvp must return false when opponent_identity is \
         WILD_IDENTITY (zero-byte sentinel for wild encounters, ADR-0045). \
         Wild battles must never rate (RL-6, ADR-0119 D4). \
         Kills: an impl that only checks player != opponent and misses the wild check."
    );
}

// ===========================================================================
// is_in_ongoing_battle_either_role unit tests
//
// `is_in_ongoing_battle_either_role(as_player, as_opponent) -> bool` is the
// PURE CORE of the both-role ongoing-battle guard.  The thin
// ctx wrapper `is_in_ongoing_battle(ctx, identity)` delegates to this core
// and is pinned by source-scan only (no branch logic to mutate).
//
// Signature under test (to be added to guards.rs):
//   pub(crate) fn is_in_ongoing_battle_either_role(
//       as_player:   impl Iterator<Item = impl std::borrow::Borrow<crate::schema::Battle>>,
//       as_opponent: impl Iterator<Item = impl std::borrow::Borrow<crate::schema::Battle>>,
//   ) -> bool
//
// Fixture discipline:
//   `make_test_battle`'s hardcoded `opponent_identity = [0u8;32]` IS WILD_IDENTITY.
//   The opponent-arm tests (`either_role_opponent_ongoing_true` and
//   `either_role_opponent_wild_sentinel_false`) therefore MUST NOT reuse that
//   helper unmodified for the battle carrying the non-WILD opponent: they call
//   `make_pvp_test_battle` with explicit
//   non-WILD identities.  Both opponent-arm tests also pass an EMPTY player-arm
//   iterator so the opponent arm is the ONLY possible signal source — a broken
//   opponent arm cannot be masked by a player-arm hit.
//
// Mutation bite mapping:
//   - Deleting the opponent arm from the core  →  flips `either_role_opponent_ongoing_true`
//     and `laundering_two_ongoing_rows` RED (unit gate bites).
//   - Deleting the `!= WILD_IDENTITY` clause   →  flips
//     `either_role_opponent_wild_sentinel_false` RED.
//   - Removing the call from any reducer.
// ===========================================================================

/// Empty / empty → false.
/// Kills: an always-true implementation.
#[test]
fn either_role_no_battle_false() {
    let result = is_in_ongoing_battle_either_role(
        std::iter::empty::<Battle>(),
        std::iter::empty::<Battle>(),
    );
    assert!(
        !result,
        "m17.5a FAIL: is_in_ongoing_battle_either_role(empty, empty) must be false; \
         kills: an always-true impl (would return true with no battles)"
    );
}

/// Player arm has one Ongoing battle → true.
/// The opponent arm is empty so only the player arm can produce the result.
/// Kills: an impl that drops the player arm (returns false unconditionally or
/// only checks the opponent arm).
#[test]
fn either_role_player_ongoing_true() {
    // make_test_battle uses player_identity=[1;32], opponent_identity=[0;32]=WILD.
    // The player arm receives this Ongoing row; the opponent arm is empty.
    let ongoing = make_test_battle(1, game_core::BattleOutcome::Ongoing, vec![]);
    let result =
        is_in_ongoing_battle_either_role(std::iter::once(ongoing), std::iter::empty::<Battle>());
    assert!(
        result,
        "m17.5a FAIL: player arm has Ongoing battle → must be true; \
         kills: dropped-player-arm impl (would return false)"
    );
}

/// EMPTY player arm + opponent arm has Ongoing with non-WILD opponent → true.
/// This is the core bite: the opponent arm is the ONLY possible source of the result.
/// A broken opponent arm (arm dropped) cannot be masked by the player arm (empty here).
/// Non-WILD opponent: player=[1;32], opponent=[2;32].
/// Kills: an impl that drops the opponent arm entirely.
#[test]
fn either_role_opponent_ongoing_true() {
    // Fixture: real side-A identity [1;32], real side-B identity [2;32] (non-WILD).
    // player_identity=[1;32] means the PLAYER-ROLE (side A) is [1;32].
    // We supply this as the opponent-arm battle with opponent_identity=[2;32].
    // We want to test: identity [2;32] is the *opponent* → they appear only in
    // the opponent arm. So the battle has player_identity=[1;32] and
    // opponent_identity=[2;32]; the caller querying for [2;32] gets this row
    // ONLY from the opponent arm.
    let player_id = spacetimedb::Identity::from_byte_array([1u8; 32]);
    let opponent_id = spacetimedb::Identity::from_byte_array([2u8; 32]);
    // make_pvp_test_battle creates an Ongoing battle with the given player/opponent.
    let pvp_battle = make_pvp_test_battle(player_id, opponent_id);

    // CRITICAL: player arm is EMPTY — the opponent arm is the only signal source.
    let result =
        is_in_ongoing_battle_either_role(std::iter::empty::<Battle>(), std::iter::once(pvp_battle));
    assert!(
        result,
        "m17.5a FAIL: empty player arm + opponent arm has Ongoing(non-WILD) → must be true; \
         kills: impl that drops the opponent arm (the ADR-0122 core gap)"
    );
}

/// EMPTY player arm + opponent arm row has opponent_identity == WILD_IDENTITY → false.
/// The WILD_IDENTITY refinement MUST be preserved: a wild/practice battle's sentinel
/// opponent must NOT match a caller who merely happens to be querying the opponent arm.
/// Note: the wild battle's REAL side-A owner is still caught by the player arm (separate arm),
/// but here the player arm is empty and the opponent-arm row has opponent == WILD_IDENTITY.
/// Kills: an impl that drops the `!= WILD_IDENTITY` refinement (would return true).
#[test]
fn either_role_opponent_wild_sentinel_false() {
    // A battle whose opponent_identity IS WILD_IDENTITY — using make_test_battle's
    // built-in [0;32] opponent (which IS WILD_IDENTITY).
    let wild_battle = make_test_battle(1, game_core::BattleOutcome::Ongoing, vec![]);
    // Verify the fixture's opponent IS WILD_IDENTITY (documents intent and guards regression).
    assert_eq!(
        wild_battle.opponent_identity,
        crate::WILD_IDENTITY,
        "fixture invariant: make_test_battle's opponent_identity must be WILD_IDENTITY ([0;32])"
    );

    // CRITICAL: player arm is EMPTY — only the opponent arm supplies rows.
    let result = is_in_ongoing_battle_either_role(
        std::iter::empty::<Battle>(),
        std::iter::once(wild_battle),
    );
    assert!(
        !result,
        "m17.5a FAIL: empty player arm + opponent-arm row with opponent==WILD_IDENTITY → must be false; \
         the WILD_IDENTITY refinement (ADR-0122 D1) must be preserved so wild battles \
         do not spuriously match a caller via the opponent arm. \
         Kills: impl that drops the != WILD_IDENTITY clause (would return true)"
    );
}

/// Both arms non-Ongoing → false.
/// Battle exists in both arms but it is completed (SideAWins) — must not block.
/// Kills: an impl that checks row presence without checking the outcome (would return true).
#[test]
fn either_role_won_battle_false() {
    let player_id = spacetimedb::Identity::from_byte_array([1u8; 32]);
    let opponent_id = spacetimedb::Identity::from_byte_array([2u8; 32]);
    // Completed battle (SideAWins) — not Ongoing.
    let mut won_battle = make_pvp_test_battle(player_id, opponent_id);
    won_battle.state.outcome = game_core::BattleOutcome::SideAWins;

    let result = is_in_ongoing_battle_either_role(
        std::iter::once(won_battle.clone()),
        std::iter::once(won_battle),
    );
    assert!(
        !result,
        "m17.5a FAIL: both arms have a completed (SideAWins) battle → must be false; \
         kills: impl that checks battle presence without checking outcome (would return true)"
    );
}

/// Caller is BOTH player_identity AND opponent_identity of one Ongoing
/// self/practice battle (same row in both iterators) → true.
///
/// Documentation fixture: BOTH arms fire here because caller != WILD_IDENTITY.
/// This is the practice/self-battle shape.
/// No unique mutant claim: row 2 (`either_role_player_ongoing_true`) already kills
/// the dropped-player-arm mutant; this test documents the short-circuit behavior.
#[test]
fn either_role_practice_self_both_arms() {
    // Self-battle: player_identity == opponent_identity == [3;32] (non-WILD).
    let self_id = spacetimedb::Identity::from_byte_array([3u8; 32]);
    let self_battle = make_pvp_test_battle(self_id, self_id);

    // Both arms receive this same Ongoing self-battle row.
    // The player arm fires (Ongoing) and short-circuits via `||`; the opponent
    // arm is NOT evaluated for this fixture.  Documents: a practice self-battle
    // is caught by the player arm alone; the opponent arm need not fire.
    let result = is_in_ongoing_battle_either_role(
        std::iter::once(self_battle.clone()),
        std::iter::once(self_battle),
    );
    assert!(
        result,
        "m17.5a FAIL: self/practice Ongoing battle in both arms → must be true; \
         documents: both arms fire because the caller's identity is not WILD_IDENTITY; \
         no unique mutant claim (either_role_player_ongoing_true kills that mutant)"
    );
}

/// Laundering exploit closed — two scenarios:
///
/// SCENARIO A (two_row_both_arms): caller is side-A of an Ongoing wild battle
/// (player arm) AND side-B (opponent, non-WILD) of a distinct Ongoing PvP battle
/// (opponent arm) → true.  This is the laundering precondition: before the fix,
/// the side-B PvP check was missing, so the wild battle's guard only checked the
/// player arm.
///
/// SCENARIO B (pvp_row_only): empty player arm, opponent arm has only the PvP
/// row → true.  This is the exploit's core: the accepting player (side-B) can
/// open a second battle because the player-only guard misses them.  The opponent
/// arm alone is sufficient to block this.
///
/// Kills: (an impl that only checks the player arm would
/// return false for scenario B, failing this test).
#[test]
fn laundering_two_ongoing_rows() {
    // pvp_side_a=[4;32] is side-A of the PvP battle (player_identity).
    // subject=[5;32] is the subject under test: they are side-B (opponent_identity)
    // of the PvP battle, and also side-A (player_identity) of their own wild battle.
    let pvp_side_a = spacetimedb::Identity::from_byte_array([4u8; 32]);
    let subject = spacetimedb::Identity::from_byte_array([5u8; 32]);

    // Wild battle: subject [5;32] is player_identity (side A of their own wild battle).
    // Use make_pvp_test_battle with WILD_IDENTITY as opponent.
    let wild_battle = make_pvp_test_battle(subject, crate::WILD_IDENTITY);
    // PvP battle: subject=[5;32] is opponent_identity (side B); pvp_side_a is side-A.
    let pvp_battle = make_pvp_test_battle(pvp_side_a, subject);

    // SCENARIO A: two rows, one per arm.
    // Player arm: wild_battle (subject as player_identity — their own wild battle).
    // Opponent arm: pvp_battle (subject as opponent_identity — their PvP side-B slot).
    // Kills: an impl missing BOTH arms; scenario B (empty player arm) independently
    // kills the dropped-opponent-arm mutant, and either_role_player_ongoing_true kills
    // the dropped-player-arm mutant — scenario A's contribution is documenting the
    // combined two-row laundering precondition.
    let result_a = is_in_ongoing_battle_either_role(
        std::iter::once(wild_battle),
        std::iter::once(pvp_battle.clone()),
    );
    assert!(
        result_a,
        "m17.5a FAIL (scenario A): subject as side-A wild + side-B PvP in respective arms → must be true; \
         kills: any impl that misses BOTH arms simultaneously"
    );

    // SCENARIO B: empty player arm, only the PvP row in the opponent arm.
    // This is the exploit's core: the accepting player (subject) appears ONLY as
    // opponent_identity — the pre-fix player-only guard missed them entirely.
    // Kills: an impl that only checks the player arm (dropped-opponent-arm mutant).
    let result_b =
        is_in_ongoing_battle_either_role(std::iter::empty::<Battle>(), std::iter::once(pvp_battle));
    assert!(
        result_b,
        "m17.5a FAIL (scenario B — the exploit precondition executed): \
         empty player arm + PvP row in opponent arm (subject as side-B, non-WILD) → must be true; \
         kills: an impl that only checks the player arm (the pre-fix behavior — would return false \
         because the player arm is empty, missing the PvP side-B slot entirely)"
    );
}

// ---------------------------------------------------------------------------
// Comment- AND string-stripping helper — a LOCAL copy on purpose.
//
// Byte-identical to the copy in `movement_tests.rs`.
//
// Removed bytes are replaced with spaces so byte offsets are preserved (the
// squash step drops them again anyway).
//
// STRING LITERALS ARE BLANKED TOO, for the reason documented at length in
// `movement_tests.rs`. Here it matters for the opposite polarity — this file's
// fence asserts an ABSENCE (`authorize_move` contains no battle guard), so
// blanking literals removes false ALARMS (a log message naming the predicate)
// while leaving every executable call visible. The two files must agree on what
// "the source says" or one could be green while the other is red about the same
// bytes.
//
// Handled in one sequential pass: block comments, line comments, `"…"` (with
// `\` escapes), `b"…"`, raw strings `r"…"` / `r#"…"#` / `r##"…"##` and their `br`
// forms, and char / byte-char literals (consumed ATOMICALLY
// a char literal holding a double quote would
// otherwise open a phantom string and blank the rest of the file, which is also
// why `DQUOTE` below is a number). `assert_stripper_preconditions` fails loudly
// on the two constructs this does NOT handle.
// ---------------------------------------------------------------------------

/// The ASCII double-quote byte, spelled as a NUMBER on purpose.
///
/// Writing the obvious byte-char literal would put a bare, unpaired double-quote
/// CHARACTER into this file's source. Every double-quote in this file is now
/// part of a balanced Rust string literal; keep it that way.
const DQUOTE: u8 = 0x22;

// ===========================================================================
// `json_escape` at the `log_reject` choke point
//
// ===========================================================================

use proptest::prelude::*;

/// The ASCII backslash byte, spelled as a NUMBER for the same reason `DQUOTE`
/// above is: this file must contain no bare delimiter characters that a
/// text-level stripper could mis-lex.
const BACKSLASH: u8 = 0x5C;

/// The ASCII backslash as a one-character `String`.
fn backslash() -> String {
    char::from(BACKSLASH).to_string()
}

/// The ASCII double quote as a one-character `String`.
fn double_quote() -> String {
    char::from(DQUOTE).to_string()
}

/// The expected two-character short-form escape (backslash + `letter`).
fn short_escape(letter: &str) -> String {
    [backslash().as_str(), letter].concat()
}

/// The expected six-character escape (backslash + `u00` + two lowercase digits).
fn u_escape(hex: &str) -> String {
    [backslash().as_str(), "u00", hex].concat()
}

/// One table row: `json_escape(input)` must equal `expected`, exactly.
///
/// `label` names the row so a failure points at the case rather than at the
/// (deliberately unprintable) bytes; each row's mutant is named in the doc
/// comment of the test that drives it.
fn assert_escapes(label: &str, input: &str, expected: &str) {
    let got = json_escape(input);
    assert_eq!(
        got, expected,
        "TEETH (11r-g G-1/G-2, ADR-0170 D5) row `{label}`: json_escape({input:?}) \
         returned {got:?} but must return {expected:?}. `json_escape` is the choke \
         point that keeps `log_reject`'s hand-built JSON well-formed for adversarial \
         or parser-generated reason strings; a row that fails here means some log \
         line is emitted malformed and silently dropped by the log ingest. See this \
         test's doc comment for the specific wrong implementation the row kills."
    );
}

/// backslash and double quote are escaped, in ONE forward pass.
///
/// The rows and the wrong implementations they kill:
///   * `empty` / `plain` — kills an impl that mangles or truncates ordinary text
///     (e.g. one that returns `String::new()` unconditionally).
///   * `bs` (a lone backslash becomes two) — kills the classic escape-the-quote-
///     only impl, which leaves the backslash raw so the JSON reader treats the
///     NEXT character as an escape introducer.
///   * `dq` (a lone double quote becomes backslash + quote) — kills an impl that
///     only escapes backslashes, and kills the QUOTE-FIRST sequential
///     `s.replace(quote, ..).replace(backslash, ..)` impl outright: its second
///     pass doubles the backslash its first pass just inserted, leaving a RAW
///     quote that terminates the JSON string early.
///   * `bs_then_dq` — Input is a
///     backslash immediately followed by a quote; the only correct output is
///     three backslashes then a quote. A quote-first sequential impl emits FOUR
///     backslashes then a quote (it re-escapes its own insertions), so a table
///     that only tested each character in isolation would miss it.
///   * `dq_then_bs`, `bs_bs`, `embedded`, `sentence` — the same adjacency
///     property in the other order, doubled, and in the middle of real text;
///     they kill an impl that special-cases only the first or last character.
#[test]
fn json_escape_escapes_backslash_and_quote_in_one_pass() {
    let b = backslash();
    let q = double_quote();

    let bb = [b.as_str(), b.as_str()].concat();
    let bbbb = [bb.as_str(), bb.as_str()].concat();
    let esc_q = [b.as_str(), q.as_str()].concat();
    let bs_then_dq = [b.as_str(), q.as_str()].concat();
    let bs_then_dq_out = [bb.as_str(), esc_q.as_str()].concat();
    let dq_then_bs = [q.as_str(), b.as_str()].concat();
    let dq_then_bs_out = [esc_q.as_str(), bb.as_str()].concat();
    let embedded = ["a", bs_then_dq.as_str(), "b"].concat();
    let embedded_out = ["a", bs_then_dq_out.as_str(), "b"].concat();
    let sentence = ["he said ", q.as_str(), "hi", q.as_str()].concat();
    let sentence_out = ["he said ", esc_q.as_str(), "hi", esc_q.as_str()].concat();

    assert_escapes("empty", "", "");
    assert_escapes("plain", "not owner", "not owner");
    assert_escapes("bs", &b, &bb);
    assert_escapes("dq", &q, &esc_q);
    assert_escapes("bs_then_dq", &bs_then_dq, &bs_then_dq_out);
    assert_escapes("dq_then_bs", &dq_then_bs, &dq_then_bs_out);
    assert_escapes("bs_bs", &bb, &bbbb);
    assert_escapes("embedded", &embedded, &embedded_out);
    assert_escapes("sentence", &sentence, &sentence_out);
}

/// the control-character boundary, and everything that must NOT change.
///
/// The rows and the wrong implementations they kill:
///   * 0x00, 0x08, 0x0B, 0x0C, 0x1F become six-character lowercase escapes.
///     These kill (a) an impl that emits only the three short forms and passes
///     every other control character through RAW — a raw NUL or VT inside a JSON
///     string is a hard parse error; (b) an impl that adds the JSON backspace
///     (0x08) and form-feed (0x0C) short forms
///     the contract is exactly three short forms and a
///     four-digit escape for everything else; (c) an impl that emits UPPERCASE
///     hex or fewer than four digits, both of which are invalid or ambiguous
///     JSON escapes.
///   * 0x09, 0x0A, 0x0D become the `t` / `n` / `r` short forms. These kill an
///     impl that four-digit-encodes ALL control characters (contract violation
///     in the other direction) and an impl that maps the wrong letter to the
///     wrong byte.
///   * 0x20 (space), 0x7F (DEL), U+00E9 and U+1F600 pass through unchanged.
///     0x20 kills an off-by-one `<= 0x20` boundary that would mangle every space
///     in every reason string. 0x7F kills an `is_ascii_control()`-based impl:
///     DEL *is* an ASCII control character but is NOT below 0x20, and it is
///     legal raw JSON. The two non-ASCII rows kill an over-eager impl that
///     escapes all non-ASCII — Rust `char` iteration cannot produce a lone
///     surrogate, so pass-through is valid JSON by construction,
///     and re-encoding would also mangle the astral-plane row.
#[test]
fn json_escape_control_char_boundary_table() {
    let cases = [
        (0x00u32, u_escape("00")),
        (0x08u32, u_escape("08")),
        (0x09u32, short_escape("t")),
        (0x0Au32, short_escape("n")),
        (0x0Bu32, u_escape("0b")),
        (0x0Cu32, u_escape("0c")),
        (0x0Du32, short_escape("r")),
        (0x1Fu32, u_escape("1f")),
        (0x20u32, " ".to_string()),
        (0x7Fu32, char::from(0x7Fu8).to_string()),
        (0x00E9u32, "\u{00E9}".to_string()),
        (0x1F600u32, "\u{1F600}".to_string()),
    ];

    for (codepoint, expected) in cases {
        let c = char::from_u32(codepoint).expect("G-2 table codepoint must be a valid char");
        let input = c.to_string();
        let label = format!("U+{codepoint:04X}");
        assert_escapes(&label, &input, &expected);
    }
}

/// Arbitrary `String`s, control characters included — the G-3(a) generator.
fn arb_any_string() -> impl Strategy<Value = String> {
    prop::collection::vec(any::<char>(), 0..24).prop_map(|v| v.into_iter().collect::<String>())
}

/// Arbitrary `String`s with every backslash, double quote and control character
/// REMOVED (filtered, never rejected — so the generator has no rejection budget
/// to exhaust) — the G-3(b) generator.
fn arb_plain_string() -> impl Strategy<Value = String> {
    prop::collection::vec(any::<char>(), 0..24).prop_map(|v| {
        v.into_iter()
            .filter(|c| u32::from(*c) >= 0x20)
            .filter(|c| *c != char::from(BACKSLASH) && *c != char::from(DQUOTE))
            .collect::<String>()
    })
}

proptest! {
    /// for ANY input, the output contains no raw character below 0x20.
    ///
    /// The whole-of-domain version of the G-2 table: the table names the eight
    /// interesting control bytes, this covers all thirty-two in every position
    /// and combination. Kills an impl that handles the control characters it was
    /// shown a test for and passes the rest through raw, and an impl whose
    /// control-character arm is unreachable because an earlier arm matched first.
    /// A raw control byte inside a JSON string is a hard parse error, so the log
    /// line is dropped.
    ///
    /// No hand-rolled JSON unescaper oracle: this is a one-directional structural
    /// property, so there is no second implementation to get wrong.
    #[test]
    fn json_escape_output_has_no_raw_control_chars(s in arb_any_string()) {
        let out = json_escape(&s);
        let offender = out.chars().find(|c| u32::from(*c) < 0x20);
        prop_assert!(
            offender.is_none(),
            "TEETH (11r-g G-3a, ADR-0170 D5): json_escape emitted a RAW control \
             character U+{:04X} for input {:?} (output {:?}). Every character below \
             0x20 must leave as an escape sequence; a raw one makes the surrounding \
             hand-built JSON log line unparseable and the line is dropped.",
            offender.map_or(0u32, u32::from),
            s,
            out
        );
    }

    /// text with no backslash, no double quote and no control
    /// character round-trips byte-identical.
    ///
    /// Kills an over-eager impl: one that escapes the JSON-optional forward
    /// slash, one that escapes all non-ASCII, one that escapes 0x7F, and one
    /// that normalises or re-orders anything. It is the exact complement of
    /// G-3(a): together they pin "escape precisely the characters that need
    /// escaping, and nothing else". Without this half, `json_escape` could
    /// satisfy G-3(a) by escaping every character in the input.
    #[test]
    fn json_escape_is_identity_on_plain_text(s in arb_plain_string()) {
        let out = json_escape(&s);
        prop_assert!(
            out == s,
            "TEETH (11r-g G-3b, ADR-0170 D5): json_escape changed input {:?} into \
             {:?}, but input containing no backslash, no double quote and no \
             character below 0x20 must pass through UNCHANGED. Escaping more than \
             the contract says corrupts every reason string a human has to read and \
             breaks the multi-byte scalar values the pass-through rule preserves.",
            s,
            out
        );
    }
}

// ===========================================================================
// the gameplay deletion gate: BEHAVIOURAL half.
//
// These two tests EXECUTE the pure decision seam rather than reading the
// source, so they close the residue every scan in the sibling block records:
// the scans prove the wrapper delegates and is called in the right places,
// these prove the thing being delegated to actually decides the right way and
// says something a client can act on.
//
// ===========================================================================

/// the pure gate is a total, two-row decision.
///
/// `deletion_gate` mirrors `pvp.rs`'s `ranked_account_gate`: a
/// ctx-free, I/O-free predicate-to-`Result` adapter, which is what makes it
/// exhaustively testable in-crate when reducer bodies are not.
///
/// WHAT EACH ROW KILLS:
///   * `false` -> `Ok` — kills the inverted branch (`if !rejected`), which
///     would refuse EVERY caller of all three gated reducers: a total outage
///     of trading and PvP challenges.
///   * `true` -> `Err` — kills the always-`Ok` stub, the shape a hollowed
///     implementation naturally lands on. Matched against the CONSTANT rather
///     than a re-typed literal: a test that re-types the reason cannot see a
///     reason that was reworded on one side only, and would silently start
///     asserting against text no client ever receives.
#[test]
fn m22s5_deletion_gate_truth_table() {
    assert_eq!(
        deletion_gate(false),
        Ok(()),
        "m22-s5 PRV1-9 FAIL (truth table, not-deleting row): an account that is NOT inside \
         the deletion gate must be admitted. An inverted branch here is not a subtle bug: \
         it refuses every caller of all three gated reducers — a total trading and \
         PvP-challenge outage — while every source scan in the sibling block stays green, \
         because the delegation text is byte-identical either way."
    );
    assert_eq!(
        deletion_gate(true),
        Err(REJECT_DELETION_GATED),
        "m22-s5 PRV1-9 FAIL (truth table, deleting row): an account inside the deletion \
         gate must be refused, with the module's single static reason. The `Err` half \
         kills the always-Ok stub a hollowed implementation lands on; comparing against \
         the CONSTANT (not a re-typed literal) is what keeps this test honest if the \
         reason is ever reworded — a re-typed copy would drift silently and start \
         asserting text no client ever receives."
    );
}

// rb76-compile-red-begin
/// the subject gate answers from the NAMED SUBJECT: it refuses the two
/// deletion-gated states, ADMITS the three others, and consults neither
/// `ctx.sender()` nor the table at large.
///
/// The shipped wrapper runs against real `account` rows through seven calls —
/// five subject states plus two sender-vs-subject controls — with the exact
/// verdict pinned in each. The three admitted states are the positive control,
/// and they are what make the two refused states mean anything.
///
/// SCOPE NOTE: this is the wrapper's own truth table, independent of any
/// consumer. The consumer-side matrix — the two live starts
/// (`tactics::start_wild_tactical`, and `tactics::start_pvp_tactical` for BOTH
/// of its subjects) driven through the same states — is
/// `tactics_tests::deletion_gate_on_the_live_starts_refuses_a_pending_or_terminal_subject_only_bt17_2`.
/// Keep the two separate: this fence holds even if a consumer is reshaped.
///
///   * A STRANGER'S MID-GRACE ROW IS SEEDED FIRST AND NEVER REMOVED. Without it
///     the table only ever holds the subject's row, so a TABLE-keyed gate —
///     refuse if ANYBODY is deleting — is observationally identical to a
///     subject-keyed one in every state. With it, the three admitted states are
///     reachable only by a gate that keys on the identity it was HANDED.
///   * THE SENDER'S OWN ROW IS DRIVEN INDEPENDENTLY OF THE SUBJECT'S, in both
///     directions. `ctx.sender()` under this host is the all-zero identity, and
///     on the real grass path it is the MODULE identity — never the walker. A
///     wrapper that quietly reads `ctx.sender()` instead of its parameter (the
///     single most plausible copy-paste from the caller-only sibling one screen
///     above it in the same file) would pass a matrix that only ever moves the
///     subject's row: the sender has no row, so it would admit everybody, and
///     the three admitted states would all be green for the wrong reason. The
///     sender-mid-grace-while-subject-Active row makes that wrapper REFUSE an
///     admitted state; the sender-Active-while-subject-mid-grace row makes it
///     ADMIT a refused one. One of the two fires whichever way the mistake is
///     spelled.
///
/// Rows are built with the shipped pure constructors only, so this test can
/// never assemble a state the module itself cannot; `terminal_account`
/// debug-asserts legality, which is why the illegal active-plus-marker shape is
/// not reachable here and is left to `accounts_tests`' truth table.
/// `seed` PUSHES rather than upserting, so each state removes the previous
/// row and asserts that exactly one row went — and because `remove` is
/// `Identity`-keyed, neither the stranger's row nor the sender's affects that
/// count.
///
/// WHY THIS IS SAFE TO EXECUTE AT ALL: the wrapper is READ-ONLY. Every write
/// syscall aborts the process under this host (uncatchable, so `#[should_panic]`
/// cannot be used), and this seam performs a single indexed point read.
///
/// kills:
///   - the dropped gate and any later deletion of it;
///   - INVERTED POLARITY, which no source scan in this slice can see: the
///     `Active` and no-row states would start returning the deletion reject.
///     Inverted, this gate refuses EVERY walker — a total outage of wild
///     encounters — while every text pin in this block stays byte-identical;
///   - A SENDER-KEYED READ (`ctx.sender()` in place of the parameter): the two
///     sender-driven controls above catch it in both spellings;
///   - A TABLE-WIDE OR ANY-ROW-PENDING FAKE: the three admitted states fail
///     while the stranger is mid-grace. (Written as a full-table iteration it
///     aborts the process on the unmodelled scan syscall instead — also a
///     failure, and a louder one.);
///   - a row-EXISTS-keyed fake (`is_some()` in place of the status test): the
///     `Active` state fails;
///   - a latched or memoised answer that never returns to admitting: the final
///     removed-row state fails;
///   - a gate keyed on the mid-grace status alone that ignores the terminal
///     marker: that row still passes today (the marker implies the status on a
///     legal row) — recorded honestly, it is a fail-closed regression fence, not
///     an independent kill.
#[test]
fn rb76_subject_gate_answers_from_the_named_subject() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let sender = ctx.sender();
    let subject = spacetimedb::Identity::from_byte_array([7u8; 32]);
    let stranger = spacetimedb::Identity::from_byte_array([9u8; 32]);

    let call = || crate::guards::require_subject_not_deleting(&ctx, subject);

    let admitted: Result<(), String> = Ok(());
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());

    let subject_active = crate::accounts::new_account_row(subject, String::new(), 0);
    let subject_pending = crate::accounts::requested_deletion(subject_active.clone(), 1);
    let subject_terminal = crate::accounts::terminal_account(subject_pending.clone(), 2);
    let sender_active = crate::accounts::new_account_row(sender, String::new(), 0);
    let sender_pending = crate::accounts::requested_deletion(sender_active.clone(), 1);

    // A mid-grace STRANGER, seeded once and never removed: the account table is
    // never empty of deleting rows, so an any-row-pending gate cannot masquerade
    // as a subject-keyed one in the three admitted states below.
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, String::new(), 0),
        1,
    ));

    // --- State 1: the subject has no account row (a guest) ------------------
    let got = call();
    assert_eq!(
        got,
        admitted,
        "rb-76 ADR-0246 D2 FAIL (admitted, no subject row): the subject gate returned \
         {got:?} for a subject with NO account row, while a STRANGER's row is mid-grace. A \
         walker who never authenticated is not inside the para-4.7 deletion gate and must be \
         admitted; a reject here means the gate answers from the TABLE rather than from the \
         row belonging to the identity it was handed. Indexes the generated code asked the \
         host for: {:?}",
        fx.requested_indexes()
    );

    // --- State 2: the subject's row is Active -------------------------------
    acct.seed(&subject_active);
    let got = call();
    assert_eq!(
        got, admitted,
        "rb-76 ADR-0246 D2 FAIL (admitted, Active subject): the subject gate returned \
         {got:?} for a subject whose account row is `Active` (a stranger's row is \
         mid-grace). This is the ordinary player walking through grass, and refusing them is \
         a TOTAL OUTAGE of wild encounters that every source pin in this slice would report \
         as correctly gated — the call text is byte-identical whichever way the decision \
         runs. It is also what a row-EXISTS-keyed fake produces, what an any-row-pending \
         table scan produces, and what an inverted branch produces."
    );

    // --- Control A: the SENDER is mid-grace while the subject is Active -----
    // `ctx.sender()` is the all-zero identity here and the MODULE identity on the
    // real grass path — never the walker. A wrapper that reads the context sender
    // instead of its parameter is the most plausible copy-paste from the
    // caller-only sibling one screen above it in `guards.rs`, and every state that
    // moves only the SUBJECT's row is blind to it.
    acct.seed(&sender_pending);
    let got = call();
    assert_eq!(
        got, admitted,
        "rb-76 ADR-0246 D2 FAIL (subject-keyed, sender mid-grace): the subject gate returned \
         {got:?} while the SUBJECT's row is `Active` and the CONTEXT SENDER's own row is \
         mid-grace. The gate must answer about the identity it was HANDED. This row is the \
         reason the wrapper takes a subject at all: on the scheduled grass path \
         `ctx.sender()` is the MODULE identity, so a sender-keyed read there asks about an \
         account no player owns — and would refuse, or admit, every walker in the zone \
         together. Nothing in the wrapper's signature can prevent that spelling; only this \
         row can see it."
    );
    assert_eq!(
        acct.remove(sender),
        1,
        "rb-76 fixture: exactly one mid-grace row was seeded for the CONTEXT SENDER and must \
         be removed before the refused states below — `seed` appends rather than upserting, \
         so a miscount would leave two rows for one identity and the unique-index lookup \
         would assert instead of answering. `remove` is Identity-keyed, so the stranger's \
         and the subject's rows are deliberately untouched and must never be counted here."
    );

    // --- State 3: the subject is mid-grace ----------------------------------
    assert_eq!(
        acct.remove(subject),
        1,
        "rb-76 fixture: exactly one `Active` row was seeded for the SUBJECT and must be \
         removed before the mid-grace row is pushed (`seed` appends, it never upserts)."
    );
    acct.seed(&subject_pending);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-76 ADR-0246 D2 FAIL (refused, subject mid-grace): the subject gate returned \
         {got:?} for a subject whose account is inside the deletion grace window; it must \
         return the module's single static deletion reject. THIS IS THE CRITERION: a \
         mid-grace walker must not open a new wild-battle commitment, because the para-4.4 \
         cascade would then have to boot a live battle it never created. The expected value \
         is compared against the CONSTANT, never a re-typed literal, so a reworded reason \
         cannot drift silently into text no client ever receives."
    );

    // --- Control B: the SENDER is Active while the subject is mid-grace -----
    // The mirror image of control A: a sender-keyed read now ADMITS a state that
    // must be refused.
    acct.seed(&sender_active);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-76 ADR-0246 D2 FAIL (subject-keyed, sender Active): the subject gate returned \
         {got:?} while the SUBJECT is mid-grace and the CONTEXT SENDER's own row is \
         `Active`. This is the mirror of the control above and it is the sharper half: a \
         sender-keyed read ADMITS the state that must be refused, so the feature looks \
         present in review, passes every source pin, and gates nothing at all on the path it \
         was written for."
    );
    assert_eq!(
        acct.remove(sender),
        1,
        "rb-76 fixture: exactly one `Active` row was seeded for the CONTEXT SENDER and must \
         be removable; the stranger's and the subject's rows stay."
    );

    // --- State 4: the subject carries the terminal marker -------------------
    assert_eq!(
        acct.remove(subject),
        1,
        "rb-76 fixture: exactly one mid-grace row was seeded for the SUBJECT and must be \
         removed before the terminal row is pushed."
    );
    acct.seed(&subject_terminal);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-76 ADR-0246 D2 FAIL (refused, subject terminal): the subject gate returned \
         {got:?} for a subject whose account carries the M22 terminal marker. An \
         already-erased account must never open a new commitment: its game data is gone, so \
         the encounter would be opened against rows the cascade has already deleted. The \
         pure decision is an explicit disjunction precisely so this state is fail-closed \
         even on the illegal active-plus-marker shape."
    );

    // --- State 5: the subject's row is gone again ---------------------------
    assert_eq!(
        acct.remove(subject),
        1,
        "rb-76 fixture: exactly one terminal row was seeded for the SUBJECT and must be \
         removable; the stranger's mid-grace row stays."
    );
    let got = call();
    assert_eq!(
        got, admitted,
        "rb-76 ADR-0246 D2 FAIL (admitted, subject row removed): the subject gate returned \
         {got:?} once the subject's account row was gone again (the stranger's mid-grace row \
         is still there). The verdict must track LIVE rows FOR THE NAMED SUBJECT: an answer \
         that latches on a row it has already seen — a memoised predicate, a cached \
         decision, a process-wide flag — would keep refusing this identity forever, and an \
         any-row-pending answer would refuse it because of somebody else. No state above can \
         distinguish either of those from a correct gate on its own."
    );
}
/// Seed the one `player` row `join_game`'s joined check needs.
///
/// A plain struct literal, the house pattern for `Player` (`rb46_seed_player`,
/// `rb80_seed_player`): unlike `Account` it has no pure constructor to route
/// through and carries no legal-state invariant. The handle is registered
/// against the SAME fixture the account handle comes from — rows live in the
/// host store, not in the handle.
fn rb128_seed_player(fx: &crate::native_host_tests::Fixture, me: spacetimedb::Identity) {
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
/// Seeded once per test and never removed, so the account table is never empty
/// of deleting rows. Without it a TABLE-keyed gate — refuse if ANYBODY is
/// deleting — is observationally identical to the caller-keyed one in all five
/// states. `remove` and `find` are `Identity`-keyed, so this row never disturbs
/// the per-state `remove(me) == 1` assertions.
fn rb128_seed_deleting_stranger(
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
) {
    let stranger = spacetimedb::Identity::from_byte_array([9u8; 32]);
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, String::new(), 0),
        1,
    ));
}

/// The per-state hook for the eleven reducers whose admitted path stops at a
/// READ: nothing was written in any state, so there is nothing to observe.
fn rb128_no_row_oracle(_refused: bool) {}

/// The five-state executed matrix, driven once per class-(iv) reducer so a
/// single dropped gate fails with a message naming which one.
///
/// States: no account row, `Active`, `PendingDeletion`,
/// `PendingDeletion` plus the terminal marker, row removed. A mid-grace
/// STRANGER is seeded once before state 1 and never removed. Rows are built
/// with the shipped pure constructors only, so this can never assemble a state
/// the module itself cannot. `seed` PUSHES rather than upserting, so each
/// transition removes the caller's previous row and asserts exactly one went.
///
/// `ordinary` is the reducer's own first-guard result in the admitted states,
/// pinned EXACTLY, never as any-error: otherwise a regression in that guard
/// (which returns a different error) would masquerade as a pass in all three
/// admitted states and the positive control would go quietly vacuous. The
/// refused states compare against the CONSTANT, never a re-typed literal.
///
/// `after` runs after every state's assertion, with `true` in the two refused
/// states. `dismiss_dialogue` uses it to OBSERVE the reject-before-any-write
/// claim through its registered table handle; every other reducer passes
/// `rb128_no_row_oracle`.
fn rb128_assert_refused_only_while_gated(
    what: &str,
    fx: &crate::native_host_tests::Fixture,
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
    me: spacetimedb::Identity,
    call: &dyn Fn() -> Result<(), String>,
    ordinary: Result<(), String>,
    after: &dyn Fn(bool),
) {
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());

    let active = crate::accounts::new_account_row(me, String::new(), 0);
    let pending = crate::accounts::requested_deletion(active.clone(), 1);
    let terminal = crate::accounts::terminal_account(pending.clone(), 2);

    rb128_seed_deleting_stranger(acct);

    // --- State 1: no account row for the caller (a guest) -------------------
    let got = call();
    assert_eq!(
        got,
        ordinary,
        "rb-128 E1 FAIL (state 1 of 5, ADMITTED: no account row): `{what}` returned {got:?} for \
         a caller with NO account row, while a STRANGER's row is mid-grace; it must return its \
         own first-guard result, pinned EXACTLY as {ordinary:?}. A deletion reject here is \
         either an INVERTED gate — a total outage of this reducer for every honest player — or \
         a TABLE-keyed fake that refuses because somebody ELSE is deleting. A different error \
         means the reducer's own guard chain moved under this pin; re-derive the positive \
         control from ADR-0273 D2 rather than loosening it. An `Ok` where the ordinary answer is \
         an `Err` is an early return ABOVE the gate — on this host the sender is the all-zero \
         wild identity, so a fixed-sender return fires here. Indexes the generated code asked \
         the host for: {:?}",
        fx.requested_indexes()
    );
    after(false);

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-128 E1 FAIL (state 2 of 5, ADMITTED: Active account): `{what}` returned {got:?} for a \
         caller whose account row is `Active` (a stranger's row is mid-grace); it must return \
         exactly {ordinary:?}. This is the ordinary player, and refusing them is a TOTAL OUTAGE \
         of `{what}` that every source pin in this crate would report as correctly gated — the \
         gate statement is byte-identical whichever way the decision runs. It is what an \
         inverted branch, a row-EXISTS-keyed fake and an any-row-pending table scan all produce."
    );
    after(false);

    // --- State 3: mid-grace (PendingDeletion) --------------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-128 fixture ({what}): exactly one `Active` account row was seeded for the CALLER and \
         must be removed before the mid-grace row is pushed — `seed` appends rather than \
         upserting, so a miscount would leave two rows for one identity and the unique-index \
         lookup would assert instead of answering. `remove` is Identity-keyed, so the stranger's \
         row is untouched and never counted here."
    );
    acct.seed(&pending);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-128 E1 FAIL (state 3 of 5, REFUSED: mid-grace): `{what}` returned {got:?} for a caller \
         whose account is `PendingDeletion`; it must return the module's single static deletion \
         reject, compared against the CONSTANT. THIS IS THE RED STATE AT HEAD: `{what}` sat in \
         the ADR-0258 class-(iv) KNOWN-GAP roster and no slice had gated it, so a mid-grace \
         account keeps writing rows the deletion cascade is about to erase and the reducer \
         answers with its ordinary first-guard result. AFTER THE FIX that same ordinary result \
         means the gate is missing, its verdict is discarded (`let _ =`, `.ok()`), it sits BELOW \
         the reducer's first guard (ADR-0273 D2 puts it first, above every lookup), or it is \
         compiled out of this build; the stamp-aware sibling wrapper admits this row too."
    );
    after(true);

    // --- State 4: terminal (PendingDeletion + the marker) -------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-128 fixture ({what}): exactly one `PendingDeletion` account row was seeded for the \
         CALLER and must be removed before the terminal row is pushed (`seed` appends, it never \
         upserts; the stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&terminal);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-128 E1 FAIL (state 4 of 5, REFUSED: terminal): `{what}` returned {got:?} for a caller \
         whose account carries the M22 terminal marker. An already-erased account has no rows \
         left — the cascade deleted them — so a write here recreates what the deletion just \
         removed. The pure decision is an explicit disjunction \
         (`accounts::should_reject_for_deletion`) precisely so this state is fail-closed even on \
         the illegal `Active`-plus-marker shape."
    );
    after(true);

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-128 fixture ({what}): exactly one terminal account row was seeded for the CALLER and \
         must be removable; the stranger's mid-grace row stays."
    );
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-128 E1 FAIL (state 5 of 5, ADMITTED: row removed): `{what}` returned {got:?} once the \
         caller's account row was gone again (the stranger's mid-grace row is still there); it \
         must return exactly {ordinary:?}. The verdict must track LIVE rows FOR THE CALLER: an \
         answer that latches on a row it has already seen — a memoised predicate, a cached \
         decision, a process-wide flag — keeps refusing this identity forever, and an \
         any-row-pending answer refuses it because of somebody else. No state above can tell \
         either of those from a correct gate on its own."
    );
    after(false);
}

/// `join_game` refuses a deletion-gated caller, admits
/// everybody else, and answers from the CALLER's own row.
///
/// Positive control: `already joined`. The caller's `player`
/// row is seeded FIRST on purpose: without it every admitted state runs past the
/// joined check into the `character` insert, and every write syscall ABORTS the
/// test process — a crash, not an assertion. The name argument must pass
/// `validate_name`, which sits above the joined check.
///
/// kills: a dropped or discarded gate, and BELOW the joined check (state 3
/// answers `already joined` either way) · M9 inverted polarity (states 1, 2 and 5)
/// · a table-keyed fake (the admitted states, while the stranger is mid-grace) ·
/// a latched answer (state 5).
#[test]
fn rb128_join_game_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    rb128_seed_player(&fx, me);

    let name = ["join_", "game"].concat();
    let call = || crate::movement::join_game(&ctx, "Tester".to_string());
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["already ", "joined"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `enqueue_move` refuses a deletion-gated caller and
/// admits everybody else.
///
/// Positive control: `not joined`, from `authorize_move`. No
/// `player` row is seeded, so the player index is unregistered and reads nothing;
/// reads two unregistered battle indexes and answers false. Nothing is written in
/// any state.
///
/// kills: M4 (the gate placed below `authorize_move` — state 3 answers
/// `not joined`) · a dropped or discarded gate · M9 · a table-keyed fake · a
/// latched answer. HONEST LIMIT: a gate placed between the battle lock and
/// `authorize_move`, or hoisted INTO `authorize_move` (M8), still refuses here
/// — clause (P) of `rb128_class_iv_reducers_open_with_the_deletion_gate` and the
/// `movement.rs` file total own those.
#[test]
fn rb128_enqueue_move_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["enqueue_", "move"].concat();
    let call = || crate::movement::enqueue_move(&ctx, game_core::MoveInput::Jump, 1);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["not ", "joined"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `evolve` refuses a deletion-gated caller and admits
/// everybody else.
///
/// Positive control: `monster not found`. The `u64`-keyed
/// `monster` index is unregistered, so the lookup yields nothing and no
/// `Monster` seed is needed.
///
/// kills: a dropped or discarded gate, or one placed below the monster lookup
/// (state 3 answers `monster not found`) · M14 (the stamp-aware sibling wrapper
/// with an old stamp admits the mid-grace row) · M9 · a table-keyed fake · a
/// latched answer. HONEST LIMIT: M3 (a test-only conditional attribute on the
/// gate statement) runs the gate in THIS build, so it passes here; clauses (P)
/// and (E) of the per-reducer source pin own it.
#[test]
fn rb128_evolve_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["evo", "lve"].concat();
    let call = || crate::evolution::evolve(&ctx, 1, 5);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `care` refuses a deletion-gated caller and admits
/// everybody else.
///
/// Positive control: `monster not found`, for the same
/// unregistered-index reason as `evolve`.
///
/// kills: M1 (the dropped `care` gate) · a discarded or below-lookup gate · M9 ·
/// a table-keyed fake · a latched answer.
#[test]
fn rb128_care_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["ca", "re"].concat();
    let call = || crate::raising::care(&ctx, 1);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `train` refuses a deletion-gated caller and admits
/// everybody else.
///
/// Positive control: `monster not found`, reached before
/// the food-item escrow read, the item lookup and the `consume_one` burn.
///
/// kills: a dropped, discarded or below-lookup gate on `train` (including the
/// M11 alias call, if its verdict is discarded) · M9 · a table-keyed fake · a
/// latched answer.
#[test]
fn rb128_train_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["tra", "in"].concat();
    let call = || crate::raising::train(&ctx, 1, 1);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `essence_train` refuses a deletion-gated caller and
/// admits everybody else.
///
/// Positive control: `monster not found`.
///
/// kills: a dropped, discarded or below-lookup gate on `essence_train` · M9 · a
/// table-keyed fake · a latched answer.
#[test]
fn rb128_essence_train_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["essence_", "train"].concat();
    let call = || crate::raising::essence_train(&ctx, 1, game_core::Affinity::Fire);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `consume_crystalized_essence` refuses a deletion-gated
/// caller and admits everybody else.
///
/// Positive control: `monster not found`, reached before the
/// item escrow read, the content-registry lookup and the `consume_one` burn.
///
/// kills: a dropped, discarded or below-lookup gate on
/// `consume_crystalized_essence` · M9 · a table-keyed fake · a latched answer.
#[test]
fn rb128_consume_crystalized_essence_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["consume_crystalized_", "essence"].concat();
    let call = || crate::raising::consume_crystalized_essence(&ctx, 1, 1);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `set_nickname` refuses a deletion-gated caller and
/// admits everybody else.
///
/// Positive control: `monster not found`. The nickname
/// argument is never reached in any state.
///
/// kills: M2 (a `let _ =` discard of the `set_nickname` gate — state 3 answers
/// `monster not found`) · a dropped or below-lookup gate · M9 · a table-keyed
/// fake · a latched answer.
#[test]
fn rb128_set_nickname_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["set_", "nickname"].concat();
    let call = || crate::monster_mgmt::set_nickname(&ctx, 1, "Rex".to_string());
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `set_party_slot` refuses a deletion-gated caller and
/// admits everybody else.
///
/// Positive control: `monster not found`.
///
/// kills: a dropped, discarded or below-lookup gate on `set_party_slot` · M6b (a
/// fixed-sender `return Ok(())` above the gate — on this host the sender IS the
/// all-zero wild identity, so state 1 answers `Ok`) · M9 · a table-keyed fake ·
/// a latched answer. HONEST LIMIT: M6a (an argument-keyed early return above the
/// gate on a slot value this test never sends) passes here; clause (P) owns it.
#[test]
fn rb128_set_party_slot_refuses_only_a_deletion_gated_caller() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();

    let name = ["set_party_", "slot"].concat();
    let call = || crate::monster_mgmt::set_party_slot(&ctx, 1, 0);
    rb128_assert_refused_only_while_gated(
        name.as_str(),
        &fx,
        &acct,
        me,
        &call,
        Err(["monster not ", "found"].concat()),
        &rb128_no_row_oracle,
    );
}

/// `dismiss_dialogue` refuses a deletion-gated caller
/// BEFORE its delete, admits everybody else, and never touches a stranger's
/// conversation row.
///
/// Positive control: `Ok(())` — the reducer's whole admitted path is ONE primary
/// key delete of the caller's own `player_conversation` row. That delete is REAL
/// on this host because the index is REGISTERED here (an index-point delete on a
/// registered index is modelled; on an unregistered one it aborts), so the
/// reject-before-any-write claim is OBSERVED through the handle rather than
/// inferred: after every state the caller's row count must be 0 when admitted
/// (the delete ran) and 1 when refused (nothing ran), and a STRANGER's row must
/// be 1 in every state. The oracle then restores exactly one caller row for the
/// next state.
///
/// Rows carry zero or empty payloads on purpose:
/// the reducer reads no column but the key.
///
/// kills: a dropped or discarded gate · M5 (delete THEN gate — the return values
/// all match, the row oracle does not: on this host nothing rolls the delete
/// back, which is exactly what makes the ordering observable) · M6b (a
/// fixed-sender early `Ok` above the gate — the return value matches, the
/// caller's row survives an admitted state) · M9 · a table-keyed fake · a
/// latched answer · a delete keyed on anything but the caller (the stranger's
/// row).
#[test]
fn rb128_dismiss_dialogue_refuses_only_a_deletion_gated_caller_and_keeps_its_row() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let convs = fx.table::<crate::schema::PlayerConversation>(
        "player_conversation",
        "owner_identity",
        |r| r.owner_identity,
    );
    let ctx = fx.ctx();
    let me = ctx.sender();
    let stranger = spacetimedb::Identity::from_byte_array([9u8; 32]);
    let conversation = |owner: spacetimedb::Identity| crate::schema::PlayerConversation {
        owner_identity: owner,
        npc_entity_id: 0,
        current_node_id: String::new(),
    };
    convs.seed(&conversation(me));
    convs.seed(&conversation(stranger));

    let name = ["dismiss_", "dialogue"].concat();
    let oracle = |refused: bool| {
        let want_mine = usize::from(refused);
        let mine = convs.remove(me);
        assert_eq!(
            mine, want_mine,
            "rb-128 E1 FAIL (dismiss_dialogue row oracle, refused = {refused}): the caller's \
             conversation row count after the call is {mine} and must be {want_mine}. When \
             ADMITTED the reducer's one delete must have run (0 rows left); when REFUSED it must \
             not have run at all (1 row left). A surviving row in an admitted state is an early \
             return ABOVE the delete (on this host the sender is the all-zero wild identity, so a \
             fixed-sender return fires); a missing row in a refused state is a gate placed AFTER \
             the delete — the reject a client sees is correct while the write already happened, \
             which is precisely the ordering ADR-0273 D2 forbids."
        );
        let theirs = convs.remove(stranger);
        assert_eq!(
            theirs, 1,
            "rb-128 E1 FAIL (dismiss_dialogue row oracle, refused = {refused}): the STRANGER's \
             conversation row count is {theirs} and must be 1 in every state. The reducer may \
             only ever delete the caller's own row; any other count is a delete keyed on \
             something other than the caller."
        );
        convs.seed(&conversation(me));
        convs.seed(&conversation(stranger));
    };
    let call = || crate::npc::dismiss_dialogue(&ctx);
    rb128_assert_refused_only_while_gated(name.as_str(), &fx, &acct, me, &call, Ok(()), &oracle);
}

// --- ctx-bound trade escrow wrappers ------------------------------------------
//
// Each wrapper reads the owner's offers through the `initiator` index, then the
// `counterparty` index, and hands that sequence to its pure predicate. The tests
// below run the shipped wrappers over real rows and compare them with literal
// values AND with the pure predicate over a hand-listed sequence of the owner's
// offers. In the four `ts0b_wrapper_*` tests the owner under test is never the
// context's sender; the `enqueue_move` test runs the reducer as its own caller.

/// The owner under test.
const TS0B_OWNER: u8 = 0x0A;
/// The context's sender: party to offers of its own, with different contents.
const TS0B_SENDER: u8 = 0x5E;
/// An owner who is party to no offer at all.
const TS0B_IDLE: u8 = 0x1D;
/// An owner whose two offers sum past `u32::MAX` items and `u64::MAX` currency.
const TS0B_SATURATED: u8 = 0x2A;
/// The owner's first trading partner.
const TS0B_PARTNER_1: u8 = 0xC1;
/// The owner's second trading partner.
const TS0B_PARTNER_2: u8 = 0xC2;
/// One half of a stranger pair: the owner is party to neither side of their offer.
const TS0B_STRANGER_P: u8 = 0x71;
/// The other half of the stranger pair.
const TS0B_STRANGER_Q: u8 = 0x72;

fn ts0b_id(byte: u8) -> spacetimedb::Identity {
    spacetimedb::Identity::from_byte_array([byte; 32])
}

/// One side of an offer: the party, its monster ids, its `(item_id, qty)` stacks and its
/// currency.
type Ts0bSide = (spacetimedb::Identity, Vec<u64>, Vec<(u32, u32)>, u64);

/// A `trade_offer` row built from its two sides (no cards, a fixed creation stamp).
fn ts0b_offer(
    trade_id: u64,
    initiator_side: Ts0bSide,
    counterparty_side: Ts0bSide,
    status: game_core::TradeStatus,
) -> crate::schema::TradeOffer {
    let stacks = |pairs: Vec<(u32, u32)>| -> Vec<game_core::TradeItem> {
        pairs
            .into_iter()
            .map(|(item_id, qty)| game_core::TradeItem { item_id, qty })
            .collect()
    };
    let (initiator, initiator_monster_ids, initiator_items, initiator_currency) = initiator_side;
    let (counterparty, counterparty_monster_ids, counterparty_items, counterparty_currency) =
        counterparty_side;
    crate::schema::TradeOffer {
        trade_id,
        initiator,
        counterparty,
        initiator_monster_ids,
        initiator_items: stacks(initiator_items),
        initiator_currency,
        counterparty_monster_ids,
        counterparty_items: stacks(counterparty_items),
        counterparty_currency,
        initiator_cards: vec![],
        counterparty_cards: vec![],
        status,
        created_at_ms: 0,
    }
}

/// Registers `trade_offer` under its `trade_id` key and BOTH role indexes. It is never
/// made `.scannable()`, so a wrapper that reaches for a table-wide scan aborts the test
/// process instead of passing.
fn ts0b_offer_table(
    fx: &crate::native_host_tests::Fixture,
) -> crate::native_host_tests::Handle<'_, crate::schema::TradeOffer, u64> {
    use crate::schema::TradeOffer;
    let _ = fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator);
    let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
    fx.table_keyed::<TradeOffer, u64>("trade_offer", "trade_id", |r| r.trade_id)
}

/// Seeds every escrow-wrapper row, in this store order (the order an index point scan
/// yields), and returns them.
///
/// The owner is the initiator of offers 1 and 2 and the counterparty of offers 3 and 4,
/// interleaved with the sender's offers (10 as initiator, 11 as counterparty), the stranger
/// pair's offer 20 and the saturated owner's offers (30 as initiator, 31 as counterparty).
/// Every offer carries nonzero, per-side-distinct items and currency, and item 7 on both
/// sides; item 9 is a decoy on the owner's side of offers 1 and 3. Monster 102 is in two
/// of the owner's offers. Monster 999 is in the sender's and the stranger pair's offers
/// only, and the stranger pair also carries 105 and 107.
fn ts0b_seed_offers(fx: &crate::native_host_tests::Fixture) -> Vec<crate::schema::TradeOffer> {
    use game_core::TradeStatus::{ConfirmedByCounterparty, Pending};
    let owner = ts0b_id(TS0B_OWNER);
    let sender = ts0b_id(TS0B_SENDER);
    let saturated = ts0b_id(TS0B_SATURATED);
    let p1 = ts0b_id(TS0B_PARTNER_1);
    let p2 = ts0b_id(TS0B_PARTNER_2);
    let sp = ts0b_id(TS0B_STRANGER_P);
    let sq = ts0b_id(TS0B_STRANGER_Q);
    let rows = vec![
        ts0b_offer(
            10,
            (sender, vec![301, 999], vec![(7, 1000)], 10_000),
            (p1, vec![302], vec![(7, 2000)], 20_000),
            Pending,
        ),
        ts0b_offer(
            1,
            (owner, vec![101, 102], vec![(7, 3), (9, 50)], 5),
            (p1, vec![201], vec![(7, 40)], 600),
            Pending,
        ),
        ts0b_offer(
            20,
            (sp, vec![999, 105, 107], vec![(7, 5000)], 50_000),
            (sq, vec![402], vec![(7, 6000)], 60_000),
            Pending,
        ),
        ts0b_offer(
            3,
            (p1, vec![205], vec![(7, 80)], 800),
            (owner, vec![106], vec![(7, 10), (9, 60)], 20),
            Pending,
        ),
        ts0b_offer(
            11,
            (p2, vec![303], vec![(7, 3000)], 30_000),
            (sender, vec![304], vec![(7, 4000)], 40_000),
            ConfirmedByCounterparty,
        ),
        ts0b_offer(
            2,
            (owner, vec![103, 105], vec![(7, 4)], 6),
            (p2, vec![203, 204], vec![(7, 70), (9, 2)], 700),
            ConfirmedByCounterparty,
        ),
        ts0b_offer(
            30,
            (saturated, vec![501], vec![(7, u32::MAX)], u64::MAX),
            (p1, vec![502], vec![(7, 9)], 7),
            Pending,
        ),
        ts0b_offer(
            4,
            (p2, vec![206, 207], vec![(7, 90), (9, 1)], 900),
            (owner, vec![102, 107], vec![(7, 30)], 40),
            ConfirmedByCounterparty,
        ),
        ts0b_offer(
            31,
            (p2, vec![503], vec![(7, 11)], 13),
            (saturated, vec![504], vec![(7, 5)], 1),
            ConfirmedByCounterparty,
        ),
    ];
    let table = ts0b_offer_table(fx);
    for row in &rows {
        table.seed(row);
    }
    rows
}

/// The seeded rows with these trade ids, in the order listed: the hand-written sequence a
/// wrapper's pure predicate must see.
fn ts0b_pick<'a>(
    rows: &'a [crate::schema::TradeOffer],
    trade_ids: &[u64],
) -> Vec<&'a crate::schema::TradeOffer> {
    let mut picked = Vec::new();
    for id in trade_ids {
        let row = rows.iter().find(|r| r.trade_id == *id);
        picked.push(row.expect("ts0b fixture: every hand-listed trade id is seeded"));
    }
    picked
}

/// `reject_if_monster_locked` refuses a monster in any of the owner's active offers, in
/// either role and on either side, answers exactly what `reject_if_monster_in_trade`
/// answers over the owner's offers (initiator role, then counterparty role), and reads
/// the offers of the owner it is handed, never the context's sender.
///
/// Every refused target sits in the SECOND offer of its role and LAST in its id list:
/// 105 and 107 on the owner's own side, 204 and 207 on the partner's side. Monster 999
/// is only in the sender's and the stranger pair's offers. The idle owner is party to no
/// offer while the table holds offers carrying the ids asked about.
///
/// kills: initiator index only (107 and 207 admitted) · counterparty index only (105 and
/// 204 admitted) · first offer of a role only (every target admitted) · rows read for
/// `ctx.sender()` (105 admitted, 999 refused) · a stranger's or table-wide read
/// (999 and the idle owner refused) · a constant answer · any other error text.
#[test]
fn ts0b_wrapper_reject_if_monster_locked_refuses_a_monster_offered_in_either_role() {
    let fx = crate::native_host_tests::fixture();
    let rows = ts0b_seed_offers(&fx);
    let owner = ts0b_id(TS0B_OWNER);
    let sender = ts0b_id(TS0B_SENDER);
    let idle = ts0b_id(TS0B_IDLE);
    let owners_offers = ts0b_pick(&rows, &[1, 2, 3, 4]);
    let locked: Result<(), String> = Err("monster is in an active trade".to_string());

    let targets = [
        (
            105,
            "initiator role, second offer, the owner's own side, last id",
        ),
        (
            204,
            "initiator role, second offer, the partner's side, last id",
        ),
        (
            107,
            "counterparty role, second offer, the owner's own side, last id",
        ),
        (
            207,
            "counterparty role, second offer, the partner's side, last id",
        ),
    ];
    for (id, place) in targets {
        let got = fx.run_as(sender, |ctx| reject_if_monster_locked(ctx, owner, id));
        assert_eq!(
            got, locked,
            "ts-0b.2 FAIL: monster {id} is in one of the owner's active offers ({place}), so \
             `reject_if_monster_locked` must refuse it with exactly {locked:?}; it returned \
             {got:?}. An `Ok` means the wrapper skipped that role's index, stopped at the first \
             offer of the role, or read the offers of `ctx.sender()` instead of the owner it \
             was handed."
        );
        let pure = reject_if_monster_in_trade(owners_offers.iter().copied(), id);
        assert_eq!(
            got, pure,
            "ts-0b.2 FAIL: for monster {id} the wrapper returned {got:?} while the pure \
             predicate over the owner's offers (initiator role, then counterparty role) \
             returns {pure:?}; the wrapper must hand its predicate exactly those rows."
        );
    }

    let got = fx.run_as(sender, |ctx| reject_if_monster_locked(ctx, owner, 999));
    assert_eq!(
        got,
        Ok(()),
        "ts-0b.2 FAIL: monster 999 is in none of the owner's offers (only in the sender's and \
         the stranger pair's), so it must be admitted; it returned {got:?}. A refusal means \
         the wrapper read the sender's offers or rows the owner is not party to."
    );
    let pure = reject_if_monster_in_trade(owners_offers.iter().copied(), 999);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for monster 999 the wrapper returned {got:?} while the pure predicate \
         over the owner's offers returns {pure:?}."
    );

    let none = ts0b_pick(&rows, &[]);
    for id in [105, 999] {
        let got = fx.run_as(sender, |ctx| reject_if_monster_locked(ctx, idle, id));
        assert_eq!(
            got,
            Ok(()),
            "ts-0b.2 FAIL: the idle owner is party to no offer, so monster {id} must be admitted \
             for them; it returned {got:?}. A refusal means the wrapper read offers the owner \
             is not party to (the table, the sender's or the stranger pair's)."
        );
        let pure = reject_if_monster_in_trade(none.iter().copied(), id);
        assert_eq!(
            got, pure,
            "ts-0b.2 FAIL: for the idle owner and monster {id} the wrapper returned {got:?} \
             while the pure predicate over no offers returns {pure:?}."
        );
    }
}

/// `escrowed_item_qty_of` sums the owner's OWN side of every offer in both roles for the
/// asked item, exactly as `escrowed_item_qty` does over the owner's offers with the same
/// owner, and saturates at `u32::MAX`.
///
/// Item 7 for the owner: 3 + 4 (initiator side of offers 1 and 2) + 10 + 30 (counterparty
/// side of offers 3 and 4) = 47. Decoy item 9: 50 + 60 = 110. The idle owner: 0. The
/// saturated owner: `u32::MAX` + 5, saturating to `u32::MAX`.
///
/// kills: initiator index only (7) · counterparty index only (40) · the initiator side
/// read when the owner is the counterparty (177) · the predicate handed `ctx.sender()` as
/// its owner (150) · rows keyed on `ctx.sender()` · the item id ignored (157 for both) ·
/// a stranger's or table-wide read (the idle owner) · a constant · a wrapping or
/// panicking add (the saturated owner).
#[test]
fn ts0b_wrapper_escrowed_item_qty_of_sums_the_owners_side_across_both_roles() {
    let fx = crate::native_host_tests::fixture();
    let rows = ts0b_seed_offers(&fx);
    let owner = ts0b_id(TS0B_OWNER);
    let sender = ts0b_id(TS0B_SENDER);
    let idle = ts0b_id(TS0B_IDLE);
    let saturated = ts0b_id(TS0B_SATURATED);
    let owners_offers = ts0b_pick(&rows, &[1, 2, 3, 4]);

    for (item_id, want) in [(7, 47), (9, 110)] {
        let got = fx.run_as(sender, |ctx| escrowed_item_qty_of(ctx, owner, item_id));
        assert_eq!(
            got, want,
            "ts-0b.2 FAIL: the owner's escrowed quantity of item {item_id} must be {want} (the \
             owner's own side of offers 1 and 2 as initiator plus 3 and 4 as counterparty); it \
             returned {got}. 7 / 40 is one role's index only, 177 the wrong side when the \
             owner is the counterparty, 150 the predicate keyed on the sender, 157 the item id \
             ignored."
        );
        let pure = escrowed_item_qty(owners_offers.iter().copied(), owner, item_id);
        assert_eq!(
            got, pure,
            "ts-0b.2 FAIL: for item {item_id} the wrapper returned {got} while the pure \
             predicate over the owner's offers, with the same owner, returns {pure}."
        );
    }

    let got = fx.run_as(sender, |ctx| escrowed_item_qty_of(ctx, idle, 7));
    assert_eq!(
        got, 0,
        "ts-0b.2 FAIL: the idle owner is party to no offer, so nothing of item 7 is escrowed \
         for them; it returned {got}, which is a read of offers the owner is not party to."
    );
    let none = ts0b_pick(&rows, &[]);
    let pure = escrowed_item_qty(none.iter().copied(), idle, 7);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for the idle owner the wrapper returned {got} while the pure predicate \
         over no offers returns {pure}."
    );

    let got = fx.run_as(sender, |ctx| escrowed_item_qty_of(ctx, saturated, 7));
    assert_eq!(
        got,
        u32::MAX,
        "ts-0b.2 FAIL: the saturated owner's two offers hold u32::MAX and 5 of item 7, which \
         must saturate to u32::MAX; it returned {got}."
    );
    let saturated_offers = ts0b_pick(&rows, &[30, 31]);
    let pure = escrowed_item_qty(saturated_offers.iter().copied(), saturated, 7);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for the saturated owner the wrapper returned {got} while the pure \
         predicate over that owner's offers returns {pure}."
    );
}

/// `escrowed_currency_of` sums the owner's OWN side of every offer in both roles, exactly as
/// `escrowed_currency_amount` does over the owner's offers with the same owner, and
/// saturates at `u64::MAX`.
///
/// The owner: 5 + 6 (initiator side of offers 1 and 2) + 20 + 40 (counterparty side of
/// offers 3 and 4) = 71. The idle owner: 0. The saturated owner: `u64::MAX` + 1,
/// saturating to `u64::MAX`.
///
/// kills: initiator index only (11) · counterparty index only (60) · the initiator side
/// read when the owner is the counterparty (1711) · the predicate handed `ctx.sender()`
/// as its owner (1360) · rows keyed on `ctx.sender()` · a stranger's or table-wide read
/// (the idle owner) · a constant · a wrapping or panicking add (the saturated owner).
#[test]
fn ts0b_wrapper_escrowed_currency_of_sums_the_owners_side_across_both_roles() {
    let fx = crate::native_host_tests::fixture();
    let rows = ts0b_seed_offers(&fx);
    let owner = ts0b_id(TS0B_OWNER);
    let sender = ts0b_id(TS0B_SENDER);
    let idle = ts0b_id(TS0B_IDLE);
    let saturated = ts0b_id(TS0B_SATURATED);

    let got = fx.run_as(sender, |ctx| escrowed_currency_of(ctx, owner));
    assert_eq!(
        got, 71,
        "ts-0b.2 FAIL: the owner's escrowed currency must be 71 (the owner's own side of \
         offers 1 and 2 as initiator plus 3 and 4 as counterparty); it returned {got}. 11 / \
         60 is one role's index only, 1711 the wrong side when the owner is the counterparty, \
         1360 the predicate keyed on the sender."
    );
    let owners_offers = ts0b_pick(&rows, &[1, 2, 3, 4]);
    let pure = escrowed_currency_amount(owners_offers.iter().copied(), owner);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: the wrapper returned {got} while the pure predicate over the owner's \
         offers, with the same owner, returns {pure}."
    );

    let got = fx.run_as(sender, |ctx| escrowed_currency_of(ctx, idle));
    assert_eq!(
        got, 0,
        "ts-0b.2 FAIL: the idle owner is party to no offer, so no currency is escrowed for \
         them; it returned {got}, which is a read of offers the owner is not party to."
    );
    let none = ts0b_pick(&rows, &[]);
    let pure = escrowed_currency_amount(none.iter().copied(), idle);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for the idle owner the wrapper returned {got} while the pure predicate \
         over no offers returns {pure}."
    );

    let got = fx.run_as(sender, |ctx| escrowed_currency_of(ctx, saturated));
    assert_eq!(
        got,
        u64::MAX,
        "ts-0b.2 FAIL: the saturated owner's two offers hold u64::MAX and 1 of currency, which \
         must saturate to u64::MAX; it returned {got}."
    );
    let saturated_offers = ts0b_pick(&rows, &[30, 31]);
    let pure = escrowed_currency_amount(saturated_offers.iter().copied(), saturated);
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for the saturated owner the wrapper returned {got} while the pure \
         predicate over that owner's offers returns {pure}."
    );
}

/// `escrowed_monster_ids_of` lists, for every offer of the owner (initiator role first,
/// then counterparty role, each in store order), the initiator's monster ids then the
/// counterparty's, duplicates kept and nothing sorted, exactly as `escrowed_monster_ids`
/// does over the owner's offers.
///
/// kills: one side's ids only · one role's index only · counterparty role read first ·
/// de-duplication (102 is in offers 1 and 4) · sorting · rows keyed on `ctx.sender()` ·
/// a stranger's or table-wide read (the idle owner) · a constant.
#[test]
fn ts0b_wrapper_escrowed_monster_ids_of_lists_every_monster_in_the_owners_offers() {
    let fx = crate::native_host_tests::fixture();
    let rows = ts0b_seed_offers(&fx);
    let owner = ts0b_id(TS0B_OWNER);
    let sender = ts0b_id(TS0B_SENDER);
    let idle = ts0b_id(TS0B_IDLE);

    let got = fx.run_as(sender, |ctx| escrowed_monster_ids_of(ctx, owner));
    // Offer 1 (101 102 | 201), offer 2 (103 105 | 203 204), offer 3 (205 | 106), offer 4
    // (206 207 | 102 107): initiator's ids, then counterparty's.
    let want: Vec<u64> = vec![
        101, 102, 201, 103, 105, 203, 204, 205, 106, 206, 207, 102, 107,
    ];
    assert_eq!(
        got, want,
        "ts-0b.2 FAIL: the owner's escrowed monster ids must be both sides of offers 1 and 2 \
         (owner initiator) then of offers 3 and 4 (owner counterparty), in that order, with \
         102 listed twice; it returned {got:?}. A shorter list is one side or one role only; \
         a reordered one is the roles read the other way round or a sort; a missing second \
         102 is de-duplication."
    );
    let owners_offers = ts0b_pick(&rows, &[1, 2, 3, 4]);
    let pure = escrowed_monster_ids(owners_offers.iter().copied());
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: the wrapper returned {got:?} while the pure predicate over the owner's \
         offers returns {pure:?}."
    );

    let got = fx.run_as(sender, |ctx| escrowed_monster_ids_of(ctx, idle));
    assert_eq!(
        got,
        Vec::<u64>::new(),
        "ts-0b.2 FAIL: the idle owner is party to no offer, so no monster is escrowed for \
         them; it returned {got:?}, which is a read of offers the owner is not party to."
    );
    let none = ts0b_pick(&rows, &[]);
    let pure = escrowed_monster_ids(none.iter().copied());
    assert_eq!(
        got, pure,
        "ts-0b.2 FAIL: for the idle owner the wrapper returned {got:?} while the pure \
         predicate over no offers returns {pure:?}."
    );
}

/// A boxed (not party-slotted) monster owned by `owner`.
fn ts0b_boxed_monster(monster_id: u64, owner: spacetimedb::Identity) -> crate::schema::Monster {
    crate::schema::Monster {
        monster_id,
        owner_identity: owner,
        species_id: 1,
        nickname: format!("m{monster_id}"),
        level: 7,
        xp: 0,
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
        current_hp: 40,
        party_slot: crate::PARTY_SLOT_NONE,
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

/// With inputs applied at accept, `enqueue_move` for a joined caller with NO party monster
/// and its private walk state seeded applies the move and asks the host for no `trade_offer`
/// index and no `character` row. Positive control after the move: a direct
/// `escrowed_monster_ids_of` call makes both role-index names appear in the recorder.
#[test]
fn enqueue_move_without_a_party_reads_no_trade_offer_index_wr261204_x3() {
    use crate::movement::enqueue_move;
    use game_core::{Direction, MoveInput, TilePos};

    let fx = crate::native_host_tests::fixture();
    let _ = fx
        .table_keyed::<crate::schema::MoveEvent, u32>("move_event", "zone_id", |r| r.zone_id)
        .writable();
    let me = ts0b_id(TS0B_OWNER);
    let players = fx
        .table::<crate::schema::Player>("player", "identity", |r| r.identity)
        .writable()
        .unique();
    let characters = fx
        .table_keyed::<crate::schema::Character, u64>("character", "entity_id", |r| r.entity_id)
        .writable()
        .unique();
    let intents = fx
        .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id)
        .writable()
        .unique();
    let monsters =
        fx.table::<crate::schema::Monster>("monster", "owner_identity", |r| r.owner_identity);
    let _ = fx.table_composite::<crate::schema::Monster, spacetimedb::Identity, u8>(
        "monster",
        ["owner_identity", "party_slot"],
        |r| (r.owner_identity, r.party_slot),
    );
    intents.seed(&crate::schema::MoveIntent {
        entity_id: 7,
        last_input_seq: 0,
        lock_allowance: 0,
        pending_relocation: None,
        held: None,
        held_until_ms: 0,
        pos: Some(TilePos { x: 1, y: 1 }),
        zone_id: 0,
        facing: Direction::South,
        action: game_core::ActionState::Idle,
        slot_start_ms: 0,
        slot_dur_ms: 0,
        prev_kind: None,
        stepped_since_press: false,
        pending_effect: None,
        prev_slot_start_ms: 0,
        run_open: false,
        event_debt: 0,
        event_debt_at_ms: 0,
        tile_slot_start_ms: 0,
    });
    players.seed(&crate::schema::Player {
        identity: me,
        entity_id: 7,
        name: String::new(),
        online: true,
        discriminator: 0,
        lead_level: 0,
    });
    characters.seed(&crate::schema::Character {
        entity_id: 7,
        zone_id: 0,
        tile_x: 1,
        tile_y: 1,
        facing: Direction::South,
        action: game_core::ActionState::Idle,
        move_started_at_ms: 0,
        sprite_id: 0,
        acked_seq: 0,
        written_at_ms: 0,
        held: false,
        encounter_hint: None,
    });
    monsters.seed(&ts0b_boxed_monster(61, me));
    ts0b_offer_table(&fx).seed(&ts0b_offer(
        1,
        (me, vec![61], vec![(7, 1)], 1),
        (ts0b_id(TS0B_PARTNER_1), vec![62], vec![(7, 2)], 2),
        game_core::TradeStatus::Pending,
    ));

    let moved = fx.run_as(me, |ctx| {
        enqueue_move(ctx, MoveInput::Face(Direction::East), 1)
    });
    assert_eq!(moved, Ok(()), "fixture: the move is accepted");
    let applied: Vec<_> = intents
        .rows()
        .into_iter()
        .map(|i| (i.entity_id, i.last_input_seq, i.facing))
        .collect();
    assert_eq!(
        applied,
        vec![(7, 1, Direction::East)],
        "fixture: the move is applied on the caller's one move_intent row"
    );
    let published: Vec<_> = characters
        .rows()
        .into_iter()
        .map(|c| (c.acked_seq, c.facing))
        .collect();
    assert_eq!(
        published,
        vec![(0, Direction::South)],
        "the accepted move does not touch the caller's character row"
    );

    let after_move = fx.requested_indexes();
    assert!(
        after_move
            .iter()
            .any(|n| n.as_str() == "move_intent_entity_id_idx_btree"),
        "recorder control: the intent row is read; the recorder holds {after_move:?}"
    );
    assert!(
        !after_move
            .iter()
            .any(|n| n.as_str() == "character_entity_id_idx_btree"),
        "a caller whose private walk state is seeded is not read from the character row: \
         {after_move:?}"
    );
    let trade_reads: Vec<&String> = after_move
        .iter()
        .filter(|name| name.starts_with("trade_offer_"))
        .collect();
    assert!(
        trade_reads.is_empty(),
        "a caller with no party monster asks for no trade-offer index: {trade_reads:?}"
    );

    let escrowed = escrowed_monster_ids_of(&fx.ctx(), me);
    assert_eq!(
        escrowed,
        vec![61, 62],
        "positive control: the caller's one active offer escrows monsters 61 and 62"
    );
    let after_read = fx.requested_indexes();
    for name in [
        "trade_offer_initiator_idx_btree",
        "trade_offer_counterparty_idx_btree",
    ] {
        assert!(
            after_read.iter().any(|n| n.as_str() == name),
            "positive control: the direct call asks for `{name}`; the recorder holds \
             {after_read:?}"
        );
    }
}

// --- lock-at-confirm: trade sessions -----------------------------------------
//
// A session side locks its owner's monsters, items and currency only while THAT
// side is confirmed. Exclusivity (`session_lists_monster`) is wider: a monster
// listed on either side of any session, confirmed or not, is taken. The pure
// predicates are judged over hand-built rows; the four context wrappers and
// `sessions_of` over real `trade_session` rows seeded in both roles beside
// legacy `trade_offer` rows. Every amount is distinct per side and per session,
// so a dropped session, a swapped side or a read of the wrong flag lands on a
// different number than the expected one.

/// The owner under test: opener of sessions 1 (confirmed) and 2 (unconfirmed),
/// partner of sessions 3 (confirmed) and 4 (unconfirmed), initiator of legacy offer 50.
const TS2_OWNER: u8 = 0x3A;
/// The context's sender: opener of confirmed session 10 with `TS2_Q1`.
const TS2_SENDER: u8 = 0x3B;
/// The owner's partner in sessions 1 (confirmed) and 3 (unconfirmed opener).
const TS2_P1: u8 = 0x3C;
/// The owner's partner in sessions 2 (confirmed) and 4 (confirmed opener).
const TS2_P2: u8 = 0x3D;
/// Party to both legacy offers and the unconfirmed partner of session 30.
const TS2_P3: u8 = 0x3E;
/// Party to the stranger session 20 and to the sender's session 10.
const TS2_Q1: u8 = 0x3F;
/// The other half of the stranger session 20.
const TS2_Q2: u8 = 0x40;
/// Party to no session and no offer.
const TS2_IDLE: u8 = 0x41;
/// Holds a legacy lock just under each type's maximum plus a confirmed session.
const TS2_SAT: u8 = 0x42;

/// One session side: the participant, its monster ids, its `(item_id, qty)` stacks, its
/// currency and whether the side is confirmed.
type Ts2Side = (spacetimedb::Identity, Vec<u64>, Vec<(u32, u32)>, u64, bool);

/// A `trade_session` row built from its two sides (no cards, revision 1, stamp 0).
fn ts2_session(
    session_id: u64,
    opener_side: Ts2Side,
    partner_side: Ts2Side,
) -> crate::schema::TradeSession {
    let offer = |monster_ids: Vec<u64>,
                 items: Vec<(u32, u32)>,
                 currency: u64|
     -> game_core::trading::TradeSessionOffer {
        game_core::trading::TradeSessionOffer {
            monster_ids,
            items: items
                .into_iter()
                .map(|(item_id, qty)| game_core::TradeItem { item_id, qty })
                .collect(),
            currency,
            cards: vec![],
        }
    };
    let (opener, opener_monsters, opener_items, opener_currency, opener_confirmed) = opener_side;
    let (partner, partner_monsters, partner_items, partner_currency, partner_confirmed) =
        partner_side;
    crate::schema::TradeSession {
        session_id,
        opener,
        partner,
        opener_offer: offer(opener_monsters, opener_items, opener_currency),
        partner_offer: offer(partner_monsters, partner_items, partner_currency),
        opener_confirmed,
        partner_confirmed,
        revision: 1,
        created_at_ms: 0,
    }
}

/// Every session of the lock-at-confirm fixture, in the store order the wrappers see.
///
/// The owner's OWN confirmed sides: session 1 (opener: 101 102, item 7 x3, item 9 x50,
/// 5 coins) and session 3 (partner: 106 107, item 7 x10, item 9 x60, 20 coins). The
/// owner's unconfirmed sides: session 2 (opener: 103, item 7 x1000, 100000 coins) and
/// session 4 (partner: 108, item 7 x30000, 4000000 coins). The other side of session 2
/// and of session 4 is confirmed; the other side of session 3 is not.
fn ts2_sessions() -> Vec<crate::schema::TradeSession> {
    let owner = ts0b_id(TS2_OWNER);
    let sender = ts0b_id(TS2_SENDER);
    let p1 = ts0b_id(TS2_P1);
    let p2 = ts0b_id(TS2_P2);
    let p3 = ts0b_id(TS2_P3);
    let q1 = ts0b_id(TS2_Q1);
    let q2 = ts0b_id(TS2_Q2);
    let sat = ts0b_id(TS2_SAT);
    vec![
        ts2_session(
            3,
            (p1, vec![205], vec![(7, 80)], 800, false),
            (owner, vec![106, 107], vec![(7, 10), (9, 60)], 20, true),
        ),
        ts2_session(
            1,
            (owner, vec![101, 102], vec![(7, 3), (9, 50)], 5, true),
            (p1, vec![201], vec![(7, 40)], 600, true),
        ),
        ts2_session(
            20,
            (q1, vec![901], vec![(7, 5_000)], 50_000, true),
            (q2, vec![902], vec![(7, 6_000)], 60_000, true),
        ),
        ts2_session(
            4,
            (p2, vec![206], vec![(7, 90)], 900, true),
            (owner, vec![108], vec![(7, 30_000)], 4_000_000, false),
        ),
        ts2_session(
            10,
            (sender, vec![301], vec![(7, 700_000)], 70_000_000, true),
            (q1, vec![302], vec![(7, 1)], 1, true),
        ),
        ts2_session(
            2,
            (owner, vec![103], vec![(7, 1_000)], 100_000, false),
            (p2, vec![203], vec![(7, 2_000)], 200_000, true),
        ),
        ts2_session(
            30,
            (sat, vec![601], vec![(7, 5)], 5, true),
            (p3, vec![602], vec![(7, 1)], 1, false),
        ),
    ]
}

/// Two confirmed sessions of the saturated owner (opener of 40, partner of 41) whose
/// own sides sum past `u32::MAX` items and `u64::MAX` coins.
fn ts2_saturating_sessions() -> Vec<crate::schema::TradeSession> {
    let sat = ts0b_id(TS2_SAT);
    let p3 = ts0b_id(TS2_P3);
    vec![
        ts2_session(
            40,
            (sat, vec![611], vec![(7, u32::MAX)], u64::MAX, true),
            (p3, vec![612], vec![(7, 1)], 1, true),
        ),
        ts2_session(
            41,
            (p3, vec![613], vec![(7, 1)], 1, true),
            (sat, vec![614], vec![(7, 5)], 1, true),
        ),
    ]
}

/// The rows with these session ids, in the order listed.
fn ts2_pick<'a>(
    rows: &'a [crate::schema::TradeSession],
    session_ids: &[u64],
) -> Vec<&'a crate::schema::TradeSession> {
    let mut picked = Vec::new();
    for id in session_ids {
        let row = rows.iter().find(|r| r.session_id == *id);
        picked.push(row.expect("ts2 fixture: every hand-listed session id is built"));
    }
    picked
}

fn ts2_sorted(mut ids: Vec<u64>) -> Vec<u64> {
    ids.sort_unstable();
    ids
}

/// `session_locked_item_qty` sums `owner`'s OWN side of each session for the asked item,
/// and only the sides `owner` has confirmed, in either role, saturating at `u32::MAX`.
///
/// The owner: item 7 = 3 (session 1, opener) + 10 (session 3, partner) = 13; item 9 =
/// 50 + 60 = 110; item 8 (listed nowhere) = 0. P1: 40 (its confirmed side of session 1;
/// its unconfirmed 80 in session 3 is not counted). P2: 2000 + 90 = 2090.
///
/// kills: the confirmed flag ignored (31013 for the owner) · the OTHER side's flag read
/// (31003) · the opener side read when the owner is the partner · the other side's items
/// counted · one session only · the item id ignored · a wrapping or panicking add.
#[test]
fn ts2_lock_at_confirm_session_locked_item_qty_counts_only_the_owners_confirmed_side() {
    let rows = ts2_sessions();
    let owner = ts0b_id(TS2_OWNER);
    let owners = ts2_pick(&rows, &[1, 2, 3, 4]);

    for (item_id, want) in [(7u32, 13u32), (9, 110), (8, 0)] {
        let got = session_locked_item_qty(owners.iter().copied(), owner, item_id);
        assert_eq!(
            got, want,
            "the owner's session-locked quantity of item {item_id} must be {want}: the owner's \
             own side of every session the owner has confirmed (session 1 as opener, session \
             3 as partner) and nothing from an unconfirmed side or from the other side; it \
             returned {got}."
        );
    }

    for (session_id, want) in [(1u64, 3u32), (2, 0), (3, 10), (4, 0)] {
        let one = ts2_pick(&rows, &[session_id]);
        let got = session_locked_item_qty(one.iter().copied(), owner, 7);
        assert_eq!(
            got, want,
            "session {session_id} alone must lock {want} of item 7 for the owner (1: owner \
             opener confirmed; 2: owner opener unconfirmed, partner confirmed; 3: owner \
             partner confirmed, opener unconfirmed; 4: owner partner unconfirmed, opener \
             confirmed); it returned {got}."
        );
    }

    let p1 = ts0b_id(TS2_P1);
    let got = session_locked_item_qty(ts2_pick(&rows, &[1, 3]).into_iter(), p1, 7);
    assert_eq!(
        got, 40,
        "P1 confirmed its side of session 1 (item 7 x40) and not its side of session 3 (x80), \
         so 40 is locked for P1; it returned {got}."
    );
    let p2 = ts0b_id(TS2_P2);
    let got = session_locked_item_qty(ts2_pick(&rows, &[2, 4]).into_iter(), p2, 7);
    assert_eq!(
        got, 2_090,
        "P2 confirmed its partner side of session 2 (x2000) and its opener side of session 4 \
         (x90), so 2090 is locked for P2; it returned {got}."
    );

    let saturating = ts2_saturating_sessions();
    let sat = ts0b_id(TS2_SAT);
    let got = session_locked_item_qty(saturating.iter(), sat, 7);
    assert_eq!(
        got,
        u32::MAX,
        "the saturated owner's confirmed sides hold u32::MAX and 5 of item 7, which must \
         saturate to u32::MAX; it returned {got}."
    );

    let got = session_locked_item_qty(std::iter::empty::<crate::schema::TradeSession>(), owner, 7);
    assert_eq!(got, 0, "no session locks nothing; it returned {got}.");
}

/// `session_locked_currency` sums `owner`'s OWN side's coins over the sides `owner` has
/// confirmed, in either role, saturating at `u64::MAX`.
///
/// The owner: 5 (session 1) + 20 (session 3) = 25. P1: 600. P2: 200000 + 900 = 200900.
///
/// kills: the confirmed flag ignored (4100025) · the other side's flag read (4100005) ·
/// the wrong side when the owner is the partner · one session only · a wrapping add.
#[test]
fn ts2_lock_at_confirm_session_locked_currency_counts_only_the_owners_confirmed_side() {
    let rows = ts2_sessions();
    let owner = ts0b_id(TS2_OWNER);

    let got = session_locked_currency(ts2_pick(&rows, &[1, 2, 3, 4]).into_iter(), owner);
    assert_eq!(
        got, 25,
        "the owner's session-locked currency must be 25 (5 from its confirmed opener side of \
         session 1, 20 from its confirmed partner side of session 3); it returned {got}."
    );

    for (session_id, want) in [(1u64, 5u64), (2, 0), (3, 20), (4, 0)] {
        let got = session_locked_currency(ts2_pick(&rows, &[session_id]).into_iter(), owner);
        assert_eq!(
            got, want,
            "session {session_id} alone must lock {want} coins for the owner; it returned \
             {got}."
        );
    }

    let p1 = ts0b_id(TS2_P1);
    let got = session_locked_currency(ts2_pick(&rows, &[1, 3]).into_iter(), p1);
    assert_eq!(
        got, 600,
        "P1's confirmed side of session 1 holds 600 coins and its unconfirmed side of session 3 \
         holds 800 that do not count; it returned {got}."
    );
    let p2 = ts0b_id(TS2_P2);
    let got = session_locked_currency(ts2_pick(&rows, &[2, 4]).into_iter(), p2);
    assert_eq!(
        got, 200_900,
        "P2's two confirmed sides hold 200000 and 900 coins; it returned {got}."
    );

    let saturating = ts2_saturating_sessions();
    let got = session_locked_currency(saturating.iter(), ts0b_id(TS2_SAT));
    assert_eq!(
        got,
        u64::MAX,
        "the saturated owner's confirmed sides hold u64::MAX and 1 coins, which must saturate \
         to u64::MAX; it returned {got}."
    );
}

/// `session_locked_monster_ids` lists the monster ids of `owner`'s OWN confirmed sides, in
/// either role, and never the other side's ids.
///
/// kills: unconfirmed sides listed (103, 108) · the other side listed (201, 205, 203, 206) ·
/// one role only · one session only.
#[test]
fn ts2_lock_at_confirm_session_locked_monster_ids_lists_only_the_owners_confirmed_side() {
    let rows = ts2_sessions();
    let owner = ts0b_id(TS2_OWNER);

    let got = ts2_sorted(session_locked_monster_ids(
        ts2_pick(&rows, &[1, 2, 3, 4]).into_iter(),
        owner,
    ));
    assert_eq!(
        got,
        vec![101, 102, 106, 107],
        "the owner's session-locked monsters are its confirmed opener side of session 1 (101 \
         102) and its confirmed partner side of session 3 (106 107); it returned {got:?}."
    );

    let empty: Vec<u64> = Vec::new();
    for (session_id, want) in [
        (1u64, vec![101u64, 102]),
        (2, empty.clone()),
        (3, vec![106, 107]),
        (4, empty),
    ] {
        let got = ts2_sorted(session_locked_monster_ids(
            ts2_pick(&rows, &[session_id]).into_iter(),
            owner,
        ));
        assert_eq!(
            got, want,
            "session {session_id} alone must lock {want:?} for the owner; it returned {got:?}."
        );
    }

    let got = ts2_sorted(session_locked_monster_ids(
        ts2_pick(&rows, &[1, 3]).into_iter(),
        ts0b_id(TS2_P1),
    ));
    assert_eq!(
        got,
        vec![201],
        "P1 confirmed only its side of session 1 (201); it returned {got:?}."
    );
    let got = ts2_sorted(session_locked_monster_ids(
        ts2_pick(&rows, &[2, 4]).into_iter(),
        ts0b_id(TS2_P2),
    ));
    assert_eq!(
        got,
        vec![203, 206],
        "P2 confirmed its partner side of session 2 (203) and its opener side of session 4 \
         (206); it returned {got:?}."
    );
    let saturating = ts2_saturating_sessions();
    let got = ts2_sorted(session_locked_monster_ids(
        saturating.iter(),
        ts0b_id(TS2_SAT),
    ));
    assert_eq!(
        got,
        vec![611, 614],
        "the saturated owner's confirmed sides list 611 (opener) and 614 (partner); it \
         returned {got:?}."
    );
}

/// `session_lists_monster` is exclusivity: true for a monster on EITHER side of any
/// session handed to it, confirmed or not, false for a monster no session lists.
///
/// kills: confirmed sides only (103, 108, 205 and the both-unconfirmed session) · one side
/// only · the first session only · a constant.
#[test]
fn ts2_lock_at_confirm_session_lists_monster_counts_every_side_confirmed_or_not() {
    let rows = ts2_sessions();
    let owners = ts2_pick(&rows, &[1, 2, 3, 4]);

    for id in [101u64, 102, 103, 106, 107, 108, 201, 203, 205, 206] {
        assert!(
            session_lists_monster(owners.iter().copied(), id),
            "monster {id} is listed on one side of one of the sessions handed in, so it is \
             in a trade session whether or not that side is confirmed; `session_lists_monster` \
             returned false."
        );
    }
    for id in [901u64, 999, 601, 501] {
        assert!(
            !session_lists_monster(owners.iter().copied(), id),
            "monster {id} is on no side of the sessions handed in; `session_lists_monster` \
             returned true."
        );
    }

    let idle_pair = [ts2_session(
        50,
        (ts0b_id(TS2_P1), vec![701], vec![], 0, false),
        (ts0b_id(TS2_P2), vec![702], vec![], 0, false),
    )];
    for id in [701u64, 702] {
        assert!(
            session_lists_monster(idle_pair.iter(), id),
            "monster {id} is offered in a session where neither side has confirmed; \
             exclusivity still counts it, but `session_lists_monster` returned false."
        );
    }
    assert!(
        !session_lists_monster(std::iter::empty::<crate::schema::TradeSession>(), 101),
        "no session lists nothing."
    );
}

/// Registers `trade_session` under its `session_id` key and BOTH role indexes (never
/// `.scannable()`: a table-wide read aborts the test process).
fn ts2_session_table(
    fx: &crate::native_host_tests::Fixture,
) -> crate::native_host_tests::Handle<'_, crate::schema::TradeSession, u64> {
    use crate::schema::TradeSession;
    let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    fx.table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| r.session_id)
}

/// Seeds every `ts2_sessions` row plus two legacy offers: offer 50 (the owner initiator:
/// 501, item 7 x100000, 7000000 coins; P3 counterparty: 502, item 7 x2, 3 coins) and offer
/// 51 (P3 initiator: 503, item 7 x9, 9 coins; the saturated owner counterparty: 504, item 7
/// x(u32::MAX - 1), u64::MAX - 1 coins).
fn ts2_seed_wrapper_world(fx: &crate::native_host_tests::Fixture) {
    use game_core::TradeStatus::{ConfirmedByCounterparty, Pending};
    let sessions = ts2_session_table(fx);
    for row in &ts2_sessions() {
        sessions.seed(row);
    }
    let owner = ts0b_id(TS2_OWNER);
    let p3 = ts0b_id(TS2_P3);
    let sat = ts0b_id(TS2_SAT);
    let offers = ts0b_offer_table(fx);
    offers.seed(&ts0b_offer(
        50,
        (owner, vec![501], vec![(7, 100_000)], 7_000_000),
        (p3, vec![502], vec![(7, 2)], 3),
        Pending,
    ));
    offers.seed(&ts0b_offer(
        51,
        (p3, vec![503], vec![(7, 9)], 9),
        (sat, vec![504], vec![(7, u32::MAX - 1)], u64::MAX - 1),
        ConfirmedByCounterparty,
    ));
}

/// `reject_if_monster_locked` refuses, with the legacy message, a monster on the asked
/// owner's CONFIRMED session side in either role, admits one on the owner's unconfirmed
/// side and one on the other participant's side, and still refuses a legacy offer's monster.
///
/// kills: sessions not consulted (101 admitted) · one role only (101 or 107 admitted) ·
/// the confirmed flag ignored (103, 108 refused) · the other side's flag or ids read (201,
/// 203, 205, 206 refused for the owner; 201 admitted for P1) · the sender's sessions read
/// (301 refused) · a table-wide read (901, the idle owner) · the legacy arm dropped (501) ·
/// any other error text.
#[test]
fn ts2_lock_at_confirm_reject_if_monster_locked_refuses_only_a_confirmed_sides_monster() {
    let fx = crate::native_host_tests::fixture();
    ts2_seed_wrapper_world(&fx);
    let owner = ts0b_id(TS2_OWNER);
    let sender = ts0b_id(TS2_SENDER);
    let p1 = ts0b_id(TS2_P1);
    let sat = ts0b_id(TS2_SAT);
    let idle = ts0b_id(TS2_IDLE);
    let locked: Result<(), String> = Err("monster is in an active trade".to_string());

    let refused = [
        (
            owner,
            101u64,
            "the owner's confirmed opener side of session 1",
        ),
        (
            owner,
            102,
            "the owner's confirmed opener side of session 1, last id",
        ),
        (
            owner,
            106,
            "the owner's confirmed partner side of session 3",
        ),
        (
            owner,
            107,
            "the owner's confirmed partner side of session 3, last id",
        ),
        (p1, 201, "P1's confirmed partner side of session 1"),
        (
            sat,
            601,
            "the saturated owner's confirmed opener side of session 30",
        ),
        (owner, 501, "the owner's own side of legacy offer 50"),
        (owner, 502, "the other side of the owner's legacy offer 50"),
    ];
    for (who, id, place) in refused {
        let got = fx.run_as(sender, |ctx| reject_if_monster_locked(ctx, who, id));
        assert_eq!(
            got, locked,
            "monster {id} sits on {place}, so `reject_if_monster_locked` must refuse it with \
             exactly {locked:?}; it returned {got:?}."
        );
    }

    let admitted = [
        (
            owner,
            103u64,
            "the owner's UNCONFIRMED opener side of session 2",
        ),
        (
            owner,
            108,
            "the owner's UNCONFIRMED partner side of session 4",
        ),
        (
            owner,
            201,
            "P1's confirmed side of session 1, asked about the owner",
        ),
        (
            owner,
            203,
            "P2's confirmed side of session 2, asked about the owner",
        ),
        (
            owner,
            205,
            "P1's unconfirmed side of session 3, asked about the owner",
        ),
        (
            owner,
            206,
            "P2's confirmed side of session 4, asked about the owner",
        ),
        (
            owner,
            301,
            "the sender's confirmed session 10, which the owner is not in",
        ),
        (owner, 901, "the stranger session 20"),
        (owner, 999, "no session and no offer"),
        (p1, 205, "P1's own UNCONFIRMED opener side of session 3"),
        (
            p1,
            106,
            "the owner's confirmed side of session 3, asked about P1",
        ),
        (idle, 101, "a session the idle owner is not in"),
    ];
    for (who, id, place) in admitted {
        let got = fx.run_as(sender, |ctx| reject_if_monster_locked(ctx, who, id));
        assert_eq!(
            got,
            Ok(()),
            "monster {id} sits on {place}; an unconfirmed side locks nothing and another \
             participant's side never locks the asked owner's monster, so it must be admitted; \
             it returned {got:?}."
        );
    }
}

/// `escrowed_item_qty_of` is the legacy escrow plus `owner`'s confirmed session sides.
///
/// The owner, item 7: 100000 (legacy offer 50) + 3 + 10 = 100013; item 9: 50 + 60 = 110;
/// item 8: 0. P1: 40. P2: 2090. P3: 2 + 9 = 11 from the legacy offers, its unconfirmed side
/// of session 30 adds nothing. The sender: 700000. The saturated owner: u32::MAX - 1 + 5,
/// saturating to u32::MAX. The idle owner: 0.
#[test]
fn ts2_lock_at_confirm_escrowed_item_qty_of_adds_the_owners_confirmed_session_sides() {
    let fx = crate::native_host_tests::fixture();
    ts2_seed_wrapper_world(&fx);
    let sender = ts0b_id(TS2_SENDER);
    let cases = [
        (
            TS2_OWNER,
            7u32,
            100_013u32,
            "legacy 100000 + confirmed sides 3 + 10",
        ),
        (TS2_OWNER, 9, 110, "confirmed sides 50 + 60, no legacy"),
        (TS2_OWNER, 8, 0, "item 8 is listed nowhere"),
        (TS2_P1, 7, 40, "P1's confirmed side of session 1 only"),
        (TS2_P2, 7, 2_090, "P2's two confirmed sides"),
        (
            TS2_P3,
            7,
            11,
            "legacy 2 + 9; the unconfirmed side of session 30 adds nothing",
        ),
        (
            TS2_SENDER,
            7,
            700_000,
            "the sender's confirmed side of session 10",
        ),
        (
            TS2_SAT,
            7,
            u32::MAX,
            "legacy u32::MAX - 1 + confirmed 5, saturating",
        ),
        (TS2_IDLE, 7, 0, "the idle owner is in nothing"),
    ];
    for (byte, item_id, want, why) in cases {
        let who = ts0b_id(byte);
        let got = fx.run_as(sender, |ctx| escrowed_item_qty_of(ctx, who, item_id));
        assert_eq!(
            got, want,
            "`escrowed_item_qty_of` for identity byte {byte:#04x}, item {item_id} must be \
             {want} ({why}); it returned {got}."
        );
    }
}

/// `escrowed_currency_of` is the legacy escrow plus `owner`'s confirmed session sides.
///
/// The owner: 7000000 + 5 + 20 = 7000025. P1: 600. P2: 200900. P3: 3 + 9 = 12. The
/// saturated owner: u64::MAX - 1 + 5, saturating to u64::MAX. The idle owner: 0.
#[test]
fn ts2_lock_at_confirm_escrowed_currency_of_adds_the_owners_confirmed_session_sides() {
    let fx = crate::native_host_tests::fixture();
    ts2_seed_wrapper_world(&fx);
    let sender = ts0b_id(TS2_SENDER);
    let cases = [
        (
            TS2_OWNER,
            7_000_025u64,
            "legacy 7000000 + confirmed sides 5 + 20",
        ),
        (TS2_P1, 600, "P1's confirmed side of session 1 only"),
        (TS2_P2, 200_900, "P2's two confirmed sides"),
        (
            TS2_P3,
            12,
            "legacy 3 + 9; the unconfirmed side of session 30 adds nothing",
        ),
        (
            TS2_SAT,
            u64::MAX,
            "legacy u64::MAX - 1 + confirmed 5, saturating",
        ),
        (TS2_IDLE, 0, "the idle owner is in nothing"),
    ];
    for (byte, want, why) in cases {
        let who = ts0b_id(byte);
        let got = fx.run_as(sender, |ctx| escrowed_currency_of(ctx, who));
        assert_eq!(
            got, want,
            "`escrowed_currency_of` for identity byte {byte:#04x} must be {want} ({why}); it \
             returned {got}."
        );
    }
}

/// `escrowed_monster_ids_of` is the legacy ids (both sides of each active offer) plus the
/// ids of `owner`'s confirmed session sides; an unconfirmed side contributes none.
#[test]
fn ts2_lock_at_confirm_escrowed_monster_ids_of_adds_the_owners_confirmed_session_sides() {
    let fx = crate::native_host_tests::fixture();
    ts2_seed_wrapper_world(&fx);
    let sender = ts0b_id(TS2_SENDER);
    let cases: [(u8, Vec<u64>, &str); 6] = [
        (
            TS2_OWNER,
            vec![101, 102, 106, 107, 501, 502],
            "legacy offer 50 (501 502) + confirmed sides of sessions 1 and 3",
        ),
        (TS2_P1, vec![201], "P1's confirmed side of session 1 only"),
        (TS2_P2, vec![203, 206], "P2's two confirmed sides"),
        (
            TS2_P3,
            vec![501, 502, 503, 504],
            "both legacy offers; the unconfirmed side of session 30 adds nothing",
        ),
        (
            TS2_SAT,
            vec![503, 504, 601],
            "legacy offer 51 + the confirmed side of session 30",
        ),
        (TS2_IDLE, vec![], "the idle owner is in nothing"),
    ];
    for (byte, want, why) in cases {
        let who = ts0b_id(byte);
        let got = ts2_sorted(fx.run_as(sender, |ctx| escrowed_monster_ids_of(ctx, who)));
        assert_eq!(
            got, want,
            "`escrowed_monster_ids_of` for identity byte {byte:#04x} must list {want:?} once \
             sorted ({why}); it returned {got:?}."
        );
    }
}

/// `sessions_of` yields every session the owner is in, as opener and as partner, and no
/// session the owner is not in.
///
/// kills: the opener index only · the partner index only · rows read for `ctx.sender()` ·
/// a table-wide read · a constant.
#[test]
fn ts2_lock_at_confirm_sessions_of_yields_the_owners_sessions_in_both_roles() {
    let fx = crate::native_host_tests::fixture();
    ts2_seed_wrapper_world(&fx);
    let sender = ts0b_id(TS2_SENDER);
    let cases: [(u8, Vec<u64>, &str); 5] = [
        (
            TS2_OWNER,
            vec![1, 2, 3, 4],
            "opener of 1 and 2, partner of 3 and 4",
        ),
        (TS2_P1, vec![1, 3], "partner of 1, opener of 3"),
        (TS2_Q1, vec![10, 20], "opener of 20, partner of 10"),
        (TS2_SENDER, vec![10], "opener of 10"),
        (TS2_IDLE, vec![], "in no session"),
    ];
    for (byte, want, why) in cases {
        let who = ts0b_id(byte);
        let got = ts2_sorted(fx.run_as(sender, |ctx| {
            sessions_of(ctx, who)
                .map(|s| s.session_id)
                .collect::<Vec<u64>>()
        }));
        assert_eq!(
            got, want,
            "`sessions_of` for identity byte {byte:#04x} must yield sessions {want:?} ({why}), \
             each once; it yielded {got:?}."
        );
    }
}

/// The refusal a mid-grace caller reads, whichever gated reducer it called: one sentence that
/// is true for movement, dialogue and shopping alike, compared as the literal a player sees.
const TS6B_DELETION_GATED_TEXT: &str =
    "account deletion requested; this action is unavailable until the deletion is cancelled";

/// A mid-grace caller gets the one deletion refusal, word for word, from `enqueue_move`,
/// `talk` and `buy`; the same caller with an `Active` account gets each reducer's
/// ordinary answer instead.
///
/// The caller is joined (`talk` and `buy` check `not joined` before the gate) and has no
/// character, NPC or shop stock, so every admitted call stops at a read: `talk` at the character
/// lookup, `buy` at the shop-reach guard (a caller without a character is not beside a shop).
///
/// kills: a refusal that names specific actions (trades, battles, challenges or any other list);
/// a per-reducer refusal text (move, talk or shop phrasing of its own); a reducer that formats the reason with its own name or
/// prefix; a constant refusal (the `Active` control answers with the ordinary errors).
#[test]
fn a_mid_grace_caller_gets_the_same_reason_from_move_talk_and_buy() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    rb128_seed_player(&fx, me);

    let call = |what: &str| -> Result<(), String> {
        match what {
            "enqueue_move" => crate::movement::enqueue_move(&ctx, game_core::MoveInput::Jump, 1),
            "talk" => crate::npc::talk(&ctx, 1),
            "buy" => crate::economy::buy(&ctx, 1, 1, 1),
            other => panic!("no gated reducer called {other}"),
        }
    };

    let active = crate::accounts::new_account_row(me, String::new(), 0);
    acct.seed(&active);
    for (what, ordinary) in [
        ("talk", "character not found"),
        ("buy", "the shop is not close enough"),
    ] {
        assert_eq!(
            call(what),
            Err(ordinary.to_string()),
            "`{what}` with an Active account must answer with its own ordinary refusal, never the \
             deletion text"
        );
    }

    assert_eq!(acct.remove(me), 1, "fixture: one Active row for the caller");
    acct.seed(&crate::accounts::requested_deletion(active, 1));
    for what in ["enqueue_move", "talk", "buy"] {
        assert_eq!(
            call(what),
            Err(TS6B_DELETION_GATED_TEXT.to_string()),
            "`{what}` refused a mid-grace caller with the wrong text: every gated reducer gives \
             the one sentence that holds for any action, never a text naming specific actions \
             or one of its own"
        );
    }
}

/// A `character` row for `entity_id` standing on `(x, y)` in `zone_id`.
fn ts6b2_character(entity_id: u64, zone_id: u32, x: i32, y: i32) -> crate::schema::Character {
    crate::schema::Character {
        entity_id,
        zone_id,
        tile_x: x,
        tile_y: y,
        facing: game_core::Direction::South,
        action: game_core::ActionState::Idle,
        move_started_at_ms: 0,
        sprite_id: 0,
        acked_seq: 0,
        written_at_ms: 0,
        held: false,
        encounter_hint: None,
    }
}

/// A joined `player` row for `who`, pointing at the character `entity_id`.
fn ts6b2_player(who: spacetimedb::Identity, entity_id: u64) -> crate::schema::Player {
    crate::schema::Player {
        identity: who,
        entity_id,
        name: String::new(),
        online: true,
        discriminator: 0,
        lead_level: 0,
    }
}

/// The one pair-range guard `open_trade_session` and `challenge_pvp` share: true exactly when
/// both identities have a `player` row, both rows' `entity_id`s have a `character` row, and the
/// two characters are in the same zone within Manhattan 2. A missing `player` or `character`
/// row on either side is out of range (false), never an error. Every false case is undone in
/// the same fixture and the pair reads true again, so each false differs from a true in one
/// variable.
///
/// kills: a guard that reads only `a`'s rows (the `b`-side cases), or treats a missing row as
/// in range; a guard that looks the character up by identity bytes rather than through the
/// `player` row's `entity_id` (the re-pointed `entity_id` cases); `<` for `<=` (Manhattan 2);
/// a Chebyshev distance (Manhattan 3 split 2 + 1); a missing zone check (another zone on the
/// same coordinates); an asymmetric rule (both argument orders).
#[test]
fn characters_in_interact_range_treats_a_missing_player_or_character_as_out_of_range() {
    use crate::guards::characters_in_interact_range;
    use crate::schema::{Character, Player};
    const ZONE: u32 = 4;
    const OTHER_ZONE: u32 = 5;

    let fx = crate::native_host_tests::fixture();
    let players = fx.table::<Player>("player", "identity", |r| r.identity);
    let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
    let (a, b) = (ts0b_id(0x61), ts0b_id(0x62));
    let (a_entity, b_entity) = (61u64, 62u64);
    players.seed(&ts6b2_player(a, a_entity));
    players.seed(&ts6b2_player(b, b_entity));
    chars.seed(&ts6b2_character(a_entity, ZONE, 10, 20));

    let ctx = fx.ctx();
    let both_orders = |want: bool, why: &str| {
        assert_eq!(
            characters_in_interact_range(&ctx, a, b),
            want,
            "(a, b): {why}; indexes asked: {:?}",
            fx.requested_indexes()
        );
        assert_eq!(
            characters_in_interact_range(&ctx, b, a),
            want,
            "(b, a): {why}"
        );
    };
    let place_b = |zone: u32, x: i32, y: i32| {
        chars.remove(b_entity);
        chars.seed(&ts6b2_character(b_entity, zone, x, y));
    };

    // Distance and zone, with both rows of both sides present.
    for (x, y, want, why) in [
        (10, 20, true, "the same tile"),
        (11, 20, true, "Manhattan 1"),
        (12, 20, true, "Manhattan 2 on one axis"),
        (9, 21, true, "Manhattan 2 split across both axes"),
        (10, 18, true, "Manhattan 2, negative offset"),
        (13, 20, false, "Manhattan 3 on one axis"),
        (12, 21, false, "Manhattan 3 split 2 + 1 (Chebyshev 2)"),
        (9, 18, false, "Manhattan 3 split 1 + 2, negative offsets"),
    ] {
        place_b(ZONE, x, y);
        both_orders(want, why);
    }
    place_b(OTHER_ZONE, 10, 20);
    both_orders(false, "another zone on the same coordinates");
    place_b(ZONE, 12, 20);
    both_orders(true, "control: back in the zone, at Manhattan 2");

    // a has no player row; then b has none.
    for (who, entity_id, side) in [(a, a_entity, "a"), (b, b_entity, "b")] {
        assert_eq!(players.remove(who), 1, "fixture: {side}'s one player row");
        both_orders(false, &format!("{side} has no player row"));
        players.seed(&ts6b2_player(who, entity_id));
        both_orders(true, &format!("control: {side}'s player row is back"));
    }

    // a's player row points at an entity_id with no character row; then b's does.
    for (who, entity_id, side) in [(a, a_entity, "a"), (b, b_entity, "b")] {
        assert_eq!(players.remove(who), 1, "fixture: {side}'s one player row");
        players.seed(&ts6b2_player(who, 99));
        both_orders(
            false,
            &format!("{side}'s player row points at entity 99, which has no character row"),
        );
        assert_eq!(players.remove(who), 1, "fixture: {side}'s player row");
        players.seed(&ts6b2_player(who, entity_id));
        both_orders(true, &format!("control: {side} points home again"));
    }

    // b's character row is gone outright (its player row stays).
    assert_eq!(chars.remove(b_entity), 1, "fixture: b's character row");
    both_orders(false, "b's character row is gone");

    // A joined player with a character is in range of itself; without one it is not.
    assert!(
        characters_in_interact_range(&ctx, a, a),
        "a joined player with a character is in range of itself"
    );
    assert_eq!(chars.remove(a_entity), 1, "fixture: a's character row");
    assert!(
        !characters_in_interact_range(&ctx, a, a),
        "a player with no character row is out of range even of itself"
    );
}

// --- a character whose tile is ahead of the present -------------------------------

/// The server time the tile-time tests read at.
const TILE_NOW: i64 = 1_750_000_000_000;

/// The `move_intent` row of `entity_id` on (2, 1): its tile changed in a slot starting at
/// `tile_at`, its latest slot, of kind `kind`, starts at `slot_at`; it owes no effect.
fn tile_intent(
    entity_id: u64,
    tile_at: i64,
    slot_at: i64,
    kind: game_core::MoveKind,
) -> crate::schema::MoveIntent {
    crate::schema::MoveIntent {
        entity_id,
        last_input_seq: 0,
        lock_allowance: 0,
        pending_relocation: None,
        held: None,
        held_until_ms: 0,
        pos: Some(game_core::TilePos { x: 2, y: 1 }),
        zone_id: 0,
        facing: game_core::Direction::East,
        action: game_core::ActionState::Idle,
        slot_start_ms: slot_at,
        slot_dur_ms: kind.dur_ms(),
        prev_kind: Some(kind),
        stepped_since_press: false,
        pending_effect: None,
        prev_slot_start_ms: slot_at,
        run_open: false,
        event_debt: 0,
        event_debt_at_ms: 0,
        tile_slot_start_ms: tile_at,
    }
}

const TILE_TURN: game_core::MoveKind = game_core::MoveKind::Turn(game_core::Direction::East);

/// The standing of a character whose private row is `intent`, its `character` row at rest.
fn tile_standing(intent: &crate::schema::MoveIntent) -> crate::guards::Standing {
    crate::guards::standing(&ts6b2_character(intent.entity_id, 0, 2, 1), Some(intent))
}

/// After a step, step, turn, turn chain the tile is early until the second step's slot starts
/// within 150 ms, while the turns behind it are still ahead.
#[test]
fn an_unarrived_step_with_two_turns_after_it_is_early_until_its_lead_rb171_c2_1() {
    let stands = tile_standing(&tile_intent(1, TILE_NOW + 200, TILE_NOW + 550, TILE_TURN));
    for (now, want) in [(TILE_NOW + 49, true), (TILE_NOW + 50, false)] {
        assert_eq!(stands.tile_is_early(now), want, "at {now}");
        assert!(stands.is_moving(now), "at {now}: the latest slot is ahead");
    }
}

/// Turns, bumps and jumps in place ahead of the present leave a tile reached long ago, or one
/// with no time on record, not early.
#[test]
fn moves_on_one_tile_do_not_make_the_tile_early_rb171_c2_1() {
    use game_core::{Direction, MoveKind};
    for kind in [TILE_TURN, MoveKind::Bump(Direction::East), MoveKind::Jump] {
        for tile_at in [0, TILE_NOW - 60_000] {
            let stands = tile_standing(&tile_intent(1, tile_at, TILE_NOW + 450, kind));
            assert!(
                stands.is_moving(TILE_NOW),
                "PRECONDITION: {kind:?}: the latest slot is ahead"
            );
            assert!(
                !stands.tile_is_early(TILE_NOW),
                "{kind:?}, tile changed at {tile_at}"
            );
        }
    }
}

/// A tile slot starting 150 ms after now is not early and one starting 151 ms after is, whether
/// it is the latest slot or a turn follows it.
#[test]
fn a_tile_is_early_from_151_ms_ahead_rb171_c2_1() {
    let step = game_core::MoveKind::Step(game_core::Direction::East);
    for (lead, want) in [(150, false), (151, true)] {
        let at = TILE_NOW + lead;
        for (slot_at, kind) in [(at, step), (at + 200, TILE_TURN)] {
            assert_eq!(
                tile_standing(&tile_intent(1, at, slot_at, kind)).tile_is_early(TILE_NOW),
                want,
                "tile slot {lead} ms ahead, then {kind:?}"
            );
        }
    }
}

/// A warp or an encounter countdown still owed makes the tile early however long ago it changed.
#[test]
fn an_owed_effect_makes_the_tile_early_rb171_c2_1() {
    use crate::schema::{EffectKind, MoveIntent, PendingEffect};
    let past = TILE_NOW - 60_000;
    let rested = || tile_intent(1, past, past, TILE_TURN);
    assert!(
        !tile_standing(&rested()).tile_is_early(TILE_NOW),
        "control: no effect owed"
    );
    for kind in [EffectKind::Warp, EffectKind::Encounter] {
        let owing = MoveIntent {
            pending_effect: Some(PendingEffect {
                kind,
                due_ms: past,
                slot_ms: past,
            }),
            ..rested()
        };
        assert!(tile_standing(&owing).tile_is_early(TILE_NOW), "{kind:?}");
    }
}

/// A character with no walk state is judged on its `character` row's move start; the tile time
/// of an intent row that holds no tile is not read.
#[test]
fn with_no_walk_state_the_tile_time_is_the_character_rows_rb171_c2_1() {
    use crate::guards::standing;
    use crate::schema::{Character, MoveIntent};
    for (lead, unread_tile_at, want) in [(150, TILE_NOW + 400, false), (151, 1, true)] {
        let ch = Character {
            move_started_at_ms: TILE_NOW + lead,
            ..ts6b2_character(1, 0, 2, 1)
        };
        let unseeded = MoveIntent {
            pos: None,
            ..tile_intent(1, unread_tile_at, unread_tile_at, TILE_TURN)
        };
        for (label, intent) in [("no row", None), ("a row with no tile", Some(&unseeded))] {
            let stands = standing(&ch, intent);
            assert_eq!(
                stands.tile_slot_start_ms,
                TILE_NOW + lead,
                "{label}: the character row's move start"
            );
            assert_eq!(
                stands.tile_is_early(TILE_NOW),
                want,
                "{label}: {lead} ms ahead"
            );
        }
    }
}

/// A standing read from the walk state carries the intent row's tile time, not its latest slot's
/// start or the `character` row's move start.
#[test]
fn a_standing_carries_the_intent_rows_tile_time_rb171_c2_1() {
    let ch = crate::schema::Character {
        move_started_at_ms: TILE_NOW + 33,
        ..ts6b2_character(1, 0, 2, 1)
    };
    let intent = tile_intent(1, TILE_NOW + 11, TILE_NOW + 22, TILE_TURN);
    assert_eq!(
        crate::guards::standing(&ch, Some(&intent)).tile_slot_start_ms,
        TILE_NOW + 11
    );
}

/// A pair is early when either player's tile is, whichever argument it is; two players turning
/// on their tiles are not; a player with no `player` row or no `character` row is not early.
#[test]
fn either_tile_is_early_reads_both_players_tile_times_rb171_c2_1() {
    use crate::guards::{either_tile_is_early, standing_of};
    use crate::schema::{Character, MoveIntent, Player};
    let fx = crate::native_host_tests::fixture();
    let players = fx.table::<Player>("player", "identity", |r| r.identity);
    let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
    let intents = fx.table_keyed::<MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id);
    let (a, b) = (ts0b_id(0x71), ts0b_id(0x72));
    let (a_entity, b_entity) = (71u64, 72u64);
    let set_tile_time = |entity_id: u64, tile_at: i64| {
        intents.remove(entity_id);
        // The second turn behind a step that starts 151 ms ahead.
        intents.seed(&tile_intent(entity_id, tile_at, TILE_NOW + 501, TILE_TURN));
    };
    for (who, entity_id) in [(a, a_entity), (b, b_entity)] {
        players.seed(&ts6b2_player(who, entity_id));
        chars.seed(&ts6b2_character(entity_id, 0, 2, 1));
        set_tile_time(entity_id, 0);
    }
    let ctx = fx.ctx_at(spacetimedb::Timestamp::from_micros_since_unix_epoch(
        TILE_NOW * 1_000,
    ));

    for who in [a, b] {
        assert!(
            standing_of(&ctx, who).is_some_and(|stands| stands.is_moving(TILE_NOW)),
            "PRECONDITION: the latest slot of each is ahead"
        );
    }
    assert!(!either_tile_is_early(&ctx, a, b), "both turn in place");

    set_tile_time(a_entity, TILE_NOW + 151);
    assert!(either_tile_is_early(&ctx, a, b), "only a's tile is early");
    set_tile_time(a_entity, 0);
    set_tile_time(b_entity, TILE_NOW + 151);
    assert!(either_tile_is_early(&ctx, a, b), "only b's tile is early");

    assert_eq!(chars.remove(b_entity), 1, "fixture: b's character row");
    assert!(
        !either_tile_is_early(&ctx, a, b),
        "b has no character row: not early"
    );
    chars.seed(&ts6b2_character(b_entity, 0, 2, 1));
    assert!(
        either_tile_is_early(&ctx, a, b),
        "control: b's character row is back"
    );
    assert_eq!(players.remove(b), 1, "fixture: b's player row");
    assert!(
        !either_tile_is_early(&ctx, a, b),
        "b has no player row: not early"
    );
}

/// A caller's own reach is judged on its latest slot: a turn that starts more than 150 ms ahead
/// refuses it "moving" though its tile changed long ago, and one 150 ms ahead does not.
#[test]
fn a_callers_own_reach_is_judged_on_its_latest_slot_rb171_c2_1() {
    use crate::guards::{standing_for_reach, ERR_MOVING};
    use crate::schema::{Character, MoveIntent, Player};
    let fx = crate::native_host_tests::fixture();
    let players = fx.table::<Player>("player", "identity", |r| r.identity);
    let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
    let intents = fx.table_keyed::<MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id);
    let (who, entity_id) = (ts0b_id(0x73), 73u64);
    players.seed(&ts6b2_player(who, entity_id));
    chars.seed(&ts6b2_character(entity_id, 0, 2, 1));
    let ctx = fx.ctx_at(spacetimedb::Timestamp::from_micros_since_unix_epoch(
        TILE_NOW * 1_000,
    ));
    for (lead, want) in [
        (150, Ok(true)),
        (151, Err(ERR_MOVING.to_string())),
        (450, Err(ERR_MOVING.to_string())),
    ] {
        intents.remove(entity_id);
        intents.seed(&tile_intent(
            entity_id,
            TILE_NOW - 60_000,
            TILE_NOW + lead,
            TILE_TURN,
        ));
        assert_eq!(
            standing_for_reach(&ctx, "buy", who).map(|stands| stands.is_some()),
            want,
            "the latest turn starts {lead} ms ahead"
        );
    }
}

/// `release_move` refuses a deletion-gated caller (the positive control is Ok: no player row).
#[test]
fn release_move_refuses_only_a_deletion_gated_caller_wr261204_w_redteam() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    let call = || crate::movement::release_move(&ctx);
    rb128_assert_refused_only_while_gated(
        "release_move",
        &fx,
        &acct,
        me,
        &call,
        Ok(()),
        &rb128_no_row_oracle,
    );
}
