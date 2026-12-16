//! `client-wasm` — the thin client-side prediction shell.
//!
//! Wraps `game-core` (the SAME rule code the server runs) for client-side
//! prediction, exported across the wasm boundary via `wasm-bindgen` and built
//! with `wasm-pack`. It depends on `game-core` WITHOUT the `spacetimedb` feature —
//! the client must never pull a server-only dependency (the feature-isolation
//! eval makes this mechanical).
//!
//! The prediction-parity evals run these exports natively (the server path) and
//! through the wasm-pack build and assert byte-identical output — the anti-desync
//! spine — before any real rule depends on it.

#![forbid(unsafe_code)]

use std::cell::RefCell;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::LazyLock;

use wasm_bindgen::prelude::*;

use game_core::{CharacterState, Millis, MoveInput};

/// The active zone id — set by `set_active_zone()` on every zone transition so
/// that `apply_move` always walks the correct zone's tile map.
static ACTIVE_ZONE_ID: AtomicU32 = AtomicU32::new(0);

// Parse the zone registry once per WASM instance lifetime: content is
// compile-time-embedded and immutable between deploys.
// LazyLock<Result<...>> caches both successes and failures; deterministic for
// compile-time-embedded content so caching the error is correct.
static ZONE_MAPS: LazyLock<Result<Vec<game_core::ZoneMapDef>, String>> =
    LazyLock::new(game_core::load_zone_maps);

// The compiled heal_locations registry: `zone_map()`'s `landmarks` are drawn
// from it, so the renderer never holds a hard-coded healer coordinate.
static HEAL_LOCATIONS: LazyLock<Result<Vec<game_core::HealLocationDef>, String>> =
    LazyLock::new(game_core::load_heal_locations);

// Every zone's tile map and every zone's encounter table, for the encounter fold
// (`predicted_stop`), which names its zone: an own row can be in a zone other than
// the active one while a zone switch is held, and a remote is folded in its own.
static ZONE_TILE_MAPS: LazyLock<Result<game_core::ZoneTileMaps, String>> =
    LazyLock::new(|| cached_zone_maps().map(|maps| game_core::ZoneTileMaps::build(maps)));
static ENCOUNTER_TABLES: LazyLock<Result<Vec<game_core::EncounterTable>, String>> =
    LazyLock::new(game_core::load_encounters);

// Active-zone TileMap: cached to avoid re-running build_grid on every apply_move.
// Invalidated (set to None) in set_active_zone so the first apply_move after a
// zone transition rebuilds for the new zone. thread_local is idiomatic
// for WASM (single-threaded execution model).
thread_local! {
    static ACTIVE_TILE_MAP: RefCell<Option<game_core::TileMap>> = const { RefCell::new(None) };
}

/// Return a reference to the cached zone-maps registry.
///
/// On the first call the embedded RON is parsed and the result stored. All
/// subsequent calls return the cached `&'static` reference (or the cached error).
fn cached_zone_maps() -> Result<&'static Vec<game_core::ZoneMapDef>, String> {
    (*ZONE_MAPS).as_ref().map_err(Clone::clone)
}

/// The cached heal-locations registry (same parse-once contract as `cached_zone_maps`).
fn cached_heal_locations() -> Result<&'static Vec<game_core::HealLocationDef>, String> {
    (*HEAL_LOCATIONS).as_ref().map_err(Clone::clone)
}

/// Set the active zone id for client-side movement prediction. Must be called
/// by the client on every zone warp BEFORE the first `apply_move` in that zone.
///
/// Clears the cached TileMap so the next `apply_move` rebuilds for the new zone
#[wasm_bindgen]
pub fn set_active_zone(zone_id: u32) {
    ACTIVE_ZONE_ID.store(zone_id, Ordering::Relaxed);
    // Invalidate cached TileMap: the new zone has a different layout.
    ACTIVE_TILE_MAP.with(|m| *m.borrow_mut() = None);
}

// ---------------------------------------------------------------------------
// Native-safe serialization helpers (M11c, C6).
//
// `serde_wasm_bindgen` and `JsValue::from_str` panic on non-wasm targets (the
// wasm-bindgen runtime is not available). The native `cargo test` run for C6
// only needs `Result::is_ok()` / `Result::is_err()` — not the actual JsValue
// content. We use `JsValue::UNDEFINED` (a const, no runtime call) as a
// sentinel for both Ok and Err on native, then do real serialization on wasm.
// ---------------------------------------------------------------------------

#[cfg(target_arch = "wasm32")]
fn zone_map_ok<T: serde::Serialize>(value: &T) -> Result<JsValue, JsValue> {
    serde_wasm_bindgen::to_value(value).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(not(target_arch = "wasm32"))]
fn zone_map_ok<T: serde::Serialize>(_value: &T) -> Result<JsValue, JsValue> {
    // Native tests only check .is_ok(); no JsValue runtime call needed.
    Ok(JsValue::UNDEFINED)
}

#[cfg(target_arch = "wasm32")]
fn zone_map_err(msg: String) -> JsValue {
    JsValue::from_str(&msg)
}

#[cfg(not(target_arch = "wasm32"))]
fn zone_map_err(_msg: String) -> JsValue {
    // Native tests only check .is_err(); JsValue::UNDEFINED is a const (no runtime call).
    JsValue::UNDEFINED
}

/// The M0 trivial proof-rule across the wasm boundary (`u64` <-> `BigInt`).
#[wasm_bindgen]
pub fn predict_tick(state: u64, input: u64, seed: u64) -> u64 {
    game_core::tick_seed(state, input, seed)
}

/// Predict movement over `zone_0` — the SAME `apply_move` the server runs, across
/// the wasm boundary, for the movement-parity eval. Flat codes (see game-core):
/// facing/dir 0=N,1=S,2=E,3=W; action 0=Idle,1=Walk,2=Jump; input_kind 0=Step,
/// 1=Jump. Returns `[x, y, facing_code, action_code]` (an `Int32Array` in JS).
///
/// # Errors
/// Throws a JS error if `facing`, `action`, or `step_dir` (when `input_kind == 0`)
/// is not a valid code — fail-loud parity with the serde `apply_move` path.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn predict_move(
    x: i32,
    y: i32,
    facing: u8,
    action: u8,
    started_ms: i64,
    input_kind: u8,
    step_dir: u8,
    now_ms: i64,
) -> Result<Vec<i32>, JsValue> {
    let out = game_core::apply_move_coded(
        x, y, facing, action, started_ms, input_kind, step_dir, now_ms,
    )
    .map_err(|e| zone_map_err(e.to_string()))?;
    Ok(out.to_vec())
}

// --- the JS-consumable marshaling boundary (NO game rules live here) ------
// Each export marshals JS -> game-core serde types, delegates to game-core, and
// marshals the result back.

/// Predict one move from JS: deserialize `state`/`input`, call the SAME
/// `game_core::apply_move` the server runs, and serialize the next state back.
/// `now` is a JS `performance.now()`-style float; it is floored and clamped to a
/// sane `>= 0` baseline before becoming the integer `Millis` the rule consumes.
///
/// M11c: uses `ACTIVE_ZONE_ID` (set by `set_active_zone`) to load the correct
/// zone map. Fails loud (returns Err) on unknown zone rather than silently falling
/// back to zone_0 — a wrong-map fallback would predict through zone N's walls
/// using zone 0's layout. In practice this path never fires because
/// `set_active_zone` is only called after `zone_map(id)` succeeds.
///
/// # Errors
/// Returns a JS error if `state`/`input` is not valid, or if the active zone map
/// cannot be loaded (unknown zone id or embedded-content parse failure).
#[wasm_bindgen]
pub fn apply_move(state: JsValue, input: JsValue, now: f64) -> Result<JsValue, JsValue> {
    let state: CharacterState = serde_wasm_bindgen::from_value(state)?;
    let input: MoveInput = serde_wasm_bindgen::from_value(input)?;
    let zone_map = active_tile_map()?;
    let next = game_core::apply_move(
        &state,
        input,
        &zone_map,
        Millis(now.floor().max(0.0) as i64),
    );
    Ok(serde_wasm_bindgen::to_value(&next)?)
}

/// The active zone's `TileMap` (`set_active_zone`), built once per zone and cloned per call.
fn active_tile_map() -> Result<game_core::TileMap, JsValue> {
    let zone_id = ACTIVE_ZONE_ID.load(Ordering::Relaxed);
    // Invariant: ACTIVE_TILE_MAP holds a TileMap for exactly the current ACTIVE_ZONE_ID.
    // set_active_zone() resets it to None on every zone transition, so a non-None
    // cache here always corresponds to the zone_id read above.
    ACTIVE_TILE_MAP.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.is_none() {
            let maps = cached_zone_maps().map_err(zone_map_err)?;
            *cache = Some(game_core::map_for(zone_id, maps).map_err(zone_map_err)?);
        }
        // Clone is cheap relative to RON parse: TileMap is a few hundred bools plus
        // one terrain byte per tile.
        Ok::<game_core::TileMap, JsValue>(cache.as_ref().expect("just set above").clone())
    })
}

/// Predict one move and date it as the server does when it accepts it
/// (`game_core::apply_move_dated`): `prev` is the character's previous slot (`null` when no
/// move came before) and `now` the clock the slot is dated on, floored to whole ms. Answers
/// `{ state, slot }` over the active zone's map (`set_active_zone`).
///
/// # Errors
/// Returns a JS error if an argument is not valid or the active zone's map cannot be loaded,
/// and the string `"too early"` when the slot would start later than the server accepts.
#[wasm_bindgen]
pub fn apply_move_dated(
    state: JsValue,
    prev: JsValue,
    input: JsValue,
    now: f64,
) -> Result<JsValue, JsValue> {
    let state: CharacterState = serde_wasm_bindgen::from_value(state)?;
    let prev: Option<game_core::Slot> = serde_wasm_bindgen::from_value(prev)?;
    let input: MoveInput = serde_wasm_bindgen::from_value(input)?;
    let zone_map = active_tile_map()?;
    let dated = game_core::apply_move_dated(&state, prev, input, &zone_map, now.floor() as i64)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    Ok(serde_wasm_bindgen::to_value(&dated)?)
}

/// The step cadence (ms per tile), single-sourced from `game-core` so TS never
/// hard-codes it.
#[wasm_bindgen]
#[must_use]
pub fn step_ms() -> u32 {
    game_core::STEP_MS as u32
}

/// How long an accepted press keeps its direction held on the server with no further input
/// (ms), single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn held_ttl_ms() -> u32 {
    game_core::HELD_TTL_MS as u32
}

/// How long a turn in place lasts (ms), single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn turn_ms() -> u32 {
    game_core::TURN_MS as u32
}

/// How long after the previous step's end a step in the same direction is still dated at that
/// end, and the most a later held step is dated before its arrival (ms), single-sourced from
/// `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn allow_ms() -> u32 {
    game_core::ALLOW_MS as u32
}

/// How far ahead of the server's present a move's slot may start before the server refuses it
/// `"too early"` (ms), single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn too_early_ms() -> u32 {
    game_core::TOO_EARLY_MS as u32
}

/// The server's dating rule for every input but a held step (`game_core::next_slot`): the start,
/// in server ms, of the slot of move `this` accepted at `now_ms` after the slot `prev` (`null`
/// when no move came before).
///
/// # Errors
/// Returns a JS error if `prev` or `this` is not valid, and the string `"too early"` when the
/// slot would start later than the server accepts.
#[wasm_bindgen]
pub fn next_slot(prev: JsValue, this: JsValue, now_ms: i64) -> Result<i64, JsValue> {
    let prev: Option<game_core::Slot> = serde_wasm_bindgen::from_value(prev)?;
    let this: game_core::MoveKind = serde_wasm_bindgen::from_value(this)?;
    game_core::next_slot(prev, this, now_ms).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// The server's dating rule for a held step (`game_core::next_held_slot`): the start, in server
/// ms, of the slot of move `this`, made by a `Step` input accepted at `now_ms` after the slot
/// `prev` (`null` when no move came before).
///
/// # Errors
/// Returns a JS error if `prev` or `this` is not valid, and the string `"too early"` when the
/// slot would start later than the server accepts.
#[wasm_bindgen]
pub fn next_held_slot(prev: JsValue, this: JsValue, now_ms: i64) -> Result<i64, JsValue> {
    let prev: Option<game_core::Slot> = serde_wasm_bindgen::from_value(prev)?;
    let this: game_core::MoveKind = serde_wasm_bindgen::from_value(this)?;
    game_core::next_held_slot(prev, this, now_ms).map_err(|e| JsValue::from_str(&e.to_string()))
}

/// The embedded content the encounter fold replays through, parsed once per instance.
fn encounter_content() -> Result<game_core::EncounterContent<'static>, String> {
    Ok(game_core::EncounterContent {
        maps: (*ZONE_TILE_MAPS).as_ref().map_err(Clone::clone)?,
        tables: (*ENCOUNTER_TABLES).as_ref().map_err(Clone::clone)?,
    })
}

/// `game_core::predicted_stop` over the embedded content: where a wild battle starts if the
/// server accepts `pending` after `row` in `zone_id`, for a player whose lead monster is at
/// `lead_level`. A zone the content does not hold gives `None`.
///
/// # Errors
/// Returns the parse error of the embedded zone maps or encounter tables.
pub fn predicted_stop_of(
    row: &CharacterState,
    zone_id: u32,
    hint: Option<game_core::EncounterHint>,
    pending: &[MoveInput],
    lead_level: u8,
) -> Result<Option<game_core::PredictedStop>, String> {
    Ok(game_core::predicted_stop(
        row,
        zone_id,
        hint,
        pending,
        &encounter_content()?,
        lead_level,
        game_core::CostState {},
    ))
}

/// `game_core::taming::rules::stop_owed` over the embedded content: whether the wild battle of
/// the step that put `row` on its tile is still to start.
///
/// # Errors
/// Returns the parse error of the embedded zone maps or encounter tables.
pub fn stop_owed_of(
    row: &CharacterState,
    zone_id: u32,
    hint: Option<game_core::EncounterHint>,
    lead_level: u8,
) -> Result<bool, String> {
    Ok(game_core::taming::rules::stop_owed(
        row,
        zone_id,
        hint,
        &encounter_content()?,
        lead_level,
        game_core::CostState {},
    ))
}

/// `game_core::taming::rules::stop_bound` over the embedded content: the tile a watcher draws
/// no continued step from, for a remote whose newest row is `row`.
///
/// # Errors
/// Returns the parse error of the embedded zone maps or encounter tables.
pub fn stop_bound_of(
    row: &CharacterState,
    zone_id: u32,
    hint: Option<game_core::EncounterHint>,
    lead_level: u8,
) -> Result<Option<game_core::TilePos>, String> {
    Ok(game_core::taming::rules::stop_bound(
        row,
        zone_id,
        hint,
        &encounter_content()?,
        lead_level,
        game_core::CostState {},
    ))
}

/// Where a wild battle starts if the server accepts `pending` (an array of move inputs) after
/// the character row `row` in `zone_id`, whose encounter hint is `hint` (`{ left, grace }`, or
/// `undefined` for none): `{ input_index, zone_id, tile }`, or `undefined` when none of those
/// inputs starts one (`predicted_stop_of`).
///
/// # Errors
/// Returns a JS error if an argument is not valid or the embedded content does not parse.
#[wasm_bindgen]
pub fn predicted_stop(
    row: JsValue,
    zone_id: u32,
    hint: JsValue,
    pending: JsValue,
    lead_level: u8,
) -> Result<JsValue, JsValue> {
    let row: CharacterState = serde_wasm_bindgen::from_value(row)?;
    let hint: Option<game_core::EncounterHint> = serde_wasm_bindgen::from_value(hint)?;
    let pending: Vec<MoveInput> = serde_wasm_bindgen::from_value(pending)?;
    let stop = predicted_stop_of(&row, zone_id, hint, &pending, lead_level)
        .map_err(|e| JsValue::from_str(&e))?;
    Ok(serde_wasm_bindgen::to_value(&stop)?)
}

