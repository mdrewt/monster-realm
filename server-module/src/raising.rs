//! `raising` — server-module domain submodule.
//!
//! The raising shell: the `care` reducer (itemless Trust raise
//! server-authoritative per-monster cooldown). It is THIN — find the monster,
//! check ownership, run the pure decision seam `evaluate_care` (a cooldown-only
//! gate delegating to the SSOT `game_core::is_cooldown_ready`), and only on `Ok`
//! mutate + dual-write `monster` / `monster_pub`. No DB write occurs before the
//! success path, so a rejected `care` can never burn the cooldown or credit Trust
//! (the reducer transaction rolls back on any `Err`).
//!
//! `train` (focus-training food spend) is implemented in the same file:
//! pure `evaluate_train` seam → SSOT `focus_train`; decision-before-
//! `consume_one` so a rejected train never burns the food item.

use crate::battle::lead_party_ids;
use crate::economy::{check_currency_spend, check_item_spend, spend_currency, wallet_balance};
use crate::evolution::check_and_evolve;
use crate::guards::{
    character_of, escrowed_currency_of, escrowed_item_qty_of, is_in_ongoing_battle, log_reject,
    reject_if_monster_locked, require_owner, standing_for_reach,
};
use crate::inventory::{consume_n, consume_one, item_count};
use crate::marshal::{now_ms, pub_from_monster};
use crate::monster_mgmt::update_monster_synced;
use crate::schema::{
    heal_cooldown, heal_location_row, item_row, monster, monster_pub, player, species_row,
    HealCooldown, HealLocationRow, Monster, Relocation,
};
use game_core::interact::within_interact_range;
use game_core::{
    focus_train, is_cooldown_ready, Affinity, EVs, FocusTrainError, FocusTrainResult,
    HealLocationDef, IVs, Level, Nature, StatBlock, StatKind, TilePos,
};
// SSOT: the CARE cooldown magnitude lives in game-core. Re-exported
// `pub(crate)` — and ONLY this name, not the whole `game_core` import above —
// so the `#[path]`-attached `raising_tests.rs` child mod reaches it through
// `use super::*` without an ambiguous-glob clash with its own explicit
// `use game_core::{EVs, IVs, ...}` imports.
pub(crate) use game_core::CARE_COOLDOWN_MS;
use spacetimedb::{Identity, ReducerContext, Table};

/// Pure decision seam (testable without a DB): the cooldown-only care gate.
/// the same thin pure-seam-over-`is_cooldown_ready` shape
/// `evaluate_heal` already has. Kept as a seam (not inlined into `care`) so the
/// cooldown gate stays DB-free unit-testable.
///
/// The cooldown gate delegates to the SSOT `game_core::is_cooldown_ready`:
/// ready ⟺ `now.saturating_sub(last) >= CARE_COOLDOWN_MS` on `i64`, so elapsed
/// == `CARE_COOLDOWN_MS` is ALLOWED. A `last_care_at_ms` later than `now` gives
/// a negative elapsed, below the positive cooldown, so it is refused; saturation
/// clamps an elapsed outside the `i64` range instead of wrapping it across zero,
/// so no clock value bypasses the gate.
///
/// The `now` parameter is the server clock ms (the caller passes `now_ms(ctx)`);
/// it is named `now` — NOT `now_ms` — to avoid shadowing the module-level
/// `now_ms` helper inside this body.
pub(crate) fn evaluate_care(last_care_at_ms: i64, now: i64) -> Result<(), String> {
    if !is_cooldown_ready(last_care_at_ms, now, CARE_COOLDOWN_MS) {
        return Err("care cooldown not yet elapsed".to_string());
    }
    Ok(())
}

/// Care for a monster (Trust-favorable credit), gated by a
/// per-monster cooldown measured from the server clock (`ctx.timestamp`, never
/// a client argument). Ownership-checked; dual-writes the private `monster` row
/// and its public `monster_pub` projection. No DB write before the success path
/// — a reject (not found, not owner, within cooldown) never burns the cooldown
/// (reject-never-burns).
#[spacetimedb::reducer]
pub fn care(ctx: &ReducerContext, monster_id: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "care")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "care")?;
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        return Err("monster not found".to_string());
    };
    require_owner(ctx, "care", m.owner_identity)?;
    // Both-role ongoing-battle guard: a caller who is mid-battle (side A of a
    // wild/PvE battle OR side B of a PvP battle) cannot care — closes the
    // bounded mid-battle HP-laundering path where a live-EV bump would fold
    // extra HP into the level-up heal. Reuses the SSOT is_in_ongoing_battle
    // helper (WILD_IDENTITY-refined), same as heal_party.
    if is_in_ongoing_battle(ctx, ctx.sender()) {
        return Err("cannot care during an ongoing battle".to_string());
    }
    // Trade escrow guard.
    reject_if_monster_locked(ctx, m.owner_identity, monster_id)?;
    let now = now_ms(ctx);
    evaluate_care(m.last_care_at_ms, now)?;
    m.last_care_at_ms = now;
    // Care is the Trust-favorable writer — saturating, the counter is a
    // u32 lifetime total and a raw increment would overflow-panic mid-reducer.
    m.trust_favorable_count = m.trust_favorable_count.saturating_add(1);
    update_monster_synced(ctx, m)?;
    // tails (fresh-find, after this reducer's own dual-write):
    // Quality-Time credit first — it is itself an evolution gate — then the
    // auto-evolution check LAST.
    accrue_quality_time(ctx, monster_id);
    check_and_evolve(ctx, monster_id);
    Ok(())
}

