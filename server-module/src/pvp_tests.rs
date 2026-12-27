//! `pvp` server-module tests — PvP spine, the challenge TTL reaper,
//! settlement/rating and the ranked account gate.
//!
//! The pure ranked-gate predicates are tested directly; every
//! reducer, reaper and settlement path runs SHIPPED under the in-memory native
//! host (`native_host_tests`) in the suite at the bottom of this file.
//! The schedule tables being private is the generated-bindings
//! surface (evals/client-surface-privacy.eval.mjs).

// ---------------------------------------------------------------------------
// the full 8-row truth table of `ranked_account_gate`.
//
// Signature:
//   fn ranked_account_gate(enforced: bool, caller_has_account: bool,
//                          opponent_has_account: bool) -> Result<(), &'static str>
//
// Every row asserts the FULL `Result` value, not just `is_err()` — the rows are
// distinguishable ONLY by which reason comes back, which is exactly what makes
// an argument swap or a merged reason detectable.
//
// TEETH: mutation-register rows 6 (body -> always `Ok(())`) and 7 (swap the two
//        reason arms).
//        NOT row 10 (reword a const): this test binds BOTH sides of every
//        comparison to the same consts, so it is deliberately value-AGNOSTIC —
//        a reworded reason still satisfies it.
// ---------------------------------------------------------------------------

#[test]
fn ea_ra_01_ranked_account_gate_truth_table() {
    // Named alias so clippy::type_complexity stays quiet on the table's type.
    type RaRow = (bool, bool, bool, Result<(), &'static str>, &'static str);

    let caller_reason = super::ERR_RANKED_REQUIRES_ACCOUNT;
    let opponent_reason = super::ERR_RANKED_OPPONENT_NEEDS_ACCOUNT;

    // (enforced, caller_has_account, opponent_has_account, expected, why)
    let rows: [RaRow; 8] = [
        // --- enforcement INERT: the gate is transparent in all four shapes.
        // inert means enforcement OFF (availability-biased), NOT
        // fail-closed. Enforcement reads accounts::PRODUCTION_LOGIN_ISSUERS,
        // which is the .invalid placeholder (ALLOWED_ISSUERS is the build's
        // own list; a test build holds the two dev issuers there), so bricking PvP for every identity in every
        // environment would protect nobody.
        (
            false,
            false,
            false,
            Ok(()),
            "inert: both guests must still play",
        ),
        (
            false,
            false,
            true,
            Ok(()),
            "inert: guest caller must still play",
        ),
        (
            false,
            true,
            false,
            Ok(()),
            "inert: guest opponent must still play",
        ),
        (
            false,
            true,
            true,
            Ok(()),
            "inert: account holders unaffected",
        ),
        // --- enforcement ACTIVE.
        // PRECEDENCE pin: when BOTH sides are guests the CALLER leg wins. The
        // parked client affordance keys its sign-in CTA off the caller-side
        // string; returning the opponent reason here would prompt the caller to
        // sign in on behalf of someone else.
        (
            true,
            false,
            false,
            Err(caller_reason),
            "active + both guests: caller leg is evaluated FIRST (precedence pin)",
        ),
        (
            true,
            false,
            true,
            Err(caller_reason),
            "active + guest caller vs account-holder opponent: caller reason",
        ),
        (
            true,
            true,
            false,
            Err(opponent_reason),
            "active + account holder vs guest: OPPONENT reason (distinct string, D5)",
        ),
        (
            true,
            true,
            true,
            Ok(()),
            "active: both hold accounts (EARS-2)",
        ),
    ];

    for (enforced, caller_has, opponent_has, expected, why) in rows {
        assert_eq!(
            super::ranked_account_gate(enforced, caller_has, opponent_has),
            expected,
            "EA-RA-01 FAIL (ADR-0189 D5, EARS-1/EARS-2) — row (enforced={enforced}, \
             caller_has_account={caller_has}, opponent_has_account={opponent_has}): {why}. \
             The assertion compares the WHOLE Result, so an always-Ok body, a swapped pair \
             of reason arms, and a single merged reason are each caught here and nowhere \
             else — the source-scan pins can only see the CALL, never the decision."
        );
    }
}

// ---------------------------------------------------------------------------
// the inert-until-activation CANARY.
//
// `accounts::PRODUCTION_LOGIN_ISSUERS`, which `ranked_enforcement_active()`
// reads, is the fail-closed RFC-2606 `.invalid` placeholder under
// ADR-0182 D18's hard sequencing gate, and the only path that creates an
// `account` row sits behind it — so no identity in ANY environment can be an
// account holder today, and enforcement must be OFF. This canary self-expires
// the moment OQ1/13r-c-2 lands a real issuer, and its message carries the
// checklist the flipping slice must complete first.
//
// TEETH: mutation-register row 9 — weakening `issuers_configured` to
//        `!issuers.is_empty()` activates enforcement on TODAY's placeholder
//        allowlist, which would disable PvP everywhere and red three CI
//        merge-gate e2e specs. This canary catches it in-crate first.
// ---------------------------------------------------------------------------

#[test]
fn ea_ra_06a_ranked_enforcement_inert_until_activation_canary() {
    assert!(
        !super::ranked_enforcement_active(),
        "EA-RA-06a CANARY FIRED (ADR-0189 D6): ranked account enforcement is now ACTIVE. \
         Either accounts::PRODUCTION_LOGIN_ISSUERS gained a real issuer (OQ1 / 13r-c-2 landed — \
         expected, and this canary is doing its job), or pvp.rs's local placeholder const \
         drifted from accounts.rs's value (a bug — drift flips enforcement ON, which is \
         why the drift cannot be silent). Before this test may be deleted, the ACTIVATION \
         CHECKLIST must be complete: (1) ship the EARS-3 client affordance — the \
         account-required prompt in client/src/ui/pvpModel.ts + pvpView.ts wired through \
         client/src/main.ts, reusing the claim-prompt shape; without it a guest sees only \
         the raw reject string via sendGuarded. (2) Convert the three guest-PvP e2e specs \
         (client/e2e/pvp-full.spec.ts, pvp-side-b.spec.ts, ranked-forfeit.spec.ts) to \
         account-holding identities — evals/account-e2e.eval.mjs's patchAllowedIssuers \
         apparatus is the starting point; they are ci.yml merge gates and will red \
         otherwise. (3) Remove the deployment conditional AND this canary, and update \
         docs/adr/0189-ranked-requires-account.md to record the activation. (4) Regenerate \
         the knowledge bundle (`just knowledge`). (5) Confirm no ongoing PvP battle \
         STRADDLES the flip and settle the ladder-wipe question: ADR-0189 D7's accepted \
         residual is that battles in flight at activation settle RATED, and guest `profile` \
         rows persist (nothing deletes them; `rekey_profile` tombstones in place), so a \
         guest-earned rating can survive the flip and be imported by a later claim. Decide \
         DELIBERATELY whether to drain in-flight battles, wipe the ladder, or accept it — \
         and record the decision in ADR-0189. Do NOT silence this assertion."
    );
}

/// The ranked gate reads the production issuer list, not the build's own: a
/// test build lists the two dev issuers, and that list reads as configured,
/// so a gate keyed on it would be active in every test build.
#[test]
fn acs6_ranked_gate_reads_the_production_list() {
    assert!(
        !super::ranked_enforcement_active(),
        "the ranked gate is inert in every build until the production issuer is real"
    );
    assert!(
        super::issuers_configured(crate::accounts::DEV_LOGIN_ISSUERS),
        "fixture: the dev issuer list reads as configured, so the gate would switch on had it \
         read a list holding the dev issuers"
    );
    assert!(
        !super::issuers_configured(crate::accounts::PRODUCTION_LOGIN_ISSUERS),
        "the production list is the fail-closed placeholder"
    );
}

// ---------------------------------------------------------------------------
// the `issuers_configured` matrix.
//
// ANY-semantics with EXACT equality against the committed placeholder:
//   [placeholder]            -> false  (today's tree: inert)
//   []                       -> false  (no issuer can mint an account)
//   [real]                   -> true   (activation)
//   [real, placeholder]      -> true   (MIXED enforces: fail-closed for ranked
//                                       integrity — a leftover placeholder must
//                                       not disarm the gate once real accounts
//                                       exist)
//   [real host whose name contains .invalid] -> true (substring non-trap)
//
// TEETH: a substring sniff (`contains(".invalid")`) fails the last row; an
//        ALL-semantics predicate fails the mixed row; `!issuers.is_empty()`
//        fails the first row (and row 9 of the mutation register).
// ---------------------------------------------------------------------------

#[test]
fn ea_ra_06b_issuers_configured_matrix() {
    let placeholder = "https://auth.monster-realm.invalid/";
    let real = "https://auth.monster-realm.example/";
    let real_with_invalid_substring = "https://auth.invalid-corp.example/";

    assert!(
        !super::issuers_configured(&[placeholder]),
        "EA-RA-06b FAIL (ADR-0189 D6): the committed `.invalid` placeholder allowlist must \
         read as NOT configured — this is today's tree, and enforcement must stay inert. \
         If this row fails while the others pass, pvp.rs's RANKED_PLACEHOLDER_ISSUER has \
         DRIFTED from accounts.rs's PRODUCTION_LOGIN_ISSUERS value (SSOT: accounts.rs)."
    );
    assert!(
        !super::issuers_configured(&[]),
        "EA-RA-06b FAIL (ADR-0189 D6): an EMPTY allowlist must read as NOT configured. No \
         issuer can mint an account, so enforcing would brick ranked play for everyone \
         while protecting nobody — inert is the availability-biased answer."
    );
    assert!(
        super::issuers_configured(&[real]),
        "EA-RA-06b FAIL (ADR-0189 D6): a real issuer must read as configured — this is the \
         activation trigger. If this row fails the gate can never turn on."
    );
    assert!(
        super::issuers_configured(&[real, placeholder]),
        "EA-RA-06b FAIL (ADR-0189 D6): a MIXED allowlist (real issuer plus a leftover \
         placeholder) must ENFORCE. ANY-semantics, not ALL: once real accounts exist, a \
         forgotten placeholder entry must not disarm the ranked gate."
    );
    assert!(
        super::issuers_configured(&[real_with_invalid_substring]),
        "EA-RA-06b FAIL (ADR-0189 D6): a REAL issuer whose host merely contains \
         `.invalid` must read as configured. The predicate is exact equality against the \
         committed placeholder, never a substring sniff — a substring sniff would silently \
         keep enforcement off for a legitimate deployment."
    );
}

// ===========================================================================
// Native-host behavioural suite (debloat Phase 2: EV-pvp-handshake-guards,
// EV-pvp-challenge-reaper, EV-pvp-deadline-disconnect, ST-pvp_tests#reducer-guards,
// ST-pvp_tests#settle-rating, EV-ranking-security#rating-integrity).
//
// Every reducer runs through `Fixture::run_as(_at)` with a real sender, against the
// tables it reads through their real indexes. HOST LIMIT: no transaction rollback,
// so every refusal is asserted as refusal BEFORE any write (the whole PvP store
// byte-identical). Schedule-table privacy is the bindings surface
// (client-surface-privacy A/B).
// ===========================================================================

use crate::native_host_tests::{fixture as pv_fixture, Fixture as PvFixture, Handle as PvHandle};
use crate::schema::{
    Account as PvAccount, Battle as PvBattle, BattleChallenge as PvChallenge,
    ChallengeStatus as PvStatus, Character as PvCharacter, Monster as PvMonster,
    MonsterPub as PvMonsterPub, Player as PvPlayer, Profile as PvProfile,
};
use game_core::BattleOutcome as PvOutcome;
use spacetimedb::{Identity as PvId, ScheduleAt as PvAt, Timestamp as PvTs};

const PV_T0: i64 = 1_750_000_000_000;
const PV_WILD: PvId = crate::WILD_IDENTITY;

fn pv_a() -> PvId {
    PvId::from_byte_array([0xA1; 32])
}
fn pv_b() -> PvId {
    PvId::from_byte_array([0xB2; 32])
}
fn pv_c() -> PvId {
    PvId::from_byte_array([0xC3; 32])
}
fn pv_d() -> PvId {
    PvId::from_byte_array([0xD4; 32])
}
fn pv_module() -> PvId {
    PvId::from_byte_array([0xDD; 32])
}
fn pv_at(ms: i64) -> PvTs {
    PvTs::from_micros_since_unix_epoch(ms * 1000)
}