/// Whether the wild battle of the step that put the character row `row` on its tile is still
/// to start (`stop_owed_of`).
///
/// # Errors
/// Returns a JS error if an argument is not valid or the embedded content does not parse.
#[wasm_bindgen]
pub fn stop_owed(
    row: JsValue,
    zone_id: u32,
    hint: JsValue,
    lead_level: u8,
) -> Result<bool, JsValue> {
    let row: CharacterState = serde_wasm_bindgen::from_value(row)?;
    let hint: Option<game_core::EncounterHint> = serde_wasm_bindgen::from_value(hint)?;
    stop_owed_of(&row, zone_id, hint, lead_level).map_err(|e| JsValue::from_str(&e))
}

/// The tile `{ x, y }` a watcher draws no continued step from, for a remote whose newest row
/// is `row`, or `undefined` for none (`stop_bound_of`).
///
/// # Errors
/// Returns a JS error if an argument is not valid or the embedded content does not parse.
#[wasm_bindgen]
pub fn stop_bound(
    row: JsValue,
    zone_id: u32,
    hint: JsValue,
    lead_level: u8,
) -> Result<JsValue, JsValue> {
    let row: CharacterState = serde_wasm_bindgen::from_value(row)?;
    let hint: Option<game_core::EncounterHint> = serde_wasm_bindgen::from_value(hint)?;
    let bound =
        stop_bound_of(&row, zone_id, hint, lead_level).map_err(|e| JsValue::from_str(&e))?;
    Ok(serde_wasm_bindgen::to_value(&bound)?)
}

/// The most inputs the server can accept past the newest own row a client has seen,
/// single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn encounter_horizon() -> u32 {
    u32::from(game_core::ENCOUNTER_HORIZON)
}

/// The bounded move-queue cap, single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn move_queue_cap() -> u32 {
    game_core::MOVE_QUEUE_CAP as u32
}

/// The party size (slot count), single-sourced from `game-core` so TS never
/// hard-codes it.
#[wasm_bindgen]
#[must_use]
pub fn party_size() -> u32 {
    game_core::PARTY_SIZE as u32
}

/// The party-slot "boxed" sentinel, single-sourced from `game-core`.
#[wasm_bindgen]
#[must_use]
pub fn party_slot_none() -> u32 {
    game_core::PARTY_SLOT_NONE as u32
}

/// The account-deletion grace window in ms — the window between a deletion
/// request and irreversible erasure, single-sourced from `game-core` so TS
/// never hard-codes it.
///
/// Returns `i64`, which crosses the boundary as a JS `BigInt`. That is
/// deliberate: `deletion_requested_at_ms` is an `Option<i64>` column and
/// therefore `bigint | undefined` in TS, so a countdown computing
/// `requestedAt + grace - now` must stay in `BigInt` arithmetic — a `number`
/// accessor would throw `Cannot mix BigInt and other types` at runtime, and a
/// `u32` one would additionally cap the window at ~49.7 days.
///
/// `_default` is load-bearing and must not be dropped: it means "the literal
/// an operator replaces" (M22 spec §8.1 escalation #1 is UNRESOLVED), NOT that
/// a runtime override column exists. See the HONESTY NOTE beside the constant
/// in `game-core/src/accounts/deletion.rs`; the number itself is deliberately
/// not restated here, so this doc comment can never drift from it.
#[wasm_bindgen]
#[must_use]
pub fn deletion_grace_ms_default() -> i64 {
    game_core::DELETION_GRACE_MS_DEFAULT
}

/// The per-side monster-count cap of one proposed trade, single-sourced from
/// `game-core` so TS never hard-codes it (the server rejects above it).
#[wasm_bindgen]
#[must_use]
pub fn max_trade_monsters_per_side() -> u32 {
    game_core::MAX_TRADE_MONSTERS_PER_SIDE as u32
}

/// How many profiles the leaderboard holds, single-sourced from `game-core` so
/// the client's board never hard-codes it.
#[wasm_bindgen]
#[must_use]
pub fn leaderboard_top_k() -> u32 {
    game_core::LEADERBOARD_TOP_K as u32
}

/// One profile row as the client holds it, in the shape `game-core`'s ladder
/// order reads. The identity key is the identity string's UTF-16 code units
/// (JavaScript's `<`, which for the client's fixed-width hex identities is the
/// server's identity order), then the row's index, so rows equal in rating,
/// name and identity keep their input order.
struct LadderRow<'a> {
    rating: i32,
    name: &'a str,
    identity: (Vec<u16>, u32),
}

impl game_core::LadderEntry for LadderRow<'_> {
    type Identity = (Vec<u16>, u32);
    fn rating(&self) -> i32 {
        self.rating
    }
    fn name(&self) -> &str {
        self.name
    }
    fn identity(&self) -> &Self::Identity {
        &self.identity
    }
}

/// The indices of the client's profile rows in `game-core`'s ladder order,
/// rank 1 first. Row `i` is `(ratings[i], names[i], identities[i])`; the rows
/// ranked are the ones all three arrays have (the client builds the three from
/// one list). Every row is returned: the caller cuts the board at
/// `leaderboard_top_k()`. A lone surrogate in a string arrives as U+FFFD; a
/// name or identity the server stores never holds one.
#[wasm_bindgen]
#[must_use]
pub fn ladder_sorted(ratings: Vec<i32>, names: Vec<String>, identities: Vec<String>) -> Vec<u32> {
    let mut rows: Vec<LadderRow<'_>> = (0u32..)
        .zip(ratings.iter().zip(names.iter().zip(identities.iter())))
        .map(|(index, (&rating, (name, identity)))| LadderRow {
            rating,
            name,
            identity: (identity.encode_utf16().collect(), index),
        })
        .collect();
    rows.sort_unstable_by(game_core::ladder_order);
    rows.into_iter().map(|row| row.identity.1).collect()
}

/// The protocol number this client build speaks, single-sourced from `game-core`. A server
/// records the same constant of its own build in its `module_info` row.
#[wasm_bindgen]
#[must_use]
pub fn protocol_version() -> u32 {
    game_core::PROTOCOL_VERSION
}

/// The oldest client protocol a server of this build speaks to, single-sourced from `game-core`.
/// A server records it in its `module_info` row; the client's wire-contract test reads it here.
#[wasm_bindgen]
#[must_use]
pub fn min_client_protocol() -> u32 {
    game_core::MIN_CLIENT_PROTOCOL
}

/// The content version this client build carries, single-sourced from `game-core`. A server
/// stores the same constant of its own build in `config.content_version` when it seeds.
#[wasm_bindgen]
#[must_use]
pub fn content_version() -> u32 {
    game_core::CONTENT_VERSION
}

/// The NPC talk range (Manhattan tiles, inclusive), single-sourced from
/// `game-core` so the client's interact prompt never hard-codes it.
#[wasm_bindgen]
#[must_use]
pub fn talk_range() -> u32 {
    game_core::TALK_RANGE as u32
}

/// How long until a monster's care cooldown elapses (qf-3): `0` when the
/// SSOT predicate `game_core::is_cooldown_ready` says the owner may care now,
/// else the remaining ms, bounded to `1..=CARE_COOLDOWN_MS`.
///
/// Readiness is decided ONLY by the predicate — the same one the server's
/// `care` reducer runs — so `== 0` is the client's one reading of "Care is
/// enabled" (the early return is what makes `ready ⟺ 0` hold); the
/// subtraction is display arithmetic for the "Ready in …" hint. The clamp's
/// ceiling keeps the hint inside one cooldown — a client clock behind the
/// server anchor reads a full cooldown, never a multi-year figure — and its
/// floor is defensive only (not-ready means the saturated elapsed is below
/// the cooldown, so the difference is already >= 1). `i64` in and out: the anchor is the
/// `monster_pub.last_care_at_ms` column (server-epoch ms, 0 = never cared) and
/// `now_ms` is the client's wall clock, both `BigInt` in TypeScript (the
/// `deletion_grace_ms_default` precedent); the cooldown length itself is never
/// restated in TypeScript.
#[wasm_bindgen]
#[must_use]
pub fn care_remaining_ms(last_care_at_ms: i64, now_ms: i64) -> i64 {
    let cooldown = game_core::CARE_COOLDOWN_MS;
    if game_core::is_cooldown_ready(last_care_at_ms, now_ms, cooldown) {
        return 0;
    }
    let elapsed = now_ms.saturating_sub(last_care_at_ms);
    cooldown.saturating_sub(elapsed).clamp(1, cooldown)
}

/// Marshaling-only input DTO for [`interact_candidates_coded`]: one entity as TS
/// sends it. `kind` is `"npc"`, `"heal"` or `"player"`; `id` is a decimal string
/// (a `u64` never crosses as a JS number). No rule lives here.
#[derive(serde::Deserialize)]
struct WireInteractEntity {
    kind: String,
    x: i32,
    y: i32,
    zone: u32,
    id: String,
}

/// The pure core of [`interact_candidates_coded`] (natively testable): parse the
/// facing code and every entity, then delegate to `game_core::interact_candidates`.
fn interact_candidates_core(
    own_x: i32,
    own_y: i32,
    facing: u8,
    zone: u32,
    entities: &[WireInteractEntity],
) -> Result<Vec<usize>, String> {
    let facing = game_core::types::dir_from_code(facing)
        .ok_or_else(|| format!("invalid facing code: {facing}"))?;
    let entities = entities
        .iter()
        .map(parse_interact_entity)
        .collect::<Result<Vec<_>, String>>()?;
    Ok(game_core::interact_candidates(
        game_core::TilePos { x: own_x, y: own_y },
        facing,
        zone,
        &entities,
    ))
}

/// Parse one [`WireInteractEntity`]; an unknown `kind` or a non-`u64` `id` is
/// rejected, never skipped or defaulted.
fn parse_interact_entity(wire: &WireInteractEntity) -> Result<game_core::InteractEntity, String> {
    let kind = match wire.kind.as_str() {
        "npc" => game_core::InteractKind::Npc,
        "heal" => game_core::InteractKind::Heal,
        "player" => game_core::InteractKind::Player,
        other => return Err(format!("unknown interact kind: {other:?}")),
    };
    let id = wire
        .id
        .parse::<u64>()
        .map_err(|err| format!("invalid interact id {:?}: {err}", wire.id))?;
    Ok(game_core::InteractEntity {
        kind,
        pos: game_core::TilePos {
            x: wire.x,
            y: wire.y,
        },
        zone: wire.zone,
        id,
    })
}

/// The interaction target rule across the wasm boundary. `entities` is an array
/// of `{kind, x, y, zone, id}` objects ([`WireInteractEntity`]); returns an array
/// of input indices, in priority order.
///
/// # Errors
/// Returns a JS error for an invalid `facing` code (0=N,1=S,2=E,3=W), an unknown
/// `kind`, an `id` that `u64::from_str` rejects, or a malformed `entities` value.
/// wasm-bindgen casts the scalar arguments, so a JS `facing` of 256 or more wraps
/// before it gets here (as for `predict_move`).
#[wasm_bindgen]
pub fn interact_candidates_coded(
    own_x: i32,
    own_y: i32,
    facing: u8,
    zone: u32,
    entities: JsValue,
) -> Result<JsValue, JsValue> {
    let entities: Vec<WireInteractEntity> = serde_wasm_bindgen::from_value(entities)?;
    let out =
        interact_candidates_core(own_x, own_y, facing, zone, &entities).map_err(zone_map_err)?;
    Ok(serde_wasm_bindgen::to_value(&out)?)
}

/// Marshaling-only input DTO for [`evolution_eligibility`]: exactly the
/// `MonsterInstance` fields game-core's evolution gates read (plus the EV spread
/// the Nutrition gate totals). No rule lives here.
#[derive(serde::Deserialize)]
struct EligibilityMonster {
    species_id: u32,
    /// `Level` validates 1..=100 at deserialize (parse-don't-validate).
    level: game_core::Level,
    /// Indexed by `Affinity::index()` (declaration order Fire..Dark).
    essence: [u32; 8],
    trust_favorable_count: u32,
    trust_unfavorable_count: u32,
    quality_time_ticks_total: u32,
    /// `[hp, attack, defense, speed, sp_attack, sp_defense]`, validated by `EVs::new`.
    evs: [u16; 6],
}

/// Marshaling-only output DTO for [`evolution_eligibility`]; every field is a
/// game-core result, index-aligned with the input `paths` where it is a list.
#[derive(serde::Serialize, Debug, PartialEq)]
struct EligibilityReport {
    /// `trust_tier_of` / `quality_time_tier_of` / `nutrition_pct_of` — the three
    /// derivations the server marshal layer stamps onto `MonsterPub`.
    trust_tier: game_core::TrustTier,
    quality_time_tier: u8,
    nutrition_pct: u8,
    /// `path_satisfied` per path.
    satisfied: Vec<bool>,
    /// `unmet_requirement` per path (`null` exactly when satisfied).
    unmet: Vec<Option<String>>,
    /// `eligible_evolution_paths`, mapped from indices to `edge_id`s, in index order.
    eligible_edge_ids: Vec<u32>,
}

/// The pure core of [`evolution_eligibility`] (natively testable): build the
/// `MonsterInstance` and delegate every answer to game-core. Fields no gate reads
/// (`ivs`, `nature`, `xp`, `current_hp`, `derived_stats`, `party_slot`,
/// `nickname`) get fixed placeholders.
fn eligibility_report(
    m: &EligibilityMonster,
    paths: &[game_core::EvolutionPath],
) -> Result<EligibilityReport, String> {
    let [hp, attack, defense, speed, sp_attack, sp_defense] = m.evs;
    let instance = game_core::MonsterInstance {
        species_id: m.species_id,
        nickname: None,
        level: m.level,
        xp: game_core::xp_for_level(m.level),
        ivs: game_core::IVs::new(0, 0, 0, 0, 0, 0)?,
        nature: game_core::Nature::new(game_core::NatureKind::Hardy),
        evs: game_core::EVs::new(hp, attack, defense, speed, sp_attack, sp_defense)?,
        essence: m.essence,
        trust_favorable_count: m.trust_favorable_count,
        trust_unfavorable_count: m.trust_unfavorable_count,
        quality_time_ticks_total: m.quality_time_ticks_total,
        current_hp: 0,
        derived_stats: game_core::StatBlock {
            hp: 0,
            attack: 0,
            defense: 0,
            speed: 0,
            sp_attack: 0,
            sp_defense: 0,
        },
        party_slot: None,
    };
    Ok(EligibilityReport {
        trust_tier: game_core::trust_tier_of(m.trust_favorable_count, m.trust_unfavorable_count),
        quality_time_tier: game_core::quality_time_tier_of(m.quality_time_ticks_total),
        nutrition_pct: game_core::nutrition_pct_of(&instance.evs),
        satisfied: paths
            .iter()
            .map(|p| game_core::path_satisfied(&instance, p))
            .collect(),
        unmet: paths
            .iter()
            .map(|p| game_core::unmet_requirement(&instance, p))
            .collect(),
        eligible_edge_ids: game_core::eligible_evolution_paths(&instance, paths)
            .into_iter()
            .map(|i| paths[i].edge_id)
            .collect(),
    })
}

/// Evolution eligibility across the wasm boundary — game-core's REAL predicate
/// (`path_satisfied` / `unmet_requirement` / `eligible_evolution_paths`) plus the
/// three tier derivations, for the executable parity test against the client's TS
/// port (`client/src/ui/evolutionModel.parity.test.ts`). `monster` is an
/// [`EligibilityMonster`]-shaped object, `paths` an array of snake_case
/// `EvolutionPath` objects; returns an [`EligibilityReport`]-shaped object
/// (`unmet` entries are `null`, never `undefined`, when satisfied).
///
/// # Errors
/// Returns a JS error if either input fails to deserialize (e.g. a level or a
/// `min_level` outside 1..=100, an unknown affinity/trust tag) or the EVs exceed
/// their caps.
#[wasm_bindgen]
pub fn evolution_eligibility(monster: JsValue, paths: JsValue) -> Result<JsValue, JsValue> {
    use serde::Serialize as _;
    let monster: EligibilityMonster = serde_wasm_bindgen::from_value(monster)?;
    let paths: Vec<game_core::EvolutionPath> = serde_wasm_bindgen::from_value(paths)?;
    let report = eligibility_report(&monster, &paths).map_err(zone_map_err)?;
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
    Ok(report.serialize(&serializer)?)
}

