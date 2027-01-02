//! `content_tests` — gating tests for the `sync_content_inner` seam.
//!
//! Declared from `content.rs` as:
//!   `#[cfg(test)] #[path = "content_tests.rs"] mod content_tests;`
//! so `super` resolves to the `content` module.
//!
//! Pattern: these tests call the pure-seam helpers exposed by the implementation
//! and verify concrete state changes. No SpacetimeDB live context is used.

use crate::schema::{Monster, SpeciesRow};
use game_core::NatureKind;
use spacetimedb::Identity;

// ---------------------------------------------------------------------------
// Shared fixture helpers (mirrors evolution_tests.rs patterns)
// ---------------------------------------------------------------------------

fn owner_id() -> Identity {
    Identity::from_byte_array([42u8; 32])
}

/// A minimal SpeciesRow for seeding tests.
fn make_species_row(id: u32, base_hp: u16, base_other: u16) -> SpeciesRow {
    SpeciesRow {
        id,
        name: format!("TestSpecies{id}"),
        base_hp,
        base_attack: base_other,
        base_defense: base_other,
        base_speed: base_other,
        base_sp_attack: base_other,
        base_sp_defense: base_other,
        affinity: game_core::Affinity::Fire,
        learnable_skill_ids: vec![],
        ability: None,
        tier: 0,
    }
}

/// A Monster row with known stale stats (derived from old base_hp=45 at level=20).
/// After a content change bumping base_hp to 100, stat_hp must be recomputed.
fn make_stale_monster(monster_id: u64, owner: Identity, species_id: u32) -> Monster {
    Monster {
        monster_id,
        owner_identity: owner,
        species_id,
        nickname: String::new(),
        level: 20,
        xp: 8000,
        iv_hp: 15,
        iv_attack: 15,
        iv_defense: 15,
        iv_speed: 15,
        iv_sp_attack: 15,
        iv_sp_defense: 15,
        nature_kind: NatureKind::Hardy,
        ev_hp: 0,
        ev_attack: 0,
        ev_defense: 0,
        ev_speed: 0,
        ev_sp_attack: 0,
        ev_sp_defense: 0,
        // Stale stats: computed from OLD base_hp=45 at level 20 with IVs=15, EVs=0, Hardy.
        // Formula: HP = floor((2*45 + 15) * 20 / 100) + 20 + 10 = 51.
        stat_hp: 51,
        stat_attack: 56,
        stat_defense: 56,
        stat_speed: 72,
        stat_sp_attack: 72,
        stat_sp_defense: 52,
        current_hp: 50,
        party_slot: 0,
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

// ---------------------------------------------------------------------------
// Monster re-derive pass
//
// Criterion: after sync_content_inner with a stale version, monster rows get
// updated stat_hp (re-derived from new base stats).
//
// Because sync_content_inner operates on a live DB context (not unit-testable
// here), we test the pure-seam sub-function `recompute_monster_derived_fields`:
//
//   pub(crate) fn recompute_monster_derived_fields(
//       monster: &mut Monster,
//       species: &SpeciesRow,
//   )
//
// This seam updates monster.stat_hp (and other stats) in place.
// ---------------------------------------------------------------------------

/// After recompute_monster_derived_fields with new species (higher base_hp),
/// the monster's stat_hp must be updated.
///
/// Fixture: species 1 OLD base_hp=45 → monster has stale stat_hp=51.
///          species 1 NEW base_hp=100 → stat_hp must be > 51 after recompute.
///
/// KILLS: an impl that skips re-derivation or only updates the version stamp
///        without touching existing monster rows.
#[test]
fn recompute_monster_derived_fields_updates_stat_hp() {
    let owner = owner_id();

    // Stale monster: stat_hp computed from old base_hp=45.
    let mut monster = make_stale_monster(1, owner, 1);
    let old_stat_hp = monster.stat_hp;
    assert_eq!(
        old_stat_hp, 51,
        "fixture sanity: stale stat_hp must be 51 (base_hp=45, lv=20, IVs=15)"
    );

    // NEW species: same id, but base_hp bumped to 100.
    let new_species = make_species_row(1, 100, 49);

    // Call the re-derive seam.
    super::recompute_monster_derived_fields(&mut monster, &new_species);

    // stat_hp must be recomputed from new base_hp=100 at level=20, IVs=15, EVs=0, Hardy.
    // Formula: HP = floor((2*100 + 15) * 20 / 100) + 20 + 10 = floor(215*20/100) + 30 = 43 + 30 = 73.
    // Either way, it must be > 51 (the old value from base_hp=45).
    assert!(
        monster.stat_hp > old_stat_hp,
        "TEETH(12.5b-3): stat_hp must be recomputed from the new species base_hp=100; \
         old stat_hp={}, new stat_hp={}. \
         Kills: impl that does not call derive_stats when re-seeding content.",
        old_stat_hp,
        monster.stat_hp
    );
}

/// After recompute_monster_derived_fields, current_hp is clamped to new stat_hp
/// if it was larger (prevents current_hp > max_hp invariant violation).
///
/// Fixture: monster at current_hp=51, new stat_hp after recompute = 40
///          (rare case where base_hp is *reduced* in a content revision).
///
/// KILLS: an impl that does not clamp current_hp, leaving the monster at
///        current_hp=51 > stat_hp=40 — an illegal state the battle engine would reject.
#[test]
fn recompute_monster_derived_fields_clamps_current_hp() {
    let owner = owner_id();

    // Monster at level 5, IVs all 0, EVs all 0, Hardy — low level to get low derived HP.
    let mut monster = Monster {
        monster_id: 2,
        owner_identity: owner,
        species_id: 1,
        nickname: String::new(),
        level: 5,
        xp: 0,
        iv_hp: 0,
        iv_attack: 0,
        iv_defense: 0,
        iv_speed: 0,
        iv_sp_attack: 0,
        iv_sp_defense: 0,
        nature_kind: NatureKind::Hardy,
        ev_hp: 0,
        ev_attack: 0,
        ev_defense: 0,
        ev_speed: 0,
        ev_sp_attack: 0,
        ev_sp_defense: 0,
        // Stale: computed from OLD high base_hp=200. At L5, IVs=0, EVs=0, Hardy:
        // HP = floor((2*200 + 0) * 5 / 100) + 5 + 10 = floor(2000/100) + 15 = 20 + 15 = 35.
        stat_hp: 35,
        stat_attack: 20,
        stat_defense: 20,
        stat_speed: 20,
        stat_sp_attack: 20,
        stat_sp_defense: 20,
        current_hp: 35, // at full HP
        party_slot: 0,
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
    };

    // NEW species: base_hp drastically REDUCED to 10.
    // New stat_hp at L5, IVs=0, EVs=0, Hardy:
    // HP = floor((2*10 + 0) * 5 / 100) + 5 + 10 = floor(100/100) + 15 = 1 + 15 = 16.
    let new_species = make_species_row(1, 10, 10);

    super::recompute_monster_derived_fields(&mut monster, &new_species);

    assert!(
        monster.current_hp <= monster.stat_hp,
        "TEETH(12.5b-3 clamp): current_hp ({}) must be <= new stat_hp ({}) after recompute; \
         an unclamped current_hp violates the HP invariant and would break the battle engine. \
         Kills: impl that updates stat_hp but forgets to clamp current_hp.",
        monster.current_hp,
        monster.stat_hp
    );
}

// ===========================================================================
// content lifecycle completion.
//
// WHEN a zone is removed from the zone RON, sync_content must
//   delete its zone_def row AND no movement_tick_schedule row for that zone
//   remains after the sync.
// the zero-owner-identity Err path in `sync_content` (lib.rs)
//   must prescribe the ONLY working remedy (`spacetime publish --delete-data`)
//   and must NOT keep the impossible "re-publish to register" prescription
//   (init only runs at DB creation; a plain re-publish never re-registers).
//
// ===========================================================================

/// Minimal loaded-zone fixture (shape of what `load_zones()` yields).
fn m13_5c_zone(id: u32) -> game_core::ZoneDef {
    game_core::ZoneDef {
        id,
        name: format!("TestZone{id}"),
        width: 8,
        height: 8,
    }
}

/// A zone_id present in the DB (`existing`) but absent from the
/// loaded RON must be reported stale.
///
/// KILLS: the current implementation shape (upsert-only seeding loop) — with
/// no diff seam at all this module does not compile; a seam that returns
/// only additions (or always-empty) fails the assert_eq.
#[test]
fn m13_5c_stale_zone_def_ids_detects_removed_zone() {
    let existing: Vec<u32> = vec![1, 2, 3];
    let loaded = vec![m13_5c_zone(1), m13_5c_zone(3)]; // zone 2 removed from RON

    let stale = super::stale_zone_def_ids(&existing, &loaded);

    assert_eq!(
        stale,
        vec![2u32],
        "TEETH(13.5c-2): zone 2 exists in the DB but not in the loaded RON — \
         stale_zone_def_ids must return exactly [2]; an upsert-only sync \
         (no set-difference) never reports it and the dead zone_def row \
         survives forever"
    );
}

/// Identical sets (regardless of order) → nothing is stale.
///
/// KILLS: an order-sensitive diff (e.g. positional zip of the two lists) —
/// `loaded` is deliberately shuffled relative to `existing`, so a positional
/// comparison reports phantom staleness and deletes a LIVE zone.
#[test]
fn m13_5c_stale_zone_def_ids_identical_sets_yield_empty() {
    let existing: Vec<u32> = vec![1, 2, 3];
    let loaded = vec![m13_5c_zone(3), m13_5c_zone(1), m13_5c_zone(2)]; // shuffled

    let stale = super::stale_zone_def_ids(&existing, &loaded);

    assert!(
        stale.is_empty(),
        "TEETH(13.5c-2): identical id sets (order-independent) must yield an \
         empty stale list; got {stale:?} — a positional diff would delete a \
         live zone's row"
    );
}

/// Output is sorted ascending (deterministic reducer behavior —
/// HashSet iteration order must not leak into the delete sequence).
///
/// KILLS: an impl that collects the set difference straight out of a
/// HashSet iterator (nondeterministic order) or preserves `existing`'s
/// insertion order (9, 2, 7 here) without sorting.
#[test]
fn m13_5c_stale_zone_def_ids_output_sorted_ascending() {
    let existing: Vec<u32> = vec![9, 2, 7, 5];
    let loaded = vec![m13_5c_zone(7)]; // only zone 7 survives in RON

    let stale = super::stale_zone_def_ids(&existing, &loaded);

    assert_eq!(
        stale,
        vec![2u32, 5, 9],
        "TEETH(13.5c-2 determinism): stale ids must come back sorted \
         ascending [2, 5, 9]; unsorted output makes the delete sequence \
         (and any downstream logging/replay) nondeterministic"
    );
}

// ---------------------------------------------------------------------------
// plan_schedule_reconcile — pure extraction of ensure_zone_schedules'
// diff logic (lib.rs) so "no schedule row remains for a removed zone" is an
// honest behavioral test, not a structural one.
//
// Contract: `crate::plan_schedule_reconcile(zone_ids: &[u32], occupied: &[u32],
//   scheduled: &[(u64, u32)]) -> (Vec<u64>, Vec<u32>)`
// where `occupied` lists the zone of each player's character (repeats allowed)
// and `scheduled` is (schedule row id, zone_id) pairs; returns
// (schedule row ids to remove, zone ids to arm).
// ---------------------------------------------------------------------------

/// zone 2's zone_def was removed → its schedule row (id=11) must be
/// planned for removal, and applying the plan leaves NO schedule row
/// pointing at zone 2.
///
/// KILLS: an insert-only reconcile (to_remove always empty) — row (11, 2)
/// then survives the sync and fires `map_for` errors every tick forever.
#[test]
fn m13_5c_plan_schedule_reconcile_removes_row_for_deleted_zone() {
    // Post-sync surviving zones: 1 and 3 (zone 2's zone_def was deleted).
    let zone_ids: Vec<u32> = vec![1, 3];
    let scheduled: Vec<(u64, u32)> = vec![(10, 1), (11, 2), (12, 3)];

    // A player still stands in the removed zone: its row goes all the same.
    let (to_remove, to_add) = crate::plan_schedule_reconcile(&zone_ids, &[1, 2, 3], &scheduled);

    assert_eq!(
        to_remove,
        vec![11u64],
        "TEETH(13.5c-2): zone 2 is gone from zone_ids while schedule row 11 \
         targets it — to_remove must be exactly [11]; an insert-only \
         reconcile leaves the orphan ticking"
    );
    assert!(
        to_add.is_empty(),
        "no zone is missing a schedule row here; got to_add={to_add:?}"
    );

    // Derive the postcondition: after applying the plan, no schedule
    // row for zone 2 remains.
    let surviving: Vec<&(u64, u32)> = scheduled
        .iter()
        .filter(|(row_id, _)| !to_remove.contains(row_id))
        .collect();
    assert!(
        surviving.iter().all(|(_, zone_id)| *zone_id != 2),
        "TEETH(13.5c-2 postcondition): applying the plan must leave zero \
         schedule rows for removed zone 2; survivors: {surviving:?}"
    );
}

/// A zone that exists, holds a player's character and has no schedule row must
/// be planned for arming — once, however many players stand in it.
///
/// KILLS: a remove-only (or vacuous empty-plan) reconcile — a zone whose row was
/// lost would never tick again and its players could not move; a plan that
/// repeats the zone per player.
#[test]
fn m13_5c_plan_schedule_reconcile_adds_unscheduled_zone() {
    let zone_ids: Vec<u32> = vec![1, 2];
    let scheduled: Vec<(u64, u32)> = vec![(10, 1)]; // zone 2 has no row yet

    let (to_remove, to_add) = crate::plan_schedule_reconcile(&zone_ids, &[2, 1, 2], &scheduled);

    assert_eq!(
        to_add,
        vec![2u32],
        "TEETH(13.5c-2): zone 2 exists, is occupied and is unscheduled — to_add \
         must be exactly [2] or the zone never ticks"
    );
    assert!(
        to_remove.is_empty(),
        "no schedule row is orphaned here; got to_remove={to_remove:?}"
    );
}

/// idempotence: steady state (every zone scheduled exactly once,
/// no orphans) → both plan halves empty.
///
/// KILLS: a churn reconcile (delete-all + reinsert-all every sync) — that
/// would mint new schedule row ids and reset every zone's tick interval on
/// each sync_content call.
#[test]
fn m13_5c_plan_schedule_reconcile_steady_state_is_empty() {
    let zone_ids: Vec<u32> = vec![1, 2];
    let scheduled: Vec<(u64, u32)> = vec![(10, 1), (11, 2)];

    let (to_remove, to_add) = crate::plan_schedule_reconcile(&zone_ids, &[1, 2], &scheduled);

    assert!(
        to_remove.is_empty() && to_add.is_empty(),
        "TEETH(13.5c-2 idempotence): steady state must produce an empty plan; \
         got to_remove={to_remove:?}, to_add={to_add:?} — a non-empty plan \
         here means delete+reinsert churn on every sync"
    );
}

/// A zone nobody is in is never armed by the reconcile, and an occupied zone
/// that is not in zone_def is not armed either; several unscheduled occupied
/// zones come back ascending.
///
/// KILLS: arming every zone_def zone (an empty world would tick), arming from
/// `occupied` without the zone_def check (a tick that logs a map error every
/// step), an unsorted plan.
#[test]
fn sr10_plan_schedule_reconcile_arms_only_occupied_live_zones() {
    let zone_ids: Vec<u32> = vec![1, 2, 3, 4];

    let (to_remove, to_add) = crate::plan_schedule_reconcile(&zone_ids, &[4, 9, 2], &[]);

    assert_eq!(
        to_add,
        vec![2u32, 4],
        "only the occupied zones that exist are armed, ascending"
    );
    assert!(
        to_remove.is_empty(),
        "nothing is scheduled, nothing to remove"
    );

    let (to_remove, to_add) = crate::plan_schedule_reconcile(&zone_ids, &[], &[]);
    assert!(
        to_remove.is_empty() && to_add.is_empty(),
        "a world with no players plans no schedule at all; got {to_add:?}"
    );
}

/// A scheduled zone with nobody in it is left to its own tick: the reconcile
/// neither removes the row (the tick must first send the NPCs home) nor adds one.
///
/// KILLS: a reconcile that deletes every unoccupied zone's row.
#[test]
fn sr10_plan_schedule_reconcile_leaves_an_armed_empty_zone_to_its_tick() {
    let (to_remove, to_add) = crate::plan_schedule_reconcile(&[1, 2], &[1], &[(10, 1), (11, 2)]);
    assert!(
        to_remove.is_empty() && to_add.is_empty(),
        "zone 2 is armed and empty: its row stays; got to_remove={to_remove:?}, to_add={to_add:?}"
    );
}

// ---------------------------------------------------------------------------
// `plan_npc_sync` planner tests.
//
// EXPECTED CONTRACT:
//
//   pub(crate) enum NpcSyncAction {
//       Insert { npc: Npc, character: Character },
//       Update { entity_id: u64, npc: Npc, character: Character },
//       Remove { entity_id: u64, npc_id: String },
//       Repair { entity_id: u64, npc: Npc, character: Character },
//   }
//   pub(crate) type NpcSyncPlan = Vec<NpcSyncAction>;
//   pub(crate) fn plan_npc_sync(
//       existing: &[(Npc, Option<Character>)],
//       defs: &[game_core::NpcDef],
//   ) -> NpcSyncPlan
//
//   - deterministic: actions sorted by npc_id;
//   - actions carry COMPLETE replacement Npc/Character row values;
//   - Update preserves entity_id (NEVER delete+reinsert: auto_inc would
//     orphan player_conversation.npc_entity_id + break client identity);
//   - zone SAME -> tile/facing/action/move_started_at_ms preserved
//     verbatim; zone CHANGED -> respawn at def spawn, facing South, Idle,
//     move_started_at_ms 0; character sprite_id = def always;
//   - half-orphan (Npc, None) -> Repair = delete orphan npc row + fresh
//     insert; never a bare Insert (unique npc_id panic),
//     never silently skipped;
//   - identical existing<->defs -> EMPTY plan (idempotence). Live wander
//     state (tile/facing/timestamps) is NOT a diff: sync_content runs
//     on every content-version bump and NPCs wander constantly, so diffing
//     live state would churn every sync.
//
// ---------------------------------------------------------------------------

use crate::content::{plan_npc_sync, NpcSyncAction, NpcSyncPlan};
use crate::schema::{Character, Npc};
use game_core::{ActionState, Direction, NpcDef};

/// Def fixture: spawn == home, radius 3, tree "tree_<npc_id>", sprite 7.
fn m13_5c_npc_def(id: u32, npc_id: &str, zone_id: u32, spawn: (i32, i32)) -> NpcDef {
    NpcDef {
        id,
        npc_id: npc_id.to_string(),
        zone_id,
        spawn_x: spawn.0,
        spawn_y: spawn.1,
        home_x: spawn.0,
        home_y: spawn.1,
        wander_radius: 3,
        dialogue_tree_id: format!("tree_{npc_id}"),
        sprite_id: 7,
        interaction: game_core::NpcInteraction::Dialogue,
    }
}

/// The (Npc, Character) pair the production seed derives from a def —
/// mirrors content.rs seeding: spawn tile, facing South, Idle,
/// move_started_at_ms 0, sprite from def. (Npc/Character have no Clone;
/// fixtures are constructed fresh.)
fn m13_5c_pair_from_def(def: &NpcDef, entity_id: u64) -> (Npc, Character) {
    (
        Npc {
            entity_id,
            npc_id: def.npc_id.clone(),
            zone_id: def.zone_id,
            home_x: def.home_x,
            home_y: def.home_y,
            wander_radius: def.wander_radius,
            dialogue_tree_id: def.dialogue_tree_id.clone(),
            interaction: def.interaction,
        },
        Character {
            entity_id,
            zone_id: def.zone_id,
            tile_x: def.spawn_x,
            tile_y: def.spawn_y,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: def.sprite_id,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        },
    )
}

/// Diagnostic tag (also the exhaustive declaration of the expected variants).
fn m13_5c_action_kind(a: &NpcSyncAction) -> &'static str {
    match a {
        NpcSyncAction::Insert { .. } => "Insert",
        NpcSyncAction::Update { .. } => "Update",
        NpcSyncAction::Remove { .. } => "Remove",
        NpcSyncAction::Repair { .. } => "Repair",
    }
}

/// npc_id an action is keyed on — used to assert deterministic plan order.
fn m13_5c_action_npc_id(a: &NpcSyncAction) -> &str {
    match a {
        NpcSyncAction::Insert { npc, .. } => &npc.npc_id,
        NpcSyncAction::Update { npc, .. } => &npc.npc_id,
        NpcSyncAction::Remove { npc_id, .. } => npc_id,
        NpcSyncAction::Repair { npc, .. } => &npc.npc_id,
    }
}

/// TRIVIAL apply fold. It only mirrors the DB constraints the shell hits:
///   - insert mints entity_ids sequentially (auto_inc mirror; 1,2,... on an
///     empty world) and PANICS on a duplicate npc_id (`#[unique]` mirror —
///     this is the teeth that kills a bare-Insert "repair");
///   - Update requires a live (Npc, Some(Character)) target (a character
///     update has no row to hit on a half-orphan);
///   - Remove drops the pair; Repair drops the orphan then inserts fresh.
fn m13_5c_apply_npc_plan(
    mut existing: Vec<(Npc, Option<Character>)>,
    plan: NpcSyncPlan,
) -> Vec<(Npc, Option<Character>)> {
    let mut next_id: u64 = existing.iter().map(|(n, _)| n.entity_id).max().unwrap_or(0) + 1;
    for action in plan {
        match action {
            NpcSyncAction::Insert {
                mut npc,
                mut character,
            } => {
                assert!(
                    existing.iter().all(|(n, _)| n.npc_id != npc.npc_id),
                    "bare Insert of already-present npc_id `{}` — production \
                     `#[unique]` npc_id index panics here",
                    npc.npc_id
                );
                npc.entity_id = next_id;
                character.entity_id = next_id;
                next_id += 1;
                existing.push((npc, Some(character)));
            }
            NpcSyncAction::Update {
                entity_id,
                npc,
                character,
            } => {
                let idx = existing
                    .iter()
                    .position(|(n, _)| n.entity_id == entity_id)
                    .unwrap_or_else(|| panic!("Update targets unknown entity_id {entity_id}"));
                assert!(
                    existing[idx].1.is_some(),
                    "Update targets half-orphan entity_id {entity_id} — \
                     production has no character row to update; the planner \
                     must emit Repair (or Remove+Insert) instead"
                );
                existing[idx] = (npc, Some(character));
            }
            NpcSyncAction::Remove {
                entity_id,
                npc_id: _,
            } => {
                existing.retain(|(n, _)| n.entity_id != entity_id);
            }
            NpcSyncAction::Repair {
                entity_id,
                mut npc,
                mut character,
            } => {
                existing.retain(|(n, _)| n.entity_id != entity_id);
                npc.entity_id = next_id;
                character.entity_id = next_id;
                next_id += 1;
                existing.push((npc, Some(character)));
            }
        }
    }
    existing
}

/// sync twice with changed RON — first plan seeds, the
/// re-plan upserts changed defs, removes dropped ones, inserts new ones, all
/// in deterministic npc_id order, with complete replacement rows.
///
/// KILLS: the current insert-only seeding (`find(npc_id).is_some() ->
/// continue`) — under it the changed def "alpha" yields NO Update (stale
/// home/dialogue/sprite persist forever) and the dropped def "bravo" yields
/// NO Remove (ghost NPC): the exact 3-action plan asserted here catches
/// both. Also KILLS delete+reinsert-as-upsert: the Update must carry alpha's
/// ORIGINAL entity_id (1) and preserve its live tile (20,21)/facing —
/// a reinsert mints a new entity_id and lands back on the spawn tile.
#[test]
fn m13_5c_plan_npc_sync_twice_with_changed_ron_upserts_and_removes() {
    let def_a = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let def_b = m13_5c_npc_def(2, "bravo", 1, (15, 16));

    // Sync #1 from an empty world; defs passed UNSORTED to prove ordering.
    let plan1: NpcSyncPlan = plan_npc_sync(&[], &[def_b.clone(), def_a.clone()]);
    let kinds1: Vec<&str> = plan1.iter().map(m13_5c_action_kind).collect();
    assert_eq!(
        kinds1,
        vec!["Insert", "Insert"],
        "TEETH(13.5c-1): empty world + 2 defs must plan exactly 2 Inserts"
    );
    let ids1: Vec<&str> = plan1.iter().map(m13_5c_action_npc_id).collect();
    assert_eq!(
        ids1,
        vec!["alpha", "bravo"],
        "TEETH(13.5c-1 determinism): plan must be npc_id-sorted even though \
         defs arrived as [bravo, alpha]"
    );
    match &plan1[0] {
        NpcSyncAction::Insert { npc, character } => {
            assert_eq!(npc.npc_id, "alpha");
            assert_eq!((npc.home_x, npc.home_y), (10, 11));
            assert_eq!(npc.wander_radius, 3);
            assert_eq!(npc.dialogue_tree_id, "tree_alpha");
            assert_eq!((character.tile_x, character.tile_y), (10, 11));
            assert_eq!(character.zone_id, 1);
            assert_eq!(character.facing, Direction::South);
            assert_eq!(character.action, ActionState::Idle);
            assert_eq!(character.move_started_at_ms, 0);
            assert_eq!(character.sprite_id, 7);
        }
        other => panic!(
            "plan1[0]: expected Insert, got {}",
            m13_5c_action_kind(other)
        ),
    }

    // Apply: alpha -> entity 1, bravo -> entity 2 (fold mints 1,2,...).
    let mut world = m13_5c_apply_npc_plan(vec![], plan1);
    assert_eq!(world.len(), 2);
    let alpha_idx = world
        .iter()
        .position(|(n, _)| n.npc_id == "alpha")
        .expect("alpha seeded");
    assert_eq!(world[alpha_idx].0.entity_id, 1, "fold mints 1,2,...");

    // Live wander: alpha's character moved off spawn with in-flight state.
    {
        let ch = world[alpha_idx].1.as_mut().expect("alpha has a character");
        ch.tile_x = 20;
        ch.tile_y = 21;
        ch.facing = Direction::East;
        ch.action = ActionState::Walking;
        ch.move_started_at_ms = 555;
    }

    // Changed RON: alpha mutated (dialogue+home+radius+sprite, SAME zone),
    // bravo dropped, charlie added. Defs again unsorted.
    let mut def_a2 = def_a;
    def_a2.dialogue_tree_id = "tree_alpha_v2".to_string();
    def_a2.home_x = 30;
    def_a2.home_y = 31;
    def_a2.wander_radius = 5;
    def_a2.sprite_id = 9;
    let def_c = m13_5c_npc_def(3, "charlie", 1, (50, 51));

    let plan2: NpcSyncPlan = plan_npc_sync(&world, &[def_c.clone(), def_a2]);
    let kinds2: Vec<&str> = plan2.iter().map(m13_5c_action_kind).collect();
    assert_eq!(
        kinds2,
        vec!["Update", "Remove", "Insert"],
        "TEETH(13.5c-1): changed A / dropped B / new C must plan exactly \
         [Update(alpha), Remove(bravo), Insert(charlie)] in npc_id order"
    );

    match &plan2[0] {
        NpcSyncAction::Update {
            entity_id,
            npc,
            character,
        } => {
            assert_eq!(*entity_id, 1, "Update preserves alpha's entity_id");
            assert_eq!(npc.entity_id, 1, "replacement npc row keeps entity_id");
            assert_eq!(npc.npc_id, "alpha");
            // New def-derived values on the npc row.
            assert_eq!((npc.home_x, npc.home_y), (30, 31));
            assert_eq!(npc.wander_radius, 5);
            assert_eq!(npc.dialogue_tree_id, "tree_alpha_v2");
            assert_eq!(npc.zone_id, 1);
            // Live character state preserved verbatim (same zone) ...
            assert_eq!(character.entity_id, 1);
            assert_eq!((character.tile_x, character.tile_y), (20, 21));
            assert_eq!(character.facing, Direction::East);
            assert_eq!(character.action, ActionState::Walking);
            assert_eq!(character.move_started_at_ms, 555);
            // ... except sprite_id, which always takes the def.
            assert_eq!(character.sprite_id, 9, "sprite_id = NEW def value");
        }
        other => panic!(
            "plan2[0]: expected Update, got {}",
            m13_5c_action_kind(other)
        ),
    }
    match &plan2[1] {
        NpcSyncAction::Remove { entity_id, npc_id } => {
            assert_eq!(*entity_id, 2, "Remove(bravo) carries bravo's entity_id");
            assert_eq!(npc_id, "bravo");
        }
        other => panic!(
            "plan2[1]: expected Remove, got {}",
            m13_5c_action_kind(other)
        ),
    }
    match &plan2[2] {
        NpcSyncAction::Insert { npc, character } => {
            assert_eq!(npc.npc_id, "charlie");
            assert_eq!((character.tile_x, character.tile_y), (50, 51));
        }
        other => panic!(
            "plan2[2]: expected Insert, got {}",
            m13_5c_action_kind(other)
        ),
    }

    // Final world: {alpha (live tile kept), charlie}; bravo gone.
    let world2 = m13_5c_apply_npc_plan(world, plan2);
    let mut final_ids: Vec<&str> = world2.iter().map(|(n, _)| n.npc_id.as_str()).collect();
    final_ids.sort_unstable();
    assert_eq!(final_ids, vec!["alpha", "charlie"]);
    let (alpha_npc, alpha_ch) = world2
        .iter()
        .find(|(n, _)| n.npc_id == "alpha")
        .expect("alpha survives");
    let alpha_ch = alpha_ch.as_ref().expect("alpha keeps its character");
    assert_eq!(alpha_npc.entity_id, 1);
    assert_eq!((alpha_ch.tile_x, alpha_ch.tile_y), (20, 21));
    assert_eq!((alpha_npc.home_x, alpha_npc.home_y), (30, 31));
}

/// def.zone_id != existing npc.zone_id -> the Update's replacement character
/// RESPAWNS at the new def's spawn tile in the new zone with reset live
/// state.
///
/// KILLS: a preserve-everything Update on zone change — the character would
/// keep tile (20,21) from the OLD zone's map (out-of-map/stranded in the new
/// zone) plus a stale in-flight action.
#[test]
fn m13_5c_plan_npc_sync_zone_change_respawns_at_def_spawn() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, mut ch) = m13_5c_pair_from_def(&def_old, 5);
    ch.tile_x = 20;
    ch.tile_y = 21;
    ch.facing = Direction::East;
    ch.action = ActionState::Walking;
    ch.move_started_at_ms = 555;
    let existing = vec![(npc, Some(ch))];

    let mut def_new = m13_5c_npc_def(1, "alpha", 2, (40, 41));
    def_new.dialogue_tree_id = "tree_alpha".to_string(); // only zone/spawn moved

    let plan: NpcSyncPlan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(plan.len(), 1, "zone move is ONE Update, not Remove+Insert");
    match &plan[0] {
        NpcSyncAction::Update {
            entity_id,
            npc,
            character,
        } => {
            assert_eq!(*entity_id, 5, "entity_id preserved across zone change");
            assert_eq!(npc.zone_id, 2, "npc row takes the def zone");
            assert_eq!(character.zone_id, 2);
            assert_eq!(
                (character.tile_x, character.tile_y),
                (40, 41),
                "TEETH(13.5c-1 zone edge): respawn at NEW def spawn tile"
            );
            assert_eq!(character.facing, Direction::South);
            assert_eq!(character.action, ActionState::Idle);
            assert_eq!(character.move_started_at_ms, 0);
        }
        other => panic!("expected Update, got {}", m13_5c_action_kind(other)),
    }
}