fn pv_monster(monster_id: u64, owner: PvId, party_slot: u8) -> PvMonster {
    PvMonster {
        monster_id,
        owner_identity: owner,
        species_id: 1,
        nickname: format!("m{monster_id}"),
        level: 7,
        xp: 0,
        iv_hp: 1,
        iv_attack: 2,
        iv_defense: 3,
        iv_speed: 4,
        iv_sp_attack: 5,
        iv_sp_defense: 6,
        nature_kind: game_core::NatureKind::Hardy,
        ev_hp: 1,
        ev_attack: 2,
        ev_defense: 3,
        ev_speed: 4,
        ev_sp_attack: 5,
        ev_sp_defense: 6,
        stat_hp: 40,
        stat_attack: 20,
        stat_defense: 20,
        stat_speed: 20,
        stat_sp_attack: 20,
        stat_sp_defense: 20,
        current_hp: 33,
        party_slot,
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

fn pv_mon(hp: u16) -> game_core::BattleMonster {
    game_core::BattleMonster {
        species_id: 1,
        affinity: game_core::Affinity::Fire,
        level: 7,
        current_hp: hp,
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
    }
}

/// A battle with the given teams (HP per slot). `party`/`opp` monster ids are
/// deliberately unseeded, so the HP write-backs skip them (no rows to rewrite).
fn pv_battle(
    battle_id: u64,
    player: PvId,
    opponent: PvId,
    outcome: PvOutcome,
    a_hp: &[u16],
    b_hp: &[u16],
) -> PvBattle {
    PvBattle {
        battle_id,
        player_identity: player,
        opponent_identity: opponent,
        state: game_core::BattleState {
            side_a: game_core::BattleSide {
                active: 0,
                team: a_hp.iter().map(|&h| pv_mon(h)).collect(),
            },
            side_b: game_core::BattleSide {
                active: 0,
                team: b_hp.iter().map(|&h| pv_mon(h)).collect(),
            },
            outcome,
            turn_number: 1,
            weather: None,
        },
        party_monster_ids: (0..a_hp.len() as u64).map(|i| 7000 + i).collect(),
        opponent_monster_ids: (0..b_hp.len() as u64).map(|i| 8000 + i).collect(),
        created_at_ms: PV_T0,
    }
}

fn pv_challenge(id: u64, challenger: PvId, target: PvId, status: PvStatus) -> PvChallenge {
    PvChallenge {
        challenge_id: id,
        challenger,
        target,
        challenger_party_ids: vec![11],
        status,
        created_at_ms: PV_T0,
        format: 0,
    }
}

/// Where a character stands: (zone, tile x, tile y).
type PvTile = (u32, i32, i32);
/// The one tile `PvWorld::join` stands every joined player's character on.
const PV_HERE: PvTile = (crate::ZONE_0, 1, 1);
/// A character's tile and what it is doing.
type PvPose = (PvTile, game_core::ActionState);

/// The character `entity_id` `PvWorld::join` writes on `who`'s `player` row.
fn pv_entity(who: PvId) -> u64 {
    u64::from(who.to_byte_array()[0])
}

/// Every table the PvP / ranking surface reads or writes, under each index it uses.
struct PvWorld<'a> {
    players: PvHandle<'a, PvPlayer>,
    characters: PvHandle<'a, PvCharacter, u64>,
    accounts: PvHandle<'a, PvAccount>,
    battles: PvHandle<'a, PvBattle, u64>,
    challenges: PvHandle<'a, PvChallenge, u64>,
    reapers: PvHandle<'a, super::BattleChallengeReaperSchedule, u64>,
    monsters: PvHandle<'a, PvMonster, u64>,
    pubs: PvHandle<'a, PvMonsterPub, u64>,
    profiles: PvHandle<'a, PvProfile>,
}

/// `content = true` seeds species 1 (one learnable skill 1) for the accept path. The
/// settle tests leave it unseeded: a SideAWins write-back then stops at the missing
/// loser species (log-and-continue) before any XP/currency, so they exercise the
/// rating funnel without pinning the deferred side-B reward asymmetry.
fn pv_world(fx: &PvFixture, content: bool) -> PvWorld<'_> {
    use crate::schema::{SkillRow, SpeciesRow};
    let battles = fx
        .table_keyed::<PvBattle, u64>("battle", "battle_id", |r| r.battle_id)
        .writable()
        .unique()
        .auto_inc(|r| r.battle_id, |r, id| r.battle_id = id);
    let _ = fx.table::<PvBattle>("battle", "player_identity", |r| r.player_identity);
    let _ = fx.table::<PvBattle>("battle", "opponent_identity", |r| r.opponent_identity);
    let challenges = fx
        .table_keyed::<PvChallenge, u64>("battle_challenge", "challenge_id", |r| r.challenge_id)
        .writable()
        .unique()
        .auto_inc(|r| r.challenge_id, |r, id| r.challenge_id = id);
    let _ = fx.table::<PvChallenge>("battle_challenge", "challenger", |r| r.challenger);
    let _ = fx.table::<PvChallenge>("battle_challenge", "target", |r| r.target);
    let reapers = fx
        .table_keyed::<super::BattleChallengeReaperSchedule, u64>(
            "battle_challenge_reaper_schedule",
            "scheduled_id",
            |r| r.scheduled_id,
        )
        .writable()
        .unique()
        .auto_inc(|r| r.scheduled_id, |r, id| r.scheduled_id = id);
    let _ = fx.table_keyed::<super::BattleChallengeReaperSchedule, u64>(
        "battle_challenge_reaper_schedule",
        "challenge_id",
        |r| r.challenge_id,
    );
    let monsters = fx
        .table_keyed::<PvMonster, u64>("monster", "monster_id", |r| r.monster_id)
        .writable()
        .unique();
    let pubs = fx
        .table_keyed::<PvMonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
        .writable()
        .unique();
    let profiles = fx
        .table::<PvProfile>("profile", "identity", |r| r.identity)
        .writable()
        .unique();
    // A rated settle ends by checking the leaderboard membership, and rescans it when it can
    // have changed.
    let _ = fx.ladder();
    let _ = fx
        .table_keyed::<crate::playtest::PlaytestEvent, u64>("playtest_event", "event_id", |r| {
            r.event_id
        })
        .writable()
        .unique()
        .auto_inc(|r| r.event_id, |r, id| r.event_id = id);
    let _ = fx
        .table_keyed::<crate::schema::TypeRelationRow, u64>("type_relation_row", "id", |r| r.id)
        .scannable();
    let _ = fx.table::<crate::schema::TradeOffer>("trade_offer", "initiator", |r| r.initiator);
    let _ =
        fx.table::<crate::schema::TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
    let species = fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id);
    let skills = fx
        .table_keyed::<SkillRow, u32>("skill_row", "id", |r| r.id)
        .scannable();
    if content {
        species.seed(&SpeciesRow {
            id: 1,
            name: "Pv".to_string(),
            base_hp: 40,
            base_attack: 20,
            base_defense: 20,
            base_speed: 20,
            base_sp_attack: 20,
            base_sp_defense: 20,
            affinity: game_core::Affinity::Fire,
            learnable_skill_ids: vec![1],
            ability: None,
            tier: 0,
        });
        skills.seed(&SkillRow {
            id: 1,
            name: "Pv".to_string(),
            affinity: game_core::Affinity::Fire,
            power: 40,
            accuracy: 100,
            pp: 10,
        });
    }
    let w = PvWorld {
        players: fx.table::<PvPlayer>("player", "identity", |r| r.identity),
        // `unique` keeps the primary-key constraint a world registered underneath this one
        // (`pv_accept_world`'s tactical world) already set on the same index.
        characters: fx
            .table_keyed::<PvCharacter, u64>("character", "entity_id", |r| r.entity_id)
            .unique(),
        accounts: fx.table::<PvAccount>("account", "identity", |r| r.identity),
        battles,
        challenges,
        reapers,
        monsters,
        pubs,
        profiles,
    };
    w.join(pv_a(), true);
    w.join(pv_b(), true);
    w
}

impl PvWorld<'_> {
    /// Joined, with a character on the shared tile `PV_HERE`.
    fn join(&self, who: PvId, online: bool) {
        self.join_as(who, pv_entity(who), online);
        self.place(pv_entity(who), PV_HERE);
    }
    /// A `player` row for `who` naming character `entity_id`; no character row.
    fn join_as(&self, who: PvId, entity_id: u64, online: bool) {
        self.players.seed(&PvPlayer {
            identity: who,
            entity_id,
            name: format!("p{:02x}", who.to_byte_array()[0]),
            online,
            discriminator: 0,
            lead_level: 0,
        });
    }
    /// Replace `who`'s `player` row with one naming character `entity_id`; character rows stay.
    fn rejoin_as(&self, who: PvId, entity_id: u64, online: bool) {
        assert_eq!(self.players.remove(who), 1, "rejoin_as: no player row");
        self.join_as(who, entity_id, online);
    }
    /// A character row `entity_id` standing at `at`, Idle.
    fn place(&self, entity_id: u64, at: PvTile) {
        self.place_posed(entity_id, (at, game_core::ActionState::Idle));
    }
    /// A character row `entity_id` in `pose`: its tile and its action.
    fn place_posed(&self, entity_id: u64, pose: PvPose) {
        let ((zone_id, tile_x, tile_y), action) = pose;
        self.characters.seed(&PvCharacter {
            entity_id,
            zone_id,
            tile_x,
            tile_y,
            facing: game_core::Direction::South,
            action,
            move_started_at_ms: 0,
            sprite_id: 0,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
    }
    /// Replace `who`'s character (the one its `player` row names) with one in `pose`.
    fn pose(&self, who: PvId, pose: PvPose) {
        let entity_id = self.entity_of(who);
        assert_eq!(
            self.characters.remove(entity_id),
            1,
            "pose: no character {entity_id}"
        );
        self.place_posed(entity_id, pose);
    }
    /// The character `entity_id` on `who`'s `player` row.
    fn entity_of(&self, who: PvId) -> u64 {
        self.players
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .map(|p| p.entity_id)
            .expect("entity_of: no player row")
    }
    /// Move character row `entity_id` to `at`.
    fn move_entity(&self, entity_id: u64, at: PvTile) {
        assert_eq!(
            self.characters.remove(entity_id),
            1,
            "move_entity: no character {entity_id}"
        );
        self.place(entity_id, at);
    }
    /// Move `who`'s character (the one its `player` row names) to `at`.
    fn move_to(&self, who: PvId, at: PvTile) {
        self.move_entity(self.entity_of(who), at);
    }
    /// Delete `who`'s character (the one its `player` row names); the `player` row stays.
    fn unplace(&self, who: PvId) {
        assert_eq!(
            self.characters.remove(self.entity_of(who)),
            1,
            "unplace: no character"
        );
    }
    /// Every challenge row as (challenger, target, status), in store order.
    fn sent(&self) -> Vec<(PvId, PvId, PvStatus)> {
        self.challenges
            .rows()
            .iter()
            .map(|c| (c.challenger, c.target, c.status))
            .collect()
    }
    fn monster(&self, id: u64, owner: PvId, party_slot: u8) {
        let m = pv_monster(id, owner, party_slot);
        self.pubs.seed(&crate::marshal::pub_from_monster(&m, 0));
        self.monsters.seed(&m);
    }
    /// A mid-grace (deletion-gated) account for `who`.
    fn deleting(&self, who: PvId) {
        self.accounts.seed(&crate::accounts::requested_deletion(
            crate::accounts::new_account_row(who, String::new(), 0),
            1,
        ));
    }
    fn reaper(&self, scheduled_id: u64, challenge_id: u64) {
        self.reapers.seed(&super::BattleChallengeReaperSchedule {
            scheduled_id,
            scheduled_at: PvAt::Time(pv_at(PV_T0 + game_core::CHALLENGE_TTL_MS)),
            challenge_id,
        });
    }
    fn battle(&self, id: u64) -> Option<PvBattle> {
        self.battles.rows().into_iter().find(|b| b.battle_id == id)
    }
    fn challenge_ids(&self) -> Vec<u64> {
        let mut v: Vec<u64> = self
            .challenges
            .rows()
            .iter()
            .map(|c| c.challenge_id)
            .collect();
        v.sort_unstable();
        v
    }
    fn reaper_challenge_ids(&self) -> Vec<u64> {
        let mut v: Vec<u64> = self.reapers.rows().iter().map(|r| r.challenge_id).collect();
        v.sort_unstable();
        v
    }
    fn profile(&self, who: PvId) -> Option<(i32, u32, u32)> {
        self.profiles
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .map(|p| (p.rating, p.wins, p.losses))
    }
    /// The whole PvP store as bytes: a refusal must leave it identical.
    fn snapshot(&self) -> Vec<Vec<u8>> {
        use spacetimedb::sats::bsatn::to_vec;
        vec![
            to_vec(&self.battles.rows()).unwrap(),
            to_vec(&self.challenges.rows()).unwrap(),
            to_vec(&self.reapers.rows()).unwrap(),
            to_vec(&self.monsters.rows()).unwrap(),
            to_vec(&self.pubs.rows()).unwrap(),
            to_vec(&self.profiles.rows()).unwrap(),
            to_vec(&self.characters.rows()).unwrap(),
        ]
    }
}

type PvSetup = fn(&PvWorld<'_>);
/// (label, caller, target-or-challenge-id, party, extra setup, refusal needle)
type PvCase<T> = (&'static str, PvId, T, Vec<u64>, PvSetup, &'static str);

/// EV-pvp-handshake-guards + ST-pvp_tests#reducer-guards (challenge_pvp): every guard
/// refuses before any write — unjoined or deletion-gated caller, self-challenge,
/// missing/offline target, party size, caller or target busy in EITHER battle role,
/// caller holding an unresolved incoming challenge, duplicate outgoing/incoming
/// challenges, duplicate / missing / foreign / boxed party monsters. A finished battle
/// blocks nobody.
/// kills: each guard's `if` deleted or negated; is_in_ongoing_battle -> false.
#[test]
fn nh_challenge_pvp_refuses_every_guard_before_writing() {
    let max = usize::from(crate::MAX_PARTY_SIZE);
    let cases: Vec<PvCase<PvId>> = vec![
        (
            "unjoined caller",
            pv_c(),
            pv_b(),
            vec![11],
            |_| {},
            "not joined",
        ),
        (
            "deletion-gated caller",
            pv_a(),
            pv_b(),
            vec![11],
            |w| w.deleting(pv_a()),
            "",
        ),
        (
            "self challenge",
            pv_a(),
            pv_a(),
            vec![11],
            |_| {},
            "cannot challenge yourself",
        ),
        (
            "missing target",
            pv_a(),
            pv_c(),
            vec![11],
            |_| {},
            "target player not found",
        ),
        (
            "offline target",
            pv_a(),
            pv_d(),
            vec![11],
            |w| w.join(pv_d(), false),
            "target player is offline",
        ),
        (
            "empty party",
            pv_a(),
            pv_b(),
            vec![],
            |_| {},
            "at least one monster",
        ),
        (
            "oversized party",
            pv_a(),
            pv_b(),
            (1..=max as u64 + 1).collect(),
            |_| {},
            "exceeds MAX_PARTY_SIZE",
        ),
        (
            "caller busy as side A",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_a(),
                    PV_WILD,
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "already in an ongoing battle",
        ),
        (
            "caller busy as side B",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_d(),
                    pv_a(),
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "already in an ongoing battle",
        ),
        (
            "target busy",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_d(),
                    pv_b(),
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "target is already in an ongoing battle",
        ),
        (
            "caller has an unresolved incoming challenge",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.challenges
                    .seed(&pv_challenge(100, pv_d(), pv_a(), PvStatus::Pending))
            },
            "pending incoming challenge — accept or decline",
        ),
        (
            "caller already has an outgoing challenge",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.challenges
                    .seed(&pv_challenge(100, pv_a(), pv_d(), PvStatus::Pending))
            },
            "already have an active outgoing challenge",
        ),
        (
            "target already has an incoming challenge",
            pv_a(),
            pv_b(),
            vec![11],
            |w| {
                w.challenges
                    .seed(&pv_challenge(100, pv_d(), pv_b(), PvStatus::Pending))
            },
            "target already has a pending incoming challenge",
        ),
        (
            "duplicate monster id",
            pv_a(),
            pv_b(),
            vec![11, 11],
            |_| {},
            "duplicate monster_id 11",
        ),
        (
            "missing monster",
            pv_a(),
            pv_b(),
            vec![99],
            |_| {},
            "monster 99 not found",
        ),
        (
            "foreign monster",
            pv_a(),
            pv_b(),
            vec![21],
            |_| {},
            "monster 21 not owned by caller",
        ),
        (
            "boxed monster",
            pv_a(),
            pv_b(),
            vec![13],
            |_| {},
            "monster 13 monster is boxed",
        ),
    ];
    for (label, caller, target, party, setup, needle) in cases {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.monster(11, pv_a(), 0);
        w.monster(13, pv_a(), game_core::PARTY_SLOT_NONE);
        w.monster(21, pv_b(), 0);
        setup(&w);
        let before = w.snapshot();
        let got = fx.run_as_at(caller, pv_at(PV_T0), |ctx| {
            super::challenge_pvp(ctx, target, party.clone())
        });
        match &got {
            Err(e) => assert!(
                e.contains(needle),
                "{label}: wrong refusal {e:?} (want {needle:?})"
            ),
            Ok(()) => panic!("{label}: must be refused"),
        }
        assert_eq!(w.snapshot(), before, "{label}: refused before any write");
    }
    // Control: a FINISHED battle on either side blocks nobody.
    let fx = pv_fixture();
    let w = pv_world(&fx, true);
    w.monster(11, pv_a(), 0);
    w.battles.seed(&pv_battle(
        900,
        pv_a(),
        pv_b(),
        PvOutcome::SideAWins,
        &[30],
        &[30],
    ));
    assert_eq!(
        fx.run_as_at(pv_a(), pv_at(PV_T0), |ctx| super::challenge_pvp(
            ctx,
            pv_b(),
            vec![11]
        )),
        Ok(())
    );
}

