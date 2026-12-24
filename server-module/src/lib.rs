//! monster-realm server module (`spacetimedb` crate 2.16.1, lockstep with the 2.16.1 host).
//!
//! The authoritative imperative shell: tables hold the world's truth; reducers are
//! the only writers, beside the four account-check procedures of `account_checks.rs`,
//! which write that module's tables and the host's allowlist. Reducers are THIN — validate `ctx.sender()` + legality, delegate
//! the rule to `game-core` (the SSOT `apply_move`), write tables; reject with `Err`,
//! never clamp. Movement is **server-dated and per-zone**: the reducer that
//! accepts an input applies it to private walk state (`movement::enqueue_move`); a
//! per-zone scheduled `movement_tick` publishes each character's state and runs only
//! for zones a player's character is in.
//! Time columns are `i64` ms (round-trip `game_core::Millis`). Syntax: crate 2.x.
//!
//! The former monolith is split into cohesive domain submodules.
//! This `lib.rs` is reduced to module wiring + crate-wide constants + the
//! lifecycle reducers (`init` / `sync_content` / `on_connect` / `on_disconnect`).

use crate::content::sync_content_inner;
use crate::movement::movement_tick_schedule;
use crate::schema::{
    character, config, move_intent, player, player_conversation, player_session, zone_def, Config,
    PlayerSession,
};
use spacetimedb::{Identity, ReducerContext, Table};

// --- Domain modules ---------
mod access;
mod account_checks;
mod accounts;
mod battle;
mod content;
mod content_cache;
mod economy;
mod evolution;
mod guards; // Bare and unconditional by contract — a target-selected wasm twin of this module is a review stop; gated by the rb77_ tests in guards_tests.rs
mod inventory;
mod marshal;
mod module_info;
mod monster_mgmt;
mod movement;
mod npc;
mod observability;
mod onboarding;
mod playtest;
mod privacy;
mod pvp;
mod raising;
mod ranking;
mod schema;
mod summary_reaper;
mod tactics;
mod tactics_settle;
mod taming;
mod trading;
mod trading_session;
mod world_binding;

/// What this build does about ownership. The wasm artefact carries it as the custom section
/// `mr_build_profile`, so a recipe can read back what it built (`just module-profile`).
#[cfg_attr(target_arch = "wasm32", link_section = "mr_build_profile")]
#[used]
static MR_BUILD_PROFILE: [u8; accounts::profile_section_len(&accounts::BUILD_PROFILE)] =
    accounts::profile_section(&accounts::BUILD_PROFILE);

#[cfg(test)]
#[path = "native_host_tests.rs"]
mod native_host_tests;

#[cfg(test)]
#[path = "privacy_enforcement_tests.rs"]
mod privacy_enforcement_tests;

#[cfg(test)]
#[path = "lifecycle_tests.rs"]
mod lifecycle_tests;

// --- Crate-wide constants ---------------------------------------------------
pub(crate) const ZONE_0: u32 = 0;
/// The seeded-content version. It is defined once, in `game-core`, and bumped there.
pub(crate) use game_core::CONTENT_VERSION;
pub(crate) const SPRITE_PLAYER: u32 = 0;
pub(crate) const MAX_NAME_LEN: usize = 24;
pub(crate) const MAX_PARTY_SIZE: u8 = game_core::PARTY_SIZE; // SSOT
pub(crate) const STARTER_SPECIES_ID: u32 = 1;
/// 255 sentinel = monster is in the box (not in any party slot).
pub(crate) const PARTY_SLOT_NONE: u8 = game_core::PARTY_SLOT_NONE; // SSOT
/// Zero-byte sentinel identity for the unowned wild opponent of a wild encounter.
/// No real connection holds this identity, so a wild battle's
/// `opponent_identity` can never collide with a player's.
pub(crate) const WILD_IDENTITY: Identity = Identity::from_byte_array([0u8; 32]);
/// anonymization sentinel: the identity stamped onto
/// a deleted party's side of a surviving `battle` row. The VALUE is game-core's
/// `TOMBSTONE_IDENTITY_BYTES` SSOT (all 0xFF) — distinct by construction from
/// the all-zero `WILD_IDENTITY` above, so an anonymized PvP battle can never be
/// reclassified as wild by the `guards.rs` wild checks. Declared HERE, not in
/// accounts.rs, whose guest-claim gate bans the byte-array constructor.
pub(crate) const TOMBSTONE_IDENTITY: Identity =
    Identity::from_byte_array(game_core::TOMBSTONE_IDENTITY_BYTES);