/// Pure decision seam (DB-free, unit-testable; mirrors `evaluate_care`): reject
/// an item that is not a training food, else delegate the EV top-off + re-derive
/// to the SSOT `focus_train`. No EV/stat math here.
pub(crate) fn evaluate_train(
    base: &StatBlock,
    ivs: &IVs,
    evs: &EVs,
    nature: &Nature,
    level: Level,
    train_stat: Option<StatKind>,
    train_amount: u16,
) -> Result<FocusTrainResult, String> {
    let Some(target) = train_stat else {
        return Err("item is not a training food".to_string());
    };
    focus_train(base, ivs, evs, nature, level, target, train_amount).map_err(|e| match e {
        FocusTrainError::StatAtCap => "target stat is already at its EV cap".to_string(),
        FocusTrainError::BudgetExhausted => "monster's EV budget is exhausted".to_string(),
        FocusTrainError::NoEffect => "training food grants no effect".to_string(),
    })
}

/// Spend a training food to grant EVs toward its target stat and re-derive the
/// monster's stats (server-authoritative, reject-not-clamp). The fallible
/// decision (`evaluate_train`) runs BEFORE the irreversible spend (`consume_one`),
/// so a rejected train (not a food / stat at cap / budget exhausted / monster
/// not owned / food not owned) rolls the whole txn back with the food intact
/// (reject-never-burns). `current_hp` is NOT written: EVs are
/// monotone-up so `stat_hp` only grows ⇒ `current_hp ≤ stat_hp` holds; training
/// is not a heal.
#[spacetimedb::reducer]
pub fn train(ctx: &ReducerContext, monster_id: u64, food_item_id: u32) -> Result<(), String> {
    crate::access::require_admitted(ctx, "train")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "train")?;
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        return Err("monster not found".to_string());
    };
    require_owner(ctx, "train", m.owner_identity)?;
    // Both-role ongoing-battle guard: a caller who is mid-battle cannot train
    // — a mid-battle EV bump would inflate the in-battle level-up heal (the
    // HP-laundering vector). Reuses the SSOT is_in_ongoing_battle helper
    // (WILD_IDENTITY-refined), same as heal_party.
    if is_in_ongoing_battle(ctx, ctx.sender()) {
        return Err("cannot train during an ongoing battle".to_string());
    }
    // Trade escrow guards: monster and food item must be free.
    reject_if_monster_locked(ctx, m.owner_identity, monster_id)?;
    // Spend rule: holding none of the food is a shortfall; a stack a trade has locked says so.
    check_item_spend(
        1,
        item_count(ctx, m.owner_identity, food_item_id),
        escrowed_item_qty_of(ctx, m.owner_identity, food_item_id),
    )?;

    let Some(item) = ctx.db.item_row().id().find(food_item_id) else {
        return Err("item not found".to_string());
    };
    let Some(species) = ctx.db.species_row().id().find(m.species_id) else {
        return Err(format!("species {} not found", m.species_id));
    };

    // Reconstruct game-core inputs from the row (parse-don't-validate: a corrupt
    // row is a loud Err, never a panic). Mirrors the battle.rs level-up path.
    let base = StatBlock {
        hp: species.base_hp,
        attack: species.base_attack,
        defense: species.base_defense,
        speed: species.base_speed,
        sp_attack: species.base_sp_attack,
        sp_defense: species.base_sp_defense,
    };
    let ivs = IVs::new(
        m.iv_hp,
        m.iv_attack,
        m.iv_defense,
        m.iv_speed,
        m.iv_sp_attack,
        m.iv_sp_defense,
    )?;
    let evs = EVs::new(
        m.ev_hp,
        m.ev_attack,
        m.ev_defense,
        m.ev_speed,
        m.ev_sp_attack,
        m.ev_sp_defense,
    )?;
    let nature = Nature::new(m.nature_kind);
    let level = Level::new(m.level)?;

    // DECISION before SPEND (reject-never-burns).
    let result = evaluate_train(
        &base,
        &ivs,
        &evs,
        &nature,
        level,
        item.train_stat,
        item.train_amount,
    )?;

    // Irreversible spend of the caller's OWN food (consume_one filters by owner).
    consume_one(ctx, ctx.sender(), food_item_id)?;

    // Write back topped-off EVs + re-derived stats. current_hp UNCHANGED.
    m.ev_hp = result.evs.get(StatKind::Hp);
    m.ev_attack = result.evs.get(StatKind::Attack);
    m.ev_defense = result.evs.get(StatKind::Defense);
    m.ev_speed = result.evs.get(StatKind::Speed);
    m.ev_sp_attack = result.evs.get(StatKind::SpAttack);
    m.ev_sp_defense = result.evs.get(StatKind::SpDefense);
    m.stat_hp = result.derived_stats.hp;
    m.stat_attack = result.derived_stats.attack;
    m.stat_defense = result.derived_stats.defense;
    m.stat_speed = result.derived_stats.speed;
    m.stat_sp_attack = result.derived_stats.sp_attack;
    m.stat_sp_defense = result.derived_stats.sp_defense;

    update_monster_synced(ctx, m)?;
    // the two tails (accrual first, auto-evolution check LAST — nutrition is
    // a gate).
    accrue_quality_time(ctx, monster_id);
    check_and_evolve(ctx, monster_id);
    Ok(())
}