/// a valid challenge inserts exactly one Pending row stamped with the (ms-floored)
/// transaction clock and arms exactly one reaper at created_at_ms + CHALLENGE_TTL_MS,
/// computed from the FLOORED ms. With no accounts on either side the outcome follows the
/// ranked gate predicate exactly (inert today: `ranked_enforcement_active()` is false
/// while the issuer is the placeholder).
/// kills: schedule_challenge_reaper -> (), raw-micros deadline, insert fields swapped.
#[test]
fn nh_challenge_pvp_inserts_pending_and_arms_the_ttl_reaper() {
    let fx = pv_fixture();
    let w = pv_world(&fx, true);
    w.monster(11, pv_a(), 0);
    // 999 µs past a whole ms: the flooring is visible in the reaper deadline.
    let at = PvTs::from_micros_since_unix_epoch(PV_T0 * 1000 + 999);
    let got = fx.run_as_at(pv_a(), at, |ctx| {
        super::challenge_pvp(ctx, pv_b(), vec![11])
    });
    let gate = super::ranked_account_gate(super::ranked_enforcement_active(), false, false)
        .map_err(str::to_string);
    assert_eq!(
        got, gate,
        "a guest pair's outcome is exactly the ranked gate's verdict"
    );
    if gate.is_err() {
        assert!(
            w.challenges.rows().is_empty(),
            "a gated challenge writes nothing"
        );
        return;
    }
    let rows = w.challenges.rows();
    assert_eq!(rows.len(), 1);
    let c = &rows[0];
    assert_eq!(
        (
            c.challenger,
            c.target,
            c.challenger_party_ids.clone(),
            c.status,
            c.created_at_ms
        ),
        (pv_a(), pv_b(), vec![11], PvStatus::Pending, PV_T0)
    );
    let reapers = w.reapers.rows();
    assert_eq!(reapers.len(), 1, "exactly one reaper armed");
    assert_eq!(reapers[0].challenge_id, c.challenge_id);
    assert_eq!(
        reapers[0].scheduled_at,
        PvAt::Time(pv_at(PV_T0 + game_core::CHALLENGE_TTL_MS)),
        "deadline from the FLOORED created_at_ms, not raw micros"
    );
}

/// The tactical world (`tactics_tests::world`: every table the tactical writers touch, the
/// content-version config and the shipped encounter rows) with the PvP surface registered on top
/// (`pv_world`), so `accept_challenge` can reach `tactics::start_pvp_tactical` against real rows.
/// Joined: A, B (pv_world) and D; parties: A's 11, B's 21; challenges 100 (A -> B, Pending,
/// `format`), 101 (D -> C, Pending, format 1), 102 (A -> B, Accepted, format 1); reapers 500 -> 100
/// and 501 -> 101.
fn pv_accept_world(fx: &PvFixture, format: u8) -> (PvWorld<'_>, PvTacticsWorld<'_>) {
    let t = crate::tactics::tactics_tests::world(fx);
    let w = pv_world(fx, true);
    w.join(pv_d(), true);
    w.monster(11, pv_a(), 0);
    w.monster(21, pv_b(), 0);
    w.challenges.seed(&PvChallenge {
        format,
        ..pv_challenge(100, pv_a(), pv_b(), PvStatus::Pending)
    });
    w.challenges.seed(&PvChallenge {
        format: 1,
        ..pv_challenge(101, pv_d(), pv_c(), PvStatus::Pending)
    });
    w.challenges.seed(&PvChallenge {
        format: 1,
        ..pv_challenge(102, pv_a(), pv_b(), PvStatus::Accepted)
    });
    w.reaper(500, 100);
    w.reaper(501, 101);
    (w, t)
}

type PvTacticsWorld<'a> = crate::tactics::tactics_tests::World<'a>;

/// The PvP store and the whole tactical store as bytes: a refused accept leaves both identical.
fn pv_accept_snapshot(
    w: &PvWorld<'_>,
    t: &PvTacticsWorld<'_>,
) -> (Vec<Vec<u8>>, crate::tactics::tactics_tests::Snap) {
    (w.snapshot(), t.snapshot())
}

/// EV-pvp-handshake-guards (accept) + BT16.1: only the target may accept, only a Pending
/// challenge, never a deletion-gated acceptor, never while either party is in an
/// ongoing battle, never with a bad party — all refused before any write. Success
/// opens a TACTICAL PvP battle through `tactics::start_pvp_tactical`: the anchor (challenger =
/// side A with the committed party, acceptor = side B), one `battle_tactical` row (Deploying,
/// `kind: Pvp`, the challenge's format), one `battle_secret`, one clock per side on the 45 s deploy
/// deadline, one empty unlocked `battle_deploy` row per owner and ONE deploy-window
/// `tactical_deadline_sched` row; it consumes the challenge and ONLY its reaper.
/// kills: role check swapped/removed, status check removed, the challenge's format dropped or
/// clamped, challenge not deleted, disarm_challenge_reaper -> ().
#[test]
fn nh_accept_challenge_is_target_only_and_opens_a_tactical_pvp_battle_bt16_1() {
    let cases: Vec<PvCase<u64>> = vec![
        (
            "missing challenge",
            pv_b(),
            999,
            vec![21],
            |_| {},
            "challenge not found",
        ),
        (
            "stranger",
            pv_c(),
            100,
            vec![21],
            |_| {},
            "not the challenge target",
        ),
        (
            "the challenger itself",
            pv_a(),
            100,
            vec![11],
            |_| {},
            "not the challenge target",
        ),
        (
            "deletion-gated acceptor",
            pv_b(),
            100,
            vec![21],
            |w| w.deleting(pv_b()),
            "",
        ),
        (
            "not pending",
            pv_b(),
            102,
            vec![21],
            |_| {},
            "challenge is not pending",
        ),
        (
            "acceptor busy",
            pv_b(),
            100,
            vec![21],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_b(),
                    PV_WILD,
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "already in an ongoing battle",
        ),
        (
            "challenger busy",
            pv_b(),
            100,
            vec![21],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_d(),
                    pv_a(),
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "challenger is already in an ongoing battle",
        ),
        (
            "empty party",
            pv_b(),
            100,
            vec![],
            |_| {},
            "at least one monster",
        ),
        (
            "duplicate monster id",
            pv_b(),
            100,
            vec![21, 21],
            |_| {},
            "duplicate monster_id 21",
        ),
    ];
    for (label, caller, id, party, extra, needle) in cases {
        let fx = pv_fixture();
        let (w, t) = pv_accept_world(&fx, 1);
        extra(&w);
        let before = pv_accept_snapshot(&w, &t);
        let got = fx.run_as_at(caller, pv_at(PV_T0), |ctx| {
            super::accept_challenge(ctx, id, party.clone())
        });
        match &got {
            Err(e) => assert!(
                e.contains(needle),
                "{label}: wrong refusal {e:?} (want {needle:?})"
            ),
            Ok(()) => panic!("{label}: must be refused"),
        }
        assert_eq!(
            pv_accept_snapshot(&w, &t),
            before,
            "{label}: refused before any write"
        );
    }

    // Spec BT14.2 / design §3.3: the PvP deploy clock.
    const PV_DEPLOY_MS: i64 = 45_000;
    let fx = pv_fixture();
    let (w, t) = pv_accept_world(&fx, 1);
    let t1 = PV_T0 + 5_000;
    let got = fx.run_as_at(pv_b(), pv_at(t1), |ctx| {
        super::accept_challenge(ctx, 100, vec![21])
    });
    let gate = super::ranked_account_gate(super::ranked_enforcement_active(), false, false)
        .map_err(str::to_string);
    assert_eq!(
        got, gate,
        "a guest pair's accept follows the ranked gate predicate"
    );
    if gate.is_err() {
        return;
    }
    let battles = w.battles.rows();
    assert_eq!(battles.len(), 1, "exactly one battle opened");
    let b = &battles[0];
    let id = b.battle_id;
    assert_eq!(
        (
            b.player_identity,
            b.opponent_identity,
            b.party_monster_ids.clone(),
            b.opponent_monster_ids.clone()
        ),
        (pv_a(), pv_b(), vec![11], vec![21]),
        "challenger is side A with the COMMITTED party; the acceptor is side B"
    );
    assert_eq!(
        (b.state.outcome, b.state.turn_number),
        (PvOutcome::Ongoing, 0)
    );
    assert_eq!(b.created_at_ms, t1);
    let tacticals = t.tacticals.rows();
    assert_eq!(tacticals.len(), 1, "exactly one battle_tactical row");
    let tac = tacticals
        .into_iter()
        .next()
        .expect("the one battle_tactical row");
    assert_eq!(
        (tac.battle_id, tac.kind, tac.phase, tac.format),
        (
            id,
            game_core::tactics::BattleKind::Pvp,
            game_core::tactics::Phase::Deploying,
            1
        ),
        "a tactical PvP battle in Deploying, in the challenge's format"
    );
    let secrets: Vec<u64> = t.secrets.rows().iter().map(|s| s.battle_id).collect();
    assert_eq!(secrets, vec![id], "exactly one battle_secret row, for it");
    assert_eq!(t.clocks.rows().len(), 2, "exactly two battle_clock rows");
    let clocks: Vec<_> = t
        .clocks_of(id)
        .iter()
        .map(|c| (c.side, c.player, c.window_open_ms, c.deadline_ms))
        .collect();
    let deadline = Some(t1 + PV_DEPLOY_MS);
    assert_eq!(
        clocks,
        vec![
            (crate::schema::SideRow::A, pv_a(), None, deadline),
            (crate::schema::SideRow::B, pv_b(), None, deadline),
        ],
        "one clock per side, both on the 45 s deploy deadline, no window open"
    );
    assert_eq!(t.deploys.rows().len(), 2, "exactly two battle_deploy rows");
    let deploys: Vec<_> = t
        .sorted_deploys_of(id)
        .iter()
        .map(|d| (d.side, d.owner, d.picks.is_empty(), d.locked))
        .collect();
    assert_eq!(
        deploys,
        vec![
            (crate::schema::SideRow::A, pv_a(), true, false),
            (crate::schema::SideRow::B, pv_b(), true, false),
        ],
        "one owner-only staging row per side, empty and unlocked"
    );
    let windows: Vec<_> = t
        .deadlines
        .rows()
        .iter()
        .map(|r| (r.battle_id, r.unit_id, r.window_seq, r.scheduled_at))
        .collect();
    assert_eq!(
        windows,
        vec![(
            id,
            crate::tactics::DEPLOY_WINDOW_UNIT,
            0,
            PvAt::Time(pv_at(t1 + PV_DEPLOY_MS))
        )],
        "exactly one tactical deadline row: the deploy window"
    );
    assert_eq!(
        w.challenge_ids(),
        vec![101, 102],
        "only the accepted challenge is consumed"
    );
    assert_eq!(
        w.reaper_challenge_ids(),
        vec![101],
        "and only its reaper disarmed"
    );
}