/// def changed but zone SAME
/// -> tile/facing/action/move_started_at_ms preserved verbatim.
///
/// the new home (90,91) radius 1 leaves the live tile (20,21) OUTSIDE the
/// wander radius — convergence from an out-of-radius start is the wander
/// drive's (npc_decide) concern, not sync's; the planner must still preserve
/// the live tile.
///
/// KILLS: a blanket respawn-on-any-def-change planner — every content tweak
/// (a dialogue typo fix) would teleport every live NPC back to spawn
/// mid-conversation.
#[test]
fn m13_5c_plan_npc_sync_same_zone_preserves_live_tile() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, mut ch) = m13_5c_pair_from_def(&def_old, 5);
    ch.tile_x = 20;
    ch.tile_y = 21;
    ch.facing = Direction::East;
    ch.action = ActionState::Walking;
    ch.move_started_at_ms = 555;
    let existing = vec![(npc, Some(ch))];

    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.home_x = 90;
    def_new.home_y = 91;
    def_new.wander_radius = 1;
    def_new.dialogue_tree_id = "tree_alpha_v2".to_string();

    let plan: NpcSyncPlan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(plan.len(), 1, "same-zone def change is ONE Update");
    match &plan[0] {
        NpcSyncAction::Update {
            entity_id,
            npc,
            character,
        } => {
            assert_eq!(*entity_id, 5);
            assert_eq!((npc.home_x, npc.home_y), (90, 91));
            assert_eq!(npc.wander_radius, 1);
            assert_eq!(npc.dialogue_tree_id, "tree_alpha_v2");
            assert_eq!(
                (character.tile_x, character.tile_y),
                (20, 21),
                "TEETH(13.5c-1): live tile preserved VERBATIM on same-zone change"
            );
            assert_eq!(character.facing, Direction::East);
            assert_eq!(character.action, ActionState::Walking);
            assert_eq!(character.move_started_at_ms, 555);
            assert_eq!(character.sprite_id, 7, "sprite unchanged in this def");
        }
        other => panic!("expected Update, got {}", m13_5c_action_kind(other)),
    }
}

/// identical existing<->defs -> EMPTY plan, even
/// when the character has wandered off spawn (live state is not a diff).
///
/// KILLS: a churn planner that diffs live character state (tile/facing/
/// timestamps) or does delete-all+reinsert-all — either would emit a
/// non-empty plan on EVERY content-version bump, minting entity_ids and/or
/// rewriting rows for NPCs whose defs never changed.
#[test]
fn m13_5c_plan_npc_sync_identical_state_yields_empty_plan() {
    let def_a = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let def_b = m13_5c_npc_def(2, "bravo", 1, (15, 16));
    let (npc_a, mut ch_a) = m13_5c_pair_from_def(&def_a, 1);
    // Wandered live state — must NOT count as a diff.
    ch_a.tile_x = 25;
    ch_a.tile_y = 26;
    ch_a.facing = Direction::West;
    ch_a.action = ActionState::Walking;
    ch_a.move_started_at_ms = 999;
    let (npc_b, ch_b) = m13_5c_pair_from_def(&def_b, 2);
    let existing = vec![(npc_a, Some(ch_a)), (npc_b, Some(ch_b))];

    let plan: NpcSyncPlan = plan_npc_sync(&existing, &[def_a, def_b]);
    assert!(
        plan.is_empty(),
        "TEETH(13.5c-1 idempotence): def-identical world must plan ZERO \
         actions; got {} action(s) [{}] — churn on every version bump",
        plan.len(),
        plan.iter()
            .map(m13_5c_action_kind)
            .collect::<Vec<_>>()
            .join(", ")
    );
}