/// The `zone_map()` payload: the rule's `TileMap` re-expressed as explicit
/// fields — never `#[serde(flatten)]`, which `serde_wasm_bindgen` would
/// emit as a JS `Map` — plus the two additions the renderer reads: `terrain`
/// (row-major `TileKind` wire names, parallel to `walkable`) and `landmarks` (one
/// `heal` entry per compiled heal_locations row of this zone). The pre-existing
/// field names and values are frozen: `client/e2e/controls.ts` and the main-boot
/// test fixtures read them.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct ZoneMapPayload {
    pub zone_id: u32,
    pub width: i32,
    pub height: i32,
    pub walkable: Vec<bool>,
    pub grass: Vec<bool>,
    pub warps: Vec<game_core::WarpDef>,
    pub terrain: Vec<game_core::TileKind>,
    pub landmarks: Vec<Landmark>,
}

/// A content-driven marker the renderer draws at a tile (never a hard-coded
/// coordinate; warp markers come from `warps`, not from here).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Landmark {
    pub kind: LandmarkKind,
    pub x: i32,
    pub y: i32,
}

/// Landmark kinds on the wire; the client's `Landmark.kind` union mirrors it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub enum LandmarkKind {
    #[serde(rename = "heal")]
    Heal,
}

/// Pure core of `zone_map` (native-testable): walk the rule's map row-major
/// through its own accessors — the SAME layers `apply_move` reads, so the client
/// cannot hold a parallel grid — and attach this zone's heal landmarks in
/// registry order.
fn build_zone_map_payload(
    map: &game_core::TileMap,
    heals: &[game_core::HealLocationDef],
) -> Result<ZoneMapPayload, String> {
    let mut walkable = Vec::new();
    let mut grass = Vec::new();
    let mut terrain = Vec::new();
    for y in 0..map.height {
        for x in 0..map.width {
            let p = game_core::TilePos { x, y };
            let kind = map
                .terrain_at(p)
                .ok_or_else(|| format!("zone_map: no terrain class at ({x},{y})"))?;
            terrain.push(kind);
            walkable.push(map.is_walkable(p));
            grass.push(map.is_grass(p));
        }
    }
    let landmarks = heals
        .iter()
        .filter(|h| h.zone_id == map.zone_id)
        .map(|h| Landmark {
            kind: LandmarkKind::Heal,
            x: h.tile_x,
            y: h.tile_y,
        })
        .collect();
    Ok(ZoneMapPayload {
        zone_id: map.zone_id,
        width: map.width,
        height: map.height,
        walkable,
        grass,
        warps: map.warps.clone(),
        terrain,
        landmarks,
    })
}

/// `zone_map` minus the JS marshaling: the cached registries → `map_for` → payload.
fn zone_map_payload(zone_id: u32) -> Result<ZoneMapPayload, String> {
    let maps = cached_zone_maps()?;
    let heals = cached_heal_locations()?;
    let map = game_core::map_for(zone_id, maps)?;
    build_zone_map_payload(&map, heals)
}

/// The renderer's map source: the SAME `TileMap` the rule evaluates, as a
/// `ZoneMapPayload`. Dispatches on `zone_id` via the content registry
/// (`load_zone_maps`); an unknown zone_id returns a JS Error (never silently
/// falls back to zone_0).
///
/// # Errors
/// Returns a JS error if `zone_id` is unknown, a registry fails to parse, or
/// serialization fails.
#[wasm_bindgen]
pub fn zone_map(zone_id: u32) -> Result<JsValue, JsValue> {
    let payload = zone_map_payload(zone_id).map_err(zone_map_err)?;
    zone_map_ok(&payload)
}

/// The ten `TileKind` wire names in declaration order (`TileKind::ALL`) — a test
/// hook with no production caller: `client/src/render/map.test.ts` pins the
/// client's `TERRAIN_KINDS` roster to it so the two cannot drift.
///
/// # Errors
/// Returns a JS error if serialization fails.
#[wasm_bindgen]
pub fn terrain_kinds() -> Result<JsValue, JsValue> {
    zone_map_ok(&game_core::TileKind::ALL)
}

/// The tactics golden harness across the wasm boundary: runs game-core's
/// `tactics::run_golden` over the shared fixture's `cases` so
/// `client/src/tactics/golden.parity.test.ts` can assert the wasm build answers
/// byte-identically to the native `golden_tests.rs` run of the same JSON. A
/// determinism test hook: no production caller.
///
/// # Errors
/// Returns a JS error if `cases` does not deserialize as `Vec<GoldenCase>`.
#[wasm_bindgen]
pub fn tactics_golden(cases: JsValue) -> Result<JsValue, JsValue> {
    use serde::Serialize as _;
    let cases: Vec<game_core::tactics::GoldenCase> = serde_wasm_bindgen::from_value(cases)?;
    let results = game_core::run_golden(&cases);
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
    Ok(results.serialize(&serializer)?)
}

// ---------------------------------------------------------------------------
// --- Tactics rules (bt-11) ---------------------------------------------------
// ---------------------------------------------------------------------------
//
// The client's view of the tactical rules (BT11.7, the bt-10 overlay port BT10.4): every export
// below converts a JS value, calls game-core's `tactics::*` and converts the answer back. No rule
// lives here — the shell only looks up compile-time content (the kit itself is game-core's
// `unit_kit`, as on the server), loops tiles / units / skills over game-core calls and copies trace
// fields into booleans. The TWO restated predicates (`stab`, the carried `combat/damage.rs` STAB
// test, and `status_blocked`, the resolver's status preconditions) are flagged at their sites and
// differentially tested against `damage_pipeline` / `resolve_attack` in `tactics_tests.rs`.
//
// Error policy (plan A10): a malformed INPUT — an undeserialisable value, an unknown map / species /
// unit / skill id, duplicate unit ids, a unit that fails `validate_unit`, an unusable tuning — is a
// thrown JS error. A rule's own refusal for a unit that exists (a dead mover, an out-of-range aim,
// an unaffordable entry) is DATA: the rule's `Result` serialised as `{Ok}` / `{Err}`.
//
// Serde shapes are game-core's (externally tagged enums, snake_case fields, exactly as
// `game-core/tests/fixtures/tactics_golden.json` spells them). Every output number fits a u32.

use serde::{Deserialize, Serialize};

use game_core::tactics::map::{map_fields, wild_spawn, MapFields};
use game_core::tactics::{
    build_kits, damage_pipeline, deploy_slots, disengage_taxed, find_path, guard_granted,
    is_exhausted, is_flanked, load_battle_maps, load_tactics_skills, load_tactics_species,
    load_tactics_tuning, order as initiative_order, plan as ai_plan, plan_cost, priority_for_round,
    recruit_odds, spend, status_blocks_turn, target_set, unit_kit, validate_at_pop,
    validate_battle_maps, validate_unit, BattleKind, BattleMapDef, BattleMapEntry, Board,
    BoardUnit, Cell, EconomyError, Entry, EventPayload, GeometryError, HaltReason, Hooks,
    MoveAction, MoveClass, Path, PathError, PipelineTrace, QueuedAction, RecruitAction,
    RecruitError, RecruitOdds, RollPair, Side, SkillGeometry, SkillTactics, SpeciesTactics, Stance,
    TacticalState, TacticalUnit, TacticsTuning, TurnBudget, TurnEndCause, UnitState, Validated,
};
use game_core::{
    accuracy_check, load_skills, load_species, load_type_chart, BattleOutcome, Effectiveness,
    Species, StatBlock, StatusEffect, StatusKind, TypeChart,
};

/// The forecast's two variance draws (design §9.3 "variance 85 and 100"): the carried
/// `draw_rolls` range is `85 + roll % 16`, so these are its minimum and maximum (host-tested).
pub const FORECAST_VARIANCE_MIN: u8 = 85;
pub const FORECAST_VARIANCE_MAX: u8 = 100;

/// The probe unit's id (plan A4): `u32::MAX`, which `state_of` refuses on a real row.
pub const PROBE_ID: u32 = u32::MAX;

/// One `battle_unit` row as the client holds it — the fields the rules read (server-module
/// `tactics.rs::unit_of_row` reads exactly these), plus the wild join inputs.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct UnitRow {
    pub id: u32,
    pub side: Side,
    pub slot: u8,
    pub species_id: u32,
    pub level: u8,
    pub stats: StatBlock,
    pub pos: Cell,
    pub cur_hp: u16,
    pub status: Option<StatusEffect>,
    pub budget: TurnBudget,
    pub guard: bool,
    pub first_stand: bool,
    pub state: UnitState,
    /// The wild's stance (`battle_unit.stance`); `None` for a player's unit.
    pub stance: Option<Stance>,
    /// The wild's index into the map's `spawn_b` (`battle_unit.wild_index`); `None` for a player's unit.
    pub wild_index: Option<u8>,
}

/// A battle as the client holds it: the content map and its unit rows (joined here).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct BoardIn {
    pub kind: BattleKind,
    pub map_id: u32,
    pub units: Vec<UnitRow>,
}

/// What the overlay layer asks (plan §4.2 + A2): `budget` is the basis the reach is costed from —
/// the selected unit's live row budget on its own turn, `tactics_fresh_budget()` for a pre-queue.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct OverlayQuery {
    pub viewer: Side,
    pub selected: Option<u32>,
    pub skill_id: Option<u32>,
    pub aim: Option<Cell>,
    pub budget: TurnBudget,
}

/// One wild's telegraph: its `ai::plan` on this board, the Exhausted flag and how many of the 100
/// turn-skip rolls would block its turn (`status_blocks_turn`; 0 / 25 / 100 at the carried rule).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Intent {
    pub unit: u32,
    pub plan: Vec<QueuedAction>,
    pub exhausted: bool,
    pub block_pct: u8,
}

/// The overlay tile sets (bt-10 `OverlaySets`, computed): every list is row-major `(y, x)`
/// ascending and de-duplicated; `danger` holds one list per conscious enemy in unit order.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OverlaysOut {
    pub reach1: Vec<Cell>,
    pub reach2: Vec<Cell>,
    pub range: Vec<Cell>,
    pub aoe: Vec<Cell>,
    pub danger: Vec<Vec<Cell>>,
    pub shield: Vec<Cell>,
    pub intents: Vec<Intent>,
}

/// The forecast (design §2.4 / §9.3): the §2.4 pipeline at the first hitting accuracy roll and the
/// two variance extremes, with the line-item facts the panel shows. `flank_factor` / `guard_factor`
/// are the tuning's `(num, den)` so no label restates a constant.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ForecastOut {
    pub hit_pct: u8,
    pub stab: bool,
    pub flank: bool,
    pub guard: bool,
    pub effectiveness: Option<Effectiveness>,
    pub min: PipelineTrace,
    pub max: PipelineTrace,
    pub kills_min: bool,
    pub kills_max: bool,
    pub first_stand_saves: bool,
    pub status: Option<StatusKind>,
    pub status_blocked: bool,
    pub flank_factor: (u8, u8),
    pub guard_factor: (u8, u8),
    /// The carried type-chart multiplier for (skill affinity → target affinity), over 10 and
    /// reduced: Immune (0, 1), NotVeryEffective (1, 2), Neutral (1, 1), SuperEffective (2, 1).
    pub type_factor: (u8, u8),
}

/// A draft costed in order (`economy::spend` per entry): the per-entry charges, their total, the
/// budget left and whether an `EndTurn` now would grant Guard (`economy::guard_granted`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PlanOut {
    pub costs: Vec<u8>,
    pub total: u8,
    pub remaining: TurnBudget,
    pub guard_on_end: bool,
}

/// The compile-time tactical content the rules read, loaded once per wasm instance (the server's
/// `tactics.rs::load_content`, minus the server-only registries).
pub struct TacticsContent {
    pub tuning: TacticsTuning,
    pub chart: TypeChart,
    pub species: Vec<Species>,
    pub kits: Vec<SpeciesTactics>,
    pub maps: Vec<BattleMapEntry>,
}

/// `queue::Hooks` for the execution gate when only its own checks matter (a Move's path, tax
/// and cost): every delegated question answers "nothing held / no headroom / no plan / fine".
pub struct InertHooks;

impl Hooks for InertHooks {
    fn item_count(&self, _unit: u32, _item_id: u32) -> u32 {
        0
    }
    fn take_item(&mut self, _unit: u32, _item_id: u32) -> bool {
        false
    }
    fn recruit_headroom(&self, _unit: u32) -> bool {
        false
    }
    fn plan_ai(&self, _state: &TacticalState, _unit: u32) -> Vec<QueuedAction> {
        vec![QueuedAction::EndTurn]
    }
    fn validate_delegated(
        &self,
        _state: &TacticalState,
        _unit: u32,
        _validated: &Validated,
    ) -> Result<(), HaltReason> {
        Ok(())
    }
    fn resolve_delegated(
        &mut self,
        _state: &mut TacticalState,
        _unit: u32,
        _validated: &Validated,
    ) -> Vec<EventPayload> {
        Vec::new()
    }
}

/// `InertHooks` with the recruit headroom answered `true`: the Recruit-target question (REV 5
/// A26) asks the gate about adjacency, the budget, the ruleset and the target's kind; party
/// headroom is the client's own `partyFull` flag, applied by the menu model.
struct HeadroomHooks;

impl Hooks for HeadroomHooks {
    fn item_count(&self, unit: u32, item_id: u32) -> u32 {
        InertHooks.item_count(unit, item_id)
    }
    fn take_item(&mut self, unit: u32, item_id: u32) -> bool {
        InertHooks.take_item(unit, item_id)
    }
    fn recruit_headroom(&self, _unit: u32) -> bool {
        true
    }
    fn plan_ai(&self, state: &TacticalState, unit: u32) -> Vec<QueuedAction> {
        InertHooks.plan_ai(state, unit)
    }
    fn validate_delegated(
        &self,
        state: &TacticalState,
        unit: u32,
        validated: &Validated,
    ) -> Result<(), HaltReason> {
        InertHooks.validate_delegated(state, unit, validated)
    }
    fn resolve_delegated(
        &mut self,
        state: &mut TacticalState,
        unit: u32,
        validated: &Validated,
    ) -> Vec<EventPayload> {
        InertHooks.resolve_delegated(state, unit, validated)
    }
}

fn load_tactics_content() -> Result<TacticsContent, String> {
    let species = load_species().map_err(|e| format!("tactics content: species: {e}"))?;
    let skills = load_skills().map_err(|e| format!("tactics content: skills: {e}"))?;
    let tactics_skills =
        load_tactics_skills().map_err(|e| format!("tactics content: tactics_skills: {e}"))?;
    let tactics_species =
        load_tactics_species().map_err(|e| format!("tactics content: tactics_species: {e}"))?;
    let kits = build_kits(&species, &skills, &tactics_skills, &tactics_species)
        .map_err(|e| format!("tactics content: kits: {e:?}"))?;
    let tuning = load_tactics_tuning().map_err(|e| format!("tactics content: tuning: {e:?}"))?;
    let relations = load_type_chart().map_err(|e| format!("tactics content: type chart: {e}"))?;
    let maps = load_battle_maps().map_err(|e| format!("tactics content: battle maps: {e}"))?;
    // The grids below index `tiles[y * width + x]`: a map that fails the validator never loads.
    validate_battle_maps(&maps).map_err(|e| format!("tactics content: battle maps: {e:?}"))?;
    Ok(TacticsContent {
        tuning,
        chart: TypeChart::new(&relations),
        species,
        kits,
        maps,
    })
}

// Loaded once per wasm instance: content is compile-time-embedded, so caching an error is correct
// (the same reasoning as ZONE_MAPS above).
static TACTICS_CONTENT: LazyLock<Result<TacticsContent, String>> =
    LazyLock::new(load_tactics_content);

/// The loaded content, or why it failed to load (cached either way).
///
/// # Errors
/// The first registry that fails to parse / join.
pub fn tactics_content() -> Result<&'static TacticsContent, String> {
    (*TACTICS_CONTENT).as_ref().map_err(Clone::clone)
}

/// The content battle map `map_id`.
///
/// # Errors
/// Unknown id.
pub fn map_of(map_id: u32) -> Result<&'static BattleMapDef, String> {
    tactics_content()?
        .maps
        .iter()
        .find(|m| m.id == map_id)
        .map(|m| &m.map)
        .ok_or_else(|| format!("battle map {map_id} not in content"))
}

