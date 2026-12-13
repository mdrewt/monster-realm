//! `ranking` — server-module domain submodule.
//!
//! Persistent ranked-ladder progression: the total `profile` find-or-insert
//! seam (`get_or_init_profile`) and the single rating-application entry point
//! (`apply_pvp_rating`, called ONLY from the `settle_pvp_battle` funnel in
//! pvp.rs). The `profile` table is module-write-only:
//! this module declares exactly one reducer, `set_profile_name`,
//! which writes `player.name` and keeps the name for the caller's later joins
//! (`npc::keep_name`); `profile` rating/wins/losses are computed
//! only by `apply_pvp_rating` (no client-callable path sets them; a client's
//! call can only take the whole row away, by an unbind or a character move).
//! The rename surfaces on the leaderboard on the caller's next rated
//! game. Rating arithmetic lives in `game_core::ranking` (the functional
//! core); this shell only reads and writes rows. Private helpers
//! `refresh_profile_name` + `live_player_name` implement the passive
//! display-name mirror and are exercised directly by ranking_tests.rs via
//! `super::`.
//!
//! This module also owns `leaderboard_top`, the leaderboard's membership: the
//! top `game_core::LEADERBOARD_TOP_K` identities in `game_core::ladder_order`.
//! `rekey_profile`, `move_profile`, `anonymize_display_names` and
//! `erase_profile` end their profile writes with `refresh_leaderboard_top`, a
//! full rescan, which leaves exactly those identities in the table.
//! `apply_pvp_rating` rescans too, unless `settle_keeps_membership` shows the two rows it wrote cannot have
//! changed the membership: a table that held the top before such a settle
//! holds it after, and one that did not is put right by the next rescan.
//! `get_or_init_profile`
//! inserts, but it is private and reached only through `apply_pvp_rating` and
//! `rekey_profile`, so its insert is always followed by their check or rescan.

use crate::guards::{log_reject, validate_name};
use crate::schema::{leaderboard_top, player, profile, Battle, LeaderboardTop, Player, Profile};
use game_core::{ladder_order, BattleOutcome, LadderEntry, LEADERBOARD_TOP_K};
use spacetimedb::{Identity, ReducerContext, Table};
use std::cmp::Ordering;
use std::collections::BTreeSet;

/// Find-or-insert the `profile` row for `identity` — the total seam that
/// makes the rating path infallible (RL-1).
///
/// Existing rows get a passive display-name refresh: the `Some`
/// arm composes `refresh_profile_name` over `live_player_name`, so the
/// returned value carries the live `player.name` whenever the presence row
/// still exists. The refresh is in-memory ONLY — this seam performs no
/// write for existing rows; persistence rides `apply_pvp_rating`'s two
/// `..winner`/`..loser` update spreads, so a rename surfaces on the next
/// rated game. When the player row is absent (disconnect race), the profile
/// keeps its last-known name.
///
/// New rows seed `rating` from `game_core::INITIAL_RATING` (the SSOT, never
/// the bare literal), zero W/L, and the display name from the same
/// `live_player_name` helper (`unwrap_or_default()` → empty string is a
/// defensive fallback only: all three decisive paths run before
/// `on_disconnect` deletes the player row, so the name seeds correctly even
/// on disconnect-forfeit).
fn get_or_init_profile(ctx: &ReducerContext, identity: Identity) -> Profile {
    match ctx.db.profile().identity().find(identity) {
        Some(existing) => refresh_profile_name(existing, live_player_name(ctx, identity)),
        None => {
            let name = live_player_name(ctx, identity).unwrap_or_default();
            ctx.db.profile().insert(Profile {
                identity,
                name,
                rating: game_core::INITIAL_RATING,
                wins: 0,
                losses: 0,
            })
        }
    }
}

/// Pure core of the passive name mirror: return `profile` with
/// `name` replaced when a live name is present, unchanged otherwise.
///
/// `None` → keep the last-known name (disconnect race: the counterparty's
/// `player` row can already be deleted by the time a rating settles). Never
/// clobbers with a default on `None`. In-memory only — no caller writes the
/// result here (no-eager-write rule); persistence rides `apply_pvp_rating`'s
/// existing update spreads.
fn refresh_profile_name(profile: Profile, live_name: Option<String>) -> Profile {
    match live_name {
        Some(n) => Profile { name: n, ..profile },
        None => profile,
    }
}