/// existing [(npc X, None)] with X still in defs must plan removal of the
/// orphan npc row PLUS a fresh insert (Repair, or Remove+Insert semantics)
/// — never a bare Insert, never a silent skip.
///
/// KILLS (bare Insert): inserting X while the orphan npc row survives —
/// production's `#[unique]` npc_id index panics; the fold mirrors that
/// panic. KILLS (insert-only skip): `find(npc_id).is_some() -> continue`
/// leaves X's character missing forever — the post-fold Some(character)
/// assertion catches it. KILLS (Update-as-repair): an Update against the
/// orphan has no character row to hit — the removal-of-entity-77 assertion
/// (and the fold's half-orphan guard) reject it.
#[test]
fn m13_5c_plan_npc_sync_half_orphan_repairs_not_bare_insert() {
    let def_x = m13_5c_npc_def(1, "xray", 1, (10, 11));
    let (orphan_npc, _dropped) = m13_5c_pair_from_def(&def_x, 77);
    let existing = vec![(orphan_npc, None)];

    let plan: NpcSyncPlan = plan_npc_sync(&existing, &[def_x]);

    assert!(
        !plan.is_empty(),
        "half-orphan must not be a no-op: X is unapplied"
    );
    let bare_insert = plan.len() == 1 && matches!(&plan[0], NpcSyncAction::Insert { .. });
    assert!(
        !bare_insert,
        "TEETH(13.5c-1 repair): a BARE Insert alone would hit the live \
         `#[unique]` npc_id index (panic) — the orphan npc row must be \
         removed (Repair or Remove+Insert)"
    );
    let removes_orphan = plan.iter().any(|a| match a {
        NpcSyncAction::Remove { entity_id, .. } => *entity_id == 77,
        NpcSyncAction::Repair { entity_id, .. } => *entity_id == 77,
        _ => false,
    });
    assert!(
        removes_orphan,
        "the plan must express deletion of the orphan npc row (entity 77) \
         via Remove or Repair"
    );

    let world = m13_5c_apply_npc_plan(existing, plan);
    assert_eq!(world.len(), 1, "exactly one X pair after repair");
    let (npc, ch) = &world[0];
    assert_eq!(npc.npc_id, "xray");
    let ch = ch
        .as_ref()
        .expect("repair must materialize a fresh character for X");
    assert_eq!(ch.entity_id, npc.entity_id, "pair ids agree after repair");
    assert_ne!(npc.entity_id, 77, "fresh insert mints a new entity_id");
    assert_eq!(
        (ch.tile_x, ch.tile_y),
        (10, 11),
        "fresh character at def spawn"
    );
    assert_eq!(ch.facing, Direction::South);
    assert_eq!(ch.action, ActionState::Idle);
}

/// over ALL 8^3 = 512 per-npc scenario combinations (absent / new / dropped
/// / unchanged / changed-same- zone / changed-zone / orphan+def /
/// orphan-no-def x 3 npc_ids), folding the plan over `existing` yields
/// EXACTLY the def npc_id set, each exactly once, every survivor fully
/// paired, and the plan npc_id-sorted.
/// Deterministic exhaustive enumeration — no RNG, no new deps (proptest is
/// already a dev-dep but adds nothing over full enumeration here).
///
/// NOTE on depth: this 512-grid checks the SET-MEMBERSHIP
/// invariant (exactly the def npc_id set survives) and entity_id agreement
/// (pair ids match post-fold). It does NOT re-verify original-value
/// preservation (tile/facing, zone-change reset, Repair fresh-spawn) —
/// those depth checks are owned by the pointwise tests above
/// (m13_5c_plan_npc_sync_same_zone_preserves_live_tile,
///  m13_5c_plan_npc_sync_zone_change_respawns_at_def_spawn,
///  m13_5c_plan_npc_sync_half_orphan_repairs_not_bare_insert).
///
/// KILLS: any planner that drops or duplicates an id in SOME permutation the
/// pointwise tests above don't reach — e.g. remove-processing skipped when
/// defs is empty, orphan-with-no-def leaking through the Remove path, or an
/// Insert emitted alongside an Update for the same id (duplicate in `got`).
#[test]
fn m13_5c_plan_npc_sync_exhaustive_apply_yields_exact_def_set() {
    const IDS: [&str; 3] = ["n_alpha", "n_bravo", "n_charlie"];
    let mut combos = 0u32;
    for sa in 0..8u8 {
        for sb in 0..8u8 {
            for sc in 0..8u8 {
                let scenarios = [sa, sb, sc];
                let mut existing: Vec<(Npc, Option<Character>)> = Vec::new();
                let mut defs: Vec<NpcDef> = Vec::new();
                for (i, (&npc_id, &s)) in IDS.iter().zip(scenarios.iter()).enumerate() {
                    let base = m13_5c_npc_def(i as u32 + 1, npc_id, 1, (10 + i as i32, 20));
                    let entity_id = 100 + i as u64;
                    match s {
                        0 => {}               // absent everywhere
                        1 => defs.push(base), // new def -> Insert
                        2 => {
                            // dropped def -> Remove
                            let (n, c) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, Some(c)));
                        }
                        3 => {
                            // unchanged -> no-op
                            let (n, c) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, Some(c)));
                            defs.push(base);
                        }
                        4 => {
                            // changed, same zone -> Update
                            let (n, c) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, Some(c)));
                            let mut d = base;
                            d.home_x += 5;
                            d.sprite_id = 9;
                            defs.push(d);
                        }
                        5 => {
                            // zone change -> respawn Update
                            let (n, c) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, Some(c)));
                            let mut d = base;
                            d.zone_id = 2;
                            d.spawn_x = 40;
                            d.spawn_y = 41;
                            defs.push(d);
                        }
                        6 => {
                            // half-orphan + def -> Repair
                            let (n, _) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, None));
                            defs.push(base);
                        }
                        7 => {
                            // half-orphan, no def -> Remove
                            let (n, _) = m13_5c_pair_from_def(&base, entity_id);
                            existing.push((n, None));
                        }
                        _ => unreachable!(),
                    }
                }

                let plan: NpcSyncPlan = plan_npc_sync(&existing, &defs);
                let ids_in_plan: Vec<&str> = plan.iter().map(m13_5c_action_npc_id).collect();
                let mut sorted_ids = ids_in_plan.clone();
                sorted_ids.sort_unstable();
                assert_eq!(
                    ids_in_plan, sorted_ids,
                    "combo ({sa},{sb},{sc}): plan must be npc_id-sorted"
                );

                let mut expected: Vec<String> = defs.iter().map(|d| d.npc_id.clone()).collect();
                expected.sort_unstable();
                let result = m13_5c_apply_npc_plan(existing, plan);
                let mut got: Vec<String> = result.iter().map(|(n, _)| n.npc_id.clone()).collect();
                got.sort_unstable();
                assert_eq!(
                    got, expected,
                    "combo ({sa},{sb},{sc}): applied world must be EXACTLY \
                     the def npc_id set, each exactly once"
                );
                for (npc, ch) in &result {
                    let ch = ch.as_ref().unwrap_or_else(|| {
                        panic!(
                            "combo ({sa},{sb},{sc}): `{}` left half-orphaned",
                            npc.npc_id
                        )
                    });
                    assert_eq!(
                        ch.entity_id, npc.entity_id,
                        "combo ({sa},{sb},{sc}): pair ids must agree"
                    );
                }
                combos += 1;
            }
        }
    }
    assert_eq!(combos, 512, "exhaustive grid covered");
}

// ---------------------------------------------------------------------------
// Single-field plan_npc_sync mutation-killing tests
//
// The exhaustive test above (m13_5c_plan_npc_sync_exhaustive_apply_yields_exact_def_set)
// changes MULTIPLE fields simultaneously (home_x += 5 AND sprite_id = 9), so the
// `||→&&` mutants survive: `(false && true) || true = true`
// still reaches the Update branch.
//
// These tests change EXACTLY ONE FIELD at a time, so a single `||→&&` mutant
// can flip the entire condition to false and suppress the Update.
//
// ---------------------------------------------------------------------------

/// plan_npc_sync detects a SINGLE home_x change and emits an Update.
///
/// Operator-precedence kill: the changes the first `||`
/// to `&&`, making: `(zone_id!=def.zone_id && home_x!=def.home_x) || home_y!=...`.
/// With zone SAME (a=false) and ONLY home_x changed (b=true):
///   mutant → (false && true) || false || false || false = false → no Update (WRONG)
///   original → false || true || false || false || false = true → Update (correct)
///
/// KILLS: (|| → && between zone_id and home_x terms).
#[test]
fn plan_npc_sync_detects_only_home_x_change() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, ch) = m13_5c_pair_from_def(&def_old, 1);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY home_x — zone, home_y, wander_radius, dialogue_tree_id, sprite_id unchanged.
    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.home_x = 99; // only home_x changes

    let plan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(
        plan.len(),
        1,
        "TEETH(mutant-492): changing ONLY home_x must produce exactly 1 action; \
         got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    assert!(
        matches!(&plan[0], NpcSyncAction::Update { .. }),
        "TEETH(mutant-492): single home_x change must yield an Update, not {:?}",
        m13_5c_action_kind(&plan[0])
    );
}

/// plan_npc_sync detects a SINGLE home_y change and emits an Update.
///
/// Mutant changes `|| home_y!=` to `&& home_y!=`, making:
///   `zone!=... || (home_x!=... && home_y!=...) || wander!=... || dialogue!=...`
/// With zone SAME, home_x SAME, ONLY home_y changed:
///   mutant → false || (false && true) || false || false = false → no Update (WRONG)
///   original → false || false || true || false || false = true → Update (correct)
///
/// KILLS: (|| → && between home_x and home_y terms).
#[test]
fn plan_npc_sync_detects_only_home_y_change() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, ch) = m13_5c_pair_from_def(&def_old, 1);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY home_y — zone, home_x, wander_radius, dialogue_tree_id, sprite_id unchanged.
    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.home_y = 99; // only home_y changes

    let plan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(
        plan.len(),
        1,
        "TEETH(mutant-493): changing ONLY home_y must produce exactly 1 action; \
         got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    assert!(
        matches!(&plan[0], NpcSyncAction::Update { .. }),
        "TEETH(mutant-493): single home_y change must yield an Update, not {:?}",
        m13_5c_action_kind(&plan[0])
    );
}

/// plan_npc_sync detects a SINGLE wander_radius change and emits an Update.
///
/// Mutant changes `|| wander_radius!=` to `&& wander_radius!=`, making:
///   `zone!=... || home_x!=... || (home_y!=... && wander_radius!=...) || dialogue!=...`
/// With zone/home_x/home_y SAME, ONLY wander_radius changed:
///   mutant → false || false || (false && true) || false = false → no Update (WRONG)
///   original → false || false || false || true || false = true → Update (correct)
///
/// KILLS: (|| → && between home_y and wander_radius terms).
#[test]
fn plan_npc_sync_detects_only_wander_radius_change() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, ch) = m13_5c_pair_from_def(&def_old, 1);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY wander_radius (was 3 in fixture, bump to 5).
    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.wander_radius = 5; // only wander_radius changes

    let plan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(
        plan.len(),
        1,
        "TEETH(mutant-494): changing ONLY wander_radius must produce exactly 1 action; \
         got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    assert!(
        matches!(&plan[0], NpcSyncAction::Update { .. }),
        "TEETH(mutant-494): single wander_radius change must yield an Update, not {:?}",
        m13_5c_action_kind(&plan[0])
    );
}

/// plan_npc_sync detects a SINGLE dialogue_tree_id change and emits an Update.
///
/// Mutant changes `|| dialogue_tree_id!=` to `&& dialogue_tree_id!=`, making:
///   `zone!=... || home_x!=... || home_y!=... || (wander_radius!=... && dialogue_tree_id!=...)`
/// With zone/home_x/home_y/wander_radius SAME, ONLY dialogue_tree_id changed:
///   mutant → false || false || false || (false && true) = false → no Update (WRONG)
///   original → false || false || false || false || true = true → Update (correct)
///
/// KILLS: (|| → && between wander_radius and dialogue_tree_id terms).
#[test]
fn plan_npc_sync_detects_only_dialogue_tree_id_change() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, ch) = m13_5c_pair_from_def(&def_old, 1);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY dialogue_tree_id (was "tree_alpha" in fixture).
    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.dialogue_tree_id = "tree_alpha_v2".to_string(); // only dialogue changes

    let plan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(
        plan.len(),
        1,
        "TEETH(mutant-495): changing ONLY dialogue_tree_id must produce exactly 1 action; \
         got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    assert!(
        matches!(&plan[0], NpcSyncAction::Update { .. }),
        "TEETH(mutant-495): single dialogue_tree_id change must yield an Update, not {:?}",
        m13_5c_action_kind(&plan[0])
    );
}

// ---------------------------------------------------------------------------
// stale_heal_location_ids pure-seam unit tests + source-scan
//
// ---------------------------------------------------------------------------

/// Heal location fixture — all mandatory fields filled; matches HealLocationDef
/// field layout (cost_currency has #[serde(default)] but we fill it explicitly).
fn ptc5e_heal_def(id: u32) -> game_core::HealLocationDef {
    game_core::HealLocationDef {
        location_id: id,
        zone_id: 0,
        tile_x: 5,
        tile_y: 5,
        cost_item_id: None,
        cost_qty: 0,
        cooldown_ms: 30_000,
        cost_currency: 0,
    }
}

/// removed id is detected.
/// existing=[1,2,3], loaded=[def(1),def(3)] → stale=[2].
///
/// KILLS: an upsert-only impl (no set-difference seam) — it would never return
/// id 2, so a dead heal_location row survives forever and the location remains
/// usable after it was removed from the RON registry.
#[test]
fn ptc5e_stale_heal_location_ids_detects_removed_id() {
    let existing: Vec<u32> = vec![1, 2, 3];
    let loaded = vec![ptc5e_heal_def(1), ptc5e_heal_def(3)];

    let stale = super::stale_heal_location_ids(&existing, &loaded);

    assert_eq!(
        stale,
        vec![2u32],
        "TEETH(ptc5e e-2): heal_location 2 is in the DB but absent from loaded RON — \
         stale_heal_location_ids must return exactly [2]; an upsert-only sync \
         never reports it and the dead row stays joinable"
    );
}

/// identical sets (shuffled) → empty.
///
/// KILLS: a positional/zip diff — `loaded` is deliberately shuffled relative to
/// `existing`, so a positional comparison would report phantom staleness and
/// issue spurious deletes against LIVE heal locations.
#[test]
fn ptc5e_stale_heal_location_ids_identical_sets_yield_empty() {
    let existing: Vec<u32> = vec![1, 2, 3];
    let loaded = vec![ptc5e_heal_def(3), ptc5e_heal_def(1), ptc5e_heal_def(2)]; // shuffled

    let stale = super::stale_heal_location_ids(&existing, &loaded);

    assert!(
        stale.is_empty(),
        "TEETH(ptc5e e-2): identical id sets must yield an empty stale list \
         (order-independent set-difference); got {stale:?} — a positional diff \
         would delete a live heal location"
    );
}

/// output sorted ascending.
/// existing=[9,2,7,5], loaded=[def(7)] → stale=[2,5,9].
///
/// KILLS: a HashSet-backed set-difference with nondeterministic iteration order —
/// the delete sequence into the DB and any downstream logging must be deterministic.
/// Also kills an impl that preserves `existing` insertion order (9,2,5) without sorting.
#[test]
fn ptc5e_stale_heal_location_ids_output_sorted_ascending() {
    let existing: Vec<u32> = vec![9, 2, 7, 5];
    let loaded = vec![ptc5e_heal_def(7)]; // only location 7 survives

    let stale = super::stale_heal_location_ids(&existing, &loaded);

    assert_eq!(
        stale,
        vec![2u32, 5, 9],
        "TEETH(ptc5e e-2 determinism): stale ids must be sorted ascending [2,5,9]; \
         HashSet-iteration order or insertion-order preservation would give a \
         nondeterministic delete sequence"
    );
}

/// plan_npc_sync detects a SINGLE sprite_id change (no npc field change) and emits an Update.
///
/// Mutant changes `|| ch.sprite_id!=` to `&& ch.sprite_id!=` in:
///   `let character_stale = ch.zone_id != def.zone_id || ch.sprite_id != def.sprite_id;`
/// With zone SAME (ch.zone_id == def.zone_id → false), ONLY sprite_id changed:
///   mutant → false && true = false → character_stale = false
///   If npc_row_stale is also false (no npc fields changed) → no Update (WRONG)
///   original → false || true = true → character_stale = true → Update (correct)
///
/// KILLS: (|| → && in character_stale zone_id/sprite_id check).
#[test]
fn plan_npc_sync_detects_only_sprite_id_change() {
    let def_old = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    let (npc, ch) = m13_5c_pair_from_def(&def_old, 1);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY sprite_id (was 7 in fixture) — all npc fields and zone unchanged.
    let mut def_new = m13_5c_npc_def(1, "alpha", 1, (10, 11));
    def_new.sprite_id = 99; // only sprite_id changes; zone/home/wander/dialogue same

    let plan = plan_npc_sync(&existing, &[def_new]);
    assert_eq!(
        plan.len(),
        1,
        "TEETH(mutant-496): changing ONLY sprite_id must produce exactly 1 action (character_stale); \
         got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    assert!(
        matches!(&plan[0], NpcSyncAction::Update { .. }),
        "TEETH(mutant-496): single sprite_id change must yield an Update, not {:?}",
        m13_5c_action_kind(&plan[0])
    );
}

// ---------------------------------------------------------------------------
// The `interaction` column: def -> row threading, the
// staleness OR-chain, and the validator wiring in sync_content_inner.
//
// ---------------------------------------------------------------------------

/// every field explicit, interaction included.
fn uxd2_npc_def(id: u32, npc_id: &str, interaction: game_core::NpcInteraction) -> NpcDef {
    NpcDef {
        id,
        npc_id: npc_id.to_string(),
        zone_id: 1,
        spawn_x: 8,
        spawn_y: 1,
        home_x: 8,
        home_y: 1,
        wander_radius: 0,
        dialogue_tree_id: format!("tree_{npc_id}"),
        sprite_id: 7,
        interaction,
    }
}

/// the (Npc, Character) rows a correct seed derives
/// from `def` — interaction included, so a "live pair identical to the def"
/// really is identical on every def-derived column.
fn uxd2_pair_from_def(def: &NpcDef, entity_id: u64) -> (Npc, Character) {
    (
        Npc {
            entity_id,
            npc_id: def.npc_id.clone(),
            zone_id: def.zone_id,
            home_x: def.home_x,
            home_y: def.home_y,
            wander_radius: def.wander_radius,
            dialogue_tree_id: def.dialogue_tree_id.clone(),
            interaction: def.interaction,
        },
        Character {
            entity_id,
            zone_id: def.zone_id,
            tile_x: def.spawn_x,
            tile_y: def.spawn_y,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: def.sprite_id,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        },
    )
}