/// `TurnBudget::fresh` at the loaded tuning.
///
/// # Errors
/// Content failed to load.
pub fn fresh_budget() -> Result<TurnBudget, String> {
    Ok(TurnBudget::fresh(&tactics_content()?.tuning))
}

/// A `battle_unit` row as the rules' unit, as the server's `unit_of_row` builds it: the kit is
/// game-core's `unit_kit` over the row's species and kit rows with the ROW's level and stats; every
/// other field is copied.
///
/// # Errors
/// Unknown species / kit.
pub fn unit_of_row(row: &UnitRow) -> Result<TacticalUnit, String> {
    let content = tactics_content()?;
    let species = content
        .species
        .iter()
        .find(|s| s.id == row.species_id)
        .ok_or_else(|| format!("species {} not in content", row.species_id))?;
    let kit = content
        .kits
        .iter()
        .find(|k| k.species_id == row.species_id)
        .ok_or_else(|| format!("species {} has no tactical kit", row.species_id))?;
    Ok(TacticalUnit {
        id: row.id,
        side: row.side,
        slot: row.slot,
        kit: unit_kit(species, kit, row.level, row.stats),
        pos: row.pos,
        cur_hp: row.cur_hp,
        status: row.status,
        budget: row.budget,
        guard: row.guard,
        first_stand: row.first_stand,
        state: row.state,
    })
}

fn side_index(side: Side) -> u8 {
    match side {
        Side::A => 0,
        Side::B => 1,
    }
}

fn opponent(side: Side) -> Side {
    match side {
        Side::A => Side::B,
        Side::B => Side::A,
    }
}

/// The rules state for a client board, field by field (never `TacticalState::new`, which refuses
/// the fainted units and wiped sides a mid-battle board holds): the content map's fields from
/// game-core's `map_fields`, the joined units sorted `(side, slot)` (the server's order), seed /
/// action_seq 0, round 1, `Ongoing`.
///
/// # Errors
/// Unknown map, a row that fails to join, duplicate unit ids, a duplicate `(side, slot)` (the
/// sort key: the order would depend on the input), the probe sentinel id on a real row.
pub fn state_of(board: &BoardIn) -> Result<TacticalState, String> {
    let map = map_of(board.map_id)?;
    let mut units = Vec::with_capacity(board.units.len());
    for row in &board.units {
        units.push(unit_of_row(row)?);
    }
    for (i, unit) in units.iter().enumerate() {
        if unit.id == PROBE_ID {
            return Err(format!("unit id {} is reserved for the probe", unit.id));
        }
        if units[..i].iter().any(|u| u.id == unit.id) {
            return Err(format!("duplicate unit id {}", unit.id));
        }
        if let Some(twin) = units[..i]
            .iter()
            .find(|u| u.side == unit.side && u.slot == unit.slot)
        {
            return Err(format!(
                "duplicate slot {} on side {:?} (units {} and {})",
                unit.slot, unit.side, twin.id, unit.id
            ));
        }
    }
    units.sort_by_key(|u| (side_index(u.side), u.slot));
    let MapFields {
        width,
        height,
        terrain,
        blocks_los,
    } = map_fields(map);
    Ok(TacticalState {
        kind: board.kind,
        seed: 0,
        action_seq: 0,
        round: 1,
        width,
        height,
        terrain,
        blocks_los,
        units,
        initiative: Vec::new(),
        queued: Vec::new(),
        attack_damage_dealt: [0, 0],
        outcome: BattleOutcome::Ongoing,
    })
}

/// The unit `id` of `state` (whatever its state: a dead unit is the RULE's business), or a
/// malformed-input error naming it.
fn unit_in<'a>(state: &'a TacticalState, id: u32, what: &str) -> Result<&'a TacticalUnit, String> {
    state
        .unit(id)
        .ok_or_else(|| format!("{what} {id} not in the battle"))
}

fn skill_in(unit: &TacticalUnit, skill_id: u32) -> Result<&SkillTactics, String> {
    unit.kit
        .skills
        .iter()
        .find(|k| k.skill_id == skill_id)
        .ok_or_else(|| format!("unit {} has no skill {skill_id}", unit.id))
}

/// `geometry::target_set` for the caster's kit skill `skill_id` aimed at `aim`.
///
/// # Errors
/// Outer: malformed board, unknown caster or skill. Inner: the rule's answer.
pub fn targets_of(
    board: &BoardIn,
    caster: u32,
    skill_id: u32,
    aim: Cell,
) -> Result<Result<Vec<u32>, GeometryError>, String> {
    let state = state_of(board)?;
    let skill = skill_in(unit_in(&state, caster, "caster")?, skill_id)?;
    Ok(target_set(&skill.geometry, caster, aim, &state.board()))
}

/// `movement::find_path` from the mover's tile.
///
/// # Errors
/// Outer: malformed board, unknown mover. Inner: the rule's answer.
pub fn path_of(board: &BoardIn, mover: u32, dest: Cell) -> Result<Result<Path, PathError>, String> {
    let state = state_of(board)?;
    let start = unit_in(&state, mover, "mover")?.pos;
    Ok(find_path(&state.board(), mover, start, dest))
}

/// `movement::disengage_taxed` at `start` (the mover's own tile when `None`).
///
/// # Errors
/// Outer: malformed board, unknown mover. Inner: the rule's answer.
pub fn disengage_of(
    board: &BoardIn,
    mover: u32,
    start: Option<Cell>,
) -> Result<Result<bool, PathError>, String> {
    let state = state_of(board)?;
    let start = start.unwrap_or(unit_in(&state, mover, "mover")?.pos);
    Ok(disengage_taxed(&state.board(), mover, start))
}

/// `geometry::is_flanked` on the pre-attack board.
///
/// # Errors
/// Malformed board, unknown ids.
pub fn flank_of(board: &BoardIn, attacker: u32, target: u32) -> Result<bool, String> {
    let state = state_of(board)?;
    unit_in(&state, attacker, "attacker")?;
    let at = unit_in(&state, target, "target")?.pos;
    Ok(is_flanked(attacker, at, &state.board().units))
}

/// The forecast (design §2.4 / §9.3): the §2.4 pipeline at the FIRST hitting accuracy roll and the
/// two variance extremes; the flags are read off the traces. When no roll hits (accuracy 0) both
/// traces are the pipeline's miss at roll 99.
///
/// # Errors
/// An unusable tuning, a unit that fails `validate_unit` (the golden harness's BadCase class).
pub fn forecast_of(
    chart: &TypeChart,
    t: &TacticsTuning,
    attacker: &TacticalUnit,
    target: &TacticalUnit,
    skill: &SkillTactics,
    flank: bool,
) -> Result<ForecastOut, String> {
    t.validate().map_err(|e| format!("tuning: {e:?}"))?;
    validate_unit(attacker).map_err(|e| format!("invalid unit: {e:?}"))?;
    validate_unit(target).map_err(|e| format!("invalid unit: {e:?}"))?;
    // The carried accuracy rule, COUNTED over the roll range (never `skill.accuracy` copied).
    let hitting: Vec<u8> = (0_u8..100)
        .filter(|&roll| accuracy_check(skill.accuracy, roll))
        .collect();
    let hit_pct = u8::try_from(hitting.len()).unwrap_or(u8::MAX);
    let (roll, low) = match hitting.first() {
        Some(&roll) => (roll, FORECAST_VARIANCE_MIN),
        None => (99, FORECAST_VARIANCE_MAX),
    };
    let trace = |variance: u8| {
        damage_pipeline(
            attacker,
            target,
            skill,
            chart,
            flank,
            RollPair {
                accuracy: roll,
                variance,
            },
            t,
        )
    };
    let min = trace(low);
    let max = trace(FORECAST_VARIANCE_MAX);
    // RESTATED PREDICATE (the one this shell admits): the carried STAB test of
    // `combat/damage.rs::calc_damage` (`skill.affinity == attacker.affinity`). The pipeline trace
    // folds STAB into `d0`, so the design's "STAB" line item has no other source.
    let stab = skill.affinity == attacker.kit.affinity;
    let effectiveness = min.effectiveness;
    // `resolve_attack`'s status preconditions (resolve.rs: not immune, no prior status); the
    // per-roll "not KO'd" clause is the panel's to read from `kills_*`.
    let status_blocked = target.status.is_some() || effectiveness == Some(Effectiveness::Immune);
    Ok(ForecastOut {
        hit_pct,
        stab,
        flank,
        guard: target.guard,
        effectiveness,
        kills_min: min.hit && min.hp_after == 0,
        kills_max: max.hit && max.hp_after == 0,
        first_stand_saves: min.stood_ground || max.stood_ground,
        status: skill.applies_status,
        status_blocked,
        flank_factor: (t.flank_num, t.flank_den),
        guard_factor: (t.guard_num, t.guard_den),
        type_factor: {
            // The carried chart value (0 / 5 / 10 / 20 per 10), reduced so the panel can print
            // ×2 / ×1/2 without restating the chart (REV 5 A27).
            let raw = chart.effectiveness(skill.affinity, target.kit.affinity);
            let g = gcd(raw, 10);
            (raw / g, 10 / g)
        },
        min,
        max,
    })
}

/// `recruit::recruit_odds`.
///
/// # Errors
/// The rule's (`BaitBonus`).
pub fn recruit_odds_of(max_hp: u16, hp: u16, bait_bonus: u16) -> Result<RecruitOdds, RecruitError> {
    recruit_odds(max_hp, hp, bait_bonus)
}

/// A wild row's planner inputs: its stance and its spawn tile (game-core's `wild_spawn`, the
/// lookup the server makes too). A `wild_index` with no spawn tile is an error.
fn wild_inputs(row: &UnitRow, map: &BattleMapDef) -> Result<(Stance, Cell), String> {
    let (Some(stance), Some(wild_index)) = (row.stance, row.wild_index) else {
        return Err(format!(
            "unit {} is not a wild (no stance / wild_index on its row)",
            row.id
        ));
    };
    let spawn = wild_spawn(map, wild_index).ok_or_else(|| {
        format!(
            "unit {}: wild_index {wild_index} is off the map's spawn_b",
            row.id
        )
    })?;
    Ok((stance, spawn))
}

/// `ai::plan` for the wild `unit` (stance and spawn from its row; seed-free).
///
/// # Errors
/// Malformed board, unknown unit, a unit that is not a wild.
pub fn ai_plan_of(board: &BoardIn, unit: u32) -> Result<Vec<QueuedAction>, String> {
    let content = tactics_content()?;
    let state = state_of(board)?;
    let row = board
        .units
        .iter()
        .find(|r| r.id == unit)
        .ok_or_else(|| format!("unit {unit} not in the battle"))?;
    let (stance, spawn) = wild_inputs(row, map_of(board.map_id)?)?;
    Ok(ai_plan(&state, unit, stance, spawn, &content.tuning))
}

/// The Recruit targets `unit` could bind NOW with `budget` as its ledger (REV 5 A26): every unit `t`
/// of the other side for which `queue::validate_at_pop(state', unit, Recruit{target: t, bait: None},
/// HeadroomHooks, tuning)` is Ok — the ONE rule chain (PvP refusal, a wild actor, a player-owned
/// target, adjacency, the full budget) answered by game-core; party headroom is the client's own
/// `partyFull` flag (the hooks answer `true`). Sorted state order.
///
/// # Errors
/// Content failed to load, a malformed board, an unknown `unit`.
pub fn recruit_targets_of(
    board: &BoardIn,
    unit: u32,
    budget: &TurnBudget,
) -> Result<Vec<u32>, String> {
    let content = tactics_content()?;
    let state = state_of(board)?;
    if state.unit(unit).is_none() {
        return Err(format!("unit {unit} not in the battle"));
    }
    let with = with_budget(&state, unit, *budget);
    Ok(with
        .units
        .iter()
        .map(|u| u.id)
        .filter(|&target| {
            let action = QueuedAction::Recruit(RecruitAction { target, bait: None });
            validate_at_pop(&with, unit, &action, &HeadroomHooks, &content.tuning).is_ok()
        })
        .collect())
}

/// The greatest common divisor (for the reduced type factor); `gcd(0, n) == n`.
const fn gcd(mut a: u8, mut b: u8) -> u8 {
    while b != 0 {
        let r = a % b;
        a = b;
        b = r;
    }
    a
}

/// A draft costed in order from `start`: `economy::spend` per entry on a copy (the charges and
/// their total, as `plan_cost` sums them), the budget left, Guard from `guard_granted(EndTurn)`.
///
/// # Errors
/// Outer: content failed to load. Inner: the first entry that cannot be spent.
pub fn plan_of(
    start: &TurnBudget,
    entries: &[Entry],
) -> Result<Result<PlanOut, EconomyError>, String> {
    let t = &tactics_content()?.tuning;
    // The total and the refusal are the rule's own (`plan_cost`); `spend` on a copy only yields the
    // per-entry charges and the budget left, which the rule computes but does not return.
    let total = match plan_cost(start, entries, t) {
        Ok(total) => total,
        Err(err) => return Ok(Err(err)),
    };
    let mut remaining = *start;
    let mut costs = Vec::with_capacity(entries.len());
    for entry in entries {
        match spend(&mut remaining, *entry, t) {
            Ok(charged) => costs.push(charged),
            Err(err) => return Ok(Err(err)),
        }
    }
    Ok(Ok(PlanOut {
        costs,
        total,
        guard_on_end: guard_granted(TurnEndCause::EndTurn, &remaining, t),
        remaining,
    }))
}

/// The true cells of a row-major grid, row-major — every tile list leaves through here (A9).
fn cells_of(grid: &[bool], width: u8) -> Vec<Cell> {
    let w = usize::from(width).max(1);
    grid.iter()
        .enumerate()
        .filter(|(_, hit)| **hit)
        .map(|(i, _)| Cell {
            x: u8::try_from(i % w).unwrap_or(u8::MAX),
            y: u8::try_from(i / w).unwrap_or(u8::MAX),
        })
        .collect()
}

fn tile_index(state: &TacticalState, c: Cell) -> usize {
    usize::from(c.y) * usize::from(state.width) + usize::from(c.x)
}

fn every_tile(state: &TacticalState) -> impl Iterator<Item = Cell> {
    let (w, h) = (state.width, state.height);
    (0..h).flat_map(move |y| (0..w).map(move |x| Cell { x, y }))
}

/// Plan A3: per tile, the least stride count the execution gate (`validate_at_pop`, a
/// `Move{tile, s}`) accepts for `unit` on `state` — `None` for its own tile and for every tile no
/// stride count reaches. The budget the gate costs from is the unit's budget IN `state`, so the
/// caller substitutes the basis first.
fn least_strides(state: &TacticalState, unit: u32, t: &TacticsTuning) -> Vec<Option<u8>> {
    let own = state.unit(unit).map(|u| u.pos);
    every_tile(state)
        .map(|to| {
            if Some(to) == own {
                return None;
            }
            (1..=t.max_strides_per_turn).find(|&strides| {
                let action = QueuedAction::Move(MoveAction {
                    x: to.x,
                    y: to.y,
                    strides,
                });
                validate_at_pop(state, unit, &action, &InertHooks, t).is_ok()
            })
        })
        .collect()
}

/// `state` with `unit`'s budget replaced by `basis` (the reach / danger costing basis, A2).
fn with_budget(state: &TacticalState, unit: u32, basis: TurnBudget) -> TacticalState {
    let mut copy = state.clone();
    if let Some(u) = copy.unit_mut(unit) {
        u.budget = basis;
    }
    copy
}