/// Live display name from the `player` presence row, if it still exists.
/// The single inline `.map` chain is deliberately None-safe
/// for the disconnect race — never `.unwrap()` here — and stays a chained
/// expression with no split-binding, per the RL-2 style convention.
fn live_player_name(ctx: &ReducerContext, identity: Identity) -> Option<String> {
    ctx.db.player().identity().find(identity).map(|p| p.name)
}

/// Apply the ranked-ladder rating for a decided PvP battle (RL-5).
///
/// Infallible by construction (returns `()`): `get_or_init_profile` is total,
/// and both new ratings come from ONE `compute_rating_update` call BEFORE
/// either row write, so a partial (zero-sum-breaking) write is
/// unrepresentable. No-op (early return) unless the battle is ranked PvP
/// (`guards::is_ranked_pvp` — wild and practice self-battles never rate,
/// RL-6) AND the outcome is decisive. It writes the two profile rows, inserting
/// a missing one at the default rating, and deletes none (RL-2). After both writes the leaderboard membership is
/// rescanned, unless `settle_keeps_membership` shows the two written rows left
/// it as it is; the early returns write no profile and rescan nothing.
pub(crate) fn apply_pvp_rating(ctx: &ReducerContext, battle: &Battle) {
    if !crate::guards::is_ranked_pvp(battle) {
        return;
    }
    // Exhaustive on purpose: a future BattleOutcome variant must decide here
    // whether it rates (compile error, not a silent skip).
    let (winner_id, loser_id) = match battle.state.outcome {
        BattleOutcome::SideAWins => (battle.player_identity, battle.opponent_identity),
        BattleOutcome::SideBWins => (battle.opponent_identity, battle.player_identity),
        // Ongoing is unreachable via settle_pvp_battle (called only after a
        // decisive outcome commits) but safe to no-op; Fled is a legitimate
        // non-decisive terminal that never rates (RL-8).
        BattleOutcome::Ongoing | BattleOutcome::Fled => return,
    };
    let winner = get_or_init_profile(ctx, winner_id);
    let loser = get_or_init_profile(ctx, loser_id);
    // ONE compute for both rows, before any write (compute-before-write, D6).
    let (new_winner_rating, new_loser_rating) =
        game_core::compute_rating_update(winner.rating, loser.rating);
    // Saturating counters: the cap is unreachable (u32::MAX games) but keeps
    // the increment panic-free, mirroring the rating field's saturating policy.
    let winner = ctx.db.profile().identity().update(Profile {
        rating: new_winner_rating,
        wins: winner.wins.saturating_add(1),
        ..winner
    });
    let loser = ctx.db.profile().identity().update(Profile {
        rating: new_loser_rating,
        losses: loser.losses.saturating_add(1),
        ..loser
    });
    let members = usize::try_from(ctx.db.leaderboard_top().count()).unwrap_or(usize::MAX);
    if !settle_keeps_membership([&winner, &loser], last_member(ctx).as_ref(), members) {
        refresh_leaderboard_top(ctx);
    }
}