// --- Private helpers --------------------------------------------------------

/// Pure reconcile seam: given the live zone ids, the zones that hold a
/// player's character, and the current `(schedule row id, zone_id)` pairs, plan
/// `(row ids to remove, zone ids to arm)`. A row is removed only when its zone no
/// longer exists; a zone is armed only when it exists, is occupied and has no
/// row. A scheduled zone with nobody in it is left alone: its own next tick
/// sends its NPCs home and removes the row. Both halves come back sorted
/// ascending (deterministic apply order — HashSet iteration order must not leak
/// into row writes).
pub(crate) fn plan_schedule_reconcile(
    zone_ids: &[u32],
    occupied: &[u32],
    scheduled: &[(u64, u32)],
) -> (Vec<u64>, Vec<u32>) {
    let live: std::collections::HashSet<u32> = zone_ids.iter().copied().collect();
    let scheduled_zones: std::collections::HashSet<u32> =
        scheduled.iter().map(|&(_, zone_id)| zone_id).collect();
    let mut to_remove: Vec<u64> = scheduled
        .iter()
        .filter(|&&(_, zone_id)| !live.contains(&zone_id))
        .map(|&(row_id, _)| row_id)
        .collect();
    to_remove.sort_unstable();
    let mut to_add: Vec<u32> = occupied
        .iter()
        .copied()
        .filter(|zone_id| live.contains(zone_id) && !scheduled_zones.contains(zone_id))
        .collect();
    to_add.sort_unstable();
    to_add.dedup();
    (to_remove, to_add)
}

/// Idempotent schedule reconcile, called from both `init` and `sync_content`:
/// removes rows for zones that no longer exist in `zone_def` (they would log a
/// map error every tick) and arms any zone a player's character is in that has
/// lost its row. A world with no players ends with no zone armed by this
/// function. Imperative shell: the diff is owned by the pure
/// `plan_schedule_reconcile` seam above.
fn ensure_zone_schedules(ctx: &ReducerContext) {
    let zone_ids: Vec<u32> = ctx.db.zone_def().iter().map(|z| z.zone_id).collect();
    let occupied: Vec<u32> = ctx
        .db
        .player()
        .iter()
        .filter_map(|p| ctx.db.character().entity_id().find(p.entity_id))
        .map(|c| c.zone_id)
        .collect();
    let scheduled: Vec<(u64, u32)> = ctx
        .db
        .movement_tick_schedule()
        .iter()
        .map(|s| (s.id, s.zone_id))
        .collect();
    let (to_remove, to_add) = plan_schedule_reconcile(&zone_ids, &occupied, &scheduled);
    for row_id in to_remove {
        ctx.db.movement_tick_schedule().id().delete(row_id);
    }
    for zone_id in to_add {
        crate::movement::arm_zone_tick(ctx, zone_id);
    }
}