/// Plan A4 — the probe sweep: a tile is "hit" by `caster` casting `geometry` iff `target_set`
/// from `board` contains the id of the unit standing on it: the LIVING occupant, else a conscious
/// probe of the caster's opponent (id `u32::MAX`, Walk) placed there. `aim_of` gives the aim for a
/// probed tile (the caster's tile for a Caster-origin skill, the probed tile otherwise, a fixed
/// aim for the AoE ghost). Returns the row-major hit grid.
fn probe_sweep(
    state: &TacticalState,
    board: &Board,
    caster: u32,
    caster_side: Side,
    geometry: &SkillGeometry,
    aim_of: impl Fn(Cell) -> Cell,
) -> Vec<bool> {
    let mut hit = vec![false; board.terrain.len()];
    // One board with the probe appended, moved from tile to tile (not a clone per tile).
    let mut with_probe = board.clone();
    with_probe.units.push(BoardUnit {
        id: PROBE_ID,
        side: opponent(caster_side),
        pos: Cell { x: 0, y: 0 },
        alive: true,
        class: MoveClass::Walk,
    });
    let probe = with_probe.units.len() - 1;
    for c in every_tile(state) {
        let hits = match board.units.iter().find(|u| u.alive && u.pos == c) {
            Some(occupant) => target_set(geometry, caster, aim_of(c), board)
                .is_ok_and(|ids| ids.contains(&occupant.id)),
            None => {
                with_probe.units[probe].pos = c;
                target_set(geometry, caster, aim_of(c), &with_probe)
                    .is_ok_and(|ids| ids.contains(&PROBE_ID))
            }
        };
        if hits {
            hit[tile_index(state, c)] = true;
        }
    }
    hit
}

/// Plan A4 danger for one conscious enemy `e`: from a fresh budget, every standing tile (its own
/// at `s = 0`, else the least gate-accepted `s`), every kit skill whose
/// `[Move{s, taxed}?, Attack(tier), EndTurn]` `plan_cost` affords, the probe sweep from the moved
/// board with the aim at the standing tile for a Caster-origin skill, else at the probed tile.
fn danger_of(
    state: &TacticalState,
    e: &TacticalUnit,
    t: &TacticsTuning,
) -> Result<Vec<Cell>, String> {
    let fresh = TurnBudget::fresh(t);
    let board = state.board();
    let taxed = disengage_taxed(&board, e.id, e.pos)
        .map_err(|err| format!("unit {}: disengage: {err:?}", e.id))?;
    let least = least_strides(&with_budget(state, e.id, fresh), e.id, t);
    let standing: Vec<(Cell, u8)> = std::iter::once((e.pos, 0))
        .chain(
            every_tile(state)
                .zip(least)
                .filter_map(|(tile, s)| s.map(|s| (tile, s))),
        )
        .collect();
    let mut hit = vec![false; board.terrain.len()];
    for &(at, s) in &standing {
        for skill in &e.kit.skills {
            let mut entries = Vec::with_capacity(3);
            if s > 0 {
                entries.push(Entry::Move { strides: s, taxed });
            }
            entries.push(Entry::Attack(skill.tier));
            entries.push(Entry::EndTurn);
            if plan_cost(&fresh, &entries, t).is_err() {
                continue;
            }
            let mut moved = board.clone();
            if let Some(me) = moved.units.iter_mut().find(|u| u.id == e.id) {
                me.pos = at;
            }
            let aim_of = |c: Cell| match skill.geometry.origin {
                game_core::tactics::Origin::Caster => at,
                game_core::tactics::Origin::TargetUnit => c,
            };
            for (i, h) in probe_sweep(state, &moved, e.id, e.side, &skill.geometry, aim_of)
                .into_iter()
                .enumerate()
            {
                hit[i] |= h;
            }
        }
    }
    Ok(cells_of(&hit, state.width))
}

/// The overlay layer (plan §4.2 + A3–A7): reach bands from the execution gate on the query's
/// budget, range / aoe / danger from the probe sweep, shield from the tax predicate, intents from
/// the wild planner — every list row-major and de-duplicated through a grid (A9).
///
/// # Errors
/// Malformed board, unknown selected unit, a selected skill outside its kit, a wild without a
/// stance.
pub fn overlays_of(board: &BoardIn, q: &OverlayQuery) -> Result<OverlaysOut, String> {
    let content = tactics_content()?;
    let t = &content.tuning;
    let state = state_of(board)?;
    let map = map_of(board.map_id)?;
    let rules_board = state.board();
    let n = rules_board.terrain.len();
    let mut out = OverlaysOut {
        reach1: Vec::new(),
        reach2: Vec::new(),
        range: Vec::new(),
        aoe: Vec::new(),
        danger: Vec::new(),
        shield: Vec::new(),
        intents: Vec::new(),
    };
    if let Some(sel) = q.selected {
        let selected = unit_in(&state, sel, "selected unit")?.clone();
        // A dead selection is the rule's business (every gate refuses it: empty sets); a conscious
        // one standing off the map is a malformed input (A10), surfaced by the tax predicate.
        if selected.is_conscious() {
            disengage_taxed(&rules_board, sel, selected.pos)
                .map_err(|err| format!("selected unit {sel}: disengage: {err:?}"))?;
        }
        let least = least_strides(&with_budget(&state, sel, q.budget), sel, t);
        let (mut r1, mut r2) = (vec![false; n], vec![false; n]);
        for (i, s) in least.into_iter().enumerate() {
            match s {
                Some(1) => r1[i] = true,
                Some(2) => r2[i] = true,
                _ => {}
            }
        }
        out.reach1 = cells_of(&r1, state.width);
        out.reach2 = cells_of(&r2, state.width);
        if let Some(skill_id) = q.skill_id {
            let skill = skill_in(&selected, skill_id)?;
            let mut range = vec![false; n];
            for c in every_tile(&state) {
                if matches!(
                    target_set(&skill.geometry, sel, c, &rules_board),
                    Ok(_) | Err(GeometryError::NoTargetUnit)
                ) {
                    range[tile_index(&state, c)] = true;
                }
            }
            out.range = cells_of(&range, state.width);
            if let Some(aim) = q.aim {
                if target_set(&skill.geometry, sel, aim, &rules_board).is_ok() {
                    let hit = probe_sweep(
                        &state,
                        &rules_board,
                        sel,
                        selected.side,
                        &skill.geometry,
                        |_| aim,
                    );
                    out.aoe = cells_of(&hit, state.width);
                }
            }
        }
        let mut shield = vec![false; n];
        for c in every_tile(&state) {
            if disengage_taxed(&rules_board, sel, c) == Ok(true) {
                shield[tile_index(&state, c)] = true;
            }
        }
        out.shield = cells_of(&shield, state.width);
    }
    for e in state
        .units
        .iter()
        .filter(|u| u.side != q.viewer && u.is_conscious())
    {
        out.danger.push(danger_of(&state, e, t)?);
    }
    for u in state.units.iter().filter(|u| u.is_conscious()) {
        let Some(row) = board.units.iter().find(|r| r.id == u.id) else {
            continue;
        };
        if row.wild_index.is_none() {
            continue;
        }
        let (stance, spawn) = wild_inputs(row, map)?;
        let block_pct = u8::try_from(
            (0_u8..100)
                .filter(|&roll| status_blocks_turn(u.status, roll))
                .count(),
        )
        .unwrap_or(u8::MAX);
        out.intents.push(Intent {
            unit: u.id,
            plan: ai_plan(&state, u.id, stance, spawn, t),
            exhausted: is_exhausted(u.cur_hp, u.max_hp()),
            block_pct,
        });
    }
    Ok(out)
}

// ---- the wasm wrappers: marshal, call, marshal back ----

fn js_err(msg: String) -> JsValue {
    JsError::new(&msg).into()
}

fn to_js<T: Serialize>(value: &T) -> Result<JsValue, JsValue> {
    let serializer = serde_wasm_bindgen::Serializer::new().serialize_missing_as_null(true);
    value.serialize(&serializer).map_err(Into::into)
}

/// The content battle map `map_id` (`BattleMapDef`: width, height, tiles, spawns).
///
/// # Errors
/// Unknown id.
#[wasm_bindgen]
pub fn tactics_map(map_id: u32) -> Result<JsValue, JsValue> {
    to_js(map_of(map_id).map_err(js_err)?)
}

/// `TurnBudget::fresh` at the loaded tuning — the pre-queue costing basis.
///
/// # Errors
/// Content failed to load.
#[wasm_bindgen]
pub fn tactics_fresh_budget() -> Result<JsValue, JsValue> {
    to_js(&fresh_budget().map_err(js_err)?)
}

/// A `battle_unit` row joined into the rules' `TacticalUnit` (the server's `unit_of_row`).
///
/// # Errors
/// An undeserialisable row, an unknown species / kit.
#[wasm_bindgen]
pub fn tactics_unit(row: JsValue) -> Result<JsValue, JsValue> {
    let row: UnitRow =
        serde_wasm_bindgen::from_value(row).map_err(|e| js_err(format!("row: {e}")))?;
    to_js(&unit_of_row(&row).map_err(js_err)?)
}

/// `target_set` for the caster's kit skill aimed at `aim`: `{Ok: [unit ids]}` or `{Err: GeometryError}`.
///
/// # Errors
/// A malformed board, an unknown caster or skill.
#[wasm_bindgen]
pub fn tactics_targets(
    board: JsValue,
    caster: u32,
    skill_id: u32,
    aim: JsValue,
) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let aim: Cell = serde_wasm_bindgen::from_value(aim).map_err(|e| js_err(format!("aim: {e}")))?;
    to_js(&targets_of(&board, caster, skill_id, aim).map_err(js_err)?)
}

/// `find_path` from the mover's tile: `{Ok: Path}` or `{Err: PathError}`.
///
/// # Errors
/// A malformed board, an unknown mover.
#[wasm_bindgen]
pub fn tactics_path(board: JsValue, mover: u32, dest: JsValue) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let dest: Cell =
        serde_wasm_bindgen::from_value(dest).map_err(|e| js_err(format!("dest: {e}")))?;
    to_js(&path_of(&board, mover, dest).map_err(js_err)?)
}

/// `disengage_taxed` at the mover's tile (or at `start` when given): `{Ok: bool}` or `{Err: PathError}`.
///
/// # Errors
/// A malformed board, an unknown mover.
#[wasm_bindgen]
pub fn tactics_disengage(board: JsValue, mover: u32, start: JsValue) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let start: Option<Cell> =
        serde_wasm_bindgen::from_value(start).map_err(|e| js_err(format!("start: {e}")))?;
    to_js(&disengage_of(&board, mover, start).map_err(js_err)?)
}

/// `is_flanked(attacker, target.pos)` on the pre-attack board.
///
/// # Errors
/// A malformed board, unknown ids.
#[wasm_bindgen]
pub fn tactics_flank(board: JsValue, attacker: u32, target: u32) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    to_js(&flank_of(&board, attacker, target).map_err(js_err)?)
}

/// The forecast for `skill` from `attacker` on `target` (both joined `TacticalUnit`s), flank as
/// `tactics_flank` answered on the same board.
///
/// # Errors
/// Undeserialisable units, a unit that fails `validate_unit`, an unusable tuning.
#[wasm_bindgen]
pub fn tactics_forecast(
    attacker: JsValue,
    target: JsValue,
    skill: JsValue,
    flank: bool,
) -> Result<JsValue, JsValue> {
    let attacker: TacticalUnit =
        serde_wasm_bindgen::from_value(attacker).map_err(|e| js_err(format!("attacker: {e}")))?;
    let target: TacticalUnit =
        serde_wasm_bindgen::from_value(target).map_err(|e| js_err(format!("target: {e}")))?;
    let skill: SkillTactics =
        serde_wasm_bindgen::from_value(skill).map_err(|e| js_err(format!("skill: {e}")))?;
    let content = tactics_content().map_err(js_err)?;
    to_js(
        &forecast_of(
            &content.chart,
            &content.tuning,
            &attacker,
            &target,
            &skill,
            flank,
        )
        .map_err(js_err)?,
    )
}

/// `recruit_odds`: `{Ok: RecruitOdds}` or `{Err: RecruitError}`.
///
/// # Errors
/// Serialisation only.
#[wasm_bindgen]
pub fn tactics_recruit_odds(max_hp: u16, hp: u16, bait_bonus: u16) -> Result<JsValue, JsValue> {
    to_js(&recruit_odds_of(max_hp, hp, bait_bonus))
}

/// `ai::plan` for the wild `unit` (stance and spawn from its row; seed-free).
///
/// # Errors
/// A malformed board, an unknown unit, a unit that is not a wild.
#[wasm_bindgen]
pub fn tactics_ai_plan(board: JsValue, unit: u32) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    to_js(&ai_plan_of(&board, unit).map_err(js_err)?)
}

/// The Recruit targets `unit` could bind now with `budget` as its ledger (REV 5 A26): `Vec<u32>`.
///
/// # Errors
/// Undeserialisable inputs, an unknown unit, content failed to load.
#[wasm_bindgen]
pub fn tactics_recruit_targets(
    board: JsValue,
    unit: u32,
    budget: JsValue,
) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let budget: TurnBudget =
        serde_wasm_bindgen::from_value(budget).map_err(|e| js_err(format!("budget: {e}")))?;
    to_js(&recruit_targets_of(&board, unit, &budget).map_err(js_err)?)
}

/// `ai::is_exhausted` — the Exhausted icon's rule (R-bt-4-CHIPLABEL).
#[wasm_bindgen]
pub fn tactics_is_exhausted(cur_hp: u16, max_hp: u16) -> bool {
    game_core::tactics::is_exhausted(cur_hp, max_hp)
}

/// A draft costed in order from `start`: `{Ok: PlanOut}` or `{Err: EconomyError}`.
///
/// # Errors
/// Undeserialisable inputs, content failed to load.
#[wasm_bindgen]
pub fn tactics_plan(start: JsValue, entries: JsValue) -> Result<JsValue, JsValue> {
    let start: TurnBudget =
        serde_wasm_bindgen::from_value(start).map_err(|e| js_err(format!("start: {e}")))?;
    let entries: Vec<Entry> =
        serde_wasm_bindgen::from_value(entries).map_err(|e| js_err(format!("entries: {e}")))?;
    to_js(&plan_of(&start, &entries).map_err(js_err)?)
}

/// The overlay layer for `board` under `q` (plan §4.2).
///
/// # Errors
/// A malformed board, an unknown selected unit.
#[wasm_bindgen]
pub fn tactics_overlays(board: JsValue, q: JsValue) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let q: OverlayQuery =
        serde_wasm_bindgen::from_value(q).map_err(|e| js_err(format!("q: {e}")))?;
    to_js(&overlays_of(&board, &q).map_err(js_err)?)
}

// --- bt-12 (BT12.1 / BT12.2): the tuning the client shows, the next round's initiative ------------

/// The tuning the tactical client shows: the Surge start and the wild round cap (the turn bar's
/// badges) and the PvP auto-pass count that forfeits a match (the strike pips). Read from the loaded
/// content, never copied.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct TacticsTuningOut {
    pub surge_start_round: u16,
    pub wild_round_cap: u16,
    pub autopass_forfeit: u8,
}

/// `TacticsTuningOut` of one tuning (pure; `tuning_out` applies it to the loaded content).
#[must_use]
pub fn tuning_out_of(tuning: &TacticsTuning) -> TacticsTuningOut {
    TacticsTuningOut {
        surge_start_round: tuning.surge_start_round,
        wild_round_cap: tuning.wild_round_cap,
        autopass_forfeit: tuning.autopass_forfeit,
    }
}

/// The loaded tuning as the client reads it.
///
/// # Errors
/// Content failed to load.
pub fn tuning_out() -> Result<TacticsTuningOut, String> {
    Ok(tuning_out_of(&tactics_content()?.tuning))
}

/// How many units a side deploys on the content map `map_id` in a wild battle
/// (`tactics::deploy_slots`, the count the server enforces).
///
/// # Errors
/// Unknown map id.
pub fn deploy_slots_of(map_id: u32) -> Result<u8, String> {
    Ok(deploy_slots(map_of(map_id)?))
}

/// The NEXT round's initiative over `board`'s conscious units — `initiative::order` under the side
/// that holds tie priority after `this_round_priority`'s round (`priority_for_round` from that side:
/// design §2.2 alternation, by game-core's rule, never a restated flip).
///
/// # Errors
/// A malformed board (`state_of`).
pub fn next_initiative_of(board: &BoardIn, this_round_priority: Side) -> Result<Vec<u32>, String> {
    let state = state_of(board)?;
    Ok(initiative_order(
        &state.contenders(),
        priority_for_round(this_round_priority, 2),
    ))
}

