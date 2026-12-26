//! `monster_mgmt` — server-module domain submodule.
//!
//! Monster-management reducers: rename and party-slot assignment. Both are
//! ownership-checked and dual-write the private `monster` row and its public
//! `monster_pub` projection through [`update_monster_synced`], the shared
//! copy-forward dual-write every plain monster update in the crate uses.

use crate::guards::{
    is_in_ongoing_battle, log_reject, reject_if_monster_in_trade, reject_if_monster_locked,
    require_owner, validate_name,
};
use crate::marshal::pub_from_monster;
use crate::schema::{monster, monster_pub, trade_offer, Monster};
use crate::PARTY_SLOT_NONE;
use spacetimedb::{Identity, ReducerContext};

// --- Dual-write ------------------------------------------------------------------

/// Write a mutated `monster` row AND its public `monster_pub` projection.
///
/// The projection's tier is copied forward from the existing `monster_pub` row.
/// A missing projection is a broken dual-write invariant: fail loud before
/// writing anything, never fabricate a tier. Sites that change the tier, the
/// owner of a projection mid-trade, or write the projection conditionally
/// (evolution, trading, content resync, Quality-Time accrual) stay explicit.
///
/// This is also the seam every write that can box a monster, faint it or
/// re-key it goes through, so after the two writes it ends each trade session
/// that lists the monster and cannot be honoured
/// (`trading_session::cancel_sessions_listing`).
///
/// A write whose `level` or `party_slot` differs from the stored projection can
/// change which monster leads the owner's party, or the lead's level, so it then
/// refreshes the owner's public `player.lead_level`
/// (`battle::refresh_lead_level`). An explicit site that changes `level` or
/// `party_slot` outside this seam calls `battle::refresh_lead_level` itself. A
/// write that changes only the owner does not refresh: the one such caller is
/// the guest claim (`rekey_monsters`), whose guards leave neither identity a
/// `player` row.
///
/// # Errors
/// `monster_pub row missing for monster {id}` when the projection is absent.
pub(crate) fn update_monster_synced(ctx: &ReducerContext, m: Monster) -> Result<(), String> {
    let id = m.monster_id;
    let Some(existing_pub) = ctx.db.monster_pub().monster_id().find(id) else {
        return Err(format!("monster_pub row missing for monster {id}"));
    };
    let lead_may_change = existing_pub.level != m.level || existing_pub.party_slot != m.party_slot;
    let pub_row = pub_from_monster(&m, existing_pub.tier);
    let written = ctx.db.monster().monster_id().update(m);
    ctx.db.monster_pub().monster_id().update(pub_row);
    crate::trading_session::cancel_sessions_listing(ctx, &written);
    if lead_may_change {
        crate::battle::refresh_lead_level(ctx, written.owner_identity);
    }
    Ok(())
}

// --- Monster management reducers (M6b) ----------------------------------------

/// Set or clear a monster's nickname. Empty string clears the nickname.
/// Ownership-checked: only the monster's owner may rename it.
#[spacetimedb::reducer]
pub fn set_nickname(ctx: &ReducerContext, monster_id: u64, nickname: String) -> Result<(), String> {
    crate::access::require_admitted(ctx, "set_nickname")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "set_nickname")?;
    let me = ctx.sender();
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        let e = "monster not found".to_string();
        log_reject("set_nickname", me, &e);
        return Err(e);
    };
    require_owner(ctx, "set_nickname", m.owner_identity)?;
    // Trade escrow guard.
    reject_if_monster_locked(ctx, m.owner_identity, monster_id)?;
    let validated = if nickname.trim().is_empty() {
        String::new() // clear nickname
    } else {
        validate_name(&nickname).inspect_err(|e| log_reject("set_nickname", me, e))?
    };
    m.nickname = validated;
    update_monster_synced(ctx, m)
}