// --- Lifecycle reducers -----------------------------------------------------
#[spacetimedb::reducer(init)]
pub fn init(ctx: &ReducerContext) {
    ctx.db.config().insert(Config {
        id: 0,
        // Unseeded sentinel (0 != CONTENT_VERSION) so sync_content_inner ALWAYS
        // seeds on first init; the early-return only fires on a redundant re-sync.
        content_version: 0,
        owner_identity: ctx.sender(),
    });
    sync_content_inner(ctx).expect("content seeding failed on init");
    crate::module_info::ensure_module_info(ctx);
    ensure_zone_schedules(ctx);
    crate::playtest::ensure_playtest_reaper(ctx);
    crate::summary_reaper::ensure_battle_summary_reaper(ctx);
    crate::observability::ensure_mr_heartbeat(ctx);
    crate::accounts::ensure_deletion_reapers_armed(ctx);
    crate::privacy::ensure_export_bundle_reaper(ctx);
    crate::ranking::refresh_leaderboard_top(ctx);
    log::info!(
        "{{\"evt\":\"init\",\"zones\":{}}}",
        ctx.db.zone_def().iter().count()
    );
}

#[spacetimedb::reducer]
pub fn sync_content(ctx: &ReducerContext) -> Result<(), String> {
    let cfg = ctx
        .db
        .config()
        .id()
        .find(0)
        .ok_or_else(|| "sync_content: config row missing".to_string())?;
    // Zero-identity means the DB was published before M12.5b (owner_identity was not
    // yet stored in Config). `init` runs ONLY at DB creation, so a plain re-publish
    // never re-registers the owner — the only working remedy is
    // `spacetime publish --delete-data` (destructive), which re-runs `init`.
    if cfg.owner_identity == Identity::from_byte_array([0u8; 32]) {
        return Err(
            "sync_content: owner_identity not registered — module was published before \
             M12.5b; `init` only runs at DB creation, so recovery requires \
             `spacetime publish --delete-data` (destructive: wipes all data) to re-run \
             init and register the owner"
                .to_string(),
        );
    }
    if ctx.sender() != cfg.owner_identity {
        return Err("sync_content: caller is not the module owner".to_string());
    }
    sync_content_inner(ctx)?;
    // Outside `sync_content_inner`'s version gate: a publish that changes the module but not
    // the content still has to refresh the protocol numbers.
    crate::module_info::ensure_module_info(ctx);
    ensure_zone_schedules(ctx);
    crate::playtest::ensure_playtest_reaper(ctx);
    crate::summary_reaper::ensure_battle_summary_reaper(ctx);
    crate::observability::ensure_mr_heartbeat(ctx);
    crate::accounts::ensure_deletion_reapers_armed(ctx);
    crate::privacy::ensure_export_bundle_reaper(ctx);
    crate::ranking::refresh_leaderboard_top(ctx);
    Ok(())
}

/// Lifecycle: refuse an identity the world's access rule does not admit, record the live
/// connection, arm a re-check of the account the identity plays under when one is due
/// (`account_checks::arm_recheck_at_connect`, which cannot fail), then lazy-provision or touch
/// an `account`. Returning `Err` from this hook
/// DISCONNECTS the client (crate doc). The admission check is the first statement and the one
/// refusal an anonymous connection can meet: under `Open`, the rule of a world with no
/// `world_access` row, it admits everyone. Anonymous play is FIRST-CLASS: after that check no
/// fallible statement precedes the `has_jwt()` early return. The JWT test is hoisted into a
/// bool, the session record (`open_player_session`) runs for every admitted connection,
/// anonymous ones included, and only then does the JWT-less path return `Ok`.
/// The vendor's canonical example for this hook REJECTS JWT-less connections —
/// that pattern is NOT copied here. All provisioning logic lives in
/// `accounts.rs`; this hook only branches on presence of a
/// JWT and delegates.
#[spacetimedb::reducer(client_connected)]
pub fn on_connect(ctx: &ReducerContext) -> Result<(), String> {
    access::require_admitted_at_connect(ctx)?;
    let jwt = ctx.sender_auth().has_jwt();
    open_player_session(ctx);
    account_checks::arm_recheck_at_connect(ctx, &accounts::BUILD_PROFILE);
    if !jwt {
        return Ok(());
    }
    accounts::provision_or_touch_account(ctx)
}

