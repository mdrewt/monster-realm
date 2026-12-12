//! `inventory` — server-module domain submodule.
//!
//! The single item-mutation surface: every grant/consume path for the
//! `inventory` table routes through `grant_item` / `consume_n` here, so the
//! single-stack-per-`(owner, item_id)` discipline and the delete-at-zero / capped
//! invariants live in one place. The table is private: an owner reads their own
//! stacks through the `my_inventory` view. The row carries ONLY
//! (owner, item_id, count) — no gene/seed field.

use crate::schema::{inventory, Inventory};
use game_core::MAX_ITEM_STACK;
use spacetimedb::{Identity, ReducerContext, Table};

// MAX_ITEM_STACK sourced from game_core: moved to the pure rule layer
// so check_headroom can reference it without a crate boundary crossing.

/// Grant `qty` of `item_id` to `owner`, merging into the owner's existing stack
/// if present (capped, monotone) or inserting a new row otherwise. SINGLE stack
/// per `(owner, item_id)`: always find-then-update.
///
/// Hardened: a `qty == 0` grant is a no-op (never an
/// empty zombie row); the existing-stack branch only grows when below the cap, so
/// a grant can never SHRINK an already-at/over-cap stack. Keeps `saturating_add`.
// Crate-internal; the sole inventory inserter.
pub(crate) fn grant_item(ctx: &ReducerContext, owner: Identity, item_id: u32, qty: u32) {
    if qty == 0 {
        return;
    }
    let existing = ctx
        .db
        .inventory()
        .owner_identity()
        .filter(owner)
        .find(|r| r.item_id == item_id);
    match existing {
        Some(mut row) => {
            // Monotone cap: only grow when below the cap, so an already-over-cap
            // stack is never shrunk by the `.min(MAX_ITEM_STACK)`.
            if row.count < MAX_ITEM_STACK {
                row.count = row.count.saturating_add(qty).min(MAX_ITEM_STACK);
                ctx.db.inventory().inv_id().update(row);
            }
        }
        None => {
            ctx.db.inventory().insert(Inventory {
                inv_id: 0, // auto_inc
                owner_identity: owner,
                item_id,
                count: qty.min(MAX_ITEM_STACK),
            });
        }
    }
}

/// Refusal when a stack holds fewer units than the quantity asked for.
pub(crate) const ERR_NOT_ENOUGH_ITEM: &str = "not enough of that item";

/// `owner`'s count of `item_id`: 0 when they hold no stack of it. The count is raw: units
/// a trade locks are included.
pub(crate) fn item_count(ctx: &ReducerContext, owner: Identity, item_id: u32) -> u32 {
    ctx.db
        .inventory()
        .owner_identity()
        .filter(owner)
        .find(|r| r.item_id == item_id)
        .map(|r| r.count)
        .unwrap_or(0)
}

/// Debit `qty` of `item_id` from `owner`'s stack with one lookup and one write. A `qty` of
/// 0 is a no-op. Rejects (`Err`) when the stack is absent or holds fewer than `qty`, and a
/// stack of 1 or more units is then left exactly as it was: `checked_sub`, NEVER a bare
/// subtraction, so a short stack can never underflow into a 2^32 windfall. Delete-at-zero
/// on both paths: a pre-existing empty row (`count == 0`) is deleted before the reject,
/// and a stack drained to 0 is deleted rather than left as an empty row.
// Crate-internal; the sole inventory debit.
pub(crate) fn consume_n(
    ctx: &ReducerContext,
    owner: Identity,
    item_id: u32,
    qty: u32,
) -> Result<(), String> {
    if qty == 0 {
        return Ok(());
    }
    let mut row = ctx
        .db
        .inventory()
        .owner_identity()
        .filter(owner)
        .find(|r| r.item_id == item_id)
        .ok_or_else(|| "item not in inventory".to_string())?;
    if row.count == 0 {
        // Self-cleaning: remove any pre-existing empty row before rejecting.
        ctx.db.inventory().inv_id().delete(row.inv_id);
        return Err("item count is zero".to_string());
    }
    row.count = row
        .count
        .checked_sub(qty)
        .ok_or_else(|| ERR_NOT_ENOUGH_ITEM.to_string())?;
    if row.count == 0 {
        ctx.db.inventory().inv_id().delete(row.inv_id);
    } else {
        ctx.db.inventory().inv_id().update(row);
    }
    Ok(())
}

/// Consume exactly one of `item_id` from `owner`: `consume_n` with a quantity of 1.
pub(crate) fn consume_one(
    ctx: &ReducerContext,
    owner: Identity,
    item_id: u32,
) -> Result<(), String> {
    consume_n(ctx, owner, item_id, 1)
}

// --- M21 guest→account re-key ----------------------------------

/// Re-key every `inventory` row owned by `from` onto `to`. Called only from
/// `accounts::rekey_all` (D0 write-isolation — `accounts.rs` must not touch
/// `inventory` directly). `owner_identity` is a non-PK indexed column → update
/// in place; this must NOT insert (the single-stack inserter is `grant_item`
/// only). No stack merge is needed — the destination owns zero inventory rows
/// (`complete_guest_claim` guard 3), so the single-stack-per-`(owner, item_id)`
/// invariant is preserved for free. Collect ids before mutating.
pub(crate) fn rekey_inventory(ctx: &ReducerContext, from: Identity, to: Identity) {
    let ids: Vec<u64> = ctx
        .db
        .inventory()
        .owner_identity()
        .filter(from)
        .map(|r| r.inv_id)
        .collect();
    for id in ids {
        if let Some(mut row) = ctx.db.inventory().inv_id().find(id) {
            row.owner_identity = to;
            ctx.db.inventory().inv_id().update(row);
        }
    }
}

/// delete every `inventory` row
/// owned by `owner`. Called only from the erase sweep (`accounts::erase_all`).
/// Collect ids via the owner index before mutating;
/// never an unbounded table iteration.
pub(crate) fn erase_inventory(ctx: &ReducerContext, owner: Identity) {
    let ids: Vec<u64> = ctx
        .db
        .inventory()
        .owner_identity()
        .filter(owner)
        .map(|r| r.inv_id)
        .collect();
    for id in ids {
        ctx.db.inventory().inv_id().delete(id);
    }
}

/// True if `owner` holds at least one `inventory` row (for
/// `accounts::account_has_game_data`). Read-only.
pub(crate) fn has_items(ctx: &ReducerContext, owner: Identity) -> bool {
    ctx.db
        .inventory()
        .owner_identity()
        .filter(owner)
        .next()
        .is_some()
}

#[cfg(test)]
#[path = "inventory_tests.rs"]
mod inventory_tests;