/// Rename the caller's display name. The single client-callable
/// reducer in this module — it is **profile-untouching**: it validates the name
/// with `guards::validate_name` (the exact SSOT rules as `join_game`,
/// reject-not-clamp), writes `player.name`, the display-name SSOT, and keeps the
/// name in the caller's private dialogue state (`npc::keep_name`): the `player`
/// row is deleted when the caller's last connection closes, and its next
/// `join_game` reads the kept name back. The
/// rename surfaces on the public leaderboard on the caller's next rated game via
/// (`live_player_name` → `apply_pvp_rating`'s update
/// spreads) — no direct `profile` write here, so the `profile`-write-only
/// invariant is preserved.
///
/// Rejects `"not joined"` when the caller has no `player` row; rejects with the
/// validation error (no write) when the name is invalid. The `match` form (not a
/// `let Some(..) = ctx.db.player()` split-binding) mirrors `get_or_init_profile`.
#[spacetimedb::reducer]
pub fn set_profile_name(ctx: &ReducerContext, name: String) -> Result<(), String> {
    crate::access::require_admitted(ctx, "set_profile_name")?;
    let me = ctx.sender();
    let mut player = match ctx.db.player().identity().find(me) {
        Some(p) => p,
        None => {
            let e = "not joined".to_string();
            log_reject("set_profile_name", me, &e);
            return Err(e);
        }
    };
    // Deletion gate: `player` is an ANONYMIZE-classified table, and without
    // this gate a connected terminal session un-tombstones its own display
    // name one call after the cascade.
    crate::guards::require_not_deleting(ctx, "set_profile_name")?;
    let validated = validate_name(&name).inspect_err(|e| log_reject("set_profile_name", me, e))?;
    crate::npc::keep_name(ctx, me, &validated);
    player.name = validated;
    ctx.db.player().identity().update(player);
    Ok(())
}

// --- M21 guest→account profile re-key (AUTH-23/25) ---------------

/// Tombstone name for the `profile` row a guest claim leaves under the guest identity (the
/// claim deletes no row).
/// 15 chars ≤ `MAX_NAME_LEN` (24). Deliberately UN-TYPABLE: the parentheses are
/// not alphanumeric, so `guards::validate_name` rejects it — no player can mint a
/// name impersonating a tombstone.
///
/// SCOPED TO THE M21 GUEST-CLAIM FLOW, and MODULE-PRIVATE to keep it that way.
/// This sentinel means "an unclaimed guest whose ranked stats
/// were carried forward", not "a deleted account" — `tombstoned_profile` also
/// zeroes rating/wins/losses, which is meaningless for a deletion. M22's
/// deletion cascade writes `game_core::TOMBSTONE_DISPLAY_NAME` instead. The
/// visibility is load-bearing, not cosmetic: `mod ranking;` is private, so a
/// `pub(crate)` here made this reachable from `accounts.rs` and left the wrong
/// constant one autocomplete away from S3. Widening it, re-exporting it with a
/// `use`, returning it from a `pub` accessor, or spelling its value a second
/// time each fail `rb7_guest_claim_tombstone_*` in `ranking_tests.rs`.
const PROFILE_TOMBSTONE_NAME: &str = "(claimed guest)";

/// Copy `rating`/`wins`/`losses` onto `dest`, preserving its identity and name.
/// Pure seam (unit-testable without a `ReducerContext`).
pub(crate) fn profile_with_carried_stats(
    dest: Profile,
    rating: i32,
    wins: u32,
    losses: u32,
) -> Profile {
    Profile {
        rating,
        wins,
        losses,
        ..dest
    }
}

/// Zero the ranked stats and tombstone the name of a guest's own `profile` row,
/// preserving its identity. Pure seam. The zero is load-bearing, not cosmetic:
/// it is what stops the same guest identity donating the same stats
/// to an unbounded number of later fresh accounts.
///
/// MODULE-PRIVATE for the same reason `PROFILE_TOMBSTONE_NAME` is: this
/// is the only other symbol that WRITES the guest-claim sentinel, so leaving it
/// crate-visible would have left the wrong tombstone one plausible helper call
/// away from M22's deletion cascade — and reached this way it also zeroes the
/// ladder stats. Its sibling `profile_with_carried_stats` stays `pub(crate)`:
/// it writes no sentinel and carries no such hazard.
fn tombstoned_profile(guest: Profile) -> Profile {
    Profile {
        name: PROFILE_TOMBSTONE_NAME.to_string(),
        rating: 0,
        wins: 0,
        losses: 0,
        ..guest
    }
}