/// Pure cooldown seam (testable without DB). Delegates the elapsed check to the
/// SSOT `game_core::is_cooldown_ready` — the SAME predicate `care` uses
/// — instead of open-coding a second `saturating_sub`/`<` copy. Ready ⟺
/// `now.saturating_sub(last) >= cooldown_ms` on `i64` (elapsed == cooldown_ms is
/// allowed). A future `last_heal_at_ms` gives a negative elapsed, which any
/// non-negative cooldown refuses; saturation clamps an elapsed outside the `i64`
/// range instead of wrapping it across zero, so no clock value bypasses the
/// cooldown.
///
/// The `now` parameter is intentionally named `now` (not `now_ms`) — the same
/// convention as `evaluate_care` — to avoid shadowing the module-level `now_ms`
/// helper if this body is ever extended with a `now_ms(ctx)` call.
pub(crate) fn evaluate_heal(
    last_heal_at_ms: i64,
    now: i64,
    cooldown_ms: i64,
) -> Result<(), String> {
    if !is_cooldown_ready(last_heal_at_ms, now, cooldown_ms) {
        return Err("heal cooldown not yet elapsed".to_string());
    }
    Ok(())
}

/// Pure currency-cost seam for `heal_party` (testable without a DB).
///
/// Looks `location_id` up in `defs` and returns `Ok(Some(cost))` when it charges
/// currency (`cost_currency > 0`), `Ok(None)` when the location is unknown or free.
/// `read_balance_and_escrow` yields `(wallet balance, currency escrowed in the
/// caller's open trades)`; it is invoked ONLY for a priced location, so a free
/// heal performs no wallet/escrow reads. The refusal is the spend rule's
/// (`economy::check_currency_spend`): a cost beyond the balance is a shortfall, a
/// cost the balance covers but the unescrowed part does not names the trade;
/// `cost == balance - escrowed` is allowed.
pub(crate) fn evaluate_heal_currency(
    defs: &[game_core::HealLocationDef],
    location_id: u32,
    read_balance_and_escrow: impl FnOnce() -> (u64, u64),
) -> Result<Option<u64>, String> {
    let cost = defs
        .iter()
        .find(|d| d.location_id == location_id)
        .map(|d| d.cost_currency)
        .unwrap_or(0);
    if cost > 0 {
        let (balance, escrowed) = read_balance_and_escrow();
        check_currency_spend(cost, balance, escrowed)?;
        return Ok(Some(cost));
    }
    Ok(None)
}

/// `heal_party` reject reason when the caller's character is not within interact range of the
/// heal location's tile. One text for a caller with no character, one in another zone and one
/// too far away.
const ERR_HEAL_OUT_OF_REACH: &str = "the healer is not close enough";