/// BT16.1 (challenge-accept refusals that only the tactical writer can see): a Pending
/// challenge with `format: 0` (a pre-bt-14 row) is REFUSED with the writer's own text — never
/// clamped — and a Pending challenge whose CHALLENGER is mid-deletion is refused as "no longer
/// available" (the acceptor's own deletion gate passed at guard 2a, so a deletion refusal out of
/// the writer can only be the challenger's, and its text must not leak that to the acceptor).
/// Both refusals write nothing: the challenge stays Pending and its reaper stays armed.
/// kills: a format clamped into 1..=3 (or defaulted); a format-0 challenge accepted into the 1v1
/// path; the challenger's deletion gate unconsulted; `REJECT_DELETION_GATED` returned verbatim to
/// the acceptor; the challenge row deleted (or its reaper disarmed) before the start succeeded.
#[test]
fn nh_accept_challenge_refuses_a_format_0_or_deleting_challenger_and_keeps_it_pending_bt16_1() {
    type Arm = (&'static str, u8, bool, &'static str);
    let arms: [Arm; 2] = [
        (
            "a pre-bt-14 format 0 challenge",
            0,
            false,
            "format must be 1..=3",
        ),
        (
            "a deletion-gated challenger",
            1,
            true,
            "challenge is no longer available",
        ),
    ];
    for (label, format, challenger_deleting, want) in arms {
        let fx = pv_fixture();
        let (w, t) = pv_accept_world(&fx, format);
        if challenger_deleting {
            w.deleting(pv_a());
        }
        let before = pv_accept_snapshot(&w, &t);
        let got = fx.run_as_at(pv_b(), pv_at(PV_T0 + 5_000), |ctx| {
            super::accept_challenge(ctx, 100, vec![21])
        });
        let gate = super::ranked_account_gate(
            super::ranked_enforcement_active(),
            false,
            challenger_deleting,
        );
        if gate.is_ok() {
            assert_eq!(got, Err(want.to_string()), "{label}");
        }
        let e = got.expect_err("a refused accept");
        assert_ne!(
            e,
            crate::guards::REJECT_DELETION_GATED.to_string(),
            "{label}: the acceptor is never told about another player's deletion"
        );
        assert!(
            !e.contains("deletion"),
            "{label}: no deletion wording reaches the acceptor: {e:?}"
        );
        assert_eq!(
            pv_accept_snapshot(&w, &t),
            before,
            "{label}: refused before any write"
        );
        let status = w
            .challenges
            .rows()
            .into_iter()
            .find(|c| c.challenge_id == 100)
            .map(|c| c.status);
        assert_eq!(
            status,
            Some(PvStatus::Pending),
            "{label}: the challenge stays Pending"
        );
        assert_eq!(
            w.reaper_challenge_ids(),
            vec![100, 101],
            "{label}: its reaper stays armed"
        );
    }
}

/// `who`'s open NPC conversation, `npc` its NPC entity: distinct per owner so a row that moved or
/// was rewritten cannot pass for another's.
fn pv_conversation(who: PvId, npc: u64) -> crate::schema::PlayerConversation {
    crate::schema::PlayerConversation {
        owner_identity: who,
        npc_entity_id: npc,
        current_node_id: format!("node-{npc}"),
    }
}

/// Every `player_conversation` row as canonical bytes, sorted.
fn pv_conversation_rows(t: &PvTacticsWorld<'_>) -> Vec<Vec<u8>> {
    let mut rows: Vec<Vec<u8>> = t
        .conversations
        .rows()
        .iter()
        .map(crate::tactics::tactics_tests::enc)
        .collect();
    rows.sort();
    rows
}

/// Both parties' Active accounts, so the accept passes the ranked gate whether or not the
/// deployment enforces it.
fn pv_seed_ranked_accounts(w: &PvWorld<'_>) {
    for who in [pv_a(), pv_b()] {
        w.accounts
            .seed(&crate::accounts::new_account_row(who, String::new(), 0));
    }
}

/// An accepted challenge ends the open NPC conversation of the acceptor (B) and of the challenger
/// (A) in the transaction that starts their battle; a bystander's (D's) conversation is untouched.
///
/// kills: the conversation delete missing; deleted for the acceptor only (the caller) or the
/// challenger only; deleted for the wrong identities (a bystander's row taken); every
/// conversation cleared table-wide; the row rewritten instead of deleted.
#[test]
fn accept_challenge_ends_both_parties_open_conversations() {
    let fx = pv_fixture();
    let (w, t) = pv_accept_world(&fx, 1);
    pv_seed_ranked_accounts(&w);
    for row in [
        pv_conversation(pv_a(), 1),
        pv_conversation(pv_b(), 2),
        pv_conversation(pv_d(), 3),
    ] {
        t.conversations.seed(&row);
    }
    assert_eq!(
        pv_conversation_rows(&t).len(),
        3,
        "fixture: three open conversations"
    );

    let got = fx.run_as_at(pv_b(), pv_at(PV_T0 + 5_000), |ctx| {
        super::accept_challenge(ctx, 100, vec![21])
    });
    assert_eq!(got, Ok(()), "the accept succeeds");
    let bystander = crate::tactics::tactics_tests::enc(&pv_conversation(pv_d(), 3));
    let battles: Vec<(PvId, PvId)> = w
        .battles
        .rows()
        .iter()
        .map(|b| (b.player_identity, b.opponent_identity))
        .collect();
    assert_eq!(
        battles,
        vec![(pv_a(), pv_b())],
        "the accept opened the challenger-vs-acceptor battle"
    );
    assert_eq!(
        pv_conversation_rows(&t),
        vec![bystander],
        "the battle's start ends the acceptor's and the challenger's conversations; only the \
         bystander's stays, byte-identical"
    );
}

/// A refused accept starts no battle and ends nobody's conversation: refusals by the accept's own
/// guards (the acceptor busy, an empty party) and by the tactical writer after them (a format-0
/// challenge, a deletion-gated challenger) all leave every `player_conversation` row in place.
/// Each arm is refused with the reason of the step it targets, so the two writer arms are known
/// to reach the tactical writer.
///
/// kills: the conversations deleted before the guards; deleted before the battle start, where
/// the writer's own refusal (no rollback on this host) leaves them gone.
#[test]
fn a_refused_accept_challenge_keeps_both_parties_conversations() {
    type Arm = (&'static str, u8, Vec<u64>, PvSetup, &'static str);
    let arms: Vec<Arm> = vec![
        (
            "an empty party",
            1,
            vec![],
            |_| {},
            "party must contain at least one monster",
        ),
        (
            "a pre-bt-14 format 0 challenge",
            0,
            vec![21],
            |_| {},
            "format must be 1..=3",
        ),
        (
            "a deletion-gated challenger",
            1,
            vec![21],
            |w| {
                assert_eq!(w.accounts.remove(pv_a()), 1);
                w.deleting(pv_a());
            },
            "challenge is no longer available",
        ),
        (
            "the acceptor busy",
            1,
            vec![21],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_b(),
                    PV_WILD,
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "already in an ongoing battle",
        ),
    ];
    for (label, format, party, extra, want) in arms {
        let fx = pv_fixture();
        let (w, t) = pv_accept_world(&fx, format);
        pv_seed_ranked_accounts(&w);
        extra(&w);
        for row in [
            pv_conversation(pv_a(), 1),
            pv_conversation(pv_b(), 2),
            pv_conversation(pv_d(), 3),
        ] {
            t.conversations.seed(&row);
        }
        let before = pv_conversation_rows(&t);
        let got = fx.run_as_at(pv_b(), pv_at(PV_T0 + 5_000), |ctx| {
            super::accept_challenge(ctx, 100, party.clone())
        });
        assert!(got.is_err(), "{label}: the accept must be refused");
        assert_eq!(
            got,
            Err(want.to_string()),
            "{label}: the accept must be refused at the step this arm targets, with its reason"
        );
        assert_eq!(
            pv_conversation_rows(&t),
            before,
            "{label}: a refused accept starts no battle and must leave every conversation in \
             place"
        );
    }
}