/// Set or clear a monster's party slot. `slot = 255` moves to box; `slot < 6`
/// assigns a party position. Ownership-checked; delegates slot legality to the
/// pure game-core check (`game_core::check_party_slot`). Refused while the caller
/// is in an ongoing battle: the whiteout reads the stored party when it ends.
#[spacetimedb::reducer]
pub fn set_party_slot(ctx: &ReducerContext, monster_id: u64, slot: u8) -> Result<(), String> {
    crate::access::require_admitted(ctx, "set_party_slot")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "set_party_slot")?;
    let me = ctx.sender();
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        let e = "monster not found".to_string();
        log_reject("set_party_slot", me, &e);
        return Err(e);
    };
    require_owner(ctx, "set_party_slot", m.owner_identity)?;
    if is_in_ongoing_battle(ctx, me) {
        let e = "cannot change the party during an ongoing battle".to_string();
        log_reject("set_party_slot", me, &e);
        return Err(e);
    }
    // Trade-offer guard, read directly by design: this check judges legacy
    // trade offers and nothing else. A trade session never makes this reducer
    // reject — moving an offered monster to Storage ends the session instead
    // (`update_monster_synced`) — so it must not share
    // `guards::reject_if_monster_locked`, which counts confirmed session sides.
    reject_if_monster_in_trade(
        ctx.db
            .trade_offer()
            .initiator()
            .filter(m.owner_identity)
            .chain(ctx.db.trade_offer().counterparty().filter(m.owner_identity)),
        monster_id,
    )?;
    // The PARTY slots of the caller's OTHER monsters: the `owner_party` range below
    // PARTY_SLOT_NONE never visits a boxed monster, and the one being moved is excluded.
    let occupied: Vec<u8> = ctx
        .db
        .monster()
        .owner_party()
        .filter((me, 0..PARTY_SLOT_NONE))
        .filter(|other| other.monster_id != monster_id)
        .map(|other| other.party_slot)
        .collect();
    if let Err(err) = game_core::check_party_slot(slot, &occupied) {
        let e = err.to_string();
        log_reject("set_party_slot", me, &e);
        return Err(e);
    }
    m.party_slot = slot;
    update_monster_synced(ctx, m)
}

// --- M21 guest→account re-key (AUTH-22) --------------------------

/// Re-key every `monster` row (and its `monster_pub` twin) owned by `from` onto
/// `to`, in ONE function body. Called only from `accounts::rekey_all`;
/// `accounts.rs` must NOT touch `monster` directly. `owner_identity` is a non-PK
/// indexed column on both tables → update in place (no PK collision; the
/// destination owns zero monster rows, guaranteed by `complete_guest_claim`'s
/// destination-collision guard). Collect ids before mutating. Fallible — a
/// missing `monster_pub` twin is a broken dual-write invariant, fail loud and
/// roll the whole claim back, never fabricate a tier.
pub(crate) fn rekey_monsters(
    ctx: &ReducerContext,
    from: Identity,
    to: Identity,
) -> Result<(), String> {
    let ids: Vec<u64> = ctx
        .db
        .monster()
        .owner_identity()
        .filter(from)
        .map(|m| m.monster_id)
        .collect();
    for id in ids {
        let Some(mut m) = ctx.db.monster().monster_id().find(id) else {
            continue;
        };
        m.owner_identity = to;
        update_monster_synced(ctx, m)?;
    }
    Ok(())
}

/// delete every `monster` row owned by `owner`, PUBLIC TWIN INCLUDED, in ONE
/// function body — the dual-write invariant rides the same fn as the
/// `monster` delete, exactly like `rekey_monsters` above. Called only from
/// the erase sweep (`accounts::erase_all`). Collect ids via the owner index
/// before mutating; never an unbounded table iteration. Infallible: a
/// missing `monster_pub` twin is a PK no-op delete, and an erase has no tier
/// to fabricate.
pub(crate) fn erase_monsters(ctx: &ReducerContext, owner: Identity) {
    let ids: Vec<u64> = ctx
        .db
        .monster()
        .owner_identity()
        .filter(owner)
        .map(|m| m.monster_id)
        .collect();
    for id in ids {
        ctx.db.monster().monster_id().delete(id);
        ctx.db.monster_pub().monster_id().delete(id);
    }
}

/// True if `owner` owns at least one `monster` row (existence check for
/// `accounts::account_has_game_data`). Read-only.
pub(crate) fn has_monsters(ctx: &ReducerContext, owner: Identity) -> bool {
    ctx.db
        .monster()
        .owner_identity()
        .filter(owner)
        .next()
        .is_some()
}

#[cfg(test)]
#[path = "monster_mgmt_tests.rs"]
mod monster_mgmt_tests;