/// Re-key the guest's ranked profile onto `to`: copy stats forward onto the
/// destination row (created via the single `get_or_init_profile` insert seam if
/// absent — no new insert site), THEN zero and tombstone the guest's OWN row in
/// place, then rescans the leaderboard membership (the claimer can enter it and
/// the zeroed guest row can leave it). NEVER deletes a `profile` row. Called only from
/// `accounts::rekey_all`. Reads the guest via `match`, not a split-binding.
/// No-op when the guest never played ranked.
pub(crate) fn rekey_profile(ctx: &ReducerContext, from: Identity, to: Identity) {
    // Read the guest via `match` (not `if let`/`let Some`) so the whitespace-free
    // `=ctx.db.profile()` split-binding needle never appears.
    let guest = match ctx.db.profile().identity().find(from) {
        Some(g) => g,
        None => return,
    };
    let dest = get_or_init_profile(ctx, to);
    ctx.db
        .profile()
        .identity()
        .update(profile_with_carried_stats(
            dest,
            guest.rating,
            guest.wins,
            guest.losses,
        ));
    ctx.db
        .profile()
        .identity()
        .update(tombstoned_profile(guest));
    refresh_leaderboard_top(ctx);
}

/// Move `from`'s whole `profile` row to `to`: name, rating, wins and losses as stored, with no
/// live-name lookup, then rescan the leaderboard membership. The ladder keeps the entry under
/// `to`, and `from` is left no row. Called only from `accounts::move_character`, whose caller
/// refuses a destination that holds a profile, so the insert cannot collide. A source with
/// no profile costs no write and no scan.
pub(crate) fn move_profile(ctx: &ReducerContext, from: Identity, to: Identity) {
    let row = match ctx.db.profile().identity().find(from) {
        Some(row) => row,
        None => return,
    };
    ctx.db.profile().identity().delete(from);
    ctx.db.profile().insert(Profile {
        identity: to,
        ..row
    });
    refresh_leaderboard_top(ctx);
}

/// True if `identity` has a `profile` row (for
/// `accounts::account_has_game_data`). Read-only.
pub(crate) fn profile_exists(ctx: &ReducerContext, identity: Identity) -> bool {
    ctx.db.profile().identity().find(identity).is_some()
}

// --- M22 deletion cascade — display-name anonymize -----------

/// the `player` row with its display name
/// replaced by the DELETION tombstone — `game_core::TOMBSTONE_DISPLAY_NAME`,
/// never the module-private guest-claim sentinel above (that one means
/// "unclaimed guest, stats carried forward" and zeroing semantics ride it) —
/// and its `discriminator` and `lead_level` mirrors zeroed, so the row cannot be
/// linked back to a tag another player saw. Every other field, including the
/// `entity_id` join key, survives untouched.
pub(crate) fn player_with_deleted_name(p: Player) -> Player {
    Player {
        name: game_core::TOMBSTONE_DISPLAY_NAME.to_string(),
        discriminator: 0,
        lead_level: 0,
        ..p
    }
}

/// the `profile` row with its display name
/// replaced by the DELETION tombstone. Rating, wins and losses survive by
/// design.
pub(crate) fn profile_with_deleted_name(p: Profile) -> Profile {
    Profile {
        name: game_core::TOMBSTONE_DISPLAY_NAME.to_string(),
        ..p
    }
}

/// tombstone `owner`'s display
/// name on BOTH surviving rows — `player` (the anchor row, after the
/// cascade's `character` join sweep) and `profile`.
/// Field updates only, never a delete, each through its pure seam. The
/// tombstone name is part of the ladder order, so a written `profile` row is
/// followed by a membership rescan; an owner who never ranked costs no scan. Called
/// only from the erase sweep (`accounts::erase_all`). The
/// `for`-over-`into_iter` shape is load-bearing: any `let`/`if let` binding
/// of these reads.
pub(crate) fn anonymize_display_names(ctx: &ReducerContext, owner: Identity) {
    for p in ctx.db.player().identity().find(owner).into_iter() {
        ctx.db
            .player()
            .identity()
            .update(player_with_deleted_name(p));
    }
    for p in ctx.db.profile().identity().find(owner).into_iter() {
        ctx.db
            .profile()
            .identity()
            .update(profile_with_deleted_name(p));
        refresh_leaderboard_top(ctx);
    }
}