/// EV-pvp-handshake-guards (decline / cancel): decline is target-only, cancel is
/// challenger-only, both Pending-only; refusals write nothing; success deletes exactly
/// that challenge and exactly its reaper.
/// kills: role checks swapped, status check removed, delete/disarm skipped or unkeyed.
#[test]
fn nh_decline_is_target_only_and_cancel_is_challenger_only() {
    type Call = fn(&spacetimedb::ReducerContext, u64) -> Result<(), String>;
    type Refused = Vec<(PvId, &'static str)>;
    let rows: Vec<(&str, Call, PvId, Refused)> = vec![
        (
            "decline",
            super::decline_challenge,
            pv_b(),
            vec![
                (pv_a(), "not the challenge target"),
                (pv_c(), "not the challenge target"),
            ],
        ),
        (
            "cancel",
            super::cancel_challenge,
            pv_a(),
            vec![
                (pv_b(), "not the challenge initiator"),
                (pv_c(), "not the challenge initiator"),
            ],
        ),
    ];
    for (label, call, allowed, refused) in rows {
        let fx = pv_fixture();
        let w = pv_world(&fx, false);
        w.challenges
            .seed(&pv_challenge(100, pv_a(), pv_b(), PvStatus::Pending));
        w.challenges
            .seed(&pv_challenge(101, pv_a(), pv_b(), PvStatus::Declined));
        w.challenges
            .seed(&pv_challenge(102, pv_d(), pv_c(), PvStatus::Pending));
        for (sid, cid) in [(500, 100), (501, 101), (502, 102)] {
            w.reaper(sid, cid);
        }
        let before = w.snapshot();
        for (who, needle) in refused {
            let got = fx.run_as(who, |ctx| call(ctx, 100));
            assert_eq!(got, Err(needle.to_string()), "{label} by the wrong party");
            assert_eq!(w.snapshot(), before, "{label}: refused before any write");
        }
        assert_eq!(
            fx.run_as(allowed, |ctx| call(ctx, 101)),
            Err("challenge is not pending".to_string())
        );
        assert_eq!(
            fx.run_as(allowed, |ctx| call(ctx, 999)),
            Err("challenge not found".to_string())
        );
        assert_eq!(w.snapshot(), before);
        assert_eq!(
            fx.run_as(allowed, |ctx| call(ctx, 100)),
            Ok(()),
            "{label} by the right party"
        );
        assert_eq!(
            w.challenge_ids(),
            vec![101, 102],
            "{label}: exactly that challenge gone"
        );
        assert_eq!(
            w.reaper_challenge_ids(),
            vec![101, 102],
            "{label}: exactly its reaper gone"
        );
    }
}

/// EV-pvp-challenge-reaper: client senders are refused (the reaper is scheduler-only:
/// player identities vs the module identity); an early fire at created + TTL - 1 never
/// reaps; at exactly created + TTL the challenge is deleted; an already-gone challenge is
/// a no-op.
/// kills: scheduler guard removed/negated, staleness re-check removed, `>=` -> `>`.
#[test]
fn nh_battle_challenge_reaper_is_scheduler_only_and_ttl_exact() {
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    fx.set_database_identity(pv_module());
    w.challenges
        .seed(&pv_challenge(100, pv_a(), pv_b(), PvStatus::Pending));
    w.challenges
        .seed(&pv_challenge(101, pv_d(), pv_c(), PvStatus::Pending));
    let args = |challenge_id| super::BattleChallengeReaperSchedule {
        scheduled_id: 1,
        scheduled_at: PvAt::Time(pv_at(PV_T0 + game_core::CHALLENGE_TTL_MS)),
        challenge_id,
    };
    let stale = pv_at(PV_T0 + game_core::CHALLENGE_TTL_MS);
    for player in [pv_a(), pv_b(), pv_c()] {
        assert_eq!(
            fx.run_as_at(player, stale, |ctx| super::battle_challenge_reaper(
                ctx,
                args(100)
            )),
            Err("battle_challenge_reaper is scheduler-only".to_string())
        );
        assert_eq!(
            w.challenge_ids(),
            vec![100, 101],
            "a client call deletes nothing"
        );
    }
    let early = pv_at(PV_T0 + game_core::CHALLENGE_TTL_MS - 1);
    assert_eq!(
        fx.run_as_at(pv_module(), early, |ctx| super::battle_challenge_reaper(
            ctx,
            args(100)
        )),
        Ok(())
    );
    assert_eq!(
        w.challenge_ids(),
        vec![100, 101],
        "an early fire never reaps a fresh challenge"
    );
    assert_eq!(
        fx.run_as_at(pv_module(), stale, |ctx| super::battle_challenge_reaper(
            ctx,
            args(100)
        )),
        Ok(())
    );
    assert_eq!(
        w.challenge_ids(),
        vec![101],
        "reaped at exactly created + TTL, only that one"
    );
    assert_eq!(
        fx.run_as_at(pv_module(), stale, |ctx| super::battle_challenge_reaper(
            ctx,
            args(100)
        )),
        Ok(()),
        "already gone: no-op"
    );
}

/// EV-pvp-deadline-disconnect + ST-pvp_tests#settle-rating: `forfeit_on_disconnect`
/// ends every Ongoing PvP battle of the leaver in EITHER role with the leaver losing
/// (side A leaver -> SideBWins, side B leaver -> SideAWins), rates each result exactly
/// once with the winner/loser mapped from the outcome (the rt_m17_01 invariant), keeps
/// every profile row, leaves wild battles alone, and never rates a practice self-battle.
/// kills: side_b loop removed, forfeited side swapped, apply_pvp_rating winner/loser
/// swapped or called twice, is_ranked_pvp guard removed.
#[test]
fn nh_forfeit_on_disconnect_settles_both_roles_and_rates_once() {
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    w.join(pv_d(), true);
    w.battles.seed(&pv_battle(
        900,
        pv_a(),
        pv_b(),
        PvOutcome::Ongoing,
        &[30],
        &[30],
    ));
    w.battles.seed(&pv_battle(
        901,
        pv_d(),
        pv_a(),
        PvOutcome::Ongoing,
        &[30],
        &[30],
    ));
    w.battles.seed(&pv_battle(
        902,
        pv_a(),
        PV_WILD,
        PvOutcome::Ongoing,
        &[30],
        &[30],
    ));
    let ctx = fx.ctx();
    super::forfeit_on_disconnect(&ctx, pv_a());
    assert_eq!(
        w.battle(900).map(|b| b.state.outcome),
        Some(PvOutcome::SideBWins),
        "A left as side A"
    );
    assert_eq!(
        w.battle(901).map(|b| b.state.outcome),
        Some(PvOutcome::SideAWins),
        "A left as side B"
    );
    assert_eq!(
        w.battle(902).map(|b| b.state.outcome),
        Some(PvOutcome::Ongoing),
        "wild battles are not PvP"
    );
    let i = game_core::INITIAL_RATING;
    let (rb, ra1) = game_core::compute_rating_update(i, i); // side-A loop first: 900
    let (rd, ra2) = game_core::compute_rating_update(i, ra1); // then side-B loop: 901
    assert_eq!(w.profile(pv_b()), Some((rb, 1, 0)));
    assert_eq!(w.profile(pv_d()), Some((rd, 1, 0)));
    assert_eq!(
        w.profile(pv_a()),
        Some((ra2, 0, 2)),
        "the leaver lost both, rated once each"
    );
    let names: Vec<(PvId, String)> = w
        .profiles
        .rows()
        .into_iter()
        .map(|p| (p.identity, p.name))
        .collect();
    assert!(
        names.contains(&(pv_a(), "pa1".to_string())),
        "profile name seeded from the live player row: {names:?}"
    );
    let after = w.snapshot();
    super::forfeit_on_disconnect(&ctx, pv_a());
    assert_eq!(
        w.snapshot(),
        after,
        "a second disconnect settles and rates nothing again"
    );
    assert_eq!(
        w.profiles.rows().len(),
        3,
        "a disconnect deletes no profile"
    );

    // Practice self-battle: settled, never rated.
    drop(fx);
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    w.battles.seed(&pv_battle(
        900,
        pv_a(),
        pv_a(),
        PvOutcome::Ongoing,
        &[30],
        &[30],
    ));
    super::forfeit_on_disconnect(&fx.ctx(), pv_a());
    assert_ne!(
        w.battle(900).map(|b| b.state.outcome),
        Some(PvOutcome::Ongoing)
    );
    assert!(
        w.profiles.rows().is_empty(),
        "a practice self-battle never touches the ladder"
    );
}

/// `forfeit_on_disconnect` never settles a WILD battle as PvP, on either role pass: the
/// opponent-index pass must keep its own `opponent_identity != WILD_IDENTITY` guard. A wild row
/// names `WILD_IDENTITY` as its opponent, so that pass is only ever handed one when the identity
/// being disconnected IS the sentinel; the row must then stay `Ongoing`, with nothing written.
/// kills: the opponent-pass filter `&&` -> `||` (the loop's own outcome re-check masks it for a
/// settled row, but not for an Ongoing wild row).
#[test]
fn forfeit_on_disconnect_leaves_an_ongoing_wild_battle_alone_on_the_opponent_pass() {
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    w.battles.seed(&pv_battle(
        902,
        pv_a(),
        PV_WILD,
        PvOutcome::Ongoing,
        &[30],
        &[30],
    ));
    let before = w.snapshot();
    super::forfeit_on_disconnect(&fx.ctx(), PV_WILD);
    assert_eq!(
        w.battle(902).map(|b| b.state.outcome),
        Some(PvOutcome::Ongoing),
        "a wild battle is never forfeited as PvP"
    );
    assert_eq!(w.snapshot(), before, "nothing is written for a wild row");
}

/// EV-pvp-deadline-disconnect (challenges): `cancel_challenges_on_disconnect` deletes
/// the leaver's OUTGOING pending challenges and their reapers and keeps incoming ones
/// (the challenger may reconnect). ST-pvp_tests#reducer-guards (erase): `erase_pvp_rows`
/// deletes every challenge naming the owner in EITHER role plus their reapers, and nothing
/// else.
/// kills: either writer -> (), direction swapped, disarm skipped.
#[test]
fn nh_disconnect_and_erase_remove_exactly_the_owners_pvp_rows() {
    let seed = |w: &PvWorld<'_>| {
        w.challenges
            .seed(&pv_challenge(100, pv_a(), pv_b(), PvStatus::Pending));
        w.challenges
            .seed(&pv_challenge(101, pv_d(), pv_a(), PvStatus::Pending));
        w.challenges
            .seed(&pv_challenge(102, pv_c(), pv_d(), PvStatus::Pending));
        for (sid, cid) in [(500, 100), (501, 101), (502, 102)] {
            w.reaper(sid, cid);
        }
    };
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    seed(&w);
    super::cancel_challenges_on_disconnect(&fx.ctx(), pv_a());
    assert_eq!(
        w.challenge_ids(),
        vec![101, 102],
        "outgoing gone, incoming kept"
    );
    assert_eq!(w.reaper_challenge_ids(), vec![101, 102]);

    drop(fx);
    let fx = pv_fixture();
    let w = pv_world(&fx, false);
    seed(&w);
    super::erase_pvp_rows(&fx.ctx(), pv_a());
    assert_eq!(
        w.challenge_ids(),
        vec![102],
        "both roles erased, bystander kept"
    );
    assert_eq!(w.reaper_challenge_ids(), vec![102]);
}

// ===========================================================================
// bt-14 (spec M-battle-tactics BT14.1) — the challenge `format` and the per-side deploy count.
//
// RED REASON at the API freeze: `challenge_format` and `tactics::pvp_deploy_count` are stubs that
// answer 0, and `challenge_pvp` writes the column's default 0 instead of the derived format.
// ===========================================================================

/// The party-size format a challenge opens is the challenger's party pick capped at 3 (ranked 3v3 is
/// a pick of 3; a casual pick of 1 or 2 is that format; a longer party still plays 3).
///
/// WRONG IMPL KILLED: the stub (always 0); the uncapped `party_len as u8` (4 -> 4, 6 -> 6); a fixed
/// 3 (1 -> 3); a cap at the wrong bound (2 or 4).
#[test]
fn challenge_format_is_the_challenger_party_pick_capped_at_three_bt14_1() {
    let table: [(usize, u8); 6] = [(1, 1), (2, 2), (3, 3), (4, 3), (5, 3), (6, 3)];
    for (party_len, want) in table {
        assert_eq!(
            super::challenge_format(party_len),
            want,
            "a challenger party of {party_len} opens format {want}"
        );
    }
}

/// Each side deploys exactly `format` monsters, or all it has if it has fewer conscious ones.
///
/// WRONG IMPL KILLED: the stub (0); `format` alone (3, 2 -> 3); `conscious` alone (1, 3 -> 3); a
/// `max` instead of a `min`; a floor of 1 for a side with nothing left (2, 0 -> 1).
#[test]
fn pvp_deploy_count_is_the_format_or_every_conscious_monster_if_fewer_bt14_1() {
    let table: [(u8, usize, usize); 7] = [
        (3, 3, 3),
        (3, 2, 2),
        (1, 3, 1),
        (2, 3, 2),
        (2, 0, 0),
        (3, 6, 3),
        (1, 1, 1),
    ];
    for (format, conscious, want) in table {
        assert_eq!(
            crate::tactics::pvp_deploy_count(format, conscious),
            want,
            "format {format} with {conscious} conscious deploys {want}"
        );
    }
}

/// `challenge_pvp` stamps the inserted row with `format == challenge_format(party size)`, read off
/// the ROW the reducer inserted (no signature change: the client already sends its party pick).
/// Driven for party picks of 1, 2, 3 and 4 monsters, each in a fresh world.
///
/// WRONG IMPL KILLED: the API freeze (the defaulted column stays 0); a format derived from the
/// TARGET or from a constant; an uncapped party length (a pick of 4 writing 4).
#[test]
fn challenge_pvp_writes_the_derived_format_into_the_inserted_challenge_bt14_1() {
    for (party_len, want) in [(1u64, 1u8), (2, 2), (3, 3), (4, 3)] {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        let party: Vec<u64> = (0..party_len).map(|i| 11 + i).collect();
        for (slot, &mid) in party.iter().enumerate() {
            w.monster(mid, pv_a(), u8::try_from(slot).expect("a small slot"));
        }
        let got = fx.run_as_at(pv_a(), pv_at(PV_T0), |ctx| {
            super::challenge_pvp(ctx, pv_b(), party.clone())
        });
        let gate = super::ranked_account_gate(super::ranked_enforcement_active(), false, false)
            .map_err(str::to_string);
        assert_eq!(
            got, gate,
            "party of {party_len}: a guest pair's outcome is exactly the ranked gate's verdict"
        );
        if gate.is_err() {
            return;
        }
        let rows = w.challenges.rows();
        assert_eq!(rows.len(), 1, "party of {party_len}: exactly one challenge");
        assert_eq!(
            (rows[0].challenger_party_ids.clone(), rows[0].format),
            (party.clone(), want),
            "party of {party_len}: the challenge opens format {want}"
        );
    }
}