/// `npc_row_from_def` copies `def.interaction` onto the row.
///
/// KILLS: an `npc_row_from_def` that hard-codes `NpcInteraction::Dialogue`
/// — the public `npc` table would then carry Dialogue for every NPC no matter
/// what the RON says, the client would derive no Shop affordance.
#[test]
fn npc_row_from_def_copies_interaction() {
    let def = uxd2_npc_def(2, "shopkeeper", game_core::NpcInteraction::Shop(1));

    let row = super::npc_row_from_def(&def, 42);

    assert_eq!(
        row.interaction,
        game_core::NpcInteraction::Shop(1),
        "TEETH(uxd2 AC-14): npc_row_from_def must thread def.interaction onto \
         the row (Shop(1) in, Shop(1) out); got {:?}",
        row.interaction
    );
    assert_eq!(
        row.entity_id, 42,
        "uxd2: the row still takes the entity_id it was handed"
    );
    assert_eq!(
        row.npc_id, "shopkeeper",
        "uxd2: the row still takes the def npc_id"
    );
}

/// `plan_npc_sync` emits an Update when ONLY `interaction` differs,
/// and that Update carries the NEW interaction.
///
/// `npc_row_stale` is a hand-maintained OR-chain, so a def-derived column that
/// never joins the chain re-syncs exactly never. Every other def-derived field
/// already has this tooth
/// (home_x/home_y/wander_radius/dialogue_tree_id/sprite_id above).
///
/// KILLS: an `npc_row_stale` that omits `|| npc.interaction !=
/// def.interaction`. A live world keeps the stale interaction forever: sync
/// bumps CONTENT_VERSION, plans nothing, and the shopkeeper stays mute — the
/// exact defect a `just smoke-republish` would surface only in prod.
/// ALSO KILLS: the `||`->`&&` mutant on the newly added chain term (only ONE
/// field changes here, so the conjunction collapses to false and suppresses the
/// Update).
/// KILLS: an Update whose npc row is rebuilt from the LIVE row instead of
/// `npc_row_from_def(def, ..)` — it would be planned but write back the old
/// Dialogue value.
#[test]
fn plan_npc_sync_detects_only_interaction_change() {
    let def_old = uxd2_npc_def(2, "shopkeeper", game_core::NpcInteraction::Dialogue);
    let (npc, ch) = uxd2_pair_from_def(&def_old, 7);
    let existing = vec![(npc, Some(ch))];

    // Change ONLY interaction — zone/home/wander/dialogue_tree_id/sprite_id all
    // identical to the live pair.
    let def_new = uxd2_npc_def(2, "shopkeeper", game_core::NpcInteraction::Shop(1));

    let plan = plan_npc_sync(&existing, &[def_new]);

    assert_eq!(
        plan.len(),
        1,
        "TEETH(uxd2 AC-15): changing ONLY interaction must produce exactly 1 \
         action; got {:?} — an npc_row_stale chain missing the interaction term \
         never re-syncs the column (ADR-0054 silent-skip)",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
    match &plan[0] {
        NpcSyncAction::Update { entity_id, npc, .. } => {
            assert_eq!(
                *entity_id, 7,
                "TEETH(uxd2 AC-15): the Update must preserve the live entity_id \
                 (never delete+reinsert — auto_inc would orphan \
                 player_conversation.npc_entity_id)"
            );
            assert_eq!(
                npc.interaction,
                game_core::NpcInteraction::Shop(1),
                "TEETH(uxd2 AC-15): the Update must carry the NEW interaction \
                 Shop(1) from the def, not the live row's stale value; got {:?}",
                npc.interaction
            );
        }
        other => panic!(
            "TEETH(uxd2 AC-15): an interaction-only diff must yield an Update, \
             got {}",
            m13_5c_action_kind(other)
        ),
    }
}

/// a pair matching its def on a NON-default interaction plans NOTHING.
///
/// The sibling `m13_5c_plan_npc_sync_identical_state_yields_empty_plan` covers
/// def-identical worlds, but only with whatever interaction the shared M13.5c
/// fixture happens to carry.
///
/// KILLS: the comparison-operator mutant `npc.interaction == def.interaction`
/// (inverted term) — every def-identical NPC would then be reported stale and
/// rewritten on EVERY content-version bump, churning the public `npc` table and
/// pushing a row update to every subscriber for nothing.
#[test]
fn plan_npc_sync_ignores_identical_shop_interaction() {
    let def = uxd2_npc_def(2, "shopkeeper", game_core::NpcInteraction::Shop(1));
    let (npc, ch) = uxd2_pair_from_def(&def, 7);
    let existing = vec![(npc, Some(ch))];

    let plan = plan_npc_sync(&existing, &[def]);

    assert!(
        plan.is_empty(),
        "TEETH(uxd2 AC-15 idempotence): a pair whose interaction already equals \
         the def's must plan ZERO actions; got {:?}",
        plan.iter().map(m13_5c_action_kind).collect::<Vec<_>>()
    );
}

/// a SHORT `StatusKind` roster must be REJECTED.
///
/// the roster is hand-maintained, so the gate has to notice when a variant was
/// added to the enum but not to the roster. Passing the first 4 of the 5
/// shipped entries simulates exactly that drift (5 declared variants, 4
/// rostered).
///
/// KILLS: a `check_roster_is_total` that only ever returns `Ok(())` (a stub, or
/// one that compares the roster against itself, or one that `zip`s the two
/// lists and so silently stops at the shorter one).
///
/// The message clauses pin the Err-message contract stated in the block header:
/// the enum name plus BOTH counts. Without the counts the operator reading a CI
/// failure cannot tell which side drifted.
#[test]
fn rb54_short_status_roster_is_rejected() {
    let full: [game_core::StatusKind; 5] = game_core::content::STATUS_KIND_ALL;
    let short = &full[..4];

    let outcome = super::check_roster_is_total::<game_core::StatusKind>("StatusKind", short);
    let msg = outcome.expect_err(
        "TEETH(rb-54 A): check_roster_is_total accepted a 4-entry StatusKind \
         roster while the type declares 5 variants. That is the shipped defect \
         in miniature — the validator must compare the roster length against \
         the REFLECTED variant count and return Err on a mismatch, not zip or \
         truncate to the shorter of the two. Returned",
    );

    assert!(
        msg.contains("StatusKind"),
        "TEETH(rb-54 A): the rejection message must name the enum it is about \
         (the `enum_name` argument, verbatim) so a CI failure says WHICH roster \
         drifted; got {msg:?}"
    );
    assert!(
        msg.contains('5'),
        "TEETH(rb-54 A): the rejection message must state the REFLECTED variant \
         count (5 for StatusKind) so the reader knows what the type declares; \
         got {msg:?}"
    );
    assert!(
        msg.contains('4'),
        "TEETH(rb-54 A): the rejection message must state the ROSTER length (4 \
         here) so the reader knows what the hand-written list contains; got \
         {msg:?}"
    );
}

/// a SHORT `Affinity` roster must be REJECTED, and the message
/// must attribute the failure to Affinity.
///
/// KILLS: a `check_roster_is_total` that is hard-wired to StatusKind (reflects
/// StatusKind regardless of `T`, or ignores `enum_name` and prints a fixed
/// string). Such an impl passes tooth A and mis-attributes every Affinity
/// failure, sending the next author to the wrong roster.
#[test]
fn rb54_short_affinity_roster_is_rejected() {
    let full: [game_core::Affinity; 8] = game_core::Affinity::ALL;
    let short = &full[..7];

    let outcome = super::check_roster_is_total::<game_core::Affinity>("Affinity", short);
    let msg = outcome.expect_err(
        "TEETH(rb-54 B): check_roster_is_total accepted a 7-entry Affinity \
         roster while the type declares 8 variants. Affinity::ALL is the second \
         hand-maintained roster behind validate_a11y_tokens and must be checked \
         by the same rule as StatusKind. Returned",
    );

    assert!(
        msg.contains("Affinity"),
        "TEETH(rb-54 B): the rejection message must name Affinity — an impl that \
         prints a hard-coded `StatusKind` (or ignores `enum_name`) points the \
         next author at the wrong roster; got {msg:?}"
    );
    assert!(
        msg.contains('8'),
        "TEETH(rb-54 B): the rejection message must state Affinity's REFLECTED \
         variant count (8); got {msg:?}"
    );
    assert!(
        msg.contains('7'),
        "TEETH(rb-54 B): the rejection message must state the ROSTER length (7 \
         here); got {msg:?}"
    );
}

/// POSITIVE CONTROL: the SHIPPED rosters are total, so the
/// production entry point must return `Ok(())` today.
///
/// KILLS: an always-Err validator (which would satisfy teeth A, B and E1 while
/// making every `sync_content` call fail), and a reflection helper whose Err
/// branch fires on the real enums.
///
/// FENCE NOTE: this test is also the alarm for a genuine future drift — when a
/// 6th StatusKind (or 9th Affinity) variant is added without growing the
/// roster, THIS test goes red in CI. That red is the feature, not a regression:
/// fix the roster, do not weaken the test.
#[test]
fn rb54_shipped_rosters_are_total() {
    let outcome = super::validate_enum_rosters();
    assert!(
        outcome.is_ok(),
        "TEETH(rb-54 C): validate_enum_rosters must accept the SHIPPED rosters \
         (STATUS_KIND_ALL has all 5 StatusKind variants, Affinity::ALL has all \
         8 Affinity variants). An Err here means either the validator is \
         unconditionally rejecting (which would break every sync_content call) \
         or a roster has genuinely drifted from its enum — in the latter case \
         add the missing entry to the roster, never relax this test. Got: \
         {outcome:?}"
    );
}

/// the reflection ORACLE returns the DECLARED variant names.
///
/// The expected names are written as LITERALS, not derived from the same
/// roster the gate is supposed to police. A test that compared reflection to
/// `STATUS_KIND_ALL` would be circular: it would pass for a 6th variant that is
/// missing from the roster, which is the exact defect.
///
/// KILLS: a `reflected_variant_names` that returns the roster back, an empty
/// vec, a vec of indices, or the names of the wrong type; and a length-only
/// oracle (one that returns `Result<usize, _>` in spirit) — the NAMES are what
/// let a future maintainer see WHICH variant is unrostered.
#[test]
fn rb54_reflection_returns_declared_variant_names() {
    let status_outcome = super::reflected_variant_names::<game_core::StatusKind>("StatusKind");
    let status = status_outcome.expect(
        "TEETH(rb-54 D): reflecting StatusKind must succeed — it is a fieldless \
         enum with a derived SpacetimeType, so it reflects to a named-variant \
         sum. The oracle returned",
    );
    assert!(
        !status.is_empty(),
        "TEETH(rb-54 D): reflecting StatusKind returned ZERO variant names. An \
         empty oracle makes every roster look total (0 == 0 is never asserted, \
         but a truncating comparison would pass) — the Err branch must fire on \
         a zero-variant sum instead of returning an empty vec"
    );
    assert_eq!(
        status,
        ["Poison", "Burn", "Paralysis", "Sleep", "Freeze"],
        "TEETH(rb-54 D): reflected StatusKind variant names must equal the five \
         DECLARED variants, in declaration order (measured spike). If this list \
         changed because a variant was added, that is the drift this slice \
         exists to catch: add the variant to STATUS_KIND_ALL and to the a11y \
         token table, then update this literal DELIBERATELY, from the spec"
    );

    let affinity_outcome = super::reflected_variant_names::<game_core::Affinity>("Affinity");
    let affinity = affinity_outcome.expect(
        "TEETH(rb-54 D): reflecting Affinity must succeed — it is a fieldless \
         enum with a derived SpacetimeType. The oracle returned",
    );
    assert!(
        !affinity.is_empty(),
        "TEETH(rb-54 D): reflecting Affinity returned ZERO variant names; see \
         the StatusKind clause above for why an empty oracle is a false green"
    );
    assert_eq!(
        affinity,
        ["Fire", "Water", "Plant", "Electric", "Earth", "Wind", "Light", "Dark"],
        "TEETH(rb-54 D): reflected Affinity variant names must equal the eight \
         DECLARED variants, in declaration order (measured spike). The order is \
         load-bearing elsewhere too — Affinity::ALL is the canonical layout of \
         the eight flat essence columns (EG1-1/EG1-7, ADR-0174 D1)"
    );
}

/// The reflection oracle REFUSES a sum it cannot name in full: an empty sum
/// and a sum of unnamed variants both return `Err`, never a short or empty
/// name list that a roster could then "match".
///
/// kills: the named-variant test's `&&` widened to `||` (an unnamed or empty
/// sum reflects as `Ok` with too few names).
#[test]
fn reflection_refuses_empty_and_unnamed_sums() {
    use spacetimedb::sats::typespace::TypespaceBuilder;
    use spacetimedb::sats::{AlgebraicType, SumType};
    struct EmptySum;
    impl spacetimedb::SpacetimeType for EmptySum {
        fn make_type<S: TypespaceBuilder>(_: &mut S) -> AlgebraicType {
            AlgebraicType::Sum(SumType::new_unnamed(Box::new([])))
        }
    }
    struct UnnamedSum;
    impl spacetimedb::SpacetimeType for UnnamedSum {
        fn make_type<S: TypespaceBuilder>(_: &mut S) -> AlgebraicType {
            AlgebraicType::Sum(SumType::new_unnamed(Box::new([
                AlgebraicType::U8,
                AlgebraicType::U16,
            ])))
        }
    }
    assert!(super::reflected_variant_names::<EmptySum>("EmptySum").is_err());
    assert!(super::reflected_variant_names::<UnnamedSum>("UnnamedSum").is_err());
}

/// a roster with a REPEATED entry must be REJECTED.
///
/// The fixture has exactly 5 entries, so the length clause is satisfied: ONLY a
/// pairwise-distinctness clause can catch it.
///
/// KILLS: a length-only `check_roster_is_total`. That impl calls a roster of
/// `[Poison, Poison, Burn, Paralysis, Sleep]` total while `Freeze` is missing —
/// which is precisely the shipped defect wearing a different hat (the a11y
/// `required` set would still be short one key).
#[test]
fn rb54_duplicate_roster_entry_is_rejected() {
    let dup: [game_core::StatusKind; 5] = [
        game_core::StatusKind::Poison,
        game_core::StatusKind::Poison,
        game_core::StatusKind::Burn,
        game_core::StatusKind::Paralysis,
        game_core::StatusKind::Sleep,
    ];

    let outcome = super::check_roster_is_total::<game_core::StatusKind>("StatusKind", &dup);
    let msg = outcome.expect_err(
        "TEETH(rb-54 E1): check_roster_is_total accepted a 5-entry StatusKind \
         roster that lists Poison TWICE and omits Freeze. The length clause \
         alone cannot see this — the validator must ALSO require the roster \
         entries to be pairwise distinct (that is what the `PartialEq` bound on \
         T is for). Returned",
    );

    assert!(
        msg.contains("StatusKind"),
        "TEETH(rb-54 E1): the duplicate-entry rejection must name the enum it is \
         about (the `enum_name` argument, verbatim); got {msg:?}"
    );
}

/// the reflection oracle's Err branch is REACHABLE.
///
/// `u32` reflects to `AlgebraicType::U32`, which is not a named-variant sum, so
/// the one Err branch of `reflected_variant_names` must fire.
///
/// KILLS: an oracle whose Err branch is dead (e.g. one that unwraps/expects the
/// sum and would PANIC a reducer instead of returning Err, or one that returns
/// `Ok(vec![])` for a non-sum — which tooth D's non-empty clause only covers
/// for the two real enums).
#[test]
fn rb54_reflection_rejects_a_non_sum_type() {
    let outcome = super::reflected_variant_names::<u32>("u32");
    assert!(
        outcome.is_err(),
        "TEETH(rb-54 E2): reflecting a non-sum type must return Err, never Ok \
         and never a panic. A panicking oracle inside sync_content_inner aborts \
         the reducer with no diagnostic; an Ok here means the not-a-named-sum \
         branch is dead code. Got: {outcome:?}"
    );
}

/// the oracle is driven by its TYPE PARAMETER, not by
/// its diagnostic label.
///
/// `enum_name` is documented as diagnostic only, so reflecting `Affinity` while
/// labelling the call `StatusKind` must still return the eight Affinity names.
/// An oracle that branches on the label returns the five status names here.
///
/// Deliberately mismatching the label is what makes the two implementations
/// diverge.
#[test]
fn rb54_oracle_is_driven_by_the_type_not_the_label() {
    let names = super::reflected_variant_names::<game_core::Affinity>("StatusKind")
        .expect("reflecting Affinity must succeed regardless of the diagnostic label");

    assert_eq!(
        names,
        vec![
            "Fire".to_string(),
            "Water".to_string(),
            "Plant".to_string(),
            "Electric".to_string(),
            "Earth".to_string(),
            "Wind".to_string(),
            "Light".to_string(),
            "Dark".to_string(),
        ],
        "TEETH(rb-54 J): reflected_variant_names must reflect its TYPE PARAMETER \
         and treat enum_name as a diagnostic string only. Reflecting Affinity \
         under the label StatusKind returned {names:?}. If that is the five \
         status names, the oracle is branching on the label and reflecting some \
         other type — a MEASURED bypass that leaves the roster gate dead while \
         every name-comparing tooth stays green, because StatusKind and \
         StatusEffect declare identical variant names."
    );
}

// ===========================================================================
// Native-host content sync.
//
// The shipped code runs against the SHIPPED RON through the native host; the
// expected values are read from the same game-core loaders it reads.
//
// Not drivable here: "invalid zone maps are rejected before any write".
// Content is compiled-in RON with no injection seam, so
// no invalid map can reach sync_content_inner; the rejection predicate itself is
// game-core's validate_zone_maps (unit-tested there).
// ===========================================================================
mod nh_sync {
    use crate::accounts::AccountDeletionReaperSchedule;
    use crate::marshal::pub_from_monster;
    use crate::movement::MovementTickSchedule;
    use crate::native_host_tests::{fixture, ladder_oracle, sorted_hexes, Fixture, Handle};
    use crate::observability::MrHeartbeatSchedule;
    use crate::playtest::PlaytestReaperSchedule;
    use crate::privacy::ExportBundleReaperSchedule;
    use crate::schema::{
        Account, Character, Config, EncounterRow, EvolutionPathRow, HealLocationRow, ItemRow,
        ModuleInfo, Monster, MonsterPub, Npc, PlayerConversation, ShopItemRow, ShopRow, SkillRow,
        SpeciesRow, TypeRelationRow, ZoneDefRow,
    };
    use crate::CONTENT_VERSION;
    use game_core::{MIN_CLIENT_PROTOCOL, PROTOCOL_VERSION};
    use spacetimedb::Identity;

    fn owner() -> Identity {
        Identity::from_byte_array([77u8; 32])
    }

    fn bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
        spacetimedb::sats::bsatn::to_vec(row).expect("rows encode")
    }

    /// Every table `init` / `sync_content` touch, registered writable + scannable.
    struct World<'a> {
        config: Handle<'a, Config, u32>,
        zones: Handle<'a, ZoneDefRow, u32>,
        species: Handle<'a, SpeciesRow, u32>,
        items: Handle<'a, ItemRow, u32>,
        paths: Handle<'a, EvolutionPathRow, u64>,
        npcs: Handle<'a, Npc, u64>,
        heals: Handle<'a, HealLocationRow, u32>,
        ticks: Handle<'a, MovementTickSchedule, u64>,
        summaries: Handle<'a, crate::schema::BattleSummary, u64>,
        summary_reaper: Handle<'a, crate::summary_reaper::BattleSummaryReaperSchedule, u64>,
        /// sr-4b: `init` and `sync_content` end with the leaderboard membership rescan.
        ladder: Handle<'a, crate::schema::LeaderboardTop>,
        /// The one-row table holding the module's protocol numbers, which `init` and
        /// `sync_content` record after their content step.
        module_info: Handle<'a, ModuleInfo, u32>,
    }

    fn world(fx: &Fixture) -> World<'_> {
        let _ = fx
            .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
            .writable()
            .scannable()
            .unique();
        let _ = fx
            .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
            .writable()
            .unique();
        let _ = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .writable()
            .unique()
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
        // The schedule reconcile scans `player` for the zones that are occupied.
        let _ = fx
            .table::<crate::schema::Player>("player", "identity", |r| r.identity)
            .scannable();
        let _ = fx
            .table_keyed::<SkillRow, u32>("skill_row", "id", |r| r.id)
            .writable()
            .scannable()
            .unique();
        let _ = fx
            .table_keyed::<TypeRelationRow, u64>("type_relation_row", "id", |r| r.id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, id| r.id = id);
        let _ = fx
            .table_keyed::<ShopItemRow, u64>("shop_item_row", "shop_item_id", |r| r.shop_item_id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.shop_item_id, |r, id| r.shop_item_id = id);
        let _ = fx.table_keyed::<ShopItemRow, u32>("shop_item_row", "shop_id", |r| r.shop_id);
        let _ = fx
            .table_keyed::<ShopRow, u32>("shop_row", "shop_id", |r| r.shop_id)
            .writable()
            .scannable()
            .unique();
        let _ = fx
            .table_keyed::<EncounterRow, u32>("encounter", "zone_id", |r| r.zone_id)
            .writable()
            .scannable()
            .unique();
        let _ = fx.table_keyed::<EvolutionPathRow, u32>("evolution_path", "from_species", |r| {
            r.from_species
        });
        let _ = fx.table_keyed::<Npc, u32>("npc", "zone_id", |r| r.zone_id);
        let _ =
            fx.table_keyed::<HealLocationRow, u32>("heal_location_row", "zone_id", |r| r.zone_id);
        let _ = fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .scannable();
        // init / sync_content's reaper arms read the tables they reap. The export
        // arm reads `export_bundle` through its creation-stamp index, which reads
        // as empty unless a test registers it.
        let _ = fx
            .table_keyed::<crate::playtest::PlaytestEvent, u64>("playtest_event", "event_id", |r| {
                r.event_id
            })
            .writable()
            .scannable()
            .unique();
        // init / sync_content's singleton + per-account reaper arms.
        let _ = fx
            .table_keyed::<PlaytestReaperSchedule, u64>("playtest_reaper_schedule", "id", |r| r.id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, id| r.id = id);
        let _ = fx
            .table_keyed::<MrHeartbeatSchedule, u64>("mr_heartbeat_schedule", "id", |r| r.id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, id| r.id = id);
        let _ = fx
            .table_keyed::<ExportBundleReaperSchedule, u64>(
                "export_bundle_reaper_schedule",
                "id",
                |r| r.id,
            )
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, id| r.id = id);
        let _ = fx
            .table::<Account>("account", "identity", |r| r.identity)
            .unique()
            .writable()
            .scannable();
        let _ = fx
            .table::<AccountDeletionReaperSchedule>(
                "account_deletion_reaper_schedule",
                "account_identity",
                |r| r.account_identity,
            )
            .writable()
            .scannable()
            .auto_inc(|r| r.scheduled_id, |r, v| r.scheduled_id = v);
        World {
            config: fx
                .table_keyed::<Config, u32>("config", "id", |r| r.id)
                .writable()
                .unique(),
            zones: fx
                .table_keyed::<ZoneDefRow, u32>("zone_def", "zone_id", |r| r.zone_id)
                .writable()
                .scannable()
                .unique(),
            species: fx
                .table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id)
                .writable()
                .scannable()
                .unique(),
            items: fx
                .table_keyed::<ItemRow, u32>("item_row", "id", |r| r.id)
                .writable()
                .scannable()
                .unique(),
            paths: fx
                .table_keyed::<EvolutionPathRow, u64>("evolution_path", "path_id", |r| r.path_id)
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.path_id, |r, id| r.path_id = id),
            npcs: fx
                .table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id)
                .writable()
                .scannable()
                .unique(),
            heals: fx
                .table_keyed::<HealLocationRow, u32>("heal_location_row", "location_id", |r| {
                    r.location_id
                })
                .writable()
                .scannable()
                .unique(),
            ticks: fx
                .table_keyed::<MovementTickSchedule, u64>("movement_tick_schedule", "id", |r| r.id)
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.id, |r, id| r.id = id),
            // init and sync_content arm the battle_summary reaper from this table's row
            // count and bring its schedule in line.
            summaries: fx
                .table_keyed::<crate::schema::BattleSummary, u64>(
                    "battle_summary",
                    "battle_id",
                    |r| r.battle_id,
                )
                .writable()
                .scannable()
                .unique(),
            summary_reaper: fx
                .table_keyed::<crate::summary_reaper::BattleSummaryReaperSchedule, u64>(
                    "battle_summary_reaper_schedule",
                    "id",
                    |r| r.id,
                )
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.id, |r, id| r.id = id),
            ladder: fx.ladder(),
            module_info: fx
                .table_keyed::<ModuleInfo, u32>("module_info", "id", |r| r.id)
                .writable()
                .unique(),
        }
    }

    fn seed_config(w: &World<'_>, version: u32) {
        w.config.remove(0);
        w.config.seed(&Config {
            id: 0,
            content_version: version,
            owner_identity: owner(),
        });
    }

    fn sync(fx: &Fixture) {
        let got = fx.run_as(owner(), super::super::sync_content_inner);
        assert_eq!(
            got,
            Ok(()),
            "sync_content_inner; asked {:?}",
            fx.requested_indexes()
        );
    }

    fn version(w: &World<'_>) -> u32 {
        w.config.rows()[0].content_version
    }

    /// A stale DB whose content rows carry the OPPOSITE of every shipped Option
    /// value (Some where the RON says None and vice versa), then one sync. Every
    /// Option content column must end equal to its RON value, every npc row must
    /// equal its def-derived row in full, and the version must be stamped.
    /// kills: an Option column dropped from a row literal or left to a `..old`
    /// spread (the stale value survives), a spread that loses a def field, a
    /// missing version stamp.
    #[test]
    fn nh_sync_content_lands_every_option_column_and_stamps_the_version() {
        let fx = fixture();
        let w = world(&fx);
        seed_config(&w, 0);
        let species = game_core::load_species().expect("species RON");
        let items = game_core::load_items().expect("items RON");
        let paths = game_core::load_evolution_paths().expect("evolution paths RON");
        let heals = game_core::load_heal_locations().expect("heal locations RON");
        let npcs = game_core::load_npc_defs().expect("npc RON");
        for sp in &species {
            w.species.seed(&SpeciesRow {
                id: sp.id,
                name: sp.name.clone(),
                base_hp: 1,
                base_attack: 1,
                base_defense: 1,
                base_speed: 1,
                base_sp_attack: 1,
                base_sp_defense: 1,
                affinity: sp.affinity,
                learnable_skill_ids: vec![],
                ability: if sp.ability.is_some() {
                    None
                } else {
                    Some(9_999)
                },
                tier: sp.tier,
            });
        }
        for it in &items {
            w.items.seed(&ItemRow {
                id: it.id,
                name: it.name.clone(),
                description: it.description.clone(),
                recruit_bonus: it.recruit_bonus,
                train_stat: if it.train_stat.is_some() {
                    None
                } else {
                    Some(game_core::StatKind::Speed)
                },
                train_amount: it.train_amount,
                sell_price: it.sell_price,
                cure_status: if it.cure_status.is_some() {
                    None
                } else {
                    Some(game_core::StatusKind::Poison)
                },
            });
        }
        for h in &heals {
            w.heals.seed(&HealLocationRow {
                location_id: h.location_id,
                zone_id: h.zone_id,
                tile_x: h.tile_x,
                tile_y: h.tile_y,
                cost_item_id: if h.cost_item_id.is_some() {
                    None
                } else {
                    Some(9_999)
                },
                cost_qty: h.cost_qty,
                cooldown_ms: h.cooldown_ms,
                cost_currency: h.cost_currency,
            });
        }
        // Non-vacuity: the shipped content must exercise both Some and None somewhere,
        // or the flipped seed above proves only one direction.
        assert!(
            species.iter().any(|s| s.ability.is_some()),
            "no species ability is Some"
        );
        assert!(
            items.iter().any(|i| i.train_stat.is_some()),
            "no item train_stat is Some"
        );
        assert!(
            items.iter().any(|i| i.cure_status.is_some()),
            "no item cure_status is Some"
        );
        assert!(
            paths.iter().any(|p| p.min_trust_tier.is_some()),
            "no path min_trust_tier"
        );

        sync(&fx);

        assert_eq!(
            version(&w),
            CONTENT_VERSION,
            "sync must stamp CONTENT_VERSION"
        );
        let sp_rows = w.species.rows();
        assert_eq!(
            sp_rows.len(),
            species.len(),
            "one species_row per RON species"
        );
        for sp in &species {
            let row = sp_rows.iter().find(|r| r.id == sp.id).expect("species row");
            assert_eq!(row.ability, sp.ability, "species {} ability", sp.id);
        }
        let item_rows = w.items.rows();
        assert_eq!(item_rows.len(), items.len(), "one item_row per RON item");
        for it in &items {
            let row = item_rows.iter().find(|r| r.id == it.id).expect("item row");
            assert_eq!(row.train_stat, it.train_stat, "item {} train_stat", it.id);
            assert_eq!(
                row.cure_status, it.cure_status,
                "item {} cure_status",
                it.id
            );
        }
        let path_rows = w.paths.rows();
        assert_eq!(
            path_rows.len(),
            paths.len(),
            "one evolution_path row per RON edge"
        );
        for p in &paths {
            let row = path_rows
                .iter()
                .find(|r| r.edge_id == p.edge_id)
                .expect("path row");
            assert_eq!(
                row.min_trust_tier, p.min_trust_tier,
                "edge {} trust",
                p.edge_id
            );
            assert_eq!(
                row.min_quality_time_tier, p.min_quality_time_tier,
                "edge {} quality-time",
                p.edge_id
            );
            assert_eq!(
                row.min_nutrition_pct, p.min_nutrition_pct,
                "edge {} nutrition",
                p.edge_id
            );
        }
        let heal_rows = w.heals.rows();
        assert_eq!(
            heal_rows.len(),
            heals.len(),
            "one heal_location_row per RON location"
        );
        for h in &heals {
            let row = heal_rows
                .iter()
                .find(|r| r.location_id == h.location_id)
                .expect("heal row");
            assert_eq!(
                row.cost_item_id, h.cost_item_id,
                "heal {} cost_item_id",
                h.location_id
            );
        }
        let npc_rows = w.npcs.rows();
        assert_eq!(npc_rows.len(), npcs.len(), "one npc row per RON npc");
        for def in &npcs {
            let row = npc_rows
                .iter()
                .find(|r| r.npc_id == def.npc_id)
                .expect("npc row");
            assert_eq!(
                bytes(row),
                bytes(&super::super::npc_row_from_def(def, row.entity_id)),
                "npc {} must equal its def-derived row in full",
                def.npc_id
            );
        }
    }

    /// The version gate: with the stamp current a second sync writes NOTHING (a
    /// species row deleted after the first sync stays gone), and a stale stamp
    /// reseeds (it comes back).
    /// kills: the equal-version early return deleted (reseed every init) or
    /// inverted, the stamp written before the gate.
    #[test]
    fn nh_sync_content_skips_at_the_current_version_and_reseeds_a_stale_one() {
        let fx = fixture();
        let w = world(&fx);
        seed_config(&w, 0);
        sync(&fx);
        let victim = w.species.rows()[0].id;
        assert_eq!(w.species.remove(victim), 1, "removed one species row");

        sync(&fx);
        assert!(
            !w.species.rows().iter().any(|r| r.id == victim),
            "an equal-version sync must be a no-op, but species {victim} was reseeded"
        );
        assert_eq!(version(&w), CONTENT_VERSION);

        seed_config(&w, CONTENT_VERSION.wrapping_sub(1));
        sync(&fx);
        assert!(
            w.species.rows().iter().any(|r| r.id == victim),
            "a stale-version sync must reseed species {victim}"
        );
        assert_eq!(
            version(&w),
            CONTENT_VERSION,
            "the reseed restamps the version"
        );
    }

    fn ticks_by_zone(w: &World<'_>) -> Vec<(u32, u64)> {
        let mut v: Vec<(u32, u64)> = w.ticks.rows().iter().map(|t| (t.zone_id, t.id)).collect();
        v.sort_unstable();
        v
    }

    /// The ids of `zone`'s schedule rows.
    fn schedule_of(w: &World<'_>, zone: u32) -> Vec<u64> {
        ticks_by_zone(w)
            .into_iter()
            .filter(|(z, _)| *z == zone)
            .map(|(_, id)| id)
            .collect()
    }

    /// `init` on a fresh DB seeds the zones and arms no zone: nobody is in the
    /// world, so nothing recurring is scheduled for movement. The owner's
    /// `sync_content` (reseed path, then the equal-version skip path) leaves it so.
    /// The heartbeat is armed all the same.
    /// kills: init or sync_content arming every zone_def zone; the heartbeat
    /// disarmed in an empty world.
    #[test]
    fn nh_init_and_sync_content_arm_no_zone_in_an_empty_world() {
        let fx = fixture();
        let w = world(&fx);
        fx.run_as(owner(), crate::init);
        assert!(!w.zones.rows().is_empty(), "init seeds the shipped zones");
        assert_eq!(version(&w), CONTENT_VERSION, "init stamps the version");
        assert_eq!(ticks_by_zone(&w), vec![], "init arms no zone");
        seed_config(&w, 0);
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "reseed");
        assert_eq!(ticks_by_zone(&w), vec![], "a reseed arms no zone");
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "skip path");
        assert_eq!(ticks_by_zone(&w), vec![], "the skip path arms no zone");
        // The 60 s heartbeat is the only schedule in an empty world: its log line
        // is what tells the operator the whole server is alive when nobody is
        // playing. The playtest and export-bundle reapers have nothing to reap,
        // so neither has a schedule row.
        let beats = fx
            .table_keyed::<MrHeartbeatSchedule, u64>("mr_heartbeat_schedule", "id", |r| r.id)
            .rows();
        assert_eq!(
            beats.len(),
            1,
            "the heartbeat stays armed with nobody connected"
        );
        assert_eq!(
            beats[0].scheduled_at,
            spacetimedb::ScheduleAt::Interval(std::time::Duration::from_secs(60).into()),
            "every sixty seconds"
        );
        assert_eq!(
            playtest_wakes(&fx),
            vec![],
            "no playtest reaper run is armed"
        );
        assert_eq!(export_wakes(&fx), vec![], "no export reaper run is armed");
    }

    /// `module_info`'s rows as `(id, protocol, min_client_protocol)`, sorted.
    fn protocol_rows(w: &World<'_>) -> Vec<(u32, u32, u32)> {
        let mut v: Vec<(u32, u32, u32)> = w
            .module_info
            .rows()
            .iter()
            .map(|r| (r.id, r.protocol, r.min_client_protocol))
            .collect();
        v.sort_unstable();
        v
    }

    /// The one row the module's own numbers make.
    fn the_modules_numbers() -> Vec<(u32, u32, u32)> {
        vec![(0, PROTOCOL_VERSION, MIN_CLIENT_PROTOCOL)]
    }

    /// Row 0 holding numbers that can never equal the module's.
    fn other_numbers() -> ModuleInfo {
        ModuleInfo {
            id: 0,
            protocol: PROTOCOL_VERSION.wrapping_add(7),
            min_client_protocol: MIN_CLIENT_PROTOCOL.wrapping_add(3),
        }
    }

    /// Row 0 as an OLDER module left it: both numbers lower than the module's.
    fn older_numbers() -> ModuleInfo {
        ModuleInfo {
            id: 0,
            protocol: PROTOCOL_VERSION.wrapping_sub(1),
            min_client_protocol: MIN_CLIENT_PROTOCOL.wrapping_sub(1),
        }
    }

    /// Every stored `module_info` row's BSATN bytes.
    fn module_info_bytes(w: &World<'_>) -> Vec<Vec<u8>> {
        w.module_info.rows().iter().map(bytes).collect()
    }

    /// `init` on an empty database leaves exactly one `module_info` row: id 0, the
    /// module's `PROTOCOL_VERSION` and `MIN_CLIENT_PROTOCOL`.
    /// kills: no `ensure_module_info` in `init`; the numbers swapped or hard-coded; a
    /// row at another id.
    #[test]
    fn init_on_an_empty_database_records_the_modules_protocol_numbers() {
        let fx = fixture();
        let w = world(&fx);
        assert_eq!(protocol_rows(&w), vec![], "precondition: an empty database");
        fx.run_as(owner(), crate::init);
        assert_eq!(
            protocol_rows(&w),
            the_modules_numbers(),
            "init records exactly one row holding the module's protocol numbers"
        );
    }

    /// The owner's `sync_content` writes the module's numbers into exactly one row from
    /// a missing row, from a row holding higher numbers and from a row holding lower
    /// numbers (an older module's), on the reseed path (a stale `config.content_version`)
    /// and on the skip path (a current one, left untouched before the call).
    /// kills: the restore placed inside `sync_content_inner`'s version gate (the skip
    /// path never restores); an insert-only restore (the other numbers stay); a
    /// delete-and-forget; an ordered (`<=`) comparison that treats an older row as
    /// current; no restore in `sync_content` at all.
    #[test]
    fn sync_content_restores_the_protocol_numbers_on_the_reseed_and_the_skip_path() {
        for reseed in [true, false] {
            for (state, start) in [
                ("no row", None),
                ("a row holding higher numbers", Some(other_numbers())),
                ("a row holding lower numbers", Some(older_numbers())),
            ] {
                let path = if reseed { "reseed path" } else { "skip path" };
                let fx = fixture();
                let w = world(&fx);
                fx.run_as(owner(), crate::init);
                w.module_info.remove(0);
                if let Some(row) = &start {
                    w.module_info.seed(row);
                }
                assert_ne!(
                    protocol_rows(&w),
                    the_modules_numbers(),
                    "precondition ({path}, {state}): the row does not hold the module's numbers"
                );
                if reseed {
                    seed_config(&w, 0);
                } else {
                    assert_eq!(
                        version(&w),
                        CONTENT_VERSION,
                        "precondition ({path}, {state}): the version is current"
                    );
                }
                assert_eq!(
                    fx.run_as(owner(), crate::sync_content),
                    Ok(()),
                    "{path}, {state}: the owner's sync_content"
                );
                assert_eq!(
                    protocol_rows(&w),
                    the_modules_numbers(),
                    "{path}, {state}: exactly one row holding the module's numbers"
                );
                assert_eq!(version(&w), CONTENT_VERSION, "{path}, {state}: version");
            }
        }
    }

    /// On the dev-enforcing build the world's owner, with no token and no `world_account`
    /// row, runs `sync_content` to the end.
    #[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
    mod acs6_enforcing_sync_content {
        use super::{
            other_numbers, owner, protocol_rows, seed_config, the_modules_numbers, version, world,
        };
        use crate::CONTENT_VERSION;

        /// A stale version, a missing species row and foreign protocol numbers: the owner who
        /// is not entitled reseeds the content, stamps the version and restores the numbers.
        ///
        /// kills: an ownership check at the head of `sync_content` (the owner who does not
        /// own the game cannot publish content to its own world).
        #[test]
        fn sync_content_by_the_owner_who_does_not_own_the_game_reseeds_and_stamps_lpw36_2() {
            let fx = crate::native_host_tests::fixture();
            let w = world(&fx);
            fx.run_as(owner(), crate::init);
            let victim = w.species.rows()[0].id;
            assert_eq!(
                w.species.remove(victim),
                1,
                "fixture: one species row removed"
            );
            w.module_info.remove(0);
            w.module_info.seed(&other_numbers());
            seed_config(&w, 0);
            assert!(
                !fx.run_as(owner(), |ctx| {
                    crate::accounts::entitled(ctx, &crate::accounts::BUILD_PROFILE)
                }),
                "fixture: the owner is not entitled on this build"
            );

            assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()));
            assert_eq!(version(&w), CONTENT_VERSION, "the version is stamped");
            assert!(
                w.species.rows().iter().any(|r| r.id == victim),
                "the reseed restores species {victim}"
            );
            assert_eq!(
                w.species.rows().len(),
                game_core::load_species().expect("species RON").len(),
                "one species row per RON species"
            );
            assert_eq!(
                protocol_rows(&w),
                the_modules_numbers(),
                "the module's protocol numbers are restored"
            );
        }
    }

    /// With the numbers already current, the owner's `sync_content` writes no
    /// `module_info` row on the skip path nor on the reseed path, and the row's bytes
    /// stay as they were. The read count proves the table is registered and was
    /// consulted, so the zero write count is not an unregistered table.
    /// kills: an unconditional update (a byte-identical write still tells every
    /// subscriber); a delete-then-insert restore.
    #[test]
    fn sync_content_writes_no_module_info_row_when_the_numbers_are_current() {
        let fx = fixture();
        let w = world(&fx);
        fx.run_as(owner(), crate::init);
        assert_eq!(
            protocol_rows(&w),
            the_modules_numbers(),
            "precondition: init recorded the module's numbers"
        );
        let before = module_info_bytes(&w);
        for (path, reseed) in [("skip path", false), ("reseed path", true)] {
            if reseed {
                seed_config(&w, 0);
            }
            fx.reset_writes();
            fx.reset_reads();
            assert_eq!(
                fx.run_as(owner(), crate::sync_content),
                Ok(()),
                "{path}: the owner's sync_content"
            );
            assert_eq!(
                fx.writes_to("module_info"),
                0,
                "{path}: no module_info write when the row already holds the module's numbers"
            );
            assert!(
                fx.rows_read("module_info") >= 1,
                "{path}: sync_content read module_info (asked {:?})",
                fx.requested_indexes()
            );
            assert_eq!(
                module_info_bytes(&w),
                before,
                "{path}: the row is unchanged"
            );
        }
    }

    /// A refused `sync_content` (a caller that is not the owner; an unregistered,
    /// all-zero owner) leaves a row holding other numbers byte-for-byte as seeded and
    /// makes no `module_info` write. The owner's call over the same start is the
    /// positive control: `Ok`, one in-place update, the module's numbers restored.
    /// kills: the restore placed before either refusal.
    #[test]
    fn sync_content_refused_leaves_the_protocol_numbers_untouched() {
        let stranger = Identity::from_byte_array([78u8; 32]);
        let zero = Identity::from_byte_array([0u8; 32]);
        // (case, config.owner_identity, caller, refused)
        for (case, registered, caller, refused) in [
            ("a caller that is not the owner", owner(), stranger, true),
            ("an all-zero registered owner", zero, zero, true),
            ("the owner (positive control)", owner(), owner(), false),
        ] {
            let fx = fixture();
            let w = world(&fx);
            fx.run_as(owner(), crate::init);
            w.config.remove(0);
            w.config.seed(&Config {
                id: 0,
                content_version: CONTENT_VERSION,
                owner_identity: registered,
            });
            w.module_info.remove(0);
            w.module_info.seed(&other_numbers());
            let seeded = module_info_bytes(&w);
            assert_eq!(seeded, vec![bytes(&other_numbers())], "{case}: seeded");
            fx.reset_writes();
            let got = fx.run_as(caller, crate::sync_content);
            if refused {
                assert!(got.is_err(), "{case}: refused, got {got:?}");
                assert_eq!(
                    fx.writes_to("module_info"),
                    0,
                    "{case}: a refused call writes no module_info row"
                );
                assert_eq!(
                    module_info_bytes(&w),
                    seeded,
                    "{case}: the row is as seeded"
                );
            } else {
                assert_eq!(got, Ok(()), "{case}");
                assert_eq!(
                    protocol_rows(&w),
                    the_modules_numbers(),
                    "{case}: the module's numbers are restored"
                );
                assert_eq!(
                    fx.writes_to("module_info"),
                    1,
                    "{case}: one in-place update"
                );
            }
        }
    }

    /// Every playtest reaper schedule row as its one-shot fire time in ms
    /// (`None` = an interval row).
    fn playtest_wakes(fx: &Fixture) -> Vec<Option<i64>> {
        fx.table_keyed::<PlaytestReaperSchedule, u64>("playtest_reaper_schedule", "id", |r| r.id)
            .rows()
            .iter()
            .map(|s| crate::playtest::one_shot_ms(&s.scheduled_at))
            .collect()
    }

    fn export_wakes(fx: &Fixture) -> Vec<Option<i64>> {
        fx.table_keyed::<ExportBundleReaperSchedule, u64>(
            "export_bundle_reaper_schedule",
            "id",
            |r| r.id,
        )
        .rows()
        .iter()
        .map(|s| crate::playtest::one_shot_ms(&s.scheduled_at))
        .collect()
    }

    /// A republish over a world whose schema ran the two reapers and the
    /// heartbeat on interval rows. `sync_content` — on the reseed path and on
    /// the skip path — removes the reapers' interval rows and re-creates none;
    /// with nothing to reap it leaves no row, and with rows waiting it leaves
    /// exactly one one-shot per reaper at the oldest row's expiry. The
    /// heartbeat's interval row is kept as it is, id included.
    /// kills: a reaper interval row kept or re-created by init / sync_content;
    /// a one-shot armed for an empty table; pending rows left with no run; a
    /// second row on a repeat sync; the heartbeat converted or re-minted.
    #[test]
    fn nh_sync_content_converges_legacy_interval_reapers_to_on_demand() {
        use crate::schema::ExportBundle;
        use spacetimedb::{ScheduleAt, Timestamp};
        const NOW: i64 = 1_700_000_000_000;
        const TTL: i64 = 604_800_000;
        let fx = fixture();
        let w = world(&fx);
        let playtest_rows =
            fx.table_keyed::<PlaytestReaperSchedule, u64>("playtest_reaper_schedule", "id", |r| {
                r.id
            });
        let export_rows = fx.table_keyed::<ExportBundleReaperSchedule, u64>(
            "export_bundle_reaper_schedule",
            "id",
            |r| r.id,
        );
        let beats =
            fx.table_keyed::<MrHeartbeatSchedule, u64>("mr_heartbeat_schedule", "id", |r| r.id);
        let events = fx.table_keyed::<crate::playtest::PlaytestEvent, u64>(
            "playtest_event",
            "event_id",
            |r| r.event_id,
        );
        let bundles = fx.table_keyed::<ExportBundle, i64>("export_bundle", "created_at_ms", |r| {
            r.created_at_ms
        });
        let at = Timestamp::from_micros_since_unix_epoch(NOW * 1000);
        fx.run_as_at(owner(), at, crate::init);
        let beat_before = beats.rows();
        assert_eq!(beat_before.len(), 1);
        let every = |secs: u64| ScheduleAt::Interval(std::time::Duration::from_secs(secs).into());
        let seed_legacy = || {
            for id in [700, 701] {
                playtest_rows.seed(&PlaytestReaperSchedule {
                    id,
                    scheduled_at: every(300),
                });
            }
            export_rows.seed(&ExportBundleReaperSchedule {
                id: 800,
                scheduled_at: every(3600),
            });
        };
        let sync = |reseed: bool| {
            if reseed {
                seed_config(&w, 0);
            }
            assert_eq!(fx.run_as_at(owner(), at, crate::sync_content), Ok(()));
        };

        // Nothing to reap: the interval rows go and nothing replaces them.
        for reseed in [true, false] {
            seed_legacy();
            sync(reseed);
            assert_eq!(playtest_wakes(&fx), vec![], "reseed={reseed}");
            assert_eq!(export_wakes(&fx), vec![], "reseed={reseed}");
        }

        // Rows waiting: one one-shot each, at the oldest row's expiry.
        let player = Identity::from_byte_array([0x31; 32]);
        for (event_id, created_at_ms) in [(1, NOW - 50), (2, NOW - 9_000)] {
            events.seed(&crate::playtest::PlaytestEvent {
                event_id,
                identity: player,
                kind: 1,
                created_at_ms,
                battle_id: 0,
                species_id: 1,
                hp_permille: 500,
                bait_item_id: 0,
                success: false,
            });
        }
        for (chunk_id, created_at_ms) in [(1, NOW - 20), (2, NOW - 4_000), (3, NOW - 4_000)] {
            bundles.seed(&ExportBundle {
                chunk_id,
                owner_identity: player,
                request_id: created_at_ms as u64,
                table_name: "monster".to_string(),
                chunk_index: 0,
                total_chunks: 1,
                payload_json: "{}".to_string(),
                created_at_ms,
            });
        }
        for reseed in [true, false, false] {
            seed_legacy();
            sync(reseed);
            assert_eq!(
                playtest_wakes(&fx),
                vec![Some(NOW - 9_000 + TTL)],
                "reseed={reseed}"
            );
            assert_eq!(
                export_wakes(&fx),
                vec![Some(NOW - 4_000 + TTL)],
                "reseed={reseed}"
            );
        }
        fx.reset_writes();
        sync(false);
        assert_eq!(fx.writes_to("playtest_reaper_schedule"), 0, "already armed");
        assert_eq!(fx.writes_to("export_bundle_reaper_schedule"), 0);

        let beat_after = beats.rows();
        assert_eq!(beat_after.len(), 1, "one heartbeat row throughout");
        assert_eq!(beat_after[0].id, beat_before[0].id, "the same row");
        assert_eq!(
            beat_after[0].scheduled_at,
            every(60),
            "still a 60 s interval"
        );
    }

    // --- init and sync_content arm the battle_summary reaper ---------------------

    /// The spec's cap on `battle_summary` rows and the reaper's retry delay, as
    /// literals (never the module's constants).
    const SR7_CAP: u64 = 100_000;
    const SR7_RETRY_MS: i64 = 300_000;
    const SR7_NOW: i64 = 1_700_000_000_000;

    fn sr7_at(ms: i64) -> spacetimedb::Timestamp {
        spacetimedb::Timestamp::from_micros_since_unix_epoch(ms * 1000)
    }

    /// A finished wild battle's summary row.
    fn sr7_summary(battle_id: u64) -> crate::schema::BattleSummary {
        crate::schema::BattleSummary {
            battle_id,
            player_identity: Identity::from_byte_array([0x52; 32]),
            opponent_identity: crate::WILD_IDENTITY,
            kind: game_core::tactics::tuning::BattleKind::Wild,
            outcome: game_core::BattleOutcome::SideAWins,
            rounds: 4,
            wall_ms: 60_000,
            idle_ms_a: 0,
            idle_ms_b: 0,
            windows_histogram: vec![],
            autopasses: 0,
            recruit_attempts: 0,
            recruit_successes: 0,
            weaken_first: false,
            items_used: 0,
            damage_dealt_a: 0,
            damage_dealt_b: 0,
            hits: 0,
            misses: 0,
            unit_turns_prequeued: 0,
            unit_turns_live: 0,
            halted_plans: 0,
            se_kos_after_r1: 0,
            kos_after_r1: 0,
            end_how: None,
        }
    }

    /// `n` summary rows with non-contiguous ids `1 000 + 3·i`, highest first.
    fn sr7_seed_summaries(w: &World<'_>, n: u64) {
        for i in (0..n).rev() {
            w.summaries.seed(&sr7_summary(1_000 + 3 * i));
        }
    }

    /// Every battle_summary reaper schedule row as (id, one-shot fire ms; `None` = an
    /// interval row), by id.
    fn sr7_wakes(w: &World<'_>) -> Vec<(u64, Option<i64>)> {
        let mut v: Vec<(u64, Option<i64>)> = w
            .summary_reaper
            .rows()
            .iter()
            .map(|s| (s.id, crate::playtest::one_shot_ms(&s.scheduled_at)))
            .collect();
        v.sort_unstable();
        v
    }

    /// `init` over a `battle_summary` already one row past the cap arms exactly one
    /// reaper run, a one-shot five minutes out.
    ///
    /// kills: the ensure call missing from `init`; the run armed at once, at the wrong
    /// delay, as an interval row, or twice.
    #[test]
    fn sr7_5_init_over_the_cap_arms_exactly_one_reaper_run() {
        let fx = fixture();
        let w = world(&fx);
        sr7_seed_summaries(&w, SR7_CAP + 1);
        fx.run_as_at(owner(), sr7_at(SR7_NOW), crate::init);
        let armed = sr7_wakes(&w);
        assert_eq!(armed.len(), 1, "exactly one run: {armed:?}");
        assert_eq!(
            armed[0].1,
            Some(SR7_NOW + SR7_RETRY_MS),
            "a one-shot five minutes out"
        );
    }

    /// `sync_content` (the owner's republish step, here on its equal-version skip
    /// path) brings the reaper's schedule in line with `battle_summary`. `init` over an
    /// empty table arms nothing; at exactly the cap a sync leaves no run, removing a
    /// stale one that an over-the-cap ensure would keep; one row past the cap with
    /// nothing armed it arms exactly one, five minutes out; a repeat sync keeps that
    /// run and writes no schedule row.
    ///
    /// kills: the ensure call missing from `sync_content`, or reached only on its
    /// reseed path; `>=` for `>` on the cap; a stale row left at the cap; a run armed
    /// for an empty table; a fresh schedule row written by every sync.
    #[test]
    fn sr7_5_sync_content_arms_one_run_over_the_cap_and_none_at_it() {
        use crate::summary_reaper::BattleSummaryReaperSchedule;
        use spacetimedb::ScheduleAt;
        let fx = fixture();
        let w = world(&fx);
        let sync = |ms: i64| {
            assert_eq!(
                fx.run_as_at(owner(), sr7_at(ms), crate::sync_content),
                Ok(())
            );
        };
        fx.run_as_at(owner(), sr7_at(SR7_NOW), crate::init);
        assert_eq!(
            sr7_wakes(&w),
            vec![],
            "init over an empty table arms nothing"
        );

        sr7_seed_summaries(&w, SR7_CAP);
        w.summary_reaper.seed(&BattleSummaryReaperSchedule {
            id: 900,
            scheduled_at: ScheduleAt::Time(sr7_at(SR7_NOW + 1_000)),
        });
        sync(SR7_NOW);
        assert_eq!(
            sr7_wakes(&w),
            vec![],
            "exactly at the cap: no run, and the stale row is removed"
        );

        w.summaries.seed(&sr7_summary(9_000_000));
        sync(SR7_NOW);
        let armed = sr7_wakes(&w);
        assert_eq!(
            armed.len(),
            1,
            "one over the cap, nothing armed: exactly one run: {armed:?}"
        );
        assert_eq!(
            armed[0].1,
            Some(SR7_NOW + SR7_RETRY_MS),
            "a one-shot five minutes out"
        );

        fx.reset_writes();
        sync(SR7_NOW + 5);
        assert_eq!(sr7_wakes(&w), armed, "a repeat sync keeps the armed run");
        assert_eq!(
            fx.writes_to("battle_summary_reaper_schedule"),
            0,
            "and writes no schedule row"
        );
    }

    /// A republish over a world whose schema armed every zone, with one player
    /// connected: `sync_content` keeps every existing schedule row and its id
    /// (the occupied zone keeps ticking; an empty zone's own next tick removes
    /// its row), drops a row whose zone is gone, and re-arms the occupied zone
    /// when its row was lost — exactly once, on both the reseed and the skip path.
    /// kills: ensure_zone_schedules dropped from sync_content (the lost row is
    /// never restored, the orphan row survives), a reconcile that deletes empty
    /// zones' rows or re-mints ids, a second row for the occupied zone, a
    /// reconcile that reads the wrong character for a player.
    #[test]
    fn nh_sync_content_converges_a_world_that_armed_every_zone() {
        use crate::schema::Player;
        use spacetimedb::ScheduleAt;
        let fx = fixture();
        let w = world(&fx);
        let players = fx
            .table::<Player>("player", "identity", |r| r.identity)
            .scannable();
        fx.run_as(owner(), crate::init);
        let mut zones: Vec<u32> = w.zones.rows().iter().map(|z| z.zone_id).collect();
        zones.sort_unstable();
        assert!(zones.len() >= 2, "the shipped world has at least two zones");
        let occupied = zones[1];
        const GONE_ZONE: u32 = 9_999;
        assert!(!zones.contains(&GONE_ZONE));
        // The upgraded world: one row per zone, one for a zone that no longer
        // exists, and a player standing in `occupied` (the NPCs `init` seeded
        // are characters that belong to no player).
        let row = |id: u64, zone_id: u32| MovementTickSchedule {
            id,
            zone_id,
            scheduled_at: ScheduleAt::Interval(std::time::Duration::from_millis(200).into()),
        };
        for (i, &z) in zones.iter().enumerate() {
            w.ticks.seed(&row(100 + i as u64, z));
        }
        w.ticks.seed(&row(900, GONE_ZONE));
        const PLAYER_ENTITY: u64 = 70_000;
        let ch = |entity_id: u64, zone_id: u32| Character {
            entity_id,
            zone_id,
            tile_x: 1,
            tile_y: 1,
            facing: game_core::Direction::South,
            action: game_core::ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        };
        fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .seed(&ch(PLAYER_ENTITY, occupied));
        players.seed(&Player {
            identity: Identity::from_byte_array([0xA1; 32]),
            entity_id: PLAYER_ENTITY,
            name: "Ada".to_string(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        let before: Vec<(u32, u64)> = ticks_by_zone(&w)
            .into_iter()
            .filter(|(z, _)| *z != GONE_ZONE)
            .collect();

        seed_config(&w, 0);
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "reseed");
        assert_eq!(
            ticks_by_zone(&w),
            before,
            "every live zone keeps its row and id; the gone zone's row is removed"
        );

        // The occupied zone's row is lost: the skip path restores exactly one.
        let lost = schedule_of(&w, occupied);
        assert_eq!(w.ticks.remove(lost[0]), 1);
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "skip path");
        let healed = schedule_of(&w, occupied);
        assert_eq!(healed.len(), 1, "the occupied zone is armed exactly once");
        assert!(
            before
                .iter()
                .filter(|(z, _)| *z != occupied)
                .all(|t| ticks_by_zone(&w).contains(t)),
            "the other zones keep their rows and ids"
        );
        assert_eq!(ticks_by_zone(&w).len(), zones.len(), "no row is added");

        let settled = ticks_by_zone(&w);
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "again");
        assert_eq!(ticks_by_zone(&w), settled, "a further sync changes nothing");
    }

    /// A half-orphan npc row (no character) is repaired into a fresh PAIR: the
    /// re-inserted npc row carries the NEW character's entity_id, never the
    /// orphan id.
    ///
    /// kills: the repaired npc row keeping the planner's entity_id instead of
    /// the freshly minted character's.
    #[test]
    fn nh_sync_repairs_a_half_orphan_npc_onto_its_new_character() {
        let fx = fixture();
        let w = world(&fx);
        let defs = game_core::load_npc_defs().expect("npc RON");
        let def = &defs[0];
        const ORPHAN: u64 = 9_999;
        w.npcs.seed(&super::super::npc_row_from_def(def, ORPHAN));
        super::super::sync_npc_entities_from(&fx.ctx(), &defs);
        let rows: Vec<Npc> = w
            .npcs
            .rows()
            .into_iter()
            .filter(|n| n.npc_id == def.npc_id)
            .collect();
        assert_eq!(rows.len(), 1, "one npc row for `{}`", def.npc_id);
        let e = rows[0].entity_id;
        assert_ne!(e, ORPHAN, "the orphan id is retired");
        let chars = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .rows();
        assert!(
            chars.iter().any(|c| c.entity_id == e),
            "the repaired npc row points at a live character (entity {e})"
        );
    }

    /// The time of the sync under test: equal to no seeded field.
    const P1_T: i64 = 1_700_000_123_457;
    /// The stamp every pre-existing character row is seeded with.
    const P1_SENTINEL: i64 = 11;
    /// The `move_started_at_ms` seeded on pre-existing character rows.
    const P1_STARTED: i64 = 5;

    fn p1_chars(fx: &Fixture) -> Handle<'_, Character, u64> {
        fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
    }

    fn p1_char(fx: &Fixture, entity_id: u64) -> Character {
        p1_chars(fx)
            .rows()
            .into_iter()
            .find(|c| c.entity_id == entity_id)
            .expect("a character row")
    }

    /// The NPC sync at [`P1_T`].
    fn p1_sync(fx: &Fixture, defs: &[game_core::NpcDef]) {
        let ctx = fx.ctx_at(spacetimedb::Timestamp::from_micros_since_unix_epoch(
            P1_T * 1_000,
        ));
        super::super::sync_npc_entities_from(&ctx, defs);
    }

    /// `def`'s live pair under `entity_id`, its character stamped with the sentinel; `drift`
    /// gives the character a sprite the def does not name, so the sync updates it.
    fn p1_seed_pair(
        fx: &Fixture,
        w: &World<'_>,
        def: &game_core::NpcDef,
        entity_id: u64,
        drift: bool,
    ) {
        w.npcs.seed(&super::super::npc_row_from_def(def, entity_id));
        let spawn = super::super::spawn_character_from_def(def, entity_id);
        let sprite_id = if drift {
            spawn.sprite_id.wrapping_add(1)
        } else {
            spawn.sprite_id
        };
        p1_chars(fx).seed(&Character {
            sprite_id,
            move_started_at_ms: P1_STARTED,
            written_at_ms: P1_SENTINEL,
            ..spawn
        });
    }

    /// Every NPC character the sync inserts is stamped with the sync's time.
    #[test]
    fn nh_sync_inserts_npc_characters_stamped_with_the_sync_time_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        let defs = game_core::load_npc_defs().expect("npc RON");
        assert!(
            !defs.is_empty(),
            "PRECONDITION: the shipped content has NPCs"
        );
        p1_sync(&fx, &defs);
        let npcs = w.npcs.rows();
        assert_eq!(npcs.len(), defs.len(), "PRECONDITION: one pair per def");
        for n in npcs {
            assert_eq!(
                p1_char(&fx, n.entity_id).written_at_ms,
                P1_T,
                "the inserted character of `{}`",
                n.npc_id
            );
        }
    }

    /// An NPC character the sync updates is stamped with the sync's time; its
    /// `move_started_at_ms` is kept.
    #[test]
    fn nh_sync_updates_an_npc_character_stamped_with_the_sync_time_wr261204p_1() {
        const E: u64 = 900_001;
        let fx = fixture();
        let w = world(&fx);
        let defs = game_core::load_npc_defs().expect("npc RON");
        let def = &defs[0];
        p1_seed_pair(&fx, &w, def, E, true);
        p1_sync(&fx, &defs);
        let ch = p1_char(&fx, E);
        assert_eq!(
            ch.sprite_id, def.sprite_id,
            "PRECONDITION: updated in place"
        );
        assert_eq!(
            (ch.written_at_ms, ch.move_started_at_ms),
            (P1_T, P1_STARTED)
        );
    }

    /// A half-orphan NPC repaired by the sync gets a character stamped with the sync's time.
    #[test]
    fn nh_sync_repairs_a_half_orphan_with_a_character_stamped_with_the_sync_time_wr261204p_1() {
        const ORPHAN: u64 = 9_999;
        let fx = fixture();
        let w = world(&fx);
        let defs = game_core::load_npc_defs().expect("npc RON");
        let def = &defs[0];
        w.npcs.seed(&super::super::npc_row_from_def(def, ORPHAN));
        p1_sync(&fx, &defs);
        let repaired = w
            .npcs
            .rows()
            .into_iter()
            .find(|n| n.npc_id == def.npc_id)
            .expect("the repaired npc row");
        assert_ne!(repaired.entity_id, ORPHAN, "PRECONDITION: repaired");
        assert_eq!(p1_char(&fx, repaired.entity_id).written_at_ms, P1_T);
    }

    /// An NPC whose pair needs no change is not written and keeps its stamp, while a drifted
    /// one in the same sync is stamped.
    #[test]
    fn nh_sync_leaves_an_unchanged_npcs_stamp_and_stamps_a_drifted_one_wr261204p_1() {
        const KEPT: u64 = 900_001;
        const DRIFTED: u64 = 900_002;
        let fx = fixture();
        let w = world(&fx);
        let defs = game_core::load_npc_defs().expect("npc RON");
        assert!(
            defs.len() >= 2,
            "PRECONDITION: the shipped content has two NPCs"
        );
        p1_seed_pair(&fx, &w, &defs[0], KEPT, false);
        p1_seed_pair(&fx, &w, &defs[1], DRIFTED, true);
        p1_sync(&fx, &defs);
        assert_eq!(
            (
                p1_char(&fx, KEPT).written_at_ms,
                p1_char(&fx, DRIFTED).written_at_ms
            ),
            (P1_SENTINEL, P1_T)
        );
    }

    /// A heal location whose item cost has a zero quantity is a content error
    /// and is NOT seeded; a well-formed item-cost location beside it is.
    ///
    /// kills: the zero-quantity guard inverted (the good row skipped, the bad
    /// one seeded).
    #[test]
    fn nh_seed_heal_locations_skips_an_item_cost_with_zero_quantity() {
        let fx = fixture();
        let w = world(&fx);
        let def = |location_id: u32, cost_qty: u32| game_core::HealLocationDef {
            location_id,
            zone_id: 0,
            tile_x: 1,
            tile_y: 1,
            cost_item_id: Some(3),
            cost_qty,
            cooldown_ms: 1_000,
            cost_currency: 0,
        };
        super::super::seed_heal_locations_from(&fx.ctx(), &[def(41, 2), def(42, 0)]);
        let mut ids: Vec<u32> = w.heals.rows().iter().map(|h| h.location_id).collect();
        ids.sort_unstable();
        assert_eq!(ids, vec![41], "only the well-formed item-cost location");
    }

    /// The zone_def upsert repairs a stale row whose name, width OR height alone
    /// drifted from the RON registry — each field on its own triggers the update.
    ///
    /// kills: any comparison in the upsert's change test inverted, or either
    /// `||` narrowed to `&&` (a single-field drift is then left in place).
    #[test]
    fn nh_sync_content_repairs_a_zone_def_drifted_in_any_one_field() {
        let zones = game_core::load_zones().expect("zones RON");
        let z = &zones[0];
        let base = || ZoneDefRow {
            zone_id: z.id,
            name: z.name.clone(),
            width: z.width,
            height: z.height,
        };
        let drifted = [
            (
                "name",
                ZoneDefRow {
                    name: format!("{}-stale", z.name),
                    ..base()
                },
            ),
            (
                "width",
                ZoneDefRow {
                    width: z.width + 1,
                    ..base()
                },
            ),
            (
                "height",
                ZoneDefRow {
                    height: z.height + 1,
                    ..base()
                },
            ),
        ];
        for (label, stale) in drifted {
            let fx = fixture();
            let w = world(&fx);
            seed_config(&w, 0);
            w.zones.seed(&stale);
            sync(&fx);
            let row = w
                .zones
                .rows()
                .into_iter()
                .find(|r| r.zone_id == z.id)
                .expect("zone row");
            assert_eq!(bytes(&row), bytes(&base()), "{label} drift repaired");
        }
    }

    /// qf-3 (QF3.2, the content-resync leg): the re-derive pass of a stale-version
    /// sync rewrites every `monster_pub` row through `pub_from_monster`, so each
    /// pub keeps ITS OWN monster's care cooldown anchor. Two stale monsters with
    /// distinct nonzero anchors (one negative) are seeded with pubs written as if
    /// before the column existed (anchor 0) and with a deliberately wrong
    /// `stat_hp` (1), then one sync: each pub ends with its own monster's anchor
    /// and the recomputed `stat_hp`, which proves the pass really rewrote the row
    /// and took the anchor FROM THE MONSTER ROW (the legacy-row backfill), so the
    /// anchor clauses cannot pass on the seed.
    ///
    /// kills: a post-constructor `pub_row.last_care_at_ms = 0;` after the
    /// `pub_from_monster` call in the re-derive pass (content.rs
    /// `sync_content_inner`), CI-clean before this test because no content
    /// fixture seeded a nonzero anchor (every owner's Care would read READY after
    /// each content resync while the server still refuses it); an anchor taken
    /// from the other monster's row; a pass that keeps the OLD pub row's anchor
    /// (`find` then copy) — the pre-column rows would never backfill; and a pass
    /// that stops rewriting the pub.
    /// Passes on the current tree BY CONSTRUCTION (the pass builds the pub through
    /// `pub_from_monster`, which copies the anchor verbatim): its teeth are the
    /// planted mutant above, watched failing by the orchestrator, then reverted.
    #[test]
    fn nh_sync_content_rederive_preserves_the_care_anchor_on_monster_pub() {
        const ANCHOR_11: i64 = 1_750_000_000_123;
        const ANCHOR_12: i64 = -42;
        let fx = fixture();
        let w = world(&fx);
        seed_config(&w, 0);
        // Idempotent re-registration (native_host_tests `table_keyed`): the very
        // indexes `world` registered, handed back to seed and read the two tables.
        let monsters = fx.table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id);
        let pubs = fx.table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id);
        let species = game_core::load_species().expect("species RON");
        assert!(
            species.iter().any(|s| s.id == 1),
            "fixture: the shipped species 1 the stale monsters are seeded as must exist, \
             or the re-derive pass skips them"
        );

        let mut m11 = super::make_stale_monster(11, owner(), 1);
        m11.last_care_at_ms = ANCHOR_11;
        m11.party_slot = 0;
        let mut m12 = super::make_stale_monster(12, owner(), 1);
        m12.last_care_at_ms = ANCHOR_12;
        m12.party_slot = 1;
        for m in [&m11, &m12] {
            monsters.seed(m);
            let mut stale_pub = pub_from_monster(m, 0);
            stale_pub.stat_hp = 1; // a deliberately wrong derived field
            stale_pub.last_care_at_ms = 0; // a pub row written before the anchor column existed
            pubs.seed(&stale_pub);
        }
        let seeded = pubs.rows();
        assert_eq!(seeded.len(), 2, "fixture: two pubs seeded");
        assert!(
            seeded.iter().all(|p| p.stat_hp == 1),
            "fixture: every seeded pub carries the wrong stat_hp"
        );
        assert!(
            seeded.iter().all(|p| p.last_care_at_ms == 0),
            "fixture: every seeded pub carries the pre-column anchor 0, not its monster's"
        );

        sync(&fx);

        assert_eq!(
            version(&w),
            CONTENT_VERSION,
            "the stale-version sync stamps CONTENT_VERSION"
        );
        let monster_rows = monsters.rows();
        let pub_rows = pubs.rows();
        assert_eq!(monster_rows.len(), 2, "still two monster rows");
        assert_eq!(
            pub_rows.len(),
            2,
            "still two pub rows (rewritten, not added)"
        );
        for (id, anchor) in [(11_u64, ANCHOR_11), (12_u64, ANCHOR_12)] {
            let m = monster_rows
                .iter()
                .find(|r| r.monster_id == id)
                .expect("monster row");
            let p = pub_rows
                .iter()
                .find(|r| r.monster_id == id)
                .expect("pub row");
            assert_eq!(
                m.last_care_at_ms, anchor,
                "monster {id}: the re-derive pass keeps the private anchor"
            );
            assert_ne!(
                p.stat_hp, 1,
                "monster {id}: the pass rewrote the pub (its stat_hp is no longer the seeded 1)"
            );
            assert_eq!(
                p.stat_hp, m.stat_hp,
                "monster {id}: the rewritten pub carries the recomputed stat_hp"
            );
            assert_ne!(
                p.last_care_at_ms, 0,
                "monster {id}: the rewritten pub's care anchor was zeroed (the owner's Care \
                 would read ready while the server refuses it)"
            );
            assert_eq!(
                p.last_care_at_ms, anchor,
                "monster {id}: the rewritten pub carries its OWN monster's anchor"
            );
        }
    }

    // --- sr-4b.5: init and sync_content fill the leaderboard membership ----------
    //
    // SOURCE OF TRUTH: specs/monster-realm-v2/M-scale-readiness.spec.md §sr-4b.5: WHEN `init`
    // or `sync_content` runs over 150 profiles and an empty `leaderboard_top`, the table holds
    // the true top 100 when it returns (a database published over existing profiles is filled
    // at once). The oracle is `native_host_tests::ladder_oracle`, an independent sort.

    /// The spec's board size (`decision-defaulted:leaderboard-top-k=100`), as a literal.
    const SR4B_K: usize = 100;

    fn sr4b_id(n: u8) -> Identity {
        Identity::from_byte_array([n; 32])
    }

    /// Seeds 150 profiles `[n; 32]`, n = 1..=150, and returns their handle. Ratings fall in
    /// groups of three, 250 down to -250 (`250 - 10 * (n / 3)`), so many rows tie and a third of
    /// them are negative. The boundary is a three-way tie at -80 (n = 99, 100, 101, the 99th to
    /// the 101st): "Abe" (101) ranks first on the name, then the two "Mira" rows by identity,
    /// so 101 and 99 are members and 100 is the first row out. Every other name recurs.
    fn sr4b_seed_150(fx: &Fixture) -> Handle<'_, crate::schema::Profile> {
        let profiles = fx
            .table::<crate::schema::Profile>("profile", "identity", |r| r.identity)
            .scannable()
            .unique();
        for n in 1u8..=150 {
            let name = match n {
                99 | 100 => "Mira".to_string(),
                101 => "Abe".to_string(),
                _ => format!("P{}", n % 17),
            };
            profiles.seed(&crate::schema::Profile {
                identity: sr4b_id(n),
                name,
                rating: 250 - 10 * i32::from(n / 3),
                wins: u32::from(n % 9),
                losses: u32::from(n % 4),
            });
        }
        profiles
    }

    /// The true top 100 of `profiles`, as sorted hex, with the fixture's boundary checked: the
    /// three-way tie at -80 really is decided by name and then by identity.
    fn sr4b_true_top(profiles: &[crate::schema::Profile]) -> Vec<String> {
        let top = ladder_oracle(profiles, SR4B_K);
        assert_eq!(top.len(), SR4B_K, "fixture: 150 profiles fill the board");
        let has = |n: u8| top.contains(&sr4b_id(n));
        assert!(
            has(101) && has(99) && !has(100),
            "fixture: the boundary tie puts Abe (101) and the smaller Mira (99) in, 100 out"
        );
        sorted_hexes(top)
    }

    fn sr4b_members(w: &World<'_>) -> Vec<String> {
        sorted_hexes(w.ladder.rows().into_iter().map(|r| r.identity))
    }

    fn sr4b_clear_board(w: &World<'_>) {
        for member in w.ladder.rows() {
            w.ladder.remove(member.identity);
        }
        assert!(w.ladder.rows().is_empty(), "the board is cleared");
    }

    /// `init` over 150 profiles and an empty `leaderboard_top` leaves the board holding exactly
    /// the true top 100.
    ///
    /// kills: no rescan in `init`; a rescan before the profiles are read; a board capped at
    /// another size; a boundary tie decided by input order or byte order instead of name, then
    /// identity.
    #[test]
    fn init_over_150_profiles_fills_the_board_with_the_true_top_100_sr4b_5() {
        let fx = fixture();
        let w = world(&fx);
        let profiles = sr4b_seed_150(&fx);
        let want = sr4b_true_top(&profiles.rows());
        assert!(w.ladder.rows().is_empty(), "precondition: an empty board");
        fx.run_as(owner(), crate::init);
        assert_eq!(sr4b_members(&w), want, "init leaves the true top 100");
    }

    /// `sync_content` fills the board with the true top 100 of 150 profiles on the reseed path
    /// (a stale version) and on the equal-version skip path, each from an empty board; and on
    /// the skip path it repairs a stale board holding a non-member and missing a member.
    ///
    /// kills: no rescan in `sync_content`, or one reached only on the reseed path (a republish
    /// over data at the current content version never fills the board); a rescan that only
    /// inserts (the stale non-member stays) or only deletes (the missing member stays out).
    #[test]
    fn sync_content_fills_the_board_on_the_reseed_and_the_skip_path_sr4b_5() {
        let fx = fixture();
        let w = world(&fx);
        fx.run_as(owner(), crate::init);
        let profiles = sr4b_seed_150(&fx);
        let want = sr4b_true_top(&profiles.rows());

        sr4b_clear_board(&w);
        seed_config(&w, 0);
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "reseed");
        assert_eq!(
            sr4b_members(&w),
            want,
            "the reseed path leaves the true top 100"
        );

        sr4b_clear_board(&w);
        assert_eq!(
            version(&w),
            CONTENT_VERSION,
            "precondition: the version is current, so the next sync takes the skip path"
        );
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "skip path");
        assert_eq!(
            sr4b_members(&w),
            want,
            "the skip path over an empty board leaves the true top 100"
        );

        // A stale board: member 101 missing, the non-member 100 present.
        sr4b_clear_board(&w);
        for identity in ladder_oracle(&profiles.rows(), SR4B_K) {
            if identity != sr4b_id(101) {
                w.ladder.seed(&crate::schema::LeaderboardTop { identity });
            }
        }
        w.ladder.seed(&crate::schema::LeaderboardTop {
            identity: sr4b_id(100),
        });
        assert_ne!(sr4b_members(&w), want, "precondition: the board is stale");
        assert_eq!(fx.run_as(owner(), crate::sync_content), Ok(()), "skip path");
        assert_eq!(
            sr4b_members(&w),
            want,
            "the skip path repairs a stale board to the true top 100"
        );
    }

    struct CsLogSink(std::sync::Mutex<Vec<String>>);
    impl log::Log for CsLogSink {
        fn enabled(&self, _: &log::Metadata<'_>) -> bool {
            true
        }
        fn log(&self, record: &log::Record<'_>) {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .push(record.args().to_string());
        }
        fn flush(&self) {}
    }
    static CS_LOGS: CsLogSink = CsLogSink(std::sync::Mutex::new(Vec::new()));

    fn stranded_char(zone: u32) -> Character {
        Character {
            entity_id: 9_001,
            zone_id: zone,
            tile_x: 0,
            tile_y: 0,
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

    fn zone_warns() -> Vec<String> {
        CS_LOGS
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|l| l.contains("zone_def_removed_with_characters"))
            .cloned()
            .collect()
    }

    #[test]
    fn stale_zone_without_characters_does_not_warn() {
        log::set_logger(&CS_LOGS).expect("nextest");
        log::set_max_level(log::LevelFilter::Info);
        let fx = fixture();
        let w = world(&fx);
        seed_config(&w, 0);
        w.zones.seed(&ZoneDefRow {
            zone_id: 7_777,
            name: "gone".into(),
            width: 4,
            height: 4,
        });
        sync(&fx);
        assert!(zone_warns().is_empty(), "{:?}", zone_warns());
    }

    #[test]
    fn stale_zone_with_a_character_warns_once() {
        log::set_logger(&CS_LOGS).expect("nextest");
        log::set_max_level(log::LevelFilter::Info);
        let fx = fixture();
        let w = world(&fx);
        seed_config(&w, 0);
        w.zones.seed(&ZoneDefRow {
            zone_id: 7_777,
            name: "gone".into(),
            width: 4,
            height: 4,
        });
        fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .writable()
            .scannable()
            .unique()
            .seed(&stranded_char(7_777));
        sync(&fx);
        let warns = zone_warns();
        assert_eq!(warns.len(), 1, "{warns:?}");
        assert!(warns[0].contains("\"characters\":1"), "{warns:?}");
    }
}