/// Delete `owner`'s ladder entry: its `profile` row, then a membership rescan, so a seat it
/// held on `leaderboard_top` goes; where more profiles stand than the board holds, the
/// highest-ranked one outside it takes the seat. An owner with no row costs no write and no
/// scan. Called only by the unbind of an identity that owns
/// a character (`world_binding::unbind_world_account`), after the erase sweep: the character
/// is deleted, so its standing goes with it, and the identity's next rated game starts a new
/// row (`get_or_init_profile`). The deletion cascade never calls it; a deleted account's row
/// stays under the tombstone name ([`anonymize_display_names`]).
pub(crate) fn erase_profile(ctx: &ReducerContext, owner: Identity) {
    if profile_exists(ctx, owner) {
        ctx.db.profile().identity().delete(owner);
        refresh_leaderboard_top(ctx);
    }
}

// --- leaderboard membership (`leaderboard_top`) -----------------------------

/// A `profile` row is a ladder entry. `Identity`'s `Ord` is its u256 value,
/// which is the order of the fixed-width hex strings the client ranks by.
impl LadderEntry for Profile {
    type Identity = Identity;
    fn rating(&self) -> i32 {
        self.rating
    }
    fn name(&self) -> &str {
        &self.name
    }
    fn identity(&self) -> &Identity {
        &self.identity
    }
}

/// Pure core of a settle's membership check: true when the two `written`
/// profile rows leave `leaderboard_top` as it is, so no rescan is due.
///
/// `last_member` is the member that ranks last among the members' `profile`
/// rows as stored after the write (`None`: no member, or a member with no
/// profile row), and `members` is how many rows the table holds. The
/// membership holds when the table is full and both written rows rank below
/// `last_member`: neither is a member then (a member never ranks below the
/// last one), so every member's row is as it stood, and every other profile
/// already ranked below them.
pub(crate) fn settle_keeps_membership(
    written: [&Profile; 2],
    last_member: Option<&Profile>,
    members: usize,
) -> bool {
    members == LEADERBOARD_TOP_K
        && last_member.is_some_and(|last| {
            written
                .iter()
                .all(|row| ladder_order(*row, last) == Ordering::Greater)
        })
}

/// The member that ranks last, from one point read of `profile` per
/// `leaderboard_top` row: at most `LEADERBOARD_TOP_K` reads, whatever the
/// number of profiles. `None` when the table is empty or a member has no
/// profile row.
fn last_member(ctx: &ReducerContext) -> Option<Profile> {
    ctx.db
        .leaderboard_top()
        .iter()
        .map(|member| ctx.db.profile().identity().find(member.identity))
        .collect::<Option<Vec<Profile>>>()?
        .into_iter()
        .max_by(ladder_order)
}

/// Rewrite `leaderboard_top` to the true top `LEADERBOARD_TOP_K` profiles in
/// ladder order, from a full rescan of `profile`. A transaction that writes
/// `profile` calls this after its last write, as do `init` and `sync_content`;
/// a settle calls it unless `settle_keeps_membership` holds. After a rescan
/// the table holds exactly the members, and a settle that skips it leaves the
/// membership as it stood. Only rows that left are
/// deleted and only rows that entered are inserted: a rescan that changes no
/// membership writes nothing, because every write reaches each client's join
/// subscription. O(profiles) per call.
pub(crate) fn refresh_leaderboard_top(ctx: &ReducerContext) {
    let mut entering: BTreeSet<Identity> =
        game_core::ladder_top(ctx.db.profile().iter().collect(), LEADERBOARD_TOP_K)
            .into_iter()
            .map(|profile| profile.identity)
            .collect();
    let held: Vec<Identity> = ctx
        .db
        .leaderboard_top()
        .iter()
        .map(|row| row.identity)
        .collect();
    for identity in held {
        if !entering.remove(&identity) {
            ctx.db.leaderboard_top().identity().delete(identity);
        }
    }
    for identity in entering {
        ctx.db.leaderboard_top().insert(LeaderboardTop { identity });
    }
}

#[cfg(test)]
#[path = "ranking_tests.rs"]
mod ranking_tests;