/// `TacticsTuningOut` of the loaded content.
///
/// # Errors
/// Content failed to load.
#[wasm_bindgen]
pub fn tactics_tuning() -> Result<JsValue, JsValue> {
    to_js(&tuning_out().map_err(js_err)?)
}

/// `deploy_slots_of` for the content map `map_id`.
///
/// # Errors
/// Unknown map id.
#[wasm_bindgen]
pub fn tactics_deploy_slots(map_id: u32) -> Result<u8, JsValue> {
    deploy_slots_of(map_id).map_err(js_err)
}

/// The next round's initiative for `board` given the side holding tie priority THIS round.
///
/// # Errors
/// A malformed board, an undeserialisable side.
#[wasm_bindgen]
pub fn tactics_next_initiative(
    board: JsValue,
    this_round_priority: JsValue,
) -> Result<JsValue, JsValue> {
    let board: BoardIn =
        serde_wasm_bindgen::from_value(board).map_err(|e| js_err(format!("board: {e}")))?;
    let side: Side = serde_wasm_bindgen::from_value(this_round_priority)
        .map_err(|e| js_err(format!("this_round_priority: {e}")))?;
    to_js(&next_initiative_of(&board, side).map_err(js_err)?)
}

#[cfg(test)]
mod tactics_tests;

/// Install a browser panic hook so a Rust panic surfaces as a readable
/// `console.error` instead of an opaque `unreachable`. Runs once on module init.
#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

// ---------------------------------------------------------------------------
// Test-only seams for 13.5d caching assertions (not compiled in prod WASM).
// ---------------------------------------------------------------------------

/// Expose the cached zone-maps contents for test assertions.
#[cfg(test)]
pub(crate) fn cached_zone_maps_for_test() -> &'static Vec<game_core::ZoneMapDef> {
    (*ZONE_MAPS)
        .as_ref()
        .expect("zone maps must parse successfully in tests")
}

/// Return whether the ACTIVE_TILE_MAP thread_local is currently Some.
#[cfg(test)]
pub(crate) fn active_tile_map_is_cached_for_test() -> bool {
    ACTIVE_TILE_MAP.with(|cell| cell.borrow().is_some())
}

/// Pre-populate the ACTIVE_TILE_MAP cache with zone 0's TileMap for test setup.
#[cfg(test)]
pub(crate) fn seed_active_tile_map_for_test() {
    ACTIVE_TILE_MAP.with(|cell| {
        *cell.borrow_mut() = Some(game_core::zone_0());
    });
}

#[cfg(test)]
mod tests {
    #[test]
    fn tick_matches_game_core() {
        assert_eq!(super::predict_tick(1, 2, 3), game_core::tick_seed(1, 2, 3));
    }

    #[test]
    fn move_matches_game_core() {
        assert_eq!(
            super::predict_move(1, 1, 0, 0, 0, 0, 2, 1000).unwrap(),
            game_core::apply_move_coded(1, 1, 0, 0, 0, 0, 2, 1000)
                .unwrap()
                .to_vec()
        );
    }

    // PARTY SSOT parity
    //
    // Wrong impls killed:
    //   party_size() returning a literal `6u32` not sourced from game_core::PARTY_SIZE
    //   → changing game_core::PARTY_SIZE would not propagate (assert_eq fails if they drift)
    //   party_slot_none() returning a literal `255u32` not sourced from game_core::PARTY_SLOT_NONE
    //   → same drift risk
    #[test]
    fn party_size_matches_game_core_const() {
        // Fails to compile until `party_size()` export and `game_core::PARTY_SIZE` exist.
        assert_eq!(super::party_size(), game_core::PARTY_SIZE as u32);
    }

    /// The slot-dating accessors are game-core's constants, 150, 50 and 550 ms.
    #[test]
    fn slot_dating_accessors_equal_game_core_and_150_50_550_wr261204_x1() {
        assert_eq!(super::turn_ms(), game_core::TURN_MS as u32, "turn_ms");
        assert_eq!(super::allow_ms(), game_core::ALLOW_MS as u32, "allow_ms");
        assert_eq!(
            super::too_early_ms(),
            game_core::TOO_EARLY_MS as u32,
            "too_early_ms"
        );
        assert_eq!(std::hint::black_box(super::turn_ms()), 150, "turn_ms");
        assert_eq!(std::hint::black_box(super::allow_ms()), 50, "allow_ms");
        assert_eq!(
            std::hint::black_box(super::too_early_ms()),
            550,
            "too_early_ms"
        );
    }

    #[test]
    fn protocol_version_matches_game_core_const() {
        assert_eq!(super::protocol_version(), game_core::PROTOCOL_VERSION);
    }

    #[test]
    fn min_client_protocol_matches_game_core_const() {
        assert_eq!(super::min_client_protocol(), game_core::MIN_CLIENT_PROTOCOL);
    }

    #[test]
    fn content_version_matches_game_core_const() {
        assert_eq!(super::content_version(), game_core::CONTENT_VERSION);
    }

    #[test]
    fn party_slot_none_matches_game_core_const() {
        // Fails to compile until `party_slot_none()` export and `game_core::PARTY_SLOT_NONE` exist.
        assert_eq!(super::party_slot_none(), game_core::PARTY_SLOT_NONE as u32);
    }

    // DELETION GRACE SSOT parity, on the COMPILED path.
    //
    // Wrong impls killed: delegating to a different game-core constant, and any
    // future drift between the two. NOT killed here: an identically-valued
    // re-typed literal (`604_800_000i64` verbatim).
    #[test]
    fn deletion_grace_matches_game_core_const() {
        assert_eq!(
            super::deletion_grace_ms_default(),
            game_core::DELETION_GRACE_MS_DEFAULT
        );
        // Non-vacuity backstop: a zero or negative window would make every
        // pending deletion instantly due. `game-core` already asserts this with
        // a better message (`grace_default_is_positive_so_none_cannot_alias_true`,
        // game-core/src/accounts/deletion_tests.rs), so this line is deliberate
        // redundancy for the day that test moves or is deleted -- not the
        // primary guard, and not load-bearing for the parity assert above.
        assert!(super::deletion_grace_ms_default() > 0);
    }

    // TRADE CAP SSOT parity. The value-identity proof against the retired client
    // literal (64) lives on the TS side (tradeProposeModel.test.ts EARS-3a), which
    // reads this export from the BUILT wasm binary.
    #[test]
    fn max_trade_monsters_per_side_matches_game_core_const() {
        assert_eq!(
            super::max_trade_monsters_per_side() as usize,
            game_core::MAX_TRADE_MONSTERS_PER_SIDE
        );
    }

    // TALK RANGE SSOT parity (value-identity proof vs the retired client literal 2:
    // interactModel.test.ts A1 reads this export from the built wasm binary).
    #[test]
    fn talk_range_matches_game_core_const() {
        assert_eq!(i64::from(super::talk_range()), game_core::TALK_RANGE);
    }

    // CARE COOLDOWN across the wasm boundary (qf-3). `care_remaining_ms(last, now)` is the
    // client's ONLY reading of care readiness: game_core::is_cooldown_ready decides it (the
    // answer is 0 exactly when ready) and the remaining time is display arithmetic, bounded to
    // [0, CARE_COOLDOWN_MS]. Every expectation is derived from the game-core constant and
    // predicate, never a re-typed 6 h literal.
    //
    // Wrong impls killed: a strict `>` boundary (0 one millisecond late); a remaining time that
    // is not `cooldown - elapsed`; readiness decided by a comparison of its own that disagrees
    // with the game-core predicate; a never-cared anchor (0) treated as never ready.
    #[test]
    fn care_remaining_ms_matches_game_core_predicate_at_the_boundary() {
        let cd = game_core::CARE_COOLDOWN_MS;
        for last in [1_750_000_000_000_i64, 7] {
            assert_eq!(
                super::care_remaining_ms(last, last + cd - 1),
                1,
                "last={last}: one millisecond short of the cooldown leaves exactly 1 ms"
            );
            assert_eq!(
                super::care_remaining_ms(last, last + cd),
                0,
                "last={last}: exactly one cooldown elapsed is ready (the predicate is >=)"
            );
            assert_eq!(
                super::care_remaining_ms(last, last + cd + 1),
                0,
                "last={last}: past the cooldown stays ready, never negative"
            );
            for d in -3_i64..=3 {
                let now = last + cd + d;
                let r = super::care_remaining_ms(last, now);
                let says_ready = r == 0;
                let ready = game_core::is_cooldown_ready(last, now, cd);
                assert_eq!(
                    says_ready, ready,
                    "last={last} d={d}: 0 exactly when game_core::is_cooldown_ready says ready"
                );
                let expected = (-d).clamp(0, cd);
                assert_eq!(
                    r, expected,
                    "last={last} d={d}: remaining = cd - (cd + d), floored at 0 once ready"
                );
            }
        }
        assert_eq!(
            super::care_remaining_ms(0, 0),
            cd,
            "cared at the epoch and read at the epoch: one full cooldown remains"
        );
        assert_eq!(
            super::care_remaining_ms(0, 1_750_000_000_000),
            0,
            "never cared (anchor 0) under a realistic clock: ready, the first care is allowed"
        );
    }

    // The same export over the whole i64 range: every cell of the grid answers without a panic,
    // inside [0, cd], with 0 exactly when the game-core predicate says ready, and equal to an
    // i128 oracle that cannot overflow. A clock BEHIND the anchor (a skewed client) reads one
    // full cooldown, never more.
    //
    // Wrong impls killed: `wrapping_sub` (MIN..MAX wraps to a small negative elapsed and reads
    // as cooling while game-core says ready); a plain `-` (overflow-checks panic at the
    // extremes); `.abs()` on the elapsed time (a skewed clock reads as almost ready); a floor at
    // 0 with no ceiling (a skew reads as cooldown + skew); swapped arguments; returning the
    // elapsed time; a `>` boundary.
    #[test]
    fn care_remaining_ms_is_bounded_and_saturates_at_the_extremes() {
        let cd = game_core::CARE_COOLDOWN_MS;
        let xs = [
            i64::MIN,
            i64::MIN + 1,
            -cd,
            -1,
            0,
            1,
            cd,
            1_750_000_000_000,
            i64::MAX - 1,
            i64::MAX,
        ];
        let mut ready_cells = 0usize;
        let mut cooling_cells = 0usize;
        for last in xs {
            for now in xs {
                let r = super::care_remaining_ms(last, now);
                let ready = game_core::is_cooldown_ready(last, now, cd);
                assert!(
                    (0..=cd).contains(&r),
                    "({last}, {now}): {r} is outside [0, {cd}]; a hint never exceeds one cooldown"
                );
                let says_ready = r == 0;
                assert_eq!(
                    says_ready, ready,
                    "({last}, {now}): 0 exactly when game_core::is_cooldown_ready says ready"
                );
                let elapsed = i128::from(now) - i128::from(last);
                let oracle = if ready {
                    0
                } else {
                    (i128::from(cd) - elapsed).clamp(1, i128::from(cd))
                };
                let got = i128::from(r);
                assert_eq!(
                    got, oracle,
                    "({last}, {now}): remaining must equal the overflow-free i128 oracle"
                );
                if ready {
                    ready_cells += 1;
                } else {
                    cooling_cells += 1;
                }
            }
        }
        assert!(
            ready_cells > 0 && cooling_cells > 0,
            "non-vacuity: the grid must hold both verdicts ({ready_cells} ready, {cooling_cells} \
             cooling)"
        );

        let anchors = [
            0_i64,
            7,
            cd,
            1_750_000_000_000,
            i64::MAX,
            i64::MIN + 11 * cd,
        ];
        for last in anchors {
            for behind in [1_i64, cd, cd + 1, 10 * cd] {
                assert_eq!(
                    super::care_remaining_ms(last, last - behind),
                    cd,
                    "last={last}, a clock {behind} ms behind it: exactly one full cooldown"
                );
            }
        }
    }

    // INTERACT CANDIDATES marshaling core (CTL9.3). The rule itself is proven in
    // game-core (interact_tests.rs); these pin the wire contract: x/y/zone/kind/id
    // marshalling, facing codes 0=N,1=S,2=E,3=W, ids parsed as u64 (so "9" sorts
    // before "10"), and REJECT-never-clamp on anything malformed.
    fn wire(kind: &str, x: i32, y: i32, zone: u32, id: &str) -> super::WireInteractEntity {
        super::WireInteractEntity {
            kind: kind.to_string(),
            x,
            y,
            zone,
            id: id.to_string(),
        }
    }

    #[test]
    fn ctl9_3_marshals_position_zone_kind_and_numeric_id_into_priority_order() {
        // Asymmetric own tile (5,3): an x/y swap anywhere changes the answer.
        // East of it is (6,3). Indices: 0 player, 1 npc "10", 2 npc "9", 3 heal,
        // 4 faced but another zone, 5 own tile (loses to the faced tier).
        let entities = [
            wire("player", 6, 3, 7, "1"),
            wire("npc", 6, 3, 7, "10"),
            wire("npc", 6, 3, 7, "9"),
            wire("heal", 6, 3, 7, "3"),
            wire("npc", 6, 3, 8, "2"),
            wire("npc", 5, 3, 7, "1"),
        ];
        assert_eq!(
            super::interact_candidates_core(5, 3, 2, 7, &entities),
            Ok(vec![2, 1, 3, 0])
        );
    }

    #[test]
    fn ctl9_3_falls_back_to_the_own_tile_and_excludes_behind() {
        // Facing North from (5,3): faced tile is (5,2). Own-tile NPC is index 1;
        // the entity behind at (5,4) is never a candidate.
        let entities = [wire("npc", 5, 4, 7, "1"), wire("npc", 5, 3, 7, "2")];
        assert_eq!(
            super::interact_candidates_core(5, 3, 0, 7, &entities),
            Ok(vec![1])
        );
        let only_behind = [wire("npc", 5, 4, 7, "1")];
        assert_eq!(
            super::interact_candidates_core(5, 3, 0, 7, &only_behind),
            Ok(Vec::new())
        );
    }

    #[test]
    fn ctl9_3_ids_compare_numerically_not_as_strings() {
        // As strings "10" < "100" < "2" < "9" < "99"; as numbers 2 < 9 < 10 < 99 < 100.
        let ids = ["100", "2", "99", "10", "9"];
        let entities: Vec<super::WireInteractEntity> =
            ids.iter().map(|id| wire("npc", 1, 0, 0, id)).collect();
        assert_eq!(
            super::interact_candidates_core(0, 0, 2, 0, &entities),
            Ok(vec![1, 4, 3, 2, 0])
        );
        // The full u64 range parses: u64::MAX sorts after 0.
        let wide = [
            wire("npc", 1, 0, 0, "18446744073709551615"),
            wire("npc", 1, 0, 0, "0"),
        ];
        assert_eq!(
            super::interact_candidates_core(0, 0, 2, 0, &wide),
            Ok(vec![1, 0])
        );
    }

    #[test]
    fn ctl9_3_facing_codes_map_to_north_south_east_west() {
        // Own tile (10,20); one NPC on each neighbour, input order N,S,E,W, so the
        // expected index for facing code c is exactly c.
        let entities = [
            wire("npc", 10, 19, 1, "1"),
            wire("npc", 10, 21, 1, "1"),
            wire("npc", 11, 20, 1, "1"),
            wire("npc", 9, 20, 1, "1"),
        ];
        for code in 0u8..=3 {
            assert_eq!(
                super::interact_candidates_core(10, 20, code, 1, &entities),
                Ok(vec![usize::from(code)]),
                "facing code {code}"
            );
        }
    }

    #[test]
    fn ctl9_3_empty_entity_list_is_ok_and_empty() {
        assert_eq!(
            super::interact_candidates_core(0, 0, 0, 0, &[]),
            Ok(Vec::new())
        );
    }

    #[test]
    fn ctl9_3_rejects_an_invalid_facing_code() {
        let entities = [wire("npc", 0, 1, 0, "1")];
        for code in [4u8, 5, 255] {
            assert!(
                super::interact_candidates_core(0, 0, code, 0, &entities).is_err(),
                "facing code {code} must be rejected, not clamped"
            );
            // Rejected even when there is nobody to interact with.
            assert!(
                super::interact_candidates_core(0, 0, code, 0, &[]).is_err(),
                "facing code {code} must be rejected on an empty list too"
            );
        }
        // Non-vacuity: the same call with a valid code succeeds.
        assert_eq!(
            super::interact_candidates_core(0, 0, 1, 0, &entities),
            Ok(vec![0])
        );
    }