/// Restore all party monsters to full HP at a heal location.
/// Reject-never-burns: all checks run BEFORE the first DB write.
/// Reach + in-battle + cooldown checked. A cost the caller is short of, or that one of
/// their trades has locked, is refused. Cost consumed before heal.
#[spacetimedb::reducer]
pub fn heal_party(ctx: &ReducerContext, location_id: u32) -> Result<(), String> {
    crate::access::require_admitted(ctx, "heal_party")?;
    let me = ctx.sender();

    // Step 1: player must be joined
    if ctx.db.player().identity().find(me).is_none() {
        return Err("not joined".to_string());
    }
    // Deletion gate: right after the joined check, before any further read.
    crate::guards::require_not_deleting(ctx, "heal_party")?;

    // Step 2: look up heal location
    let Some(loc) = ctx.db.heal_location_row().location_id().find(location_id) else {
        return Err("heal location not found".to_string());
    };

    // Step 3: reach — the caller's character stands in the location's zone, within interact
    // range of its tile. Ahead of the battle guard and of every read of the caller's cooldown,
    // wallet and inventory, so the refusal is the same whatever they hold.
    let heal_tile = TilePos {
        x: loc.tile_x,
        y: loc.tile_y,
    };
    let in_reach = standing_for_reach(ctx, "heal_party", me)?.is_some_and(|stands| {
        within_interact_range(stands.zone_id, stands.pos, loc.zone_id, heal_tile)
    });
    if !in_reach {
        log_reject("heal_party", me, ERR_HEAL_OUT_OF_REACH);
        return Err(ERR_HEAL_OUT_OF_REACH.to_string());
    }

    // Step 4: in-battle check — EITHER role: side-B of an ongoing
    // PvP battle cannot heal mid-battle.
    if is_in_ongoing_battle(ctx, me) {
        return Err("cannot heal during an ongoing battle".to_string());
    }

    // Step 5: cooldown check (using location's cooldown_ms)
    let now = now_ms(ctx);
    let last_heal = ctx
        .db
        .heal_cooldown()
        .owner_identity()
        .find(me)
        .map(|r| r.last_heal_at_ms)
        .unwrap_or(0);
    evaluate_heal(last_heal, now, loc.cooldown_ms)?;

    // Step 5b: the heal-location definitions come from the process-wide cache (no per-call
    // RON re-parse); the paying half judges and takes the cost over them.
    let heal_defs = crate::content_cache::cached_heal_locations()
        .map_err(|e| format!("heal_party: cached_heal_locations: {e}"))?;
    pay_and_heal(ctx, me, &loc, heal_defs, now)?;

    log::info!("{{\"evt\":\"heal_party\",\"sender\":\"{me}\",\"location\":{location_id}}}");
    Ok(())
}

/// The paying half of `heal_party`, over the location row and the heal-location definitions
/// the reducer resolved: decide the cost, take it, heal the party and stamp the cooldown with
/// `now`. `heal_party` has already judged admission, the joined player, the deletion gate,
/// reach, the battle guard and the cooldown.
///
/// The currency cost is the definition's (`evaluate_heal_currency` over `heal_defs`; the
/// row's `cost_currency` is not read) and the item cost is the row's. The currency cost is
/// decided before the first write, and the wallet and the currency escrow are read only for
/// a priced location.
fn pay_and_heal(
    ctx: &ReducerContext,
    me: Identity,
    loc: &HealLocationRow,
    heal_defs: &[HealLocationDef],
    now: i64,
) -> Result<(), String> {
    let currency_cost = evaluate_heal_currency(heal_defs, loc.location_id, || {
        let escrowed = escrowed_currency_of(ctx, me);
        (wallet_balance(ctx, me), escrowed)
    })?;

    // Take the cost. The item goes first: its debit can still refuse, and it does so ahead
    // of every other write of this call.
    if let Some(item_id) = loc.cost_item_id {
        // A cost item one of the caller's trades has locked is not theirs to spend. Only a
        // stack that covers the cost is judged for that: one that does not is `consume_n`'s
        // own refusal.
        let held = item_count(ctx, me, item_id);
        if held >= loc.cost_qty {
            check_item_spend(loc.cost_qty, held, escrowed_item_qty_of(ctx, me, item_id))?;
        }
        consume_n(ctx, me, item_id, loc.cost_qty)?;
    }
    if let Some(currency_cost) = currency_cost {
        spend_currency(ctx, me, currency_cost)?;
    }

    restore_party(ctx, me)?;

    match ctx.db.heal_cooldown().owner_identity().find(me) {
        Some(existing) => {
            ctx.db
                .heal_cooldown()
                .owner_identity()
                .update(HealCooldown {
                    owner_identity: existing.owner_identity,
                    last_heal_at_ms: now,
                });
        }
        None => {
            ctx.db.heal_cooldown().insert(HealCooldown {
                owner_identity: me,
                last_heal_at_ms: now,
            });
        }
    }
    Ok(())
}

/// Every party monster of `owner` back to full HP, on `monster` and on its `monster_pub`
/// twin. A monster in Storage is not touched.
pub(crate) fn restore_party(ctx: &ReducerContext, owner: Identity) -> Result<(), String> {
    for monster_id in lead_party_ids(ctx, owner).unwrap_or_default() {
        if let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) {
            m.current_hp = m.stat_hp;
            update_monster_synced(ctx, m)?;
        }
    }
    Ok(())
}