/// Force-resolve every live interaction for `identity` — the tactical resolver
/// first, then trade offers, trade sessions, PvP battles, legacy wild battles
/// and challenges.
/// Shared by BOTH `on_disconnect` and the erase sweep (`accounts::erase_all`,
/// which the deletion cascade and a character owner's unbind run), so a resolver
/// added to this bundle is picked up by every caller automatically. The tactical resolver runs
/// FIRST because `battle::resolve_wild_battle_on_disconnect` DELETES an
/// `Ongoing` wild anchor: the tactical path must leave the anchor terminal
/// (`Fled`, HP persisted, READY rows voided, GC armed) before the legacy
/// resolver looks, or the tactical rows are orphaned (R-bt-7-BT8ORPHANS). The bundle is the
/// DISPATCH list, never a table-census-derived wrapper set — a census-derived
/// list silently drops the wild-battle resolve (no reaper covers wild rows)
/// and soft-locks the abandoned battle forever. Performs no row write itself;
/// each callee owns its own tables' writes. Call order notes, unchanged from
/// the original body: trade offers and trade sessions end before any
/// player-row deletion so the lookups still resolve identity (no assets move —
/// never physically escrowed); the PvP forfeit and the
/// wild resolve both need identity lookups in write_back to resolve; the
/// challenge-cancel is order-immaterial vs the others (disjoint row
/// classes).
pub(crate) fn resolve_all_live_interactions(ctx: &ReducerContext, identity: Identity) {
    tactics::resolve_tactical_on_disconnect(ctx, identity);
    trading::cancel_trades_on_disconnect(ctx, identity);
    trading_session::delete_sessions_of(ctx, identity);
    pvp::forfeit_on_disconnect(ctx, identity);
    battle::resolve_wild_battle_on_disconnect(ctx, identity);
    pvp::cancel_challenges_on_disconnect(ctx, identity);
}

/// erase the `character` row and its `move_intent` row, both reachable via the
/// live `player` anchor's `entity_id` join — strictly BEFORE the player display-name tombstone
/// write (the spec's character-before-player order pin). Usually a no-op:
/// presence rows are deleted on disconnect, so only a connected-at-fire
/// session has one. Never touches the `player` row itself (it survives as
/// the anchor). The character's zone is sent its leave first (`movement::publish_leave`).
pub(crate) fn erase_character_rows(ctx: &ReducerContext, owner: Identity) {
    if let Some(p) = ctx.db.player().identity().find(owner) {
        movement::publish_leave(ctx, p.entity_id);
        ctx.db.character().entity_id().delete(p.entity_id);
        ctx.db.move_intent().entity_id().delete(p.entity_id);
    }
}

/// Record the connection that just opened. Infallible on
/// purpose — it runs BEFORE `on_connect`'s anonymous early return, where an
/// `Err` or a panic would reject the connection. `client_connected` always
/// carries a connection id (vendor lifecycle contract); the `None` arm is the
/// native-test/`init`-style context and records nothing. Delete-before-insert
/// keeps a re-entrant hook for an id that already holds a row from panicking on
/// the PK (the vendor's `insert_or_update` is `unstable`-gated). Names ONLY the
/// `player_session` accessor — the wiring pin freezes that.
fn open_player_session(ctx: &ReducerContext) {
    let Some(conn) = ctx.connection_id() else {
        return;
    };
    ctx.db.player_session().connection_id().delete(conn);
    ctx.db.player_session().insert(PlayerSession {
        connection_id: conn,
        identity: ctx.sender(),
    });
}