// ===========================================================================
// Dialogue content contract (debloat Phase 2: EV-dialogue-client-integrity
// #ron-bundle-crossref). The client ships a hand-maintained mirror of the
// dialogue trees (client/src/ui/dialogueContent.ts) and `advance_dialogue` is
// index-based, so a drifted mirror makes the player pick a different server
// choice than the one shown. This test renders the SHIPPED trees (the game-core
// loader the server reads) into a canonical text artifact; the client test
// `client/src/ui/dialogueContent.contract.test.ts` renders the runtime
// DIALOGUE_TREES value the same way and compares it to the same file. Neither
// side parses the other's source.
//
// Canonical form (both renderers MUST agree byte-for-byte): trees sorted by id,
// nodes sorted by id within a tree, choices in authored order; one record per
// line; `\` and newlines in text escaped as `\\` and `\n`; a missing next node is
// `-`.
//     tree <id>
//     node <id>
//     text <text>
//     choice <next-node-or-dash> <text>
// Regenerate after an intentional RON change (then update dialogueContent.ts
// until the client test agrees):
//     MR_BLESS_DIALOGUE_TREES=1 cargo test -p monster-realm-module --lib dialogue_trees_contract
// ===========================================================================

const DIALOGUE_TREES_CONTRACT: &str = "../evals/baselines/dialogue-trees.txt";