/// Where a whited-out character standing in `zone` is put: the tile of the heal location
/// with the lowest `location_id` in that zone; when the zone has none, of the lowest
/// `location_id` in any zone; when content has no heal location at all, the world spawn.
/// What a location costs and its cooldown play no part.
pub(crate) fn whiteout_destination(defs: &[HealLocationDef], zone: u32) -> Relocation {
    let in_zone = defs
        .iter()
        .filter(|d| d.zone_id == zone)
        .min_by_key(|d| d.location_id);
    match in_zone.or_else(|| defs.iter().min_by_key(|d| d.location_id)) {
        Some(d) => Relocation {
            zone_id: d.zone_id,
            tile_x: d.tile_x,
            tile_y: d.tile_y,
        },
        None => {
            let at = game_core::spawn();
            Relocation {
                zone_id: crate::ZONE_0,
                tile_x: at.x,
                tile_y: at.y,
            }
        }
    }
}

/// The whiteout, asked for the identity of each side of a battle that has just finished
/// (`tactics::finish`, after the HP write-back): `white_out_if_fainted_onto` over the shipped
/// heal locations, and its answer. Content that fails to load is logged and read as no heal
/// location.
pub(crate) fn white_out_if_fainted(ctx: &ReducerContext, player: Identity) -> Option<Relocation> {
    let heal_locations = match crate::content_cache::cached_heal_locations() {
        Ok(defs) => defs.as_slice(),
        Err(e) => {
            log::error!(
                "{{\"evt\":\"whiteout_content_error\",\"reason\":\"{}\"}}",
                crate::guards::json_escape(&e)
            );
            &[]
        }
    };
    white_out_if_fainted_onto(ctx, player, heal_locations)
}

/// A player whose party holds no conscious monster is healed in full, at no cost and with
/// no cooldown read or written, and the zone tick is asked to put its character on
/// `whiteout_destination(heal_locations, zone)` for the zone the character stands in
/// (`movement::request_relocation`).
///
/// Answers the destination it asked for, and `None` when it whited nobody out: an identity
/// with a conscious party monster, with no party (the wild side's identity owns no monster) or
/// with no character in the game. The party is the stored one, whether a monster fought in
/// the battle or not; Storage is neither counted nor healed. Never fails: a heal that errors
/// is logged, the relocation is still asked for and the destination is still answered.
pub(crate) fn white_out_if_fainted_onto(
    ctx: &ReducerContext,
    player: Identity,
    heal_locations: &[HealLocationDef],
) -> Option<Relocation> {
    let Some(party) = lead_party_ids(ctx, player) else {
        return None;
    };
    let conscious = party.iter().any(|&monster_id| {
        let m = ctx.db.monster().monster_id().find(monster_id);
        m.is_some_and(|m| m.current_hp > 0)
    });
    if conscious {
        return None;
    }
    let Some(ch) = character_of(ctx, player) else {
        return None;
    };
    if let Err(e) = restore_party(ctx, player) {
        log::error!(
            "{{\"evt\":\"whiteout_heal_error\",\"player\":\"{player}\",\"reason\":\"{}\"}}",
            crate::guards::json_escape(&e)
        );
    }
    let to = whiteout_destination(heal_locations, ch.zone_id);
    crate::movement::request_relocation(ctx, &ch, to);
    log::info!(
        "{{\"evt\":\"whiteout\",\"player\":\"{player}\",\"zone\":{},\"x\":{},\"y\":{}}}",
        to.zone_id,
        to.tile_x,
        to.tile_y
    );
    Some(to)
}

// ===========================================================================
// The essence-graph raising layer.
// All pacing magnitudes below are playtest-tunable placeholders; the
// SHAPES (clamp-never-reject, bounded-gap accrual, shared cooldown clock) are
// the decisions.
// ===========================================================================

/// Shared essence-training cooldown (5 h in ms) — ONE clock for `essence_train`
/// and `consume_crystalized_essence`, anchored on
/// `last_essence_train_at_ms`.
pub(crate) const ESSENCE_TRAIN_COOLDOWN_MS: i64 = 18_000_000;
/// Flat essence granted per `essence_train`.
pub(crate) const ESSENCE_TRAIN_AMOUNT: u32 = 5;
// Per-pool essence soft cap — clamp, never reject; game-core SSOT.
pub(crate) use game_core::currency::ESSENCE_SOFT_CAP;
/// One Quality-Time tick per this many credited active ms (1 tick per minute).
pub(crate) const QT_TICK_MS: i64 = 60_000;
/// A gap longer than this means the player was away — idle time never credits.
pub(crate) const QT_IDLE_GAP_MS: i64 = 120_000;
/// A gap shorter than this batches (no DB write, anchor kept) — hot-path bound.
pub(crate) const QT_MIN_WRITE_GAP_MS: i64 = 5_000;
/// Hard cap on credited Quality Time per UTC day (2 h) — defense in depth.
pub(crate) const QT_DAILY_CAP_MS: i64 = 7_200_000;

