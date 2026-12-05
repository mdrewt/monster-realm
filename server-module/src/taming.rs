//! `taming` — server-module domain submodule.
//!
//! Recruiting wild monsters: the tactical recruit's insert (`insert_recruited`, called
//! from `tactics.rs`'s recruit hook once game-core's roll succeeds) and the dev-only
//! `grant_bait`. The 1v1 `attempt_recruit` reducer is deleted (bt-17). The inventory
//! helper `grant_item` lives in `inventory.rs` (the single item-mutation surface).

// `log_reject`, `grant_item`, `item_count`, `item_row` and `check_item_headroom` are dev-gated:
// their only caller `grant_bait` is too — an ungated import would be an unused-import warning in
// the non-dev build.
#[cfg(feature = "dev_reducers")]
use crate::guards::log_reject;
#[cfg(feature = "dev_reducers")]
use crate::inventory::{grant_item, item_count};
use crate::marshal::{monster_from_instance, pub_from_monster};
#[cfg(feature = "dev_reducers")]
use crate::schema::item_row;
use crate::schema::{monster, monster_pub, Monster};
use crate::PARTY_SLOT_NONE;
#[cfg(feature = "dev_reducers")]
use game_core::check_item_headroom;
use game_core::Level;
use spacetimedb::{Identity, ReducerContext, Table};

/// The recruit grant primitive (M8d; shared with the tactical recruit glue — bt-9): the EXACT
/// wild rebuilt from its individuality `seed` at `level` through the carried `build_monster`
/// (same IVs and nature, full HP, the level's base XP, no essence), dropped in the box
/// (`PARTY_SLOT_NONE`) with its `monster_pub` projection (FRESH tier = the species' tier).
/// Returns the inserted row. Never logs the seed.
pub(crate) fn insert_recruited(
    ctx: &ReducerContext,
    owner: Identity,
    seed: u32,
    species: &game_core::Species,
    level: Level,
) -> Monster {
    let inst = game_core::tactics::rebuild_recruited(seed, species, level);
    let row = monster_from_instance(owner, &inst, PARTY_SLOT_NONE);
    let inserted = ctx.db.monster().insert(row);
    let pub_row = pub_from_monster(&inserted, species.tier);
    ctx.db.monster_pub().insert(pub_row);
    inserted
}

/// DEV/TEST: grant `qty` of a bait item to the CALLER only (self-scoped to `ctx.sender()`; no
/// arbitrary-recipient parameter). Refuses, each with `Err` through `log_reject` and no write: an
/// unknown item, a non-bait item, a `qty` outside 1 to 99, and a grant the caller's stack cannot
/// hold whole under `MAX_ITEM_STACK`.
#[cfg(feature = "dev_reducers")]
#[spacetimedb::reducer]
pub fn grant_bait(ctx: &ReducerContext, item_id: u32, qty: u32) -> Result<(), String> {
    let me = ctx.sender();
    // Deletion gate: the first check, before the item read; no joined check exists.
    crate::guards::require_not_deleting(ctx, "grant_bait")?;
    let Some(item) = ctx.db.item_row().id().find(item_id) else {
        let e = "item not found".to_string();
        log_reject("grant_bait", me, &e);
        return Err(e);
    };
    if item.recruit_bonus == 0 {
        let e = "not a bait item".to_string();
        log_reject("grant_bait", me, &e);
        return Err(e);
    }
    if bait_qty_out_of_range(qty) {
        let e = "qty must be 1 to 99".to_string();
        log_reject("grant_bait", me, &e);
        return Err(e);
    }
    // The shop's stack-cap rule, on the raw count `grant_item` credits.
    if let Err(cap) = check_item_headroom(item_count(ctx, me, item_id), qty, item_id) {
        let e = cap.to_string();
        log_reject("grant_bait", me, &e);
        return Err(e);
    }
    grant_item(ctx, me, item_id, qty);
    Ok(())
}

/// Whether `qty` is outside the 1 to 99 that one `grant_bait` call accepts. Compiled in every
/// test build, so the bound is tested where `grant_bait` itself is compiled out.
#[cfg(any(test, feature = "dev_reducers"))]
fn bait_qty_out_of_range(qty: u32) -> bool {
    qty == 0 || qty > 99
}

#[cfg(test)]
#[path = "taming_tests.rs"]
mod taming_tests;