fn contract_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\n', "\\n")
}

fn render_dialogue_contract(trees: &[game_core::DialogueTree]) -> String {
    let mut trees: Vec<&game_core::DialogueTree> = trees.iter().collect();
    trees.sort_by(|a, b| a.id.cmp(&b.id));
    let mut out = String::new();
    for tree in trees {
        out.push_str(&format!("tree {}\n", contract_escape(&tree.id)));
        let mut nodes: Vec<_> = tree.nodes.iter().collect();
        nodes.sort_by(|a, b| a.id.cmp(&b.id));
        for node in nodes {
            out.push_str(&format!("node {}\n", contract_escape(&node.id)));
            out.push_str(&format!("text {}\n", contract_escape(&node.text)));
            for choice in &node.choices {
                let next = choice
                    .next_node
                    .as_deref()
                    .map_or("-".to_string(), contract_escape);
                out.push_str(&format!(
                    "choice {next} {}\n",
                    contract_escape(&choice.text)
                ));
            }
        }
    }
    out
}

/// The committed dialogue contract equals the shipped RON trees.
/// kills: a RON edit (node text, a choice added/removed/reordered, a next node)
/// that is not carried into the contract the client mirror is checked against.
#[test]
fn dialogue_trees_contract_matches_the_shipped_ron() {
    let trees = game_core::load_dialogue_trees().expect("shipped dialogue RON parses");
    assert!(!trees.is_empty(), "no shipped dialogue trees");
    let rendered = render_dialogue_contract(&trees);
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(DIALOGUE_TREES_CONTRACT);
    if std::env::var_os("MR_BLESS_DIALOGUE_TREES").is_some() {
        std::fs::write(&path, &rendered).expect("write the dialogue contract");
    }
    let committed = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(
        committed,
        rendered,
        "{} is stale against game-core/content/dialogue_trees/*.ron — regenerate with \
         MR_BLESS_DIALOGUE_TREES=1 cargo test -p monster-realm-module --lib \
         dialogue_trees_contract, then bring client/src/ui/dialogueContent.ts in line",
        path.display()
    );
}