    #[test]
    fn ctl9_3_rejects_an_unparseable_id() {
        for bad in [
            "abc",
            "-1",
            "",
            "1.5",
            "0x10",
            "18446744073709551616", // u64::MAX + 1
            // Surrounding whitespace is rejected, never trimmed/normalized.
            " 5",
            "5 ",
            "\t5",
            "5\n",
        ] {
            let entities = [wire("npc", 0, 1, 0, bad)];
            assert!(
                super::interact_candidates_core(0, 0, 1, 0, &entities).is_err(),
                "id {bad:?} must be rejected"
            );
        }
        // Non-vacuity: the same id without whitespace is accepted.
        let ok = [wire("npc", 0, 1, 0, "5")];
        assert_eq!(
            super::interact_candidates_core(0, 0, 1, 0, &ok),
            Ok(vec![0])
        );
    }

    #[test]
    fn ctl9_3_rejects_an_unknown_kind() {
        for bad in ["NPC", "Npc", "sign", "", "heal ", "players"] {
            let entities = [wire(bad, 0, 1, 0, "1")];
            assert!(
                super::interact_candidates_core(0, 0, 1, 0, &entities).is_err(),
                "kind {bad:?} must be rejected"
            );
        }
    }

    #[test]
    fn ctl9_3_one_invalid_entity_rejects_the_whole_call_even_if_it_is_not_a_candidate() {
        // A perfectly good candidate first, then an invalid entity that would never
        // be a candidate anyway (wrong zone, far away): still Err, never skipped.
        let good = || wire("npc", 0, 1, 0, "1");
        assert_eq!(
            super::interact_candidates_core(0, 0, 1, 0, &[good()]),
            Ok(vec![0]),
            "fixture: the good entity alone is a candidate"
        );
        let bad_id = [good(), wire("npc", 50, 50, 9, "not-a-number")];
        assert!(super::interact_candidates_core(0, 0, 1, 0, &bad_id).is_err());
        let bad_kind = [good(), wire("sign", 50, 50, 9, "2")];
        assert!(super::interact_candidates_core(0, 0, 1, 0, &bad_kind).is_err());
        // Invalid entity FIRST, good one after.
        let bad_first = [wire("npc", 50, 50, 9, "-3"), good()];
        assert!(super::interact_candidates_core(0, 0, 1, 0, &bad_first).is_err());
    }

    // EVOLUTION ELIGIBILITY marshaling core. The cross-language parity (TS port
    // == this export) is the fast-check suite evolutionModel.parity.test.ts; these
    // pin that the core DELEGATES to game-core over the real authored graph.
    fn sample_monster(level: u8, evs: [u16; 6]) -> super::EligibilityMonster {
        super::EligibilityMonster {
            species_id: 1,
            level: game_core::Level::new(level).expect("valid level"),
            essence: [30, 0, 5, 0, 0, 0, 0, 12],
            trust_favorable_count: 40,
            trust_unfavorable_count: 3,
            quality_time_ticks_total: 160,
            evs,
        }
    }

    #[test]
    fn eligibility_report_delegates_to_game_core_over_the_authored_graph() {
        let paths = game_core::load_evolution_paths().expect("evolution graph parses");
        let mut eligible_seen = 0usize;
        let mut ineligible_seen = 0usize;
        for level in [1u8, 16, 36, 100] {
            let m = sample_monster(level, [100, 100, 50, 0, 0, 0]);
            let report = super::eligibility_report(&m, &paths).expect("valid monster");
            let evs = game_core::EVs::new(100, 100, 50, 0, 0, 0).expect("valid EVs");
            assert_eq!(report.trust_tier, game_core::trust_tier_of(40, 3));
            assert_eq!(
                report.quality_time_tier,
                game_core::quality_time_tier_of(160)
            );
            assert_eq!(report.nutrition_pct, game_core::nutrition_pct_of(&evs));
            assert_eq!(report.satisfied.len(), paths.len());
            assert_eq!(report.unmet.len(), paths.len());
            for (i, sat) in report.satisfied.iter().enumerate() {
                assert_eq!(*sat, report.unmet[i].is_none(), "path {i}");
            }
            let expected: Vec<u32> = paths
                .iter()
                .enumerate()
                .filter(|(i, p)| p.from_species == 1 && report.satisfied[*i])
                .map(|(_, p)| p.edge_id)
                .collect();
            assert_eq!(report.eligible_edge_ids, expected, "level {level}");
            eligible_seen += report.eligible_edge_ids.len();
            ineligible_seen += report.unmet.iter().filter(|u| u.is_some()).count();
        }
        // Non-vacuity: the sweep must hit both verdicts on the real graph.
        assert!(eligible_seen > 0, "no path was ever eligible");
        assert!(ineligible_seen > 0, "no path was ever ineligible");
    }

    #[test]
    fn eligibility_report_rejects_evs_over_the_total_cap() {
        let m = sample_monster(10, [252, 252, 252, 0, 0, 0]);
        assert!(super::eligibility_report(&m, &[]).is_err());
    }

    // -------------------------------------------------------------------------
    // zone_map(zone_id) dispatches on zone_id (not always zone_0)
    //
    // Testing strategy: rather than deserializing JsValue (TileMap has no
    // Deserialize), we test the underlying game_core dispatch layer directly —
    // `zone_map()` is a thin marshal wrapper, so the contract is that it delegates
    // to `game_core::zone_0()` for zone 0 (verifiable via the public zone_id field)
    // and returns Err for unknown zones (verifiable via Result::is_err()).
    // -------------------------------------------------------------------------

    #[test]
    fn zone_map_0_returns_ok() {
        // Criterion C6a prerequisite: zone_map(0) must not return an error for the
        // known zone. Kills: an impl that erroneously returns Err for zone 0.
        let result = super::zone_map(0);
        assert!(
            result.is_ok(),
            "zone_map(0) must return Ok for the known zone 0"
        );
    }

    #[test]
    fn zone_map_0_zone_id_matches_zone_0() {
        // zone_map(0) SHALL return a map whose zone_id is 0.
        //
        // We verify the dispatch contract at the game_core level: the map that
        // zone_map(0) must produce is game_core::zone_0(), which has zone_id == 0.
        // The wasm wrapper serializes it; this test confirms the source has zone_id 0.
        //
        // Wrong impl killed: `zone_map(_zone_id)` returning zone_0() for zone_id=1
        // (tested by zone_map_999_returns_error which fails on the always-Ok path).
        let zone_0_map = game_core::zone_0();
        assert_eq!(
            zone_0_map.zone_id, 0,
            "game_core::zone_0() must have zone_id == 0 (the source for zone_map(0))"
        );
        // The Ok result of zone_map(0) must serialize the same zone_id=0 map.
        // Since TileMap has no Deserialize, we verify by checking the source:
        // zone_map(0) must return Ok (above test) and zone_0() has zone_id=0 (here).
        // Together they pin the dispatch: zone_map(0) == Ok(serialize(zone_0())).
        assert!(
            super::zone_map(0).is_ok(),
            "zone_map(0) must succeed for zone 0 (zone_id=0 confirmed above)"
        );
    }

    #[test]
    fn zone_map_999_returns_error() {
        // zone_map(999) (unknown zone) SHALL return a JS Error,
        // not a valid map.
        //
        // Wrong impl killed: any impl that returns Ok for unknown zone ids — this
        // assert!(result.is_err()) will fail loudly.
        let result = super::zone_map(999);
        assert!(
            result.is_err(),
            "zone_map(999) must return Err for an unknown zone id, but returned Ok"
        );
    }

    // -------------------------------------------------------------------------
    // client-wasm LazyLock content cache
    //
    // The client-wasm caches zone maps in a static LazyLock
    // and caches the active-zone TileMap in a thread_local RefCell<Option<TileMap>>.
    //
    // Testing strategy: expose minimal #[cfg(test)] seams rather than making
    // the statics pub. This follows the existing pattern in this file where
    // game_core sub-functions are tested through thin shims.
    // -------------------------------------------------------------------------

    /// (client-wasm zone map cache transparency):
    /// The client-wasm cached zone maps match game_core::load_zone_maps().
    ///
    /// Calls `super::cached_zone_maps_for_test()` — a #[cfg(test)] helper
    /// to give tests access to the LazyLock contents without making the static
    /// pub.
    ///
    /// Wrong impl killed: a client-wasm LazyLock populated from a stale/wrong
    /// RON snapshot, or one that returns empty even after initialization.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn wasm_cached_zone_maps_matches_load() {
        let cached = super::cached_zone_maps_for_test();
        let loaded = game_core::load_zone_maps().expect("game_core::load_zone_maps must succeed");