/// The ACCEPTOR's client-supplied party reaches `tactics::start_pvp_tactical` with no ownership
/// check of `accept_challenge`'s own, so the tactical writer's side loader is the only guard: a
/// third player's monster, a missing id and the acceptor's own BOXED monster are each refused with
/// the loader's text, before any write (PvP store and tactical store byte-identical). Skipped
/// (after the call) only when ranked enforcement is active, where the ranked gate refuses first.
///
/// Survivor (with `nh_challenge_pvp_refuses_every_guard_before_writing`, the challenger side) of
/// `battle_tests::bn_start_battle_enforces_provenance_and_ownership`, deleted by bt-17.
///
/// kills: the `m.owner_identity != owner` check dropped from `tactics::load_side_party` (the
/// foreign arm); `check_monster_in_party` dropped from it (the boxed arm); a missing id skipped
/// rather than refused (the missing arm).
#[test]
fn accept_challenge_refuses_a_foreign_missing_or_boxed_acceptor_party_bt17_2() {
    for (label, party, needle) in [
        (
            "foreign (a third player's monster)",
            vec![31u64],
            "monster 31 not owned by caller",
        ),
        ("missing", vec![99], "monster 99 not found"),
        ("boxed", vec![32], "monster 32 monster is boxed"),
    ] {
        let fx = pv_fixture();
        let (w, t) = pv_accept_world(&fx, 1);
        w.monster(31, pv_c(), 0);
        w.monster(32, pv_b(), game_core::PARTY_SLOT_NONE);
        let before = pv_accept_snapshot(&w, &t);
        let got = fx.run_as_at(pv_b(), pv_at(PV_T0), |ctx| {
            super::accept_challenge(ctx, 100, party.clone())
        });
        let gate = super::ranked_account_gate(super::ranked_enforcement_active(), false, false)
            .map_err(str::to_string);
        if gate.is_err() {
            return;
        }
        match &got {
            Err(e) => assert!(
                e.contains(needle),
                "{label}: wrong refusal {e:?} (want {needle:?})"
            ),
            Ok(()) => panic!("{label}: ACCEPTED a party the acceptor does not own"),
        }
        assert_eq!(
            pv_accept_snapshot(&w, &t),
            before,
            "{label}: refused before any write"
        );
    }
}

// ===========================================================================
// The challenge range rule. `challenge_pvp` refuses unless both characters, each found through
// its `player` row's `entity_id`, pass `game_core::interact::within_interact_range` (the same
// zone, Manhattan distance <= 2), with ONE refusal text for another zone, too far and a missing
// character. It is checked after the joined, deletion-gate, self-challenge and target checks,
// before every later guard, and never when a challenge is answered (accept, decline, cancel).
// ===========================================================================

/// The one refusal `challenge_pvp` gives for another zone, too far and a missing character.
const PV_OUT_OF_RANGE: &str = "that player is not close enough to challenge";

/// What an in-range challenge (or accept) between two players without accounts returns: the
/// ranked gate's verdict for that pair (inert while the configured issuer is the placeholder).
fn pv_guest_verdict() -> Result<(), String> {
    super::ranked_account_gate(super::ranked_enforcement_active(), false, false)
        .map_err(str::to_string)
}

/// `caller` challenges `target` with `party` at `PV_T0`. A refusal leaves the whole PvP store,
/// character rows included, byte-identical.
fn pv_send(
    fx: &PvFixture,
    w: &PvWorld<'_>,
    caller: PvId,
    target: PvId,
    party: Vec<u64>,
) -> Result<(), String> {
    let before = w.snapshot();
    let got = fx.run_as_at(caller, pv_at(PV_T0), |ctx| {
        super::challenge_pvp(ctx, target, party)
    });
    if got.is_err() {
        assert_eq!(
            w.snapshot(),
            before,
            "a refused challenge writes nothing: {got:?}"
        );
    }
    got
}

/// One fresh world: A and B joined, A's party monster 11, each character at its given place
/// (`None` = no character row). A challenges B. An accepted challenge inserts exactly one Pending
/// row from A to B; a refused one inserts nothing.
fn pv_range_case(caller_at: Option<PvTile>, target_at: Option<PvTile>) -> Result<(), String> {
    let fx = pv_fixture();
    let w = pv_world(&fx, true);
    w.monster(11, pv_a(), 0);
    for (who, at) in [(pv_a(), caller_at), (pv_b(), target_at)] {
        match at {
            Some(tile) => w.move_to(who, tile),
            None => w.unplace(who),
        }
    }
    let got = pv_send(&fx, &w, pv_a(), pv_b(), vec![11]);
    if got.is_ok() {
        assert_eq!(
            w.sent(),
            vec![(pv_a(), pv_b(), PvStatus::Pending)],
            "an accepted challenge inserts one Pending row from the caller to the target"
        );
    } else {
        assert!(w.sent().is_empty(), "a refused challenge inserts nothing");
    }
    got
}

/// ONE refusal text for every range failure, each writing nothing: another zone at the same
/// coordinates; Manhattan distance 3 or 4 in each straight direction and on two diagonals,
/// including (2,1) and (2,2), which sit within Chebyshev distance 2 and within 2 on each axis;
/// coordinates at opposite ends of `i32` (refused, never wrapped into range or panicking); the
/// target's character gone with its `player` row present; the caller's character gone. Distance 2
/// straight and diagonal, and the same tile, are accepted with one Pending challenge from the
/// caller to the target.
#[test]
fn ts5_challenge_out_of_range_is_one_string_for_zone_distance_and_missing_characters() {
    let (zone, x, y) = PV_HERE;
    let at = |dx: i32, dy: i32| Some((zone, x + dx, y + dy));
    let out = Err(PV_OUT_OF_RANGE.to_string());
    let far: [(&str, Option<PvTile>); 9] = [
        ("another zone, same coordinates", Some((zone + 1, x, y))),
        ("3 east", at(3, 0)),
        ("3 west", at(-3, 0)),
        ("3 south", at(0, 3)),
        ("3 north", at(0, -3)),
        ("2 east 1 south", at(2, 1)),
        ("2 east 2 south", at(2, 2)),
        ("2 west 2 north", at(-2, -2)),
        ("the target has no character", None),
    ];
    for (label, target_at) in far {
        assert_eq!(pv_range_case(Some(PV_HERE), target_at), out, "{label}");
    }
    assert_eq!(
        pv_range_case(None, Some(PV_HERE)),
        out,
        "the caller has no character"
    );
    let top = Some((zone, i32::MAX, i32::MAX));
    let bottom = Some((zone, i32::MIN, i32::MIN));
    assert_eq!(pv_range_case(top, bottom), out, "opposite ends of i32");

    let near: [(&str, Option<PvTile>); 5] = [
        ("2 east", at(2, 0)),
        ("2 north", at(0, -2)),
        ("1 east 1 south", at(1, 1)),
        ("1 west 1 north", at(-1, -1)),
        ("same tile", Some(PV_HERE)),
    ];
    for (label, target_at) in near {
        assert_eq!(
            pv_range_case(Some(PV_HERE), target_at),
            pv_guest_verdict(),
            "{label}: in reach"
        );
    }
}

/// The checks before the range rule keep their own exact text with the characters far apart or
/// absent, each refusal writing nothing: an unjoined caller, a deletion-gated caller (with and
/// without a character), a self-challenge by a caller with no character, a target with no
/// `player` row (with no character and with a stray far one) and an offline target (far, and
/// with no character). With each earlier condition lifted, the same call gets the range text.
#[test]
fn ts5_challenge_range_is_checked_after_the_joined_deletion_self_and_target_checks() {
    let far: PvTile = (crate::ZONE_0 + 1, 1, 1);
    let out = Err(PV_OUT_OF_RANGE.to_string());

    // An unjoined caller (a stray character on the shared tile, the target far): "not joined".
    {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.move_to(pv_b(), far);
        w.place(pv_entity(pv_c()), PV_HERE);
        assert_eq!(
            pv_send(&fx, &w, pv_c(), pv_b(), vec![11]),
            Err("not joined".to_string()),
            "unjoined caller, far target"
        );
        w.join_as(pv_c(), pv_entity(pv_c()), true);
        assert_eq!(
            pv_send(&fx, &w, pv_c(), pv_b(), vec![11]),
            out,
            "joined caller, far target"
        );
    }

    // A deletion-gated caller: the gate text, far target, with and without its own character.
    {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.move_to(pv_b(), far);
        w.deleting(pv_a());
        let gated = Err(crate::guards::REJECT_DELETION_GATED.to_string());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_b(), vec![11]),
            gated,
            "gated caller, far target"
        );
        w.unplace(pv_a());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_b(), vec![11]),
            gated,
            "gated caller with no character"
        );
        assert_eq!(w.accounts.remove(pv_a()), 1);
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_b(), vec![11]),
            out,
            "ungated caller with no character, far target"
        );
    }

    // A self-challenge by a caller with no character: "cannot challenge yourself".
    {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.unplace(pv_a());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_a(), vec![11]),
            Err("cannot challenge yourself".to_string()),
            "self-challenge, no character"
        );
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_b(), vec![11]),
            out,
            "another player, no character"
        );
    }

    // A target with no `player` row: "target player not found", with or without a character.
    {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        let missing = Err("target player not found".to_string());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_c(), vec![11]),
            missing,
            "no player row, no character"
        );
        w.place(pv_entity(pv_c()), far);
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_c(), vec![11]),
            missing,
            "no player row, a stray far character"
        );
        w.join_as(pv_c(), pv_entity(pv_c()), true);
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_c(), vec![11]),
            out,
            "joined target, far"
        );
    }

    // An offline target: "target player is offline", far and with no character.
    {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.join_as(pv_d(), pv_entity(pv_d()), false);
        w.place(pv_entity(pv_d()), far);
        let offline = Err("target player is offline".to_string());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_d(), vec![11]),
            offline,
            "offline target, far"
        );
        w.rejoin_as(pv_d(), pv_entity(pv_d()), true);
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_d(), vec![11]),
            out,
            "online target, far"
        );
        w.rejoin_as(pv_d(), pv_entity(pv_d()), false);
        w.unplace(pv_d());
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_d(), vec![11]),
            offline,
            "offline target, no character"
        );
        w.rejoin_as(pv_d(), pv_entity(pv_d()), true);
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_d(), vec![11]),
            out,
            "online target, no character"
        );
    }
}

/// The range rule runs before the later guards: with the target 3 tiles away, an empty party, a
/// target busy in an Ongoing battle and a target already holding a pending incoming challenge
/// from someone else each get the range text and write nothing. With the target moved onto the
/// caller's tile, each gets that later guard's own text.
#[test]
fn ts5_challenge_range_is_checked_before_party_size_busy_target_and_pending_challenge() {
    type Later = (&'static str, Vec<u64>, PvSetup, &'static str);
    let cases: [Later; 3] = [
        ("empty party", vec![], |_| {}, "at least one monster"),
        (
            "target busy",
            vec![11],
            |w| {
                w.battles.seed(&pv_battle(
                    900,
                    pv_d(),
                    pv_b(),
                    PvOutcome::Ongoing,
                    &[30],
                    &[30],
                ))
            },
            "target is already in an ongoing battle",
        ),
        (
            "target holds a pending incoming challenge",
            vec![11],
            |w| {
                w.challenges
                    .seed(&pv_challenge(100, pv_d(), pv_b(), PvStatus::Pending))
            },
            "target already has a pending incoming challenge",
        ),
    ];
    let (zone, x, y) = PV_HERE;
    for (label, party, setup, later) in cases {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.join(pv_d(), true);
        w.monster(11, pv_a(), 0);
        setup(&w);
        w.move_to(pv_b(), (zone, x + 3, y));
        assert_eq!(
            pv_send(&fx, &w, pv_a(), pv_b(), party.clone()),
            Err(PV_OUT_OF_RANGE.to_string()),
            "{label}, target far"
        );
        w.move_to(pv_b(), PV_HERE);
        match pv_send(&fx, &w, pv_a(), pv_b(), party) {
            Err(e) => assert!(
                e.contains(later),
                "{label}, target in reach: wrong refusal {e:?} (want {later:?})"
            ),
            Ok(()) => panic!("{label}, target in reach: must be refused"),
        }
    }
}