/// The renderer itself: escaping, ordering and the missing-next dash — the rules
/// the client renderer must mirror. kills: an unescaped newline (a text that forges
/// a record), a sort that drops, trees/nodes emitted in authored order.
#[test]
fn dialogue_trees_contract_renderer_escapes_and_orders() {
    use game_core::{DialogueChoice, DialogueNode, DialogueTree};
    let choice = |text: &str, next: Option<&str>| DialogueChoice {
        text: text.to_string(),
        conditions: vec![],
        effects: vec![],
        next_node: next.map(str::to_string),
    };
    let node = |id: &str, text: &str, choices: Vec<DialogueChoice>| DialogueNode {
        id: id.to_string(),
        text: text.to_string(),
        entry_conditions: vec![],
        auto_effects: vec![],
        choices,
    };
    let trees = vec![
        DialogueTree {
            id: "b".to_string(),
            root_node_id: "z".to_string(),
            nodes: vec![
                node("z", "line1\nchoice x forged", vec![choice("go", Some("a"))]),
                node(
                    "a",
                    "back\\slash",
                    vec![choice("second", None), choice("first", None)],
                ),
            ],
        },
        DialogueTree {
            id: "a".to_string(),
            root_node_id: "n".to_string(),
            nodes: vec![node("n", "hi", vec![])],
        },
    ];
    assert_eq!(
        render_dialogue_contract(&trees),
        "tree a\nnode n\ntext hi\n\
         tree b\nnode a\ntext back\\\\slash\nchoice - second\nchoice - first\n\
         node z\ntext line1\\nchoice x forged\nchoice a go\n"
    );
}