        assert_eq!(
            cached.len(),
            loaded.len(),
            "client-wasm cached zone maps has {} entries but load_zone_maps() returned {}",
            cached.len(),
            loaded.len()
        );
        // Compare the zone_id for each entry — ZoneMapDef has no PartialEq, use field check.
        for (c, l) in cached.iter().zip(loaded.iter()) {
            assert_eq!(
                c.zone_id, l.zone_id,
                "client-wasm cached zone {} but loaded zone {}",
                c.zone_id, l.zone_id
            );
            assert_eq!(
                c.rows.len(),
                l.rows.len(),
                "zone {} cached {} tile rows but loaded {} tile rows",
                c.zone_id,
                c.rows.len(),
                l.rows.len()
            );
        }
    }

    /// (set_active_zone invalidates TileMap cache):
    /// After calling set_active_zone(0), the ACTIVE_TILE_MAP thread_local
    /// must be None (the old cached TileMap is discarded so the next access
    /// loads the correct zone's map rather than a stale one from a prior zone).
    ///
    /// Calls `super::active_tile_map_is_cached_for_test()` — a #[cfg(test)]
    /// helper.
    ///
    /// Wrong impl killed: an impl of set_active_zone that updates ACTIVE_ZONE_ID
    /// but neglects to clear the ACTIVE_TILE_MAP thread_local, causing movement
    /// prediction to silently use a stale zone map after a zone transition.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn wasm_set_active_zone_invalidates_tile_map_cache() {
        // Pre-populate the cache so the invalidation has something to clear.
        // Without this, the test would pass even if set_active_zone never touched
        // the thread_local (the cache might already be None from test init).
        super::seed_active_tile_map_for_test();
        assert!(
            super::active_tile_map_is_cached_for_test(),
            "seed_active_tile_map_for_test() must leave ACTIVE_TILE_MAP in Some state"
        );

        // After set_active_zone, the thread_local TileMap cache must be None.
        // We call set_active_zone(0) unconditionally — even if the zone id
        // doesn't change, a zone-switch call must invalidate the cached map.
        super::set_active_zone(0);
        let is_cached = super::active_tile_map_is_cached_for_test();
        assert!(
            !is_cached,
            "ACTIVE_TILE_MAP must be None after set_active_zone() is called; \
             found Some(...) — the cache was not invalidated on zone switch, \
             which would cause movement prediction to use the wrong zone's tile map"
        );
    }

    // WAP1.4: the zone_map payload DTO. Expected values are hand-typed from the
    // spec class table (Floor '.' walk · Wall '#' · TallGrass '~' walk+grass ·
    // Path '=' walk · Sand ':' walk · ShallowWater 'w' walk · DeepWater 'W' · Rock '^' ·
    // Tree 'T' · Bush '*'), never derived from the implementation.

    fn heal(
        location_id: u32,
        zone_id: u32,
        tile_x: i32,
        tile_y: i32,
    ) -> game_core::HealLocationDef {
        game_core::HealLocationDef {
            location_id,
            zone_id,
            tile_x,
            tile_y,
            cost_item_id: None,
            cost_qty: 0,
            cooldown_ms: 0,
            cost_currency: 0,
        }
    }

    fn heal_landmark(x: i32, y: i32) -> super::Landmark {
        super::Landmark {
            kind: super::LandmarkKind::Heal,
            x,
            y,
        }
    }

    /// WAP1.4: on a non-square map holding all ten class glyphs, the payload's
    /// `terrain` is each tile's class in row-major order, parallel to `walkable`
    /// and `grass`, and every existing field keeps its value.
    /// Kills: a column-major walk (x outer), a terrain list re-derived from
    /// walkable/grass (cannot tell water from rock), `filter_map` dropping tiles, a
    /// width/height swap, and an empty or defaulted `warps`/`landmarks`.
    #[test]
    fn build_zone_map_payload_lists_every_tile_class_row_major_wap1_4() {
        use game_core::TileKind as K;
        let map = game_core::TileMap::from_rows(3, &[".#~=:", "wW^T*"])
            .expect("all ten class glyphs build a 5x2 map");
        let p = super::build_zone_map_payload(&map, &[]).expect("payload builds");
        assert_eq!(p.zone_id, 3);
        assert_eq!(p.width, 5);
        assert_eq!(p.height, 2);
        assert_eq!(
            p.terrain,
            vec![
                K::Floor,
                K::Wall,
                K::TallGrass,
                K::Path,
                K::Sand,
                K::ShallowWater,
                K::DeepWater,
                K::Rock,
                K::Tree,
                K::Bush,
            ]
        );
        assert_eq!(
            p.walkable,
            vec![true, false, true, true, true, true, false, false, false, false]
        );
        assert_eq!(
            p.grass,
            vec![false, false, true, false, false, false, false, false, false, false]
        );
        assert!(p.warps.is_empty(), "from_rows maps carry no warps");
        assert!(p.landmarks.is_empty(), "no heal rows were given");
    }

    /// WAP1.4: `landmarks` holds one heal landmark per heal row OF THIS ZONE, in
    /// registry order, with `x = tile_x`, `y = tile_y`.
    /// Kills: no zone filter (zone 1/2 rows leak in), an x/y swap (every fixture
    /// has tile_x != tile_y), sorting by coordinate (registry order is
    /// descending), keeping only the first row, and a hard-coded zone 0.
    #[test]
    fn build_zone_map_payload_keeps_only_this_zones_heals_in_registry_order_wap1_4() {
        let heals = [
            heal(10, 0, 7, 2),
            heal(11, 1, 1, 5),
            heal(12, 2, 3, 4),
            heal(13, 0, 2, 6),
        ];
        let zone0 = game_core::TileMap::from_rows(0, &["...."]).expect("zone-0 fixture");
        let p0 = super::build_zone_map_payload(&zone0, &heals).expect("payload builds");
        assert_eq!(p0.landmarks, vec![heal_landmark(7, 2), heal_landmark(2, 6)]);

        let zone1 = game_core::TileMap::from_rows(1, &["...."]).expect("zone-1 fixture");
        let p1 = super::build_zone_map_payload(&zone1, &heals).expect("payload builds");
        assert_eq!(p1.landmarks, vec![heal_landmark(1, 5)]);
    }

    /// WAP1.4: the real `zone_map_payload(0)` keeps every existing field's value
    /// (zone_id, width, height, warps = `map_for(0, …)`'s), carries in-bounds heal
    /// landmarks from the compiled heal registry, and its `terrain` agrees tile by
    /// tile with game-core's `terrain_at` (as do `walkable` / `grass`).
    /// Kills: a payload built from a different map than the rule's, dropped warps,
    /// a landmarks list not sourced from the heal registry, and a terrain list out
    /// of step with the map.
    #[test]
    fn zone_map_payload_for_zone_0_matches_the_rules_map_wap1_4() {
        let maps = game_core::load_zone_maps().expect("zone maps load");
        let map = game_core::map_for(0, &maps).expect("zone 0 has a map");
        let p = super::zone_map_payload(0).expect("zone 0 payload builds");
        assert_eq!(p.zone_id, map.zone_id);
        assert_eq!(p.width, map.width);
        assert_eq!(p.height, map.height);
        assert!(!map.warps.is_empty(), "non-vacuity: zone 0 ships warps");
        assert_eq!(p.warps, map.warps);

        let heals = game_core::load_heal_locations().expect("heal locations load");
        let expected: Vec<super::Landmark> = heals
            .iter()
            .filter(|h| h.zone_id == 0)
            .map(|h| heal_landmark(h.tile_x, h.tile_y))
            .collect();
        assert!(
            !p.landmarks.is_empty(),
            "non-vacuity: zone 0 ships a heal location"
        );
        assert_eq!(p.landmarks, expected);
        for l in &p.landmarks {
            assert_eq!(l.kind, super::LandmarkKind::Heal);
            assert!((0..p.width).contains(&l.x), "landmark x {} in bounds", l.x);
            assert!((0..p.height).contains(&l.y), "landmark y {} in bounds", l.y);
        }

        let tiles = (p.width * p.height) as usize;
        assert_eq!(p.walkable.len(), tiles);
        assert_eq!(p.grass.len(), tiles);
        assert_eq!(p.terrain.len(), p.walkable.len());
        for y in 0..p.height {
            for x in 0..p.width {
                let idx = (y * p.width + x) as usize;
                let t = game_core::TilePos { x, y };
                assert_eq!(
                    p.terrain[idx],
                    map.terrain_at(t).expect("in-bounds tile has a class"),
                    "terrain at ({x},{y})"
                );
                assert_eq!(p.walkable[idx], map.is_walkable(t), "walkable at ({x},{y})");
                assert_eq!(p.grass[idx], map.is_grass(t), "grass at ({x},{y})");
            }
        }

        assert!(
            super::zone_map_payload(999).is_err(),
            "an unknown zone is an error, never a fallback map"
        );
    }

    /// The predictor wades onto zone 0's pond: a step or a jump East from (3,12)
    /// lands on (4,12), a step on along the water moves, and it agrees with
    /// game-core; a step into the wall north of (1,1) still bumps.
    /// kills: a client predictor that blocks shallow water while the server walks it;
    /// a predictor that walks through walls.
    #[test]
    fn predict_move_wades_onto_zone_0_shallow_water_wr261204u_1() {
        assert_eq!(
            super::predict_move(3, 12, 2, 0, 0, 0, 2, 1000).unwrap(),
            vec![4, 12, 2, 1]
        );
        assert_eq!(
            super::predict_move(3, 12, 2, 0, 0, 0, 2, 1000).unwrap(),
            game_core::apply_move_coded(3, 12, 2, 0, 0, 0, 2, 1000)
                .unwrap()
                .to_vec()
        );
        assert_eq!(
            super::predict_move(3, 12, 2, 0, 0, 1, 0, 1000).unwrap(),
            vec![4, 12, 2, 2],
            "a jump East from (3,12) lands on the water"
        );
        assert_eq!(
            super::predict_move(4, 12, 2, 0, 0, 0, 2, 1000).unwrap(),
            vec![5, 12, 2, 1],
            "a step East along the water moves"
        );
        assert_eq!(
            super::predict_move(1, 1, 0, 0, 0, 0, 0, 1000).unwrap(),
            vec![1, 1, 0, 0],
            "control: a step North into the wall bumps"
        );
    }

    /// In zone 1's shipped payload every tile's `walkable` flag is the hand-typed
    /// class table's (shallow water walks, deep water does not), and the zone holds
    /// both waters.
    /// kills: a payload walkable layer that blocks shallow water or opens deep water.
    #[test]
    fn zone_map_payload_marks_shallow_water_walkable_and_deep_water_not_wr261204u_1() {
        use game_core::TileKind as K;
        fn walks(k: K) -> bool {
            match k {
                K::Floor | K::TallGrass | K::Path | K::Sand | K::ShallowWater => true,
                K::Wall | K::DeepWater | K::Rock | K::Tree | K::Bush => false,
            }
        }
        let p = super::zone_map_payload(1).expect("zone 1 payload builds");
        assert_eq!(p.terrain.len(), p.walkable.len());
        assert!(
            p.terrain.contains(&K::ShallowWater),
            "zone 1 holds shallow water"
        );
        assert!(p.terrain.contains(&K::DeepWater), "zone 1 holds deep water");
        for (i, (k, w)) in p.terrain.iter().zip(&p.walkable).enumerate() {
            assert_eq!(*w, walks(*k), "tile {i} ({k:?})");
        }
    }

    fn owned(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| (*s).to_owned()).collect()
    }

    /// A string made of the code point `lead` followed by "x".
    fn text_led_by(lead: u32) -> String {
        let c = char::from_u32(lead).expect("a scalar value");
        format!("{c}x")
    }

    /// The board's window through the wasm export is game-core's K, which is 100.
    /// kills: a literal in the shell not sourced from game-core; K = 99 or 101.
    #[test]
    fn leaderboard_top_k_equals_game_core_and_100_rb156_2() {
        assert_eq!(
            super::leaderboard_top_k(),
            game_core::LEADERBOARD_TOP_K as u32
        );
        assert_eq!(std::hint::black_box(super::leaderboard_top_k()), 100);
    }

    /// Higher ratings come first.
    /// kills: rating ascending; the input order returned unsorted.
    #[test]
    fn ladder_sorted_orders_rating_descending_rb156_2() {
        assert_eq!(
            super::ladder_sorted(
                vec![10, 30, 20],
                owned(&["a", "a", "a"]),
                owned(&["x", "y", "z"])
            ),
            vec![1, 2, 0]
        );
    }

    /// At one rating, "zz" (0x007A) ranks first, then a name led by U+1D400 (surrogate pair from
    /// 0xD835), then one led by U+FF21 (0xFF21), which byte and code-point order put before the
    /// U+1D400 name. Identities are chosen so neither identity order gives the expected one.
    /// kills: names compared as Rust strings (bytes) or by chars; the identity standing in for
    /// the name, ascending or descending; the input order leaking through.
    #[test]
    fn ladder_sorted_orders_names_by_utf16_code_units_rb156_2() {
        let names = vec![text_led_by(0xFF21), "zz".to_owned(), text_led_by(0x1D400)];
        assert_eq!(
            super::ladder_sorted(vec![900, 900, 900], names, owned(&["a", "m", "z"])),
            vec![1, 2, 0]
        );
    }

    /// At equal rating and name, identity strings compare by UTF-16 code units (JavaScript's
    /// `<`): plain hex ids first in their own order, then an id led by U+1D400, then one led by
    /// U+FF21.
    /// kills: identities compared as Rust strings (bytes) or by chars; identity descending; no
    /// identity tie-break.
    #[test]
    fn ladder_sorted_orders_identities_by_utf16_code_units_rb156_2() {
        let ids = vec![
            text_led_by(0xFF21),
            "00ab".to_owned(),
            text_led_by(0x1D400),
            "00aa".to_owned(),
        ];
        assert_eq!(
            super::ladder_sorted(vec![5, 5, 5, 5], owned(&["n", "n", "n", "n"]), ids),
            vec![3, 1, 2, 0]
        );
    }

    /// Rows equal in rating, name and identity keep their input order, alone and interleaved
    /// with higher-rated rows (40 rows, so a sort that is not stable has room to reorder).
    /// kills: an unstable sort; equal rows reversed.
    #[test]
    fn ladder_sorted_keeps_input_order_for_equal_rows_rb156_2() {
        assert_eq!(
            super::ladder_sorted(
                vec![1, 1, 1],
                owned(&["n", "n", "n"]),
                owned(&["id", "id", "id"])
            ),
            vec![0, 1, 2]
        );
        let n: u32 = 40;
        let ratings: Vec<i32> = (0..n).map(|i| if i % 2 == 1 { 7 } else { 3 }).collect();
        let names = vec!["n".to_owned(); 40];
        let ids = vec!["id".to_owned(); 40];
        let want: Vec<u32> = (0..n)
            .filter(|i| i % 2 == 1)
            .chain((0..n).filter(|i| i % 2 == 0))
            .collect();
        assert_eq!(super::ladder_sorted(ratings, names, ids), want);
    }

    /// No rows rank to no indices.
    /// kills: a panic or a placeholder index on empty input.
    #[test]
    fn ladder_sorted_of_no_rows_is_empty_rb156_2() {
        assert_eq!(
            super::ladder_sorted(vec![], vec![], vec![]),
            Vec::<u32>::new()
        );
    }

    /// Mismatched lengths rank only the rows all three inputs have, and never panic.
    /// kills: indexing past the shortest input (a panic); ranking by the ratings' length; an
    /// out-of-range index in the result.
    #[test]
    fn ladder_sorted_ranks_only_rows_all_three_inputs_have_rb156_2() {
        assert_eq!(
            super::ladder_sorted(vec![1, 2, 3], owned(&["a", "a"]), owned(&["x", "y", "z"])),
            vec![1, 0],
            "3 ratings, 2 names, 3 identities"
        );
        assert_eq!(
            super::ladder_sorted(vec![1, 2, 3], owned(&["a", "a", "a"]), owned(&["x"])),
            vec![0],
            "one identity"
        );
        assert_eq!(
            super::ladder_sorted(vec![], owned(&["a", "a"]), owned(&["x", "y"])),
            Vec::<u32>::new(),
            "no ratings"
        );
        assert_eq!(
            super::ladder_sorted(vec![4, 9], owned(&["a", "a", "a"]), owned(&["x", "y", "z"])),
            vec![1, 0],
            "2 ratings, 3 names, 3 identities"
        );
    }

    /// The i32 extremes order correctly through the export.
    /// kills: a rating compare by i32 subtraction (overflow).
    #[test]
    fn ladder_sorted_orders_the_i32_extremes_rb156_2() {
        assert_eq!(
            super::ladder_sorted(
                vec![i32::MIN, -1, i32::MAX, 1],
                owned(&["a", "a", "a", "a"]),
                owned(&["w", "x", "y", "z"])
            ),
            vec![2, 3, 1, 0]
        );
    }

    /// 150 rows give all 150 indices, in ladder order: the export is not cut at K.
    /// kills: the export truncating to K = 100; dropped or duplicated indices.
    #[test]
    fn ladder_sorted_returns_every_row_not_cut_at_k_rb156_2() {
        let n: u32 = 150;
        let ratings: Vec<i32> = (0..150).collect();
        let names = vec!["n".to_owned(); 150];
        let ids: Vec<String> = (0..n).map(|i| format!("{i:04}")).collect();
        let got = super::ladder_sorted(ratings, names, ids);
        assert_eq!(got.len(), 150);
        assert_eq!(got, (0..n).rev().collect::<Vec<u32>>());
    }

    fn character_at(x: i32, y: i32, facing: game_core::Direction) -> game_core::CharacterState {
        game_core::CharacterState {
            pos: game_core::TilePos { x, y },
            facing,
            action: game_core::ActionState::Idle,
            move_started_at: game_core::Millis(0),
        }
    }

    fn encounter_hint(left: u32, grace: u8) -> Option<game_core::EncounterHint> {
        Some(game_core::EncounterHint { left, grace })
    }

    const STEP_EAST: game_core::MoveInput = game_core::MoveInput::Step(game_core::Direction::East);

    /// The encounter horizon accessor is game-core's constant, 3.
    #[test]
    fn encounter_horizon_is_game_cores_3_wr261204_m1() {
        assert_eq!(
            i64::from(super::encounter_horizon()),
            i64::from(game_core::ENCOUNTER_HORIZON)
        );
        assert_eq!(
            i64::from(std::hint::black_box(super::encounter_horizon())),
            3
        );
    }

    /// Zone 0: one step East from the floor at (17,9) onto the grass at (18,9) with
    /// C(200) = 14,624 left and no grace fires on that step at lead 5.
    #[test]
    fn predicted_stop_of_fires_on_the_shipped_grass_step_wr261204_m1() {
        assert_eq!(
            super::predicted_stop_of(
                &character_at(17, 9, game_core::Direction::East),
                0,
                encounter_hint(14_624, 0),
                &[STEP_EAST],
                5
            ),
            Ok(Some(game_core::PredictedStop {
                input_index: 0,
                zone_id: 0,
                tile: game_core::TilePos { x: 18, y: 9 },
            }))
        );
    }

    /// One unit more than C(200) left carries the fire to the second grass step.
    #[test]
    fn predicted_stop_of_fires_on_the_second_shipped_grass_step_wr261204_m1() {
        let row = character_at(17, 9, game_core::Direction::East);
        assert_eq!(
            super::predicted_stop_of(&row, 0, encounter_hint(14_625, 0), &[STEP_EAST], 5),
            Ok(None)
        );
        assert_eq!(
            super::predicted_stop_of(
                &row,
                0,
                encounter_hint(14_625, 0),
                &[STEP_EAST, STEP_EAST],
                5
            ),
            Ok(Some(game_core::PredictedStop {
                input_index: 1,
                zone_id: 0,
                tile: game_core::TilePos { x: 19, y: 9 },
            }))
        );
    }

    /// Lead 9 is in no band of zone 0: no stop.
    #[test]
    fn predicted_stop_of_gives_none_for_a_lead_in_no_band_wr261204_m1() {
        let row = character_at(17, 9, game_core::Direction::East);
        assert_eq!(
            super::predicted_stop_of(&row, 0, encounter_hint(14_624, 0), &[STEP_EAST], 9),
            Ok(None)
        );
    }

    /// An unknown zone gives no stop, owes none and bounds nothing, all without an error.
    #[test]
    fn the_cores_answer_nothing_in_an_unknown_zone_wr261204_m4() {
        let row = character_at(17, 9, game_core::Direction::East);
        assert_eq!(
            super::predicted_stop_of(&row, 999, encounter_hint(0, 0), &[STEP_EAST], 5),
            Ok(None)
        );
        let on_grass = character_at(18, 9, game_core::Direction::East);
        assert_eq!(
            super::stop_owed_of(&on_grass, 999, encounter_hint(0, 0), 5),
            Ok(false)
        );
        assert_eq!(
            super::stop_bound_of(&row, 999, encounter_hint(0, 0), 5),
            Ok(None)
        );
    }

    /// A step onto zone 0's warp at (1,5) ends the fold: the walk after it, which fires
    /// from zone 1's arrival tile (1,5) on the grass at (2,2), gives no stop.
    #[test]
    fn predicted_stop_of_ends_at_the_shipped_warp_wr261204_m5() {
        use game_core::Direction::{East, North, South};
        use game_core::MoveInput::Step;
        let after_warp = [Step(North), Step(North), Step(North), Step(East)];
        assert_eq!(
            super::predicted_stop_of(
                &character_at(1, 5, South),
                1,
                encounter_hint(0, 0),
                &after_warp,
                5
            ),
            Ok(Some(game_core::PredictedStop {
                input_index: 3,
                zone_id: 1,
                tile: game_core::TilePos { x: 2, y: 2 },
            }))
        );
        let mut walk = vec![Step(South)];
        walk.extend(after_warp);
        assert_eq!(
            super::predicted_stop_of(
                &character_at(1, 4, South),
                0,
                encounter_hint(0, 0),
                &walk,
                5
            ),
            Ok(None)
        );
    }

    /// A row on zone 0's grass at (18,9), entered from the floor at (17,9), with nothing
    /// left and no grace is owed its stop; the row on the floor is not.
    #[test]
    fn stop_owed_of_on_the_shipped_grass_tile_wr261204_m4() {
        let east = game_core::Direction::East;
        assert_eq!(
            super::stop_owed_of(&character_at(18, 9, east), 0, encounter_hint(0, 0), 5),
            Ok(true)
        );
        assert_eq!(
            super::stop_owed_of(&character_at(17, 9, east), 0, encounter_hint(0, 0), 5),
            Ok(false)
        );
    }

    /// The bound is the owed row's own tile, or the grass tile ahead when the implied
    /// step fires there, and nothing when it does not.
    #[test]
    fn stop_bound_of_on_the_shipped_row_wr261204_m4() {
        let east = game_core::Direction::East;
        let grass = game_core::TilePos { x: 18, y: 9 };
        assert_eq!(
            super::stop_bound_of(&character_at(18, 9, east), 0, encounter_hint(0, 0), 5),
            Ok(Some(grass))
        );
        assert_eq!(
            super::stop_bound_of(&character_at(17, 9, east), 0, encounter_hint(14_624, 0), 5),
            Ok(Some(grass))
        );
        assert_eq!(
            super::stop_bound_of(&character_at(17, 9, east), 0, encounter_hint(14_625, 0), 5),
            Ok(None)
        );
    }
}