/// Each character is found through its OWN `player` row's `entity_id`, on both sides. The re-keyed
/// `player` row names character 900 (B) or 901 (A), never the identity-derived id `pv_entity`
/// gives, and a decoy character sits under that identity-derived id, so a lookup by any other key
/// reads the decoy. The true character far with the decoy in reach is refused; the true
/// character in reach with the decoy far is accepted.
#[test]
fn ts5_challenge_reads_each_character_through_its_player_rows_entity_id() {
    let (zone, x, y) = PV_HERE;
    let far: PvTile = (zone, x + 5, y);
    let beside: PvTile = (zone, x + 1, y);
    // (label, the re-keyed player, its character id, its character's tile, the decoy's tile,
    // accepted). The other player stays on `PV_HERE`.
    type Keyed = (&'static str, PvId, u64, PvTile, PvTile, bool);
    let cases: [Keyed; 4] = [
        (
            "target's character far, a decoy on the caller's tile",
            pv_b(),
            900,
            far,
            PV_HERE,
            false,
        ),
        (
            "target's character beside the caller, a decoy far",
            pv_b(),
            900,
            beside,
            far,
            true,
        ),
        (
            "caller's character far, a decoy beside the target",
            pv_a(),
            901,
            far,
            beside,
            false,
        ),
        (
            "caller's character beside the target, a decoy far",
            pv_a(),
            901,
            beside,
            far,
            true,
        ),
    ];
    for (label, who, key, true_at, decoy_at, accepted) in cases {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.monster(11, pv_a(), 0);
        w.rejoin_as(who, key, true);
        w.move_entity(pv_entity(who), decoy_at);
        w.place(key, true_at);
        let got = pv_send(&fx, &w, pv_a(), pv_b(), vec![11]);
        if !accepted {
            assert_eq!(got, Err(PV_OUT_OF_RANGE.to_string()), "{label}");
            continue;
        }
        assert_eq!(got, pv_guest_verdict(), "{label}");
        if got.is_ok() {
            assert_eq!(
                w.sent(),
                vec![(pv_a(), pv_b(), PvStatus::Pending)],
                "{label}: one Pending challenge from the caller to the target"
            );
        }
    }
}

/// Range is checked when a challenge is SENT, never when it is answered. With challenge 100
/// (A -> B) Pending and the two characters in different zones, or either character gone: B's
/// accept still opens the battle (A against B, challenge 100 consumed), B's decline and A's cancel
/// still delete challenge 100 and its reaper.
#[test]
fn ts5_challenge_answers_are_not_range_checked() {
    type Call = fn(&spacetimedb::ReducerContext, u64) -> Result<(), String>;
    const PV_ELSEWHERE: PvTile = (crate::ZONE_0 + 1, 40, 40);
    let placements: [(&str, PvSetup); 3] = [
        ("different zones", |w| w.move_to(pv_b(), PV_ELSEWHERE)),
        ("the target's character gone", |w| w.unplace(pv_b())),
        ("the challenger's character gone", |w| w.unplace(pv_a())),
    ];
    let answers: [(&str, Call, PvId); 2] = [
        ("decline", super::decline_challenge, pv_b()),
        ("cancel", super::cancel_challenge, pv_a()),
    ];
    for (label, apart) in placements {
        {
            let fx = pv_fixture();
            let (w, _tactics) = pv_accept_world(&fx, 1);
            apart(&w);
            let got = fx.run_as_at(pv_b(), pv_at(PV_T0 + 5_000), |ctx| {
                super::accept_challenge(ctx, 100, vec![21])
            });
            assert_eq!(got, pv_guest_verdict(), "accept, {label}");
            if got.is_ok() {
                let opened: Vec<(PvId, PvId)> = w
                    .battles
                    .rows()
                    .iter()
                    .map(|b| (b.player_identity, b.opponent_identity))
                    .collect();
                assert_eq!(
                    opened,
                    vec![(pv_a(), pv_b())],
                    "accept, {label}: one battle, A against B"
                );
                assert_eq!(
                    w.challenge_ids(),
                    vec![101, 102],
                    "accept, {label}: challenge 100 consumed"
                );
            }
        }
        for (answer, call, who) in answers {
            let fx = pv_fixture();
            let w = pv_world(&fx, false);
            w.challenges
                .seed(&pv_challenge(100, pv_a(), pv_b(), PvStatus::Pending));
            w.reaper(500, 100);
            apart(&w);
            assert_eq!(
                fx.run_as(who, |ctx| call(ctx, 100)),
                Ok(()),
                "{answer}, {label}"
            );
            assert!(
                w.challenge_ids().is_empty(),
                "{answer}, {label}: challenge 100 deleted"
            );
            assert!(
                w.reaper_challenge_ids().is_empty(),
                "{answer}, {label}: its reaper disarmed"
            );
        }
    }
}

/// One fresh world (A and B joined on `PV_HERE`) where A owns every monster in `party`, the
/// first in party slot 0, the next in slot 1, and so on.
fn pv_party_world<'a>(fx: &'a PvFixture, party: &[u64]) -> PvWorld<'a> {
    let w = pv_world(fx, true);
    for (slot, &id) in (0u8..).zip(party) {
        w.monster(id, pv_a(), slot);
    }
    w
}

/// The range rule holds for every party size: with the target 3 tiles away, a party of 2
/// monsters and a party of `MAX_PARTY_SIZE`, each monster owned by the caller in its own party
/// slot, are each refused with the range text and write nothing. With the target on the caller's
/// tile the same party is accepted: one Pending challenge from the caller to the target, naming
/// exactly that party.
#[test]
fn ts5_challenge_range_refuses_a_far_target_for_a_party_of_two_or_the_maximum_size() {
    // (challenger, target, status, challenger_party_ids)
    type Sent = (PvId, PvId, PvStatus, Vec<u64>);
    let (zone, x, y) = PV_HERE;
    let sizes: [u8; 2] = [2, crate::MAX_PARTY_SIZE];
    for size in sizes {
        let party: Vec<u64> = (0..size).map(|slot| 11 + u64::from(slot)).collect();

        {
            let fx = pv_fixture();
            let w = pv_party_world(&fx, &party);
            w.move_to(pv_b(), (zone, x + 3, y));
            assert_eq!(
                pv_send(&fx, &w, pv_a(), pv_b(), party.clone()),
                Err(PV_OUT_OF_RANGE.to_string()),
                "a party of {size}, the target 3 tiles away"
            );
            assert!(
                w.challenges.rows().is_empty(),
                "a party of {size}, the target far: nothing inserted"
            );
        }

        {
            let fx = pv_fixture();
            let w = pv_party_world(&fx, &party);
            let got = pv_send(&fx, &w, pv_a(), pv_b(), party.clone());
            assert_eq!(
                got,
                pv_guest_verdict(),
                "a party of {size}, the target on the caller's tile"
            );
            if got.is_ok() {
                let sent: Vec<Sent> = w
                    .challenges
                    .rows()
                    .into_iter()
                    .map(|c| (c.challenger, c.target, c.status, c.challenger_party_ids))
                    .collect();
                assert_eq!(
                    sent,
                    vec![(pv_a(), pv_b(), PvStatus::Pending, party.clone())],
                    "a party of {size}, in reach: one Pending challenge naming exactly that party"
                );
            }
        }
    }
}

/// The range rule judges each character's stored tile, whatever it is doing. With the two
/// characters in range a challenge is accepted when the target, the caller or both are Walking
/// and when either is Jumping. With the characters 3 tiles apart and either one Walking, it is
/// refused with the range text and writes nothing.
#[test]
fn ts5_challenge_range_judges_the_stored_tile_of_a_walking_or_jumping_character() {
    use game_core::ActionState as PvActing;
    // (label, the caller's pose, the target's pose, accepted)
    type Posed = (&'static str, PvPose, PvPose, bool);
    let (zone, x, y) = PV_HERE;
    let beside: PvTile = (zone, x + 1, y);
    let two_south: PvTile = (zone, x, y + 2);
    let far: PvTile = (zone, x + 3, y);
    let cases: [Posed; 7] = [
        (
            "the target walking, beside the caller",
            (PV_HERE, PvActing::Idle),
            (beside, PvActing::Walking),
            true,
        ),
        (
            "the caller walking, beside the target",
            (PV_HERE, PvActing::Walking),
            (beside, PvActing::Idle),
            true,
        ),
        (
            "both walking, side by side",
            (PV_HERE, PvActing::Walking),
            (beside, PvActing::Walking),
            true,
        ),
        (
            "the target jumping on the caller's tile",
            (PV_HERE, PvActing::Idle),
            (PV_HERE, PvActing::Jumping),
            true,
        ),
        (
            "the caller jumping, 2 tiles from the target",
            (two_south, PvActing::Jumping),
            (PV_HERE, PvActing::Idle),
            true,
        ),
        (
            "the target walking, 3 tiles from the caller",
            (PV_HERE, PvActing::Idle),
            (far, PvActing::Walking),
            false,
        ),
        (
            "the caller walking, 3 tiles from the target",
            (far, PvActing::Walking),
            (PV_HERE, PvActing::Idle),
            false,
        ),
    ];
    for (label, caller, target, accepted) in cases {
        let fx = pv_fixture();
        let w = pv_world(&fx, true);
        w.monster(11, pv_a(), 0);
        w.pose(pv_a(), caller);
        w.pose(pv_b(), target);
        let got = pv_send(&fx, &w, pv_a(), pv_b(), vec![11]);
        if !accepted {
            assert_eq!(got, Err(PV_OUT_OF_RANGE.to_string()), "{label}");
            assert!(w.sent().is_empty(), "{label}: nothing inserted");
            continue;
        }
        assert_eq!(got, pv_guest_verdict(), "{label}");
        if got.is_ok() {
            assert_eq!(
                w.sent(),
                vec![(pv_a(), pv_b(), PvStatus::Pending)],
                "{label}: one Pending challenge from the caller to the target"
            );
        }
    }
}

// ===========================================================================
// The challenge range rule over the private walk. Range is judged first, on each party's private
// tile (the `character` row for a party with no private walk). In range, the challenge is
// refused "moving" while either party's tile is early: the slot of its latest tile change starts
// more than `EFFECT_LEAD_MS` after now, or its intent row holds a pending effect. Every
// challenge is sent at `PV_T0`.
// ===========================================================================

/// The refusal for a challenge while either party is moving.
const PV_MOVING: &str = "moving";

/// A private walk of `who`'s character on `tile` whose latest slot, a step, starts at
/// `slot_start_ms`.
fn pv_walk(who: PvId, tile: PvTile, slot_start_ms: i64) -> crate::schema::MoveIntent {
    let (zone_id, x, y) = tile;
    crate::schema::MoveIntent {
        entity_id: pv_entity(who),
        last_input_seq: 4,
        lock_allowance: 0,
        pending_relocation: None,
        held: None,
        held_until_ms: 0,
        pos: Some(game_core::TilePos { x, y }),
        zone_id,
        facing: game_core::Direction::South,
        action: game_core::ActionState::Walking,
        slot_start_ms,
        slot_dur_ms: game_core::STEP_MS,
        prev_kind: Some(game_core::MoveKind::Step(game_core::Direction::South)),
        stepped_since_press: false,
        pending_effect: None,
        prev_slot_start_ms: slot_start_ms - game_core::STEP_MS,
        run_open: false,
        event_debt: 0,
        event_debt_at_ms: 0,
        tile_slot_start_ms: slot_start_ms,
    }
}

/// The row a chain of turns, bumps or jumps in place leaves on `PV_HERE`: the latest tile change
/// at `tile_slot_start_ms`, the latest slot, of `kind`, at `slot_start_ms`. That latest slot
/// must start past the effect lead, so only the tile's slot can make the character standing.
fn pv_chain(
    who: PvId,
    tile_slot_start_ms: i64,
    slot_start_ms: i64,
    kind: game_core::MoveKind,
) -> crate::schema::MoveIntent {
    assert!(
        slot_start_ms > PV_T0 + game_core::EFFECT_LEAD_MS,
        "PRECONDITION: the latest slot starts past the effect lead"
    );
    crate::schema::MoveIntent {
        action: game_core::ActionState::Idle,
        slot_dur_ms: kind.dur_ms(),
        prev_kind: Some(kind),
        prev_slot_start_ms: slot_start_ms - kind.dur_ms(),
        tile_slot_start_ms,
        ..pv_walk(who, PV_HERE, slot_start_ms)
    }
}

/// A private walk of `who` on `tile` whose latest slot started a second ago.
fn pv_rest(who: PvId, tile: PvTile) -> crate::schema::MoveIntent {
    pv_walk(who, tile, PV_T0 - 1_000)
}

/// [`pv_walk`] holding a pending warp for a slot that started 50 ms ago.
fn pv_warping(who: PvId, tile: PvTile) -> crate::schema::MoveIntent {
    let slot_start_ms = PV_T0 - 50;
    crate::schema::MoveIntent {
        pending_effect: Some(crate::schema::PendingEffect {
            kind: crate::schema::EffectKind::Warp,
            due_ms: slot_start_ms - game_core::EFFECT_LEAD_MS,
            slot_ms: slot_start_ms,
        }),
        ..pv_walk(who, tile, slot_start_ms)
    }
}

/// One party: its `character` row's tile and its intent row (`None`: no intent row).
type PvParty = (PvTile, Option<crate::schema::MoveIntent>);

/// A and B joined with A's party monster 11, each party as given; A challenges B at `PV_T0`.
/// A refusal writes nothing (the PvP store, the characters and the intent rows unchanged) and
/// inserts no challenge; an acceptance inserts one Pending row from A to B.
fn pv_walk_case(caller: PvParty, target: PvParty) -> Result<(), String> {
    use spacetimedb::sats::bsatn::to_vec;
    let fx = pv_fixture();
    let w = pv_world(&fx, true);
    let intents = fx
        .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id)
        .unique();
    w.monster(11, pv_a(), 0);
    for (who, (tile, walk)) in [(pv_a(), caller), (pv_b(), target)] {
        w.move_to(who, tile);
        if let Some(row) = walk {
            intents.seed(&row);
        }
    }
    let walks_before = to_vec(&intents.rows()).unwrap();
    let got = pv_send(&fx, &w, pv_a(), pv_b(), vec![11]);
    assert_eq!(
        to_vec(&intents.rows()).unwrap(),
        walks_before,
        "a challenge writes no intent row"
    );
    if got.is_ok() {
        assert_eq!(
            w.sent(),
            vec![(pv_a(), pv_b(), PvStatus::Pending)],
            "an accepted challenge inserts one Pending row from A to B"
        );
    } else {
        assert!(w.sent().is_empty(), "a refused challenge inserts nothing");
    }
    got
}