// ===========================================================================
// The tactical content gate (BT6.5) and the placement gate run in sync_content's VALIDATE phase.
//
// Content is compiled-in RON with no injection seam, so no invalid content can reach
// `sync_content_inner`; the rejection predicates themselves (`validate_tactics_content`,
// `validate_placements`) are exercised with fixtures in game-core. What is left to pin HERE is
// the wiring, the same for both: exactly one call site, in
// the validate phase (after `VALIDATE PHASE`, before `WRITE PHASE`, so a bad registry rejects
// before any write), its result propagated with `?` and never discarded. The scan reads the
// comment-stripped body of the one function so a mention in a comment is not a call.
// ===========================================================================

/// Remove `/* ... */` block comments, then everything from `//` to the end of each line.
fn bt6_strip_comments(src: &str) -> String {
    let mut no_block = String::new();
    let mut rest = src;
    while let Some(open) = rest.find("/*") {
        no_block.push_str(&rest[..open]);
        match rest[open + 2..].find("*/") {
            Some(close) => rest = &rest[open + 2 + close + 2..],
            None => {
                rest = "";
            }
        }
    }
    no_block.push_str(rest);
    no_block
        .lines()
        .map(|l| l.split("//").next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Asserts that `sync_content_inner` calls `validator` exactly once, inside the validate phase,
/// and propagates its result with `?`. Returns the comment-stripped validate phase.
///
/// kills: no call at all (the gate is never run at publish), the call moved below the
/// `WRITE PHASE` marker (a bad registry rejects AFTER rows were written), a second call site, a
/// call above the `VALIDATE PHASE` marker, and a discarded result (`let _ = ...`, `.ok()`,
/// `unwrap_or`).
fn assert_sync_content_validates_before_any_write(validator: &str) -> String {
    let call = format!("{validator}(");
    let call = call.as_str();
    let src = include_str!("content.rs");
    let start = src
        .find("pub(crate) fn sync_content_inner")
        .expect("sync_content_inner must exist in content.rs");
    let end = start
        + src[start..]
            .find("\n}\n")
            .expect("sync_content_inner must end with a column-0 closing brace");
    let body = &src[start..end];

    let validate_marker = body
        .find("====== VALIDATE PHASE ======")
        .expect("the VALIDATE PHASE marker must exist in sync_content_inner");
    let write_marker = body
        .find("====== WRITE PHASE ======")
        .expect("the WRITE PHASE marker must exist in sync_content_inner");
    assert!(
        validate_marker < write_marker,
        "the VALIDATE PHASE marker must precede the WRITE PHASE marker"
    );

    let whole = bt6_strip_comments(body);
    assert_eq!(
        whole.matches(call).count(),
        1,
        "sync_content_inner must call {validator} exactly once (comments excluded)"
    );

    let before = bt6_strip_comments(&body[..validate_marker]);
    let validate = bt6_strip_comments(&body[validate_marker..write_marker]);
    let after = bt6_strip_comments(&body[write_marker..]);
    assert_eq!(
        before.matches(call).count(),
        0,
        "the {validator} call must not sit above the VALIDATE PHASE marker"
    );
    assert_eq!(
        after.matches(call).count(),
        0,
        "the {validator} call must not sit at or below the WRITE PHASE marker (a bad registry must reject before any write)"
    );
    assert_eq!(
        validate.matches(call).count(),
        1,
        "the {validator} call must sit between the VALIDATE PHASE and WRITE PHASE markers"
    );

    let at = validate.find(call).expect("call located above");
    let stmt_end = at
        + validate[at..]
            .find(';')
            .unwrap_or_else(|| panic!("the {validator} statement must be terminated by `;`"));
    let stmt = validate[at..stmt_end].trim_end();
    assert!(
        stmt.ends_with('?'),
        "the {validator} result must be propagated with `?`, statement was: {stmt:?}"
    );
    for discard in [".ok()", "unwrap_or", "is_ok", "is_err"] {
        assert!(
            !stmt.contains(discard),
            "the {validator} result must not be discarded via `{discard}`: {stmt:?}"
        );
    }

    // What precedes the call on its own statement: nothing, a `game_core::` path, or a plain
    // `let <binding> =` -- never `let _ =` / `_ =`.
    let boundary = validate[..at].rfind([';', '{', '}']).map_or(0, |i| i + 1);
    let prefix = validate[boundary..at].trim();
    let prefix = prefix.strip_suffix("game_core::").unwrap_or(prefix).trim();
    assert!(
        prefix.is_empty() || (prefix.starts_with("let ") && prefix.ends_with('=')),
        "the {validator} call must be a statement or a `let` binding, found prefix {prefix:?}"
    );
    assert!(
        !prefix.starts_with("let _ ") && !prefix.starts_with("let _="),
        "the {validator} result must not be bound to `_`: {prefix:?}"
    );
    validate
}

#[test]
fn sync_content_validates_tactics_content_before_any_write_bt6_5() {
    assert_sync_content_validates_before_any_write("validate_tactics_content");
}

/// The placement gate runs before any write, and after the checks whose refusals it builds on:
/// the zone maps, the NPC content and the NPC interactions.
#[test]
fn sync_content_validates_placements_before_any_write_rb192_7() {
    let validate = assert_sync_content_validates_before_any_write("validate_placements");
    let at = |name: &str| {
        validate
            .find(&format!("{name}("))
            .unwrap_or_else(|| panic!("{name} must be called in the validate phase"))
    };
    for earlier in [
        "validate_zone_maps",
        "validate_npc_content",
        "validate_npc_interactions",
    ] {
        assert!(
            at(earlier) < at("validate_placements"),
            "{earlier} must run before validate_placements"
        );
    }
}