/// Grant essence to the ONE pool matching `affinity`:
/// `saturating_add(amount).min(ESSENCE_SOFT_CAP)` — clamp, never reject, never
/// panic. Exhaustive match, so a new affinity cannot silently
/// no-op.
pub(crate) fn grant_essence(m: &mut Monster, affinity: Affinity, amount: u32) {
    match affinity {
        Affinity::Fire => {
            m.essence_fire = m.essence_fire.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Water => {
            m.essence_water = m.essence_water.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Plant => {
            m.essence_plant = m.essence_plant.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Electric => {
            m.essence_electric = m
                .essence_electric
                .saturating_add(amount)
                .min(ESSENCE_SOFT_CAP);
        }
        Affinity::Earth => {
            m.essence_earth = m.essence_earth.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Wind => {
            m.essence_wind = m.essence_wind.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Light => {
            m.essence_light = m.essence_light.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
        Affinity::Dark => {
            m.essence_dark = m.essence_dark.saturating_add(amount).min(ESSENCE_SOFT_CAP);
        }
    }
}

/// Pure bounded-gap Quality-Time accrual. Mutates the four
/// Quality-Time columns of `m` in place; returns whether the row changed (false
/// = the caller must perform NO DB write — the sub-threshold hot-path batch).
///
/// Branch order is load-bearing (each step is pinned by a unit test):
///   1. `now < anchor` (backwards clock): re-anchor only. Checked FIRST —
///      its negative `saturating_sub` gap would otherwise fall into the keep-anchor branch
///      and leave a FUTURE anchor in the row (a silent accrual lockout).
///   2. `gap < QT_MIN_WRITE_GAP_MS` (strict): pure no-op, anchor KEPT so the
///      skipped time batches against the older anchor.
///   3. UTC-day rollover resets the day window — ABOVE the idle branch, i.e.
///      compared BEFORE any re-anchor. The common rollover is "capped on day N,
///      idle overnight, back on day N+1": that path takes the idle branch, and
///      a reset placed below it would re-anchor into the new day without ever
///      clearing `window_ms`, silently turning the 2 h DAILY cap into a
///      permanent LIFETIME cap. The day rule is the SSOT `day_epoch_utc`
///      (battle.rs) — sound here because anchors are non-negative server
///      timestamps once the backwards-clock branch has run.
///   4. `gap > QT_IDLE_GAP_MS` (strict): the player was away — re-anchor, no
///      credit. The first-ever call (anchor 0) lands here by construction.
///   5. credit `min(gap, QT_DAILY_CAP_MS - window)`, floored at 0; convert
///      whole ticks at QT_TICK_MS, keep the remainder, saturate the counter.
pub(crate) fn apply_quality_time_credit(m: &mut Monster, now: i64) -> bool {
    let anchor = m.quality_time_window_start_ms;
    if now < anchor {
        m.quality_time_window_start_ms = now;
        return true;
    }
    let gap = now.saturating_sub(anchor);
    if gap < QT_MIN_WRITE_GAP_MS {
        return false;
    }
    if crate::battle::day_epoch_utc(now) != crate::battle::day_epoch_utc(anchor) {
        m.quality_time_window_ms = 0;
    }
    if gap > QT_IDLE_GAP_MS {
        m.quality_time_window_start_ms = now;
        return true;
    }
    let headroom = QT_DAILY_CAP_MS
        .saturating_sub(i64::from(m.quality_time_window_ms))
        .max(0);
    let creditable = gap.min(headroom);
    if creditable == 0 {
        // Daily cap exhausted: no tick, no tier change, nothing check_and_evolve
        // can observe. Return false WITHOUT re-anchoring so the ctx shell skips
        // its row write — on enqueue_move that was one wasted
        // write per party monster per QT_MIN_WRITE_GAP_MS for the rest of the
        // UTC day. Dropping the re-anchor is safe and drops exactly this one
        // mutation: creditable == 0 <=> headroom == 0 <=> window_ms >= CAP,
        // while the rollover branch above sets window_ms = 0 => headroom == CAP
        // => creditable > 0, so the two branches are MUTUALLY EXCLUSIVE and a
        // day reset can never be suppressed here. Anchor staleness stays bounded
        // by the idle branch above, which still re-anchors.
        return false;
    }
    // creditable <= QT_IDLE_GAP_MS here, so the conversion cannot fail; the
    // defensive arm re-anchors without credit rather than truncating (no `as`).
    let Ok(credit) = u32::try_from(creditable) else {
        m.quality_time_window_start_ms = now;
        return true;
    };
    m.quality_time_window_ms = m.quality_time_window_ms.saturating_add(credit);
    m.quality_time_accum_ms = m.quality_time_accum_ms.saturating_add(credit);
    // QT_TICK_MS (60_000) always fits u32; the MAX fallback keeps the division
    // total and errs toward crediting FEWER ticks, never more.
    let tick_ms = u32::try_from(QT_TICK_MS).unwrap_or(u32::MAX);
    m.quality_time_ticks_total = m
        .quality_time_ticks_total
        .saturating_add(m.quality_time_accum_ms / tick_ms);
    m.quality_time_accum_ms %= tick_ms;
    m.quality_time_window_start_ms = now;
    true
}

/// Quality-Time ctx shell: delegate the ms rule to the
/// pure seam above, then write back — re-projecting `monster_pub` ONLY when the
/// public `quality_time_tier` actually changed (an unchanged tier is a
/// byte-identical projection, and this runs on the movement hot path).
///
/// Returns whether `quality_time_ticks_total` actually advanced this call —
/// the ONE Quality-Time observable an evolution gate can see. `enqueue_move`
/// gates its `check_and_evolve` tail on it (walking changes no other gate
/// value, so a no-tick call cannot change eligibility);
/// every other call site ignores the return and checks
/// unconditionally, because it mutates other gate values itself.
///
/// Infallible outward (a reducer TAIL must never fail its caller's write):
/// missing rows are log-and-return-false. A missing `monster_pub` row writes
/// NOTHING — the tier is copy-forward-only here, never fabricated.
pub(crate) fn accrue_quality_time(ctx: &ReducerContext, monster_id: u64) -> bool {
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        log::warn!("{{\"evt\":\"qt_accrue_skip\",\"monster_id\":{monster_id},\"reason\":\"monster row missing\"}}");
        return false;
    };
    let Some(existing_pub) = ctx.db.monster_pub().monster_id().find(monster_id) else {
        log::error!("{{\"evt\":\"qt_accrue_skip\",\"monster_id\":{monster_id},\"reason\":\"monster_pub row missing\"}}");
        return false;
    };
    let ticks_before = m.quality_time_ticks_total;
    if !apply_quality_time_credit(&mut m, now_ms(ctx)) {
        return false;
    }
    let ticked = m.quality_time_ticks_total != ticks_before;
    let new_pub = pub_from_monster(&m, existing_pub.tier);
    ctx.db.monster().monster_id().update(m);
    if new_pub.quality_time_tier != existing_pub.quality_time_tier {
        ctx.db.monster_pub().monster_id().update(new_pub);
    }
    ticked
}

/// Pure cooldown seam for `essence_train`: the SSOT
/// `game_core::is_cooldown_ready` predicate against the shared 5 h clock.
pub(crate) fn evaluate_essence_train(last_train_ms: i64, now: i64) -> Result<(), String> {
    if !is_cooldown_ready(last_train_ms, now, ESSENCE_TRAIN_COOLDOWN_MS) {
        return Err("essence training cooldown not yet elapsed".to_string());
    }
    Ok(())
}

/// Pure decision seam for `consume_crystalized_essence`: exactly
/// two rejects — not a crystalized-essence item, or the SHARED cooldown — both
/// decided BEFORE the caller's irreversible `consume_one`. Ok hands back the
/// ITEM's affinity and the ITEM's amount verbatim.
pub(crate) fn evaluate_consume_crystalized(
    item: &game_core::ItemDef,
    last_train_ms: i64,
    now: i64,
) -> Result<(game_core::Affinity, u32), String> {
    let Some(affinity) = item.essence_affinity else {
        return Err("item is not crystalized essence".to_string());
    };
    if !is_cooldown_ready(last_train_ms, now, ESSENCE_TRAIN_COOLDOWN_MS) {
        return Err("essence training cooldown not yet elapsed".to_string());
    }
    Ok((affinity, item.essence_amount))
}

/// Essence-train a monster: +ESSENCE_TRAIN_AMOUNT to ONE pool, gated by the
/// shared 5 h cooldown. Full care-shaped guard set; decision before
/// mutation (reject-never-burns); dual-write; then the growth tails.
#[spacetimedb::reducer]
pub fn essence_train(
    ctx: &ReducerContext,
    monster_id: u64,
    affinity: Affinity,
) -> Result<(), String> {
    crate::access::require_admitted(ctx, "essence_train")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "essence_train")?;
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        return Err("monster not found".to_string());
    };
    require_owner(ctx, "essence_train", m.owner_identity)?;
    // Both-role ongoing-battle guard, as in care.
    if is_in_ongoing_battle(ctx, ctx.sender()) {
        return Err("cannot essence-train during an ongoing battle".to_string());
    }
    // Trade escrow guard: an escrowed monster must not be mutated.
    reject_if_monster_locked(ctx, m.owner_identity, monster_id)?;
    let now = now_ms(ctx);
    // DECISION before mutation (reject-never-burns).
    evaluate_essence_train(m.last_essence_train_at_ms, now)?;
    grant_essence(&mut m, affinity, ESSENCE_TRAIN_AMOUNT);
    m.last_essence_train_at_ms = now;
    update_monster_synced(ctx, m)?;
    // tails: accrual first (Quality Time is itself a gate), then
    // the auto-evolution check LAST — essence just changed, a gate value.
    accrue_quality_time(ctx, monster_id);
    check_and_evolve(ctx, monster_id);
    Ok(())
}

/// Consume a crystalized-essence item: grant the ITEM's essence to the matching
/// pool, sharing `essence_train`'s cooldown clock. Every refusal (the spend rule,
/// a wrong item, the cooldown) comes BEFORE `consume_one` — a reject never
/// burns the item. Item defs come from the compile-time content
/// registry: `ItemRow` carries no essence columns.
#[spacetimedb::reducer]
pub fn consume_crystalized_essence(
    ctx: &ReducerContext,
    monster_id: u64,
    item_id: u32,
) -> Result<(), String> {
    crate::access::require_admitted(ctx, "consume_crystalized_essence")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "consume_crystalized_essence")?;
    let Some(mut m) = ctx.db.monster().monster_id().find(monster_id) else {
        return Err("monster not found".to_string());
    };
    require_owner(ctx, "consume_crystalized_essence", m.owner_identity)?;
    // Both-role ongoing-battle guard, as in care.
    if is_in_ongoing_battle(ctx, ctx.sender()) {
        return Err("cannot consume essence during an ongoing battle".to_string());
    }
    // Trade escrow guard: an escrowed monster must not be mutated.
    reject_if_monster_locked(ctx, m.owner_identity, monster_id)?;
    // Spend rule, as in train: holding none is a shortfall; a stack a trade has locked says so.
    check_item_spend(
        1,
        item_count(ctx, m.owner_identity, item_id),
        escrowed_item_qty_of(ctx, m.owner_identity, item_id),
    )?;
    // ItemDef from the process-wide content registry (essence fields live only
    // there — ItemRow has no essence columns).
    let item = crate::content_cache::cached_items()
        .map_err(|e| format!("consume_crystalized_essence: cached_items: {e}"))?
        .iter()
        .find(|d| d.id == item_id)
        .ok_or_else(|| format!("item {item_id} not found"))?;
    let now = now_ms(ctx);
    // DECISION before the irreversible spend (reject-never-burns).
    let (item_affinity, amount) =
        evaluate_consume_crystalized(item, m.last_essence_train_at_ms, now)?;
    consume_one(ctx, ctx.sender(), item_id)?;
    grant_essence(&mut m, item_affinity, amount);
    m.last_essence_train_at_ms = now;
    update_monster_synced(ctx, m)?;
    // tails: the sixth call site — accrual first,
    // auto-evolution check LAST so a full-bar feed evolves immediately.
    accrue_quality_time(ctx, monster_id);
    check_and_evolve(ctx, monster_id);
    Ok(())
}

// --- M21 guest→account re-key ----------------------------------

/// Re-key the `heal_cooldown` row owned by `from` onto `to`. Called only from
/// `accounts::rekey_all`. `owner_identity` IS the PK →
/// delete-then-insert; the destination owns no row (`complete_guest_claim`
/// guard 3), so no collision. No-op when the guest has never healed.
pub(crate) fn rekey_heal_cooldown(ctx: &ReducerContext, from: Identity, to: Identity) {
    if let Some(row) = ctx.db.heal_cooldown().owner_identity().find(from) {
        ctx.db.heal_cooldown().owner_identity().delete(from);
        ctx.db.heal_cooldown().insert(HealCooldown {
            owner_identity: to,
            last_heal_at_ms: row.last_heal_at_ms,
        });
    }
}

/// delete the `heal_cooldown` row owned by `owner` — a PK point delete,
/// nothing else. Called only from the erase sweep (`accounts::erase_all`).
pub(crate) fn erase_heal_cooldown(ctx: &ReducerContext, owner: Identity) {
    ctx.db.heal_cooldown().owner_identity().delete(owner);
}

/// True if `owner` has a `heal_cooldown` row (for
/// `accounts::account_has_game_data`). Read-only.
pub(crate) fn has_heal_cooldown(ctx: &ReducerContext, owner: Identity) -> bool {
    ctx.db
        .heal_cooldown()
        .owner_identity()
        .find(owner)
        .is_some()
}

#[cfg(test)]
#[path = "raising_tests.rs"]
mod raising_tests;