/// The caller's latest slot starting 1 ms past the effect lead refuses the challenge "moving".
#[test]
fn a_challenge_by_a_caller_whose_slot_starts_past_the_effect_lead_is_refused_moving_wr261204_x16() {
    let late = PV_T0 + game_core::EFFECT_LEAD_MS + 1;
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_walk(pv_a(), PV_HERE, late))),
            (PV_HERE, Some(pv_rest(pv_b(), PV_HERE))),
        ),
        Err(PV_MOVING.to_string())
    );
}

/// The target's latest slot starting 1 ms past the effect lead refuses the challenge "moving".
#[test]
fn a_challenge_to_a_target_whose_slot_starts_past_the_effect_lead_is_refused_moving_wr261204_x16() {
    let late = PV_T0 + game_core::EFFECT_LEAD_MS + 1;
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_rest(pv_a(), PV_HERE))),
            (PV_HERE, Some(pv_walk(pv_b(), PV_HERE, late))),
        ),
        Err(PV_MOVING.to_string())
    );
}

/// Both parties' latest slots starting exactly at the effect lead are not moving: the challenge
/// is accepted.
#[test]
fn a_challenge_with_slots_starting_exactly_at_the_effect_lead_is_not_refused_wr261204_x16() {
    let edge = PV_T0 + game_core::EFFECT_LEAD_MS;
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_walk(pv_a(), PV_HERE, edge))),
            (PV_HERE, Some(pv_walk(pv_b(), PV_HERE, edge))),
        ),
        pv_guest_verdict()
    );
}

/// A pending effect on either party's intent row, its slot already started, refuses the
/// challenge "moving".
#[test]
fn a_pending_effect_on_either_party_refuses_the_challenge_moving_wr261204_x16() {
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_warping(pv_a(), PV_HERE))),
            (PV_HERE, Some(pv_rest(pv_b(), PV_HERE))),
        ),
        Err(PV_MOVING.to_string()),
        "the caller's effect"
    );
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_rest(pv_a(), PV_HERE))),
            (PV_HERE, Some(pv_warping(pv_b(), PV_HERE))),
        ),
        Err(PV_MOVING.to_string()),
        "the target's effect"
    );
}

/// Both slots started, both `character` rows on the same tile, and either party's private tile
/// 3 tiles away: the challenge gets the out-of-range refusal.
#[test]
fn a_challenge_is_refused_out_of_range_on_a_far_private_tile_wr261204_x16() {
    let (zone, x, y) = PV_HERE;
    let far: PvTile = (zone, x + 3, y);
    let started = PV_T0 - 100;
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_walk(pv_a(), far, started))),
            (PV_HERE, Some(pv_walk(pv_b(), PV_HERE, started))),
        ),
        Err(PV_OUT_OF_RANGE.to_string()),
        "the caller's private tile far"
    );
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_walk(pv_a(), PV_HERE, started))),
            (PV_HERE, Some(pv_walk(pv_b(), far, started))),
        ),
        Err(PV_OUT_OF_RANGE.to_string()),
        "the target's private tile far"
    );
}

/// Both slots started, either party's `character` row 3 tiles away and every private tile on
/// the same tile: the challenge is accepted.
#[test]
fn a_challenge_is_accepted_on_near_private_tiles_whatever_the_character_rows_wr261204_x16() {
    let (zone, x, y) = PV_HERE;
    let far: PvTile = (zone, x + 3, y);
    let started = PV_T0 - 100;
    assert_eq!(
        pv_walk_case(
            (far, Some(pv_walk(pv_a(), PV_HERE, started))),
            (PV_HERE, Some(pv_walk(pv_b(), PV_HERE, started))),
        ),
        pv_guest_verdict(),
        "the caller's character row far"
    );
    assert_eq!(
        pv_walk_case(
            (PV_HERE, Some(pv_walk(pv_a(), PV_HERE, started))),
            (far, Some(pv_walk(pv_b(), PV_HERE, started))),
        ),
        pv_guest_verdict(),
        "the target's character row far"
    );
}

/// A caller with no intent row is never moving and is judged on its `character` row.
#[test]
fn a_caller_with_no_intent_row_is_judged_on_its_character_row_wr261204_x16() {
    let (zone, x, y) = PV_HERE;
    let far: PvTile = (zone, x + 3, y);
    assert_eq!(
        pv_walk_case((PV_HERE, None), (PV_HERE, Some(pv_rest(pv_b(), PV_HERE)))),
        pv_guest_verdict(),
        "the caller's character row near"
    );
    assert_eq!(
        pv_walk_case((far, None), (PV_HERE, Some(pv_rest(pv_b(), PV_HERE)))),
        Err(PV_OUT_OF_RANGE.to_string()),
        "the caller's character row far"
    );
}

/// The slot start of a tile change that ended long before `PV_T0`.
const PV_LONG_PAST: i64 = PV_T0 - 5_000;
const PV_TURN: game_core::MoveKind = game_core::MoveKind::Turn(game_core::Direction::South);

/// A challenges B with `who` (A or B) as `party` and the other at rest on `PV_HERE`.
fn pv_beside_rest(who: PvId, party: PvParty) -> Result<(), String> {
    if who == pv_a() {
        pv_walk_case(party, (PV_HERE, Some(pv_rest(pv_b(), PV_HERE))))
    } else {
        pv_walk_case((PV_HERE, Some(pv_rest(pv_a(), PV_HERE))), party)
    }
}

/// [`pv_beside_rest`] with `who`'s row a [`pv_chain`].
fn pv_chain_case(
    who: PvId,
    tile_slot_start_ms: i64,
    slot_start_ms: i64,
    kind: game_core::MoveKind,
) -> Result<(), String> {
    let row = pv_chain(who, tile_slot_start_ms, slot_start_ms, kind);
    pv_beside_rest(who, (PV_HERE, Some(row)))
}

/// [`pv_beside_rest`] with `who`'s latest slot a step starting 400 ms after `PV_T0`, its
/// `character` row on `published` and its private tile `private`.
fn pv_early_step_case(who: PvId, published: PvTile, private: PvTile) -> Result<(), String> {
    pv_beside_rest(who, (published, Some(pv_walk(who, private, PV_T0 + 400))))
}

/// The tile `dx` east of `PV_HERE`.
fn pv_east(dx: i32) -> PvTile {
    let (zone, x, y) = PV_HERE;
    (zone, x + dx, y)
}

/// A target that keeps turning on one tile is standing: the challenge is accepted however far
/// ahead its latest turn starts.
#[test]
fn a_challenge_to_a_target_that_keeps_turning_is_accepted_rb171_c2_1() {
    for lead in [151, 300, 450, 550] {
        assert_eq!(
            pv_chain_case(pv_b(), PV_LONG_PAST, PV_T0 + lead, PV_TURN),
            pv_guest_verdict(),
            "the latest turn starts {lead} ms ahead"
        );
    }
}

/// A caller that keeps turning on one tile is standing: its challenge is accepted however far
/// ahead its latest turn starts.
#[test]
fn a_challenge_by_a_caller_that_keeps_turning_is_accepted_rb171_c2_1() {
    for lead in [151, 300, 450, 550] {
        assert_eq!(
            pv_chain_case(pv_a(), PV_LONG_PAST, PV_T0 + lead, PV_TURN),
            pv_guest_verdict(),
            "the latest turn starts {lead} ms ahead"
        );
    }
}

/// Either party bumping a wall is standing: the challenge is accepted.
#[test]
fn a_challenge_with_either_party_bumping_a_wall_is_accepted_rb171_c2_1() {
    let bump = game_core::MoveKind::Bump(game_core::Direction::South);
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_chain_case(who, PV_LONG_PAST, PV_T0 + 400, bump),
            pv_guest_verdict(),
            "{label} bumps"
        );
    }
}

/// Either party jumping in place is standing: the challenge is accepted.
#[test]
fn a_challenge_with_either_party_jumping_in_place_is_accepted_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_chain_case(who, PV_LONG_PAST, PV_T0 + 400, game_core::MoveKind::Jump),
            pv_guest_verdict(),
            "{label} jumps in place"
        );
    }
}

/// A row holding the column's default, 0, and a latest turn ahead is standing, on either side.
#[test]
fn a_challenge_over_a_default_tile_slot_is_accepted_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_chain_case(who, 0, PV_T0 + 450, PV_TURN),
            pv_guest_verdict(),
            "{label}'s row holds the default"
        );
    }
}

/// Two steps then two turns, all accepted at `PV_T0`: the second step's slot starts 200 ms ahead,
/// so the challenge is refused "moving" whichever party sent them.
#[test]
fn a_challenge_over_an_unarrived_step_behind_two_turns_is_refused_moving_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_chain_case(who, PV_T0 + 200, PV_T0 + 550, PV_TURN),
            Err(PV_MOVING.to_string()),
            "{label}'s step"
        );
    }
}

/// With two turns behind it, a tile change starting 151 ms ahead refuses the challenge "moving"
/// and one starting exactly at the effect lead, 150 ms, does not.
#[test]
fn a_challenge_is_refused_moving_only_past_the_effect_lead_of_the_tile_slot_rb171_c2_1() {
    let edge = PV_T0 + game_core::EFFECT_LEAD_MS;
    // From a step's start to the start of the second turn behind it.
    let behind = game_core::STEP_MS + game_core::TURN_MS;
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_chain_case(who, edge + 1, edge + 1 + behind, PV_TURN),
            Err(PV_MOVING.to_string()),
            "{label}'s tile slot 1 ms past the lead"
        );
        assert_eq!(
            pv_chain_case(who, edge, edge + behind, PV_TURN),
            pv_guest_verdict(),
            "{label}'s tile slot at the lead"
        );
    }
}

/// Either party mid-step and 8 tiles away on both its rows: the refusal is the range one.
#[test]
fn a_challenge_with_a_far_moving_party_is_refused_out_of_range_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_early_step_case(who, pv_east(8), pv_east(8)),
            Err(PV_OUT_OF_RANGE.to_string()),
            "{label} is far and moving"
        );
    }
}

/// Either party mid-step onto a private tile 3 tiles away, its `character` row on the other's
/// tile: range is judged first, on the private tile, so the refusal is the range one.
#[test]
fn a_challenge_is_judged_on_range_before_moving_on_the_private_tile_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_early_step_case(who, PV_HERE, pv_east(3)),
            Err(PV_OUT_OF_RANGE.to_string()),
            "{label}'s private tile is out of range"
        );
    }
}

/// Either party mid-step onto a private tile 2 tiles away, its `character` row 8 away: in range
/// on the private tile, so the refusal is "moving".
#[test]
fn a_challenge_in_range_on_the_private_tile_of_a_moving_party_is_refused_moving_rb171_c2_1() {
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_early_step_case(who, pv_east(8), pv_east(2)),
            Err(PV_MOVING.to_string()),
            "{label}'s private tile is in range"
        );
    }
}

/// Either party mid-step in another zone, at the same coordinates: the refusal is the range one.
#[test]
fn a_challenge_with_a_moving_party_in_another_zone_is_refused_out_of_range_rb171_c2_1() {
    let (zone, x, y) = PV_HERE;
    let elsewhere: PvTile = (zone + 1, x, y);
    for (label, who) in [("the caller", pv_a()), ("the target", pv_b())] {
        assert_eq!(
            pv_early_step_case(who, elsewhere, elsewhere),
            Err(PV_OUT_OF_RANGE.to_string()),
            "{label} is in another zone"
        );
    }
}