/// Does `identity` still have a live connection on record? THE decision
/// `on_disconnect` makes: the disconnecting connection's
/// own row is deleted first, so a `true` here means ANOTHER socket — a second
/// tab, a reconnect that overlapped the old socket's lagging close, or a real
/// session shadowed by an ephemeral HTTP reducer call — is still live and the
/// force-resolves must not fire. Read-only, so the native host executes it.
pub(crate) fn has_live_session(ctx: &ReducerContext, identity: Identity) -> bool {
    ctx.db
        .player_session()
        .identity()
        .filter(identity)
        .next()
        .is_some()
}

/// The identity behind every live connection, one entry per connection (an identity with two
/// sockets appears twice). Read by `access::set_world_access` when the rule leaves `Open`.
pub(crate) fn live_session_identities(ctx: &ReducerContext) -> Vec<Identity> {
    ctx.db
        .player_session()
        .iter()
        .map(|session| session.identity)
        .collect()
}

/// erase every `player_session` row `owner` holds — presence bookkeeping
/// goes with the presence rows. A subject deleted while connected keeps
/// such a row until this step; afterwards that socket's own close is
/// last-out and runs the legacy cleanup, which is right for a tombstoned
/// account. The same holds for a character owner that unbinds over a live
/// connection: until it reconnects, the close of any one of its sockets is
/// last-out.
pub(crate) fn erase_player_sessions(ctx: &ReducerContext, owner: Identity) {
    ctx.db.player_session().identity().delete(owner);
}

/// Delete `owner`'s `player` row. `world_binding::unbind_world_account` runs it after the erase
/// sweep (`accounts::erase_all`), which deletes the row's `character` and `move_intent` rows and
/// keeps the `player` row itself. The deletion gate refuses every later call of a deleted
/// account; an unbound identity goes on calling reducers, so it is left no presence row to act
/// through, and its next `join_game` starts from none.
pub(crate) fn erase_player_row(ctx: &ReducerContext, owner: Identity) {
    ctx.db.player().identity().delete(owner);
}

/// Lifecycle: the disconnecting socket's row goes first; the trade / PvP /
/// wild-battle / challenge force-resolves and the presence deletes run ONLY
/// when no other connection of this identity is on record.
/// The character's position is saved as it is deleted, after the force-resolves:
/// none of them moves a character, and a whiteout one of them causes leaves a
/// relocation request the save honours (`movement::save_last_position`), so a
/// returning account resumes where it belongs. The zone the character is deleted from is
/// sent its leave in the same transaction (`movement::publish_leave`).
/// A lone ephemeral connection is still last-out, so a CLI `join_game` still
/// leaves no presence row.
#[spacetimedb::reducer(client_disconnected)]
pub fn on_disconnect(ctx: &ReducerContext) {
    let me = ctx.sender();
    let leaving = ctx.connection_id();
    if let Some(conn) = leaving {
        ctx.db.player_session().connection_id().delete(conn);
    }
    if has_live_session(ctx, me) {
        return;
    }
    // Resolve live trades / PvP / wild battles / challenges.
    // Must run before the player-row deletion below so identity lookups still
    // resolve.
    resolve_all_live_interactions(ctx, me);
    // Clean up transient conversation row so a reconnecting player cannot
    // advance a stale dialogue from a different zone/position.
    ctx.db.player_conversation().owner_identity().delete(me);
    if let Some(p) = ctx.db.player().identity().find(me) {
        // Where the character stands now, or the tile a pending relocation asks
        // for, is where the next `join_game` puts it.
        movement::save_last_position(ctx, me, p.entity_id);
        movement::publish_leave(ctx, p.entity_id);
        ctx.db.character().entity_id().delete(p.entity_id);
        ctx.db.move_intent().entity_id().delete(p.entity_id);
        ctx.db.player().identity().delete(me);
    }
}

// Dev-only clock control: its reducer and imports are behind `dev_reducers`. The module line
// carries no `cfg` because the deletion-gate census parses only bare and `cfg(test)` module lines.
mod dev_clock;

// Load-test placement: its reducer and imports are behind `load_test_zones`; the module line is
// bare for the same reason as `dev_clock`'s.
mod load_dev;
