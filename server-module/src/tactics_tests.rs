//! bt-8 gating tests for `tactics.rs` (spec M-battle-tactics, BT8.1-BT8.7).
//!
//! Every test drives the SHIPPED entry points against real rows in the native host
//! (`native_host_tests`): `start_wild_tactical` -> `deploy_units` -> `submit_queue` /
//! `cancel_queue`, the three scheduled reducers fired as the module identity, the disconnect
//! resolver and `on_disconnect`. Mid-battle states the chain cannot reach on demand (a damaged
//! unit, a wild seated in range, the round-2 boundary) are CONSISTENT row edits applied on top of
//! a battle the reducers really started. The oracles are rows and return values; every refusal
//! compares a whole-world snapshot (each registered table as a sorted set of BSATN rows).
//!
//! Fixture conventions:
//! - Party monsters are sturdy (300 HP, 250 defences) and fast (speed 170-200), so no wild hit can
//!   KO them and every party unit precedes every wild in initiative: the chain of a fresh battle
//!   stops at the fastest party member's window before any wild acts.
//! - Content (species, kits, maps, zones, tuning, type chart) comes from game-core's embedded
//!   registries, the same source the shell loads; no content table is seeded.
//! - The native host never deletes a fired one-shot schedule row (the runtime does), so a test
//!   that counts schedule rows after a fire filters the fired row out explicitly.
//! - Encounter seeds are chosen by calling game-core's own `pick_map_index` / `roll_pack_size`.

use super::{
    BattleGcSched, TacticalAdvanceSched, TacticalDeadlineSched, WildStartRefusal, BATTLE_SEED_SALT,
    DEPLOY_WINDOW_UNIT, GC_DELAY_MS,
};
use crate::accounts::{new_account_row, requested_deletion};
use crate::marshal::{encounter_rows_from_table, monster_from_instance, pub_from_monster};
use crate::native_host_tests::{fixture, Fixture, Handle};
use crate::playtest::PlaytestEvent;
use crate::schema::{
    Account, Battle, BattleClock, BattleDeploy, BattleEvent, BattleQueue, BattleSecret,
    BattleSummary, BattleTactical, BattleUnit, BattleWildUnit, Character, Config, DeployPick,
    EncounterRow, EvolutionPathRow, Inventory, Monster, MonsterPub, MoveClassRow, Player,
    PlayerConversation, PlayerFormation, PlayerSession, PlayerWallet, SideRow, StanceRow,
    TradeOffer,
};
use game_core::tactics::{
    load_battle_maps, load_tactics_tuning, load_tactics_zones, pick_map_index, roll_pack_size,
    splitmix64, wild_seed, ActionKind, ActionTarget, BattleKind, BattleMapDef, EndHow,
    EventPayload, HaltReason, Hooks, ItemAction, MoveAction, MoveClass, Phase, QueuedAction,
    RecruitAction, Rules, Side, SkillAction, Stance, TacticalBattle, TacticalState, TacticsZoneDef,
    TurnState, UnitState, Validated, BATTLE_START_CAP_MS,
};
use game_core::{
    ActionState, BattleOutcome, Direction, Level, MoveInput, Species, StatBlock, TradeStatus,
    TypeChart,
};
use spacetimedb::sats::bsatn::to_vec;
use spacetimedb::{ConnectionId, Identity, ScheduleAt, Timestamp};

// ===========================================================================
// Constants, identities, content
// ===========================================================================

pub(crate) const T0: i64 = 1_750_000_000_000;
/// Spec BT3.9: the PvE idle window AND the PvE deploy window are 300 000 ms.
pub(crate) const PVE_WINDOW_MS: i64 = 300_000;
/// Spec BT8.6: the battle GC fires 24 h after the finish.
pub(crate) const DAY_MS: i64 = 86_400_000;
const CONN_A: u128 = 0xA1;
const CONN_A2: u128 = 0xA2;

/// `(monster_id, species_id, party_slot, stat_speed)`.
pub(crate) type Spec = (u64, u32, u8, u16);
pub(crate) const PAIR: [Spec; 2] = [(11, 1, 0, 200), (12, 3, 1, 190)];
/// Species 3 / 2 / 3: the kits carrying the Diamond-r1 Heavy (skill 6).
const TRIO: [Spec; 3] = [(11, 3, 0, 200), (12, 2, 1, 190), (13, 3, 2, 180)];
pub(crate) const QUAD: [Spec; 4] = [
    (11, 1, 0, 200),
    (12, 3, 1, 190),
    (13, 2, 2, 180),
    (14, 1, 3, 170),
];

pub(crate) fn a() -> Identity {
    Identity::from_byte_array([0xA1; 32])
}
pub(crate) fn b() -> Identity {
    Identity::from_byte_array([0xB2; 32])
}
pub(crate) fn module() -> Identity {
    Identity::from_byte_array([0x5C; 32])
}
pub(crate) fn at(ms: i64) -> Timestamp {
    Timestamp::from_micros_since_unix_epoch(ms * 1000)
}
pub(crate) fn time(ms: i64) -> ScheduleAt {
    ScheduleAt::Time(at(ms))
}

pub(crate) fn species_def(id: u32) -> Species {
    game_core::load_species()
        .expect("species content loads")
        .into_iter()
        .find(|s| s.id == id)
        .unwrap_or_else(|| panic!("species {id} is in the content"))
}

pub(crate) fn map_def(map_id: u32) -> BattleMapDef {
    load_battle_maps()
        .expect("battle map content loads")
        .into_iter()
        .find(|m| m.id == map_id)
        .map(|m| m.map)
        .unwrap_or_else(|| panic!("battle map {map_id} is in the content"))
}

fn zone0() -> TacticsZoneDef {
    load_tactics_zones()
        .expect("tactics zone content loads")
        .into_iter()
        .find(|z| z.zone_id == 0)
        .expect("zone 0 has a tactics zone row")
}

/// Zone 0's encounter level band for `species_id`.
fn zone0_band(species_id: u32) -> (u8, u8) {
    let table = game_core::load_encounters()
        .expect("encounter content loads")
        .into_iter()
        .find(|t| t.zone_id == 0)
        .expect("zone 0 has an encounter table");
    let entry = table
        .entries
        .iter()
        .find(|e| e.species_id == species_id)
        .unwrap_or_else(|| panic!("species {species_id} spawns in zone 0"));
    (entry.min_level.as_u8(), entry.max_level.as_u8())
}

/// The first encounter seed whose map pick lands `map_id` (and whose natural pack roll is
/// `rolled_pack`, when given) — chosen with game-core's own rules, never a guessed constant.
pub(crate) fn seed_for(map_id: u32, rolled_pack: Option<u8>) -> u64 {
    let zone = zone0();
    (1..100_000u64)
        .find(|&s| {
            let idx = pick_map_index(zone.battle_map_pool.len(), s).expect("zone 0 has a map pool");
            let pack =
                roll_pack_size(&zone.pack_weights, s).expect("zone 0 pack weights are valid");
            zone.battle_map_pool[idx] == map_id && rolled_pack.is_none_or(|p| p == pack)
        })
        .unwrap_or_else(|| panic!("no seed lands map {map_id} with pack {rolled_pack:?}"))
}

fn class_row(class: MoveClass) -> MoveClassRow {
    match class {
        MoveClass::Walk => MoveClassRow::Walk,
        MoveClass::Nimble => MoveClassRow::Nimble,
        MoveClass::Swim => MoveClassRow::Swim,
        MoveClass::Fly => MoveClassRow::Fly,
    }
}

fn stance_row(stance: Stance) -> StanceRow {
    match stance {
        Stance::Aggressive => StanceRow::Aggressive,
        Stance::Territorial => StanceRow::Territorial,
        Stance::Skittish => StanceRow::Skittish,
    }
}

/// A sturdy, fast level-5 party monster built through the shipped constructors.
pub(crate) fn party_monster(owner: Identity, (id, species_id, slot, speed): Spec) -> Monster {
    let species = species_def(species_id);
    let seed = u32::try_from(id).expect("fixture monster ids are small");
    let inst = game_core::build_monster(
        seed,
        species.id,
        &species.base_stats,
        Level::new(5).expect("5 is a level"),
    );
    let mut m = monster_from_instance(owner, &inst, slot);
    m.monster_id = id;
    m.stat_hp = 300;
    m.current_hp = 300;
    m.stat_defense = 250;
    m.stat_sp_defense = 250;
    m.stat_speed = speed;
    m
}

fn stats_of(m: &Monster) -> StatBlock {
    StatBlock {
        hp: m.stat_hp,
        attack: m.stat_attack,
        defense: m.stat_defense,
        speed: m.stat_speed,
        sp_attack: m.stat_sp_attack,
        sp_defense: m.stat_sp_defense,
    }
}

pub(crate) fn offer(
    trade_id: u64,
    initiator: Identity,
    counterparty: Identity,
    monster_ids: Vec<u64>,
) -> TradeOffer {
    TradeOffer {
        trade_id,
        initiator,
        counterparty,
        initiator_monster_ids: monster_ids,
        initiator_items: Vec::new(),
        initiator_currency: 0,
        counterparty_monster_ids: Vec::new(),
        counterparty_items: Vec::new(),
        counterparty_currency: 0,
        initiator_cards: Vec::new(),
        counterparty_cards: Vec::new(),
        status: TradeStatus::Pending,
        created_at_ms: T0,
    }
}

/// The unit's Light (kit slot 0) bound to `target`.
pub(crate) fn light(u: &BattleUnit, target: u32) -> QueuedAction {
    QueuedAction::Skill(SkillAction {
        skill_id: u.skill_ids[0],
        target: ActionTarget::Unit(target),
    })
}

/// The unit's Heavy (kit slot 1) bound to `target`.
fn heavy(u: &BattleUnit, target: u32) -> QueuedAction {
    QueuedAction::Skill(SkillAction {
        skill_id: u.skill_ids[1],
        target: ActionTarget::Unit(target),
    })
}

/// A one-stride Move to `(x, y)`.
fn step(x: u8, y: u8) -> QueuedAction {
    QueuedAction::Move(MoveAction { x, y, strides: 1 })
}

pub(crate) fn pick(monster_id: u64, slot: u8) -> DeployPick {
    DeployPick { monster_id, slot }
}

/// Between-rounds budget: idle, no Guard, First-Stand spent.
pub(crate) fn rest(u: &mut BattleUnit) {
    u.ap = 0;
    u.strides_used = 0;
    u.attacks = 0;
    u.budget_last = None;
    u.guard = false;
    u.first_stand = false;
    u.status = None;
}

// ===========================================================================
// Calls (the shipped entry points, with a chosen sender and clock)
// ===========================================================================

/// `start_wild_tactical` as the grass path would call it (sender = the module). The battle seed
/// is the encounter seed (bt-16 split the two; passing the same value keeps every seed-pinned
/// expectation of this suite unchanged).
pub(crate) fn start(fx: &Fixture, player: Identity, seed: u64, pack: Option<u8>, now: i64) -> u64 {
    fx.run_as_at(module(), at(now), |ctx| {
        super::start_wild_tactical(ctx, player, seed, seed, pack)
    })
    .unwrap_or_else(|e| {
        panic!(
            "start_wild_tactical refused: {e:?}; indexes asked: {:?}",
            fx.requested_indexes()
        )
    })
}

pub(crate) fn submit(
    fx: &Fixture,
    who: Identity,
    now: i64,
    battle_id: u64,
    unit: u32,
    entries: Vec<QueuedAction>,
) -> Result<(), String> {
    fx.run_as_at(who, at(now), |ctx| {
        super::submit_queue(ctx, battle_id, unit, entries)
    })
}

fn cancel(fx: &Fixture, who: Identity, now: i64, battle_id: u64, unit: u32) -> Result<(), String> {
    fx.run_as_at(who, at(now), |ctx| {
        super::cancel_queue(ctx, battle_id, unit)
    })
}

pub(crate) fn deploy(
    fx: &Fixture,
    who: Identity,
    now: i64,
    battle_id: u64,
    picks: Vec<DeployPick>,
) -> Result<(), String> {
    fx.run_as_at(who, at(now), |ctx| {
        super::deploy_units(ctx, battle_id, picks)
    })
}

pub(crate) fn fire_deadline(
    fx: &Fixture,
    now: i64,
    args: TacticalDeadlineSched,
) -> Result<(), String> {
    fx.run_as_at(module(), at(now), |ctx| {
        super::tactical_deadline_fire(ctx, args)
    })
}

pub(crate) fn fire_advance(
    fx: &Fixture,
    now: i64,
    args: TacticalAdvanceSched,
) -> Result<(), String> {
    fx.run_as_at(module(), at(now), |ctx| super::tactical_advance(ctx, args))
}

fn fire_gc(fx: &Fixture, now: i64, args: BattleGcSched) -> Result<(), String> {
    fx.run_as_at(module(), at(now), |ctx| super::battle_gc(ctx, args))
}

pub(crate) fn deadline_args(r: &TacticalDeadlineSched) -> TacticalDeadlineSched {
    TacticalDeadlineSched {
        scheduled_id: r.scheduled_id,
        scheduled_at: r.scheduled_at,
        battle_id: r.battle_id,
        unit_id: r.unit_id,
        window_seq: r.window_seq,
    }
}

pub(crate) fn advance_args(r: &TacticalAdvanceSched) -> TacticalAdvanceSched {
    TacticalAdvanceSched {
        scheduled_id: r.scheduled_id,
        scheduled_at: r.scheduled_at,
        battle_id: r.battle_id,
        round: r.round,
    }
}

fn gc_args(r: &BattleGcSched) -> BattleGcSched {
    BattleGcSched {
        scheduled_id: r.scheduled_id,
        scheduled_at: r.scheduled_at,
        battle_id: r.battle_id,
    }
}

// ===========================================================================
// Snapshots (order-insensitive: each table is the sorted set of its BSATN rows)
// ===========================================================================

pub(crate) type Snap = Vec<(&'static str, Vec<Vec<u8>>)>;

pub(crate) fn enc<T: spacetimedb::Serialize>(value: &T) -> Vec<u8> {
    to_vec(value).expect("a row BSATN-encodes")
}

pub(crate) fn row_set<R: spacetimedb::Serialize>(rows: &[R]) -> Vec<Vec<u8>> {
    let mut set: Vec<Vec<u8>> = rows.iter().map(enc).collect();
    set.sort();
    set
}

/// The names of the tables whose row sets differ.
pub(crate) fn changed(before: &Snap, after: &Snap) -> Vec<&'static str> {
    assert_eq!(before.len(), after.len(), "snapshots cover the same tables");
    before
        .iter()
        .zip(after)
        .filter(|(x, y)| x.1 != y.1)
        .map(|(x, _)| x.0)
        .collect()
}

pub(crate) fn none() -> Vec<&'static str> {
    Vec::new()
}

// ===========================================================================
// The world: every index the shell reads or writes, registered up front
// ===========================================================================

pub(crate) struct World<'a> {
    pub(crate) battles: Handle<'a, Battle, u64>,
    pub(crate) monsters: Handle<'a, Monster, u64>,
    pub(crate) pubs: Handle<'a, MonsterPub, u64>,
    pub(crate) inventory: Handle<'a, Inventory, u64>,
    pub(crate) offers: Handle<'a, TradeOffer, u64>,
    pub(crate) accounts: Handle<'a, Account>,
    pub(crate) configs: Handle<'a, Config, u32>,
    pub(crate) players: Handle<'a, Player>,
    pub(crate) characters: Handle<'a, Character, u64>,
    /// The move reducers and `movement_tick` write it; `on_disconnect` deletes through it.
    pub(crate) intents: Handle<'a, crate::schema::MoveIntent, u64>,
    /// `on_disconnect` writes it as it deletes the character.
    pub(crate) last_positions: Handle<'a, crate::schema::LastPosition>,
    pub(crate) sessions: Handle<'a, PlayerSession>,
    pub(crate) conversations: Handle<'a, PlayerConversation>,
    pub(crate) encounters: Handle<'a, EncounterRow, u32>,
    pub(crate) tacticals: Handle<'a, BattleTactical, u64>,
    pub(crate) units: Handle<'a, BattleUnit, u32>,
    pub(crate) queues: Handle<'a, BattleQueue, u32>,
    pub(crate) deploys: Handle<'a, BattleDeploy, u64>,
    pub(crate) clocks: Handle<'a, BattleClock, u64>,
    pub(crate) secrets: Handle<'a, BattleSecret, u64>,
    pub(crate) wild_units: Handle<'a, BattleWildUnit, u64>,
    pub(crate) events: Handle<'a, BattleEvent, u64>,
    pub(crate) summaries: Handle<'a, BattleSummary, u64>,
    pub(crate) formations: Handle<'a, PlayerFormation>,
    pub(crate) deadlines: Handle<'a, TacticalDeadlineSched, u64>,
    pub(crate) advances: Handle<'a, TacticalAdvanceSched, u64>,
    pub(crate) gcs: Handle<'a, BattleGcSched, u64>,
    /// bt-9: the settlement's currency faucet writes it (`economy::grant_currency`).
    pub(crate) wallets: Handle<'a, PlayerWallet>,
    /// bt-9: the tactical recruit glue's H1/H2 row (`playtest::record_recruit_event`).
    pub(crate) playtests: Handle<'a, PlaytestEvent, u64>,
    /// bt-14: a PvP settle rates through `ranking::apply_pvp_rating` (find-or-insert, update).
    pub(crate) profiles: Handle<'a, crate::schema::Profile>,
}

pub(crate) fn world(fx: &Fixture) -> World<'_> {
    fx.set_database_identity(module());
    // Secondary indexes first (the World handle below is each table's primary key).
    let _ = fx.table::<Battle>("battle", "player_identity", |r| r.player_identity);
    let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
    let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
    let _ = fx.table_composite::<Monster, Identity, u8>(
        "monster",
        ["owner_identity", "party_slot"],
        |r| (r.owner_identity, r.party_slot),
    );
    let _ = fx.table::<MonsterPub>("monster_pub", "owner_identity", |r| r.owner_identity);
    let _ = fx.table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity);
    let _ = fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator);
    let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
    let _ = fx.table_keyed::<PlayerSession, ConnectionId>("player_session", "connection_id", |r| {
        r.connection_id
    });
    let _ = fx.table_keyed::<BattleTactical, u32>("battle_tactical", "map_id", |r| r.map_id);
    let _ = fx.table_keyed::<BattleUnit, u64>("battle_unit", "battle_id", |r| r.battle_id);
    let _ = fx.table_keyed::<BattleQueue, u64>("battle_queue", "battle_id", |r| r.battle_id);
    let _ = fx.table::<BattleQueue>("battle_queue", "owner", |r| r.owner);
    let _ = fx.table_keyed::<BattleDeploy, u64>("battle_deploy", "battle_id", |r| r.battle_id);
    let _ = fx.table::<BattleDeploy>("battle_deploy", "owner", |r| r.owner);
    let _ = fx.table_keyed::<BattleClock, u64>("battle_clock", "battle_id", |r| r.battle_id);
    let _ = fx.table::<BattleClock>("battle_clock", "player", |r| r.player);
    let _ = fx.table_keyed::<BattleWildUnit, u64>("battle_wild_unit", "battle_id", |r| r.battle_id);
    let _ = fx.table_keyed::<BattleEvent, u64>("battle_event", "battle_id", |r| r.battle_id);
    let _ = fx.table::<BattleSummary>("battle_summary", "player_identity", |r| r.player_identity);
    let _ = fx.table::<BattleSummary>("battle_summary", "opponent_identity", |r| {
        r.opponent_identity
    });
    let _ =
        fx.table_keyed::<TacticalDeadlineSched, u64>("tactical_deadline_sched", "battle_id", |r| {
            r.battle_id
        });
    let _ =
        fx.table_keyed::<TacticalAdvanceSched, u64>("tactical_advance_sched", "battle_id", |r| {
            r.battle_id
        });
    let _ = fx.table_keyed::<BattleGcSched, u64>("battle_gc_sched", "battle_id", |r| r.battle_id);
    // bt-9: the settlement's evolution check reads the edges out of a species (none seeded).
    let _ = fx
        .table_keyed::<EvolutionPathRow, u32>("evolution_path", "from_species", |r| r.from_species);
    // `record_recruit_event` arms the playtest reaper for the row it writes.
    let _ = fx
        .table_keyed::<crate::playtest::PlaytestReaperSchedule, u64>(
            "playtest_reaper_schedule",
            "id",
            |r| r.id,
        )
        .writable()
        .scannable()
        .unique()
        .auto_inc(|r| r.id, |r, id| r.id = id);
    // A battler's step applied at accept, and the lock a battle start grants, may publish a
    // `move_event`.
    let _ = fx
        .table_keyed::<crate::schema::MoveEvent, u32>("move_event", "zone_id", |r| r.zone_id)
        .writable();
    let w = World {
        battles: fx
            .table_keyed::<Battle, u64>("battle", "battle_id", |r| r.battle_id)
            .writable()
            .unique()
            .auto_inc(|r| r.battle_id, |r, id| r.battle_id = id),
        monsters: fx
            .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
            .writable()
            .unique()
            // bt-9: a tactical recruit inserts the rebuilt monster (auto_inc id).
            .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id),
        pubs: fx
            .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
            .writable()
            .unique(),
        inventory: fx
            .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .writable()
            .unique()
            .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id),
        offers: fx
            .table_keyed::<TradeOffer, u64>("trade_offer", "trade_id", |r| r.trade_id)
            .writable()
            .unique(),
        accounts: fx
            .table::<Account>("account", "identity", |r| r.identity)
            .unique(),
        configs: fx
            .table_keyed::<Config, u32>("config", "id", |r| r.id)
            .unique(),
        players: fx
            .table::<Player>("player", "identity", |r| r.identity)
            .writable()
            .unique(),
        characters: fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .writable()
            .unique(),
        intents: fx
            .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| {
                r.entity_id
            })
            .writable()
            .unique(),
        last_positions: fx
            .table::<crate::schema::LastPosition>("last_position", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
        sessions: fx
            .table::<PlayerSession>("player_session", "identity", |r| r.identity)
            .writable(),
        conversations: fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
        encounters: fx
            .table_keyed::<EncounterRow, u32>("encounter", "zone_id", |r| r.zone_id)
            .unique(),
        tacticals: fx
            .table_keyed::<BattleTactical, u64>("battle_tactical", "battle_id", |r| r.battle_id)
            .writable()
            .unique(),
        units: fx
            .table_keyed::<BattleUnit, u32>("battle_unit", "unit_id", |r| r.unit_id)
            .writable()
            .unique()
            .auto_inc(
                |r| u64::from(r.unit_id),
                |r, id| r.unit_id = u32::try_from(id).expect("unit ids fit u32"),
            ),
        queues: fx
            .table_keyed::<BattleQueue, u32>("battle_queue", "unit_id", |r| r.unit_id)
            .writable()
            .unique(),
        deploys: fx
            .table_keyed::<BattleDeploy, u64>("battle_deploy", "deploy_id", |r| r.deploy_id)
            .writable()
            .unique()
            .auto_inc(|r| r.deploy_id, |r, id| r.deploy_id = id),
        clocks: fx
            .table_keyed::<BattleClock, u64>("battle_clock", "clock_id", |r| r.clock_id)
            .writable()
            .unique()
            .auto_inc(|r| r.clock_id, |r, id| r.clock_id = id),
        secrets: fx
            .table_keyed::<BattleSecret, u64>("battle_secret", "battle_id", |r| r.battle_id)
            .writable()
            .unique(),
        wild_units: fx
            .table_keyed::<BattleWildUnit, u64>("battle_wild_unit", "wild_unit_id", |r| {
                r.wild_unit_id
            })
            .writable()
            .unique()
            .auto_inc(|r| r.wild_unit_id, |r, id| r.wild_unit_id = id),
        events: fx
            .table_keyed::<BattleEvent, u64>("battle_event", "event_id", |r| r.event_id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.event_id, |r, id| r.event_id = id),
        summaries: fx
            .table_keyed::<BattleSummary, u64>("battle_summary", "battle_id", |r| r.battle_id)
            .writable()
            .scannable()
            .unique(),
        formations: fx
            .table::<PlayerFormation>("player_formation", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique(),
        deadlines: fx
            .table_keyed::<TacticalDeadlineSched, u64>(
                "tactical_deadline_sched",
                "scheduled_id",
                |r| r.scheduled_id,
            )
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.scheduled_id, |r, id| r.scheduled_id = id),
        advances: fx
            .table_keyed::<TacticalAdvanceSched, u64>(
                "tactical_advance_sched",
                "scheduled_id",
                |r| r.scheduled_id,
            )
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.scheduled_id, |r, id| r.scheduled_id = id),
        gcs: fx
            .table_keyed::<BattleGcSched, u64>("battle_gc_sched", "scheduled_id", |r| {
                r.scheduled_id
            })
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.scheduled_id, |r, id| r.scheduled_id = id),
        wallets: fx
            .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique(),
        playtests: fx
            .table_keyed::<PlaytestEvent, u64>("playtest_event", "event_id", |r| r.event_id)
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.event_id, |r, id| r.event_id = id),
        profiles: fx
            .table::<crate::schema::Profile>("profile", "identity", |r| r.identity)
            .writable()
            .unique(),
    };
    // A rated PvP settle ends by checking the leaderboard membership, and rescans it when it
    // can have changed.
    let _ = fx.ladder();
    w.configs.seed(&Config {
        id: 0,
        content_version: crate::CONTENT_VERSION,
        owner_identity: module(),
    });
    for table in game_core::load_encounters().expect("encounter content loads") {
        w.encounters.seed(&encounter_rows_from_table(&table));
    }
    w
}

impl World<'_> {
    /// A joined player standing in zone 0.
    pub(crate) fn join(&self, who: Identity, entity_id: u64) {
        self.players.seed(&Player {
            identity: who,
            entity_id,
            name: format!("p{entity_id}"),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        self.characters.seed(&Character {
            entity_id,
            zone_id: crate::ZONE_0,
            tile_x: 0,
            tile_y: 0,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
        self.intents.seed(&crate::schema::MoveIntent {
            entity_id,
            last_input_seq: 0,
            lock_allowance: 0,
            pending_relocation: None,
            held: None,
            held_until_ms: 0,
            pos: None,
            zone_id: 0,
            facing: game_core::Direction::South,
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
    }

    pub(crate) fn seed_monster(&self, m: &Monster) {
        self.pubs.seed(&pub_from_monster(m, 0));
        self.monsters.seed(m);
    }

    pub(crate) fn seed_party(&self, owner: Identity, specs: &[Spec]) {
        for &spec in specs {
            self.seed_monster(&party_monster(owner, spec));
        }
    }

    pub(crate) fn snapshot(&self) -> Snap {
        vec![
            ("battle", row_set(&self.battles.rows())),
            ("monster", row_set(&self.monsters.rows())),
            ("monster_pub", row_set(&self.pubs.rows())),
            ("inventory", row_set(&self.inventory.rows())),
            ("trade_offer", row_set(&self.offers.rows())),
            ("account", row_set(&self.accounts.rows())),
            ("config", row_set(&self.configs.rows())),
            ("player", row_set(&self.players.rows())),
            ("character", row_set(&self.characters.rows())),
            ("move_intent", row_set(&self.intents.rows())),
            ("last_position", row_set(&self.last_positions.rows())),
            ("player_session", row_set(&self.sessions.rows())),
            ("player_conversation", row_set(&self.conversations.rows())),
            ("encounter", row_set(&self.encounters.rows())),
            ("battle_tactical", row_set(&self.tacticals.rows())),
            ("battle_unit", row_set(&self.units.rows())),
            ("battle_queue", row_set(&self.queues.rows())),
            ("battle_deploy", row_set(&self.deploys.rows())),
            ("battle_clock", row_set(&self.clocks.rows())),
            ("battle_secret", row_set(&self.secrets.rows())),
            ("battle_wild_unit", row_set(&self.wild_units.rows())),
            ("battle_event", row_set(&self.events.rows())),
            ("battle_summary", row_set(&self.summaries.rows())),
            ("player_formation", row_set(&self.formations.rows())),
            ("tactical_deadline_sched", row_set(&self.deadlines.rows())),
            ("tactical_advance_sched", row_set(&self.advances.rows())),
            ("battle_gc_sched", row_set(&self.gcs.rows())),
            ("player_wallet", row_set(&self.wallets.rows())),
            ("playtest_event", row_set(&self.playtests.rows())),
            ("profile", row_set(&self.profiles.rows())),
        ]
    }

    pub(crate) fn anchor(&self, id: u64) -> Option<Battle> {
        self.battles.rows().into_iter().find(|r| r.battle_id == id)
    }

    pub(crate) fn try_tactical(&self, id: u64) -> Option<BattleTactical> {
        self.tacticals
            .rows()
            .into_iter()
            .find(|r| r.battle_id == id)
    }

    pub(crate) fn tactical(&self, id: u64) -> BattleTactical {
        self.try_tactical(id)
            .unwrap_or_else(|| panic!("battle {id} has a battle_tactical row"))
    }

    pub(crate) fn secret(&self, id: u64) -> BattleSecret {
        self.secrets
            .rows()
            .into_iter()
            .find(|r| r.battle_id == id)
            .unwrap_or_else(|| panic!("battle {id} has a battle_secret row"))
    }

    /// The battle's ONE side-A clock row.
    pub(crate) fn clock(&self, id: u64) -> BattleClock {
        let mut rows: Vec<BattleClock> = self
            .clocks
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect();
        assert_eq!(
            rows.len(),
            1,
            "battle {id}: exactly one battle_clock row (side A)"
        );
        rows.remove(0)
    }

    pub(crate) fn unit(&self, unit_id: u32) -> BattleUnit {
        self.units
            .rows()
            .into_iter()
            .find(|r| r.unit_id == unit_id)
            .unwrap_or_else(|| panic!("battle_unit {unit_id} exists"))
    }

    pub(crate) fn units_of(&self, id: u64) -> Vec<BattleUnit> {
        self.units
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    /// One side's units in slot order.
    pub(crate) fn side_units(&self, id: u64, side: SideRow) -> Vec<BattleUnit> {
        let mut rows: Vec<BattleUnit> = self
            .units_of(id)
            .into_iter()
            .filter(|r| r.side == side)
            .collect();
        rows.sort_by_key(|r| r.slot);
        rows
    }

    pub(crate) fn queues_of(&self, id: u64) -> Vec<BattleQueue> {
        self.queues
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    pub(crate) fn deploys_of(&self, id: u64) -> Vec<BattleDeploy> {
        self.deploys
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    pub(crate) fn wild_units_of(&self, id: u64) -> Vec<BattleWildUnit> {
        let mut rows: Vec<BattleWildUnit> = self
            .wild_units
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect();
        rows.sort_by_key(|r| r.wild_index);
        rows
    }

    pub(crate) fn deadlines_of(&self, id: u64) -> Vec<TacticalDeadlineSched> {
        self.deadlines
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    pub(crate) fn only_deadline(&self, id: u64) -> TacticalDeadlineSched {
        let mut rows = self.deadlines_of(id);
        assert_eq!(rows.len(), 1, "battle {id}: exactly one deadline row");
        rows.remove(0)
    }

    pub(crate) fn advances_of(&self, id: u64) -> Vec<TacticalAdvanceSched> {
        self.advances
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    pub(crate) fn gcs_of(&self, id: u64) -> Vec<BattleGcSched> {
        self.gcs
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect()
    }

    /// The battle's transcript in `seq` order.
    pub(crate) fn events_of(&self, id: u64) -> Vec<BattleEvent> {
        let mut rows: Vec<BattleEvent> = self
            .events
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect();
        rows.sort_by_key(|r| r.seq);
        rows
    }

    pub(crate) fn monster(&self, id: u64) -> Monster {
        self.monsters
            .rows()
            .into_iter()
            .find(|r| r.monster_id == id)
            .unwrap_or_else(|| panic!("monster {id} exists"))
    }

    pub(crate) fn monster_pub(&self, id: u64) -> MonsterPub {
        self.pubs
            .rows()
            .into_iter()
            .find(|r| r.monster_id == id)
            .unwrap_or_else(|| panic!("monster_pub {id} exists"))
    }

    fn formation_of(&self, who: Identity) -> Option<Vec<u64>> {
        self.formations
            .rows()
            .into_iter()
            .find(|r| r.owner_identity == who)
            .map(|r| r.monster_ids)
    }

    /// Row counts of every per-battle table the 24 h GC sweeps.
    pub(crate) fn per_battle(&self, id: u64) -> Vec<(&'static str, usize)> {
        vec![
            ("battle_event", self.events_of(id).len()),
            ("battle_unit", self.units_of(id).len()),
            ("battle_queue", self.queues_of(id).len()),
            (
                "battle_clock",
                self.clocks
                    .rows()
                    .iter()
                    .filter(|r| r.battle_id == id)
                    .count(),
            ),
            (
                "battle_secret",
                self.secrets
                    .rows()
                    .iter()
                    .filter(|r| r.battle_id == id)
                    .count(),
            ),
            ("battle_wild_unit", self.wild_units_of(id).len()),
            ("battle_deploy", self.deploys_of(id).len()),
            ("tactical_deadline_sched", self.deadlines_of(id).len()),
            ("tactical_advance_sched", self.advances_of(id).len()),
        ]
    }

    pub(crate) fn edit_unit(&self, unit_id: u32, f: impl FnOnce(&mut BattleUnit)) {
        let mut row = self.unit(unit_id);
        assert_eq!(
            self.units.remove(unit_id),
            1,
            "unit {unit_id} edited in place"
        );
        f(&mut row);
        self.units.seed(&row);
    }

    pub(crate) fn edit_tactical(&self, id: u64, f: impl FnOnce(&mut BattleTactical)) {
        let mut row = self.tactical(id);
        assert_eq!(
            self.tacticals.remove(id),
            1,
            "battle_tactical {id} edited in place"
        );
        f(&mut row);
        self.tacticals.seed(&row);
    }

    pub(crate) fn edit_clock(&self, id: u64, f: impl FnOnce(&mut BattleClock)) {
        let mut row = self.clock(id);
        assert_eq!(
            self.clocks.remove(row.clock_id),
            1,
            "battle {id}'s clock edited in place"
        );
        f(&mut row);
        self.clocks.seed(&row);
    }
}

// ===========================================================================
// Scenarios built through the real reducers
// ===========================================================================

/// A pack-1 battle on map 1 for A's `PAIR`, started at `T0`: `u1` (the faster) holds the first
/// window, `u2` has not started its turn, the wild has not acted.
pub(crate) struct Live {
    pub(crate) id: u64,
    pub(crate) u1: u32,
    pub(crate) u2: u32,
    pub(crate) wild: u32,
}

pub(crate) fn live_pair(fx: &Fixture, w: &World<'_>) -> Live {
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let id = start(fx, a(), seed_for(1, Some(1)), None, T0);
    let players = w.side_units(id, SideRow::A);
    let wilds = w.side_units(id, SideRow::B);
    assert_eq!(
        (players.len(), wilds.len()),
        (2, 1),
        "a pack-1 start fields the whole PAIR and one wild"
    );
    let live = Live {
        id,
        u1: players[0].unit_id,
        u2: players[1].unit_id,
        wild: wilds[0].unit_id,
    };
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(live.u1),
        "the fastest party member holds the first window"
    );
    live
}

/// A forced pack-2 battle on map 4 for A's `PAIR`, Deploying since `T0`.
pub(crate) fn deploying_pair(fx: &Fixture, w: &World<'_>) -> u64 {
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let id = start(fx, a(), seed_for(4, None), Some(2), T0);
    assert_eq!(
        w.tactical(id).phase,
        Phase::Deploying,
        "a forced pack of two starts Deploying"
    );
    id
}

/// Seat `target` two tiles south of `attacker` (every shipped Light reaches distance 2).
pub(crate) fn seat_in_light_range(w: &World<'_>, attacker: u32, target: u32) {
    let from = w.unit(attacker);
    w.edit_unit(target, |t| {
        t.x = from.x;
        t.y = from.y + 2;
    });
}

// ===========================================================================
// The engine oracle for the round trip: the same game-core step, replayed in-test
// ===========================================================================

/// Hooks for a step that never reaches a wild turn or a delegated entry.
struct Oracle;

impl Hooks for Oracle {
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
        panic!("the oracle replays only steps that stop before any wild turn")
    }
    fn validate_delegated(
        &self,
        _state: &TacticalState,
        _unit: u32,
        _validated: &Validated,
    ) -> Result<(), HaltReason> {
        Err(HaltReason::NotAllowed(ActionKind::Item))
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

/// `before` stepped by the pure engine exactly as `submit_queue` asks it to.
fn engine_step(
    before: &TacticalBattle,
    now: i64,
    unit: u32,
    entries: Vec<QueuedAction>,
) -> TacticalBattle {
    let tuning = load_tactics_tuning().expect("tactics tuning content loads");
    let chart = TypeChart::new(&game_core::load_type_chart().expect("type chart content loads"));
    let rules = Rules {
        chart: &chart,
        tuning: &tuning,
    };
    let mut want = before.clone();
    want.submit_queue(now, Side::A, unit, entries, &rules, &mut Oracle)
        .expect("the oracle replays a legal step");
    want
}

pub(crate) fn loaded(fx: &Fixture, id: u64, now: i64) -> TacticalBattle {
    super::load(&fx.ctx_at(at(now)), id)
        .unwrap_or_else(|e| panic!("load({id}) refused: {e}"))
        .tb
}

/// `state.queued` is a derived mirror of `plans` (never stored), so it is compared through
/// `plans` only.
fn assert_same_battle(mut got: TacticalBattle, mut want: TacticalBattle, step: &str) {
    got.state.queued.clear();
    want.state.queued.clear();
    assert_eq!(
        got, want,
        "{step}: load(store(step(tb))) must equal step(tb), column for column"
    );
}

// ===========================================================================
// BT8.1 — client reducers: identity from ctx.sender(), re-validation, refusal before any write
// ===========================================================================

#[test]
fn submit_queue_refuses_a_non_owner_and_leaves_the_store_untouched_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    let got = submit(
        &fx,
        b(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    );
    assert_eq!(got, Err("not owner".to_string()));
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a refused submit writes nothing"
    );
}

#[test]
fn submit_and_cancel_refuse_a_missing_battle_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    assert_eq!(
        submit(
            &fx,
            a(),
            T0 + 1_000,
            4_242,
            live.u1,
            vec![QueuedAction::EndTurn]
        ),
        Err("battle not found".to_string())
    );
    assert_eq!(
        cancel(&fx, a(), T0 + 1_000, 4_242, live.u2),
        Err("battle not found".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn submit_queue_refuses_a_unit_of_another_battle_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    w.join(b(), 2);
    w.seed_party(b(), &[(21, 1, 0, 200), (22, 3, 1, 190)]);
    let theirs = start(&fx, b(), seed_for(1, Some(1)), None, T0);
    let foreign = w.side_units(theirs, SideRow::A)[0].unit_id;
    let before = w.snapshot();
    let got = submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        foreign,
        vec![QueuedAction::EndTurn],
    );
    assert_eq!(got, Err(format!("unit {foreign} not in battle")));
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn submit_queue_refuses_a_wild_unit_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    let err = submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.wild,
        vec![QueuedAction::EndTurn],
    )
    .expect_err("a wild unit never holds a player plan");
    assert!(
        err.starts_with("submit_queue: Not"),
        "the typed engine refusal (NotYourUnit / NotPlayerOwned), got {err:?}"
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn submit_queue_refuses_a_fainted_unit_with_the_typed_act_error_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let u2 = live.u2;
    w.edit_unit(u2, |u| {
        u.cur_hp = 0;
        u.state = UnitState::Fainted;
    });
    w.edit_tactical(live.id, |t| t.initiative.retain(|&u| u != u2));
    let before = w.snapshot();
    let got = submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        u2,
        vec![QueuedAction::EndTurn],
    );
    assert_eq!(got, Err(format!("submit_queue: Act(Fainted({u2}))")));
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn submit_queue_refuses_an_unaffordable_prequeue_and_stores_no_row_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let u2 = w.unit(live.u2);
    let plan = vec![
        heavy(&u2, live.wild),
        heavy(&u2, live.wild),
        heavy(&u2, live.wild),
    ];
    let before = w.snapshot();
    let err = submit(&fx, a(), T0 + 1_000, live.id, live.u2, plan)
        .expect_err("three Heavies (4, then 4 + 2 Exert, ...) never fit 6 AP");
    assert!(
        err.starts_with("submit_queue: Economy("),
        "the typed economy refusal, got {err:?}"
    );
    assert!(
        w.queues_of(live.id).is_empty(),
        "an unaffordable plan is never stored"
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn submit_queue_refuses_more_than_four_entries_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    let got = submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn; 5],
    );
    assert_eq!(got, Err("too many entries".to_string()));
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// Re-pinned by bt-9 (spec BT9.2): Recruit became legal, so only `Item` entries are still refused
/// at submit (R-bt-8-ITEMRULE); a LIVE Recruit is judged by the engine's own gate (a wild that is
/// not adjacent is the typed `NotAdjacent`), a pre-queued one is stored and judged at pop.
#[test]
fn submit_queue_refuses_items_and_a_far_live_recruit_but_stores_a_prequeued_one_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let item = QueuedAction::Item(ItemAction {
        item_id: 1,
        target: ActionTarget::SelfTarget,
    });
    let recruit = QueuedAction::Recruit(RecruitAction {
        target: live.wild,
        bait: None,
    });
    let before = w.snapshot();
    for (label, unit) in [("live Item", live.u1), ("pre-queued Item", live.u2)] {
        let got = submit(&fx, a(), T0 + 1_000, live.id, unit, vec![item]);
        assert!(
            got.is_err(),
            "{label}: items stay refused at submit, got {got:?}"
        );
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "{label}: nothing stored"
        );
    }
    let got = submit(&fx, a(), T0 + 1_000, live.id, live.u1, vec![recruit]);
    assert_eq!(
        got,
        Err(format!(
            "submit_queue: InvalidNow {{ reason: NotAdjacent {{ target: {} }} }}",
            live.wild
        )),
        "a live Recruit of a wild four tiles away is the engine's typed refusal"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a refused live Recruit writes nothing"
    );
    submit(&fx, a(), T0 + 1_000, live.id, live.u2, vec![recruit])
        .expect("a pre-queued Recruit is legal (adjacency is judged at pop)");
    assert_eq!(changed(&before, &w.snapshot()), vec!["battle_queue"]);
    let stored: Vec<(u32, Vec<QueuedAction>)> = w
        .queues_of(live.id)
        .into_iter()
        .map(|q| (q.unit_id, q.entries))
        .collect();
    assert_eq!(
        stored,
        vec![(live.u2, vec![recruit, QueuedAction::EndTurn])],
        "the stored plan is the Recruit plus the appended EndTurn"
    );
}

#[test]
fn submit_and_cancel_refuse_a_deploying_battle_as_not_active_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let before = w.snapshot();
    assert_eq!(
        submit(&fx, a(), T0 + 1_000, id, 1, vec![QueuedAction::EndTurn]),
        Err("battle is not active".to_string())
    );
    assert_eq!(
        cancel(&fx, a(), T0 + 1_000, id, 1),
        Err("battle is not active".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn cancel_queue_after_turn_start_consumed_the_plan_is_already_acting_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    assert_eq!(
        cancel(&fx, a(), T0 + 1_000, live.id, live.u1),
        Err("cancel_queue: AlreadyActing".to_string()),
        "the waiting unit's TurnStart already consumed any READY row"
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn cancel_queue_refuses_a_non_owner_and_the_owners_row_survives_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    )
    .expect("A pre-queues its own unit");
    assert_eq!(w.queues_of(live.id).len(), 1);
    let before = w.snapshot();
    assert_eq!(
        cancel(&fx, b(), T0 + 2_000, live.id, live.u2),
        Err("not owner".to_string())
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "the owner's READY row survives a stranger's cancel"
    );
}

#[test]
fn cancel_queue_for_a_unit_with_no_plan_that_has_not_acted_is_no_plan_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    assert_eq!(
        cancel(&fx, a(), T0 + 1_000, live.id, live.u2),
        Err("cancel_queue: NoPlan".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// A Deploying pack-2 battle for A's PAIR plus a fainted party member (13), a boxed monster
/// (19) and B's monster (27); one illegal pick set is offered and must be refused before any
/// write.
fn assert_deploy_refused(
    label: &str,
    caller: Identity,
    picks: Vec<DeployPick>,
    want: &str,
    traded: Option<u64>,
) {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let mut fainted = party_monster(a(), (13, 3, 2, 180));
    fainted.current_hp = 0;
    w.seed_monster(&fainted);
    w.seed_monster(&party_monster(a(), (19, 1, crate::PARTY_SLOT_NONE, 160)));
    w.seed_monster(&party_monster(b(), (27, 1, 0, 150)));
    let id = start(&fx, a(), seed_for(4, None), Some(2), T0);
    if let Some(mid) = traded {
        w.offers.seed(&offer(1, a(), b(), vec![mid]));
    }
    let before = w.snapshot();
    let got = deploy(&fx, caller, T0 + 1_000, id, picks);
    assert_eq!(got, Err(want.to_string()), "{label}");
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "{label}: a refused deploy writes nothing"
    );
}

#[test]
fn deploy_units_refuses_every_illegal_pick_set_before_any_write_bt8_1() {
    assert_deploy_refused("non-owner", b(), vec![pick(11, 0)], "not owner", None);
    assert_deploy_refused(
        "fainted pick",
        a(),
        vec![pick(13, 0)],
        "monster 13 is fainted",
        None,
    );
    assert_deploy_refused(
        "boxed monster",
        a(),
        vec![pick(19, 0)],
        "monster 19 not in party",
        None,
    );
    assert_deploy_refused(
        "another player's monster",
        a(),
        vec![pick(27, 0)],
        "monster 27 not owned by player",
        None,
    );
    assert_deploy_refused(
        "pick in an active trade",
        a(),
        vec![pick(12, 0)],
        "monster is in an active trade",
        Some(12),
    );
    assert_deploy_refused(
        "duplicate slot",
        a(),
        vec![pick(11, 0), pick(12, 0)],
        "duplicate slot 0",
        None,
    );
    assert_deploy_refused(
        "duplicate monster",
        a(),
        vec![pick(11, 0), pick(11, 1)],
        "duplicate monster_id 11",
        None,
    );
    assert_deploy_refused("no picks", a(), Vec::new(), "no picks", None);
    assert_deploy_refused(
        "four picks",
        a(),
        vec![pick(11, 0), pick(12, 1), pick(13, 2), pick(19, 0)],
        "too many picks",
        None,
    );
    assert_deploy_refused(
        "slot past the spawn row",
        a(),
        vec![pick(11, 3)],
        "slot 3 out of range",
        None,
    );
}

#[test]
fn deploy_units_refuses_a_battle_that_is_already_active_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    assert_eq!(
        deploy(&fx, a(), T0 + 1_000, live.id, vec![pick(11, 0)]),
        Err("battle is not deploying".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn prequeue_stores_exactly_the_entries_plus_end_turn_and_nothing_else_moves_bt8_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let u2 = w.unit(live.u2);
    let t1 = T0 + 5_000;
    let before = w.snapshot();
    submit(&fx, a(), t1, live.id, live.u2, vec![light(&u2, live.wild)])
        .expect("an affordable pre-queue for a unit that is not waiting is stored");
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec!["battle_queue"],
        "a pre-queue writes its READY row and nothing else: no clock, no deadline, no event"
    );
    let rows = w.queues_of(live.id);
    assert_eq!(rows.len(), 1);
    let q = &rows[0];
    assert_eq!(
        (q.unit_id, q.battle_id, q.owner, q.submitted_at_ms),
        (live.u2, live.id, a(), t1)
    );
    assert_eq!(
        q.entries,
        vec![light(&u2, live.wild), QueuedAction::EndTurn],
        "the stored plan is the entries plus the appended EndTurn"
    );
}

#[test]
fn deletion_gate_admits_a_battle_opened_before_the_request_and_refuses_one_opened_after_bt8_1() {
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        w.accounts.seed(&requested_deletion(
            new_account_row(a(), String::new(), 0),
            T0 + 1_000,
        ));
        submit(
            &fx,
            a(),
            T0 + 2_000,
            live.id,
            live.u2,
            vec![QueuedAction::EndTurn],
        )
        .expect("a battle opened BEFORE the deletion request stays completable");
        assert_eq!(w.queues_of(live.id).len(), 1);
    }
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        w.accounts.seed(&requested_deletion(
            new_account_row(a(), String::new(), 0),
            T0 - 1_000,
        ));
        let before = w.snapshot();
        let got = submit(
            &fx,
            a(),
            T0 + 2_000,
            live.id,
            live.u2,
            vec![QueuedAction::EndTurn],
        );
        assert_eq!(
            got,
            Err(crate::guards::REJECT_DELETION_GATED.to_string()),
            "a battle opened AFTER the request is refused with the gate text"
        );
        assert_eq!(changed(&before, &w.snapshot()), none());
    }
}

// ===========================================================================
// BT8.2 — start_wild_tactical, deploy, formation, hydration
// ===========================================================================

#[test]
fn pack_of_one_start_inserts_every_row_and_runs_the_chain_to_the_first_player_window_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let seed = seed_for(1, Some(1));
    let id = start(&fx, a(), seed, None, T0);
    let map = map_def(1);

    // The anchor: Ongoing, wild opponent, the WHOLE party on side A, one wild on side B.
    let anchor = w.anchor(id).expect("start inserts the anchor battle row");
    assert_eq!(
        (anchor.player_identity, anchor.opponent_identity),
        (a(), crate::WILD_IDENTITY)
    );
    assert_eq!(anchor.state.outcome, BattleOutcome::Ongoing);
    assert_eq!(anchor.party_monster_ids, vec![11, 12]);
    assert!(
        anchor.opponent_monster_ids.is_empty(),
        "a wild has no monster row"
    );
    assert_eq!(anchor.created_at_ms, T0);
    let side_a_hp: Vec<u16> = anchor
        .state
        .side_a
        .team
        .iter()
        .map(|m| m.current_hp)
        .collect();
    assert_eq!(
        side_a_hp,
        vec![w.monster(11).current_hp, w.monster(12).current_hp]
    );
    assert_eq!(anchor.state.side_b.team.len(), 1);

    // battle_tactical.
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.format, t.map_id, t.content_version),
        (BattleKind::Wild, 0, 1, crate::CONTENT_VERSION)
    );
    assert!(zone0().battle_map_pool.contains(&t.map_id));
    assert_eq!(
        (t.phase, t.round, t.tie_priority_side),
        (Phase::Active, 1, SideRow::A)
    );

    // battle_secret: a salted roll stream, nothing drawn yet.
    let secret = w.secret(id);
    assert_eq!(secret.seed, splitmix64(seed ^ BATTLE_SEED_SALT));
    assert_ne!(
        secret.seed, seed,
        "the roll stream is never the raw encounter seed"
    );
    assert_eq!(
        secret.action_seq, 0,
        "no roll is drawn before the first window"
    );

    // battle_wild_unit.
    let wild_rows = w.wild_units_of(id);
    assert_eq!(wild_rows.len(), 1);
    let wr = &wild_rows[0];
    assert_eq!(
        (wr.wild_index, wr.individuality_seed),
        (0, wild_seed(seed, 0))
    );
    assert!(
        [1, 2, 3].contains(&wr.species_id),
        "a zone-0 wild is species 1, 2 or 3, got {}",
        wr.species_id
    );
    let (lo, hi) = zone0_band(wr.species_id);
    assert!(
        (lo..=hi).contains(&wr.level),
        "wild level {} inside its band {lo}..={hi}",
        wr.level
    );

    // Player units: the two conscious party members in party order, on spawn_a.
    let players = w.side_units(id, SideRow::A);
    assert_eq!(players.len(), 2);
    for (i, (u, mid)) in players.iter().zip([11u64, 12]).enumerate() {
        let m = w.monster(mid);
        let levers = species_def(m.species_id).tactics;
        let slot = u8::try_from(i).expect("slot fits u8");
        assert_eq!(
            (u.owner, u.slot, u.monster_id, u.wild_index),
            (Some(a()), slot, Some(mid), None),
            "player unit {i}"
        );
        assert_eq!(
            (u.species_id, u.level, u.affinity),
            (m.species_id, m.level, species_def(m.species_id).affinity),
            "player unit {i}"
        );
        assert_eq!(
            (u.x, u.y),
            (map.spawn_a[i].x, map.spawn_a[i].y),
            "player unit {i}"
        );
        assert_eq!(
            (u.cur_hp, u.stats),
            (m.current_hp, stats_of(&m)),
            "player unit {i}"
        );
        assert_eq!(
            (u.skill_ids.clone(), u.movement, u.stance),
            (levers.kit.to_vec(), class_row(levers.movement), None),
            "player unit {i}"
        );
        assert_eq!(
            (u.state, u.guard, u.status),
            (UnitState::Active, false, None),
            "player unit {i}"
        );
    }
    let (first, second) = (&players[0], &players[1]);
    assert_eq!(t.turn_state, TurnState::Waiting(first.unit_id));
    assert_eq!(
        (first.ap, first.first_stand),
        (6, false),
        "TurnStart refreshed the waiting unit's budget and spent its First-Stand"
    );
    assert_eq!(
        (second.ap, second.first_stand),
        (0, true),
        "a unit whose turn has not started is idle and still First-Standing"
    );

    // The wild unit: rebuilt from its individuality seed, full HP, on spawn_b, with its stance.
    let wilds = w.side_units(id, SideRow::B);
    assert_eq!(wilds.len(), 1);
    let wu = &wilds[0];
    let wild_species = species_def(wr.species_id);
    let levers = wild_species.tactics;
    let built = game_core::build_monster(
        wr.individuality_seed,
        wild_species.id,
        &wild_species.base_stats,
        Level::new(wr.level).expect("a band level is a level"),
    );
    assert_eq!(
        (wu.owner, wu.slot, wu.wild_index, wu.monster_id),
        (None, 0, Some(0), None)
    );
    assert_eq!(
        (wu.species_id, wu.level, wu.stats),
        (wr.species_id, wr.level, built.derived_stats)
    );
    assert_eq!(wu.cur_hp, wu.stats.hp, "a fresh wild is at full HP");
    assert_eq!((wu.x, wu.y), (map.spawn_b[0].x, map.spawn_b[0].y));
    assert_eq!(
        (wu.skill_ids.clone(), wu.movement, wu.stance),
        (
            levers.kit.to_vec(),
            class_row(levers.movement),
            Some(stance_row(levers.stance))
        )
    );
    assert_eq!((wu.ap, wu.first_stand), (0, true), "the wild has not acted");
    assert_eq!(
        t.initiative,
        vec![first.unit_id, second.unit_id, wu.unit_id],
        "initiative holds every living unit, fastest first"
    );

    // The side-A clock and its one window row, the transcript, the remembered formation.
    let clock = w.clock(id);
    let open = T0 + i64::from(BATTLE_START_CAP_MS);
    assert_eq!((clock.side, clock.player), (SideRow::A, a()));
    assert_eq!(
        (
            clock.window_seq,
            clock.window_open_ms,
            clock.deadline_ms,
            clock.windows_this_unit_turn
        ),
        (1, Some(open), Some(open + PVE_WINDOW_MS), 1),
        "the window opens after the BattleStarted pad and runs the PvE budget"
    );
    let windows = w.deadlines_of(id);
    assert_eq!(windows.len(), 1, "exactly one window row");
    assert_eq!(
        (
            windows[0].unit_id,
            windows[0].window_seq,
            windows[0].scheduled_at
        ),
        (first.unit_id, 1, time(open + PVE_WINDOW_MS)),
        "armed at exactly the clock's deadline"
    );
    let events = w.events_of(id);
    assert_eq!(
        events.len(),
        1,
        "only BattleStarted precedes the first window"
    );
    assert_eq!((events[0].seq, events[0].round), (0, 1));
    assert!(matches!(
        &events[0].payload,
        EventPayload::BattleStarted(s) if s.round == 1
    ));
    assert_eq!(w.formation_of(a()), Some(vec![11, 12]));
    assert!(
        w.deploys_of(id).is_empty(),
        "no staging row for an auto-deploy"
    );
    assert!(w.queues_of(id).is_empty());
    assert!(w.advances_of(id).is_empty());
    assert!(w.gcs_of(id).is_empty());
}

/// A wild battle of a character standing in zone 1 is fought on a map of zone 1's pool, against a
/// wild zone 1's encounter table lists.
///
/// Zone 1's pool is `[1, 2, 4, 5]` and zone 0's is `[1, 3, 4, 6]`, so an encounter seed whose map
/// index is 1 lands map 2 in zone 1 and map 3 in zone 0.
///
/// kills: the pool or the encounter entries read from zone 0's content whatever zone the character
/// stands in.
#[test]
fn a_zone_1_wild_start_draws_its_map_and_its_wilds_from_zone_1s_table() {
    /// Battles started. For the level-5 lead zone 1 draws species 2 (weight 10) or species 21
    /// (weight 7), so 7 wilds in 17 are a species zone 0 does not list: about 5 of 12. All 12
    /// would be species 2 for about 1 run of fixed seeds in 600.
    const PROBES: usize = 12;
    /// Each zone's pool holds this many maps.
    const POOL_LEN: usize = 4;
    const ZONE_0_SPECIES: [u32; 3] = [1, 2, 3];

    let listed = |zone_id: u32| -> Vec<u32> {
        game_core::load_encounters()
            .expect("encounter content loads")
            .into_iter()
            .find(|t| t.zone_id == zone_id)
            .unwrap_or_else(|| panic!("zone {zone_id} has an encounter table"))
            .entries
            .iter()
            .map(|e| e.species_id)
            .collect()
    };
    assert_eq!(
        listed(0),
        ZONE_0_SPECIES,
        "PRECONDITION: the species zone 0's table lists"
    );
    let zone_1_species = listed(1);

    let seeds = (1u64..)
        .filter(|&s| pick_map_index(POOL_LEN, s).expect("the pool is not empty") == 1)
        .take(PROBES);
    let mut wild_species: Vec<u32> = Vec::new();
    for seed in seeds {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        let joined = w
            .characters
            .rows()
            .into_iter()
            .find(|c| c.entity_id == 1)
            .expect("the joined player has a character");
        assert_eq!(w.characters.remove(1), 1);
        w.characters.seed(&Character {
            zone_id: 1,
            ..joined
        });
        w.seed_party(a(), &PAIR);
        let zones: Vec<u32> = w.characters.rows().iter().map(|c| c.zone_id).collect();
        assert_eq!(
            zones,
            vec![1],
            "PRECONDITION: the one character stands in zone 1"
        );
        assert_eq!(
            w.monster(PAIR[0].0).level,
            5,
            "PRECONDITION: the lead's level, which the encounter entries are filtered by"
        );

        let id = start(&fx, a(), seed, Some(1), T0);

        assert_eq!(
            w.tactical(id).map_id,
            2,
            "seed {seed}: index 1 of zone 1's pool is map 2"
        );
        let wilds = w.wild_units_of(id);
        assert_eq!(wilds.len(), 1, "seed {seed}: a pack of one");
        assert!(
            zone_1_species.contains(&wilds[0].species_id),
            "seed {seed}: species {} is not in zone 1's table",
            wilds[0].species_id
        );
        wild_species.push(wilds[0].species_id);
    }
    assert!(
        wild_species.iter().any(|s| !ZONE_0_SPECIES.contains(s)),
        "no wild is a species only zone 1 lists: {wild_species:?}"
    );
}

#[test]
fn forced_pack_of_two_starts_deploying_with_one_deploy_window_row_and_no_units_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let seed = seed_for(4, None);
    let id = start(&fx, a(), seed, Some(2), T0);
    let t = w.tactical(id);
    assert_eq!(
        (t.phase, t.turn_state, t.map_id, t.round),
        (Phase::Deploying, TurnState::NotActive, 4, 1)
    );
    assert!(
        w.units_of(id).is_empty(),
        "no battle_unit row before the deploy"
    );
    assert!(
        w.deploys_of(id).is_empty(),
        "no battle_deploy row before the owner deploys"
    );
    let window = w.only_deadline(id);
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (DEPLOY_WINDOW_UNIT, 0, time(T0 + PVE_WINDOW_MS)),
        "the 300 s deploy window rides the (battle, 0, 0) row"
    );
    let clock = w.clock(id);
    // NAMED INTENTIONAL CHANGE (bt-12 B, plan REV B2.6 / B2.11): the pack >= 2 start writes the
    // Deploying deadline into the side-A clock (the client's "Still there?" countdown reads it), at
    // the same instant the deploy window row is armed; no turn window is open (`window_open_ms`
    // None, `window_seq` 0). Was `(0, None, None)`.
    let pve_deploy_ms = i64::from(
        load_tactics_tuning()
            .expect("tactics tuning content loads")
            .pve_deploy_ms,
    );
    assert_eq!(
        (clock.window_seq, clock.window_open_ms, clock.deadline_ms),
        (0, None, Some(T0 + pve_deploy_ms)),
        "no turn window has opened; the deploy deadline is on the clock"
    );
    let wilds: Vec<(u8, u32)> = w
        .wild_units_of(id)
        .iter()
        .map(|r| (r.wild_index, r.individuality_seed))
        .collect();
    assert_eq!(
        wilds,
        vec![(0, wild_seed(seed, 0)), (1, wild_seed(seed, 1))],
        "one battle_wild_unit per wild, each with its derived individuality seed"
    );
    let secret = w.secret(id);
    assert_eq!(
        (secret.seed, secret.action_seq),
        (splitmix64(seed ^ BATTLE_SEED_SALT), 0)
    );
    assert!(w.events_of(id).is_empty(), "the battle has not started yet");
    let anchor = w.anchor(id).expect("the anchor exists from Deploying on");
    assert_eq!(anchor.state.outcome, BattleOutcome::Ongoing);
    assert!(
        crate::guards::is_in_ongoing_battle(&fx.ctx(), a()),
        "a Deploying battle already holds its player"
    );
}

#[test]
fn deploy_units_materialises_the_picks_and_swaps_the_deploy_window_for_a_turn_window_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let id = start(&fx, a(), seed_for(4, None), Some(2), T0);
    deploy(&fx, a(), T0 + 10_000, id, vec![pick(12, 0), pick(11, 1)])
        .expect("a legal pick set deploys");
    let map = map_def(4);
    assert!(
        w.deploys_of(id).is_empty(),
        "the staging row is written and consumed in the deploy transaction"
    );
    let players = w.side_units(id, SideRow::A);
    let placed: Vec<(Option<u64>, u8, u8, u8)> = players
        .iter()
        .map(|u| (u.monster_id, u.slot, u.x, u.y))
        .collect();
    assert_eq!(
        placed,
        vec![
            (Some(12), 0, map.spawn_a[0].x, map.spawn_a[0].y),
            (Some(11), 1, map.spawn_a[1].x, map.spawn_a[1].y),
        ],
        "each pick lands on its slot's spawn tile"
    );
    for u in &players {
        let mid = u.monster_id.expect("a player unit names its monster");
        assert_eq!((u.owner, u.cur_hp), (Some(a()), w.monster(mid).current_hp));
    }
    let wilds: Vec<(Option<u8>, u8, u8, u8)> = w
        .side_units(id, SideRow::B)
        .iter()
        .map(|u| (u.wild_index, u.slot, u.x, u.y))
        .collect();
    assert_eq!(
        wilds,
        vec![
            (Some(0), 0, map.spawn_b[0].x, map.spawn_b[0].y),
            (Some(1), 1, map.spawn_b[1].x, map.spawn_b[1].y),
        ]
    );
    assert_eq!(
        w.formation_of(a()),
        Some(vec![12, 11]),
        "the formation remembers the picks in slot order"
    );
    let t = w.tactical(id);
    let fastest = players
        .iter()
        .find(|u| u.monster_id == Some(11))
        .expect("monster 11 deployed")
        .unit_id;
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Active, TurnState::Waiting(fastest))
    );
    let window = w.only_deadline(id);
    let clock = w.clock(id);
    assert_eq!(
        (window.unit_id, window.window_seq, clock.window_seq),
        (fastest, 1, 1),
        "the deploy window row is gone; exactly one turn window is armed"
    );
    assert_eq!(
        window.scheduled_at,
        time(clock.deadline_ms.expect("an open window has a deadline"))
    );
    assert!(matches!(
        w.events_of(id).first().map(|e| e.payload.clone()),
        Some(EventPayload::BattleStarted(s)) if s.round == 1
    ));
}

// ===========================================================================
// bt-12 increment B (BT12.2): the anchor seats the whole pack; the Deploying deadline on the clock
// ===========================================================================
//
// SOURCE OF TRUTH: memory/projects/monster-realm-bt-12-plan-b.md §2.3 as amended by REV B2.6 (the
// pack >= 2 start writes ONLY `deadline_ms: Some(deploy_deadline_ms(now, &tuning))` into the side-A
// clock; `window_open_ms` stays None) and F5 (the first `apply_step` of `materialize` replaces it with
// the first turn window). Names end `_bt12_2` (the BT12.2 CHECK filters `test(/_bt12_2/)`). RED REASON:
// on the API freeze the anchor's side B holds wild 0 only and the pack >= 2 clock is `(0, None, None)`.

/// The pve deploy window of the loaded tuning, in ms.
fn loaded_pve_deploy_ms() -> i64 {
    i64::from(
        load_tactics_tuning()
            .expect("tactics tuning content loads")
            .pve_deploy_ms,
    )
}

/// The pve turn window of the loaded tuning, in ms.
fn loaded_pve_window_ms() -> i64 {
    i64::from(
        load_tactics_tuning()
            .expect("tactics tuning content loads")
            .pve_window_ms,
    )
}

/// A forced pack >= 2 start's anchor seats EVERY wild of the pack in its side B, in `wild_index`
/// order, each built exactly as wild 0 always was (`build_monster` from the individuality seed at
/// the band level: full HP, the derived stats, the species' learnable skills, no status), wild 0 the
/// lead; side A is the party, untouched. Driven for a pack of two (PAIR) and of three (TRIO).
///
/// WRONG IMPL KILLED: the API freeze (side B = wild 0 only: the client's composition list shows
/// one wild of a pack of two); the pack seated out of `wild_index` order or truncated; a wild built
/// from wild 0's seed / species / level (copies); a wild at a fraction of its HP or with another
/// wild's stats; a lead other than wild 0 (R7: every wild is conscious at start); side A altered.
#[test]
fn pack_of_two_start_seats_every_wild_in_the_anchor_side_b_bt12_2() {
    for (party, pack) in [(&PAIR[..], 2_u8), (&TRIO[..], 3_u8)] {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        w.seed_party(a(), party);
        let id = start(&fx, a(), seed_for(4, None), Some(pack), T0);
        let anchor = w.anchor(id).expect("the anchor exists from Deploying on");
        let wilds = w.wild_units_of(id);
        assert_eq!(
            wilds.len(),
            usize::from(pack),
            "pack {pack}: one battle_wild_unit per wild"
        );
        let side_b = &anchor.state.side_b;
        assert_eq!(
            side_b.team.len(),
            usize::from(pack),
            "pack {pack}: the anchor's side B seats the whole pack"
        );
        for (i, wr) in wilds.iter().enumerate() {
            assert_eq!(
                usize::from(wr.wild_index),
                i,
                "fixture: the wild rows in wild_index order"
            );
            let species = species_def(wr.species_id);
            let built = game_core::build_monster(
                wr.individuality_seed,
                species.id,
                &species.base_stats,
                Level::new(wr.level).expect("a band level is a level"),
            );
            let want = game_core::BattleMonster {
                species_id: wr.species_id,
                affinity: species.affinity,
                level: wr.level,
                current_hp: built.derived_stats.hp,
                max_hp: built.derived_stats.hp,
                stats: built.derived_stats,
                known_skill_ids: species.learnable_skill_ids.clone(),
                status: None,
            };
            assert_eq!(
                side_b.team[i], want,
                "pack {pack}: side B member {i} is wild {i}, rebuilt from its seed"
            );
        }
        assert_eq!(side_b.active, 0, "pack {pack}: wild 0 is the lead");
        let side_a: Vec<u32> = anchor
            .state
            .side_a
            .team
            .iter()
            .map(|m| m.species_id)
            .collect();
        let party_species: Vec<u32> = party.iter().map(|&(_, species, _, _)| species).collect();
        assert_eq!(side_a, party_species, "pack {pack}: side A is the party");
        assert_eq!(anchor.state.side_a.active, 0, "pack {pack}: the party lead");
    }
}

/// The pack >= 2 start writes the Deploying deadline `now + pve_deploy_ms` (the loaded tuning) into
/// the side-A clock, the SAME instant the deploy window row is armed at; no turn window is open
/// (`window_open_ms` None, `window_seq` 0, no window counted). Driven at two start instants.
///
/// WRONG IMPL KILLED: the API freeze (`deadline_ms` None: the client's "Still there?" countdown has
/// nothing to read during Deploying — BT12.2); `window_open_ms` written too (an open window at seq 0
/// is an engine-impossible state, REV B2.6); the deadline from `pve_window_ms` or `pvp_deploy_ms`
/// (pinned on a hand-built tuning by `deploy_deadline_ms_adds_pve_deploy_ms_not_the_window_bt12_2`);
/// the clock and the schedule row computed from two different instants (R6); a deadline from T0
/// whatever `now` is.
#[test]
fn pack_of_two_start_writes_the_deploy_deadline_on_the_side_a_clock_bt12_2() {
    for now in [T0, T0 + 12_345] {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        w.seed_party(a(), &PAIR);
        let id = start(&fx, a(), seed_for(4, None), Some(2), now);
        assert_eq!(w.tactical(id).phase, Phase::Deploying, "fixture: Deploying");
        let clock = w.clock(id);
        let deadline = now + loaded_pve_deploy_ms();
        assert_eq!(
            (clock.side, clock.player),
            (SideRow::A, a()),
            "the side-A clock"
        );
        assert_eq!(
            (
                clock.window_seq,
                clock.window_open_ms,
                clock.deadline_ms,
                clock.windows_this_unit_turn
            ),
            (0, None, Some(deadline), 0),
            "start at {now}: the deploy deadline, no open window"
        );
        let window = w.only_deadline(id);
        assert_eq!(
            (window.unit_id, window.window_seq, window.scheduled_at),
            (DEPLOY_WINDOW_UNIT, 0, time(deadline)),
            "start at {now}: the deploy window row is armed at the clock's deadline"
        );
    }
}

/// Deploying the picks replaces the Deploying deadline on the clock with the FIRST TURN window: the
/// clock carries that window's seq, open and deadline (`open + pve_window_ms`), and the one window
/// row is armed at it — nothing of the deploy deadline survives.
///
/// WRONG IMPL KILLED: a deploy deadline that leaks past `deploy_units` (the turn window keeps the
/// Deploying deadline: the countdown and the idle clock fire early or late); a first window opened
/// before the deploy instant; the window row left at the deploy deadline (two clocks disagreeing);
/// and (red on the freeze) a pack >= 2 start that wrote no deadline to replace.
#[test]
fn deploy_units_replaces_the_deploy_deadline_with_the_first_turn_window_bt12_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let deploy_deadline = T0 + loaded_pve_deploy_ms();
    assert_eq!(
        w.clock(id).deadline_ms,
        Some(deploy_deadline),
        "before the deploy: the Deploying deadline is on the clock"
    );
    let at_ms = T0 + 10_000;
    deploy(&fx, a(), at_ms, id, vec![pick(11, 0), pick(12, 1)]).expect("a legal pick set deploys");
    let clock = w.clock(id);
    let open = clock
        .window_open_ms
        .expect("the first turn window is open after the deploy");
    assert!(
        open >= at_ms,
        "the first window opens at or after the deploy ({open} >= {at_ms})"
    );
    assert_eq!(
        (
            clock.window_seq,
            clock.deadline_ms,
            clock.windows_this_unit_turn
        ),
        (1, Some(open + loaded_pve_window_ms()), 1),
        "the first turn window's seq, deadline and count"
    );
    assert_ne!(
        clock.deadline_ms,
        Some(deploy_deadline),
        "the Deploying deadline is gone"
    );
    let window = w.only_deadline(id);
    assert_ne!(
        window.unit_id, DEPLOY_WINDOW_UNIT,
        "the deploy window row is gone"
    );
    assert_eq!(
        (window.window_seq, window.scheduled_at),
        (1, time(open + loaded_pve_window_ms())),
        "one window row, armed at the clock's deadline"
    );
}

/// A pack-1 start never writes the Deploying deadline: the clock holds the first turn window the
/// engine opened inside `materialize` (open after the BattleStarted pad, deadline open + the PvE
/// window), never `now + pve_deploy_ms`.
///
/// WRONG IMPL KILLED (R6): the deploy deadline written on the pack-1 path too (a stale deadline the
/// first window would have to overwrite — or, written after `materialize`, the turn window's deadline
/// clobbered by the deploy one); a deploy window row armed for a battle that never deploys.
#[test]
fn pack_of_one_start_keeps_the_deploy_deadline_off_the_clock_bt12_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    assert_eq!(
        w.tactical(id).phase,
        Phase::Active,
        "fixture: a pack of one is Active at once"
    );
    let clock = w.clock(id);
    let open = T0 + i64::from(BATTLE_START_CAP_MS);
    assert_eq!(
        (clock.window_seq, clock.window_open_ms, clock.deadline_ms),
        (1, Some(open), Some(open + loaded_pve_window_ms())),
        "the first turn window, as the engine opened it"
    );
    assert_ne!(
        clock.deadline_ms,
        Some(T0 + loaded_pve_deploy_ms()),
        "never the Deploying deadline"
    );
    let windows = w.deadlines_of(id);
    assert_eq!(windows.len(), 1, "exactly one window row");
    assert_ne!(
        windows[0].unit_id, DEPLOY_WINDOW_UNIT,
        "no deploy window row for a battle that never deploys"
    );
}

/// `deploy_deadline_ms(now, tuning)` is `now + pve_deploy_ms` of the tuning GIVEN — on a hand-built
/// tuning whose four window lengths all differ (the shipped RON has pve_deploy_ms == pve_window_ms,
/// so a swap is invisible on content) — and saturates instead of overflowing.
///
/// WRONG IMPL KILLED: `pve_window_ms`, `pvp_deploy_ms` or `pvp_window_ms` read instead; the design
/// constant read instead of the tuning given; `now` dropped; a wrapping add (a far-future `now`
/// would arm a deadline in the past).
#[test]
fn deploy_deadline_ms_adds_pve_deploy_ms_not_the_window_bt12_2() {
    let hand = game_core::tactics::TacticsTuning {
        pve_deploy_ms: 77_003,
        pve_window_ms: 123_001,
        pvp_deploy_ms: 45_007,
        pvp_window_ms: 30_011,
        ..game_core::tactics::TacticsTuning::DESIGN
    };
    assert_eq!(
        super::deploy_deadline_ms(T0, &hand),
        T0 + 77_003,
        "T0 + pve_deploy_ms"
    );
    assert_eq!(
        super::deploy_deadline_ms(0, &hand),
        77_003,
        "from the epoch"
    );
    assert_eq!(
        super::deploy_deadline_ms(T0 + 9, &hand),
        T0 + 9 + 77_003,
        "now is read"
    );
    assert_eq!(
        super::deploy_deadline_ms(i64::MAX - 5, &hand),
        i64::MAX,
        "saturates at i64::MAX"
    );
}

/// A refusal of ordinary play: the grass caller starts nothing and logs nothing.
fn routine(reason: &str) -> WildStartRefusal {
    WildStartRefusal::Routine(reason.to_string())
}

/// A refusal the grass caller logs.
fn fault(reason: &str) -> WildStartRefusal {
    WildStartRefusal::Fault(reason.to_string())
}

/// `start_wild_tactical` refused for `a()` after `setup` with exactly `want` (its class and its
/// text), with the store byte-identical.
fn assert_start_refused(
    label: &str,
    pack: Option<u8>,
    want: WildStartRefusal,
    setup: impl FnOnce(&Fixture, &World<'_>),
) {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    setup(&fx, &w);
    let before = w.snapshot();
    let got = fx.run_as_at(module(), at(T0), |ctx| {
        let seed = seed_for(1, Some(1));
        super::start_wild_tactical(ctx, a(), seed, seed, pack)
    });
    assert_eq!(got, Err(want), "{label}");
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "{label}: a refused start writes nothing"
    );
}

#[test]
fn start_refuses_bad_packs_busy_or_unfit_parties_and_writes_nothing_bt8_2() {
    assert_start_refused("pack 4", Some(4), fault("pack must be 1..=3"), |_, w| {
        w.seed_party(a(), &TRIO);
    });
    assert_start_refused("pack 0", Some(0), fault("pack must be 1..=3"), |_, w| {
        w.seed_party(a(), &TRIO);
    });
    assert_start_refused(
        "pack beyond the conscious party",
        Some(3),
        fault("pack 3 exceeds the conscious party (2)"),
        |_, w| {
            w.seed_party(a(), &PAIR);
            let mut down = party_monster(a(), (13, 3, 2, 180));
            down.current_hp = 0;
            w.seed_monster(&down);
        },
    );
    assert_start_refused(
        "already in a battle",
        None,
        routine("already in an ongoing battle"),
        |fx, w| {
            w.seed_party(a(), &PAIR);
            start(fx, a(), seed_for(1, Some(1)), None, T0 - 10);
        },
    );
    assert_start_refused(
        "whole party fainted",
        None,
        routine("party has no conscious monster"),
        |_, w| {
            for spec in PAIR {
                let mut m = party_monster(a(), spec);
                m.current_hp = 0;
                w.seed_monster(&m);
            }
        },
    );
    assert_start_refused("no party", None, routine("no party monster"), |_, _| {});
    assert_start_refused(
        "party monster in a trade",
        None,
        routine("monster is in an active trade"),
        |_, w| {
            w.seed_party(a(), &PAIR);
            w.offers.seed(&offer(1, a(), b(), vec![12]));
        },
    );
    assert_start_refused(
        "subject mid-grace",
        None,
        routine(crate::guards::REJECT_DELETION_GATED),
        |_, w| {
            w.seed_party(a(), &PAIR);
            w.accounts.seed(&requested_deletion(
                new_account_row(a(), String::new(), 0),
                T0 - 1_000,
            ));
        },
    );
    assert_start_refused("no character", None, fault("no character"), |_, w| {
        w.seed_party(a(), &PAIR);
        assert_eq!(w.characters.remove(1), 1);
    });
    // A party monster whose species the content lacks is a fault, not ordinary play.
    assert_start_refused(
        "party monster of a species the content lacks",
        None,
        fault("species 9999 not in content"),
        |_, w| {
            let mut m = party_monster(a(), (11, 1, 0, 200));
            m.species_id = 9_999;
            w.seed_monster(&m);
        },
    );
}

/// A forced pack of two waits in Deploying, so no auto-deploy dry run (whose own escrow guard
/// refuses first on a pack of one) can mask the START-time escrow guard of `start_wild_tactical`:
/// each of the trio's monsters (first, middle, last) escrowed in an active offer the walker
/// initiates — and the middle one escrowed as the COUNTERPARTY of a third player's offer — is
/// refused "monster is in an active trade" with nothing written.
///
/// Survivor of the `begin_encounter (encounter path)` row of
/// `trading_tests::nh_escrowed_monster_is_refused_by_every_guarded_reducer`, deleted by bt-17
/// (the pack-1 "party monster in a trade" arm of
/// `start_refuses_bad_packs_busy_or_unfit_parties_and_writes_nothing_bt8_2` is shadowed by the
/// auto-deploy guard).
///
/// kills: `reject_if_monster_in_trade` dropped from `start_wild_tactical`; a guard reading only
/// the initiator chain (the counterparty arm); a guard on one position of the party only.
#[test]
fn wild_start_refuses_an_escrowed_party_monster_for_a_deploying_pack_bt17_2() {
    for escrowed in [11u64, 12, 13] {
        assert_start_refused(
            &format!("pack 2, monster {escrowed} offered by the walker"),
            Some(2),
            routine("monster is in an active trade"),
            |_, w| {
                w.seed_party(a(), &TRIO);
                w.offers.seed(&offer(1, a(), b(), vec![escrowed]));
            },
        );
    }
    assert_start_refused(
        "pack 2, monster 12 asked for by a third player",
        Some(2),
        routine("monster is in an active trade"),
        |_, w| {
            w.seed_party(a(), &TRIO);
            w.offers.seed(&TradeOffer {
                counterparty_monster_ids: vec![12],
                ..offer(1, c(), a(), Vec::new())
            });
        },
    );
}

/// The two wild-start calls the trade-held arms below make: a forced pack of two (Deploying, no
/// auto-deploy) and the natural pack of one (auto-deploys).
fn trade_held_calls() -> [(&'static str, u64, Option<u8>); 2] {
    [
        ("forced pack 2", seed_for(4, None), Some(2)),
        ("natural pack 1", seed_for(1, Some(1)), None),
    ]
}

/// `start_wild_tactical` for `a()` as the grass path calls it (sender = the module).
fn trade_held_start(fx: &Fixture, seed: u64, pack: Option<u8>) -> Result<u64, WildStartRefusal> {
    fx.run_as_at(module(), at(T0), |ctx| {
        super::start_wild_tactical(ctx, a(), seed, seed, pack)
    })
}

/// The trade-session tables `reject_if_monster_locked` reads, registered on top of the tactics
/// world; returns the primary handle.
pub(crate) fn trade_session_table(fx: &Fixture) -> Handle<'_, crate::schema::TradeSession, u64> {
    use crate::schema::TradeSession;
    let sessions = fx
        .table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| r.session_id)
        .writable()
        .unique();
    let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    sessions
}

/// Session 700 between `a()` and `b()` whose `a()` side lists monster 12: `a()` opens it
/// (`walker_opens`) or is its partner, and `a()`'s side is `confirmed` or not. The other side is
/// empty and unconfirmed.
fn walker_session(walker_opens: bool, confirmed: bool) -> crate::schema::TradeSession {
    use game_core::trading::TradeSessionOffer;
    let listed = TradeSessionOffer {
        monster_ids: vec![12],
        ..Default::default()
    };
    let (opener, partner) = if walker_opens { (a(), b()) } else { (b(), a()) };
    let (opener_offer, partner_offer) = if walker_opens {
        (listed, TradeSessionOffer::default())
    } else {
        (TradeSessionOffer::default(), listed)
    };
    crate::schema::TradeSession {
        session_id: 700,
        opener,
        partner,
        opener_offer,
        partner_offer,
        opener_confirmed: walker_opens && confirmed,
        partner_confirmed: !walker_opens && confirmed,
        revision: 0,
        created_at_ms: T0,
    }
}

/// A party monster held by a trade refuses the wild start as ROUTINE play with the trade text,
/// and nothing is written: monster 12 of the walker's trio in an active offer the walker
/// initiated, in another player's offer naming it on the walker's (counterparty) side, on the
/// walker's confirmed side of a session it opened, and on the walker's confirmed side of a
/// session it joined as partner. Each arm runs at a forced pack of two and at the natural pack
/// of one. The control: the same sessions with the walker's side unconfirmed start the battle.
///
/// kills: the trade-held refusal classed as a fault (the grass caller would log it and charge its
/// limiter); its text changed; the session source left out of the start's trade guard.
#[test]
fn a_wild_start_refused_for_a_trade_held_party_monster_is_routine_and_writes_nothing_wr261204g_1() {
    type OfferArm = (&'static str, fn() -> TradeOffer);
    let offer_arms: [OfferArm; 2] = [
        ("the walker's own offer lists monster 12", || {
            offer(1, a(), b(), vec![12])
        }),
        (
            "another player's offer asks the walker for monster 12",
            || TradeOffer {
                counterparty_monster_ids: vec![12],
                ..offer(1, b(), a(), Vec::new())
            },
        ),
    ];
    for (arm, trade) in offer_arms {
        for (call, seed, pack) in trade_held_calls() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1);
            w.seed_party(a(), &TRIO);
            w.offers.seed(&trade());
            let before = w.snapshot();
            assert_eq!(
                trade_held_start(&fx, seed, pack),
                Err(WildStartRefusal::Routine(
                    "monster is in an active trade".to_string()
                )),
                "{arm}, {call}: a routine refusal with the trade text"
            );
            assert_eq!(
                changed(&before, &w.snapshot()),
                none(),
                "{arm}, {call}: the refused start writes nothing"
            );
        }
    }
    for (arm, walker_opens) in [
        ("the walker opened the session", true),
        ("the walker is the session's partner", false),
    ] {
        for (call, seed, pack) in trade_held_calls() {
            let fx = fixture();
            let w = world(&fx);
            let sessions = trade_session_table(&fx);
            w.join(a(), 1);
            w.seed_party(a(), &TRIO);
            sessions.seed(&walker_session(walker_opens, true));
            let before = (w.snapshot(), row_set(&sessions.rows()));
            assert_eq!(
                trade_held_start(&fx, seed, pack),
                Err(WildStartRefusal::Routine(
                    "monster is in an active trade".to_string()
                )),
                "{arm}, {call}: the walker's confirmed side refuses as routine play"
            );
            let after = (w.snapshot(), row_set(&sessions.rows()));
            assert_eq!(
                changed(&before.0, &after.0),
                none(),
                "{arm}, {call}: the refused start writes nothing"
            );
            assert_eq!(
                before.1, after.1,
                "{arm}, {call}: the session row is unchanged"
            );
        }
    }
    // Control: with the walker's side unconfirmed the same session holds nothing.
    for (arm, walker_opens) in [
        ("the walker opened the session", true),
        ("the walker is the session's partner", false),
    ] {
        for (call, seed, pack) in trade_held_calls() {
            let fx = fixture();
            let w = world(&fx);
            let sessions = trade_session_table(&fx);
            w.join(a(), 1);
            w.seed_party(a(), &TRIO);
            sessions.seed(&walker_session(walker_opens, false));
            let id = trade_held_start(&fx, seed, pack).unwrap_or_else(|e| {
                panic!("{arm}, {call}: an unconfirmed side must not refuse; got Err({e:?})")
            });
            let anchor = w.anchor(id).expect("the started battle's anchor");
            assert_eq!(
                (anchor.player_identity, anchor.state.outcome),
                (a(), BattleOutcome::Ongoing),
                "{arm}, {call}: the walker's battle started"
            );
        }
    }
}

// ===========================================================================
// bt-17 (BT17.2) — the live starts' deletion gate and seed home, re-proven after the 1v1 purge
// ===========================================================================

/// An identity that is neither a subject, the other PvP side nor the sender: its account is
/// mid-grace in EVERY state of the deletion-gate matrix and is never removed, so a gate that refuses
/// when ANY row is pending (a table-keyed fake) cannot pass the admitted states.
fn gate_stranger() -> Identity {
    Identity::from_byte_array([0x99; 32])
}

/// A fresh world for one deletion-gate state: the mid-grace stranger, then `setup`.
fn gate_world<'a>(fx: &'a Fixture, setup: &dyn Fn(&World<'_>)) -> World<'a> {
    let w = world(fx);
    w.accounts.seed(&requested_deletion(
        new_account_row(gate_stranger(), String::new(), 0),
        T0 - 5_000,
    ));
    setup(&w);
    w
}

/// ADMITTED: the start proceeds past the gate — it returns the id of an Ongoing anchor that
/// seats `subject`.
fn assert_gate_admits(
    label: &str,
    fx: &Fixture,
    w: &World<'_>,
    subject: Identity,
    call: &dyn Fn(&Fixture) -> Result<u64, String>,
) {
    let id = call(fx).unwrap_or_else(|e| {
        panic!("{label}: ADMITTED, the start must proceed past the deletion gate; got Err({e:?})")
    });
    let anchor = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the returned id {id} names the inserted anchor"));
    assert!(
        anchor.player_identity == subject || anchor.opponent_identity == subject,
        "{label}: the anchor seats the subject"
    );
    assert_eq!(anchor.state.outcome, BattleOutcome::Ongoing, "{label}");
}

/// REFUSED: the gate's own text, and the whole store byte-identical.
fn assert_gate_refuses(
    label: &str,
    fx: &Fixture,
    w: &World<'_>,
    call: &dyn Fn(&Fixture) -> Result<u64, String>,
) {
    let before = w.snapshot();
    assert_eq!(
        call(fx),
        Err(crate::guards::REJECT_DELETION_GATED.to_string()),
        "{label}: REFUSED with the deletion gate's text"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "{label}: a refused start writes nothing"
    );
}

/// The deletion-gate matrix of one live start for one NAMED subject (the sender is always the
/// module, as on the grass and accept paths): no account row → admitted; `Active` (with the
/// module SENDER's own row mid-grace) → admitted; `PendingDeletion` → refused; terminal
/// (`PendingDeletion` + the marker) → refused; the illegal `Active`-status-plus-marker tombstone →
/// refused (the fail-closed arm `accounts::should_reject_for_deletion` keeps on purpose); the row
/// removed again → admitted. The refused states and the final admission share ONE fixture, so a
/// latched answer cannot pass.
fn assert_live_start_deletion_gate(
    what: &str,
    subject: Identity,
    setup: &dyn Fn(&World<'_>),
    call: &dyn Fn(&Fixture) -> Result<u64, String>,
) {
    let active = new_account_row(subject, String::new(), 0);
    let pending = requested_deletion(active.clone(), T0 - 1_000);
    let terminal = crate::accounts::terminal_account(pending.clone(), T0 - 500);
    let tombstone = Account {
        status: crate::schema::AccountStatus::Active,
        deletion_requested_at_ms: None,
        ..terminal.clone()
    };
    {
        let fx = fixture();
        let w = gate_world(&fx, setup);
        assert_gate_admits(&format!("{what}: no account row"), &fx, &w, subject, call);
    }
    {
        let fx = fixture();
        let w = gate_world(&fx, setup);
        w.accounts.seed(&active);
        w.accounts.seed(&requested_deletion(
            new_account_row(module(), String::new(), 0),
            T0 - 1_000,
        ));
        assert_gate_admits(
            &format!("{what}: Active (the module sender's own row mid-grace)"),
            &fx,
            &w,
            subject,
            call,
        );
    }
    {
        let fx = fixture();
        let w = gate_world(&fx, setup);
        for (state, row) in [
            ("PendingDeletion", &pending),
            ("terminal", &terminal),
            ("Active status carrying the terminal marker", &tombstone),
        ] {
            w.accounts.seed(row);
            assert_gate_refuses(&format!("{what}: {state}"), &fx, &w, call);
            assert_eq!(
                w.accounts.remove(subject),
                1,
                "{what}: {state}: exactly the subject's one row is removed (the stranger's stays)"
            );
        }
        assert_gate_admits(&format!("{what}: row removed"), &fx, &w, subject, call);
    }
}

/// The deletion gate of BOTH live starts answers from the NAMED subject's account: the wild start
/// (`start_wild_tactical`, subject = the walker) and the PvP start (`start_pvp_tactical`, subject =
/// the challenger, then the opponent) each refuse a mid-grace, terminal or tombstoned subject with
/// `REJECT_DELETION_GATED` and nothing written, and admit a subject with no row, an `Active` row,
/// or a removed row — while a stranger is mid-grace throughout and the module sender's own row is
/// mid-grace in the `Active` state.
///
/// Replaces the 1v1 gate matrices deleted by bt-17: `battle_tests::rb46_…` (`start_battle`),
/// `battle_tests::rb76_…` (`begin_encounter`) and `guards_tests::rb128_attempt_recruit_…`.
///
/// kills: the gate checking only `status == PendingDeletion` and ignoring the terminal marker (the
/// tombstone state — a legal terminal row also carries `PendingDeletion`, so only the illegal
/// `Active` + marker row tells them apart); the gate dropped on either PvP subject (that subject's
/// refused states); a gate keyed on `ctx.sender()` (the module: refused states admitted, and the
/// `Active` state with the module mid-grace refused); a table-keyed or any-row-pending gate (the
/// admitted states, the stranger mid-grace); a row-exists gate (the `Active` state); inverted
/// polarity; a latched answer (the final removed-row state); a gate placed after the first write
/// (the refused-state snapshot).
#[test]
fn deletion_gate_on_the_live_starts_refuses_a_pending_or_terminal_subject_only_bt17_2() {
    assert_live_start_deletion_gate(
        "start_wild_tactical",
        a(),
        &wild_gate_setup,
        &wild_gate_call,
    );
    assert_live_start_deletion_gate(
        "start_pvp_tactical (challenger)",
        a(),
        &pvp_gate_setup,
        &pvp_gate_call,
    );
    assert_live_start_deletion_gate(
        "start_pvp_tactical (opponent)",
        b(),
        &pvp_gate_setup,
        &pvp_gate_call,
    );
}

/// A joined in zone 0 with its `PAIR`.
fn wild_gate_setup(w: &World<'_>) {
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
}

/// The grass path's call: the module starts A's wild battle. The refusal is projected to its text,
/// the shape the PvP start shares with it in the deletion-gate matrix.
fn wild_gate_call(fx: &Fixture) -> Result<u64, String> {
    let seed = seed_for(1, Some(1));
    fx.run_as_at(module(), at(T0), |ctx| {
        super::start_wild_tactical(ctx, a(), seed, seed, None)
    })
    .map_err(|e| match e {
        WildStartRefusal::Routine(r) | WildStartRefusal::Fault(r) => r,
    })
}

/// A and B joined with `PAIR` / `B_PAIR`.
fn pvp_gate_setup(w: &World<'_>) {
    pvp_parties(w, &PAIR, &B_PAIR);
}

/// The accept path's call: the module starts A (challenger) against B (opponent), format 2.
fn pvp_gate_call(fx: &Fixture) -> Result<u64, String> {
    try_start_pvp(fx, a(), &ids(&PAIR), b(), &ids(&B_PAIR), 2, pvp_seed(7), T0)
}

/// After a successful wild start, every wild's individuality seed lives in `battle_wild_unit` —
/// exactly one row per wild, `(battle_id, wild_index, wild_seed(encounter_seed, i))`, keyed by the
/// id the start RETURNED.
/// The returned id is the inserted anchor's `battle_id`. Two players' starts (a forced pack of
/// three, a natural pack of one) in one store, so a constant or zero id cannot match both anchors.
/// (The rows' lifetime is the 24 h `battle_gc` — DECISIONS "Tactical battle privacy is structural".)
///
/// Replaces `battle_tests::bn_begin_encounter_keeps_the_seed_private_and_short_lived` (the 1v1
/// `begin_encounter` is deleted, bt-17).
///
/// kills: `Ok(0)` or any
/// constant returned instead of the inserted id; a seed row keyed by another battle id; a missing
/// or duplicated wild row; a seed other than `wild_seed(encounter_seed, i)`; the two derivations
/// swapped (`battle_secret.seed` from the encounter seed, or the wilds from the battle seed) — the
/// two seeds are distinct values here.
#[test]
fn wild_start_keeps_every_wild_seed_in_battle_wild_unit_under_the_returned_id_bt17_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &TRIO);
    w.join(b(), 2);
    w.seed_party(b(), &[(21, 1, 0, 200), (22, 3, 1, 190)]);
    let (seed_a, seed_b) = (seed_for(4, None), seed_for(1, Some(1)));
    assert_ne!(seed_a, seed_b, "PRECONDITION: two distinct encounter seeds");
    // The battle seed DIFFERS from the encounter seed (every other start in this suite passes the
    // same value twice), so a start that derives the roll stream from the encounter seed, or the
    // wilds from the battle seed, is visible.
    let battle_seed = |s: u64| s ^ 0xDEAD_BEEF;
    let start_split = |who: Identity, encounter: u64, pack: Option<u8>, now: i64| -> u64 {
        fx.run_as_at(module(), at(now), |ctx| {
            super::start_wild_tactical(ctx, who, encounter, battle_seed(encounter), pack)
        })
        .unwrap_or_else(|e| panic!("start_wild_tactical refused: {e:?}"))
    };
    let id_a = start_split(a(), seed_a, Some(3), T0);
    let id_b = start_split(b(), seed_b, None, T0 + 1_000);
    assert_ne!(id_a, id_b, "two starts return two ids");
    for (who, id, encounter) in [(a(), id_a, seed_a), (b(), id_b, seed_b)] {
        assert_eq!(
            w.secret(id).seed,
            splitmix64(battle_seed(encounter) ^ BATTLE_SEED_SALT),
            "{who}: the roll stream derives from the BATTLE seed"
        );
        assert_ne!(
            w.secret(id).seed,
            splitmix64(encounter ^ BATTLE_SEED_SALT),
            "{who}: never from the encounter seed"
        );
    }
    for (who, id) in [(a(), id_a), (b(), id_b)] {
        let anchors: Vec<u64> = w
            .battles
            .rows()
            .iter()
            .filter(|r| r.player_identity == who)
            .map(|r| r.battle_id)
            .collect();
        assert_eq!(
            anchors,
            vec![id],
            "{who}: the returned id IS the one inserted anchor's battle_id"
        );
        assert_eq!(
            w.tactical(id).battle_id,
            id,
            "{who}: the tactical row hangs off the returned id"
        );
    }
    let mut got: Vec<(u64, u8, u32)> = w
        .wild_units
        .rows()
        .iter()
        .map(|r| (r.battle_id, r.wild_index, r.individuality_seed))
        .collect();
    got.sort_unstable();
    let mut want: Vec<(u64, u8, u32)> = (0..3u8)
        .map(|i| (id_a, i, wild_seed(seed_a, i)))
        .chain(std::iter::once((id_b, 0, wild_seed(seed_b, 0))))
        .collect();
    want.sort_unstable();
    assert_eq!(
        got, want,
        "one battle_wild_unit per wild, under the returned id, with its derived individuality seed"
    );
}

/// A TERMINAL PvP anchor no longer holds either of its players: while A (challenger, side A) and
/// B (opponent, side B) sit in an Ongoing PvP anchor, a wild start for either is refused "already in
/// an ongoing battle" (the precondition that makes the control non-vacuous); once that anchor reads
/// `SideAWins`, a wild start for EACH of them proceeds and opens its own Ongoing anchor.
///
/// Replaces the finished-battle control of `battle_tests::bn_side_b_of_an_ongoing_pvp_battle_is_blocked_everywhere`
/// (it proved a terminal row stops blocking `start_battle` / `begin_encounter`, both deleted, bt-17).
///
/// kills: `is_in_ongoing_battle_either_role` ignoring `state.outcome` on either arm (any row
/// naming the player blocks): the player arm fails for A, the opponent arm for B.
#[test]
fn a_terminal_pvp_anchor_no_longer_blocks_a_wild_start_for_either_side_bt17_2() {
    let fx = fixture();
    let w = world(&fx);
    let pvp = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    let seed = seed_for(1, Some(1));
    for who in [a(), b()] {
        let before = w.snapshot();
        let got = fx.run_as_at(module(), at(T0 + 1_000), |ctx| {
            super::start_wild_tactical(ctx, who, seed, seed, None)
        });
        assert_eq!(
            got,
            Err(WildStartRefusal::Routine(
                "already in an ongoing battle".to_string()
            )),
            "PRECONDITION: {who} is held by the Ongoing PvP anchor"
        );
        assert_eq!(changed(&before, &w.snapshot()), none());
    }
    let mut anchor = w.anchor(pvp).expect("the PvP anchor");
    anchor.state.outcome = BattleOutcome::SideAWins;
    assert_eq!(w.battles.remove(pvp), 1, "the anchor edited in place");
    w.battles.seed(&anchor);
    for (who, t) in [(a(), T0 + 2_000), (b(), T0 + 3_000)] {
        let got = fx.run_as_at(module(), at(t), |ctx| {
            super::start_wild_tactical(ctx, who, seed, seed, None)
        });
        let id = got.unwrap_or_else(|e| {
            panic!("{who}: a terminal PvP anchor must not block a new start; got Err({e:?})")
        });
        assert_ne!(id, pvp, "{who}: a new anchor, not the terminal one");
        let opened = w.anchor(id).expect("the new wild anchor");
        assert_eq!(
            (opened.player_identity, opened.state.outcome),
            (who, BattleOutcome::Ongoing),
            "{who}: the wild start opened its own Ongoing battle"
        );
    }
}

#[test]
fn resolve_formation_keeps_remembered_conscious_party_ids_then_fills_from_party_order_bt8_2() {
    let (ma, mb, mc, md) = (101u64, 102, 103, 104);
    let (down, stranger) = (109u64, 777);
    let party = [(ma, true), (mb, true), (mc, true), (down, false)];
    assert_eq!(
        super::resolve_formation(&[ma, down, mb], &party, 3),
        vec![ma, mb, mc],
        "a fainted remembered id is skipped and the gap filled from party order"
    );
    assert_eq!(
        super::resolve_formation(&[stranger, mb], &party, 3),
        vec![mb, ma, mc],
        "a remembered id outside the party (boxed, traded away) is dropped"
    );
    assert_eq!(
        super::resolve_formation(
            &[],
            &[
                (ma, true),
                (down, false),
                (mb, true),
                (mc, true),
                (md, true)
            ],
            3
        ),
        vec![ma, mb, mc],
        "no memory: the first three conscious members in party order"
    );
    assert_eq!(
        super::resolve_formation(&[mb, mb, ma], &party, 3),
        vec![mb, ma, mc],
        "never a duplicate"
    );
    assert_eq!(
        super::resolve_formation(&[mc, mb, ma], &party, 2),
        vec![mc, mb],
        "capped at the spawn count"
    );
    assert_eq!(
        super::resolve_formation(&[ma], &[(ma, false), (down, false)], 3),
        Vec::<u64>::new(),
        "an all-fainted party deploys nobody"
    );
}

#[test]
fn pack_of_one_start_deploys_the_remembered_formation_order_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    w.formations.seed(&PlayerFormation {
        owner_identity: a(),
        monster_ids: vec![13, 11],
    });
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    let deployed: Vec<(u8, Option<u64>)> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| (u.slot, u.monster_id))
        .collect();
    assert_eq!(
        deployed,
        vec![(0, Some(13)), (1, Some(11)), (2, Some(12))],
        "remembered order first, then filled from party order, capped at three"
    );
    assert_eq!(
        w.formation_of(a()),
        Some(vec![13, 11, 12]),
        "the formation row is upserted to the deployed order"
    );
    assert_eq!(w.formations.rows().len(), 1, "upserted, never duplicated");
}

#[test]
fn anchor_side_b_battle_monster_carries_the_wild_units_stats_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let anchor = w.anchor(live.id).expect("anchor row");
    let wild = w.unit(live.wild);
    let side_b = &anchor.state.side_b.team;
    assert_eq!(side_b.len(), 1);
    assert_eq!(
        (side_b[0].species_id, side_b[0].level, side_b[0].stats),
        (wild.species_id, wild.level, wild.stats),
        "the anchor's wild is the SAME build as the side-B unit row"
    );
    assert_eq!(
        (side_b[0].current_hp, side_b[0].max_hp),
        (wild.stats.hp, wild.stats.hp)
    );
}

#[test]
fn load_reproduces_the_engine_state_after_start_prequeue_and_live_submit_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);

    // After the start: load is a pure read of the rows, and it reads them faithfully.
    let tb0 = loaded(&fx, live.id, T0);
    assert_eq!(
        tb0,
        loaded(&fx, live.id, T0),
        "two loads with no step between are identical"
    );
    let secret = w.secret(live.id);
    let clock = w.clock(live.id);
    assert_eq!(
        (tb0.battle_id, tb0.turn_state, tb0.state.round),
        (live.id, TurnState::Waiting(live.u1), 1)
    );
    assert_eq!(
        (tb0.state.seed, tb0.state.action_seq),
        (secret.seed, secret.action_seq)
    );
    assert_eq!(
        (
            tb0.clocks[0].window_seq,
            tb0.clocks[0].window_open_ms,
            tb0.clocks[0].deadline_ms
        ),
        (clock.window_seq, clock.window_open_ms, clock.deadline_ms)
    );
    assert_eq!(tb0.state.units.len(), 3);
    assert!(tb0.plans.is_empty());

    // A pre-queue: the stored plan round-trips; nothing else moves.
    let t1 = T0 + 1_000;
    let u2 = w.unit(live.u2);
    let plan = vec![light(&u2, live.wild)];
    let want = engine_step(&tb0, t1, live.u2, plan.clone());
    submit(&fx, a(), t1, live.id, live.u2, plan).expect("pre-queue accepted");
    assert_same_battle(loaded(&fx, live.id, t1), want, "pre-queue");

    // A live submit that leaves AP: budget, clock, roll counter, damage tally and the new
    // window all round-trip through the rows.
    seat_in_light_range(&w, live.u1, live.wild);
    let before = loaded(&fx, live.id, t1);
    let t2 = T0 + 40_000;
    let u1 = w.unit(live.u1);
    let entries = vec![light(&u1, live.wild)];
    let want = engine_step(&before, t2, live.u1, entries.clone());
    assert_ne!(
        want, before,
        "the oracle step changes the battle (non-vacuous)"
    );
    submit(&fx, a(), t2, live.id, live.u1, entries).expect("a live Light is accepted");
    assert_same_battle(loaded(&fx, live.id, t2), want, "live submit");
}

#[test]
fn load_still_hydrates_a_unit_fainted_mid_battle_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    let id = start(&fx, a(), seed_for(4, None), Some(2), T0);
    deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0), pick(12, 1)]).expect("deploy");
    let u1 = w.side_units(id, SideRow::A)[0].unit_id;
    let wilds = w.side_units(id, SideRow::B);
    let (doomed, other) = (wilds[0].unit_id, wilds[1].unit_id);
    assert_eq!(w.tactical(id).turn_state, TurnState::Waiting(u1));
    seat_in_light_range(&w, u1, doomed);
    w.edit_unit(doomed, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    let before = loaded(&fx, id, T0 + 1_000);
    let t = T0 + 20_000;
    let entries = vec![light(&w.unit(u1), doomed)];
    let want = engine_step(&before, t, u1, entries.clone());
    submit(&fx, a(), t, id, u1, entries).expect("the KO submit is accepted");
    let got = loaded(&fx, id, t);
    let ko = got
        .state
        .unit(doomed)
        .expect("a fainted unit is still hydrated (no Fainted rejection)");
    assert_eq!((ko.state, ko.cur_hp), (UnitState::Fainted, 0));
    assert_same_battle(got, want, "KO");
    let row = w.unit(doomed);
    assert_eq!((row.state, row.cur_hp), (UnitState::Fainted, 0));
    assert_eq!(w.unit(other).state, UnitState::Active);
    assert_eq!(w.tactical(id).phase, Phase::Active, "one wild still stands");
}

// ===========================================================================
// BT8.3 — the chain, clock windows, the advance row, stale fires, scheduler-only
// ===========================================================================

#[test]
fn live_submit_with_ap_left_rearms_exactly_one_fresh_window_and_books_idle_time_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    let before = w.clock(live.id);
    let old = w.only_deadline(live.id);
    let opened = before.window_open_ms.expect("the first window is open");
    let t1 = T0 + 60_000;
    let u1 = w.unit(live.u1);
    submit(&fx, a(), t1, live.id, live.u1, vec![light(&u1, live.wild)])
        .expect("a live Light the unit can afford executes");
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.u1),
        "4 AP left: control returns to the same unit"
    );
    let clock = w.clock(live.id);
    assert_eq!((clock.window_seq, clock.windows_this_unit_turn), (2, 2));
    assert_eq!(
        clock.idle_ms_total,
        before.idle_ms_total + u64::try_from(t1 - opened).expect("submitted after the open"),
        "the accepted submit books now - window_open_ms as idle"
    );
    let open = clock.window_open_ms.expect("a fresh window is open");
    let deadline = clock.deadline_ms.expect("the fresh window has a deadline");
    assert_eq!(deadline - open, PVE_WINDOW_MS, "a FRESH full window");
    assert!(
        (0..=5_000).contains(&(open - t1)),
        "the pad is capped at 5 000 ms, got {}",
        open - t1
    );
    let window = w.only_deadline(live.id);
    assert_ne!(
        window.scheduled_id, old.scheduled_id,
        "the closed window's row is disarmed"
    );
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (live.u1, 2, time(deadline))
    );
    assert!(w
        .events_of(live.id)
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::Executed(x) if x.attacker == live.u1)));
    let u1_after = w.unit(live.u1);
    assert_eq!((u1_after.ap, u1_after.attacks), (4, 1));
}

#[test]
fn prequeue_and_cancel_for_another_unit_leave_the_waiting_units_window_untouched_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let window = row_set(&w.deadlines_of(live.id));
    let clock = enc(&w.clock(live.id));
    submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    )
    .expect("pre-queue for the other unit");
    assert_eq!(
        row_set(&w.deadlines_of(live.id)),
        window,
        "U's deadline row untouched"
    );
    assert_eq!(enc(&w.clock(live.id)), clock, "U's clock untouched");
    cancel(&fx, a(), T0 + 2_000, live.id, live.u2).expect("cancel the READY row");
    assert!(w.queues_of(live.id).is_empty(), "the READY row is deleted");
    assert_eq!(
        row_set(&w.deadlines_of(live.id)),
        window,
        "U's deadline row untouched"
    );
    assert_eq!(enc(&w.clock(live.id)), clock, "U's clock untouched");
}

#[test]
fn completed_round_arms_one_advance_row_and_its_fire_runs_the_next_round_once_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &TRIO);
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    let p: Vec<u32> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    assert_eq!(p.len(), 3);
    assert_eq!(w.tactical(id).turn_state, TurnState::Waiting(p[0]));
    for &unit in &p[1..] {
        submit(&fx, a(), T0 + 1_000, id, unit, vec![QueuedAction::EndTurn])
            .expect("pre-queue the units after the waiting one");
    }
    assert!(w.advances_of(id).is_empty(), "no round boundary yet");

    let t2 = T0 + 2_000;
    submit(&fx, a(), t2, id, p[0], vec![QueuedAction::EndTurn])
        .expect("the waiting unit ends its turn live");
    let t = w.tactical(id);
    assert_eq!(
        (t.turn_state, t.round),
        (TurnState::Advancing, 2),
        "the round completed without input: Advancing to round 2"
    );
    let adv = w.advances_of(id);
    assert_eq!(adv.len(), 1, "exactly one advance row");
    assert_eq!(
        (adv[0].round, adv[0].scheduled_at),
        (2, time(t2)),
        "pinned to the round about to start, zero delay"
    );
    assert!(
        w.deadlines_of(id).is_empty(),
        "no window is open at a round boundary"
    );
    let round_end = w
        .events_of(id)
        .into_iter()
        .find(|e| matches!(&e.payload, EventPayload::RoundEnded(r) if r.round == 1))
        .expect("round 1's upkeep ran");

    // Pre-queue + cancel + pre-queue while Advancing arm no second boundary row.
    let t3 = T0 + 3_000;
    submit(&fx, a(), t3, id, p[1], vec![QueuedAction::EndTurn]).expect("pre-queue");
    cancel(&fx, a(), t3, id, p[1]).expect("cancel");
    submit(&fx, a(), t3, id, p[0], vec![QueuedAction::EndTurn]).expect("pre-queue for round 2");
    let still: Vec<u64> = w.advances_of(id).iter().map(|r| r.scheduled_id).collect();
    assert_eq!(
        still,
        vec![adv[0].scheduled_id],
        "still exactly the one advance row"
    );
    assert_eq!(w.tactical(id).turn_state, TurnState::Advancing);

    // The module fires the boundary: round 2 runs from its first unit.
    fire_advance(&fx, T0 + 4_000, advance_args(&adv[0])).expect("the boundary fire is Ok");
    let t = w.tactical(id);
    assert_eq!(
        (t.round, t.turn_state),
        (2, TurnState::Waiting(p[1])),
        "p0's READY row executes, then p1 waits"
    );
    let round2: Vec<BattleEvent> = w
        .events_of(id)
        .into_iter()
        .filter(|e| e.round == 2)
        .collect();
    assert!(
        round2
            .iter()
            .any(|e| matches!(&e.payload, EventPayload::TurnEnded(x) if x.unit == p[0])),
        "round 2 started and p0 took its turn"
    );
    assert!(
        round2.iter().all(|e| e.seq > round_end.seq),
        "RoundEnded{{1}} precedes every event of round 2"
    );
    let clock = w.clock(id);
    let window = w.only_deadline(id);
    assert_eq!(
        (window.unit_id, window.window_seq, clock.window_seq),
        (p[1], 2, 2)
    );

    // A duplicate fire of the same pin is a no-op.
    let before = w.snapshot();
    fire_advance(&fx, T0 + 5_000, advance_args(&adv[0])).expect("a stale boundary fire is Ok");
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn stale_and_premature_deadline_fires_change_nothing_but_a_rearm_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let real = w.only_deadline(live.id);
    let deadline = w.clock(live.id).deadline_ms.expect("an open window");
    assert_eq!(real.scheduled_at, time(deadline));
    let before = w.snapshot();
    for (label, unit_id, window_seq) in [
        ("previous window_seq", live.u1, 0),
        ("not the waiting unit", live.u2, 1),
        ("deploy sentinel on an Active battle", DEPLOY_WINDOW_UNIT, 0),
    ] {
        let args = TacticalDeadlineSched {
            scheduled_id: 9_100,
            scheduled_at: time(deadline),
            battle_id: live.id,
            unit_id,
            window_seq,
        };
        assert_eq!(fire_deadline(&fx, deadline, args), Ok(()), "{label}");
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "{label}: a stale fire is a no-op"
        );
    }

    assert_eq!(
        fire_deadline(&fx, deadline - 1, deadline_args(&real)),
        Ok(()),
        "a premature fire is Ok"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec!["tactical_deadline_sched"],
        "a premature fire only re-arms"
    );
    assert_eq!(w.tactical(live.id).turn_state, TurnState::Waiting(live.u1));
    let rearmed: Vec<(u32, u32, ScheduleAt)> = w
        .deadlines_of(live.id)
        .iter()
        .filter(|r| r.scheduled_id != real.scheduled_id)
        .map(|r| (r.unit_id, r.window_seq, r.scheduled_at))
        .collect();
    assert_eq!(
        rearmed,
        vec![(live.u1, 1, time(deadline))],
        "one new row, same pin, at the same deadline"
    );
}

#[test]
fn deadline_fire_at_the_deadline_auto_flees_persists_hp_and_voids_ready_rows_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    )
    .expect("u2 holds a READY row");
    w.edit_unit(live.u1, |u| u.cur_hp = 175);
    let real = w.only_deadline(live.id);
    let deadline = w.clock(live.id).deadline_ms.expect("an open window");
    w.deadlines.seed(&TacticalDeadlineSched {
        scheduled_id: 9_001,
        scheduled_at: time(deadline + 50),
        battle_id: live.id,
        unit_id: live.u2,
        window_seq: 0,
    });

    assert_eq!(fire_deadline(&fx, deadline, deadline_args(&real)), Ok(()));
    let anchor = w.anchor(live.id).expect("the anchor survives, terminal");
    assert_eq!(
        anchor.state.outcome,
        BattleOutcome::Fled,
        "wild expiry is AutoFlee"
    );
    let t = w.tactical(live.id);
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Finished, TurnState::NotActive)
    );
    assert_eq!(
        (w.monster(11).current_hp, w.monster_pub(11).current_hp),
        (175, 175),
        "the damaged HP is persisted and the projection re-synced"
    );
    assert_eq!(w.monster(12).current_hp, 300);
    assert!(w.queues_of(live.id).is_empty(), "the READY row is voided");
    let events = w.events_of(live.id);
    assert!(events
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::QueueVoided(v) if v.unit == live.u2)));
    assert!(
        !events
            .iter()
            .any(|e| matches!(&e.payload, EventPayload::Executed(x) if x.attacker == live.u2)),
        "a voided READY row never executes"
    );
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        EventPayload::BattleEnd(x) if x.outcome == BattleOutcome::Fled && x.how == EndHow::AutoFlee
    )));
    let leftover: Vec<u64> = w
        .deadlines_of(live.id)
        .iter()
        .map(|r| r.scheduled_id)
        .filter(|&sid| sid != real.scheduled_id)
        .collect();
    assert!(
        leftover.is_empty(),
        "every other deadline row of the battle is swept: {leftover:?}"
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(
        gcs,
        vec![time(deadline + GC_DELAY_MS)],
        "exactly one GC row"
    );
}

#[test]
fn submit_after_the_deadline_beats_a_late_fire_and_a_fire_beats_a_late_submit_bt8_3() {
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        let real = w.only_deadline(live.id);
        let deadline = w.clock(live.id).deadline_ms.expect("an open window");
        submit(
            &fx,
            a(),
            deadline + 1,
            live.id,
            live.u1,
            vec![QueuedAction::EndTurn],
        )
        .expect("a submit after the deadline but before the fire is accepted");
        assert_eq!(
            w.tactical(live.id).turn_state,
            TurnState::Waiting(live.u2),
            "the chain moved on to the next unit"
        );
        let before = w.snapshot();
        assert_eq!(
            fire_deadline(&fx, deadline + 2, deadline_args(&real)),
            Ok(())
        );
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "the late fire finds its window closed: a no-op"
        );
    }
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        let real = w.only_deadline(live.id);
        let deadline = w.clock(live.id).deadline_ms.expect("an open window");
        assert_eq!(fire_deadline(&fx, deadline, deadline_args(&real)), Ok(()));
        assert_eq!(
            w.anchor(live.id).expect("anchor").state.outcome,
            BattleOutcome::Fled
        );
        let before = w.snapshot();
        assert_eq!(
            submit(
                &fx,
                a(),
                deadline + 1,
                live.id,
                live.u1,
                vec![QueuedAction::EndTurn]
            ),
            Err("battle is not ongoing".to_string())
        );
        assert_eq!(changed(&before, &w.snapshot()), none());
    }
}

#[test]
fn scheduled_reducers_refuse_every_sender_but_the_module_and_write_nothing_bt8_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let real = w.only_deadline(live.id);
    let due = T0 + 2 * PVE_WINDOW_MS;
    let before = w.snapshot();
    for who in [a(), b()] {
        assert_eq!(
            fx.run_as_at(who, at(due), |ctx| {
                super::tactical_deadline_fire(ctx, deadline_args(&real))
            }),
            Err("tactical_deadline_fire is scheduler-only".to_string())
        );
        let adv = TacticalAdvanceSched {
            scheduled_id: 9_201,
            scheduled_at: time(T0),
            battle_id: live.id,
            round: 1,
        };
        assert_eq!(
            fx.run_as_at(who, at(due), |ctx| super::tactical_advance(ctx, adv)),
            Err("tactical_advance is scheduler-only".to_string())
        );
        let gc = BattleGcSched {
            scheduled_id: 9_301,
            scheduled_at: time(T0),
            battle_id: live.id,
        };
        assert_eq!(
            fx.run_as_at(who, at(due), |ctx| super::battle_gc(ctx, gc)),
            Err("battle_gc is scheduler-only".to_string())
        );
    }
    assert_eq!(changed(&before, &w.snapshot()), none());
}

// ===========================================================================
// BT8.4 — a Deploying battle already holds the interlock; its expiry releases it
// ===========================================================================

/// A's party monster 11 is held by a Deploying tactical battle; A and B share a
/// trade session (seeded directly: the trade-session tables are registered on top
/// of the tactics world, every index `set_trade_offer` reads). A's
/// `set_trade_offer` listing 11 is refused with the session rule's ongoing-battle
/// reason, and nothing is written: no row of the tactics world or of the session
/// tables changes and no session table sees a write syscall.
///
/// kills: a session eligibility read that misses the tactical battle's anchor row
/// (the edit is accepted and the session row is rewritten); a refusal for another
/// reason (the exact string differs).
#[test]
fn set_trade_offer_refuses_a_party_monster_of_a_deploying_tactical_battle_bt8_4() {
    use crate::schema::{TradeSession, TradeSessionSnapshot};
    let fx = fixture();
    let w = world(&fx);
    deploying_pair(&fx, &w);
    w.join(b(), 2);
    let sessions = fx
        .table_keyed::<TradeSession, u64>("trade_session", "session_id", |r| r.session_id)
        .writable()
        .unique();
    let _ = fx.table::<TradeSession>("trade_session", "opener", |r| r.opener);
    let _ = fx.table::<TradeSession>("trade_session", "partner", |r| r.partner);
    let snapshots = fx
        .table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "snapshot_id", |r| {
            r.snapshot_id
        })
        .writable()
        .unique()
        .auto_inc(|r| r.snapshot_id, |r, id| r.snapshot_id = id);
    let _ =
        fx.table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "session_id", |r| {
            r.session_id
        });
    let _ =
        fx.table_keyed::<TradeSessionSnapshot, u64>("trade_session_snapshot", "monster_id", |r| {
            r.monster_id
        });
    sessions.seed(&TradeSession {
        session_id: 700,
        opener: a(),
        partner: b(),
        opener_offer: game_core::trading::TradeSessionOffer::default(),
        partner_offer: game_core::trading::TradeSessionOffer::default(),
        opener_confirmed: false,
        partner_confirmed: false,
        revision: 0,
        created_at_ms: T0,
    });
    let session_rows = || (row_set(&sessions.rows()), row_set(&snapshots.rows()));
    let before = (w.snapshot(), session_rows());
    fx.reset_writes();
    let got = fx.run_as_at(a(), at(T0 + 1_000), |ctx| {
        crate::trading_session::set_trade_offer(ctx, 700, vec![11], Vec::new(), 0)
    });
    assert_eq!(
        got,
        Err("monster 11 is in an ongoing battle".to_string()),
        "indexes asked: {:?}",
        fx.requested_indexes()
    );
    assert_eq!(changed(&before.0, &w.snapshot()), none());
    assert!(
        session_rows() == before.1,
        "the refused edit changed a session or snapshot row"
    );
    assert_eq!(
        (
            fx.writes_to("trade_session"),
            fx.writes_to("trade_session_snapshot")
        ),
        (0, 0),
        "the refused edit made a session write syscall"
    );
}

#[test]
fn care_refuses_while_a_deploying_tactical_battle_holds_the_player_bt8_4() {
    let fx = fixture();
    let w = world(&fx);
    deploying_pair(&fx, &w);
    let before = w.snapshot();
    let got = fx.run_as_at(a(), at(T0 + 1_000), |ctx| crate::raising::care(ctx, 11));
    assert_eq!(got, Err("cannot care during an ongoing battle".to_string()));
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn train_refuses_while_a_deploying_tactical_battle_holds_the_player_bt8_4() {
    let fx = fixture();
    let w = world(&fx);
    deploying_pair(&fx, &w);
    let before = w.snapshot();
    let got = fx.run_as_at(a(), at(T0 + 1_000), |ctx| {
        crate::raising::train(ctx, 11, 77)
    });
    assert_eq!(
        got,
        Err("cannot train during an ongoing battle".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// A forced battle against pack 2 on map 4 for A's `PAIR`, Deploying since `T0`, started while A had two
/// accepted moves still to begin (seq 5): the start leaves A no movement allowance.
fn deploying_pair_with_two_moves_ahead(fx: &Fixture, w: &World<'_>) -> u64 {
    npd_join_ahead(w, a(), 1, (0, 0), 2, 5);
    w.seed_party(a(), &PAIR);
    let id = start(fx, a(), seed_for(4, None), Some(2), T0);
    assert_eq!(
        w.tactical(id).phase,
        Phase::Deploying,
        "a forced pack of two starts Deploying"
    );
    id
}

#[test]
fn enqueue_move_refuses_while_a_deploying_tactical_battle_holds_the_player_bt8_4() {
    let fx = fixture();
    let w = world(&fx);
    deploying_pair_with_two_moves_ahead(&fx, &w);
    let before = w.snapshot();
    let got = fx.run_as_at(a(), at(T0 + 1_000), |ctx| {
        crate::movement::enqueue_move(ctx, MoveInput::Step(Direction::North), 6)
    });
    assert_eq!(got, Err("cannot move during an ongoing battle".to_string()));
    // A seq `authorize_move` would answer "stale seq": the interlock sits above it.
    let stale = fx.run_as_at(a(), at(T0 + 1_000), |ctx| {
        crate::movement::enqueue_move(ctx, MoveInput::Step(Direction::North), 0)
    });
    assert_eq!(
        stale,
        Err("cannot move during an ongoing battle".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn evolve_refuses_a_party_monster_of_a_deploying_tactical_battle_bt8_4() {
    let fx = fixture();
    let w = world(&fx);
    deploying_pair(&fx, &w);
    let before = w.snapshot();
    let got = fx.run_as_at(a(), at(T0 + 1_000), |ctx| {
        crate::evolution::evolve(ctx, 11, 4)
    });
    assert_eq!(got, Err("monster is in an ongoing battle".to_string()));
    assert_eq!(changed(&before, &w.snapshot()), none());
}

#[test]
fn deploy_window_expiry_closes_as_fled_without_hp_and_releases_the_interlock_bt8_4() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let party = (row_set(&w.monsters.rows()), row_set(&w.pubs.rows()));
    let window = w.only_deadline(id);
    let expiry = T0 + PVE_WINDOW_MS;

    // A unit-window pin while Deploying is stale.
    let before = w.snapshot();
    let stale = TacticalDeadlineSched {
        scheduled_id: 9_150,
        scheduled_at: time(expiry),
        battle_id: id,
        unit_id: 5,
        window_seq: 1,
    };
    assert_eq!(fire_deadline(&fx, expiry, stale), Ok(()));
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a non-sentinel fire on a Deploying battle is a no-op"
    );

    assert_eq!(fire_deadline(&fx, expiry, deadline_args(&window)), Ok(()));
    let anchor = w.anchor(id).expect("the anchor survives, terminal");
    assert_eq!(anchor.state.outcome, BattleOutcome::Fled);
    let t = w.tactical(id);
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Finished, TurnState::NotActive)
    );
    assert!(
        !crate::guards::is_in_ongoing_battle(&fx.ctx(), a()),
        "the expiry releases the interlock"
    );
    assert_eq!(
        (row_set(&w.monsters.rows()), row_set(&w.pubs.rows())),
        party,
        "a Deploying close writes no HP"
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(expiry + GC_DELAY_MS)]);
    let got = fx.run_as_at(a(), at(expiry + 1), |ctx| {
        crate::evolution::evolve(ctx, 11, 999)
    });
    assert_eq!(
        got,
        Err("no such evolution: species 1 has no path to species 999".to_string()),
        "the same caller now passes the battle guard and reaches its own next check"
    );
}

// ===========================================================================
// BT8.5 — disconnect: auto-flee Active, close Deploying, last session only, never panic
// ===========================================================================

#[test]
fn disconnect_resolve_auto_flees_an_active_wild_persists_damage_and_voids_ready_rows_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    let players = w.side_units(id, SideRow::A);
    let deployed: Vec<u64> = players.iter().filter_map(|u| u.monster_id).collect();
    assert_eq!(deployed, vec![11, 12, 13], "monster 14 stays on the bench");
    let (u1, u2) = (players[0].unit_id, players[1].unit_id);
    submit(&fx, a(), T0 + 1_000, id, u2, vec![QueuedAction::EndTurn]).expect("READY row");
    w.edit_unit(u1, |u| u.cur_hp = 150);
    w.edit_unit(u2, |u| u.cur_hp = 120);
    let bench = (enc(&w.monster(14)), enc(&w.monster_pub(14)));
    let t2 = T0 + 9_000;

    crate::resolve_all_live_interactions(&fx.ctx_at(at(t2)), a());

    let anchor = w
        .anchor(id)
        .expect("the anchor SURVIVES the legacy resolver that follows (terminal)");
    assert_eq!(anchor.state.outcome, BattleOutcome::Fled);
    let t = w.tactical(id);
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Finished, TurnState::NotActive)
    );
    for (mid, hp) in [(11u64, 150u16), (12, 120), (13, 300)] {
        assert_eq!(
            (w.monster(mid).current_hp, w.monster_pub(mid).current_hp),
            (hp, hp),
            "monster {mid}: the deployed unit's HP is persisted"
        );
    }
    assert_eq!(
        (enc(&w.monster(14)), enc(&w.monster_pub(14))),
        bench,
        "a non-deployed party member is untouched"
    );
    assert!(w.queues_of(id).is_empty(), "READY rows discarded");
    assert!(w.deadlines_of(id).is_empty(), "the open window is disarmed");
    assert!(w.advances_of(id).is_empty());
    let gcs: Vec<ScheduleAt> = w.gcs_of(id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t2 + GC_DELAY_MS)], "exactly one GC row");
    let events = w.events_of(id);
    let end = events
        .iter()
        .find(|e| {
            matches!(
                &e.payload,
                EventPayload::BattleEnd(x) if x.outcome == BattleOutcome::Fled && x.how == EndHow::AutoFlee
            )
        })
        .expect("BattleEnd{Fled, AutoFlee}");
    assert!(events
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::QueueVoided(v) if v.unit == u2)));
    assert!(
        !events
            .iter()
            .any(|e| e.seq > end.seq && matches!(&e.payload, EventPayload::Executed(_))),
        "nothing executes after the battle ends"
    );
    assert!(!events
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::Executed(x) if x.attacker == u2)));

    let after = w.snapshot();
    crate::resolve_all_live_interactions(&fx.ctx_at(at(t2 + 1_000)), a());
    assert_eq!(
        changed(&after, &w.snapshot()),
        none(),
        "a second resolve is a no-op"
    );
}

#[test]
fn disconnect_resolve_closes_a_deploying_battle_as_fled_and_persists_nothing_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let party = (row_set(&w.monsters.rows()), row_set(&w.pubs.rows()));
    let t1 = T0 + 60_000;
    crate::resolve_all_live_interactions(&fx.ctx_at(at(t1)), a());
    let anchor = w.anchor(id).expect("the anchor survives, terminal");
    assert_eq!(anchor.state.outcome, BattleOutcome::Fled);
    assert_eq!(w.tactical(id).phase, Phase::Finished);
    assert_eq!(
        (row_set(&w.monsters.rows()), row_set(&w.pubs.rows())),
        party,
        "a Deploying close persists nothing"
    );
    assert!(
        w.deadlines_of(id).is_empty(),
        "the (battle, 0, 0) deploy-window row is disarmed"
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t1 + GC_DELAY_MS)]);
    assert!(!crate::guards::is_in_ongoing_battle(&fx.ctx(), a()));
    let after = w.snapshot();
    crate::resolve_all_live_interactions(&fx.ctx_at(at(t1 + 1_000)), a());
    assert_eq!(
        changed(&after, &w.snapshot()),
        none(),
        "a second resolve is a no-op"
    );
}

#[test]
fn on_disconnect_waits_for_the_last_session_then_resolves_the_tactical_battle_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    w.edit_unit(live.u1, |u| u.cur_hp = 140);
    for conn in [CONN_A, CONN_A2] {
        w.sessions.seed(&PlayerSession {
            connection_id: ConnectionId::from_u128(conn),
            identity: a(),
        });
    }
    let stands = w
        .characters
        .rows()
        .into_iter()
        .find(|c| c.entity_id == 1)
        .expect("a's character");
    assert_eq!(w.characters.remove(1), 1);
    w.characters.seed(&Character {
        zone_id: 1,
        tile_x: 3,
        tile_y: 4,
        facing: Direction::West,
        ..stands
    });
    let before = w.snapshot();
    fx.run_as_conn_at(a(), CONN_A, None, at(T0 + 5_000), crate::on_disconnect);
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec!["player_session"],
        "with a second live session only the leaving connection's row goes"
    );
    let left: Vec<u128> = w
        .sessions
        .rows()
        .iter()
        .map(|s| s.connection_id.to_u128())
        .collect();
    assert_eq!(left, vec![CONN_A2]);

    assert_eq!(w.sessions.remove(a()), 1);
    let t2 = T0 + 6_000;
    fx.run_as_conn_at(a(), CONN_A, None, at(t2), crate::on_disconnect);
    let anchor = w.anchor(live.id).expect("the anchor survives, terminal");
    assert_eq!(anchor.state.outcome, BattleOutcome::Fled);
    assert_eq!(w.tactical(live.id).phase, Phase::Finished);
    assert_eq!(w.monster(11).current_hp, 140, "the damaged HP is persisted");
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t2 + GC_DELAY_MS)]);
    assert!(
        w.players.rows().iter().all(|p| p.identity != a()),
        "the last disconnect still clears the presence rows"
    );
    let saved: Vec<(Identity, u32, i32, i32, Direction)> = w
        .last_positions
        .rows()
        .iter()
        .map(|p| (p.owner_identity, p.zone_id, p.tile_x, p.tile_y, p.facing))
        .collect();
    assert_eq!(
        saved,
        vec![(a(), 1, 3, 4, Direction::West)],
        "a disconnect in a wild battle saves the tile the character stands on"
    );
}

/// A saved position already on record for an identity that has a character is
/// replaced by where that character stands at its last disconnect, and the
/// disconnect still clears the presence rows.
///
/// kills: the delete before the insert in `save_last_position` removed (the
/// insert hits the primary key, the reducer aborts and the presence rows stay);
/// the stale row kept in place of the character's position.
#[test]
fn on_disconnect_replaces_a_saved_position_already_on_record_sr11() {
    let fx = fixture();
    let w = world(&fx);
    let _live = live_pair(&fx, &w);
    w.sessions.seed(&PlayerSession {
        connection_id: ConnectionId::from_u128(CONN_A),
        identity: a(),
    });
    let stands = w
        .characters
        .rows()
        .into_iter()
        .find(|c| c.entity_id == 1)
        .expect("a's character");
    assert_eq!(w.characters.remove(1), 1);
    w.characters.seed(&Character {
        zone_id: 1,
        tile_x: 3,
        tile_y: 4,
        facing: Direction::West,
        ..stands
    });
    let other = crate::schema::LastPosition {
        owner_identity: b(),
        zone_id: 0,
        tile_x: 2,
        tile_y: 1,
        facing: Direction::North,
        ready_at_ms: 0,
        tile_slot_start_ms: 0,
    };
    w.last_positions.seed(&other);
    w.last_positions.seed(&crate::schema::LastPosition {
        owner_identity: a(),
        zone_id: 0,
        tile_x: 5,
        tile_y: 5,
        facing: Direction::East,
        ready_at_ms: 0,
        tile_slot_start_ms: 0,
    });
    fx.run_as_conn_at(a(), CONN_A, None, at(T0 + 5_000), crate::on_disconnect);
    let mut saved: Vec<(Identity, u32, i32, i32, Direction)> = w
        .last_positions
        .rows()
        .iter()
        .map(|p| (p.owner_identity, p.zone_id, p.tile_x, p.tile_y, p.facing))
        .collect();
    saved.sort_by_key(|r| r.0 != a());
    assert_eq!(
        saved,
        vec![
            (a(), 1, 3, 4, Direction::West),
            (b(), 0, 2, 1, Direction::North)
        ],
        "the character's position replaces the row on record; another owner's row stays"
    );
    assert!(
        w.players.rows().iter().all(|p| p.identity != a()),
        "the disconnect clears the presence rows"
    );
    assert!(
        w.characters.rows().iter().all(|c| c.entity_id != 1),
        "the character row is deleted"
    );
}

#[test]
fn unloadable_battle_falls_back_to_a_fled_close_with_unit_hp_persisted_bt8_5() {
    for label in ["content version drift", "unknown map"] {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        submit(
            &fx,
            a(),
            T0 + 1_000,
            live.id,
            live.u2,
            vec![QueuedAction::EndTurn],
        )
        .expect("READY row");
        w.edit_unit(live.u1, |u| u.cur_hp = 160);
        w.edit_tactical(live.id, |t| {
            if label == "unknown map" {
                t.map_id = 999;
            } else {
                t.content_version = crate::CONTENT_VERSION + 1;
            }
        });
        let t2 = T0 + 7_000;
        super::resolve_tactical_on_disconnect(&fx.ctx_at(at(t2)), a());
        let anchor = w
            .anchor(live.id)
            .unwrap_or_else(|| panic!("{label}: the anchor is updated, never deleted"));
        assert_eq!(anchor.state.outcome, BattleOutcome::Fled, "{label}");
        assert_eq!(w.tactical(live.id).phase, Phase::Finished, "{label}");
        assert_eq!(
            (w.monster(11).current_hp, w.monster(12).current_hp),
            (160, 300),
            "{label}: each side-A unit's HP is written straight to its monster"
        );
        assert!(w.queues_of(live.id).is_empty(), "{label}");
        assert!(w.deadlines_of(live.id).is_empty(), "{label}");
        let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
        assert_eq!(gcs, vec![time(t2 + GC_DELAY_MS)], "{label}");
    }
}

/// BT9.1 "paid once": `finish` re-reads the STORED tactical row, so a caller holding a stale
/// Active copy (and the final board) cannot settle a battle a second time. The first finish
/// must have paid (the red at the freeze), the second must change nothing.
#[test]
fn a_stale_active_copy_finished_again_after_the_settlement_pays_nothing_more_bt9_1() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    w.edit_unit(live.wild, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    let stale = w.tactical(live.id);
    assert_eq!(
        stale.phase,
        Phase::Active,
        "PRECONDITION: the copy is Active"
    );
    // The same step as `battle_won_inside_a_live_submit_..._bt8_6` (its roll lands).
    let t1 = T0 + 25_000;
    let u1 = w.unit(live.u1);
    submit(&fx, a(), t1, live.id, live.u1, vec![light(&u1, live.wild)])
        .expect("the KO submit is accepted");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::SideAWins,
        "PRECONDITION: the KO won the battle"
    );
    let paid: u64 = w.wallets.rows().iter().map(|r| r.balance).sum();
    assert!(
        paid > 0,
        "the real finish paid the ledger's currency, got {paid}"
    );
    let state = loaded(&fx, live.id, t1).state;
    let anchor = w.anchor(live.id).expect("anchor");
    let before = w.snapshot();
    fx.run_as_at(module(), at(t1 + 1), |ctx| {
        super::finish(
            ctx,
            Some(anchor),
            stale,
            crate::tactics_settle::Close::Settled { state: &state },
            t1 + 1,
            super::Except::None,
        );
    });
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a second finish pays, penalises, sweeps and summarises nothing"
    );
}

// ===========================================================================
// BT8.6 — finish writes the outcome and HP once; the 24 h GC sweeps the transcript
// ===========================================================================

#[test]
fn battle_won_inside_a_live_submit_writes_side_a_wins_persists_hp_and_arms_one_gc_bt8_6() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    w.edit_unit(live.wild, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    w.edit_unit(live.u1, |u| u.cur_hp = 222);
    let t1 = T0 + 25_000;
    let u1 = w.unit(live.u1);
    submit(&fx, a(), t1, live.id, live.u1, vec![light(&u1, live.wild)])
        .expect("the KO submit is accepted");
    let anchor = w.anchor(live.id).expect("anchor");
    assert_eq!(anchor.state.outcome, BattleOutcome::SideAWins);
    let t = w.tactical(live.id);
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Finished, TurnState::NotActive)
    );
    assert_eq!(
        (w.monster(11).current_hp, w.monster_pub(11).current_hp),
        (222, 222)
    );
    assert_eq!(w.monster(12).current_hp, 300);
    assert!(w.queues_of(live.id).is_empty());
    assert!(
        w.deadlines_of(live.id).is_empty(),
        "no window outlives the finish"
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t1 + DAY_MS)], "exactly one GC row, 24 h out");
    let events = w.events_of(live.id);
    assert!(events
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::Ko(k) if k.unit == live.wild)));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        EventPayload::BattleEnd(x) if x.outcome == BattleOutcome::SideAWins
    )));
}

#[test]
fn voluntary_flee_entry_ends_the_battle_fled_persists_hp_and_arms_gc_bt8_6() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    w.edit_unit(live.u1, |u| u.cur_hp = 210);
    let t1 = T0 + 25_000;
    submit(&fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee])
        .expect("a full-AP unit may flee");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::Fled
    );
    assert_eq!(w.tactical(live.id).phase, Phase::Finished);
    assert_eq!(
        (w.monster(11).current_hp, w.monster_pub(11).current_hp),
        (210, 210)
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t1 + DAY_MS)]);
    assert!(w.events_of(live.id).iter().any(|e| matches!(
        &e.payload,
        EventPayload::BattleEnd(x) if x.outcome == BattleOutcome::Fled && x.how == EndHow::Fled
    )));
}

/// A battle A fled at `T0 + 30_000` (whose finish wrote its own summary row — bt-9, BT9.5), plus
/// stray per-battle rows the GC must also take, and a bystander battle's event. Returns
/// `(battle_id, the GC row, flee time)`.
fn fled_battle_with_strays(fx: &Fixture, w: &World<'_>) -> (u64, BattleGcSched, i64) {
    let live = live_pair(fx, w);
    let t1 = T0 + 30_000;
    submit(fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee]).expect("flee");
    let mut gcs = w.gcs_of(live.id);
    assert_eq!(gcs.len(), 1, "the finish armed one GC row");
    let gc = gcs.remove(0);
    assert!(
        w.summaries
            .rows()
            .iter()
            .any(|s| s.battle_id == live.id && s.outcome == BattleOutcome::Fled),
        "non-vacuous: the finish wrote the battle's real summary row (finalised Fled)"
    );
    w.queues.seed(&BattleQueue {
        unit_id: 9_999,
        battle_id: live.id,
        owner: a(),
        entries: vec![QueuedAction::EndTurn],
        submitted_at_ms: t1,
    });
    w.deploys.seed(&BattleDeploy {
        deploy_id: 9_998,
        battle_id: live.id,
        owner: a(),
        side: SideRow::A,
        picks: Vec::new(),
        locked: false,
    });
    w.deadlines.seed(&TacticalDeadlineSched {
        scheduled_id: 9_997,
        scheduled_at: time(t1),
        battle_id: live.id,
        unit_id: live.u1,
        window_seq: 9,
    });
    w.advances.seed(&TacticalAdvanceSched {
        scheduled_id: 9_996,
        scheduled_at: time(t1),
        battle_id: live.id,
        round: 9,
    });
    w.events.seed(&BattleEvent {
        event_id: 9_995,
        battle_id: 4_242,
        seq: 0,
        round: 1,
        payload: EventPayload::RoundEnded(game_core::tactics::RoundEndedEvent { round: 1 }),
    });
    for table in [
        "battle_event",
        "battle_unit",
        "battle_queue",
        "battle_clock",
        "battle_secret",
        "battle_wild_unit",
        "battle_deploy",
    ] {
        assert!(
            w.per_battle(live.id)
                .iter()
                .any(|&(name, n)| name == table && n > 0),
            "non-vacuous: {table} holds rows before the sweep"
        );
    }
    (live.id, gc, t1)
}

#[test]
fn battle_gc_at_its_time_sweeps_the_transcript_and_keeps_the_anchor_tactical_and_summary_bt8_6() {
    let fx = fixture();
    let w = world(&fx);
    let (id, gc, t1) = fled_battle_with_strays(&fx, &w);
    assert_eq!(gc.scheduled_at, time(t1 + DAY_MS));
    assert_eq!(fire_gc(&fx, t1 + DAY_MS, gc_args(&gc)), Ok(()));
    let left: Vec<(&str, usize)> = w
        .per_battle(id)
        .into_iter()
        .filter(|&(_, n)| n > 0)
        .collect();
    assert!(
        left.is_empty(),
        "event, unit, queue, clock, secret, wild-unit, deploy and schedule rows are swept: {left:?}"
    );
    assert!(w.anchor(id).is_some(), "the anchor survives the GC");
    assert!(
        w.try_tactical(id).is_some(),
        "battle_tactical survives the GC"
    );
    assert!(
        w.summaries.rows().iter().any(|s| s.battle_id == id),
        "battle_summary survives the GC"
    );
    assert!(
        w.events.rows().iter().any(|e| e.battle_id == 4_242),
        "another battle's transcript is untouched"
    );
}

#[test]
fn battle_gc_also_drops_the_tactical_row_once_the_anchor_is_gone_bt8_6() {
    let fx = fixture();
    let w = world(&fx);
    let (id, gc, t1) = fled_battle_with_strays(&fx, &w);
    assert_eq!(
        w.battles.remove(id),
        1,
        "a prior-terminal sweep deleted the anchor"
    );
    assert_eq!(fire_gc(&fx, t1 + DAY_MS, gc_args(&gc)), Ok(()));
    let left: Vec<(&str, usize)> = w
        .per_battle(id)
        .into_iter()
        .filter(|&(_, n)| n > 0)
        .collect();
    assert!(left.is_empty(), "per-battle rows swept: {left:?}");
    assert!(
        w.try_tactical(id).is_none(),
        "an anchor-less battle_tactical row goes with the sweep"
    );
    assert!(
        w.summaries.rows().iter().any(|s| s.battle_id == id),
        "battle_summary survives the GC"
    );
}

#[test]
fn battle_gc_leaves_an_active_battle_alone_and_rearms_a_premature_fire_bt8_6() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let before = w.snapshot();
    let early = BattleGcSched {
        scheduled_id: 9_401,
        scheduled_at: time(T0 + 10_000),
        battle_id: live.id,
    };
    assert_eq!(fire_gc(&fx, T0 + 10_000, early), Ok(()));
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "an Active battle is never swept"
    );

    let t1 = T0 + 30_000;
    submit(&fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee]).expect("flee");
    let gc = w.gcs_of(live.id).remove(0);
    let due = t1 + DAY_MS;
    let before = w.snapshot();
    assert_eq!(fire_gc(&fx, due - 1, gc_args(&gc)), Ok(()));
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec!["battle_gc_sched"],
        "a premature GC deletes nothing"
    );
    let rearmed: Vec<ScheduleAt> = w
        .gcs_of(live.id)
        .iter()
        .filter(|r| r.scheduled_id != gc.scheduled_id)
        .map(|r| r.scheduled_at)
        .collect();
    assert_eq!(rearmed, vec![time(due)], "one new GC row at its own time");
}

// ===========================================================================
// BT8.7 — the shipped worst-case round in one transaction, within the chain bound
// ===========================================================================

/// Executed + Moved events whose actor is one of `units`.
fn actions_by(events: &[EventPayload], units: &[u32]) -> usize {
    events
        .iter()
        .filter(|e| match e {
            EventPayload::Moved(m) => units.contains(&m.unit),
            EventPayload::Executed(x) => units.contains(&x.attacker),
            _ => false,
        })
        .count()
}

#[test]
fn worst_case_round_runs_in_one_transaction_within_the_chain_bound_bt8_7() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &TRIO);
    let id = start(&fx, a(), seed_for(4, None), Some(3), T0);
    assert_eq!(w.tactical(id).map_id, 4, "the 8x8 open field");
    deploy(
        &fx,
        a(),
        T0 + 1_000,
        id,
        vec![pick(11, 0), pick(12, 1), pick(13, 2)],
    )
    .expect("three conscious picks deploy");
    let p: Vec<u32> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    let q: Vec<u32> = w
        .side_units(id, SideRow::B)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    assert_eq!((p.len(), q.len()), (3, 3), "six units on the board");
    let all: Vec<u32> = p.iter().chain(&q).copied().collect();

    // The round-2 boundary, seeded consistently: idle budgets, no open window, no deadline row,
    // the party on its spawn row, the pack shoulder to shoulder three rows south (inside the
    // Diamond-r1 of its centre), wilds tough and slow so the party acts first.
    for (&unit, (x, y)) in p.iter().zip([(1u8, 1u8), (3, 1), (5, 1)]) {
        w.edit_unit(unit, |u| {
            u.x = x;
            u.y = y;
            rest(u);
        });
    }
    for ((&unit, (x, y)), speed) in q.iter().zip([(2u8, 4u8), (3, 4), (4, 4)]).zip([5u16, 4, 3]) {
        w.edit_unit(unit, |u| {
            u.x = x;
            u.y = y;
            u.stats.hp = 400;
            u.cur_hp = 400;
            u.stats.speed = speed;
            rest(u);
        });
    }
    let order = all.clone();
    w.edit_tactical(id, |t| {
        t.round = 2;
        t.turn_state = TurnState::Advancing;
        t.turn_idx = 0;
        t.initiative = order;
        t.tie_priority_side = SideRow::B;
        t.pending_pad_ms = 0;
    });
    w.edit_clock(id, |c| {
        c.window_open_ms = None;
        c.deadline_ms = None;
        c.windows_this_unit_turn = 0;
    });
    for row in w.deadlines_of(id) {
        assert_eq!(w.deadlines.remove(row.scheduled_id), 1);
    }

    // Every party unit pre-queues an affordable 6-AP plan through the real reducer.
    let t1 = T0 + 2_000;
    let (p1, p2, p3) = (w.unit(p[0]), w.unit(p[1]), w.unit(p[2]));
    submit(
        &fx,
        a(),
        t1,
        id,
        p[0],
        vec![step(2, 2), light(&p1, q[0]), step(1, 1)],
    )
    .expect("move, Light, move: 2 + 2 + 2 AP");
    submit(&fx, a(), t1, id, p[1], vec![step(3, 2), heavy(&p2, q[1])])
        .expect("move, Diamond-r1 Heavy: 2 + 4 AP");
    submit(
        &fx,
        a(),
        t1,
        id,
        p[2],
        vec![step(4, 2), light(&p3, q[2]), step(5, 1)],
    )
    .expect("move, Light, move: 2 + 2 + 2 AP");
    let authored = 3 + 2 + 3;

    let t2 = T0 + 3_000;
    w.advances.seed(&TacticalAdvanceSched {
        scheduled_id: 7_001,
        scheduled_at: time(t2),
        battle_id: id,
        round: 2,
    });
    let last = w
        .events_of(id)
        .last()
        .map(|e| e.seq)
        .expect("the deploy emitted BattleStarted");
    let boundary = TacticalAdvanceSched {
        scheduled_id: 7_001,
        scheduled_at: time(t2),
        battle_id: id,
        round: 2,
    };
    fire_advance(&fx, t2, boundary).expect("the boundary fire runs the whole round");

    let fresh: Vec<EventPayload> = w
        .events_of(id)
        .into_iter()
        .filter(|e| e.seq > last)
        .map(|e| e.payload)
        .collect();
    let turn_ends = fresh
        .iter()
        .filter(|e| matches!(e, EventPayload::TurnEnded(_)))
        .count();
    let halts = fresh
        .iter()
        .filter(|e| matches!(e, EventPayload::PlanHalted(_)))
        .count();
    let kos = fresh
        .iter()
        .filter(|e| matches!(e, EventPayload::Ko(_)))
        .count();
    let round_ends: Vec<u16> = fresh
        .iter()
        .filter_map(|e| match e {
            EventPayload::RoundEnded(r) => Some(r.round),
            _ => None,
        })
        .collect();
    assert_eq!(
        turn_ends, 6,
        "all six units took their turn in the one transaction"
    );
    assert_eq!(halts, 0, "no authored entry was refused at pop");
    assert_eq!(kos, 0, "nobody fell, so every unit-turn ran");
    assert_eq!(round_ends, vec![2], "exactly one upkeep: round 2's");
    assert_eq!(
        actions_by(&fresh, &p),
        authored,
        "every pre-queued action executed: Executed + Moved == authored entries"
    );
    for &wild in &q {
        assert!(
            actions_by(&fresh, &[wild]) <= 3,
            "a wild's AI plan holds at most three actions"
        );
    }
    let total = actions_by(&fresh, &all);
    assert!(
        (authored..=18).contains(&total),
        "the chain bound: <= 18 resolved actions + one upkeep, got {total}"
    );
    let t = w.tactical(id);
    assert_eq!(
        (t.round, t.turn_state),
        (3, TurnState::Advancing),
        "the step stopped at the next boundary, never crossing it"
    );
    let next: Vec<u16> = w
        .advances_of(id)
        .iter()
        .filter(|r| r.scheduled_id != 7_001)
        .map(|r| r.round)
        .collect();
    assert_eq!(next, vec![3], "one boundary row for round 3");
}

// ===========================================================================
// Round 2 — the security-audit fixes: no-HP close of a legacy-ended anchor, the fallback
// close's owner check, the per-table firing-row exception, the deploy dry run, the reject log
// ===========================================================================

impl World<'_> {
    /// Rewrite monster `id`'s private row in place and re-derive its projection from it (the
    /// dual write a legacy write-back, a trade or a corrupt row would have left behind).
    pub(crate) fn edit_monster(&self, id: u64, f: impl FnOnce(&mut Monster)) {
        let mut m = self.monster(id);
        let tier = self.monster_pub(id).tier;
        assert_eq!(self.monsters.remove(id), 1, "monster {id} edited in place");
        assert_eq!(self.pubs.remove(id), 1, "monster_pub {id} edited in place");
        f(&mut m);
        self.pubs.seed(&pub_from_monster(&m, tier));
        self.monsters.seed(&m);
    }
}

/// Turn a live battle into a CONSISTENT round-2 boundary: every budget idle, no window open,
/// no deadline row, `Advancing` into round 2 (tie priority alternates to side B).
fn seed_round_two_boundary(w: &World<'_>, id: u64) {
    for u in w.units_of(id) {
        w.edit_unit(u.unit_id, rest);
    }
    w.edit_tactical(id, |t| {
        t.round = 2;
        t.turn_state = TurnState::Advancing;
        t.turn_idx = 0;
        t.tie_priority_side = SideRow::B;
        t.pending_pad_ms = 0;
    });
    w.edit_clock(id, |c| {
        c.window_open_ms = None;
        c.deadline_ms = None;
        c.windows_this_unit_turn = 0;
    });
    for row in w.deadlines_of(id) {
        assert_eq!(w.deadlines.remove(row.scheduled_id), 1);
    }
}

/// A legacy reducer (`submit_attack` on the anchor) ended the battle as a loss and ran its own
/// write-back: monster 11 fainted on its rows and in the anchor's team, while the tactical row
/// is still Active and u1's unit row still holds the older, higher HP.
pub(crate) fn legacy_lost_anchor(w: &World<'_>, live: &Live) {
    let mut anchor = w.anchor(live.id).expect("anchor");
    anchor.state.outcome = BattleOutcome::SideBWins;
    anchor.state.side_a.team[0].current_hp = 0;
    assert_eq!(w.battles.remove(live.id), 1);
    w.battles.seed(&anchor);
    w.edit_monster(11, |m| m.current_hp = 0);
    assert_eq!(
        w.tactical(live.id).phase,
        Phase::Active,
        "PRECONDITION: the tactical row is still Active"
    );
    assert_eq!(
        w.unit(live.u1).cur_hp,
        300,
        "PRECONDITION: the unit row holds the higher HP a wrong close would write back"
    );
}

/// The tactical side is closed, exactly one GC row is armed 24 h after `now`, and no deadline
/// or advance row of the battle survives except the FIRING row of its own table (which the
/// runtime deletes itself after the reducer returns).
fn assert_closed_sparing(
    w: &World<'_>,
    id: u64,
    now: i64,
    firing_deadline: Option<u64>,
    firing_advance: Option<u64>,
) {
    let t = w.tactical(id);
    assert_eq!(
        (t.phase, t.turn_state),
        (Phase::Finished, TurnState::NotActive)
    );
    let deadlines: Vec<u64> = w
        .deadlines_of(id)
        .iter()
        .map(|r| r.scheduled_id)
        .filter(|&sid| Some(sid) != firing_deadline)
        .collect();
    assert!(
        deadlines.is_empty(),
        "every deadline row but the firing one is swept: {deadlines:?}"
    );
    let advances: Vec<u64> = w
        .advances_of(id)
        .iter()
        .map(|r| r.scheduled_id)
        .filter(|&sid| Some(sid) != firing_advance)
        .collect();
    assert!(
        advances.is_empty(),
        "every advance row but the firing one is swept: {advances:?}"
    );
    let gcs: Vec<ScheduleAt> = w.gcs_of(id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(now + GC_DELAY_MS)], "exactly one GC row");
}

#[test]
fn deadline_fire_after_a_legacy_reducer_ended_the_anchor_closes_without_reviving_hp_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let window = w.only_deadline(live.id);
    let deadline = w.clock(live.id).deadline_ms.expect("an open window");
    legacy_lost_anchor(&w, &live);
    w.deadlines.seed(&TacticalDeadlineSched {
        scheduled_id: 9_501,
        scheduled_at: time(deadline + 50),
        battle_id: live.id,
        unit_id: live.u2,
        window_seq: 0,
    });
    w.advances.seed(&TacticalAdvanceSched {
        scheduled_id: 9_502,
        scheduled_at: time(deadline),
        battle_id: live.id,
        round: 2,
    });
    let anchor = enc(&w.anchor(live.id).expect("anchor"));
    let party = (row_set(&w.monsters.rows()), row_set(&w.pubs.rows()));

    assert_eq!(fire_deadline(&fx, deadline, deadline_args(&window)), Ok(()));

    assert_eq!(
        w.monster(11).current_hp,
        0,
        "the fire must not revive the monster the legacy write-back left fainted"
    );
    assert_eq!(
        (row_set(&w.monsters.rows()), row_set(&w.pubs.rows())),
        party,
        "this close writes no HP at all"
    );
    let after = w.anchor(live.id).expect("the anchor survives");
    assert_eq!(
        after.state.outcome,
        BattleOutcome::SideBWins,
        "the legacy outcome is kept, never overwritten with Fled"
    );
    assert_eq!(enc(&after), anchor, "the anchor row is untouched");
    assert_closed_sparing(&w, live.id, deadline, Some(window.scheduled_id), None);
}

#[test]
fn advance_fire_after_a_legacy_reducer_ended_the_anchor_closes_without_reviving_hp_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seed_round_two_boundary(&w, live.id);
    let t = T0 + 50_000;
    let boundary = TacticalAdvanceSched {
        scheduled_id: 9_601,
        scheduled_at: time(t),
        battle_id: live.id,
        round: 2,
    };
    w.advances.seed(&advance_args(&boundary));
    w.advances.seed(&TacticalAdvanceSched {
        scheduled_id: 9_602,
        scheduled_at: time(t),
        battle_id: live.id,
        round: 2,
    });
    // A stale deadline row whose id equals the firing ADVANCE row's (each table has its own
    // id sequence): it is not the firing row, so it must go.
    w.deadlines.seed(&TacticalDeadlineSched {
        scheduled_id: 9_601,
        scheduled_at: time(t),
        battle_id: live.id,
        unit_id: live.u1,
        window_seq: 1,
    });
    legacy_lost_anchor(&w, &live);
    let anchor = enc(&w.anchor(live.id).expect("anchor"));
    let party = (row_set(&w.monsters.rows()), row_set(&w.pubs.rows()));

    assert_eq!(fire_advance(&fx, t, boundary), Ok(()));

    assert_eq!(
        w.monster(11).current_hp,
        0,
        "the fire must not revive the monster the legacy write-back left fainted"
    );
    assert_eq!(
        (row_set(&w.monsters.rows()), row_set(&w.pubs.rows())),
        party,
        "this close writes no HP at all"
    );
    let after = w.anchor(live.id).expect("the anchor survives");
    assert_eq!(
        after.state.outcome,
        BattleOutcome::SideBWins,
        "the legacy outcome is kept, never overwritten with Fled"
    );
    assert_eq!(enc(&after), anchor, "the anchor row is untouched");
    assert_closed_sparing(&w, live.id, t, None, Some(9_601));
}

#[test]
fn fallback_close_never_writes_hp_into_a_monster_traded_away_mid_battle_bt8_5() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    w.edit_unit(live.u1, |u| u.cur_hp = 170);
    w.edit_unit(live.u2, |u| u.cur_hp = 150);
    w.edit_monster(12, |m| m.owner_identity = b());
    w.edit_tactical(live.id, |t| t.content_version = crate::CONTENT_VERSION + 1);
    let traded = (enc(&w.monster(12)), enc(&w.monster_pub(12)));
    let t2 = T0 + 7_000;

    super::resolve_tactical_on_disconnect(&fx.ctx_at(at(t2)), a());

    assert_eq!(
        (enc(&w.monster(12)), enc(&w.monster_pub(12))),
        traded,
        "a monster now owned by someone else never receives the unit's HP"
    );
    assert_eq!(
        (w.monster(11).current_hp, w.monster_pub(11).current_hp),
        (170, 170),
        "the still-owned deployed monster's HP IS persisted"
    );
    let anchor = w
        .anchor(live.id)
        .expect("the anchor is updated, never deleted");
    assert_eq!(anchor.state.outcome, BattleOutcome::Fled);
    assert_eq!(w.tactical(live.id).phase, Phase::Finished);
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(t2 + GC_DELAY_MS)], "exactly one GC row");
}

#[test]
fn finish_spares_only_the_firing_row_of_its_own_schedule_table_bt8_3() {
    // Deadline path: an AutoFlee expiry. The extra ADVANCE row deliberately carries the firing
    // deadline row's id — sparing by a bare id would keep it.
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        let window = w.only_deadline(live.id);
        let deadline = w.clock(live.id).deadline_ms.expect("an open window");
        w.advances.seed(&TacticalAdvanceSched {
            scheduled_id: window.scheduled_id,
            scheduled_at: time(deadline),
            battle_id: live.id,
            round: 2,
        });
        w.deadlines.seed(&TacticalDeadlineSched {
            scheduled_id: window.scheduled_id + 1_000,
            scheduled_at: time(deadline + 50),
            battle_id: live.id,
            unit_id: live.u2,
            window_seq: 0,
        });
        assert_eq!(fire_deadline(&fx, deadline, deadline_args(&window)), Ok(()));
        assert_eq!(
            w.anchor(live.id).expect("anchor").state.outcome,
            BattleOutcome::Fled,
            "the wild expiry auto-fled"
        );
        assert!(
            w.advances_of(live.id).is_empty(),
            "the extra advance row goes even though its id equals the firing deadline row's"
        );
        assert_closed_sparing(&w, live.id, deadline, Some(window.scheduled_id), None);
    }
    // Advance path: the fired round runs u1's READY Flee and finishes the battle. The extra
    // DEADLINE row carries the firing advance row's id.
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        seed_round_two_boundary(&w, live.id);
        let t1 = T0 + 50_000;
        submit(&fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee])
            .expect("a Flee pre-queued during Advancing");
        let boundary = TacticalAdvanceSched {
            scheduled_id: 9_701,
            scheduled_at: time(t1),
            battle_id: live.id,
            round: 2,
        };
        w.advances.seed(&advance_args(&boundary));
        w.advances.seed(&TacticalAdvanceSched {
            scheduled_id: 9_702,
            scheduled_at: time(t1),
            battle_id: live.id,
            round: 2,
        });
        w.deadlines.seed(&TacticalDeadlineSched {
            scheduled_id: 9_701,
            scheduled_at: time(t1),
            battle_id: live.id,
            unit_id: live.u1,
            window_seq: 1,
        });
        let t2 = T0 + 51_000;
        assert_eq!(fire_advance(&fx, t2, boundary), Ok(()));
        assert_eq!(
            w.anchor(live.id).expect("anchor").state.outcome,
            BattleOutcome::Fled,
            "the fired round executed u1's READY Flee"
        );
        assert!(
            w.deadlines_of(live.id).is_empty(),
            "the deadline row goes even though its id equals the firing advance row's"
        );
        assert_closed_sparing(&w, live.id, t2, None, Some(9_701));
    }
}

#[test]
fn deploy_units_refuses_a_pick_the_rules_reject_before_inserting_any_unit_bt8_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    // Monster 12's row passes every reducer-level pick check (owned, in the party, conscious,
    // free) but the rules refuse it (`deploy_unit`: 0 defense). It is the SECOND pick, so a
    // shell that inserts as it goes would already have written monster 11's unit row.
    w.edit_monster(12, |m| m.stat_defense = 0);
    let before = w.snapshot();
    let err = deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0), pick(12, 1)])
        .expect_err("a pick the rules refuse is refused");
    assert!(
        err.starts_with("deploy: ZeroDefense"),
        "the rules' own typed refusal, got {err:?}"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "the dry run refuses before the first battle_unit insert"
    );
    assert_eq!(w.tactical(id).phase, Phase::Deploying);
}

/// Every `log` record of this test PROCESS as `(target, line)`. NEXTEST-ONLY, like
/// `taming_tests.rs`'s `TmLogSink`: one logger may be installed per process, so plain
/// `cargo test` (one process for every test) fails all but the first installer.
struct RejectLogSink(std::sync::Mutex<Vec<(String, String)>>);

impl log::Log for RejectLogSink {
    fn enabled(&self, _: &log::Metadata<'_>) -> bool {
        true
    }
    fn log(&self, record: &log::Record<'_>) {
        self.0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push((record.target().to_string(), record.args().to_string()));
    }
    fn flush(&self) {}
}

static REJECT_LOGS: RejectLogSink = RejectLogSink(std::sync::Mutex::new(Vec::new()));

#[test]
fn submit_queue_refusal_emits_one_structured_reject_log_line_bt8_1() {
    log::set_logger(&REJECT_LOGS).expect("no logger installed in this test process (nextest)");
    log::set_max_level(log::LevelFilter::Info);
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let stranger = b();
    let got = submit(
        &fx,
        stranger,
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    );
    assert_eq!(got, Err("not owner".to_string()));
    let rejects: Vec<(String, String)> = REJECT_LOGS
        .0
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(_, line)| line.contains("\"evt\":\"reject\""))
        .cloned()
        .collect();
    let want = format!(
        "{{\"evt\":\"reject\",\"reducer\":\"submit_queue\",\"sender\":\"{stranger}\",\"reason\":\"not owner\"}}"
    );
    assert_eq!(
        rejects,
        vec![("monster_realm_module::guards".to_string(), want)],
        "the refusal is logged exactly once through guards::log_reject"
    );
}

// ===========================================================================
// bt-14 — PvP tactical battles: start, secret staging, reveal-by-copy, the PvP clock, secrecy
// ===========================================================================
//
// SOURCE OF TRUTH: spec M-battle-tactics §bt-14 (BT14.1–BT14.4), design §6.1–§6.3 + §3.3, and the
// plan's §1 interface contract as amended by REV 2 (memory/projects/monster-realm-bt-14-plan.md).
// Names end `_bt14_N` (the ledger CHECKs filter on the suffix). RED REASON at the API freeze:
// `start_pvp_tactical` refuses ("start_pvp_tactical: unimplemented"), `pvp_map_id` answers `None`
// and `pvp_deploy_count` 0, so every scenario below stops at its start (or its pure oracle).
//
// Fixture conventions (on top of bt-8's): side B's party monsters are 21/22/23 (disjoint from A's
// 11..14), sturdy like A's, and SLOWER than every A unit, so the chain of a fresh reveal stops at
// A's fastest unit; a PvP battle starts on map 7 (the seed is chosen with the spec's own map rule,
// `pvp_map_for`, never a guessed constant).

/// Spec BT14.2 / design §3.3: the PvP deploy clock.
pub(crate) const PVP_DEPLOY_MS: i64 = 45_000;
/// Spec BT14.3 / design §6.2: one PvP window.
pub(crate) const PVP_WINDOW_MS: i64 = 30_000;
/// B's client connection (the `on_disconnect` idiom of bt-8's CONN_A).
pub(crate) const CONN_B: u128 = 0xB1;

/// Side B's pair: species with kits, speeds below every A speed.
pub(crate) const B_PAIR: [Spec; 2] = [(21, 2, 0, 160), (22, 1, 1, 150)];
/// Side B's trio.
pub(crate) const B_TRIO: [Spec; 3] = [(21, 2, 0, 160), (22, 1, 1, 150), (23, 3, 2, 140)];
/// Side A's trio (bt-8's TRIO: 11 / 12 / 13 at 200 / 190 / 180).
pub(crate) const A_TRIO: [Spec; 3] = TRIO;

/// A third identity that is in no battle.
pub(crate) fn c() -> Identity {
    Identity::from_byte_array([0xC3; 32])
}

pub(crate) fn ids(specs: &[Spec]) -> Vec<u64> {
    specs.iter().map(|&(id, ..)| id).collect()
}

/// Every monster of `specs` onto the slot of its list position.
pub(crate) fn picks_in_order(specs: &[Spec]) -> Vec<DeployPick> {
    specs
        .iter()
        .enumerate()
        .map(|(i, &(id, ..))| pick(id, u8::try_from(i).expect("a small slot")))
        .collect()
}

/// The shipped tuning carries the design's PvP numbers the tests below are written against.
fn assert_pvp_tuning() {
    let t = load_tactics_tuning().expect("tactics tuning content loads");
    assert_eq!(
        (
            i64::from(t.pvp_deploy_ms),
            i64::from(t.pvp_window_ms),
            t.max_windows_per_turn,
            t.autopass_forfeit,
            t.surge_start_round
        ),
        (PVP_DEPLOY_MS, PVP_WINDOW_MS, 3, 4, 9),
        "PRECONDITION: the shipped PvP tuning is the design's (45 s deploy, 30 s windows, <= 3 \
         windows per unit-turn, the 4th auto-pass forfeits, Surge from round 9)"
    );
}

/// The `pvp: true` maps, in content order.
pub(crate) fn pvp_pool() -> Vec<u32> {
    // Parsed once per process: `pvp_map_for` asks per seed.
    static POOL: std::sync::OnceLock<Vec<u32>> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        load_battle_maps()
            .expect("battle map content loads")
            .into_iter()
            .filter(|m| m.pvp)
            .map(|m| m.id)
            .collect()
    })
    .clone()
}

/// The PvP map a start seed lands by the plan's rule: `pool[splitmix64(seed ^ PVP_MAP_SALT) % n]`.
pub(crate) fn pvp_map_for(seed: u64) -> u32 {
    let pool = pvp_pool();
    let n = u64::try_from(pool.len()).expect("a small pool");
    assert!(n > 0, "PRECONDITION: content has a PvP map");
    let idx = usize::try_from(splitmix64(seed ^ super::PVP_MAP_SALT) % n).expect("an index");
    pool[idx]
}

/// The first start seed whose PvP map is `map_id`.
pub(crate) fn pvp_seed(map_id: u32) -> u64 {
    (1..10_000u64)
        .find(|&s| pvp_map_for(s) == map_id)
        .unwrap_or_else(|| panic!("no seed lands PvP map {map_id}"))
}

/// `start_pvp_tactical` as the module would call it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn try_start_pvp(
    fx: &Fixture,
    challenger: Identity,
    challenger_party: &[u64],
    opponent: Identity,
    opponent_party: &[u64],
    format: u8,
    seed: u64,
    now: i64,
) -> Result<u64, String> {
    fx.run_as_at(module(), at(now), |ctx| {
        super::start_pvp_tactical(
            ctx,
            challenger,
            challenger_party,
            opponent,
            opponent_party,
            format,
            seed,
        )
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn start_pvp(
    fx: &Fixture,
    challenger: Identity,
    challenger_party: &[u64],
    opponent: Identity,
    opponent_party: &[u64],
    format: u8,
    seed: u64,
    now: i64,
) -> u64 {
    try_start_pvp(
        fx,
        challenger,
        challenger_party,
        opponent,
        opponent_party,
        format,
        seed,
        now,
    )
    .unwrap_or_else(|e| {
        panic!(
            "start_pvp_tactical refused: {e}; indexes asked: {:?}",
            fx.requested_indexes()
        )
    })
}

/// A and B joined, each with its party seeded.
pub(crate) fn pvp_parties(w: &World<'_>, a_specs: &[Spec], b_specs: &[Spec]) {
    w.join(a(), 1);
    w.seed_party(a(), a_specs);
    w.join(b(), 2);
    w.seed_party(b(), b_specs);
}

/// A Deploying PvP battle on map 7 between A (`a_specs`) and B (`b_specs`), started at `T0`.
pub(crate) fn deploying_pvp(
    fx: &Fixture,
    w: &World<'_>,
    a_specs: &[Spec],
    b_specs: &[Spec],
    format: u8,
) -> u64 {
    pvp_parties(w, a_specs, b_specs);
    let id = start_pvp(
        fx,
        a(),
        &ids(a_specs),
        b(),
        &ids(b_specs),
        format,
        pvp_seed(7),
        T0,
    );
    assert_eq!(
        w.tactical(id).phase,
        Phase::Deploying,
        "PRECONDITION: a PvP start opens Deploying"
    );
    id
}

/// A revealed PvP battle: each side's unit ids in slot order, and the reveal instant.
pub(crate) struct PvpLive {
    pub(crate) id: u64,
    pub(crate) a: Vec<u32>,
    pub(crate) b: Vec<u32>,
    pub(crate) revealed_at: i64,
}

/// Both sides lock their whole list in slot order at `T0 + 5_000` (A, then B: the reveal). Format =
/// the list length, so every monster deploys; A's fastest unit holds the first window.
pub(crate) fn live_pvp(fx: &Fixture, w: &World<'_>, a_specs: &[Spec], b_specs: &[Spec]) -> PvpLive {
    assert_eq!(a_specs.len(), b_specs.len(), "fixture: equal sides");
    let format = u8::try_from(a_specs.len()).expect("a small format");
    let id = deploying_pvp(fx, w, a_specs, b_specs, format);
    let t = T0 + 5_000;
    deploy(fx, a(), t, id, picks_in_order(a_specs)).expect("A locks its picks");
    deploy(fx, b(), t, id, picks_in_order(b_specs)).expect("B locks its picks: the reveal");
    let a_units: Vec<u32> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    let b_units: Vec<u32> = w
        .side_units(id, SideRow::B)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    assert_eq!(
        (a_units.len(), b_units.len()),
        (a_specs.len(), b_specs.len()),
        "PRECONDITION: both sides are on the board"
    );
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(a_units[0]),
        "PRECONDITION: A's fastest unit holds the first window"
    );
    PvpLive {
        id,
        a: a_units,
        b: b_units,
        revealed_at: t,
    }
}

impl World<'_> {
    /// The battle's clock rows, side A first.
    pub(crate) fn clocks_of(&self, id: u64) -> Vec<BattleClock> {
        let mut rows: Vec<BattleClock> = self
            .clocks
            .rows()
            .into_iter()
            .filter(|r| r.battle_id == id)
            .collect();
        rows.sort_by_key(|r| r.side as u8);
        rows
    }

    /// The battle's ONE clock row of `side`.
    pub(crate) fn clock_of(&self, id: u64, side: SideRow) -> BattleClock {
        let mut rows: Vec<BattleClock> = self
            .clocks_of(id)
            .into_iter()
            .filter(|r| r.side == side)
            .collect();
        assert_eq!(
            rows.len(),
            1,
            "battle {id}: exactly one side-{side:?} battle_clock row"
        );
        rows.remove(0)
    }

    pub(crate) fn edit_clock_of(&self, id: u64, side: SideRow, f: impl FnOnce(&mut BattleClock)) {
        let mut row = self.clock_of(id, side);
        assert_eq!(
            self.clocks.remove(row.clock_id),
            1,
            "battle {id}'s side-{side:?} clock edited in place"
        );
        f(&mut row);
        self.clocks.seed(&row);
    }

    /// The battle's staging rows, side A first.
    pub(crate) fn sorted_deploys_of(&self, id: u64) -> Vec<BattleDeploy> {
        let mut rows = self.deploys_of(id);
        rows.sort_by_key(|r| r.side as u8);
        rows
    }

    /// `(rating, wins, losses)` of `who`'s ladder row, if any.
    pub(crate) fn profile(&self, who: Identity) -> Option<(i32, u32, u32)> {
        self.profiles
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .map(|p| (p.rating, p.wins, p.losses))
    }

    /// The remembered formation of `who` (crate-visible twin of `formation_of`).
    pub(crate) fn remembered(&self, who: Identity) -> Option<Vec<u64>> {
        self.formation_of(who)
    }
}

/// `(window_seq, window_open_ms, deadline_ms, windows_this_unit_turn, autopass_count)`.
pub(crate) fn clock_window(c: &BattleClock) -> (u32, Option<i64>, Option<i64>, u8, u8) {
    (
        c.window_seq,
        c.window_open_ms,
        c.deadline_ms,
        c.windows_this_unit_turn,
        c.autopass_count,
    )
}

/// Seat `attacker` and `target` two tiles apart in one column, on PLAIN, line-of-sight-clear tiles
/// of the battle's own map that no other unit stands on (every shipped Light reaches distance 2) —
/// the PvP twin of `seat_in_light_range`, which assumes map 1's open rows.
pub(crate) fn seat_in_clear_lane(w: &World<'_>, id: u64, attacker: u32, target: u32) {
    let map = map_def(w.tactical(id).map_id);
    let others: Vec<(u8, u8)> = w
        .units_of(id)
        .iter()
        .filter(|u| u.unit_id != attacker && u.unit_id != target)
        .map(|u| (u.x, u.y))
        .collect();
    let clear = |x: u8, y: u8| {
        let tile = &map.tiles[usize::from(y) * usize::from(map.width) + usize::from(x)];
        tile.terrain == game_core::tactics::Terrain::Plain
            && !tile.blocks_los
            && !others.contains(&(x, y))
    };
    let (x, y) = (0..map.height.saturating_sub(2))
        .flat_map(|y| (0..map.width).map(move |x| (x, y)))
        .find(|&(x, y)| clear(x, y) && clear(x, y + 1) && clear(x, y + 2))
        .expect("PRECONDITION: the map has a clear three-tile column lane");
    w.edit_unit(attacker, |u| {
        u.x = x;
        u.y = y;
    });
    w.edit_unit(target, |u| {
        u.x = x;
        u.y = y + 2;
    });
}

/// A free PLAIN orthogonal neighbour of `unit` (a one-stride Move costs one stride point there).
pub(crate) fn plain_step(w: &World<'_>, id: u64, unit: u32) -> (u8, u8) {
    let map = map_def(w.tactical(id).map_id);
    let me = w.unit(unit);
    let taken: Vec<(u8, u8)> = w.units_of(id).iter().map(|u| (u.x, u.y)).collect();
    let mut around: Vec<(u8, u8)> = Vec::new();
    if me.x > 0 {
        around.push((me.x - 1, me.y));
    }
    if me.x + 1 < map.width {
        around.push((me.x + 1, me.y));
    }
    if me.y > 0 {
        around.push((me.x, me.y - 1));
    }
    if me.y + 1 < map.height {
        around.push((me.x, me.y + 1));
    }
    around
        .into_iter()
        .find(|&(x, y)| {
            let tile = &map.tiles[usize::from(y) * usize::from(map.width) + usize::from(x)];
            tile.terrain == game_core::tactics::Terrain::Plain && !taken.contains(&(x, y))
        })
        .expect("PRECONDITION: the unit has a free plain neighbour")
}

/// A CONSISTENT PvP round boundary at `round`: idle budgets, no window open on EITHER clock, no
/// deadline row, `Advancing` with `order` as the initiative.
pub(crate) fn pvp_boundary(w: &World<'_>, id: u64, round: u16, order: &[u32]) {
    for u in w.units_of(id) {
        w.edit_unit(u.unit_id, rest);
    }
    let order = order.to_vec();
    w.edit_tactical(id, |t| {
        t.round = round;
        t.turn_state = TurnState::Advancing;
        t.turn_idx = 0;
        t.initiative = order;
        t.pending_pad_ms = 0;
    });
    for side in [SideRow::A, SideRow::B] {
        w.edit_clock_of(id, side, |c| {
            c.window_open_ms = None;
            c.deadline_ms = None;
            c.windows_this_unit_turn = 0;
        });
    }
    for row in w.deadlines_of(id) {
        assert_eq!(w.deadlines.remove(row.scheduled_id), 1);
    }
}

/// The deadline rows of `id` other than the one that just fired.
fn deadlines_but(w: &World<'_>, id: u64, fired: u64) -> Vec<(u32, u32, ScheduleAt)> {
    w.deadlines_of(id)
        .iter()
        .filter(|r| r.scheduled_id != fired)
        .map(|r| (r.unit_id, r.window_seq, r.scheduled_at))
        .collect()
}

/// `(side, owner, slot, monster_id, wild_index, stance, x, y, cur_hp)` of every unit of `side`.
type UnitSeat = (
    SideRow,
    Option<Identity>,
    u8,
    Option<u64>,
    Option<u8>,
    Option<StanceRow>,
    u8,
    u8,
    u16,
);

fn seats(w: &World<'_>, id: u64, side: SideRow) -> Vec<UnitSeat> {
    w.side_units(id, side)
        .iter()
        .map(|u| {
            (
                u.side,
                u.owner,
                u.slot,
                u.monster_id,
                u.wild_index,
                u.stance,
                u.x,
                u.y,
                u.cur_hp,
            )
        })
        .collect()
}

/// The seat a deployed party monster must take: its owner, slot, own id, no wild index, no stance,
/// the side's spawn tile of `slot`, its monster row's current HP.
fn want_seat(w: &World<'_>, side: SideRow, owner: Identity, slot: u8, mid: u64) -> UnitSeat {
    let map = map_def(7);
    let spawn = match side {
        SideRow::A => map.spawn_a[usize::from(slot)],
        SideRow::B => map.spawn_b[usize::from(slot)],
    };
    (
        side,
        Some(owner),
        slot,
        Some(mid),
        None,
        None,
        spawn.x,
        spawn.y,
        w.monster(mid).current_hp,
    )
}

// ---------------------------------------------------------------------------
// BT14.1 — format, at least one conscious monster, deploy exactly `format` or all it has
// ---------------------------------------------------------------------------

/// `start_pvp_tactical(challenger, party_a, opponent, party_b, format)` is refused with `want` after
/// `setup`, and the whole store is byte-identical.
fn assert_pvp_start_refused(
    label: &str,
    side_a: (Identity, &[u64]),
    side_b: (Identity, &[u64]),
    format: u8,
    want: &str,
    setup: impl FnOnce(&Fixture, &World<'_>),
) {
    let fx = fixture();
    let w = world(&fx);
    pvp_parties(&w, &PAIR, &B_PAIR);
    setup(&fx, &w);
    let before = w.snapshot();
    let got = try_start_pvp(
        &fx,
        side_a.0,
        side_a.1,
        side_b.0,
        side_b.1,
        format,
        pvp_seed(7),
        T0,
    );
    assert_eq!(got, Err(want.to_string()), "{label}");
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "{label}: a refused start writes nothing"
    );
}

/// Every BT14.1 guard of the start refuses (never clamps) with its client-contract text, before any
/// write: a format outside 1..=3, a monster on both sides (two identities, and Practice), a side with
/// no conscious monster (each side's own message), a challenger or an opponent already in battle.
///
/// WRONG IMPL KILLED: the stub (every case answers "unimplemented"); a format clamped into range; a
/// shared monster accepted (one HP pool on two sides); one message for both unconscious sides; the
/// opponent's busy state unchecked (one identity in two battles); any guard writing before it refuses.
#[test]
fn start_pvp_tactical_refuses_bad_formats_overlaps_unconscious_sides_and_busy_players_bt14_1() {
    let (pa, pb) = (ids(&PAIR), ids(&B_PAIR));
    for format in [0u8, 4] {
        assert_pvp_start_refused(
            &format!("format {format}"),
            (a(), &pa),
            (b(), &pb),
            format,
            "format must be 1..=3",
            |_, _| {},
        );
    }
    assert_pvp_start_refused(
        "a monster on both sides (two players)",
        (a(), &[11, 12]),
        (b(), &[12, 21]),
        2,
        "a monster cannot be on both sides",
        |_, _| {},
    );
    assert_pvp_start_refused(
        "a monster on both sides (practice)",
        (a(), &[11, 12]),
        (a(), &[12]),
        2,
        "a monster cannot be on both sides",
        |_, _| {},
    );
    assert_pvp_start_refused(
        "the challenger's whole party fainted",
        (a(), &pa),
        (b(), &pb),
        2,
        "challenger party has no conscious monster",
        |_, w| {
            for mid in [11, 12] {
                w.edit_monster(mid, |m| m.current_hp = 0);
            }
        },
    );
    assert_pvp_start_refused(
        "the opponent's whole party fainted",
        (a(), &pa),
        (b(), &pb),
        2,
        "opponent party has no conscious monster",
        |_, w| {
            for mid in [21, 22] {
                w.edit_monster(mid, |m| m.current_hp = 0);
            }
        },
    );
    assert_pvp_start_refused(
        "the challenger is in a wild battle",
        (a(), &pa),
        (b(), &pb),
        2,
        "already in an ongoing battle",
        |fx, _| {
            start(fx, a(), seed_for(1, Some(1)), None, T0 - 10);
        },
    );
    assert_pvp_start_refused(
        "the opponent is in a wild battle",
        (a(), &pa),
        (b(), &pb),
        2,
        "opponent is already in an ongoing battle",
        |fx, _| {
            start(fx, b(), seed_for(1, Some(1)), None, T0 - 10);
        },
    );
}

/// The PvP start refuses a side whose party monster is escrowed in an ACTIVE trade offer — on
/// EITHER side, whichever chain the offer sits in (the owner as initiator offering it, or as
/// counterparty asked for it) — with the escrow guard's text and nothing written. The offers name a
/// third player so neither battle side's other monsters are involved.
///
/// Replaces the four 1v1 rows of `trading_tests::nh_escrowed_monster_is_refused_by_every_guarded_reducer`
/// (`start_battle` party / opponent side, `start_pvp_battle`, `begin_encounter`) deleted by bt-17;
/// the wild start's own arm is `start_refuses_bad_packs_busy_or_unfit_parties_and_writes_nothing_bt8_2`
/// ("party monster in a trade").
///
/// kills: the `reject_if_monster_in_trade` call in `load_side_party` dropped (all four arms); the
/// opponent side's loader skipping the guard (the two opponent arms); a guard that reads only the
/// initiator chain (the two counterparty arms); a guard run after the first write (the snapshot);
/// a guard on the LAST party id only (the two trio arms escrow the first); a refusal on ANY active
/// offer of the owner (the control: offers escrowing only boxed, non-party monsters must admit).
#[test]
fn pvp_start_refuses_either_sides_party_monster_in_an_active_trade_escrow_bt17_2() {
    let (pa, pb) = (ids(&PAIR), ids(&B_PAIR));
    let in_trade = "monster is in an active trade";
    assert_pvp_start_refused(
        "the challenger offers its party monster 12",
        (a(), &pa),
        (b(), &pb),
        2,
        in_trade,
        |_, w| {
            w.offers.seed(&offer(1, a(), c(), vec![12]));
        },
    );
    assert_pvp_start_refused(
        "the challenger's party monster 12 is asked for",
        (a(), &pa),
        (b(), &pb),
        2,
        in_trade,
        |_, w| {
            w.offers.seed(&TradeOffer {
                counterparty_monster_ids: vec![12],
                ..offer(1, c(), a(), Vec::new())
            });
        },
    );
    assert_pvp_start_refused(
        "the opponent offers its party monster 22",
        (a(), &pa),
        (b(), &pb),
        2,
        in_trade,
        |_, w| {
            w.offers.seed(&offer(1, b(), c(), vec![22]));
        },
    );
    assert_pvp_start_refused(
        "the opponent's party monster 22 is asked for",
        (a(), &pa),
        (b(), &pb),
        2,
        in_trade,
        |_, w| {
            w.offers.seed(&TradeOffer {
                counterparty_monster_ids: vec![22],
                ..offer(1, c(), b(), Vec::new())
            });
        },
    );
    // Trios, the FIRST monster of each side escrowed: a guard on the last id alone admits these.
    for (label, escrow) in [
        (
            "the challenger's first trio monster 11",
            offer(1, a(), c(), vec![11]),
        ),
        (
            "the opponent's first trio monster 21",
            offer(1, b(), c(), vec![21]),
        ),
    ] {
        let fx = fixture();
        let w = world(&fx);
        pvp_parties(&w, &A_TRIO, &B_TRIO);
        w.offers.seed(&escrow);
        let before = w.snapshot();
        let got = try_start_pvp(
            &fx,
            a(),
            &ids(&A_TRIO),
            b(),
            &ids(&B_TRIO),
            3,
            pvp_seed(7),
            T0,
        );
        assert_eq!(got, Err(in_trade.to_string()), "{label}");
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "{label}: nothing written"
        );
    }
    // Control: each side holds an active offer escrowing a NON-party (boxed) monster of its own,
    // so the guard must look at the PARTY ids — the start proceeds.
    let fx = fixture();
    let w = world(&fx);
    pvp_parties(&w, &PAIR, &B_PAIR);
    w.seed_monster(&party_monster(a(), (19, 1, crate::PARTY_SLOT_NONE, 160)));
    w.seed_monster(&party_monster(b(), (29, 1, crate::PARTY_SLOT_NONE, 140)));
    w.offers.seed(&offer(1, a(), c(), vec![19]));
    w.offers.seed(&offer(2, b(), c(), vec![29]));
    let got = try_start_pvp(&fx, a(), &pa, b(), &pb, 2, pvp_seed(7), T0);
    assert!(
        got.is_ok(),
        "an offer escrowing only a non-party monster must not block the start, got {got:?}"
    );
}

/// "Accepting SHALL require at least 1 conscious monster": a side with ONE conscious member (its
/// partner fainted) starts, and then deploys exactly that one (all it has, the format being 2).
///
/// WRONG IMPL KILLED: the stub; a start that demands `format` conscious monsters per side; a deploy
/// count of `format` regardless of the side's conscious members ("deploy exactly 2" for a side that
/// has one).
#[test]
fn start_pvp_tactical_accepts_a_side_with_one_conscious_monster_which_then_deploys_alone_bt14_1() {
    let fx = fixture();
    let w = world(&fx);
    pvp_parties(&w, &PAIR, &B_PAIR);
    w.edit_monster(12, |m| m.current_hp = 0);
    let id = start_pvp(
        &fx,
        a(),
        &ids(&PAIR),
        b(),
        &ids(&B_PAIR),
        2,
        pvp_seed(7),
        T0,
    );
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.format, t.phase),
        (BattleKind::Pvp, 2, Phase::Deploying),
        "one conscious monster is enough to start"
    );
    deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0)])
        .expect("a side with one conscious monster deploys exactly that one");
    let rows = w.sorted_deploys_of(id);
    assert_eq!(
        (rows[0].side, rows[0].picks.clone(), rows[0].locked),
        (SideRow::A, vec![pick(11, 0)], true),
        "A's staging row holds its one pick, locked"
    );
}

/// `deploy_units` in a PvP battle refuses any pick count but `pvp_deploy_count(format, conscious of
/// the SENDER's side)`, writing nothing: format 2 with 3 conscious is exactly 2 (1 and 3 refused);
/// format 3 with 2 conscious (+1 fainted) is exactly 2 ("all it has if fewer"); and side B is counted
/// on B's OWN conscious members, not A's.
///
/// WRONG IMPL KILLED: the API freeze (the wild path materialises any 1..=3 picks at once); a count
/// of `format` alone (format 3 with 2 conscious demands 3: an unreachable deploy); the conscious count
/// of the wrong side (B with 2 told to deploy A's 3); a clamped / trimmed pick list (reject, never
/// clamp); a refusal that writes the staging row anyway.
#[test]
fn pvp_deploy_units_refuses_any_pick_count_but_the_format_or_every_conscious_member_bt14_1() {
    // Format 2, A has three conscious.
    {
        let fx = fixture();
        let w = world(&fx);
        let id = deploying_pvp(&fx, &w, &A_TRIO, &B_TRIO, 2);
        let before = w.snapshot();
        for picks in [
            vec![pick(11, 0)],
            vec![pick(11, 0), pick(12, 1), pick(13, 2)],
        ] {
            let n = picks.len();
            assert_eq!(
                deploy(&fx, a(), T0 + 1_000, id, picks),
                Err("deploy exactly 2 monsters".to_string()),
                "format 2, three conscious: {n} picks refused"
            );
            assert_eq!(
                changed(&before, &w.snapshot()),
                none(),
                "{n} picks: nothing written"
            );
        }
        deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0), pick(12, 1)])
            .expect("format 2: exactly two picks deploy");
    }
    // Format 3, A has two conscious and a fainted third.
    {
        let fx = fixture();
        let w = world(&fx);
        pvp_parties(&w, &A_TRIO, &B_TRIO);
        w.edit_monster(13, |m| m.current_hp = 0);
        let id = start_pvp(
            &fx,
            a(),
            &ids(&A_TRIO),
            b(),
            &ids(&B_TRIO),
            3,
            pvp_seed(7),
            T0,
        );
        let before = w.snapshot();
        assert_eq!(
            deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0)]),
            Err("deploy exactly 2 monsters".to_string()),
            "format 3, two conscious: one pick refused"
        );
        assert_eq!(changed(&before, &w.snapshot()), none());
        deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0), pick(12, 1)])
            .expect("format 3 with two conscious: all it has (two) deploys");
    }
    // Format 3, A has three, B has two: B is counted on its own side.
    {
        let fx = fixture();
        let w = world(&fx);
        let id = deploying_pvp(&fx, &w, &A_TRIO, &B_PAIR, 3);
        let before = w.snapshot();
        assert_eq!(
            deploy(&fx, b(), T0 + 1_000, id, vec![pick(21, 0)]),
            Err("deploy exactly 2 monsters".to_string()),
            "B's count is B's own two conscious, not A's three"
        );
        assert_eq!(changed(&before, &w.snapshot()), none());
        deploy(&fx, b(), T0 + 1_000, id, vec![pick(21, 0), pick(22, 1)])
            .expect("B deploys its two");
        assert!(
            w.units_of(id).is_empty(),
            "A has not locked: nothing is revealed yet"
        );
    }
}

// ---------------------------------------------------------------------------
// BT14.2 — start → Deploying, secret staging, reveal-by-copy, the 45 s clock, the dev gate
// ---------------------------------------------------------------------------

/// `pvp_map_id` picks from the `pvp: true` maps IN THE ORDER GIVEN (content order), at
/// `splitmix64(seed ^ PVP_MAP_SALT) % n`, reaching every PvP map; no PvP map is `None`.
///
/// WRONG IMPL KILLED: the stub (`None`); a wild-pool map; the raw seed or the battle-seed salt; a
/// sorted or reversed pool; a pool that also counts non-PvP maps.
#[test]
fn pvp_map_id_picks_the_pvp_maps_in_content_order_by_the_salted_seed_bt14_2() {
    let maps = load_battle_maps().expect("battle map content loads");
    assert_eq!(
        pvp_pool(),
        vec![7, 8],
        "PRECONDITION: content ships two PvP maps, 7 then 8"
    );
    let mut seen: Vec<u32> = Vec::new();
    for seed in 0..256u64 {
        let got = super::pvp_map_id(&maps, seed);
        assert_eq!(got, Some(pvp_map_for(seed)), "seed {seed}");
        if let Some(id) = got {
            if !seen.contains(&id) {
                seen.push(id);
            }
        }
    }
    seen.sort_unstable();
    assert_eq!(seen, vec![7, 8], "every PvP map is reachable");
    let mut reversed = maps.clone();
    reversed.reverse();
    let flipped: Vec<u32> = reversed.iter().filter(|m| m.pvp).map(|m| m.id).collect();
    for seed in 0..64u64 {
        let i = usize::try_from(splitmix64(seed ^ super::PVP_MAP_SALT) % 2).expect("an index");
        assert_eq!(
            super::pvp_map_id(&reversed, seed),
            Some(flipped[i]),
            "seed {seed}: the pool is taken in the order given"
        );
    }
    let wild_only: Vec<game_core::tactics::BattleMapEntry> =
        maps.iter().filter(|m| !m.pvp).cloned().collect();
    assert_eq!(super::pvp_map_id(&wild_only, 5), None, "no PvP map: None");
    assert_eq!(super::pvp_map_id(&[], 5), None, "no map at all: None");
}

/// A PvP start writes exactly the plan's rows and nothing that reveals a side: ONE anchor (both
/// identities, both party lists, Ongoing), `battle_tactical` {Pvp, format, the seed's PvP map,
/// Deploying, round 1, NotActive}, `battle_secret` {the salted seed, no draw}, TWO clock rows (A =
/// challenger, B = opponent, both on the 45 s deploy deadline, no window), TWO owner-only staging
/// rows (empty, unlocked), ONE deploy window row at `now + 45 s` — and no unit, no wild unit, no
/// event, no READY row.
///
/// WRONG IMPL KILLED: the stub; a wild start's single clock (B's strikes have nowhere to live); the
/// PvE 300 s window; a deploy deadline on one clock only; staging rows owned by one player (the
/// opponent cannot stage, or reads A's); units written at the start (sides revealed before the
/// lock); the raw seed in `battle_secret`; a map from the wild pool.
#[test]
fn pvp_start_opens_deploying_with_two_clocks_two_staging_rows_and_a_45_second_window_bt14_2() {
    assert_pvp_tuning();
    let fx = fixture();
    let w = world(&fx);
    pvp_parties(&w, &PAIR, &B_PAIR);
    let seed = pvp_seed(7);
    let id = start_pvp(&fx, a(), &[11, 12], b(), &[21, 22], 2, seed, T0);
    let deadline = T0 + PVP_DEPLOY_MS;

    assert_eq!(w.battles.rows().len(), 1, "exactly one anchor");
    let anchor = w.anchor(id).expect("the anchor row");
    assert_eq!(
        (
            anchor.player_identity,
            anchor.opponent_identity,
            anchor.party_monster_ids.clone(),
            anchor.opponent_monster_ids.clone(),
            anchor.state.outcome,
            anchor.created_at_ms
        ),
        (
            a(),
            b(),
            vec![11, 12],
            vec![21, 22],
            BattleOutcome::Ongoing,
            T0
        )
    );
    let team = |t: &[game_core::BattleMonster]| -> Vec<(u32, u16, u16)> {
        t.iter()
            .map(|m| (m.species_id, m.current_hp, m.max_hp))
            .collect()
    };
    assert_eq!(
        team(&anchor.state.side_a.team[..]),
        vec![(1, 300, 300), (3, 300, 300)],
        "side A's team is the challenger's party"
    );
    assert_eq!(
        team(&anchor.state.side_b.team[..]),
        vec![(2, 300, 300), (1, 300, 300)],
        "side B's team is the opponent's party"
    );

    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.format, t.map_id, t.content_version),
        (
            BattleKind::Pvp,
            2,
            pvp_map_for(seed),
            crate::CONTENT_VERSION
        )
    );
    assert_eq!(t.map_id, 7, "PRECONDITION: the seed lands map 7");
    assert_eq!(
        (t.phase, t.round, t.turn_state),
        (Phase::Deploying, 1, TurnState::NotActive)
    );
    let secret = w.secret(id);
    assert_eq!(
        (secret.seed, secret.action_seq),
        (splitmix64(seed ^ BATTLE_SEED_SALT), 0)
    );

    // (side, player, clock_window(..)) — a local alias keeps clippy's type_complexity quiet.
    type ClockSeat = (SideRow, Identity, (u32, Option<i64>, Option<i64>, u8, u8));
    let clocks: Vec<ClockSeat> = w
        .clocks_of(id)
        .iter()
        .map(|c| (c.side, c.player, clock_window(c)))
        .collect();
    assert_eq!(
        clocks,
        vec![
            (SideRow::A, a(), (0, None, Some(deadline), 0, 0)),
            (SideRow::B, b(), (0, None, Some(deadline), 0, 0)),
        ],
        "one clock per side, each on the 45 s deploy deadline, no window open"
    );
    let staging: Vec<(SideRow, Identity, Vec<DeployPick>, bool)> = w
        .sorted_deploys_of(id)
        .iter()
        .map(|d| (d.side, d.owner, d.picks.clone(), d.locked))
        .collect();
    assert_eq!(
        staging,
        vec![
            (SideRow::A, a(), Vec::new(), false),
            (SideRow::B, b(), Vec::new(), false),
        ],
        "one owner-only staging row per side, empty and unlocked"
    );
    let window = w.only_deadline(id);
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (DEPLOY_WINDOW_UNIT, 0, time(deadline)),
        "the 45 s deploy window"
    );
    assert!(
        w.units_of(id).is_empty(),
        "no battle_unit before the reveal"
    );
    assert!(w.wild_units_of(id).is_empty(), "a PvP battle has no wild");
    assert!(w.events_of(id).is_empty(), "the battle has not started");
    assert!(w.queues_of(id).is_empty());
}

/// From Deploying on, the start holds BOTH players: either one is refused as a challenger or as an
/// opponent of a new PvP start (nothing written).
///
/// WRONG IMPL KILLED: the stub; an anchor that names only the challenger (the opponent stays free to
/// enter a second battle); a start that skips the opponent's busy check.
#[test]
fn a_pvp_start_holds_both_players_in_an_ongoing_battle_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    w.join(c(), 3);
    w.seed_party(c(), &[(31, 1, 0, 120)]);
    for who in [a(), b()] {
        assert!(
            crate::guards::is_in_ongoing_battle(&fx.ctx(), who),
            "the Deploying battle {id} holds {who}"
        );
    }
    let before = w.snapshot();
    for (label, ch, cp, op, opp, want) in [
        (
            "A challenges again",
            a(),
            vec![11, 12],
            c(),
            vec![31],
            "already in an ongoing battle",
        ),
        (
            "B is challenged again",
            c(),
            vec![31],
            b(),
            vec![21, 22],
            "opponent is already in an ongoing battle",
        ),
        (
            "B challenges",
            b(),
            vec![21, 22],
            c(),
            vec![31],
            "already in an ongoing battle",
        ),
    ] {
        assert_eq!(
            try_start_pvp(&fx, ch, &cp, op, &opp, 1, pvp_seed(7), T0 + 1_000),
            Err(want.to_string()),
            "{label}"
        );
        assert_eq!(changed(&before, &w.snapshot()), none(), "{label}");
    }
}

/// The same identity twice (disjoint side lists) is a Practice battle under the PvP ruleset: two
/// clock rows and two staging rows that all name the one player, one per side.
///
/// WRONG IMPL KILLED: the stub; `kind = Pvp` for a self-battle (it would rate); one clock or one
/// staging row for the one player (side B has nowhere to stage or strike).
#[test]
fn practice_start_names_one_player_on_both_sides_with_disjoint_lists_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &A_TRIO);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13], 2, pvp_seed(7), T0);
    let anchor = w.anchor(id).expect("anchor");
    assert_eq!(
        (
            anchor.player_identity,
            anchor.opponent_identity,
            anchor.party_monster_ids.clone(),
            anchor.opponent_monster_ids.clone()
        ),
        (a(), a(), vec![11, 12], vec![13])
    );
    assert_eq!(w.tactical(id).kind, BattleKind::Practice);
    let clocks: Vec<(SideRow, Identity)> =
        w.clocks_of(id).iter().map(|c| (c.side, c.player)).collect();
    assert_eq!(clocks, vec![(SideRow::A, a()), (SideRow::B, a())]);
    let staging: Vec<(SideRow, Identity, bool)> = w
        .sorted_deploys_of(id)
        .iter()
        .map(|d| (d.side, d.owner, d.locked))
        .collect();
    assert_eq!(
        staging,
        vec![(SideRow::A, a(), false), (SideRow::B, a(), false)]
    );
}

/// A stranger can neither stage nor read a PvP battle's deploy: `deploy_units` is "not owner" and
/// writes nothing.
///
/// WRONG IMPL KILLED: a participant check that only rejects identities named on no anchor at all;
/// the opponent's row staged by whoever calls.
#[test]
fn pvp_deploy_units_refuses_a_stranger_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    w.join(c(), 3);
    w.seed_party(c(), &[(31, 1, 0, 120), (32, 2, 1, 110)]);
    let before = w.snapshot();
    assert_eq!(
        deploy(&fx, c(), T0 + 1_000, id, vec![pick(31, 0), pick(32, 1)]),
        Err("not owner".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// The FIRST lock stages only the sender's row and reveals nothing: A's row becomes {picks, locked},
/// B's row is byte-identical, no unit exists, the phase is still Deploying, the opponent's
/// owner-only deploy view shows only its own unlocked row, and no participant-visible table is
/// written at all (`writes_to` 0: not even a byte-identical update the opponent would be pinged
/// with). A second lock by A is "already locked" and writes nothing.
///
/// WRONG IMPL KILLED: the API freeze (the wild path materialises A's side at once — a one-sided
/// reveal); a ready flag on `battle_tactical` / the anchor; a staging row readable by the opponent;
/// a re-lock that silently swaps A's picks after seeing nothing (or anything).
#[test]
fn the_first_lock_stages_only_the_senders_row_and_reveals_nothing_to_the_opponent_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    let b_row = w
        .sorted_deploys_of(id)
        .into_iter()
        .find(|d| d.side == SideRow::B)
        .expect("B's staging row");
    let deadlines = row_set(&w.deadlines_of(id));
    fx.reset_writes();
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(12, 0), pick(11, 1)]).expect("A locks");
    for table in [
        "battle",
        "battle_tactical",
        "battle_unit",
        "battle_clock",
        "battle_event",
        "battle_secret",
    ] {
        assert_eq!(
            fx.writes_to(table),
            0,
            "A's lock writes nothing to the participant-visible / secret table {table}"
        );
    }
    let rows = w.sorted_deploys_of(id);
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (
            rows[0].side,
            rows[0].owner,
            rows[0].picks.clone(),
            rows[0].locked
        ),
        (SideRow::A, a(), vec![pick(12, 0), pick(11, 1)], true),
        "A's staging row holds its picks, locked"
    );
    assert_eq!(enc(&rows[1]), enc(&b_row), "B's staging row is untouched");
    assert!(
        w.units_of(id).is_empty(),
        "still no battle_unit: one lock reveals nothing"
    );
    assert_eq!(w.tactical(id).phase, Phase::Deploying);
    assert_eq!(
        row_set(&w.deadlines_of(id)),
        deadlines,
        "the deploy window still runs"
    );
    let b_view: Vec<BattleDeploy> =
        fx.call_view(crate::native_host_tests::VIEW_MY_BATTLE_DEPLOY, b());
    assert_eq!(
        row_set(&b_view),
        row_set(&[b_row]),
        "the opponent's deploy view holds only its own unlocked row"
    );
    let a_view: Vec<BattleDeploy> =
        fx.call_view(crate::native_host_tests::VIEW_MY_BATTLE_DEPLOY, a());
    assert_eq!(row_set(&a_view), row_set(&rows[..1]), "A reads its own row");
    let before = w.snapshot();
    assert_eq!(
        deploy(&fx, a(), T0 + 3_000, id, vec![pick(11, 0), pick(12, 1)]),
        Err("already locked".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// The SECOND lock reveals both sides in that one call: units for both sides exist (A's on
/// `spawn_a[slot]`, B's on `spawn_b[slot]`, each owned by its player, naming its monster, no wild
/// index, no stance, the monster's HP), the staging rows are gone, the phase is Active, the only
/// event is `BattleStarted`, the chain stops at A's fastest unit, the deploy row is replaced by ONE
/// 30 s turn window, and each player's formation is its picks. A later deploy is "battle is not
/// deploying".
///
/// WRONG IMPL KILLED: the freeze; side B copied from a wild pack or not at all; B's units on
/// `spawn_a`, owned by A, or without `monster_id` (no HP write-back); staging rows left behind;
/// two windows armed (the deploy row kept); the PvE window; only A's formation remembered.
#[test]
fn the_second_lock_copies_both_stagings_into_units_and_starts_in_one_call_bt14_2() {
    assert_pvp_tuning();
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("A locks");
    assert!(w.units_of(id).is_empty(), "PRECONDITION: nothing revealed");
    let t = T0 + 4_000;
    deploy(&fx, b(), t, id, vec![pick(22, 0), pick(21, 1)]).expect("B locks: the reveal");

    assert_eq!(
        seats(&w, id, SideRow::A),
        vec![
            want_seat(&w, SideRow::A, a(), 0, 11),
            want_seat(&w, SideRow::A, a(), 1, 12),
        ],
        "A's units, copied from A's staging"
    );
    assert_eq!(
        seats(&w, id, SideRow::B),
        vec![
            want_seat(&w, SideRow::B, b(), 0, 22),
            want_seat(&w, SideRow::B, b(), 1, 21),
        ],
        "B's units, copied from B's staging in the same call"
    );
    assert!(w.deploys_of(id).is_empty(), "the staging rows are consumed");
    let fastest = w.side_units(id, SideRow::A)[0].unit_id;
    let tac = w.tactical(id);
    assert_eq!(
        (tac.phase, tac.turn_state),
        (Phase::Active, TurnState::Waiting(fastest))
    );
    let events: Vec<EventPayload> = w.events_of(id).into_iter().map(|e| e.payload).collect();
    assert!(
        matches!(events.as_slice(), [EventPayload::BattleStarted(s)] if s.round == 1),
        "only BattleStarted precedes A's first window, got {events:?}"
    );
    let open = t + i64::from(BATTLE_START_CAP_MS);
    let window = w.only_deadline(id);
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (fastest, 1, time(open + PVP_WINDOW_MS)),
        "the deploy row is replaced by ONE 30 s turn window"
    );
    assert_eq!(w.remembered(a()), Some(vec![11, 12]));
    assert_eq!(w.remembered(b()), Some(vec![22, 21]));
    let before = w.snapshot();
    assert_eq!(
        deploy(&fx, a(), t + 1_000, id, vec![pick(11, 0), pick(12, 1)]),
        Err("battle is not deploying".to_string())
    );
    assert_eq!(changed(&before, &w.snapshot()), none());
}

/// Deploy expiry with A locked and B not: B is auto-filled from its REMEMBERED formation, then the
/// first conscious members in slot order, capped at the format — and the reveal happens in the fire
/// (Active, both sides on the board, one turn window). It is not a strike.
///
/// WRONG IMPL KILLED: the freeze (a wild-style `Fled` close of a PvP deploy); B's remembered
/// formation ignored (21, 22 instead of 23, 21); the format cap ignored (three B units); A's locked
/// picks replaced by an auto-fill; an expiry booked as an auto-pass strike.
#[test]
fn deploy_expiry_auto_fills_the_unlocked_side_from_its_remembered_formation_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &A_TRIO, &B_TRIO, 2);
    w.formations.seed(&PlayerFormation {
        owner_identity: b(),
        monster_ids: vec![23],
    });
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(12, 0), pick(11, 1)]).expect("A locks");
    let window = w.only_deadline(id);
    let expiry = T0 + PVP_DEPLOY_MS;
    assert_eq!(fire_deadline(&fx, expiry, deadline_args(&window)), Ok(()));
    let a_ids: Vec<Option<u64>> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.monster_id)
        .collect();
    let b_ids: Vec<Option<u64>> = w
        .side_units(id, SideRow::B)
        .iter()
        .map(|u| u.monster_id)
        .collect();
    assert_eq!(a_ids, vec![Some(12), Some(11)], "A's locked picks are kept");
    assert_eq!(
        b_ids,
        vec![Some(23), Some(21)],
        "B: the remembered 23 first, then 21 in slot order, capped at the format (2)"
    );
    assert_eq!(w.tactical(id).phase, Phase::Active, "the fire revealed");
    assert!(w.deploys_of(id).is_empty());
    let windows = deadlines_but(&w, id, window.scheduled_id);
    assert_eq!(windows.len(), 1, "one turn window besides the firing row");
    assert_ne!(windows[0].0, DEPLOY_WINDOW_UNIT);
    let strikes: Vec<u8> = w.clocks_of(id).iter().map(|c| c.autopass_count).collect();
    assert_eq!(strikes, vec![0, 0], "a deploy expiry is not a strike");
}

/// Deploy expiry with NEITHER side locked and no formation remembered: both sides are auto-filled
/// with their first conscious members in slot order (A's fainted 11 skipped), capped at the format.
///
/// WRONG IMPL KILLED: the freeze; an expiry that fills only the challenger; a fainted member
/// deployed; no cap.
#[test]
fn deploy_expiry_with_neither_side_locked_auto_fills_both_in_slot_order_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    pvp_parties(&w, &A_TRIO, &B_TRIO);
    w.edit_monster(11, |m| m.current_hp = 0);
    let id = start_pvp(
        &fx,
        a(),
        &ids(&A_TRIO),
        b(),
        &ids(&B_TRIO),
        2,
        pvp_seed(7),
        T0,
    );
    let window = w.only_deadline(id);
    assert_eq!(
        fire_deadline(&fx, T0 + PVP_DEPLOY_MS, deadline_args(&window)),
        Ok(())
    );
    let placed = |side: SideRow| -> Vec<(u8, Option<u64>)> {
        w.side_units(id, side)
            .iter()
            .map(|u| (u.slot, u.monster_id))
            .collect()
    };
    assert_eq!(placed(SideRow::A), vec![(0, Some(12)), (1, Some(13))]);
    assert_eq!(placed(SideRow::B), vec![(0, Some(21)), (1, Some(22))]);
    assert_eq!(w.tactical(id).phase, Phase::Active);
}

/// A premature deploy fire (the runtime fired early) only re-arms the same window at the clock's
/// deadline; nothing else moves.
///
/// WRONG IMPL KILLED: a premature fire that auto-fills or closes the deploy; a re-arm at `now`.
#[test]
fn a_premature_pvp_deploy_fire_only_rearms_the_window_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_PAIR, 2);
    let window = w.only_deadline(id);
    let before = w.snapshot();
    assert_eq!(
        fire_deadline(&fx, T0 + 1_000, deadline_args(&window)),
        Ok(())
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec!["tactical_deadline_sched"],
        "a premature fire only re-arms"
    );
    assert_eq!(
        deadlines_but(&w, id, window.scheduled_id),
        vec![(DEPLOY_WINDOW_UNIT, 0, time(T0 + PVP_DEPLOY_MS))],
        "one new row, same pin, at the 45 s deadline"
    );
}

/// Deploy expiry where a side has NO eligible monster left (B's only one fainted after the start)
/// cancels the battle: anchor `Fled`, phase Finished, no unit, no staging row, no rating, the GC armed.
///
/// WRONG IMPL KILLED: the freeze's wild close is right on the anchor but this pins it for PvP too
/// and adds: a materialise with an empty side B (an instant SideAWins rated against a player who
/// could not deploy); a rating on a cancel.
#[test]
fn deploy_expiry_with_a_side_left_without_a_conscious_monster_cancels_unrated_bt14_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR[..1], &B_PAIR[..1], 1);
    w.edit_monster(21, |m| m.current_hp = 0);
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0)]).expect("A locks");
    let window = w.only_deadline(id);
    let expiry = T0 + PVP_DEPLOY_MS;
    assert_eq!(fire_deadline(&fx, expiry, deadline_args(&window)), Ok(()));
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::Fled
    );
    assert_eq!(w.tactical(id).phase, Phase::Finished);
    assert!(w.units_of(id).is_empty(), "nothing was revealed");
    assert!(w.deploys_of(id).is_empty());
    assert!(w.profiles.rows().is_empty(), "a cancel rates nobody");
    let gcs: Vec<ScheduleAt> = w.gcs_of(id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(expiry + GC_DELAY_MS)]);
    for who in [a(), b()] {
        assert!(!crate::guards::is_in_ongoing_battle(&fx.ctx(), who));
    }
}

// bt-16 (BT16.1): `dev_start_tactical_pvp_lets_a_player_start_only_its_own_practice_bt14_2` and
// `dev_start_tactical_pvp_lets_the_module_owner_pair_two_players_bt14_2` were deleted with their
// subject — the `dev_start_tactical_pvp` reducer is deleted by BT16.1, so no reducer accepts a
// caller-named pair any more. Surviving checks: `nh_accept_challenge_is_target_only_and_opens_the_battle`
// (now `nh_accept_challenge_is_target_only_and_opens_a_tactical_pvp_battle_bt16_1`, pvp_tests.rs: the
// target consents by accepting), the `EXPECTED_GATED` census (privacy_enforcement_tests.rs),
// `start_pvp_tactical_refuses_bad_formats_overlaps_unconscious_sides_and_busy_players_bt14_1` and
// `start_pvp_tactical_accepts_a_side_with_one_conscious_monster_which_then_deploys_alone_bt14_1`.

// ---------------------------------------------------------------------------
// BT14.3 — the PvP clock: 30 s windows, <= 3 per unit-turn, AutoPass strikes, the 4th forfeits
// ---------------------------------------------------------------------------

/// After the reveal the waiting unit's SIDE clock holds window 1 with a 30 s budget (opened after
/// the BattleStarted pad), and the other side's clock holds no window (and no stale deploy
/// deadline).
///
/// WRONG IMPL KILLED: the PvE 300 s budget; the window booked on the wrong side's clock; the deploy
/// deadline left on B's clock (B's client counts down a window that does not exist).
#[test]
fn the_reveal_opens_a_30_second_window_on_the_waiting_side_only_bt14_3() {
    assert_pvp_tuning();
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let open = live.revealed_at + i64::from(BATTLE_START_CAP_MS);
    assert_eq!(
        clock_window(&w.clock_of(live.id, SideRow::A)),
        (1, Some(open), Some(open + PVP_WINDOW_MS), 1, 0),
        "A's first window: 30 s from its open"
    );
    let b_clock = w.clock_of(live.id, SideRow::B);
    assert_eq!(
        (b_clock.window_open_ms, b_clock.deadline_ms),
        (None, None),
        "B's clock holds no window"
    );
    let window = w.only_deadline(live.id);
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (live.a[0], 1, time(open + PVP_WINDOW_MS))
    );
}

/// Every accepted live submit that leaves AP re-arms a FRESH full 30 s window (seq 2, then 3; one
/// deadline row each time), and a unit-turn never opens a 4th: with 2 AP left after the third
/// window the next action ends the turn and the next unit's turn starts its own count. (At the
/// design's numbers a 4th window is structurally unreachable — every window after the first needs
/// >= 2 AP and every live submit that keeps the turn spends >= 2 of 6.)
///
/// WRONG IMPL KILLED: a window that keeps its old deadline (no reset on submit); the PvE budget on a
/// re-arm; two deadline rows; a per-unit-turn count that is never reset for the next unit.
#[test]
fn accepted_live_pvp_submits_rearm_fresh_30_second_windows_at_most_three_per_unit_turn_bt14_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let u = live.a[0];
    seat_in_clear_lane(&w, live.id, u, live.b[0]);
    let t1 = T0 + 10_000;
    let u_row = w.unit(u);
    submit(&fx, a(), t1, live.id, u, vec![light(&u_row, live.b[0])])
        .expect("a live Light the unit can afford");
    let c = w.clock_of(live.id, SideRow::A);
    let (open, deadline) = (
        c.window_open_ms.expect("a fresh window"),
        c.deadline_ms.expect("its deadline"),
    );
    assert_eq!((c.window_seq, c.windows_this_unit_turn), (2, 2));
    assert_eq!(deadline - open, PVP_WINDOW_MS, "a FRESH full 30 s window");
    assert!((0..=5_000).contains(&(open - t1)), "the pad is capped");
    let window = w.only_deadline(live.id);
    assert_eq!(
        (window.unit_id, window.window_seq, window.scheduled_at),
        (u, 2, time(deadline))
    );

    let (x, y) = plain_step(&w, live.id, u);
    let t2 = T0 + 15_000;
    submit(&fx, a(), t2, live.id, u, vec![step(x, y)]).expect("a one-stride Move: 2 AP left");
    let c = w.clock_of(live.id, SideRow::A);
    let (open, deadline) = (
        c.window_open_ms.expect("a fresh window"),
        c.deadline_ms.expect("its deadline"),
    );
    assert_eq!(
        (c.window_seq, c.windows_this_unit_turn),
        (3, 3),
        "the third window of the unit-turn"
    );
    assert_eq!(deadline - open, PVP_WINDOW_MS);
    let window = w.only_deadline(live.id);
    assert_eq!((window.unit_id, window.window_seq), (u, 3));
    assert_eq!(
        w.unit(u).ap,
        2,
        "PRECONDITION: 2 AP left after Light + Move"
    );

    let t3 = T0 + 20_000;
    submit(&fx, a(), t3, live.id, u, vec![QueuedAction::EndTurn]).expect("the turn ends");
    assert!(w
        .events_of(live.id)
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::TurnEnded(x) if x.unit == u)));
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.a[1]),
        "the next unit waits"
    );
    let c = w.clock_of(live.id, SideRow::A);
    assert_eq!(
        (c.window_seq, c.windows_this_unit_turn),
        (4, 1),
        "the next unit-turn counts its own windows from 1"
    );
}

/// A window expiry under the PvP ruleset is an `AutoPass` (strike 1) that ends the turn uncommitted
/// WITHOUT Guard, books the strike on the OWNER's clock row — which BOTH participants read through
/// `my_battle_clock` — and opens the next unit's window (no flee).
///
/// WRONG IMPL KILLED: the wild AutoFlee on a PvP battle; a Guard granted on an auto-pass; the strike
/// on the other side's clock; a clock view filtered to the caller's own side (the deterrent is
/// that both see both counts).
#[test]
fn a_pvp_window_expiry_auto_passes_without_guard_and_books_a_strike_both_players_see_bt14_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let window = w.only_deadline(live.id);
    let deadline = w
        .clock_of(live.id, SideRow::A)
        .deadline_ms
        .expect("A's window is open");
    let last = w.events_of(live.id).last().map_or(0, |e| e.seq);
    assert_eq!(fire_deadline(&fx, deadline, deadline_args(&window)), Ok(()));
    let fresh: Vec<EventPayload> = w
        .events_of(live.id)
        .into_iter()
        .filter(|e| e.seq > last)
        .map(|e| e.payload)
        .collect();
    assert!(
        matches!(
            fresh.as_slice(),
            [
                EventPayload::AutoPass(p),
                EventPayload::TurnEnded(t),
                ..
            ] if p.unit == live.a[0] && p.strike == 1
                && t.unit == live.a[0] && !t.guard && !t.committed
        ),
        "AutoPass{{strike 1}} then TurnEnded{{guard false, uncommitted}}, got {fresh:?}"
    );
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::Ongoing,
        "an auto-pass is no flee"
    );
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.a[1])
    );
    let a_clock = w.clock_of(live.id, SideRow::A);
    assert_eq!(
        clock_window(&a_clock),
        (2, Some(deadline), Some(deadline + PVP_WINDOW_MS), 1, 1),
        "the strike is A's; the next unit's 30 s window opens at once (nothing to animate)"
    );
    assert_eq!(w.clock_of(live.id, SideRow::B).autopass_count, 0);
    assert_eq!(
        deadlines_but(&w, live.id, window.scheduled_id),
        vec![(live.a[1], 2, time(deadline + PVP_WINDOW_MS))]
    );
    for who in [a(), b()] {
        let seen: Vec<BattleClock> =
            fx.call_view(crate::native_host_tests::VIEW_MY_BATTLE_CLOCK, who);
        assert_eq!(
            row_set(&seen),
            row_set(&w.clocks_of(live.id)),
            "{who} reads both clocks, strikes included"
        );
    }
}

/// The strike count never resets: A's first unit and its second unit each auto-pass in round 1, B
/// plays its turns, the boundary runs round 2, and A's first unit auto-passes again — A's clock
/// reads 3 (strikes 1, 2, 3 in order), B's 0, and the battle goes on (the 4th would forfeit).
///
/// WRONG IMPL KILLED: a per-unit or per-round count; a count reset by `begin_unit_turn`; strikes
/// booked on the side whose clock happens to be loaded first.
#[test]
fn pvp_strikes_accumulate_across_units_and_rounds_and_never_reset_bt14_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let expire_waiting = || {
        let row = w.only_deadline(live.id);
        let deadline = w
            .clock_of(live.id, SideRow::A)
            .deadline_ms
            .expect("an A window is open");
        assert_eq!(fire_deadline(&fx, deadline, deadline_args(&row)), Ok(()));
        // The runtime deletes the fired row itself.
        assert_eq!(w.deadlines.remove(row.scheduled_id), 1);
        deadline
    };
    let d1 = expire_waiting();
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.a[1])
    );
    let d2 = expire_waiting();
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.b[0]),
        "B's turn"
    );
    assert!(d2 > d1);
    for &unit in &live.b {
        submit(
            &fx,
            b(),
            d2 + 1_000,
            live.id,
            unit,
            vec![QueuedAction::EndTurn],
        )
        .expect("B ends its turns live");
    }
    let t = w.tactical(live.id);
    assert_eq!(
        (t.turn_state, t.round),
        (TurnState::Advancing, 2),
        "round 1 is over"
    );
    let adv = w.advances_of(live.id);
    assert_eq!(adv.len(), 1);
    fire_advance(&fx, d2 + 2_000, advance_args(&adv[0])).expect("round 2 starts");
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.a[0])
    );
    expire_waiting();
    let strikes: Vec<(u32, u8)> = w
        .events_of(live.id)
        .iter()
        .filter_map(|e| match &e.payload {
            EventPayload::AutoPass(p) => Some((p.unit, p.strike)),
            _ => None,
        })
        .collect();
    assert_eq!(
        strikes,
        vec![(live.a[0], 1), (live.a[1], 2), (live.a[0], 3)],
        "one count per PLAYER for the whole match"
    );
    assert_eq!(
        (
            w.clock_of(live.id, SideRow::A).autopass_count,
            w.clock_of(live.id, SideRow::B).autopass_count
        ),
        (3, 0)
    );
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::Ongoing,
        "three strikes do not forfeit"
    );
}

/// The 4th auto-pass of the match forfeits: with three strikes on A's clock, A's next expiry ends
/// the battle `BattleEnd{SideBWins, Forfeit}` through the funnel — anchor `SideBWins`, phase
/// Finished, A's READY row voided (never executed) and deleted, every deadline row but the firing
/// one swept, one GC row, B rated up and A down exactly once.
///
/// WRONG IMPL KILLED: a 5th-strike forfeit (`>` for `>=`); the forfeit mapped to the striker's side;
/// a terminal PvP anchor that is never rated (the funnel skipped) or rated twice; READY rows
/// executed at the end.
#[test]
fn the_fourth_auto_pass_forfeits_the_player_through_the_funnel_bt14_3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    submit(
        &fx,
        a(),
        T0 + 8_000,
        live.id,
        live.a[1],
        vec![QueuedAction::EndTurn],
    )
    .expect("A pre-queues its second unit");
    w.edit_clock_of(live.id, SideRow::A, |c| c.autopass_count = 3);
    let window = w.only_deadline(live.id);
    let deadline = w
        .clock_of(live.id, SideRow::A)
        .deadline_ms
        .expect("A's window is open");
    assert_eq!(fire_deadline(&fx, deadline, deadline_args(&window)), Ok(()));
    let events = w.events_of(live.id);
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        EventPayload::AutoPass(p) if p.unit == live.a[0] && p.strike == 4
    )));
    assert!(events.iter().any(|e| matches!(
        &e.payload,
        EventPayload::BattleEnd(x) if x.outcome == BattleOutcome::SideBWins && x.how == EndHow::Forfeit
    )));
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::SideBWins
    );
    assert_eq!(w.tactical(live.id).phase, Phase::Finished);
    assert!(w.queues_of(live.id).is_empty(), "the READY row is deleted");
    assert!(events
        .iter()
        .any(|e| matches!(&e.payload, EventPayload::QueueVoided(v) if v.unit == live.a[1])));
    assert!(
        !events.iter().any(|e| matches!(
            &e.payload,
            EventPayload::TurnEnded(t) if t.unit == live.a[1]
        )),
        "the voided plan never ran"
    );
    assert!(deadlines_but(&w, live.id, window.scheduled_id).is_empty());
    let gcs: Vec<ScheduleAt> = w.gcs_of(live.id).iter().map(|r| r.scheduled_at).collect();
    assert_eq!(gcs, vec![time(deadline + GC_DELAY_MS)]);
    let (rw, rl) =
        game_core::compute_rating_update(game_core::INITIAL_RATING, game_core::INITIAL_RATING);
    assert_eq!(w.profile(b()), Some((rw, 1, 0)), "B rated up once");
    assert_eq!(w.profile(a()), Some((rl, 0, 1)), "A rated down once");
}

// ---------------------------------------------------------------------------
// BT14.4 — secrecy: no ready flag, events only at execution, the opponent receives nothing
// ---------------------------------------------------------------------------
//
// ACCEPTED REVEALS (REV 2 H — named here so they are not mistaken for false greens): (a)
// `QueueVoided{unit}` after a KO, a turn-skip or the battle end discloses that a plan existed;
// (b) a submit landing after its deadline but before the fire commits is accepted. Not a reveal:
// a PvP battle that is Deploying, or that closes while Deploying, reaches each participant
// through `my_battle` with the other side's team and monster-id list empty (the stored anchor
// keeps both).

/// Every battle view `who` subscribes to, as one byte set per view.
fn views_of(fx: &Fixture, who: Identity) -> Vec<(&'static str, Vec<Vec<u8>>)> {
    use crate::native_host_tests::{
        VIEW_MY_BATTLE, VIEW_MY_BATTLE_CLOCK, VIEW_MY_BATTLE_DEPLOY, VIEW_MY_BATTLE_EVENTS,
        VIEW_MY_BATTLE_QUEUE, VIEW_MY_BATTLE_UNITS, VIEW_MY_TACTICAL_BATTLE,
    };
    vec![
        (
            "my_battle",
            row_set(&fx.call_view::<Battle>(VIEW_MY_BATTLE, who)),
        ),
        (
            "my_tactical_battle",
            row_set(&fx.call_view::<BattleTactical>(VIEW_MY_TACTICAL_BATTLE, who)),
        ),
        (
            "my_battle_units",
            row_set(&fx.call_view::<BattleUnit>(VIEW_MY_BATTLE_UNITS, who)),
        ),
        (
            "my_battle_events",
            row_set(&fx.call_view::<BattleEvent>(VIEW_MY_BATTLE_EVENTS, who)),
        ),
        (
            "my_battle_clock",
            row_set(&fx.call_view::<BattleClock>(VIEW_MY_BATTLE_CLOCK, who)),
        ),
        (
            "my_battle_queue",
            row_set(&fx.call_view::<BattleQueue>(VIEW_MY_BATTLE_QUEUE, who)),
        ),
        (
            "my_battle_deploy",
            row_set(&fx.call_view::<BattleDeploy>(VIEW_MY_BATTLE_DEPLOY, who)),
        ),
    ]
}

/// Every battle view the opponent (B) subscribes to, as one byte set per view.
fn opponent_views(fx: &Fixture) -> Vec<(&'static str, Vec<Vec<u8>>)> {
    views_of(fx, b())
}

/// Does `hay` contain `needle` as a contiguous byte run?
fn contains_bytes(hay: &[u8], needle: &[u8]) -> bool {
    needle.is_empty() || hay.windows(needle.len()).any(|w| w == needle)
}

/// The two-identity proof: A's pre-queue for a unit that is NOT waiting, its re-submit (a different
/// plan) and its cancel each reach the opponent as NOTHING — every view B subscribes to is
/// byte-identical before and after, B's queue view stays empty while A's shows the row, and no
/// participant-visible or secret table is written at all (`writes_to` 0; the owner-only queue row is
/// the only write). After the reveal no staging row exists for anyone, and no byte run of the
/// battle seed appears in any row the opponent can read.
///
/// WRONG IMPL KILLED: a ready flag on `battle_unit` / `battle_tactical`; `store` re-writing
/// unchanged rows on a pre-queue (REV 2 G: an unchanged update is a subscription ping that times
/// the opponent's planning); a queue view that leaks another owner's rows; a seed in a public row.
#[test]
fn a_prequeue_resubmit_and_cancel_reach_the_opponent_as_nothing_at_all_bt14_4() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let quiet = [
        "battle",
        "battle_tactical",
        "battle_unit",
        "battle_secret",
        "battle_clock",
        "battle_event",
        "battle_deploy",
    ];
    let views = opponent_views(&fx);
    let unit = live.a[1];
    let u_row = w.unit(unit);
    let plans: [(&str, Vec<QueuedAction>); 2] = [
        ("pre-queue", vec![QueuedAction::EndTurn]),
        ("re-submit", vec![light(&u_row, live.b[0])]),
    ];
    for (i, (label, plan)) in plans.into_iter().enumerate() {
        fx.reset_writes();
        submit(
            &fx,
            a(),
            T0 + 8_000 + 1_000 * i64::try_from(i).expect("small"),
            live.id,
            unit,
            plan,
        )
        .unwrap_or_else(|e| panic!("{label} accepted, got {e}"));
        for table in quiet {
            assert_eq!(fx.writes_to(table), 0, "{label}: {table} is not written");
        }
        assert!(
            fx.writes_to("battle_queue") > 0,
            "{label}: non-vacuous: the owner-only READY row was written"
        );
        assert_eq!(
            opponent_views(&fx),
            views,
            "{label}: every view the opponent reads is byte-identical"
        );
        let mine: Vec<BattleQueue> =
            fx.call_view(crate::native_host_tests::VIEW_MY_BATTLE_QUEUE, a());
        assert_eq!(
            mine.iter()
                .map(|q| (q.unit_id, q.owner))
                .collect::<Vec<_>>(),
            vec![(unit, a())],
            "{label}: A reads its own READY row"
        );
    }
    fx.reset_writes();
    cancel(&fx, a(), T0 + 11_000, live.id, unit).expect("A cancels");
    for table in quiet {
        assert_eq!(fx.writes_to(table), 0, "cancel: {table} is not written");
    }
    assert!(w.queues_of(live.id).is_empty(), "the READY row is gone");
    assert_eq!(opponent_views(&fx), views, "cancel: nothing reaches B");

    let seed = w.secret(live.id).seed.to_le_bytes();
    for (view, rows) in opponent_views(&fx) {
        assert!(
            !rows.iter().any(|r| contains_bytes(r, &seed)),
            "no row of {view} carries the battle seed"
        );
    }
    for (name, rows) in opponent_views(&fx) {
        if name == "my_battle_deploy" {
            assert!(
                rows.is_empty(),
                "after the reveal no staging row is left for B"
            );
        }
    }
    let a_deploys: Vec<BattleDeploy> =
        fx.call_view(crate::native_host_tests::VIEW_MY_BATTLE_DEPLOY, a());
    assert!(a_deploys.is_empty(), "nor for A");
}

/// `battle_event` rows exist only at execution: a READY plan for A's second unit leaves no
/// `Executed` / `Moved` / `PlanHalted` / `TurnEnded` naming it while it waits, and they appear (to
/// both players) the moment the unit's turn runs it — the READY row consumed.
///
/// WRONG IMPL KILLED: a "planned" event written at submit (an unexecuted entry the opponent receives);
/// a plan that runs at submit time.
#[test]
fn a_queued_plan_reaches_battle_event_only_when_it_executes_bt14_4() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let (u1, u2) = (live.a[0], live.a[1]);
    seat_in_clear_lane(&w, live.id, u2, live.b[0]);
    let u2_row = w.unit(u2);
    submit(
        &fx,
        a(),
        T0 + 8_000,
        live.id,
        u2,
        vec![light(&u2_row, live.b[0])],
    )
    .expect("A pre-queues its second unit's Light");
    let names_u2 = |e: &EventPayload| match e {
        EventPayload::Executed(x) => x.attacker == u2,
        EventPayload::Moved(m) => m.unit == u2,
        EventPayload::PlanHalted(h) => h.unit == u2,
        EventPayload::TurnEnded(t) => t.unit == u2,
        _ => false,
    };
    let b_events = |fx: &Fixture| -> Vec<EventPayload> {
        fx.call_view::<BattleEvent>(crate::native_host_tests::VIEW_MY_BATTLE_EVENTS, b())
            .into_iter()
            .map(|e| e.payload)
            .collect()
    };
    assert!(
        !w.events_of(live.id).iter().any(|e| names_u2(&e.payload)),
        "nothing about the READY plan is in the transcript"
    );
    assert!(!b_events(&fx).iter().any(names_u2));
    submit(
        &fx,
        a(),
        T0 + 9_000,
        live.id,
        u1,
        vec![QueuedAction::EndTurn],
    )
    .expect("the waiting unit ends its turn: the READY plan pops");
    assert!(
        w.events_of(live.id)
            .iter()
            .any(|e| matches!(&e.payload, EventPayload::Executed(x) if x.attacker == u2)),
        "the plan executed and only now is in the transcript"
    );
    assert!(
        b_events(&fx)
            .iter()
            .any(|e| matches!(e, EventPayload::Executed(x) if x.attacker == u2)),
        "the opponent sees it once it ran"
    );
    assert!(w.queues_of(live.id).is_empty(), "the READY row is consumed");
}

/// A's `deploy_units` naming one of B's monsters is refused with the SAME ownership text whether B
/// has already LOCKED that monster or not — the refusal is no oracle on the opponent's secret
/// staging (a refused call rolls back, so a probe would be free) — and writes nothing.
///
/// RED REASON: the GREEN artifact at e2effbb8 answered "monster 21 is staged on the other side" for
/// the locked probe, but "monster 23 not owned by player" for the unlocked one.
///
/// WRONG IMPL KILLED: any cross-side staging check that runs before the ownership check; any error
/// text that depends on the opponent's staging row.
#[test]
fn a_probe_with_the_opponents_locked_monster_gets_the_unowned_refusal_bt14_4() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pvp(&fx, &w, &PAIR, &B_TRIO, 2);
    deploy(&fx, b(), T0 + 1_000, id, vec![pick(21, 0), pick(22, 1)]).expect("B locks 21 and 22");
    let before = w.snapshot();
    let mut errors: Vec<String> = Vec::new();
    for (label, probe) in [("B's LOCKED monster", 21u64), ("B's UNLOCKED monster", 23)] {
        let got = deploy(&fx, a(), T0 + 2_000, id, vec![pick(probe, 0), pick(11, 1)]);
        assert_eq!(
            got,
            Err(format!("monster {probe} not owned by player")),
            "{label}: the plain ownership refusal, whatever the opponent staged"
        );
        if let Err(e) = got {
            errors.push(e);
        }
    }
    assert!(
        errors.iter().all(|e| !e.contains("staged")),
        "no refusal mentions the opponent's staging: {errors:?}"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "neither probe writes anything"
    );
}

// ---------------------------------------------------------------------------
// The PvP anchor while Deploying: each participant's `my_battle` copy carries the other side's team
// empty; the stored row keeps both teams, so every close reads them
// ---------------------------------------------------------------------------
//
// Fixture conventions: A fields `PAIR` (species 1 and 3, level 5) and B fields `HIDE_B_PAIR`
// (species 2 and 10, raised to level 7), so the two sides differ in species, level, stats and
// skills and a side swap is visible. Rows are compared by their BSATN encoding (`enc`, `row_set`).
// The view is called through its shipped entry point (`Fixture::call_view`).

/// Side B's pair for the hiding tests: no species in common with A's `PAIR`.
const HIDE_B_PAIR: [Spec; 2] = [(21, 2, 0, 160), (22, 10, 1, 150)];
/// The level B's pair is raised to (A's monsters stay at the fixture's level 5).
const HIDE_B_LEVEL: u8 = 7;
/// A third player's pair: the opponent of A's earlier battle in the two-row case.
const HIDE_C_PAIR: [Spec; 2] = [(31, 3, 0, 120), (32, 2, 1, 110)];

/// `(species_id, level)` of each member of `side`, in team order.
fn roster(side: &game_core::BattleSide) -> Vec<(u32, u8)> {
    side.team.iter().map(|m| (m.species_id, m.level)).collect()
}

/// A and B joined with the two distinguishable pairs (B's raised to `HIDE_B_LEVEL`).
fn hide_parties(w: &World<'_>) {
    pvp_parties(w, &PAIR, &HIDE_B_PAIR);
    for (mid, ..) in HIDE_B_PAIR {
        w.edit_monster(mid, |m| m.level = HIDE_B_LEVEL);
    }
}

/// A format-2 PvP battle, A (`PAIR`) against B (`HIDE_B_PAIR`), started at `T0`: Deploying.
fn hide_start(fx: &Fixture, w: &World<'_>) -> u64 {
    let id = start_pvp(
        fx,
        a(),
        &ids(&PAIR),
        b(),
        &ids(&HIDE_B_PAIR),
        2,
        pvp_seed(7),
        T0,
    );
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.phase),
        (BattleKind::Pvp, Phase::Deploying),
        "PRECONDITION: a battle between two players opens Deploying as Pvp"
    );
    let stored = w
        .anchor(id)
        .expect("PRECONDITION: the start writes the anchor");
    assert_eq!(
        (roster(&stored.state.side_a), roster(&stored.state.side_b)),
        (
            vec![(1, 5), (3, 5)],
            vec![(2, HIDE_B_LEVEL), (10, HIDE_B_LEVEL)]
        ),
        "PRECONDITION: the stored sides differ in species and level"
    );
    id
}

fn hide_deploying(fx: &Fixture, w: &World<'_>) -> u64 {
    hide_parties(w);
    hide_start(fx, w)
}

/// `side` locks its whole pair in slot order at `now`.
fn hide_lock(fx: &Fixture, id: u64, side: SideRow, now: i64) {
    let (who, specs) = match side {
        SideRow::A => (a(), &PAIR[..]),
        SideRow::B => (b(), &HIDE_B_PAIR[..]),
    };
    deploy(fx, who, now, id, picks_in_order(specs))
        .unwrap_or_else(|e| panic!("side {side:?} locks its pair: {e}"));
}

/// `hide_deploying`, then A and B lock at `T0 + 5_000` (B's lock is the reveal): Active.
fn hide_live(fx: &Fixture, w: &World<'_>) -> u64 {
    let id = hide_deploying(fx, w);
    hide_lock(fx, id, SideRow::A, T0 + 5_000);
    hide_lock(fx, id, SideRow::B, T0 + 5_000);
    assert_eq!(
        w.tactical(id).phase,
        Phase::Active,
        "PRECONDITION: the second lock reveals"
    );
    id
}

/// The side a hidden copy carries in place of the other participant's.
fn empty_side() -> game_core::BattleSide {
    game_core::BattleSide {
        active: 0,
        team: Vec::new(),
    }
}

/// The stored anchor as the participant on side `own` receives it while a PvP battle between two
/// players is Deploying, or once it finished without leaving Deploying: the other side is
/// `empty_side()` and the other side's monster-id list is empty; every other field (the caller's
/// own side and own id list included) is the stored one.
fn hidden_copy(stored: &Battle, own: SideRow) -> Battle {
    let mut row = stored.clone();
    match own {
        SideRow::A => {
            row.state.side_b = empty_side();
            row.opponent_monster_ids = Vec::new();
        }
        SideRow::B => {
            row.state.side_a = empty_side();
            row.party_monster_ids = Vec::new();
        }
    }
    row
}

fn my_battle_rows(fx: &Fixture, who: Identity) -> Vec<Battle> {
    fx.call_view::<Battle>(crate::native_host_tests::VIEW_MY_BATTLE, who)
}

/// Both participants' `my_battle` of the PvP battle `id` (Deploying, or finished while Deploying),
/// whose stored teams have the lengths `teams` (side A, side B): each receives one row, its own
/// side whole as stored, the other side `active 0, team []`, and the rest as `hidden_copy` gives
/// it (the other side's id list empty, every other field as stored).
fn assert_each_reads_the_hidden_copy(
    fx: &Fixture,
    w: &World<'_>,
    id: u64,
    teams: (usize, usize),
    label: &str,
) {
    let stored = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the anchor exists"));
    assert_eq!(
        (
            stored.state.side_a.team.len(),
            stored.state.side_b.team.len()
        ),
        teams,
        "{label}: PRECONDITION: the stored anchor holds both full teams"
    );
    for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
        let rows = my_battle_rows(fx, who);
        assert_eq!(rows.len(), 1, "{label}: side {own:?} receives one row");
        let got = &rows[0];
        let (mine, theirs, stored_mine) = match own {
            SideRow::A => (&got.state.side_a, &got.state.side_b, &stored.state.side_a),
            SideRow::B => (&got.state.side_b, &got.state.side_a, &stored.state.side_b),
        };
        assert_eq!(
            mine, stored_mine,
            "{label}: side {own:?}'s own side arrives whole, as stored"
        );
        // `active: 0` beside the empty team is this plan's choice (the spec asks for an empty
        // team): the stored `active` is the index of the first conscious member, which would tell
        // the viewer that the members before it have fainted.
        assert_eq!(
            theirs,
            &empty_side(),
            "{label}: side {own:?} receives the other side as active 0, team []"
        );
        assert_eq!(
            enc(got),
            enc(&hidden_copy(&stored, own)),
            "{label}: every other field of side {own:?}'s copy is the stored one"
        );
    }
}

/// Each of `readers` receives, through `my_battle`, exactly the stored anchor `id`, once.
fn assert_read_as_stored(fx: &Fixture, w: &World<'_>, id: u64, readers: &[Identity], label: &str) {
    let stored = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the anchor exists"));
    for &who in readers {
        assert_eq!(
            row_set(&my_battle_rows(fx, who)),
            row_set(std::slice::from_ref(&stored)),
            "{label}: {who} receives the anchor exactly once, byte-identical to the stored row"
        );
    }
}

/// The byte runs that name `side`'s monsters: each `BattleMonster`'s encoding (species, affinity,
/// level, HP, stats, skills, status) and its `StatBlock`'s encoding alone (the run a unit row would
/// carry).
fn monster_runs(side: &game_core::BattleSide) -> Vec<Vec<u8>> {
    side.team
        .iter()
        .flat_map(|m| [enc(m), enc(&m.stats)])
        .collect()
}

/// The views `who` reads in which some row contains one of `runs`.
fn views_carrying(fx: &Fixture, who: Identity, runs: &[Vec<u8>]) -> Vec<&'static str> {
    views_of(fx, who)
        .into_iter()
        .filter(|(_, rows)| {
            rows.iter()
                .any(|r| runs.iter().any(|n| contains_bytes(r, n)))
        })
        .map(|(name, _)| name)
        .collect()
}

/// For each of `runs`: does some row of some view `who` reads contain it?
fn runs_found(fx: &Fixture, who: Identity, runs: &[Vec<u8>]) -> Vec<bool> {
    let views = views_of(fx, who);
    runs.iter()
        .map(|n| {
            views
                .iter()
                .any(|(_, rows)| rows.iter().any(|r| contains_bytes(r, n)))
        })
        .collect()
}

/// The runs the participant on side `own` must not receive while Deploying: the other side's.
fn others_runs(anchor: &Battle, own: SideRow) -> Vec<Vec<u8>> {
    match own {
        SideRow::A => monster_runs(&anchor.state.side_b),
        SideRow::B => monster_runs(&anchor.state.side_a),
    }
}

/// The stored anchor of the A-vs-B hiding battle holds both full teams: side A is A's pair and side
/// B is B's pair, member by member as the monster rows give them.
fn assert_stored_teams_whole(w: &World<'_>, id: u64, label: &str) {
    let stored = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the anchor exists"));
    let team = |s: &game_core::BattleSide| -> Vec<(u32, u8, u16, u16)> {
        s.team
            .iter()
            .map(|m| (m.species_id, m.level, m.current_hp, m.max_hp))
            .collect()
    };
    let want = |specs: &[Spec]| -> Vec<(u32, u8, u16, u16)> {
        specs
            .iter()
            .map(|&(mid, ..)| {
                let m = w.monster(mid);
                (m.species_id, m.level, m.current_hp, m.stat_hp)
            })
            .collect()
    };
    assert_eq!(
        (team(&stored.state.side_a), team(&stored.state.side_b)),
        (want(&PAIR), want(&HIDE_B_PAIR)),
        "{label}: the stored anchor holds both full teams"
    );
}

/// A Deploying PvP battle between two players reaches each through `my_battle` as the stored row
/// with the OTHER side's team and id list empty: A's copy has `side_b` and `opponent_monster_ids`
/// empty and `side_a` whole, B's copy the reverse; identities, outcome, turn, weather, the
/// caller's own id list and the creation time as stored.
///
/// RED REASON: `my_battle` returns the stored row, both teams included.
///
/// WRONG IMPL KILLED: the whole row delivered; the caller's OWN side hidden; the same side hidden
/// for both callers; any other field of the copy altered (the caller's own id list dropped, the
/// identities swapped into the caller's perspective).
#[test]
fn a_deploying_pvp_battle_reaches_each_participant_with_the_other_sides_team_empty_lpw29_1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "at the start");
}

/// Every format and party size hides the WHOLE other team from both participants: format 1 with
/// two monsters a side, format 2 with two against three, format 3 with three a side.
///
/// WRONG IMPL KILLED: hiding only from format 2 on (a format-1 battle delivered whole); removing
/// only the first `format` members of the other team (the members beyond the format delivered).
#[test]
fn every_format_and_party_size_hides_the_whole_other_team_from_both_participants_lpw29_1() {
    for (format, a_specs, b_specs) in [
        (1u8, &PAIR[..], &HIDE_B_PAIR[..]),
        (2, &PAIR[..], &B_TRIO[..]),
        (3, &A_TRIO[..], &B_TRIO[..]),
    ] {
        let fx = fixture();
        let w = world(&fx);
        let id = deploying_pvp(&fx, &w, a_specs, b_specs, format);
        assert_eq!(
            w.tactical(id).kind,
            BattleKind::Pvp,
            "PRECONDITION: format {format}: a battle between two players is Pvp"
        );
        let teams = (a_specs.len(), b_specs.len());
        assert_each_reads_the_hidden_copy(
            &fx,
            &w,
            id,
            teams,
            &format!("format {format}, {} against {}", teams.0, teams.1),
        );
    }
}

/// The hidden side is `active 0` even when the stored side's lead is not its first member: both
/// slot-0 monsters are fainted, so each stored side seats its lead at index 1.
///
/// WRONG IMPL KILLED: only `team` emptied and the stored `active` (1) kept on the hidden side.
#[test]
fn the_hidden_side_is_active_zero_when_the_stored_lead_is_not_the_first_member_lpw29_1() {
    let fx = fixture();
    let w = world(&fx);
    hide_parties(&w);
    for mid in [11, 21] {
        w.edit_monster(mid, |m| m.current_hp = 0);
    }
    let id = hide_start(&fx, &w);
    let stored = w.anchor(id).expect("the anchor exists");
    assert_eq!(
        (stored.state.side_a.active, stored.state.side_b.active),
        (1, 1),
        "PRECONDITION: each stored side seats its lead at index 1"
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "fainted slot-0 leads");
}

/// One side's lock reveals nothing of the other through `my_battle`: with A locked and B not, and
/// separately with B locked and A not, each participant still reads the hidden copy.
///
/// WRONG IMPL KILLED: the copy hidden only until the first lock (a hiding rule keyed on "no staging
/// row locked", or on the caller's own lock); a lock that rewrites the anchor with the locker's
/// picks.
#[test]
fn one_sides_lock_leaves_the_other_side_hidden_from_both_participants_lpw29_1() {
    for locker in [SideRow::A, SideRow::B] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        hide_lock(&fx, id, locker, T0 + 2_000);
        assert_eq!(
            w.tactical(id).phase,
            Phase::Deploying,
            "PRECONDITION: one lock reveals nothing"
        );
        assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), &format!("side {locker:?} locked"));
    }
}

/// No battle view a participant reads while Deploying carries the other side's monsters: across
/// `my_battle`, `my_tactical_battle`, `my_battle_units`, `my_battle_events`, `my_battle_clock`,
/// `my_battle_queue` and `my_battle_deploy`, no row contains the byte run of any of the other
/// side's `BattleMonster`s or `StatBlock`s — at the start and after either side's first lock, for
/// both callers. Positive control: once the second lock reveals, the same search finds every one of
/// those runs in what each caller reads.
///
/// RED REASON: today's `my_battle` row carries both teams.
///
/// WRONG IMPL KILLED: the roster moved from `my_battle` into another view (units materialised at
/// the start or at the first lock, a monster column on the tactical or clock row); a search that
/// finds nothing whatever it is given (the positive control).
#[test]
fn no_battle_view_carries_the_other_sides_monsters_until_the_reveal_lpw29_1() {
    for (first, second) in [(SideRow::A, SideRow::B), (SideRow::B, SideRow::A)] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        let stored = w.anchor(id).expect("the anchor exists");
        let check = |stage: &str| {
            for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
                assert_eq!(
                    views_carrying(&fx, who, &others_runs(&stored, own)),
                    none(),
                    "{stage}: no battle view side {own:?} reads carries the other side's monsters"
                );
            }
        };
        check("at the start");
        hide_lock(&fx, id, first, T0 + 2_000);
        check(&format!("side {first:?} locked"));
        hide_lock(&fx, id, second, T0 + 3_000);
        assert_eq!(
            w.tactical(id).phase,
            Phase::Active,
            "PRECONDITION: the second lock reveals"
        );
        let revealed = w.anchor(id).expect("the anchor exists");
        for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
            let runs = others_runs(&revealed, own);
            assert_eq!(runs.len(), 4, "fixture: two monsters, two runs each");
            assert_eq!(
                runs_found(&fx, who, &runs),
                vec![true; runs.len()],
                "positive control: once Active the same search finds every run of the other \
                 side's monsters in what side {own:?} reads"
            );
        }
    }
}

/// ONE `my_battle` call returning TWO rows: A is side A of a Finished PvP battle against C (kept as
/// the latest terminal anchor) and side B of a Deploying PvP battle B opened against it. Only the
/// Deploying row is hidden, and on A's side of it: its side A (B's team) is empty, its side B (A's
/// own) whole; the Finished row arrives as stored. C and B each read their row the same way.
///
/// WRONG IMPL KILLED: the tactical row of the wrong battle read for a row (both rows hidden, or
/// neither); one phase applied to every row; the side derived from "the caller is some row's
/// player" (A's own side of the second battle hidden); the side read off the first scan only.
#[test]
fn one_my_battle_call_hides_only_the_deploying_row_and_on_the_callers_side_of_it_lpw29_1() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    w.join(c(), 3);
    w.seed_party(c(), &HIDE_C_PAIR);
    let first = start_pvp(
        &fx,
        a(),
        &ids(&PAIR),
        c(),
        &ids(&HIDE_C_PAIR),
        2,
        pvp_seed(7),
        T0,
    );
    deploy(&fx, a(), T0 + 2_000, first, picks_in_order(&PAIR)).expect("A locks");
    deploy(&fx, c(), T0 + 2_000, first, picks_in_order(&HIDE_C_PAIR)).expect("C locks: reveal");
    assert_eq!(
        fx.run_as_at(a(), at(T0 + 9_000), |ctx| super::forfeit(ctx, first)),
        Ok(()),
        "A forfeits the first battle"
    );
    assert_eq!(
        w.tactical(first).phase,
        Phase::Finished,
        "PRECONDITION: the first battle is Finished"
    );
    w.join(b(), 2);
    w.seed_party(b(), &HIDE_B_PAIR);
    let second = start_pvp(
        &fx,
        b(),
        &ids(&HIDE_B_PAIR),
        a(),
        &ids(&PAIR),
        2,
        pvp_seed(7),
        T0 + 20_000,
    );
    assert_eq!(
        (w.tactical(second).kind, w.tactical(second).phase),
        (BattleKind::Pvp, Phase::Deploying),
        "PRECONDITION: the second battle is a Deploying PvP battle"
    );
    let s1 = w
        .anchor(first)
        .expect("PRECONDITION: the Finished anchor is kept");
    let s2 = w.anchor(second).expect("the second anchor exists");
    assert_eq!(
        (s1.player_identity, s2.opponent_identity),
        (a(), a()),
        "PRECONDITION: A is side A of the first battle and side B of the second"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, a())),
        row_set(&[s1.clone(), hidden_copy(&s2, SideRow::B)]),
        "A's one call: the Finished row as stored, the Deploying row with its side A empty"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, c())),
        row_set(&[s1]),
        "C reads the Finished row as stored"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, b())),
        row_set(&[hidden_copy(&s2, SideRow::A)]),
        "B reads the Deploying row with A's side empty"
    );
}

/// Once the battle is Active (both locked: the reveal) both participants read the anchor exactly
/// as stored, both teams whole.
///
/// WRONG IMPL KILLED: a hiding rule keyed on the kind alone (an Active PvP opponent hidden); the
/// redaction kept after the reveal.
#[test]
fn after_the_reveal_both_participants_read_the_anchor_as_stored_lpw29_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_stored_teams_whole(&w, id, "after the reveal");
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "Active");
}

/// A wild battle reaches its player whole while Deploying (a forced pack of two: the pack in the
/// anchor's side B) and once Active (a pack of one).
///
/// WRONG IMPL KILLED: a hiding rule keyed on the phase alone, or on "the two identities differ"
/// alone (a wild anchor's opponent column is the zero identity): the wild pack hidden.
#[test]
fn a_wild_battle_reaches_its_player_whole_while_deploying_and_once_active_lpw29_2() {
    {
        let fx = fixture();
        let w = world(&fx);
        let id = deploying_pair(&fx, &w);
        let stored = w.anchor(id).expect("the anchor exists");
        assert_eq!(
            stored.state.side_b.team.len(),
            2,
            "PRECONDITION: the pack of two is seated in side B"
        );
        assert_read_as_stored(&fx, &w, id, &[a()], "wild, Deploying");
    }
    {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        let stored = w.anchor(live.id).expect("the anchor exists");
        assert!(
            !stored.state.side_b.team.is_empty(),
            "PRECONDITION: the wild is seated in side B"
        );
        assert_read_as_stored(&fx, &w, live.id, &[a()], "wild, Active");
    }
}

/// A Practice battle (one player on both sides) reaches its player whole and exactly once, while
/// Deploying and once Active.
///
/// WRONG IMPL KILLED: a hiding rule keyed on the phase alone (a Practice side hidden); the
/// opponent-role scan's dedup dropped (the row delivered twice).
#[test]
fn a_practice_battle_reaches_its_player_whole_and_once_in_every_phase_lpw29_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.phase),
        (BattleKind::Practice, Phase::Deploying),
        "PRECONDITION: a Practice battle, Deploying"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "Practice, Deploying");
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("side A staged");
    deploy(&fx, a(), T0 + 3_000, id, vec![pick(13, 0), pick(14, 1)])
        .expect("side B staged: the reveal");
    assert_eq!(
        w.tactical(id).phase,
        Phase::Active,
        "PRECONDITION: Practice, Active"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "Practice, Active");
}

/// A PvP battle Finished after Active (B forfeits) reaches both participants as stored, and still
/// does once the 24 h GC has swept its `battle_unit` rows (the anchor and the tactical row stay).
///
/// WRONG IMPL KILLED: a hiding rule keyed on "the battle has no unit rows" (Deploying has none, and
/// neither has a swept Finished battle); a Finished battle hidden.
#[test]
fn a_pvp_battle_finished_after_active_reaches_both_as_stored_before_and_after_the_gc_lpw29_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    let tf = T0 + 9_000;
    assert_eq!(
        fx.run_as_at(b(), at(tf), |ctx| super::forfeit(ctx, id)),
        Ok(()),
        "B forfeits"
    );
    assert_eq!(
        (
            w.tactical(id).phase,
            w.anchor(id).expect("the anchor exists").state.outcome
        ),
        (Phase::Finished, BattleOutcome::SideAWins),
        "PRECONDITION: Finished, side A wins"
    );
    assert!(
        !w.units_of(id).is_empty(),
        "PRECONDITION: the unit rows stay until the GC"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "Finished, units kept");
    let mut gcs = w.gcs_of(id);
    assert_eq!(gcs.len(), 1, "PRECONDITION: the finish armed one GC row");
    let gc = gcs.remove(0);
    assert_eq!(fire_gc(&fx, tf + GC_DELAY_MS, gc_args(&gc)), Ok(()));
    assert!(
        w.units_of(id).is_empty(),
        "PRECONDITION: the GC swept the unit rows"
    );
    assert!(
        w.try_tactical(id).is_some(),
        "PRECONDITION: the tactical row survives the GC"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "Finished, units swept");
}

/// An Ongoing PvP anchor whose `battle_tactical` row is absent reaches both participants as stored.
///
/// WRONG IMPL KILLED: a missing tactical row read as "not Active yet" (hidden); a view that drops
/// the row.
#[test]
fn a_pvp_anchor_without_a_tactical_row_reaches_both_as_stored_lpw29_2() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    assert_eq!(
        w.tacticals.remove(id),
        1,
        "fixture: the tactical row is removed"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "no tactical row");
}

/// A `Pvp`-kind tactical row on an anchor naming ONE identity on both sides, while Deploying,
/// reaches that player whole and exactly once (a Practice start whose tactical kind is set to Pvp).
///
/// WRONG IMPL KILLED: the "two identities differ" conjunct dropped (the anchor's side B hidden
/// from its own player).
#[test]
fn a_pvp_kind_row_on_a_one_identity_anchor_reaches_its_player_whole_and_once_lpw29_2() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    w.edit_tactical(id, |t| t.kind = BattleKind::Pvp);
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.phase),
        (BattleKind::Pvp, Phase::Deploying),
        "fixture: a Pvp-kind row, Deploying"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "Pvp kind, one identity");
}

/// A forfeit while Deploying, by either participant, is refused ("battle is not active"), writes
/// nothing at all, and the stored anchor stays whole.
///
/// WRONG IMPL KILLED: the stored row redacted at the start; a refused forfeit that writes.
#[test]
fn a_forfeit_while_deploying_writes_nothing_and_the_stored_anchor_stays_whole_lpw29_3() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    let started = enc(&w.anchor(id).expect("the anchor exists"));
    let before = w.snapshot();
    for who in [a(), b()] {
        assert_eq!(
            fx.run_as_at(who, at(T0 + 9_000), |ctx| super::forfeit(ctx, id)),
            Err("battle is not active".to_string()),
            "{who}"
        );
    }
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "the refused forfeits write nothing"
    );
    assert_eq!(
        enc(&w.anchor(id).expect("the anchor exists")),
        started,
        "the stored anchor is the start's"
    );
    assert_stored_teams_whole(&w, id, "after the refused forfeits");
}

/// A disconnect while Deploying — of A, and separately of B — closes the battle with the stored
/// anchor equal to the start's but for `state.outcome == Fled`: both teams intact, and no
/// `monster` or `monster_pub` row written.
///
/// WRONG IMPL KILLED: the stored row redacted (the close then stores an anchor with an empty side);
/// a Deploying close that writes HP.
#[test]
fn a_disconnect_while_deploying_closes_with_both_stored_teams_intact_lpw29_3() {
    for (leaver, label) in [(a(), "A disconnects"), (b(), "B disconnects")] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        let mut want = w.anchor(id).expect("the anchor exists");
        want.state.outcome = BattleOutcome::Fled;
        let party = (row_set(&w.monsters.rows()), row_set(&w.pubs.rows()));
        crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), leaver);
        assert_eq!(
            w.tactical(id).phase,
            Phase::Finished,
            "{label}: the Deploying battle closes"
        );
        assert_eq!(
            enc(&w.anchor(id).expect("the anchor survives, terminal")),
            enc(&want),
            "{label}: the stored anchor is the start's but for outcome Fled"
        );
        assert_stored_teams_whole(&w, id, label);
        assert_eq!(
            (row_set(&w.monsters.rows()), row_set(&w.pubs.rows())),
            party,
            "{label}: no monster or monster_pub row is written"
        );
    }
}

/// The deploy-window expiry with A locked and B not auto-fills B and reveals: the stored anchor
/// still holds both full teams, and both participants then read it exactly as stored.
///
/// WRONG IMPL KILLED: the stored row redacted at the start and never refilled by the expiry path;
/// the copy still hidden after an expiry reveal.
#[test]
fn the_deploy_window_expiry_reveals_with_both_stored_teams_whole_lpw29_3() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    hide_lock(&fx, id, SideRow::A, T0 + 2_000);
    let window = w.only_deadline(id);
    assert_eq!(
        fire_deadline(&fx, T0 + PVP_DEPLOY_MS, deadline_args(&window)),
        Ok(())
    );
    assert_eq!(
        w.tactical(id).phase,
        Phase::Active,
        "PRECONDITION: the expiry auto-filled B and revealed"
    );
    assert_stored_teams_whole(&w, id, "after the expiry");
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "after the expiry");
}

// ---------------------------------------------------------------------------
// The PvP anchor that never left Deploying: each participant's `my_battle` copy carries neither
// the other side's team nor its monster-id list, while Deploying and after a Deploying close;
// a battle that reached Active, and every non-PvP or one-player battle, arrives as stored
// ---------------------------------------------------------------------------
//
// Fixture conventions: the hiding block's A (`PAIR`) against B (`HIDE_B_PAIR`, level 7). A closed
// battle "never left Deploying" when its `battle_summary` row records no round (`rounds == 0`).

/// A's pair with monster ids no other column can carry by chance (their 8-byte runs are unique).
const BIG_A: [Spec; 2] = [
    (0x5EED_A11C_E000_0011, 1, 0, 200),
    (0x5EED_A11C_E000_0012, 3, 1, 190),
];
/// B's pair with distinctive ids, the species of `HIDE_B_PAIR` (raised to `HIDE_B_LEVEL`).
const BIG_B: [Spec; 2] = [
    (0x5EED_B0B0_E000_0021, 2, 0, 160),
    (0x5EED_B0B0_E000_0022, 10, 1, 150),
];

/// The battle's `battle_summary` row, if any.
fn summary_of(w: &World<'_>, id: u64) -> Option<BattleSummary> {
    w.summaries.rows().into_iter().find(|s| s.battle_id == id)
}

/// The two-player PvP battle `id` finished `Fled` without leaving Deploying: phase Finished and a
/// summary recording no round.
fn assert_closed_while_deploying(w: &World<'_>, id: u64, label: &str) {
    let t = w.tactical(id);
    let outcome = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the anchor exists"))
        .state
        .outcome;
    assert_eq!(
        (t.kind, t.phase, outcome),
        (BattleKind::Pvp, Phase::Finished, BattleOutcome::Fled),
        "{label}: PRECONDITION: the PvP battle finished Fled"
    );
    assert_eq!(
        summary_of(w, id).map(|s| s.rounds),
        Some(0),
        "{label}: PRECONDITION: its summary records no round"
    );
}

/// Each participant's `my_battle` row of the A-vs-B battle `id` carries its OWN monster-id list as
/// stored and the other side's list empty. PRECONDITION: the stored lists are `a_ids` / `b_ids`.
fn assert_each_reads_only_its_own_ids(
    fx: &Fixture,
    w: &World<'_>,
    id: u64,
    a_ids: &[u64],
    b_ids: &[u64],
    label: &str,
) {
    let stored = w
        .anchor(id)
        .unwrap_or_else(|| panic!("{label}: the anchor exists"));
    assert!(
        !a_ids.is_empty() && !b_ids.is_empty(),
        "{label}: fixture: both sides field monsters"
    );
    assert_eq!(
        (
            stored.party_monster_ids.as_slice(),
            stored.opponent_monster_ids.as_slice()
        ),
        (a_ids, b_ids),
        "{label}: PRECONDITION: the stored anchor holds both id lists"
    );
    for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
        let rows = my_battle_rows(fx, who);
        assert_eq!(rows.len(), 1, "{label}: side {own:?} receives one row");
        let got = &rows[0];
        let (mine, theirs, stored_mine) = match own {
            SideRow::A => (
                &got.party_monster_ids,
                &got.opponent_monster_ids,
                &stored.party_monster_ids,
            ),
            SideRow::B => (
                &got.opponent_monster_ids,
                &got.party_monster_ids,
                &stored.opponent_monster_ids,
            ),
        };
        assert_eq!(
            mine, stored_mine,
            "{label}: side {own:?}'s own id list arrives as stored"
        );
        assert!(
            theirs.is_empty(),
            "{label}: side {own:?} receives the other side's id list empty, got {theirs:?}"
        );
    }
}

/// The 8-byte little-endian run of each id (its BSATN encoding as a `u64` column or list member).
fn id_runs(ids: &[u64]) -> Vec<Vec<u8>> {
    ids.iter().map(|id| id.to_le_bytes().to_vec()).collect()
}

/// `specs` seeded for `owner` under their (large) ids: built from the small id `mid & 0xFF`.
fn seed_big_party(w: &World<'_>, owner: Identity, specs: &[Spec]) {
    for &(mid, species, slot, speed) in specs {
        let mut m = party_monster(owner, (mid & 0xFF, species, slot, speed));
        m.monster_id = mid;
        w.seed_monster(&m);
    }
}

/// A format-2 PvP battle, A (`BIG_A`) against B (`BIG_B`, level 7), started at `T0`: Deploying.
fn big_deploying(fx: &Fixture, w: &World<'_>) -> u64 {
    w.join(a(), 1);
    seed_big_party(w, a(), &BIG_A);
    w.join(b(), 2);
    seed_big_party(w, b(), &BIG_B);
    for (mid, ..) in BIG_B {
        w.edit_monster(mid, |m| m.level = HIDE_B_LEVEL);
    }
    let id = start_pvp(fx, a(), &ids(&BIG_A), b(), &ids(&BIG_B), 2, pvp_seed(7), T0);
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.phase),
        (BattleKind::Pvp, Phase::Deploying),
        "PRECONDITION: a Deploying PvP battle"
    );
    id
}

/// No view either participant reads carries a byte run of the OTHER side's monsters or of its
/// monster ids, while each finds its own ids (positive control). `stored` is the stored anchor,
/// which holds both teams and both id lists (PRECONDITION).
fn assert_no_view_carries_the_other_side(fx: &Fixture, stored: &Battle, stage: &str) {
    assert_eq!(
        (
            stored.state.side_a.team.len(),
            stored.state.side_b.team.len(),
            stored.party_monster_ids.clone(),
            stored.opponent_monster_ids.clone()
        ),
        (2, 2, ids(&BIG_A), ids(&BIG_B)),
        "{stage}: PRECONDITION: the stored anchor holds both teams and both id lists"
    );
    for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
        let (mine, theirs) = match own {
            SideRow::A => (&stored.party_monster_ids, &stored.opponent_monster_ids),
            SideRow::B => (&stored.opponent_monster_ids, &stored.party_monster_ids),
        };
        assert_eq!(
            views_carrying(fx, who, &others_runs(stored, own)),
            none(),
            "{stage}: no view side {own:?} reads carries the other side's monsters"
        );
        assert_eq!(
            views_carrying(fx, who, &id_runs(theirs)),
            none(),
            "{stage}: no view side {own:?} reads carries the other side's monster ids"
        );
        assert_eq!(
            runs_found(fx, who, &id_runs(mine)),
            vec![true; mine.len()],
            "{stage}: positive control: side {own:?} finds its own monster ids"
        );
    }
}

/// Positive control for the id search: once both lock, each participant finds every run of the
/// other side's monsters and monster ids.
fn assert_the_reveal_shows_each_the_other_side() {
    let fx = fixture();
    let w = world(&fx);
    let id = big_deploying(&fx, &w);
    deploy(&fx, a(), T0 + 5_000, id, picks_in_order(&BIG_A)).expect("A locks");
    deploy(&fx, b(), T0 + 5_000, id, picks_in_order(&BIG_B)).expect("B locks: the reveal");
    assert_eq!(
        w.tactical(id).phase,
        Phase::Active,
        "PRECONDITION: the second lock reveals"
    );
    let revealed = w.anchor(id).expect("the anchor exists");
    for (who, own) in [(a(), SideRow::A), (b(), SideRow::B)] {
        let theirs = match own {
            SideRow::A => &revealed.opponent_monster_ids,
            SideRow::B => &revealed.party_monster_ids,
        };
        assert_eq!(
            runs_found(&fx, who, &id_runs(theirs)),
            vec![true; 2],
            "positive control: once Active side {own:?} finds the other side's monster ids"
        );
        assert_eq!(
            runs_found(&fx, who, &others_runs(&revealed, own)),
            vec![true; 4],
            "positive control: once Active side {own:?} finds the other side's monsters"
        );
    }
}

/// The stored row with each column naming `leaver` swapped for the tombstone identity.
fn tombstoned(stored: &Battle, leaver: Identity) -> Battle {
    let mut row = stored.clone();
    if row.player_identity == leaver {
        row.player_identity = crate::TOMBSTONE_IDENTITY;
    }
    if row.opponent_identity == leaver {
        row.opponent_identity = crate::TOMBSTONE_IDENTITY;
    }
    row
}

/// The erasure steps the deletion cascade and the guest claim run for `who`, in their order, as
/// the module: the tactical rows, then the anchors' identity swap.
fn erase_identity(fx: &Fixture, who: Identity, now: i64) {
    // `erase_tactical_rows` scans `battle_unit` whole for the owner's units.
    let _ = fx
        .table_keyed::<BattleUnit, u64>("battle_unit", "battle_id", |r| r.battle_id)
        .scannable();
    fx.run_as_at(module(), at(now), |ctx| {
        crate::schema::erase_tactical_rows(ctx, who);
        crate::battle::anonymize_battles(ctx, who);
    });
}

/// While Deploying, in every format and party size and after either side's lock, each
/// participant's row carries its own monster-id list as stored and the other side's list empty,
/// beside its own side whole and the other side empty.
///
/// WRONG IMPL KILLED: the same id list emptied for both callers; the caller's own list emptied
/// (the deploy panel reads it); both lists emptied; only the team hidden.
#[test]
fn a_deploying_pvp_battle_hides_the_other_sides_id_list_in_every_format_wr261211b_e1() {
    for (format, a_specs, b_specs) in [
        (1u8, &PAIR[..], &HIDE_B_PAIR[..]),
        (2, &PAIR[..], &B_TRIO[..]),
        (3, &A_TRIO[..], &B_TRIO[..]),
    ] {
        for locker in [SideRow::A, SideRow::B] {
            let fx = fixture();
            let w = world(&fx);
            let id = deploying_pvp(&fx, &w, a_specs, b_specs, format);
            let label = format!(
                "format {format}, {} against {}, side {locker:?} locked",
                a_specs.len(),
                b_specs.len()
            );
            let (who, specs) = match locker {
                SideRow::A => (a(), a_specs),
                SideRow::B => (b(), b_specs),
            };
            deploy(
                &fx,
                who,
                T0 + 2_000,
                id,
                picks_in_order(&specs[..usize::from(format)]),
            )
            .unwrap_or_else(|e| panic!("{label}: the lock is accepted: {e}"));
            let t = w.tactical(id);
            assert_eq!(
                (t.kind, t.phase),
                (BattleKind::Pvp, Phase::Deploying),
                "{label}: PRECONDITION: one lock reveals nothing"
            );
            assert_each_reads_only_its_own_ids(&fx, &w, id, &ids(a_specs), &ids(b_specs), &label);
            assert_each_reads_the_hidden_copy(&fx, &w, id, (a_specs.len(), b_specs.len()), &label);
        }
    }
}

/// A PvP battle closed by a disconnect while Deploying — of A, and separately of B — reaches each
/// participant as the hidden copy of the stored anchor (`Fled`, both teams whole): the other
/// side's team and id list empty, every other field as stored.
///
/// WRONG IMPL KILLED: every Finished battle returned as stored; the copy hidden for one caller
/// only; the id list left on a closed battle.
#[test]
fn a_pvp_battle_closed_by_a_disconnect_while_deploying_reaches_both_hidden_wr261211b_e1() {
    for leaver in [a(), b()] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), leaver);
        let label = format!("{leaver} disconnected");
        assert_closed_while_deploying(&w, id, &label);
        assert_stored_teams_whole(&w, id, &label);
        assert_each_reads_only_its_own_ids(&fx, &w, id, &ids(&PAIR), &ids(&HIDE_B_PAIR), &label);
        assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), &label);
    }
}

/// The deploy window expiring with a side that has nothing to field (every B monster fainted
/// after the start, B unlocked) cancels the battle without a unit row, and both participants read
/// the hidden copy of the stored anchor, which is the start's but for `Fled`.
///
/// WRONG IMPL KILLED: a rule keyed on unit rows or on the disconnect close only; a Finished battle
/// returned as stored.
#[test]
fn a_pvp_deploy_window_cancelled_for_a_side_with_nothing_to_field_reaches_both_hidden_wr261211b_e1()
{
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    let mut want = w.anchor(id).expect("the anchor exists");
    want.state.outcome = BattleOutcome::Fled;
    for (mid, ..) in HIDE_B_PAIR {
        w.edit_monster(mid, |m| m.current_hp = 0);
    }
    let window = w.only_deadline(id);
    assert_eq!(
        fire_deadline(&fx, T0 + PVP_DEPLOY_MS, deadline_args(&window)),
        Ok(())
    );
    assert_closed_while_deploying(&w, id, "the window cancelled");
    assert!(
        w.units_of(id).is_empty(),
        "PRECONDITION: the cancel wrote no battle_unit row"
    );
    assert_eq!(
        enc(&w.anchor(id).expect("the anchor survives, terminal")),
        enc(&want),
        "PRECONDITION: the stored anchor is the start's (both teams whole) but for Fled"
    );
    assert_each_reads_only_its_own_ids(
        &fx,
        &w,
        id,
        &ids(&PAIR),
        &ids(&HIDE_B_PAIR),
        "the window cancelled",
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "the window cancelled");
}

/// The deploy window expiring while both sides can field, with the battle's secret row gone, fails
/// the reveal and falls back to the never-fail close (`Fled`, Finished): both participants read
/// the hidden copy of the stored anchor.
///
/// WRONG IMPL KILLED: hiding only on the Deploying-cancel close (this is the fallback close); a
/// Finished battle returned as stored.
#[test]
fn a_pvp_reveal_that_falls_back_while_deploying_reaches_both_hidden_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    for (mid, ..) in PAIR.iter().chain(HIDE_B_PAIR.iter()) {
        assert!(
            w.monster(*mid).current_hp > 0,
            "PRECONDITION: monster {mid} can be fielded"
        );
    }
    assert_eq!(
        w.secrets.remove(id),
        1,
        "fixture: the battle's secret row is removed"
    );
    let window = w.only_deadline(id);
    assert_eq!(
        fire_deadline(&fx, T0 + PVP_DEPLOY_MS, deadline_args(&window)),
        Ok(())
    );
    assert_closed_while_deploying(&w, id, "the reveal fell back");
    assert!(
        w.units_of(id).is_empty(),
        "PRECONDITION: no battle_unit row survives the fallback"
    );
    assert_stored_teams_whole(&w, id, "the reveal fell back");
    assert_each_reads_only_its_own_ids(
        &fx,
        &w,
        id,
        &ids(&PAIR),
        &ids(&HIDE_B_PAIR),
        "the reveal fell back",
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "the reveal fell back");
}

/// A PvP battle closed while Deploying is still read as the hidden copy once its 24 h GC has run
/// (the anchor, the tactical row and the summary stay).
///
/// WRONG IMPL KILLED: the hiding dropped when the GC sweeps the per-battle rows.
#[test]
fn a_pvp_battle_closed_while_deploying_stays_hidden_after_the_gc_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    let tf = T0 + 10_000;
    crate::resolve_all_live_interactions(&fx.ctx_at(at(tf)), b());
    assert_closed_while_deploying(&w, id, "before the GC");
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "before the GC");
    let mut gcs = w.gcs_of(id);
    assert_eq!(gcs.len(), 1, "PRECONDITION: the close armed one GC row");
    let gc = gcs.remove(0);
    assert_eq!(fire_gc(&fx, tf + GC_DELAY_MS, gc_args(&gc)), Ok(()));
    assert!(
        w.deploys_of(id).is_empty() && w.clocks_of(id).is_empty(),
        "PRECONDITION: the GC swept the per-battle rows"
    );
    assert_closed_while_deploying(&w, id, "after the GC");
    assert_each_reads_only_its_own_ids(
        &fx,
        &w,
        id,
        &ids(&PAIR),
        &ids(&HIDE_B_PAIR),
        "after the GC",
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "after the GC");
}

/// A PvP battle forfeited in round 1 (it reached Active) reaches both participants as stored.
///
/// WRONG IMPL KILLED: every Finished PvP battle hidden.
#[test]
fn a_pvp_battle_forfeited_in_round_one_reaches_both_as_stored_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_eq!(
        fx.run_as_at(b(), at(T0 + 9_000), |ctx| super::forfeit(ctx, id)),
        Ok(()),
        "B forfeits"
    );
    assert_eq!(
        w.tactical(id).phase,
        Phase::Finished,
        "PRECONDITION: Finished"
    );
    assert_eq!(
        summary_of(&w, id).map(|s| s.rounds),
        Some(1),
        "PRECONDITION: the summary records round 1"
    );
    assert_stored_teams_whole(&w, id, "forfeited in round 1");
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "forfeited in round 1");
}

/// An ACTIVE PvP battle that cannot be loaded (its secret row gone) and is closed by B's
/// disconnect ends `Fled` through the fallback close after Active, and reaches both participants
/// as stored.
///
/// WRONG IMPL KILLED: "`Fled` means hidden"; the fallback close hidden whatever phase it left.
#[test]
fn an_active_pvp_battle_closed_by_the_fallback_reaches_both_as_stored_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_eq!(
        w.secrets.remove(id),
        1,
        "fixture: the battle's secret row is removed"
    );
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 9_000)), b());
    assert_eq!(
        (
            w.tactical(id).phase,
            w.anchor(id).expect("the anchor exists").state.outcome
        ),
        (Phase::Finished, BattleOutcome::Fled),
        "PRECONDITION: the fallback closed the Active battle Fled"
    );
    assert!(
        summary_of(&w, id).is_some_and(|s| s.rounds >= 1),
        "PRECONDITION: the summary records a round"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "fallback after Active");
}

/// An Active PvP battle whose summary row exists with no round recorded yet reaches both
/// participants as stored: the summary decides nothing while the battle is Active.
///
/// WRONG IMPL KILLED: the summary consulted for an Active row (`rounds == 0` read as "never left
/// Deploying").
#[test]
fn an_active_pvp_battle_with_a_zero_round_summary_reaches_both_as_stored_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_eq!(
        summary_of(&w, id).map(|s| (s.outcome, s.rounds)),
        Some((BattleOutcome::Ongoing, 0)),
        "PRECONDITION: the reveal wrote the summary row, no round recorded"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "Active, zero-round summary");
}

/// ONE `my_battle` call returning two rows, each decided by its own battle: A's battle against C
/// finished after Active (as stored), and B's battle against A closed while Deploying (the hidden
/// copy on A's side, side B). C and B each read their own row the same way.
///
/// WRONG IMPL KILLED: one battle's summary or tactical row read for every row; both rows hidden or
/// neither.
#[test]
fn one_my_battle_call_hides_only_the_row_that_never_left_deploying_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    w.join(c(), 3);
    w.seed_party(c(), &HIDE_C_PAIR);
    let first = start_pvp(
        &fx,
        a(),
        &ids(&PAIR),
        c(),
        &ids(&HIDE_C_PAIR),
        2,
        pvp_seed(7),
        T0,
    );
    deploy(&fx, a(), T0 + 2_000, first, picks_in_order(&PAIR)).expect("A locks");
    deploy(&fx, c(), T0 + 2_000, first, picks_in_order(&HIDE_C_PAIR)).expect("C locks: reveal");
    assert_eq!(
        fx.run_as_at(a(), at(T0 + 9_000), |ctx| super::forfeit(ctx, first)),
        Ok(()),
        "A forfeits the first battle"
    );
    w.join(b(), 2);
    w.seed_party(b(), &HIDE_B_PAIR);
    let second = start_pvp(
        &fx,
        b(),
        &ids(&HIDE_B_PAIR),
        a(),
        &ids(&PAIR),
        2,
        pvp_seed(7),
        T0 + 20_000,
    );
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 30_000)), b());
    assert_eq!(
        (
            w.tactical(first).phase,
            summary_of(&w, first).map(|s| s.rounds)
        ),
        (Phase::Finished, Some(1)),
        "PRECONDITION: the first battle finished after round 1"
    );
    assert_closed_while_deploying(&w, second, "the second battle");
    let s1 = w
        .anchor(first)
        .expect("PRECONDITION: the first anchor is still stored");
    let s2 = w
        .anchor(second)
        .expect("PRECONDITION: the second anchor is stored");
    assert_eq!(
        (
            s1.player_identity,
            s1.opponent_identity,
            s2.player_identity,
            s2.opponent_identity
        ),
        (a(), c(), b(), a()),
        "PRECONDITION: A is side A of the first battle and side B of the second"
    );
    assert_eq!(
        (
            s2.state.side_a.team.len(),
            s2.state.side_b.team.len(),
            s2.party_monster_ids.clone(),
            s2.opponent_monster_ids.clone()
        ),
        (2, 2, ids(&HIDE_B_PAIR), ids(&PAIR)),
        "PRECONDITION: the second stored anchor holds both teams and both id lists"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, a())),
        row_set(&[s1.clone(), hidden_copy(&s2, SideRow::B)]),
        "A's one call: the first row as stored, the second as side B's hidden copy"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, c())),
        row_set(&[s1]),
        "C reads the first row as stored"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, b())),
        row_set(&[hidden_copy(&s2, SideRow::A)]),
        "B reads the second row as side A's hidden copy"
    );
}

/// A PvP battle closed while Deploying whose summary row is gone reaches both participants as
/// the hidden copy.
///
/// WRONG IMPL KILLED: a missing summary read as "reached Active" (the row returned whole).
#[test]
fn a_pvp_battle_closed_while_deploying_without_a_summary_reaches_both_hidden_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), b());
    assert_closed_while_deploying(&w, id, "closed while Deploying");
    assert_eq!(
        w.summaries.remove(id),
        1,
        "fixture: the summary row is removed"
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "no summary");
}

/// A PvP battle finished after Active whose summary row is gone reaches both participants as the
/// hidden copy: a Finished PvP row arrives whole only when its summary records a round.
///
/// WRONG IMPL KILLED: the outcome or the unit rows read instead of the summary; a missing summary
/// read as "reached Active".
#[test]
fn a_pvp_battle_finished_after_active_without_a_summary_reaches_both_hidden_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_eq!(
        fx.run_as_at(b(), at(T0 + 9_000), |ctx| super::forfeit(ctx, id)),
        Ok(()),
        "B forfeits"
    );
    assert_eq!(
        (w.tactical(id).phase, summary_of(&w, id).map(|s| s.rounds)),
        (Phase::Finished, Some(1)),
        "PRECONDITION: Finished after round 1"
    );
    assert_eq!(
        w.summaries.remove(id),
        1,
        "fixture: the summary row is removed"
    );
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), "Finished, no summary");
}

/// A PvP battle closed while Deploying whose summary is edited to record one round reaches both
/// participants as stored: the summary, not the outcome or the unit rows, decides.
///
/// WRONG IMPL KILLED: a rule keyed on `Fled`, on "no unit rows" or on the close kind.
#[test]
fn a_pvp_battle_closed_while_deploying_with_a_summary_of_one_round_reaches_both_as_stored_wr261211b_e1(
) {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), b());
    assert_closed_while_deploying(&w, id, "closed while Deploying");
    let mut s = summary_of(&w, id).expect("the summary exists");
    assert_eq!(w.summaries.remove(id), 1, "fixture: the summary is edited");
    s.rounds = 1;
    w.summaries.seed(&s);
    assert!(
        w.units_of(id).is_empty(),
        "PRECONDITION: the battle has no unit row"
    );
    assert_read_as_stored(&fx, &w, id, &[a(), b()], "summary of one round");
}

/// A wild battle closed while Deploying (its deploy window expired) reaches its player as stored.
///
/// WRONG IMPL KILLED: the kind dropped from the rule (a wild anchor names two identities and its
/// summary records no round).
#[test]
fn a_wild_battle_closed_while_deploying_reaches_its_player_as_stored_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let window = w.only_deadline(id);
    assert_eq!(
        fire_deadline(&fx, T0 + PVE_WINDOW_MS, deadline_args(&window)),
        Ok(())
    );
    assert_eq!(
        (
            w.tactical(id).phase,
            summary_of(&w, id).map(|s| (s.kind, s.rounds))
        ),
        (Phase::Finished, Some((BattleKind::Wild, 0))),
        "PRECONDITION: the wild battle closed without a round"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "wild, closed while Deploying");
}

/// A Practice battle closed while Deploying (its player disconnects) reaches its player as
/// stored, exactly once.
///
/// WRONG IMPL KILLED: the kind or the "two identities" conjunct dropped (a Practice side hidden);
/// the row delivered twice.
#[test]
fn a_practice_battle_closed_while_deploying_reaches_its_player_as_stored_once_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), a());
    assert_eq!(
        (
            w.tactical(id).phase,
            summary_of(&w, id).map(|s| (s.kind, s.rounds))
        ),
        (Phase::Finished, Some((BattleKind::Practice, 0))),
        "PRECONDITION: the Practice battle closed without a round"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "Practice, closed while Deploying");
}

/// A `Pvp`-kind tactical row on a one-identity anchor, closed while Deploying, reaches that player
/// as stored, exactly once.
///
/// WRONG IMPL KILLED: the "two identities differ" conjunct dropped for a closed battle.
#[test]
fn a_pvp_kind_row_on_a_one_identity_anchor_closed_while_deploying_reaches_its_player_whole_wr261211b_e1(
) {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    w.edit_tactical(id, |t| t.kind = BattleKind::Pvp);
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), a());
    assert_eq!(
        (
            w.tactical(id).kind,
            w.tactical(id).phase,
            summary_of(&w, id).map(|s| (s.kind, s.rounds))
        ),
        (BattleKind::Pvp, Phase::Finished, Some((BattleKind::Pvp, 0))),
        "fixture: a Pvp-kind row on a one-identity anchor, closed without a round"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "Pvp kind, one identity, closed");
}

/// No battle view a participant reads carries the other side's monsters or monster ids, while
/// Deploying and after a disconnect closed the battle — A's disconnect, and separately B's — while
/// each finds its own ids; once both lock, each finds the other side's.
///
/// WRONG IMPL KILLED: the roster or the id list returned once the battle is Finished; the id list
/// left on the copy while Deploying; a search that finds nothing (the positive controls).
#[test]
fn no_view_carries_the_other_side_while_deploying_or_after_a_disconnect_close_wr261211b_e1() {
    for leaver in [a(), b()] {
        let fx = fixture();
        let w = world(&fx);
        let id = big_deploying(&fx, &w);
        let stored = w.anchor(id).expect("the anchor exists");
        assert_no_view_carries_the_other_side(&fx, &stored, "while Deploying");
        crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), leaver);
        let label = format!("{leaver} disconnected");
        assert_closed_while_deploying(&w, id, &label);
        let closed = w.anchor(id).expect("the anchor survives, terminal");
        assert_no_view_carries_the_other_side(&fx, &closed, &label);
    }
    assert_the_reveal_shows_each_the_other_side();
}

/// No battle view a participant reads carries the other side's monsters or monster ids after the
/// deploy window cancelled the battle for a side with nothing to field; once both lock (a separate
/// battle), each finds the other side's.
///
/// WRONG IMPL KILLED: the roster or the id list returned once the window cancels; a search that
/// finds nothing (the positive controls).
#[test]
fn no_view_carries_the_other_side_after_the_deploy_window_cancels_wr261211b_e1() {
    {
        let fx = fixture();
        let w = world(&fx);
        let id = big_deploying(&fx, &w);
        let stored = w.anchor(id).expect("the anchor exists");
        for (mid, ..) in BIG_B {
            w.edit_monster(mid, |m| m.current_hp = 0);
        }
        let window = w.only_deadline(id);
        assert_eq!(
            fire_deadline(&fx, T0 + PVP_DEPLOY_MS, deadline_args(&window)),
            Ok(())
        );
        assert_closed_while_deploying(&w, id, "the window cancelled");
        let mut want = stored;
        want.state.outcome = BattleOutcome::Fled;
        let closed = w.anchor(id).expect("the anchor survives, terminal");
        assert_eq!(
            enc(&closed),
            enc(&want),
            "PRECONDITION: the stored anchor is the start's but for Fled"
        );
        assert_no_view_carries_the_other_side(&fx, &closed, "the window cancelled");
    }
    assert_the_reveal_shows_each_the_other_side();
}

/// After a Deploying close, the leaver's erasure (the tactical rows, then the anchors' identity
/// swap) leaves the anchor naming the tombstone, both teams whole, no tactical row and the summary
/// with no round: the remaining participant reads its hidden copy — side A's when B leaves, side
/// B's when A leaves.
///
/// WRONG IMPL KILLED: "no tactical row means as stored"; the side taken from the wrong column once
/// one identity is the tombstone.
#[test]
fn a_deploying_close_then_the_leavers_erasure_leaves_the_other_reading_the_hidden_copy_wr261211b_e1(
) {
    for (leaver, reader, own) in [(b(), a(), SideRow::A), (a(), b(), SideRow::B)] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), leaver);
        let label = format!("{leaver} left");
        assert_closed_while_deploying(&w, id, &label);
        let want = tombstoned(&w.anchor(id).expect("the anchor exists"), leaver);
        erase_identity(&fx, leaver, T0 + 20_000);
        assert!(
            w.try_tactical(id).is_none(),
            "{label}: PRECONDITION: the tactical row is erased"
        );
        let stored = w.anchor(id).expect("the anchor survives the erasure");
        assert_eq!(
            enc(&stored),
            enc(&want),
            "{label}: PRECONDITION: the anchor names the tombstone and holds both teams"
        );
        assert_stored_teams_whole(&w, id, &label);
        assert_eq!(
            summary_of(&w, id).map(|s| (s.kind, s.rounds)),
            Some((BattleKind::Pvp, 0)),
            "{label}: PRECONDITION: the summary survives with no round"
        );
        assert_eq!(
            row_set(&my_battle_rows(&fx, reader)),
            row_set(&[hidden_copy(&stored, own)]),
            "{label}: the remaining participant reads side {own:?}'s hidden copy, once"
        );
    }
}

/// A battle still Deploying when B's deletion begins: the cascade's resolver closes it, then the
/// erasure steps run; A reads the hidden copy of the tombstoned anchor.
///
/// WRONG IMPL KILLED: "no tactical row means as stored".
#[test]
fn a_battle_deploying_when_the_deletion_begins_reaches_the_other_hidden_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    let want = {
        let mut row = tombstoned(&w.anchor(id).expect("the anchor exists"), b());
        row.state.outcome = BattleOutcome::Fled;
        row
    };
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), b());
    erase_identity(&fx, b(), T0 + 10_000);
    assert!(
        w.try_tactical(id).is_none(),
        "PRECONDITION: the tactical row is erased"
    );
    let stored = w.anchor(id).expect("the anchor survives the erasure");
    assert_eq!(
        enc(&stored),
        enc(&want),
        "PRECONDITION: the anchor is the start's, Fled, naming the tombstone for B"
    );
    assert_eq!(
        summary_of(&w, id).map(|s| (s.kind, s.rounds)),
        Some((BattleKind::Pvp, 0)),
        "PRECONDITION: the summary survives with no round"
    );
    assert_eq!(
        row_set(&my_battle_rows(&fx, a())),
        row_set(&[hidden_copy(&stored, SideRow::A)]),
        "A reads side A's hidden copy, once"
    );
}

/// A PvP battle finished after Active (B forfeits in round 1), then B's erasure: A reads the
/// stored, tombstoned anchor whole.
///
/// WRONG IMPL KILLED: `kind == Pvp || rounds == 0`; "no tactical row means hidden".
#[test]
fn a_battle_finished_after_active_then_erased_reaches_the_other_as_stored_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_live(&fx, &w);
    assert_eq!(
        fx.run_as_at(b(), at(T0 + 9_000), |ctx| super::forfeit(ctx, id)),
        Ok(()),
        "B forfeits"
    );
    erase_identity(&fx, b(), T0 + 20_000);
    assert!(
        w.try_tactical(id).is_none(),
        "PRECONDITION: the tactical row is erased"
    );
    assert_eq!(
        summary_of(&w, id).map(|s| (s.kind, s.rounds)),
        Some((BattleKind::Pvp, 1)),
        "PRECONDITION: the summary survives, round 1 recorded"
    );
    let stored = w.anchor(id).expect("the anchor survives the erasure");
    assert_eq!(
        (stored.player_identity, stored.opponent_identity),
        (a(), crate::TOMBSTONE_IDENTITY),
        "PRECONDITION: the anchor names the tombstone for B"
    );
    assert_eq!(
        (
            stored.state.side_a.team.len(),
            stored.state.side_b.team.len()
        ),
        (2, 2),
        "PRECONDITION: the stored anchor holds both teams"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], "erased after Active");
}

/// The tactical row gone and the summary recording no round but naming kind `Wild` on a
/// two-identity anchor: the row reaches the remaining participant as stored.
///
/// WRONG IMPL KILLED: the summary's kind conjunct dropped (`rounds == 0` alone hides).
#[test]
fn a_two_identity_anchor_with_only_a_wild_zero_round_summary_reaches_its_reader_as_stored_wr261211b_e1(
) {
    assert_zero_round_summary_of_kind_reads_as_stored(BattleKind::Wild);
}

/// The tactical row gone and the summary recording no round but naming kind `Practice` on a
/// two-identity anchor: the row reaches the remaining participant as stored.
///
/// WRONG IMPL KILLED: `kind != Wild` read in place of `kind == Pvp`.
#[test]
fn a_two_identity_anchor_with_only_a_practice_zero_round_summary_reaches_its_reader_as_stored_wr261211b_e1(
) {
    assert_zero_round_summary_of_kind_reads_as_stored(BattleKind::Practice);
}

/// A PvP battle closed while Deploying, then B's erasure (the tactical row gone, the anchor
/// tombstoned for B, both teams whole), its summary edited to name `kind` with no round: A reads
/// the stored, tombstoned anchor whole, once.
fn assert_zero_round_summary_of_kind_reads_as_stored(kind: BattleKind) {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), b());
    let label = format!("{kind:?}-kind summary, no tactical row");
    assert_closed_while_deploying(&w, id, &label);
    erase_identity(&fx, b(), T0 + 20_000);
    assert!(
        w.try_tactical(id).is_none(),
        "{label}: PRECONDITION: the tactical row is erased"
    );
    let stored = w.anchor(id).expect("the anchor survives the erasure");
    assert_eq!(
        (stored.player_identity, stored.opponent_identity),
        (a(), crate::TOMBSTONE_IDENTITY),
        "{label}: PRECONDITION: the anchor names the tombstone for B"
    );
    assert_stored_teams_whole(&w, id, &label);
    assert_eq!(
        (
            stored.party_monster_ids.clone(),
            stored.opponent_monster_ids.clone()
        ),
        (ids(&PAIR), ids(&HIDE_B_PAIR)),
        "{label}: PRECONDITION: the stored anchor holds both id lists"
    );
    let mut s = summary_of(&w, id).expect("the summary survives");
    assert_eq!(w.summaries.remove(id), 1, "fixture: the summary is edited");
    s.kind = kind;
    w.summaries.seed(&s);
    assert_eq!(
        summary_of(&w, id).map(|s| (s.kind, s.rounds)),
        Some((kind, 0)),
        "{label}: fixture: the summary names the kind with no round"
    );
    assert_read_as_stored(&fx, &w, id, &[a()], &label);
}

/// A Deploying PvP battle whose summary row records a round reaches both participants as the
/// hidden copy: while the tactical phase is Deploying the summary decides nothing.
///
/// WRONG IMPL KILLED: the Deploying arm made to depend on the summary (hidden only while no round
/// is recorded).
#[test]
fn a_deploying_pvp_battle_whose_summary_records_a_round_reaches_both_hidden_wr261211b_e1() {
    let fx = fixture();
    let w = world(&fx);
    let id = hide_deploying(&fx, &w);
    assert!(
        summary_of(&w, id).is_none(),
        "PRECONDITION: a Deploying battle has no summary row"
    );
    let stored = w.anchor(id).expect("the anchor exists");
    w.summaries.seed(&BattleSummary {
        battle_id: id,
        player_identity: stored.player_identity,
        opponent_identity: stored.opponent_identity,
        kind: BattleKind::Pvp,
        outcome: BattleOutcome::Ongoing,
        rounds: 1,
        wall_ms: 0,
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
    });
    assert_eq!(
        summary_of(&w, id).map(|s| (s.kind, s.rounds)),
        Some((BattleKind::Pvp, 1)),
        "PRECONDITION: the summary row records a round"
    );
    let t = w.tactical(id);
    assert_eq!(
        (t.kind, t.phase),
        (BattleKind::Pvp, Phase::Deploying),
        "PRECONDITION: the battle is Deploying"
    );
    let label = "Deploying, summary of one round";
    assert_each_reads_only_its_own_ids(&fx, &w, id, &ids(&PAIR), &ids(&HIDE_B_PAIR), label);
    assert_each_reads_the_hidden_copy(&fx, &w, id, (2, 2), label);
}

/// A two-identity anchor whose battle closed while Deploying (summary: PvP, no round), with its
/// tactical row's kind `Practice`, and separately `Wild`, reaches each participant as stored: the
/// tactical kind decides a finished row.
///
/// WRONG IMPL KILLED: a Finished Practice or Wild row hidden; "two identities and zero rounds"
/// read without the kind.
#[test]
fn a_finished_non_pvp_tactical_row_on_a_two_identity_anchor_reaches_both_as_stored_wr261211b_e1() {
    for kind in [BattleKind::Practice, BattleKind::Wild] {
        let fx = fixture();
        let w = world(&fx);
        let id = hide_deploying(&fx, &w);
        crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), b());
        let label = format!("tactical kind {kind:?}, closed while Deploying");
        assert_closed_while_deploying(&w, id, &label);
        assert_stored_teams_whole(&w, id, &label);
        w.edit_tactical(id, |t| t.kind = kind);
        let t = w.tactical(id);
        assert_eq!(
            (
                t.kind,
                t.phase,
                summary_of(&w, id).map(|s| (s.kind, s.rounds))
            ),
            (kind, Phase::Finished, Some((BattleKind::Pvp, 0))),
            "{label}: fixture: a Finished row of that kind, its summary PvP with no round"
        );
        let stored = w.anchor(id).expect("the anchor exists");
        assert_eq!(
            (
                stored.player_identity,
                stored.opponent_identity,
                stored.party_monster_ids.clone(),
                stored.opponent_monster_ids.clone()
            ),
            (a(), b(), ids(&PAIR), ids(&HIDE_B_PAIR)),
            "{label}: PRECONDITION: the anchor names both players and holds both id lists"
        );
        assert_read_as_stored(&fx, &w, id, &[a(), b()], &label);
    }
}

// ===========================================================================
// mut-W3 — mutation-gate tests: what `store` persists, the wild turn through `ShellHooks`, the
// firing-row exception, and the pure helpers/guards a stepped scenario never discriminates
// ===========================================================================

/// A pack-1 battle on map 1 whose party is species 10 (Toxic Sting Light, skill 11), 1 and 3:
/// `u1` holds the first window; the wild (species 2, Territorial) stands two tiles south of it.
fn poison_trio(fx: &Fixture, w: &World<'_>) -> (u64, [u32; 3], u32) {
    w.join(a(), 1);
    w.seed_party(a(), &[(11, 10, 0, 200), (12, 1, 1, 190), (13, 3, 2, 180)]);
    let id = start(fx, a(), seed_for(1, Some(1)), None, T0);
    let party: Vec<u32> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.unit_id)
        .collect();
    let party: [u32; 3] = party
        .try_into()
        .expect("a pack-1 start fields the whole trio");
    let wild = w.side_units(id, SideRow::B)[0].unit_id;
    assert_eq!(w.tactical(id).turn_state, TurnState::Waiting(party[0]));
    seat_in_light_range(w, party[0], wild);
    (id, party, wild)
}

/// `(unit_id, entries, submitted_at_ms)` of every READY row of the battle, by unit.
fn ready_rows(w: &World<'_>, id: u64) -> Vec<(u32, Vec<QueuedAction>, i64)> {
    let mut rows: Vec<_> = w
        .queues_of(id)
        .into_iter()
        .map(|q| (q.unit_id, q.entries, q.submitted_at_ms))
        .collect();
    rows.sort_by_key(|r| r.0);
    rows
}

/// Every column `store` writes back from a stepped battle lands in the rows, with the values the
/// scenario's own inputs dictate (all expected values are literals): a pre-queue stamps its
/// time, a changed plan replaces entries AND stamp, an identical resubmit keeps the old stamp;
/// a live Toxic Sting persists the status; a live Move persists x, y and strides; a committed
/// End with AP left persists Guard.
#[test]
fn store_persists_every_stepped_unit_and_queue_column_with_literal_values_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let (id, [u1, u2, u3], wild) = poison_trio(&fx, &w);
    let (t1, t2, t3, t4, t5, t6) = (
        T0 + 1_000,
        T0 + 2_000,
        T0 + 3_000,
        T0 + 4_000,
        T0 + 5_000,
        T0 + 6_000,
    );
    let end = QueuedAction::EndTurn;

    // Pre-queues: two READY rows (so a wrong-row lookup finds a stranger's plan).
    submit(&fx, a(), t1, id, u2, vec![step(3, 2)]).expect("pre-queue u2");
    submit(&fx, a(), t1, id, u3, vec![end]).expect("pre-queue u3");
    assert_eq!(
        ready_rows(&w, id),
        vec![(u2, vec![step(3, 2), end], t1), (u3, vec![end], t1)],
        "inserted: the plan plus the appended End, stamped with the submit time"
    );
    // A changed plan replaces the entries and bumps the stamp ...
    submit(&fx, a(), t2, id, u2, vec![end]).expect("replace u2's plan");
    assert_eq!(
        ready_rows(&w, id),
        vec![(u2, vec![end], t2), (u3, vec![end], t1)],
        "changed plan: new entries, new stamp; the other row untouched"
    );
    // ... an identical resubmit keeps the old stamp.
    submit(&fx, a(), t3, id, u2, vec![end]).expect("resubmit u2's plan");
    assert_eq!(
        ready_rows(&w, id),
        vec![(u2, vec![end], t2), (u3, vec![end], t1)],
        "identical plan: nothing moves, the stamp stays t2"
    );

    // u1's two live Moves, east then south: position and strides land in the row (AP 2 of 6 left).
    submit(&fx, a(), t4, id, u1, vec![step(2, 1)]).expect("live Move east");
    submit(&fx, a(), t5, id, u1, vec![step(2, 2)]).expect("live Move south");
    let moved = w.unit(u1);
    assert_eq!(
        (moved.x, moved.y, moved.strides_used, moved.ap, moved.guard),
        (2, 2, 2, 2, false),
        "u1 stands on (2, 2) having spent two strides; no Guard mid-turn"
    );

    // u1's last 2 AP: a Toxic Sting (the wild is two tiles away). The wild's row carries Poison
    // and the lost HP (20 - 4 for the sting - 2 for the end-of-round Poison tick). The spent turn ends: u2 and u3 then execute their READY End
    // with AP to spare (Guard granted), and the wild takes its turn.
    let light_u1 = light(&w.unit(u1), wild);
    submit(&fx, a(), t6, id, u1, vec![light_u1]).expect("live Toxic Sting");
    let hit = w.unit(wild);
    assert_eq!(
        (hit.status, hit.cur_hp),
        (Some(game_core::StatusEffect::Poison), 14),
        "the status the attack applied is persisted"
    );
    assert_eq!(
        (w.unit(u1).guard, w.unit(u2).guard, w.unit(u3).guard),
        (false, true, true),
        "u1 attacked (no Guard); u2 and u3 ended with 6 AP unspent (Guard)"
    );
    assert!(w.queues_of(id).is_empty(), "the READY rows were consumed");
}

/// The wild's turn runs through `ShellHooks::plan_ai`: after the party ends, the wild (a
/// Territorial species-2 two tiles from `u1`) attacks. Party HP is 300 with 250 defences, so
/// every landed hit costs exactly the 1-HP floor.
#[test]
fn the_wild_attacks_through_shell_hooks_plan_ai_after_the_party_ends_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    let party_hp = |w: &World<'_>| w.unit(live.u1).cur_hp + w.unit(live.u2).cur_hp;
    assert_eq!(party_hp(&w), 600, "PRECONDITION: the party is unhurt");
    submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    )
    .expect("pre-queue u2's End");
    submit(
        &fx,
        a(),
        T0 + 2_000,
        live.id,
        live.u1,
        vec![QueuedAction::EndTurn],
    )
    .expect("u1 ends live");

    let wild_attacks = w
        .events_of(live.id)
        .into_iter()
        .filter(|e| matches!(&e.payload, EventPayload::Executed(x) if x.attacker == live.wild))
        .count();
    assert_eq!(wild_attacks, 1, "the wild took its one attack");
    assert!(
        party_hp(&w) < 600,
        "the wild's hit landed on the party: {}",
        party_hp(&w)
    );
}

/// A pre-queued Recruit is admitted only for a unit whose `battle_unit` row names an owner
/// (`ShellHooks::recruit_headroom` over `owner_of`): the owned `u2` is accepted; `u3`, whose
/// owner column is cleared (a consistent row edit), is refused `NoHeadroom` and nothing is
/// written.
#[test]
fn a_recruit_needs_a_unit_row_with_an_owner_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let (id, [_, u2, u3], wild) = poison_trio(&fx, &w);
    w.edit_unit(u3, |u| u.owner = None);
    let recruit = QueuedAction::Recruit(RecruitAction {
        target: wild,
        bait: None,
    });

    let before = w.snapshot();
    assert_eq!(
        submit(&fx, a(), T0 + 1_000, id, u3, vec![recruit]),
        Err("submit_queue: NoHeadroom".to_string()),
        "no owner row, no headroom"
    );
    assert_eq!(changed(&before, &w.snapshot()), none());

    submit(&fx, a(), T0 + 1_000, id, u2, vec![recruit]).expect("the owned unit has headroom");
    assert_eq!(
        ready_rows(&w, id),
        vec![(u2, vec![recruit, QueuedAction::EndTurn], T0 + 1_000)]
    );
}

/// READY rows are keyed by an owner: a plan the engine accepts for a unit whose row names no
/// owner is not stored, while an owned unit's plan beside it is.
#[test]
fn a_plan_for_a_unit_without_an_owner_row_is_not_stored_as_a_ready_row_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let (id, [_, u2, u3], _) = poison_trio(&fx, &w);
    w.edit_unit(u3, |u| u.owner = None);
    let end = QueuedAction::EndTurn;
    submit(&fx, a(), T0 + 1_000, id, u3, vec![end]).expect("the engine accepts the plan");
    assert_eq!(ready_rows(&w, id), vec![], "no owner, no READY row");
    submit(&fx, a(), T0 + 2_000, id, u2, vec![end]).expect("pre-queue u2");
    assert_eq!(ready_rows(&w, id), vec![(u2, vec![end], T0 + 2_000)]);
}

/// An expired PvP window is an auto-pass strike on the acting side's clock row, and the
/// firing deadline row is the one deadline row the module leaves alone (the runtime deletes
/// it): the stale window row goes, the next unit's window is armed. The firing row carries an
/// id no other row has.
#[test]
fn an_expired_pvp_window_persists_the_strike_and_spares_only_the_firing_deadline_row_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let stale = w.only_deadline(live.id);
    let deadline = w
        .clock_of(live.id, SideRow::A)
        .deadline_ms
        .expect("an open window");
    let firing = TacticalDeadlineSched {
        scheduled_id: 9_901,
        ..deadline_args(&stale)
    };
    w.deadlines.seed(&firing);
    assert_eq!(
        w.clock_of(live.id, SideRow::A).autopass_count,
        0,
        "PRECONDITION"
    );

    assert_eq!(fire_deadline(&fx, deadline, deadline_args(&firing)), Ok(()));

    assert_eq!(
        w.clock_of(live.id, SideRow::A).autopass_count,
        1,
        "the first expiry is strike 1"
    );
    assert_eq!(
        w.tactical(live.id).turn_state,
        TurnState::Waiting(live.a[1])
    );
    let mut rows: Vec<(u64, u32, u32)> = w
        .deadlines_of(live.id)
        .iter()
        .map(|r| (r.scheduled_id, r.unit_id, r.window_seq))
        .collect();
    rows.sort_unstable();
    assert_eq!(
        rows.len(),
        2,
        "the firing row and the next unit's fresh window: {rows:?}"
    );
    assert!(
        rows.contains(&(9_901, live.a[0], stale.window_seq)),
        "the firing row survives: {rows:?}"
    );
    assert!(
        rows.iter()
            .any(|&(sid, unit, _)| sid != 9_901 && unit == live.a[1]),
        "the next unit's window is armed under a fresh id: {rows:?}"
    );
    assert!(
        rows.iter().all(|&(sid, _, _)| sid != stale.scheduled_id),
        "the stale window row is gone: {rows:?}"
    );
}

/// A fired round boundary that finishes the battle leaves exactly the firing ADVANCE row of the
/// battle standing; every other advance row is swept.
#[test]
fn a_finishing_advance_fire_leaves_exactly_its_own_advance_row_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    seed_round_two_boundary(&w, live.id);
    let t1 = T0 + 50_000;
    submit(&fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee])
        .expect("a Flee pre-queued during Advancing");
    let boundary = TacticalAdvanceSched {
        scheduled_id: 9_701,
        scheduled_at: time(t1),
        battle_id: live.id,
        round: 2,
    };
    w.advances.seed(&advance_args(&boundary));
    w.advances.seed(&TacticalAdvanceSched {
        scheduled_id: 9_702,
        ..advance_args(&boundary)
    });

    assert_eq!(fire_advance(&fx, t1 + 1_000, boundary), Ok(()));

    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::Fled,
        "the fired round executed the READY Flee"
    );
    let left: Vec<u64> = w
        .advances_of(live.id)
        .iter()
        .map(|r| r.scheduled_id)
        .collect();
    assert_eq!(left, vec![9_701], "only the firing advance row is left");
}

// --- pure helpers and guards, asserted directly with literal oracles ---------------------------

#[test]
fn side_index_is_a_zero_and_b_one_mutw3() {
    assert_eq!(super::side_index(Side::A), 0);
    assert_eq!(super::side_index(Side::B), 1);
}

/// Who the sender is on an anchor: the player is A, a real opponent is B, a stranger is nobody,
/// the wild sentinel is never a sender, and a practice battle naming one identity twice is A.
#[test]
fn side_of_sender_resolves_player_opponent_stranger_wild_and_practice_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let wild_anchor = w.anchor(live.id).expect("anchor");
    assert_eq!(wild_anchor.opponent_identity, crate::WILD_IDENTITY);
    let c = Identity::from_byte_array([0xC3; 32]);

    assert_eq!(super::side_of_sender(&wild_anchor, a()), Some(Side::A));
    assert_eq!(super::side_of_sender(&wild_anchor, b()), None, "a stranger");
    assert_eq!(
        super::side_of_sender(&wild_anchor, crate::WILD_IDENTITY),
        None,
        "the wild sentinel never acts as a sender"
    );

    let mut pvp = wild_anchor.clone();
    pvp.opponent_identity = b();
    assert_eq!(super::side_of_sender(&pvp, a()), Some(Side::A));
    assert_eq!(super::side_of_sender(&pvp, b()), Some(Side::B));
    assert_eq!(super::side_of_sender(&pvp, c), None, "a third identity");

    let mut practice = wild_anchor;
    practice.opponent_identity = a();
    assert_eq!(super::side_of_sender(&practice, a()), Some(Side::A));
    assert_eq!(super::side_of_sender(&practice, b()), None);
}

/// `prev_of` lists exactly the units at full HP (the single-hit KO telemetry's baseline).
#[test]
fn prev_of_lists_only_the_units_at_full_hp_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let mut tb = loaded(&fx, live.id, T0);
    for u in &mut tb.state.units {
        if u.id == live.u2 {
            u.cur_hp -= 1;
        }
    }
    let mut full = super::prev_of(&tb).full_hp;
    full.sort_unstable();
    assert_eq!(
        full,
        vec![live.u1, live.wild],
        "u2 is hurt, the others are full"
    );
}

#[test]
fn tactics_content_zone_finds_the_zone_with_that_id_mutw3() {
    let content = super::content().expect("tactics content loads");
    let zones = load_tactics_zones().expect("tactics zone content loads");
    assert!(
        zones.len() >= 2,
        "PRECONDITION: more than one zone to pick between"
    );
    for z in &zones {
        assert_eq!(
            content
                .zone(z.zone_id)
                .expect("a content zone resolves")
                .zone_id,
            z.zone_id
        );
    }
    assert_eq!(
        content.zone(u32::MAX).err(),
        Some(format!("no tactics zone for zone {}", u32::MAX))
    );
}

/// The server's `battle_unit` join is game-core's `tactics::unit_kit` — for every
/// content species with a kit (game-core's `build_kits` over the loaded registries is the roster),
/// at a level and stats that are not the species' own; an unknown species is the documented `Err`.
///
/// WRONG IMPL KILLED: a server join that drifts from game-core's (game-core's own test pins that
/// join to a literal) — light/heavy swapped, the species' base stats or a fixed level instead of
/// the arguments, the movement class defaulted; an unknown species joined to a default kit or
/// refused with a different message.
#[test]
fn unit_kit_of_a_content_species_equals_the_game_core_join() {
    let content = super::content().expect("tactics content loads");
    let species = game_core::load_species().expect("species RON");
    let skills = game_core::load_skills().expect("skills RON");
    let kits = game_core::tactics::build_kits(&species, &skills).expect("the live join");
    assert!(
        kits.len() >= 20,
        "ANTI-VACUITY: the whole kit roster, got {}",
        kits.len()
    );
    let mut joined = 0_usize;
    for kit in &kits {
        let sp = species
            .iter()
            .find(|s| s.id == kit.species_id)
            .expect("a kit's species row");
        let level = 47_u8;
        let stats = StatBlock {
            hp: sp.base_stats.hp + 101,
            attack: sp.base_stats.attack + 3,
            defense: sp.base_stats.defense + 5,
            speed: sp.base_stats.speed + 7,
            sp_attack: sp.base_stats.sp_attack + 11,
            sp_defense: sp.base_stats.sp_defense + 13,
        };
        assert_ne!(
            stats, sp.base_stats,
            "fixture: the argument stats are not the species' own base stats"
        );
        assert_eq!(
            content.unit_kit(kit.species_id, level, stats),
            Ok(game_core::tactics::unit_kit(sp, kit, level, stats)),
            "species {}: the server's join is game-core's",
            kit.species_id
        );
        joined += 1;
    }
    assert_eq!(joined, kits.len(), "every kit species was joined");
    assert_eq!(
        content.unit_kit(9999, 5, species[0].base_stats).err(),
        Some("species 9999 not in content".to_string()),
        "an unknown species is refused"
    );
}

/// A stored plan may hold exactly `MAX_STORED_ENTRIES` (3 actions + End): the bound is
/// inclusive, one more is refused.
#[test]
fn submit_queue_accepts_exactly_the_stored_entry_cap_and_refuses_one_more_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let four = vec![
        step(3, 2),
        light(&w.unit(live.u2), live.wild),
        step(3, 3),
        QueuedAction::EndTurn,
    ];
    submit(&fx, a(), T0 + 1_000, live.id, live.u2, four.clone())
        .expect("four entries (move, Light, move: 6 AP, plus End) are within the cap");
    assert_eq!(
        ready_rows(&w, live.id),
        vec![(live.u2, four.clone(), T0 + 1_000)]
    );

    let mut five = four;
    five.push(QueuedAction::EndTurn);
    assert_eq!(
        submit(&fx, a(), T0 + 2_000, live.id, live.u2, five),
        Err("too many entries".to_string())
    );
}

/// The default formation deploys only conscious monsters: a fainted party member is left out.
#[test]
fn the_default_formation_leaves_a_fainted_party_member_out_mutw3() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    let mut fainted = party_monster(a(), (11, 1, 0, 200));
    fainted.current_hp = 0;
    w.seed_monster(&fainted);
    w.seed_party(a(), &[(12, 3, 1, 190), (13, 2, 2, 180)]);
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    let deployed: Vec<Option<u64>> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.monster_id)
        .collect();
    assert_eq!(
        deployed,
        vec![Some(12), Some(13)],
        "the conscious monsters, in party order"
    );
}

/// The 24 h sweep keeps a battle while its tactical row is unfinished AND its anchor is
/// ongoing, and sweeps in every other combination.
#[test]
fn battle_gc_sweeps_unless_the_battle_is_both_unfinished_and_ongoing_mutw3() {
    for (phase, outcome, swept) in [
        (Phase::Active, BattleOutcome::Ongoing, false),
        (Phase::Active, BattleOutcome::SideBWins, true),
        (Phase::Finished, BattleOutcome::Ongoing, true),
        (Phase::Finished, BattleOutcome::SideBWins, true),
    ] {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        w.edit_tactical(live.id, |t| t.phase = phase);
        let mut anchor = w.anchor(live.id).expect("anchor");
        anchor.state.outcome = outcome;
        assert_eq!(w.battles.remove(live.id), 1);
        w.battles.seed(&anchor);
        let gc = BattleGcSched {
            scheduled_id: 9_801,
            scheduled_at: time(T0 + 10_000),
            battle_id: live.id,
        };
        assert_eq!(fire_gc(&fx, T0 + 10_000, gc), Ok(()));
        assert_eq!(
            w.units_of(live.id).is_empty(),
            swept,
            "phase {phase:?}, outcome {outcome:?}: swept == {swept}"
        );
    }
}

/// The per-wild species/level roll is seeded from the individuality seed mixed with the spawn
/// salt: pinned for 12 wilds against values derived outside the module (splitmix64 of
/// `wild_seed ^ 0x5BA70E5EED11C0DE`, high word, rolled through game-core's `resolve_spawn` on
/// zone 0's table at lead level 5).
#[test]
fn the_spawn_roll_seed_mix_pins_the_wild_species_and_levels_of_known_encounters_mutw3() {
    let cases: [(u64, [(u32, u8); 3]); 4] = [
        (0xDEAD_BEEF, [(2, 3), (3, 4), (3, 7)]),
        (0x0123_4567_89AB_CDEF, [(1, 4), (2, 3), (1, 6)]),
        (7777, [(3, 6), (1, 4), (1, 4)]),
        (0xFEED_FACE_0000_0010, [(2, 3), (2, 7), (1, 7)]),
    ];
    for (encounter_seed, want) in cases {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        w.seed_party(a(), &TRIO);
        let id = start(&fx, a(), encounter_seed, Some(3), T0);
        let got: Vec<(u32, u8)> = w
            .wild_units_of(id)
            .iter()
            .map(|x| (x.species_id, x.level))
            .collect();
        assert_eq!(got, want, "encounter seed {encounter_seed:#x}");
    }
}

/// Under the PvP ruleset side B's clock row is load-bearing (its windows, idle time and strikes
/// live there): a PvP battle whose side-B row is gone does not load, so a submit is refused with
/// the loader's text and writes nothing — it never plays on with a blank side-B clock.
///
/// kills: `replace match guard tactical.kind.uses_pvp_rules() with false in load` (the missing row
/// read as `ClockState::default()`: the submit is accepted and B's strikes restart from zero).
#[test]
fn a_pvp_battle_missing_its_side_b_clock_row_refuses_to_load() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let clock_b = w.clock_of(live.id, SideRow::B);
    assert_eq!(
        w.clocks.remove(clock_b.clock_id),
        1,
        "PRECONDITION: side B's clock row is removed"
    );
    let before = w.snapshot();
    assert_eq!(
        submit(
            &fx,
            a(),
            T0 + 10_000,
            live.id,
            live.a[0],
            vec![QueuedAction::EndTurn],
        ),
        Err(format!("battle {} has no side-B clock row", live.id))
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "the refused submit writes nothing"
    );
}

/// Each side's consciousness guard answers for its own side before anything later can: with BOTH
/// parties fainted the challenger's message wins, and a fainted opponent party is refused as such
/// even when one of its monsters names a species content no longer carries (the control arm: the
/// same party, conscious, is refused by the species lookup).
///
/// kills: `replace > with >= in start_pvp_tactical`, both guards. The challenger guard vacuous: the
/// both-fainted start answers "opponent party has no conscious monster". The opponent guard
/// vacuous: the fainted, unknown-species party answers "species 9999 not in content".
#[test]
fn start_pvp_tactical_reports_each_unconscious_side_ahead_of_every_later_check() {
    let (pa, pb) = (ids(&PAIR), ids(&B_PAIR));
    assert_pvp_start_refused(
        "both parties fainted",
        (a(), &pa),
        (b(), &pb),
        2,
        "challenger party has no conscious monster",
        |_, w| {
            for mid in [11, 12, 21, 22] {
                w.edit_monster(mid, |m| m.current_hp = 0);
            }
        },
    );
    assert_pvp_start_refused(
        "CONTROL: a conscious opponent party with an unknown species",
        (a(), &pa),
        (b(), &pb),
        2,
        "species 9999 not in content",
        |_, w| w.edit_monster(21, |m| m.species_id = 9999),
    );
    assert_pvp_start_refused(
        "a fainted opponent party with an unknown species",
        (a(), &pa),
        (b(), &pb),
        2,
        "opponent party has no conscious monster",
        |_, w| {
            w.edit_monster(21, |m| m.species_id = 9999);
            for mid in [21, 22] {
                w.edit_monster(mid, |m| m.current_hp = 0);
            }
        },
    );
}

/// In a Practice battle the one player acts for whichever side the named unit is on: a pre-queue
/// for a side-B unit is stored for that unit, a cancel deletes it, and the unit's live turn is the
/// player's to end — while side A's waiting unit keeps its window throughout.
///
/// kills: `replace == with != in sender_side` (a Practice sender resolved through the anchor, so
/// always side A: every side-B call is refused); `replace == with != in submit_queue` and
/// `replace == with != in cancel_queue` (the side read off some OTHER unit's row — side A's first
/// unit here — so the side-B submit / cancel is refused).
#[test]
fn a_practice_player_queues_cancels_and_plays_a_side_b_unit_as_side_b() {
    let fx = fixture();
    let w = world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    assert_eq!(w.tactical(id).kind, BattleKind::Practice);
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("side A staged");
    deploy(&fx, a(), T0 + 3_000, id, vec![pick(13, 0), pick(14, 1)])
        .expect("side B staged: the reveal");
    let side = |s: SideRow| -> Vec<u32> { w.side_units(id, s).iter().map(|u| u.unit_id).collect() };
    let (ua, ub) = (side(SideRow::A), side(SideRow::B));
    assert_eq!(
        (ua.len(), ub.len()),
        (2, 2),
        "PRECONDITION: both sides deployed"
    );
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(ua[0]),
        "PRECONDITION: side A's fastest unit holds the first window"
    );

    assert_eq!(
        submit(&fx, a(), T0 + 4_000, id, ub[0], vec![QueuedAction::EndTurn]),
        Ok(()),
        "the pre-queue for a side-B unit is accepted"
    );
    let stored: Vec<u32> = w.queues_of(id).iter().map(|q| q.unit_id).collect();
    assert_eq!(stored, vec![ub[0]], "the READY row is the side-B unit's");

    assert_eq!(
        cancel(&fx, a(), T0 + 5_000, id, ub[0]),
        Ok(()),
        "the cancel for a side-B unit is accepted"
    );
    assert!(w.queues_of(id).is_empty(), "the READY row is deleted");
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(ua[0]),
        "side A's window is untouched by the side-B pre-queue and cancel"
    );

    for (i, unit) in [ua[0], ua[1]].into_iter().enumerate() {
        let t = T0 + 6_000 + 1_000 * i64::try_from(i).expect("a small index");
        submit(&fx, a(), t, id, unit, vec![QueuedAction::EndTurn]).expect("side A ends its turn");
    }
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(ub[0]),
        "PRECONDITION: side B's fastest unit holds the window"
    );
    assert_eq!(
        submit(&fx, a(), T0 + 8_000, id, ub[0], vec![QueuedAction::EndTurn]),
        Ok(()),
        "the live submit for the waiting side-B unit is accepted"
    );
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(ub[1]),
        "the side-B unit's turn ended and the next unit holds the window"
    );
}

// bt-16 (BT16.1): `dev_start_tactical_wild_admits_only_the_player_and_the_module_owner_mutw3` was
// deleted with its subject — the `dev_start_tactical_wild` reducer is deleted by BT16.1; the live
// wild start is `movement_tick`'s grass trigger (no caller-named player). Surviving checks:
// `nh_accept_challenge_is_target_only_and_opens_the_battle` (now
// `nh_accept_challenge_is_target_only_and_opens_a_tactical_pvp_battle_bt16_1`), the `EXPECTED_GATED`
// census (privacy_enforcement_tests.rs),
// `start_pvp_tactical_refuses_bad_formats_overlaps_unconscious_sides_and_busy_players_bt14_1`,
// `start_pvp_tactical_accepts_a_side_with_one_conscious_monster_which_then_deploys_alone_bt14_1`,
// and the movement-path `nh_movement_tick_opens_a_tactical_wild_battle_only_on_a_triggered_grass_step_bt16_1`.

// ===========================================================================
// A battle start keeps the walk state and sets the lock allowance
// ===========================================================================
//
// When a wild, PvP or Practice tactical battle starts, each battler's private `move_intent` row
// keeps its walk state and its `last_input_seq`, and its `lock_allowance` is set to what is left
// of two in-flight inputs after its accepted moves still to begin (0 ahead -> 2, 1 -> 1,
// 2 -> 0); a refused start leaves the row unchanged.
//
// The start functions write no `character` row: `movement_tick` publishes the walk.
// Oracles are whole rows (BSATN-compared through `enc`, as the snapshots are) and tiles.

/// A private move intent on `tile` of zone 0 whose latest `ahead` accepted moves (0, 1 or 2)
/// start after `T0`, the time the starts of these tests run at: `seq` the last accepted input
/// seq, carrying `lock_allowance`.
fn npd_intent_ahead(
    entity_id: u64,
    tile: (i32, i32),
    ahead: usize,
    seq: u64,
    lock_allowance: u8,
) -> crate::schema::MoveIntent {
    let (slot_start_ms, prev_slot_start_ms) = match ahead {
        0 => (T0 - 200, T0 - 400),
        1 => (T0 + 100, T0 - 100),
        2 => (T0 + 300, T0 + 100),
        _ => panic!("a row holds its latest two slots"),
    };
    crate::schema::MoveIntent {
        pos: Some(game_core::TilePos {
            x: tile.0,
            y: tile.1,
        }),
        slot_start_ms,
        slot_dur_ms: game_core::STEP_MS,
        prev_kind: Some(game_core::MoveKind::Step(Direction::South)),
        prev_slot_start_ms,
        ..npd_intent_allowing(entity_id, seq, lock_allowance)
    }
}

/// A private move intent with no walk state, carrying `lock_allowance`.
fn npd_intent_allowing(entity_id: u64, seq: u64, lock_allowance: u8) -> crate::schema::MoveIntent {
    crate::schema::MoveIntent {
        entity_id,
        last_input_seq: seq,
        lock_allowance,
        pending_relocation: None,
        held: None,
        held_until_ms: 0,
        pos: None,
        zone_id: 0,
        facing: game_core::Direction::South,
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
    }
}

/// Re-seed `entity_id`'s `move_intent` row with `lock_allowance` (a leftover from an earlier
/// battle), every other column as it is.
fn npd_set_allowance(w: &World<'_>, entity_id: u64, lock_allowance: u8) {
    let row = npd_intent_of(w, entity_id);
    assert_eq!(
        w.intents.remove(entity_id),
        1,
        "PRECONDITION: entity {entity_id} had one move_intent row"
    );
    w.intents.seed(&crate::schema::MoveIntent {
        lock_allowance,
        ..row
    });
}

/// `who` joined as `entity_id`, its character Idle on `tile` of zone 0 with `seq` acked, its
/// private row holding `ahead` accepted moves still to begin at `T0` ([`npd_intent_ahead`]).
fn npd_join_ahead(
    w: &World<'_>,
    who: Identity,
    entity_id: u64,
    tile: (i32, i32),
    ahead: usize,
    seq: u64,
) {
    w.players.seed(&Player {
        identity: who,
        entity_id,
        name: format!("p{entity_id}"),
        online: true,
        discriminator: 0,
        lead_level: 0,
    });
    w.characters.seed(&Character {
        entity_id,
        zone_id: crate::ZONE_0,
        tile_x: tile.0,
        tile_y: tile.1,
        facing: Direction::South,
        action: ActionState::Idle,
        move_started_at_ms: 0,
        sprite_id: 0,
        acked_seq: seq,
        written_at_ms: 0,
        held: false,
        encounter_hint: None,
    });
    w.intents
        .seed(&npd_intent_ahead(entity_id, tile, ahead, seq, 0));
}

fn npd_intent_of(w: &World<'_>, entity_id: u64) -> crate::schema::MoveIntent {
    w.intents
        .rows()
        .into_iter()
        .find(|r| r.entity_id == entity_id)
        .unwrap_or_else(|| panic!("entity {entity_id} has a move_intent row"))
}

fn npd_character_of(w: &World<'_>, entity_id: u64) -> Character {
    w.characters
        .rows()
        .into_iter()
        .find(|r| r.entity_id == entity_id)
        .unwrap_or_else(|| panic!("entity {entity_id} has a character row"))
}

/// The tactical world plus the two indexes `movement_tick` reads (`player.entity_id`,
/// `character.zone_id`).
fn npd_tick_world(fx: &Fixture) -> World<'_> {
    let w = world(fx);
    let _ = fx.table_keyed::<Player, u64>("player", "entity_id", |r| r.entity_id);
    let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
    let _ = fx.table_keyed::<crate::schema::EncounterBudget, u64>(
        "encounter_budget",
        "seen_entity_id",
        |r| r.seen_entity_id,
    );
    let _ = npd_budgets(fx);
    w
}

/// The `encounter_budget` table, keyed by its owner.
fn npd_budgets(fx: &Fixture) -> Handle<'_, crate::schema::EncounterBudget> {
    fx.table::<crate::schema::EncounterBudget>("encounter_budget", "identity", |r| r.identity)
        .writable()
        .unique()
}

/// One zone-0 `movement_tick` at `now`, run as the module (the tactical world's identity).
fn npd_tick(fx: &Fixture, now: i64) {
    let sched = crate::movement::MovementTickSchedule {
        id: 1,
        zone_id: 0,
        scheduled_at: ScheduleAt::Time(at(now)),
    };
    assert_eq!(
        fx.run_as_at(module(), at(now), |ctx| {
            crate::movement::movement_tick(ctx, sched)
        }),
        Ok(())
    );
}

/// A wild start called directly, pack 1 (auto-deploys through `materialize`) and a forced
/// pack 2 (Deploying), for a battler with 0, 1 and 2 accepted moves still to begin (seq 41) and
/// a leftover allowance from an earlier battle: the battler's `move_intent` row is afterwards
/// exactly the row it was with allowance 2 / 1 / 0; a bystander's intent (one move still to
/// begin, its own leftover) is unchanged; no `move_intent` row is added; no `character` row is
/// written.
///
/// kills: the walk state reset; the allowance left unset, left at the leftover, raised to it
/// (max) or lowered to it (min); the allowance equal to the count of moves still to begin; every
/// player's allowance set; the seq zeroed or bumped; a `character` write by the start; the
/// allowance set on one pack size only.
#[test]
fn a_wild_battle_start_keeps_the_seq_and_sets_the_allowance_from_the_moves_still_to_begin_wr261204j_1(
) {
    let paths: [(&str, u64, Option<u8>, Phase); 2] = [
        (
            "pack 1 (auto-deploy)",
            seed_for(1, Some(1)),
            None,
            Phase::Active,
        ),
        (
            "forced pack 2 (Deploying)",
            seed_for(4, None),
            Some(2),
            Phase::Deploying,
        ),
    ];
    // (moves still to begin, leftover allowance seeded before the start, allowance after the start)
    let aheads: [(usize, u8, u8); 3] = [(0, 0, 2), (1, 0, 1), (2, 2, 0)];
    for (path, seed, forced, phase) in paths {
        for (ahead, leftover, want) in aheads {
            let label = format!("{path}, {ahead} still to begin");
            let fx = fixture();
            let w = world(&fx);
            npd_join_ahead(&w, a(), 1, (0, 0), ahead, 41);
            npd_set_allowance(&w, 1, leftover);
            npd_join_ahead(&w, c(), 3, (2, 0), 1, 17);
            npd_set_allowance(&w, 3, 2);
            w.seed_party(a(), &PAIR);
            let characters_before = row_set(&w.characters.rows());
            let bystander_before = enc(&npd_intent_of(&w, 3));
            fx.reset_writes();

            let id = start(&fx, a(), seed, forced, T0);
            assert_eq!(
                w.tactical(id).phase,
                phase,
                "{label}: PRECONDITION: the start took the intended path"
            );

            assert_eq!(
                enc(&npd_intent_of(&w, 1)),
                enc(&npd_intent_ahead(1, (0, 0), ahead, 41, want)),
                "{label}: the battler keeps its walk state and seq, with allowance {want}"
            );
            assert_eq!(
                enc(&npd_intent_of(&w, 3)),
                bystander_before,
                "{label}: the bystander's intent is untouched"
            );
            assert_eq!(
                w.intents.rows().len(),
                2,
                "{label}: no move_intent row is added"
            );
            assert_eq!(
                (fx.writes_to("character"), row_set(&w.characters.rows())),
                (0, characters_before),
                "{label}: the start writes no character row"
            );
        }
    }
}

/// Starts for a battler with no `move_intent` row (wild) and with no `player` row (the PvP
/// opponent) insert no `move_intent` row; the other battler's row stays the only one.
///
/// kills: a missing row created by the start.
#[test]
fn a_battle_start_inserts_no_move_intent_row_for_a_battler_without_one() {
    {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        assert_eq!(
            w.intents.remove(1),
            1,
            "PRECONDITION: the joined player had a move_intent row"
        );
        w.seed_party(a(), &PAIR);
        start(&fx, a(), seed_for(1, Some(1)), None, T0);
        assert!(
            w.intents.rows().is_empty(),
            "wild: the start inserts no move_intent row"
        );
    }
    {
        let fx = fixture();
        let w = world(&fx);
        npd_join_ahead(&w, a(), 1, (0, 0), 1, 21);
        w.seed_party(a(), &PAIR);
        w.seed_party(b(), &B_PAIR);
        start_pvp(
            &fx,
            a(),
            &ids(&PAIR),
            b(),
            &ids(&B_PAIR),
            2,
            pvp_seed(7),
            T0,
        );
        let rows = w.intents.rows();
        assert_eq!(
            rows.iter().map(|r| r.entity_id).collect::<Vec<_>>(),
            vec![1],
            "pvp: only the challenger's row exists; the opponent without a player row gets none"
        );
    }
}

/// A refused direct wild start leaves the whole world unchanged, the two moves still to begin and
/// a leftover allowance of 1 (where a grant would write 0) included: an early guard (the whole party fainted) and the LATE refusal (the
/// deploy dry run refuses a zero-defense monster after the battle rows were inserted, and the
/// writer undoes them).
///
/// kills: an allowance write placed before the last fallible step.
#[test]
fn a_refused_wild_start_leaves_the_players_intent_and_the_world_as_they_were_np_d_1() {
    /// (label, routine (else a fault), the refusal's text (exact for routine, contained for a
    /// fault), the row corruption that triggers it).
    type Fault = (&'static str, bool, &'static str, fn(&mut Monster));
    let faults: [Fault; 2] = [
        (
            "early: the whole party fainted",
            true,
            crate::battle::NO_CONSCIOUS_MONSTER_REASON,
            |m| m.current_hp = 0,
        ),
        (
            "late: the deploy dry run refuses",
            false,
            "ZeroDefense",
            |m| m.stat_defense = 0,
        ),
    ];
    for (label, is_routine, reason, corrupt) in faults {
        let fx = fixture();
        let w = world(&fx);
        npd_join_ahead(&w, a(), 1, (0, 0), 2, 41);
        npd_set_allowance(&w, 1, 1);
        let mut m = party_monster(a(), (11, 1, 0, 200));
        corrupt(&mut m);
        w.seed_monster(&m);
        let before = w.snapshot();
        let got = fx.run_as_at(module(), at(T0), |ctx| {
            super::start_wild_tactical(ctx, a(), 7, 7, None)
        });
        let e = got.expect_err("the start is refused");
        if is_routine {
            assert_eq!(
                e,
                routine(reason),
                "{label}: refused as routine play for the intended reason"
            );
        } else {
            assert!(
                matches!(&e, WildStartRefusal::Fault(r) if r.contains(reason)),
                "{label}: refused as a fault for the intended reason, got {e:?}"
            );
        }
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "{label}: the refused start leaves every row, the intent row included"
        );
    }
}

/// A PvP start called directly keeps BOTH battlers' walk state and their own distinct seqs and
/// sets each battler's allowance from its own moves still to begin (challenger 1 ahead, leftover
/// 0 -> 1; opponent 2 ahead, leftover 2 -> 0; whole-row equality), while a third player's intent
/// (1 ahead, leftover 2) and every `character` row stay as they were.
///
/// kills: the walk state reset; the allowance set for the challenger only or the opponent only;
/// the two allowances swapped; the allowance only in the wild start; the seqs swapped, zeroed or
/// bumped; every player's allowance set; a character row written.
#[test]
fn a_pvp_battle_start_keeps_both_seqs_and_sets_each_battlers_allowance_wr261204j_1() {
    let fx = fixture();
    let w = world(&fx);
    npd_join_ahead(&w, a(), 1, (0, 0), 1, 21);
    npd_join_ahead(&w, b(), 2, (1, 0), 2, 34);
    npd_set_allowance(&w, 2, 2);
    npd_join_ahead(&w, c(), 3, (2, 0), 1, 55);
    npd_set_allowance(&w, 3, 2);
    w.seed_party(a(), &PAIR);
    w.seed_party(b(), &B_PAIR);
    let characters_before = row_set(&w.characters.rows());
    let bystander_before = enc(&npd_intent_of(&w, 3));
    fx.reset_writes();

    let id = start_pvp(
        &fx,
        a(),
        &ids(&PAIR),
        b(),
        &ids(&B_PAIR),
        2,
        pvp_seed(7),
        T0,
    );
    assert_eq!(
        w.tactical(id).kind,
        BattleKind::Pvp,
        "PRECONDITION: a PvP battle started"
    );

    for (who, want) in [
        ("challenger A", npd_intent_ahead(1, (0, 0), 1, 21, 1)),
        ("opponent B", npd_intent_ahead(2, (1, 0), 2, 34, 0)),
    ] {
        assert_eq!(
            enc(&npd_intent_of(&w, want.entity_id)),
            enc(&want),
            "{who}: the walk state and its own seq kept, allowance {}",
            want.lock_allowance
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 3)),
        bystander_before,
        "the third player's intent is untouched"
    );
    assert_eq!(w.intents.rows().len(), 3, "no move_intent row is added");
    assert_eq!(
        (fx.writes_to("character"), row_set(&w.characters.rows())),
        (0, characters_before),
        "the start writes no character row"
    );
}

/// A Practice start (one player on both sides, disjoint halves of one party) keeps that player's
/// walk state (one move still to begin) and seq and sets its allowance once: 1.
///
/// kills: the allowance keyed on `challenger != opponent`; a grant per side that subtracts the
/// move still to begin twice (0); a second grant computed from the first (or added to it); the
/// allowance missing from the PvP start; the walk state reset.
#[test]
fn a_practice_battle_start_keeps_the_players_seq_and_sets_its_allowance_once_wr261204j_1() {
    let fx = fixture();
    let w = world(&fx);
    npd_join_ahead(&w, a(), 1, (0, 0), 1, 21);
    w.seed_party(a(), &A_TRIO);
    let characters_before = row_set(&w.characters.rows());
    fx.reset_writes();

    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13], 2, pvp_seed(7), T0);
    assert_eq!(
        w.tactical(id).kind,
        BattleKind::Practice,
        "PRECONDITION: a Practice battle started"
    );
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        enc(&npd_intent_ahead(1, (0, 0), 1, 21, 1)),
        "the player's walk state and seq kept, allowance 1"
    );
    assert_eq!(
        (fx.writes_to("character"), row_set(&w.characters.rows())),
        (0, characters_before),
        "the start writes no character row"
    );
}

/// A refused PvP start leaves the whole world unchanged, both battlers' one move still to begin
/// and both leftover allowances (2, where a grant would write 1) included, for two refusals: the opponent's whole
/// party fainted, and the LAST guard before the `battle` insert (an opponent party monster whose
/// species the content does not carry, refused while the anchor's sides are built). On the real
/// host a refused `accept_challenge` is rolled back; the native host has no rollback, so this
/// guards the ORDERING (every `move_intent` write after the last fallible step).
///
/// kills: an allowance write placed before the last fallible step, including one placed
/// after the conscious-party guards but before the anchor's sides are built.
#[test]
fn a_refused_pvp_start_leaves_both_intents_and_the_world_as_they_were_np_d_3() {
    const UNKNOWN_SPECIES: u32 = 60_000;
    assert!(
        game_core::load_species()
            .expect("species content loads")
            .iter()
            .all(|s| s.id != UNKNOWN_SPECIES),
        "PRECONDITION: the content carries no species {UNKNOWN_SPECIES}"
    );
    type Refusal = (&'static str, fn(&World<'_>), String);
    let refusals: [Refusal; 2] = [
        (
            "the opponent's whole party fainted",
            |w| {
                for mid in [21, 22] {
                    w.edit_monster(mid, |m| m.current_hp = 0);
                }
            },
            "opponent party has no conscious monster".to_string(),
        ),
        (
            "an opponent party monster's species is not in the content",
            |w| w.edit_monster(22, |m| m.species_id = UNKNOWN_SPECIES),
            format!("species {UNKNOWN_SPECIES} not in content"),
        ),
    ];
    for (label, corrupt, reason) in refusals {
        let fx = fixture();
        let w = world(&fx);
        npd_join_ahead(&w, a(), 1, (0, 0), 1, 21);
        npd_join_ahead(&w, b(), 2, (1, 0), 1, 34);
        npd_set_allowance(&w, 1, 2);
        npd_set_allowance(&w, 2, 2);
        w.seed_party(a(), &PAIR);
        w.seed_party(b(), &B_PAIR);
        corrupt(&w);
        let before = w.snapshot();
        let got = try_start_pvp(
            &fx,
            a(),
            &ids(&PAIR),
            b(),
            &ids(&B_PAIR),
            2,
            pvp_seed(7),
            T0,
        );
        assert_eq!(got, Err(reason), "{label}: refused for the intended reason");
        for (entity_id, tile, seq) in [(1u64, (0, 0), 21u64), (2, (1, 0), 34)] {
            assert_eq!(
                enc(&npd_intent_of(&w, entity_id)),
                enc(&npd_intent_ahead(entity_id, tile, 1, seq, 2)),
                "{label}: entity {entity_id}'s whole move_intent row, leftover allowance 2 kept"
            );
        }
        assert_eq!(
            changed(&before, &w.snapshot()),
            none(),
            "{label}: the refused start leaves every row, both intent rows included"
        );
    }
}

// ===========================================================================
// Whiteout: a battle that leaves a party with no conscious monster heals it and relocates
// ===========================================================================
//
// When a battle finishes and a participant's party (every monster with a party slot) has no
// conscious monster, the finish heals that party in full and sets `pending_relocation` on the
// player's `move_intent` row; the zone's next `movement_tick` puts the character Idle on the
// destination tile (shipped: zone 0 tile (8, 3)) and clears the request.
// Oracles are whole rows (BSATN-compared through `enc`) and the snapshot's changed-table list.

/// The shipped whiteout destination: zone 0 tile (8, 3).
const WO_DESTINATION: crate::schema::Relocation = crate::schema::Relocation {
    zone_id: 0,
    tile_x: 8,
    tile_y: 3,
};

/// The monster id of A's Storage monster in `wo_wild_ko_armed`.
const WO_STORAGE: u64 = 13;

/// The tables a whiteout test reads beyond the tick world: the zone tick schedule a relocation
/// arms, and the heal cooldown a whiteout never writes.
struct WoTables<'a> {
    ticks: Handle<'a, crate::movement::MovementTickSchedule, u64>,
    heals: Handle<'a, crate::schema::HealCooldown>,
}

/// `npd_tick_world` plus `movement_tick_schedule` (registered as `movement_tests.rs` does) and
/// `heal_cooldown` (registered as `monster_mgmt_tests.rs` does).
fn wo_world(fx: &Fixture) -> (World<'_>, WoTables<'_>) {
    let w = npd_tick_world(fx);
    let tables = WoTables {
        ticks: fx
            .table_keyed::<crate::movement::MovementTickSchedule, u64>(
                "movement_tick_schedule",
                "id",
                |r| r.id,
            )
            .writable()
            .scannable()
            .unique()
            .auto_inc(|r| r.id, |r, v| r.id = v),
        heals: fx
            .table::<crate::schema::HealCooldown>("heal_cooldown", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
    };
    (w, tables)
}

/// PRECONDITION: the shipped heal-location registry holds one location, id 1 on zone 0 tile
/// (8, 3), the destination every whiteout of these tests expects.
fn wo_assert_shipped_destination() {
    let shipped: Vec<(u32, u32, i32, i32)> = crate::content_cache::cached_heal_locations()
        .expect("the shipped heal locations load")
        .iter()
        .map(|d| (d.location_id, d.zone_id, d.tile_x, d.tile_y))
        .collect();
    assert_eq!(
        shipped,
        vec![(1, 0, 8, 3)],
        "PRECONDITION: one shipped heal location, id 1 on zone 0 tile (8, 3)"
    );
}

/// `row` with the whiteout request set: `pending_relocation` = zone 0 tile (8, 3), every other
/// column as it is.
fn wo_requested(row: crate::schema::MoveIntent) -> crate::schema::MoveIntent {
    crate::schema::MoveIntent {
        pending_relocation: Some(WO_DESTINATION),
        ..row
    }
}

/// `(monster.current_hp, monster_pub.current_hp)` of monster `id`.
fn wo_hp(w: &World<'_>, id: u64) -> (u16, u16) {
    (w.monster(id).current_hp, w.monster_pub(id).current_hp)
}

/// Asserts the tick relocated `before`'s character: zone 0 tile (8, 3), Idle,
/// `acked_seq == seq`, facing and every other column as `before` had them
/// (`move_started_at_ms` is not compared); its intent row stands Idle on that tile with
/// `last_input_seq: seq`, `lock_allowance: 0`, and no request, hold or pending effect.
fn wo_assert_relocated(w: &World<'_>, label: &str, before: Character, seq: u64) {
    let entity_id = before.entity_id;
    let after = npd_character_of(w, entity_id);
    assert_eq!(
        (
            after.zone_id,
            after.tile_x,
            after.tile_y,
            after.action,
            after.acked_seq
        ),
        (0, 8, 3, ActionState::Idle, seq),
        "{label}: the character stands Idle on zone 0 tile (8, 3) with acked_seq {seq}"
    );
    let want = Character {
        zone_id: 0,
        tile_x: 8,
        tile_y: 3,
        action: ActionState::Idle,
        acked_seq: seq,
        move_started_at_ms: after.move_started_at_ms,
        written_at_ms: after.written_at_ms,
        ..before
    };
    assert_eq!(
        enc(&after),
        enc(&want),
        "{label}: facing, sprite and entity are as they were"
    );
    let row = npd_intent_of(w, entity_id);
    assert_eq!(
        (
            row.pos,
            row.zone_id,
            row.action,
            row.last_input_seq,
            row.lock_allowance,
            row.pending_relocation,
            row.held,
            row.pending_effect
        ),
        (
            Some(game_core::TilePos { x: 8, y: 3 }),
            0,
            ActionState::Idle,
            seq,
            0,
            None,
            None,
            None
        ),
        "{label}: the intent row stands Idle on the tile: seq {seq}, no allowance, no request"
    );
}

/// A joined (entity 1, zone 0 tile (0, 0)) with monster 11 conscious in party slot 0, monster 12
/// in party slot 1 at 0 HP since before the battle, and Storage monster 13 at 40 of 300 HP. A
/// pack-1 wild battle on map 1 fields monster 11 alone as `u1`, which holds the first window at
/// 1 HP with First-Stand spent; the wild sits in Light range of it and the next two rolls of the
/// battle's stream are steered to `% 100 == 0`, so the wild's attack lands. Returns
/// `(battle_id, u1)`.
fn wo_wild_ko_armed(fx: &Fixture, w: &World<'_>) -> (u64, u32) {
    w.join(a(), 1);
    w.seed_monster(&party_monster(a(), PAIR[0]));
    let mut fainted = party_monster(a(), PAIR[1]);
    fainted.current_hp = 0;
    w.seed_monster(&fainted);
    let mut stored = party_monster(a(), (WO_STORAGE, 2, crate::PARTY_SLOT_NONE, 160));
    stored.current_hp = 40;
    w.seed_monster(&stored);
    let id = start(fx, a(), seed_for(1, Some(1)), None, T0);
    let fielded: Vec<Option<u64>> = w
        .side_units(id, SideRow::A)
        .iter()
        .map(|u| u.monster_id)
        .collect();
    assert_eq!(
        fielded,
        vec![Some(11)],
        "PRECONDITION: the conscious party monster is fielded alone"
    );
    let u1 = w.side_units(id, SideRow::A)[0].unit_id;
    let wilds = w.side_units(id, SideRow::B);
    assert_eq!(wilds.len(), 1, "PRECONDITION: a pack of one");
    let wild = wilds[0].unit_id;
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(u1),
        "PRECONDITION: the party unit holds the first window"
    );
    seat_in_light_range(w, u1, wild);
    w.edit_unit(u1, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    let action_seq = w.secret(id).action_seq;
    let lands = |s: u64, i: u64| splitmix64(s ^ action_seq.wrapping_add(i)).is_multiple_of(100);
    let seed = (1..1_000_000u64)
        .find(|&s| lands(s, 0) && lands(s, 1))
        .expect("a seed steers the next two rolls");
    assert_eq!(
        w.secrets.remove(id),
        1,
        "battle {id}'s secret row edited in place"
    );
    w.secrets.seed(&BattleSecret {
        battle_id: id,
        seed,
        action_seq,
    });
    (id, u1)
}

/// `live_pair` with both of A's units knocked out on the board (0 HP, `Fainted`) and the battle
/// made unloadable (an unknown map), so a close takes the fallback path.
fn wo_unloadable_wiped_pair(fx: &Fixture, w: &World<'_>) -> Live {
    let live = live_pair(fx, w);
    for unit in [live.u1, live.u2] {
        w.edit_unit(unit, |u| {
            u.cur_hp = 0;
            u.state = UnitState::Fainted;
        });
    }
    w.edit_tactical(live.id, |t| t.map_id = 999);
    live
}

/// A's disconnect resolves battle `id` at `at_ms` through the fallback close (tactical row
/// `Finished`, anchor `Fled`).
fn wo_close_on_disconnect(fx: &Fixture, w: &World<'_>, id: u64, at_ms: i64) {
    super::resolve_tactical_on_disconnect(&fx.ctx_at(at(at_ms)), a());
    assert_eq!(
        w.tactical(id).phase,
        Phase::Finished,
        "PRECONDITION: the fallback close finished the tactical row"
    );
    assert_eq!(
        w.anchor(id).expect("the anchor stays").state.outcome,
        BattleOutcome::Fled,
        "PRECONDITION: the fallback close wrote Fled"
    );
}

/// A whited out of a `wo_unloadable_wiped_pair` battle closed at `T0 + 7_000`; no tick has run.
fn wo_whited_out_by_fallback(fx: &Fixture, w: &World<'_>) {
    let live = wo_unloadable_wiped_pair(fx, w);
    wo_close_on_disconnect(fx, w, live.id, T0 + 7_000);
}

/// Turn the revealed PvP-ruleset battle `id` into the round-9 boundary: every unit of `sides` at
/// the HP given for its side, an End pre-queued for each (sent by the side's player), and the
/// round-9 advance row seeded as the runtime holds it. Returns the row to fire at `t`.
fn wo_arm_surge(
    fx: &Fixture,
    w: &World<'_>,
    id: u64,
    sides: &[(Identity, &[u32], u16)],
    t: i64,
) -> TacticalAdvanceSched {
    let all: Vec<u32> = sides
        .iter()
        .flat_map(|(_, units, _)| units.iter().copied())
        .collect();
    pvp_boundary(w, id, 9, &all);
    for &(_, units, hp) in sides {
        for &unit in units {
            w.edit_unit(unit, |u| u.cur_hp = hp);
        }
    }
    for &(who, units, _) in sides {
        for &unit in units {
            submit(fx, who, t, id, unit, vec![QueuedAction::EndTurn])
                .expect("a pre-queue at the boundary");
        }
    }
    let row = TacticalAdvanceSched {
        scheduled_id: 7_301,
        scheduled_at: time(t),
        battle_id: id,
        round: 9,
    };
    w.advances.seed(&advance_args(&row));
    row
}

/// The wild's attack knocks out A's last fielded unit: the battle is lost, and its finish heals
/// A's whole party (the fielded monster 11 and monster 12, at 0 HP since before the battle) to
/// 300 on `monster` and `monster_pub`, leaves the Storage monster as it was, keeps the loss's
/// faint penalty on monster 11 and pays no XP, sets the request on A's intent row and writes no
/// `character`, `last_position`, `heal_cooldown`, inventory or wallet row. One zone-0 tick then
/// puts A Idle on (8, 3), clears the request and the allowance, and arms the
/// zone's tick; a second tick writes nothing.
///
/// kills: no heal; a heal of the fielded monsters only; a heal that reaches Storage; the character
/// moved by the finish itself; a cooldown row written or a cost charged; the request never applied
/// by the tick; the request applied but not cleared; an allowance that survives the relocation.
#[test]
fn a_wild_battle_lost_to_the_last_knockout_heals_the_party_and_asks_for_the_relocation_wr261204k_1()
{
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let (id, u1) = wo_wild_ko_armed(&fx, &w);
    let before = w.snapshot();
    let intent_before = npd_intent_of(&w, 1);
    let character_before = npd_character_of(&w, 1);
    let character_bytes = enc(&character_before);
    let storage_before = (enc(&w.monster(WO_STORAGE)), enc(&w.monster_pub(WO_STORAGE)));
    let progress = |mid: u64| {
        let m = w.monster(mid);
        (m.xp, m.level)
    };
    let progress_before = [progress(11), progress(12)];
    let trust_before = w.monster(11).trust_unfavorable_count;

    submit(&fx, a(), T0 + 2_000, id, u1, vec![QueuedAction::EndTurn]).expect("u1 ends live");
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::SideBWins,
        "PRECONDITION: the wild's knockout of the last fielded unit lost the battle"
    );
    assert_eq!(
        w.unit(u1).state,
        UnitState::Fainted,
        "PRECONDITION: the wild knocked u1 out"
    );

    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: healed to its stat_hp 300 on monster and monster_pub"
        );
    }
    assert_eq!(
        w.monster(11).trust_unfavorable_count,
        trust_before + 1,
        "the fielded monster that fainted keeps the loss's one unfavorable trust"
    );
    assert_eq!(
        [progress(11), progress(12)],
        progress_before,
        "a lost battle pays no XP and no level to a healed monster"
    );
    assert_eq!(
        (enc(&w.monster(WO_STORAGE)), enc(&w.monster_pub(WO_STORAGE))),
        storage_before,
        "the Storage monster is neither healed nor written"
    );
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        enc(&wo_requested(intent_before)),
        "A's intent row carries the request to zone 0 tile (8, 3), every other column kept"
    );
    assert_eq!(
        enc(&npd_character_of(&w, 1)),
        character_bytes,
        "the finish writes no character row"
    );
    assert!(
        w.last_positions.rows().is_empty(),
        "the finish writes no last_position row"
    );
    assert!(
        tables.heals.rows().is_empty(),
        "the whiteout writes no heal_cooldown row"
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        vec![
            "battle",
            "monster",
            "monster_pub",
            "move_intent",
            "battle_tactical",
            "battle_unit",
            "battle_clock",
            "battle_secret",
            "battle_event",
            "battle_summary",
            "tactical_deadline_sched",
            "battle_gc_sched",
        ],
        "the lost battle's own tables plus move_intent; no inventory, wallet or character write"
    );

    let settled = w.snapshot();
    npd_tick(&fx, T0 + 3_000);
    wo_assert_relocated(&w, "first tick", character_before, 0);
    assert_eq!(
        changed(&settled, &w.snapshot()),
        vec!["character", "move_intent"],
        "the relocating tick writes the character and its intent row only"
    );
    let zones: Vec<u32> = tables.ticks.rows().iter().map(|r| r.zone_id).collect();
    assert_eq!(
        zones,
        vec![0],
        "the relocation leaves exactly one armed tick, zone 0's"
    );

    let relocated = w.snapshot();
    npd_tick(&fx, T0 + 4_000);
    assert_eq!(
        changed(&relocated, &w.snapshot()),
        none(),
        "a later tick writes nothing"
    );
}

/// A rated PvP battle ended by the round-9 Surge (B's units at 1 HP, A's at 300) whites out B
/// only: B's monsters are healed to 300 and B's intent row carries the request, while A's
/// monsters keep the 285 HP the battle wrote back and A's intent row is untouched; neither
/// character row is written by the finish. One zone-0 tick puts B Idle on (8, 3) and leaves A's
/// character as it was.
///
/// kills: the winner healed or moved; only `player_identity` (side A) checked, so a fallen side B
/// never whites out; both participants moved.
#[test]
fn a_pvp_battle_whites_out_the_side_whose_party_fell_and_leaves_the_winner_as_the_battle_left_it_wr261204k_1(
) {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = live_pvp(&fx, &w, &PAIR, &B_PAIR);
    let t = T0 + 50_000;
    let row = wo_arm_surge(
        &fx,
        &w,
        live.id,
        &[(a(), live.a.as_slice(), 300), (b(), live.b.as_slice(), 1)],
        t,
    );
    let a_intent = enc(&npd_intent_of(&w, 1));
    let b_intent = npd_intent_of(&w, 2);
    let b_seq = b_intent.last_input_seq;
    let characters = row_set(&w.characters.rows());

    fire_advance(&fx, t, row).expect("the round-9 advance fires");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::SideAWins,
        "PRECONDITION: the Surge emptied side B"
    );
    for &unit in &live.b {
        assert_eq!(
            w.unit(unit).state,
            UnitState::Fainted,
            "PRECONDITION: B's unit {unit} fell to the Surge"
        );
    }

    for mid in [21u64, 22] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "B's monster {mid}: healed to its stat_hp 300"
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 2)),
        enc(&wo_requested(b_intent)),
        "B's intent row carries the request to zone 0 tile (8, 3)"
    );
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (285, 285),
            "A's monster {mid}: the Surge's 285 HP written back, not healed"
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        a_intent,
        "A's intent row is untouched"
    );
    assert_eq!(
        row_set(&w.characters.rows()),
        characters,
        "the finish writes no character row"
    );

    let a_character = enc(&npd_character_of(&w, 1));
    let b_character = npd_character_of(&w, 2);
    npd_tick(&fx, t + 1_000);
    wo_assert_relocated(&w, "B, first tick", b_character, b_seq);
    assert_eq!(
        enc(&npd_character_of(&w, 1)),
        a_character,
        "A's character stays where the battle left it"
    );
}

/// A Practice battle (one identity on both sides, two disjoint halves of its whole party) that
/// ends with every unit of both sides knocked out whites that player out once: all four monsters
/// healed to 300, exactly one intent row carrying the request, no character, last_position,
/// inventory, wallet or profile write. One zone-0 tick puts the player on (8, 3).
///
/// kills: a Practice battle skipped (only Wild and PvP kinds whited out); a duplicate intent row
/// or a request lost by visiting the one identity once per side.
#[test]
fn a_practice_battle_that_fells_the_players_whole_party_whites_it_out_once_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    assert_eq!(
        w.tactical(id).kind,
        BattleKind::Practice,
        "PRECONDITION: a Practice battle started"
    );
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("side A staged");
    deploy(&fx, a(), T0 + 3_000, id, vec![pick(13, 0), pick(14, 1)])
        .expect("side B staged: the reveal");
    let side = |s: SideRow| -> Vec<u32> { w.side_units(id, s).iter().map(|u| u.unit_id).collect() };
    let (ua, ub) = (side(SideRow::A), side(SideRow::B));
    assert_eq!(
        (ua.len(), ub.len()),
        (2, 2),
        "PRECONDITION: both sides deployed"
    );
    let t = T0 + 50_000;
    let row = wo_arm_surge(
        &fx,
        &w,
        id,
        &[(a(), ua.as_slice(), 10), (a(), ub.as_slice(), 1)],
        t,
    );
    let intent_before = npd_intent_of(&w, 1);
    let character_before = npd_character_of(&w, 1);
    let before = w.snapshot();

    fire_advance(&fx, t, row).expect("the round-9 advance fires");
    for &unit in ua.iter().chain(&ub) {
        assert_eq!(
            w.unit(unit).state,
            UnitState::Fainted,
            "PRECONDITION: unit {unit} fell to the Surge"
        );
    }
    assert_ne!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::Ongoing,
        "PRECONDITION: the battle ended"
    );

    for mid in [11u64, 12, 13, 14] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: healed to its stat_hp 300"
        );
    }
    let rows: Vec<crate::schema::MoveIntent> = w
        .intents
        .rows()
        .into_iter()
        .filter(|r| r.entity_id == 1)
        .collect();
    assert_eq!(rows.len(), 1, "exactly one intent row for the player");
    assert_eq!(
        enc(&rows[0]),
        enc(&wo_requested(intent_before)),
        "the one intent row carries the request to zone 0 tile (8, 3)"
    );
    let moved = changed(&before, &w.snapshot());
    assert!(
        moved.contains(&"move_intent"),
        "the request is written: {moved:?}"
    );
    for table in [
        "character",
        "last_position",
        "inventory",
        "player_wallet",
        "profile",
    ] {
        assert!(
            !moved.contains(&table),
            "the whiteout writes no {table} row: {moved:?}"
        );
    }

    npd_tick(&fx, t + 1_000);
    wo_assert_relocated(&w, "practice, first tick", character_before, 0);
}

/// A battle that cannot be loaded, closed by A's disconnect with both of A's units knocked out,
/// takes the fallback close (which writes each unit's 0 HP to its monster) and still whites A
/// out: both monsters at 300, the request on A's intent row, no character write; one zone-0 tick
/// puts A on (8, 3).
///
/// kills: a whiteout tied to the settled-close arm only, so a party the fallback close leaves at
/// 0 HP is stranded.
#[test]
fn an_unloadable_battle_closed_with_every_party_unit_down_whites_the_player_out_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    let intent_before = npd_intent_of(&w, 1);
    let seq = intent_before.last_input_seq;
    let character_before = npd_character_of(&w, 1);
    let character_bytes = enc(&character_before);

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: the fallback's 0 HP healed to its stat_hp 300"
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        enc(&wo_requested(intent_before)),
        "A's intent row carries the request to zone 0 tile (8, 3)"
    );
    assert_eq!(
        enc(&npd_character_of(&w, 1)),
        character_bytes,
        "the finish writes no character row"
    );

    npd_tick(&fx, T0 + 8_000);
    wo_assert_relocated(&w, "first tick", character_before, seq);
}

/// A whiteout of a character that has no `move_intent` row inserts one built from the character:
/// its `acked_seq` 7, no allowance, no walk state, the request set. The tick then
/// relocates it to (8, 3), publishing seq 7.
///
/// kills: the request dropped when the row is missing (healed but never moved); a seeded row that
/// rewinds the ack.
#[test]
fn a_whiteout_gives_a_character_without_an_intent_row_one_that_carries_the_request_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    assert_eq!(
        w.intents.remove(1),
        1,
        "PRECONDITION: A's move_intent row is removed"
    );
    let mut character = npd_character_of(&w, 1);
    assert_eq!(
        w.characters.remove(1),
        1,
        "PRECONDITION: A's character row is re-seeded"
    );
    character.acked_seq = 7;
    w.characters.seed(&character);
    let character_bytes = enc(&character);

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    let rows: Vec<crate::schema::MoveIntent> = w
        .intents
        .rows()
        .into_iter()
        .filter(|r| r.entity_id == 1)
        .collect();
    assert_eq!(rows.len(), 1, "the whiteout inserts one intent row");
    assert_eq!(
        enc(&rows[0]),
        enc(&crate::schema::MoveIntent {
            entity_id: 1,
            last_input_seq: 7,
            lock_allowance: 0,
            pending_relocation: Some(WO_DESTINATION),
            held: None,
            held_until_ms: 0,
            pos: None,
            zone_id: 0,
            facing: game_core::Direction::South,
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
        }),
        "the inserted row: acked_seq 7, no allowance, no walk state, the request"
    );
    assert_eq!(
        enc(&npd_character_of(&w, 1)),
        character_bytes,
        "the finish writes no character row"
    );

    npd_tick(&fx, T0 + 8_000);
    wo_assert_relocated(&w, "first tick", character, 7);
}

/// A PvP battle that starts between the whiteout and the tick (A's allowance set to 2, the
/// request kept) does not stop the relocation: the tick puts A Idle on (8, 3) with
/// allowance 0 and the request cleared, and leaves the PvP battle Ongoing with its tactical row
/// as it was.
///
/// kills: a battle start that clears the request; a tick that skips the relocation for a battler;
/// an allowance that survives the relocation.
#[test]
fn a_battle_that_starts_before_the_tick_does_not_stop_the_relocation_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    wo_whited_out_by_fallback(&fx, &w);
    w.join(b(), 2);
    w.seed_party(b(), &B_PAIR);
    let pvp = start_pvp(
        &fx,
        a(),
        &ids(&PAIR),
        b(),
        &ids(&B_PAIR),
        2,
        pvp_seed(7),
        T0 + 10_000,
    );
    let intent = npd_intent_of(&w, 1);
    assert_eq!(
        (intent.lock_allowance, intent.pending_relocation),
        (2, Some(WO_DESTINATION)),
        "PRECONDITION: the PvP start set A's allowance and kept the request"
    );
    let tactical_before = enc(&w.tactical(pvp));
    let character_before = npd_character_of(&w, 1);

    npd_tick(&fx, T0 + 11_000);
    wo_assert_relocated(&w, "A, first tick", character_before, intent.last_input_seq);
    assert_eq!(
        w.anchor(pvp).expect("anchor").state.outcome,
        BattleOutcome::Ongoing,
        "the PvP battle goes on"
    );
    assert_eq!(
        enc(&w.tactical(pvp)),
        tactical_before,
        "the tick leaves the PvP battle's tactical row as it was"
    );
}

/// Asserts the finish neither requested a relocation for A (entity 1) nor moved it: A's intent row
/// is byte-equal to `intent` with no request, its character row byte-equal to `character`, no
/// `last_position` or `heal_cooldown` row exists, and none of the presence tables changed since
/// `before`.
fn wo_assert_left_alone(
    w: &World<'_>,
    tables: &WoTables<'_>,
    label: &str,
    before: &Snap,
    intent: &[u8],
    character: &[u8],
) {
    let row = npd_intent_of(w, 1);
    assert_eq!(
        row.pending_relocation, None,
        "{label}: A's intent row carries no relocation request"
    );
    assert_eq!(
        enc(&row),
        intent,
        "{label}: A's intent row is as it was before the finish"
    );
    assert_eq!(
        enc(&npd_character_of(w, 1)),
        character,
        "{label}: A's character row is as it was before the finish"
    );
    assert!(
        w.last_positions.rows().is_empty(),
        "{label}: no last_position row is written"
    );
    assert!(
        tables.heals.rows().is_empty(),
        "{label}: no heal_cooldown row is written"
    );
    let moved = changed(before, &w.snapshot());
    for table in ["player", "character", "move_intent", "last_position"] {
        assert!(
            !moved.contains(&table),
            "{label}: the finish writes no {table} row: {moved:?}"
        );
    }
}

/// Asserts one zone-0 tick at `at_ms` writes nothing and leaves A's character on its tile.
fn wo_assert_tick_leaves_a_standing(fx: &Fixture, w: &World<'_>, label: &str, at_ms: i64) {
    let character = enc(&npd_character_of(w, 1));
    let before = w.snapshot();
    npd_tick(fx, at_ms);
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "{label}: the next tick writes nothing"
    );
    assert_eq!(
        enc(&npd_character_of(w, 1)),
        character,
        "{label}: A's character stays on its tile"
    );
}

/// A won wild battle (the wild knocked out by monster 11's Light, monster 11 at 140 of 300 and
/// monster 12 knocked out before the step) leaves A's party conscious: monster 11 keeps 140 and
/// monster 12 stays at 0 on `monster` and `monster_pub`, A's intent and character rows are as they
/// were, and no `last_position` or `heal_cooldown` row is written; the next tick writes nothing.
///
/// kills: a heal on every finish; a relocation requested for every finisher; a party with one
/// fainted member treated as wiped.
#[test]
fn a_won_wild_battle_neither_heals_nor_moves_the_player_wr261204k_2() {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    w.edit_unit(live.wild, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    w.edit_unit(live.u1, |u| u.cur_hp = 140);
    w.edit_unit(live.u2, |u| {
        u.cur_hp = 0;
        u.state = UnitState::Fainted;
    });
    let intent = enc(&npd_intent_of(&w, 1));
    let character = enc(&npd_character_of(&w, 1));
    let before = w.snapshot();
    let t1 = T0 + 25_000;
    let u1 = w.unit(live.u1);

    submit(&fx, a(), t1, live.id, live.u1, vec![light(&u1, live.wild)])
        .expect("the KO submit is accepted");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::SideAWins,
        "PRECONDITION: the KO won the battle"
    );

    assert_eq!(
        wo_hp(&w, 11),
        (140, 140),
        "monster 11 keeps the 140 HP the battle wrote back"
    );
    assert_eq!(
        wo_hp(&w, 12),
        (0, 0),
        "monster 12 stays knocked out at 0 HP"
    );
    wo_assert_left_alone(&w, &tables, "won", &before, &intent, &character);
    wo_assert_tick_leaves_a_standing(&fx, &w, "won", t1 + 1_000);
}

/// A wild battle fled by monster 11 (at 120 of 300) while monster 12 lies knocked out leaves A's
/// party conscious: monster 11 keeps 120, monster 12 stays at 0, A's intent and character rows are
/// as they were, and no `last_position` or `heal_cooldown` row is written; the next tick writes
/// nothing.
///
/// kills: "any fainted party monster" as the trigger in place of "no conscious party monster"; a
/// heal or a relocation on every flee.
#[test]
fn a_fled_wild_battle_with_a_conscious_monster_neither_heals_nor_moves_the_player_wr261204k_2() {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let live = live_pair(&fx, &w);
    w.edit_unit(live.u1, |u| u.cur_hp = 120);
    w.edit_unit(live.u2, |u| {
        u.cur_hp = 0;
        u.state = UnitState::Fainted;
    });
    let intent = enc(&npd_intent_of(&w, 1));
    let character = enc(&npd_character_of(&w, 1));
    let before = w.snapshot();
    let t1 = T0 + 25_000;

    submit(&fx, a(), t1, live.id, live.u1, vec![QueuedAction::Flee])
        .expect("a full-AP unit may flee");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::Fled,
        "PRECONDITION: the flee ended the battle"
    );

    assert_eq!(
        wo_hp(&w, 11),
        (120, 120),
        "monster 11 keeps the 120 HP the battle wrote back"
    );
    assert_eq!(
        wo_hp(&w, 12),
        (0, 0),
        "monster 12 stays knocked out at 0 HP"
    );
    wo_assert_left_alone(&w, &tables, "fled", &before, &intent, &character);
    wo_assert_tick_leaves_a_standing(&fx, &w, "fled", t1 + 1_000);
}

/// A wild battle LOST with every fielded unit knocked out (monsters 11, 12 and 13) while monster
/// 14 waits on the bench at 90 of 300 leaves A's party conscious: 11, 12 and 13 stay at 0, 14 keeps
/// 90, A's intent and character rows are as they were, and no `last_position` or `heal_cooldown`
/// row is written; the next tick writes nothing.
///
/// kills: a trigger that reads only the fielded units or the anchor's team in place of the stored
/// party; a heal of the fielded monsters on a loss.
#[test]
fn a_lost_wild_battle_with_a_conscious_monster_on_the_bench_neither_heals_nor_moves_the_player_wr261204k_2(
) {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    w.edit_monster(14, |m| m.current_hp = 90);
    let id = start(&fx, a(), seed_for(1, Some(1)), None, T0);
    let players = w.side_units(id, SideRow::A);
    let fielded: Vec<Option<u64>> = players.iter().map(|u| u.monster_id).collect();
    assert_eq!(
        fielded,
        vec![Some(11), Some(12), Some(13)],
        "PRECONDITION: monsters 11, 12 and 13 are fielded and 14 stays on the bench"
    );
    let (u1, u2, u3) = (players[0].unit_id, players[1].unit_id, players[2].unit_id);
    let wilds = w.side_units(id, SideRow::B);
    assert_eq!(wilds.len(), 1, "PRECONDITION: a pack of one");
    let wild = wilds[0].unit_id;
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(u1),
        "PRECONDITION: monster 11's unit holds the first window"
    );
    seat_in_light_range(&w, u1, wild);
    w.edit_unit(u1, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    for unit in [u2, u3] {
        w.edit_unit(unit, |u| {
            u.cur_hp = 0;
            u.state = UnitState::Fainted;
        });
    }
    let action_seq = w.secret(id).action_seq;
    let lands = |s: u64, i: u64| splitmix64(s ^ action_seq.wrapping_add(i)).is_multiple_of(100);
    let seed = (1..1_000_000u64)
        .find(|&s| lands(s, 0) && lands(s, 1))
        .expect("a seed steers the next two rolls");
    assert_eq!(
        w.secrets.remove(id),
        1,
        "battle {id}'s secret row edited in place"
    );
    w.secrets.seed(&BattleSecret {
        battle_id: id,
        seed,
        action_seq,
    });
    let intent = enc(&npd_intent_of(&w, 1));
    let character = enc(&npd_character_of(&w, 1));
    let before = w.snapshot();

    submit(&fx, a(), T0 + 2_000, id, u1, vec![QueuedAction::EndTurn]).expect("u1 ends live");
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::SideBWins,
        "PRECONDITION: the wild's knockout of the last fielded unit lost the battle"
    );
    assert_eq!(
        w.unit(u1).state,
        UnitState::Fainted,
        "PRECONDITION: the wild knocked u1 out"
    );

    for mid in [11u64, 12, 13] {
        assert_eq!(
            wo_hp(&w, mid),
            (0, 0),
            "fielded monster {mid} stays knocked out at 0 HP"
        );
    }
    assert_eq!(
        wo_hp(&w, 14),
        (90, 90),
        "the bench monster 14 keeps its 90 HP"
    );
    wo_assert_left_alone(&w, &tables, "lost", &before, &intent, &character);
    wo_assert_tick_leaves_a_standing(&fx, &w, "lost", T0 + 3_000);
}

/// A Practice battle (one identity on both sides) ended by the round-9 Surge with only side B's
/// list knocked out (side A's units at 300, side B's at 1) leaves the player's party conscious:
/// the standing list (monsters 11 and 12) keeps the Surge's 285, the fallen list (13 and 14) stays
/// at 0, the intent and character rows are as they were, and no `last_position` or
/// `heal_cooldown` row is written; the next tick writes nothing.
///
/// kills: a per-side trigger that whites out the fallen list's side although the same player's
/// party still holds conscious monsters; a heal of the fallen list alone.
#[test]
fn a_practice_battle_with_one_side_still_standing_neither_heals_nor_moves_the_player_wr261204k_2() {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    assert_eq!(
        w.tactical(id).kind,
        BattleKind::Practice,
        "PRECONDITION: a Practice battle started"
    );
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("side A staged");
    deploy(&fx, a(), T0 + 3_000, id, vec![pick(13, 0), pick(14, 1)])
        .expect("side B staged: the reveal");
    let side = |s: SideRow| -> Vec<u32> { w.side_units(id, s).iter().map(|u| u.unit_id).collect() };
    let (ua, ub) = (side(SideRow::A), side(SideRow::B));
    assert_eq!(
        (ua.len(), ub.len()),
        (2, 2),
        "PRECONDITION: both sides deployed"
    );
    let t = T0 + 50_000;
    let row = wo_arm_surge(
        &fx,
        &w,
        id,
        &[(a(), ua.as_slice(), 300), (a(), ub.as_slice(), 1)],
        t,
    );
    let intent = enc(&npd_intent_of(&w, 1));
    let character = enc(&npd_character_of(&w, 1));
    let before = w.snapshot();

    fire_advance(&fx, t, row).expect("the round-9 advance fires");
    for &unit in &ub {
        assert_eq!(
            w.unit(unit).state,
            UnitState::Fainted,
            "PRECONDITION: side B's unit {unit} fell to the Surge"
        );
    }
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::SideAWins,
        "PRECONDITION: the Surge emptied side B only"
    );

    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (285, 285),
            "standing monster {mid} keeps the Surge's 285 HP"
        );
    }
    for mid in [13u64, 14] {
        assert_eq!(
            wo_hp(&w, mid),
            (0, 0),
            "fallen monster {mid} stays knocked out at 0 HP"
        );
    }
    wo_assert_left_alone(&w, &tables, "practice", &before, &intent, &character);
    wo_assert_tick_leaves_a_standing(&fx, &w, "practice", t + 1_000);
}

/// A battle whose finish whited A out and whose relocation the tick applied is closed again with
/// A's party back at 0 HP, by every second-close route (the tactical disconnect resolver, the
/// whole disconnect bundle, and a finish through a stale Active copy of the tactical row): each
/// writes nothing, so the party stays at 0 and no request is set.
///
/// kills: a whiteout placed ahead of the finish's "already finished" guard; a whiteout run by the
/// disconnect resolver for a battle it skips.
#[test]
fn a_finished_battle_closed_again_whites_nobody_out_a_second_time_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    let stale = w.tactical(live.id);
    assert_eq!(
        stale.phase,
        Phase::Active,
        "PRECONDITION: the copy is Active"
    );
    let seq = npd_intent_of(&w, 1).last_input_seq;
    let character_before = npd_character_of(&w, 1);

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: the first close whites A out and heals it to 300"
        );
    }
    npd_tick(&fx, T0 + 8_000);
    wo_assert_relocated(&w, "first tick", character_before, seq);

    for mid in [11u64, 12] {
        w.edit_monster(mid, |m| m.current_hp = 0);
    }
    let anchor = w.anchor(live.id).expect("the anchor stays");
    let intent = enc(&npd_intent_of(&w, 1));
    let character = enc(&npd_character_of(&w, 1));

    let before = w.snapshot();
    super::resolve_tactical_on_disconnect(&fx.ctx_at(at(T0 + 9_000)), a());
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a second tactical disconnect resolve writes nothing"
    );
    crate::resolve_all_live_interactions(&fx.ctx_at(at(T0 + 10_000)), a());
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a second disconnect bundle writes nothing"
    );
    fx.run_as_at(module(), at(T0 + 11_000), |ctx| {
        super::finish(
            ctx,
            Some(anchor),
            stale,
            crate::tactics_settle::Close::Fallback,
            T0 + 11_000,
            super::Except::None,
        );
    });
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "a finish through the stale Active copy writes nothing"
    );

    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (0, 0),
            "monster {mid} stays at 0 HP: no second heal"
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        intent,
        "A's intent row carries no second request"
    );
    assert_eq!(
        enc(&npd_character_of(&w, 1)),
        character,
        "A's character row is not written"
    );
    assert!(
        tables.heals.rows().is_empty(),
        "no heal_cooldown row is written"
    );
}

/// A participant whose party is wiped at the finish but who has no character in the game (no
/// `player`, `character` or `move_intent` row) is not whited out: its monsters stay at the 0 HP the
/// fallback close wrote, no `move_intent`, `character`, `player` or `last_position` row is written
/// for it, and no `heal_cooldown` row exists.
///
/// kills: a heal without a relocation (a party healed where nobody stands); an intent row inserted
/// for a character that does not exist; a `last_position` row written for an absent player.
#[test]
fn a_whiteout_needs_a_character_in_the_game() {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    assert_eq!(
        w.players.remove(a()),
        1,
        "PRECONDITION: A's player row is removed"
    );
    assert_eq!(
        w.characters.remove(1),
        1,
        "PRECONDITION: A's character row is removed"
    );
    assert_eq!(
        w.intents.remove(1),
        1,
        "PRECONDITION: A's move_intent row is removed"
    );
    let before = w.snapshot();

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (0, 0),
            "monster {mid} stays at the fallback's 0 HP: no character, no whiteout"
        );
    }
    assert!(
        w.intents.rows().iter().all(|r| r.entity_id != 1),
        "no move_intent row is inserted for entity 1"
    );
    assert!(
        w.characters.rows().iter().all(|c| c.entity_id != 1),
        "no character row is written for entity 1"
    );
    assert!(
        w.players.rows().iter().all(|p| p.identity != a()),
        "no player row is written for A"
    );
    assert!(
        w.last_positions.rows().is_empty(),
        "no last_position row is written"
    );
    assert!(
        tables.heals.rows().is_empty(),
        "no heal_cooldown row is written"
    );
    let moved = changed(&before, &w.snapshot());
    for table in ["player", "character", "move_intent", "last_position"] {
        assert!(
            !moved.contains(&table),
            "the finish writes no {table} row: {moved:?}"
        );
    }
}

/// Re-seed A's character (entity 1) on zone 1 tile (3, 4) facing West, every other column kept.
fn wo_stand_a_on_zone_one(w: &World<'_>) {
    let stands = npd_character_of(w, 1);
    assert_eq!(
        w.characters.remove(1),
        1,
        "PRECONDITION: A's character row is re-seeded"
    );
    w.characters.seed(&Character {
        zone_id: 1,
        tile_x: 3,
        tile_y: 4,
        facing: Direction::West,
        ..stands
    });
}

/// A's one live session (connection `CONN_A`), then its disconnect at `at_ms`.
fn wo_disconnect_a(fx: &Fixture, w: &World<'_>, at_ms: i64) {
    w.sessions.seed(&PlayerSession {
        connection_id: ConnectionId::from_u128(CONN_A),
        identity: a(),
    });
    fx.run_as_conn_at(a(), CONN_A, None, at(at_ms), crate::on_disconnect);
}

/// Every `last_position` row as `(owner, zone, x, y, facing)`.
fn wo_saved(w: &World<'_>) -> Vec<(Identity, u32, i32, i32, Direction)> {
    w.last_positions
        .rows()
        .iter()
        .map(|p| (p.owner_identity, p.zone_id, p.tile_x, p.tile_y, p.facing))
        .collect()
}

/// Asserts A's disconnect deleted its presence rows: no `player` row for A, no `character` or
/// `move_intent` row for entity 1.
fn wo_assert_presence_gone(w: &World<'_>, label: &str) {
    assert!(
        w.players.rows().iter().all(|p| p.identity != a()),
        "{label}: A's player row is deleted"
    );
    assert!(
        w.characters.rows().iter().all(|c| c.entity_id != 1),
        "{label}: A's character row is deleted"
    );
    assert!(
        w.intents.rows().iter().all(|r| r.entity_id != 1),
        "{label}: A's move_intent row is deleted"
    );
}

/// A player whited out by a finish (no tick yet), whose character stands on zone 1 tile (3, 4)
/// facing West, disconnects: the saved position is the destination, zone 0 tile (8, 3), with the
/// character's West facing, the presence rows are deleted and the party stays healed at 300.
///
/// kills: the character's own tile saved (the player rejoins far from the healer); the facing
/// reset; the save skipped for a pending relocation.
#[test]
fn a_whited_out_player_who_disconnects_before_the_tick_is_saved_on_the_destination_tile_wr261204k_3(
) {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    wo_whited_out_by_fallback(&fx, &w);
    wo_stand_a_on_zone_one(&w);

    wo_disconnect_a(&fx, &w, T0 + 8_000);
    assert_eq!(
        wo_saved(&w),
        vec![(a(), 0, 8, 3, Direction::West)],
        "the saved position is zone 0 tile (8, 3) with the character's West facing"
    );
    wo_assert_presence_gone(&w, "disconnect");
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid} stays healed at 300"
        );
    }
}

/// A disconnect that itself closes the battle with both of A's units knocked out (the fallback
/// close of an unloadable battle) whites A out and saves the destination: monsters 11 and 12 at
/// 300, the saved position zone 0 tile (8, 3) facing West (the character stood on zone 1 tile
/// (3, 4)), the presence rows deleted.
///
/// kills: the position saved before the battle is resolved; a request written after the save and
/// lost with the intent row.
#[test]
fn a_disconnect_that_closes_a_lost_battle_saves_the_destination_tile_wr261204k_3() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    wo_stand_a_on_zone_one(&w);

    wo_disconnect_a(&fx, &w, T0 + 7_000);
    assert_eq!(
        w.tactical(live.id).phase,
        Phase::Finished,
        "PRECONDITION: the disconnect closed the battle"
    );
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: the wiped party is healed to 300"
        );
    }
    assert_eq!(
        wo_saved(&w),
        vec![(a(), 0, 8, 3, Direction::West)],
        "the saved position is zone 0 tile (8, 3) with the character's West facing"
    );
    wo_assert_presence_gone(&w, "disconnect");
}

/// A disconnect that closes the battle (the fallback close of an unloadable battle) with monster
/// 11's unit at 140 and monster 12's knocked out leaves A's party conscious: 11 keeps 140, 12
/// stays at 0, and the saved position is the tile the character stands on, zone 1 tile (3, 4)
/// facing West; the presence rows are deleted.
///
/// kills: every disconnect from a battle saving the heal tile; a party with one fainted member
/// treated as wiped.
#[test]
fn a_disconnect_from_a_battle_with_a_conscious_monster_saves_the_tile_the_character_stands_on_wr261204k_2(
) {
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let live = live_pair(&fx, &w);
    w.edit_unit(live.u1, |u| u.cur_hp = 140);
    w.edit_unit(live.u2, |u| {
        u.cur_hp = 0;
        u.state = UnitState::Fainted;
    });
    w.edit_tactical(live.id, |t| t.map_id = 999);
    wo_stand_a_on_zone_one(&w);

    wo_disconnect_a(&fx, &w, T0 + 7_000);
    assert_eq!(
        w.tactical(live.id).phase,
        Phase::Finished,
        "PRECONDITION: the disconnect closed the battle"
    );
    assert_eq!(
        wo_hp(&w, 11),
        (140, 140),
        "monster 11 keeps the 140 HP the close wrote back"
    );
    assert_eq!(
        wo_hp(&w, 12),
        (0, 0),
        "monster 12 stays knocked out at 0 HP"
    );
    assert_eq!(
        wo_saved(&w),
        vec![(a(), 1, 3, 4, Direction::West)],
        "the saved position is the character's own tile, zone 1 (3, 4) facing West"
    );
    assert!(
        tables.heals.rows().is_empty(),
        "no heal_cooldown row is written"
    );
    wo_assert_presence_gone(&w, "disconnect");
}

/// A free heal location `location_id` on `zone_id` tile `(tile_x, tile_y)`.
fn wo_heal_location(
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
        cooldown_ms: 30_000,
        cost_currency: 0,
    }
}

/// Over two heal locations (id 1 on zone 0 tile (8, 3), id 5 on zone 1 tile (4, 6)), a whiteout of
/// A (party at 0 HP) asks for the location of the zone A's character stands in: zone 1 gives zone
/// 1 tile (4, 6), zone 0 gives zone 0 tile (8, 3). Each case heals monsters 11 and 12 to 300 on
/// `monster` and `monster_pub`, adds only the request to A's intent row and leaves the character
/// row as it was; in the zone-1 case the zone-1 tick then puts A Idle on zone 1 tile (4, 6).
///
/// kills: the destination computed for a fixed zone (zone 0) in place of the character's zone;
/// the lowest location id overall chosen regardless of where the character stands.
#[test]
fn a_whiteout_asks_for_the_heal_location_of_the_zone_the_character_stands_in_wr261204k_1() {
    let defs = [wo_heal_location(1, 0, 8, 3), wo_heal_location(5, 1, 4, 6)];
    let cases = [
        (
            1u32,
            crate::schema::Relocation {
                zone_id: 1,
                tile_x: 4,
                tile_y: 6,
            },
        ),
        (
            0u32,
            crate::schema::Relocation {
                zone_id: 0,
                tile_x: 8,
                tile_y: 3,
            },
        ),
    ];
    for (zone, want) in cases {
        let fx = fixture();
        let (w, _tables) = wo_world(&fx);
        w.join(a(), 1);
        for spec in PAIR {
            let mut m = party_monster(a(), spec);
            m.current_hp = 0;
            w.seed_monster(&m);
        }
        if zone == 1 {
            wo_stand_a_on_zone_one(&w);
        }
        let intent_before = npd_intent_of(&w, 1);
        let character_before = npd_character_of(&w, 1);
        assert_eq!(
            character_before.zone_id, zone,
            "PRECONDITION: A's character stands in zone {zone}"
        );
        let character_bytes = enc(&character_before);

        crate::raising::white_out_if_fainted_onto(&fx.ctx_at(at(T0)), a(), &defs);

        for mid in [11u64, 12] {
            assert_eq!(
                wo_hp(&w, mid),
                (300, 300),
                "zone {zone}: monster {mid} healed to its stat_hp 300"
            );
        }
        assert_eq!(
            enc(&npd_intent_of(&w, 1)),
            enc(&crate::schema::MoveIntent {
                pending_relocation: Some(want),
                ..intent_before
            }),
            "zone {zone}: A's intent row carries the request to {want:?}, every other column kept"
        );
        assert_eq!(
            enc(&npd_character_of(&w, 1)),
            character_bytes,
            "zone {zone}: the whiteout writes no character row"
        );

        if zone == 1 {
            let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
            let map = game_core::map_for(1, zone_maps).expect("zone 1 map");
            assert!(
                4 < map.width && 6 < map.height,
                "PRECONDITION: tile (4, 6) lies inside zone 1's shipped map"
            );
            let now = T0 + 1_000;
            let sched = crate::movement::MovementTickSchedule {
                id: 1,
                zone_id: 1,
                scheduled_at: ScheduleAt::Time(at(now)),
            };
            assert_eq!(
                fx.run_as_at(module(), at(now), |ctx| {
                    crate::movement::movement_tick(ctx, sched)
                }),
                Ok(())
            );
            let after = npd_character_of(&w, 1);
            assert_eq!(
                (after.zone_id, after.tile_x, after.tile_y, after.action),
                (1, 4, 6, ActionState::Idle),
                "the zone-1 tick puts A Idle on zone 1 tile (4, 6)"
            );
        }
    }
}

/// The `heal_cooldown`, `player_wallet` and `inventory` row sets of `w` and `tables`.
fn wo_cost_rows(w: &World<'_>, tables: &WoTables<'_>) -> [Vec<Vec<u8>>; 3] {
    [
        row_set(&tables.heals.rows()),
        row_set(&w.wallets.rows()),
        row_set(&w.inventory.rows()),
    ]
}

/// A whiteout heals at no cost and outside the heal cooldown: with A's cooldown running from the
/// moment of the knockout, a balance of 500 and a stack of 3, the wild's knockout of A's last
/// fielded unit still heals monsters 11 and 12 to 300 and sets the request on A's intent row,
/// and the `heal_cooldown`, `player_wallet` and `inventory` rows stay as they were, through the
/// finish and through the zone-0 tick that relocates A.
///
/// kills: the whiteout skipped while a heal cooldown runs; a cooldown row refreshed or deleted by
/// the whiteout; currency charged, up to the balance; an inventory item consumed.
#[test]
fn a_whiteout_charges_nothing_and_neither_reads_nor_writes_the_heal_cooldown_wr261204k_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, tables) = wo_world(&fx);
    let (id, u1) = wo_wild_ko_armed(&fx, &w);
    let close_at = T0 + 2_000;
    let cooldown = crate::schema::HealCooldown {
        owner_identity: a(),
        last_heal_at_ms: close_at,
    };
    let wallet = PlayerWallet {
        owner_identity: a(),
        balance: 500,
    };
    let stack = Inventory {
        inv_id: 1,
        owner_identity: a(),
        item_id: 1,
        count: 3,
    };
    tables.heals.seed(&cooldown);
    w.wallets.seed(&wallet);
    w.inventory.seed(&stack);
    assert_eq!(
        row_set(&tables.heals.rows()),
        vec![enc(&cooldown)],
        "PRECONDITION: A's heal cooldown runs from the moment of the knockout"
    );
    assert_eq!(
        row_set(&w.wallets.rows()),
        vec![enc(&wallet)],
        "PRECONDITION: A's wallet holds 500"
    );
    assert_eq!(
        row_set(&w.inventory.rows()),
        vec![enc(&stack)],
        "PRECONDITION: A holds one stack of 3"
    );
    let intent_before = npd_intent_of(&w, 1);
    let character_before = npd_character_of(&w, 1);
    let costs = wo_cost_rows(&w, &tables);

    submit(&fx, a(), close_at, id, u1, vec![QueuedAction::EndTurn]).expect("u1 ends live");
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::SideBWins,
        "PRECONDITION: the wild's knockout of the last fielded unit lost the battle"
    );

    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (300, 300),
            "monster {mid}: healed to its stat_hp 300 although A's heal cooldown runs"
        );
    }
    assert_eq!(
        enc(&npd_intent_of(&w, 1)),
        enc(&wo_requested(intent_before)),
        "A's intent row carries the request to zone 0 tile (8, 3), every other column kept"
    );
    assert_eq!(
        wo_cost_rows(&w, &tables),
        costs,
        "the finish leaves the cooldown row, the balance of 500 and the stack of 3 as they were"
    );

    npd_tick(&fx, close_at + 1_000);
    wo_assert_relocated(&w, "first tick", character_before, 0);
    assert_eq!(
        wo_cost_rows(&w, &tables),
        costs,
        "the relocating tick leaves the cooldown row, the balance and the stack as they were"
    );
}

// The whiteout signal: the finish that whites a side's player out stores the destination's zone id
// in that side's column of the battle's `battle_tactical` row (`whiteout_zone_a` for the anchor's
// `player_identity`, `whiteout_zone_b` for its `opponent_identity`), and `my_tactical_battle`
// returns each side its own column only. Every test reads the row before any `movement_tick`.

/// `(whiteout_zone_a, whiteout_zone_b)` of battle `id`'s stored `battle_tactical` row.
fn wo_signals(w: &World<'_>, id: u64) -> (Option<u32>, Option<u32>) {
    let row = w.tactical(id);
    (row.whiteout_zone_a, row.whiteout_zone_b)
}

/// `(battle_id, whiteout_zone_a, whiteout_zone_b)` of every row `my_tactical_battle` gives `who`.
fn wo_read_signals(fx: &Fixture, who: Identity) -> Vec<(u64, Option<u32>, Option<u32>)> {
    fx.call_view::<BattleTactical>(crate::native_host_tests::VIEW_MY_TACTICAL_BATTLE, who)
        .iter()
        .map(|r| (r.battle_id, r.whiteout_zone_a, r.whiteout_zone_b))
        .collect()
}

/// A ends `u1`'s turn at `now` in a battle armed so that the wild then knocks out A's last fielded
/// unit: the battle is lost.
fn wo_lose_to_the_wild(fx: &Fixture, w: &World<'_>, id: u64, u1: u32, now: i64) {
    submit(fx, a(), now, id, u1, vec![QueuedAction::EndTurn]).expect("u1 ends live");
    assert_eq!(
        w.anchor(id).expect("anchor").state.outcome,
        BattleOutcome::SideBWins,
        "PRECONDITION: the wild's knockout of the last fielded unit lost battle {id}"
    );
}

/// A, whose stored party is `QUAD` with monsters 11, 12 and 13 conscious, starts a pack-1 wild
/// battle on map 1 at `now` and loses it with every fielded unit (11, 12, 13) knocked out while
/// monster 14 stays on the bench at 90 HP. Returns the battle's id.
fn wo_lose_with_a_conscious_bench(fx: &Fixture, w: &World<'_>, now: i64) -> u64 {
    w.edit_monster(14, |m| m.current_hp = 90);
    let id = start(fx, a(), seed_for(1, Some(1)), None, now);
    let players = w.side_units(id, SideRow::A);
    let fielded: Vec<Option<u64>> = players.iter().map(|u| u.monster_id).collect();
    assert_eq!(
        fielded,
        vec![Some(11), Some(12), Some(13)],
        "PRECONDITION: monsters 11, 12 and 13 are fielded and 14 stays on the bench"
    );
    let u1 = players[0].unit_id;
    let wild = w.side_units(id, SideRow::B)[0].unit_id;
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(u1),
        "PRECONDITION: monster 11's unit holds the first window"
    );
    seat_in_light_range(w, u1, wild);
    w.edit_unit(u1, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    for unit in [players[1].unit_id, players[2].unit_id] {
        w.edit_unit(unit, |u| {
            u.cur_hp = 0;
            u.state = UnitState::Fainted;
        });
    }
    let action_seq = w.secret(id).action_seq;
    let lands = |s: u64, i: u64| splitmix64(s ^ action_seq.wrapping_add(i)).is_multiple_of(100);
    let seed = (1..1_000_000u64)
        .find(|&s| lands(s, 0) && lands(s, 1))
        .expect("a seed steers the next two rolls");
    assert_eq!(
        w.secrets.remove(id),
        1,
        "battle {id}'s secret row edited in place"
    );
    w.secrets.seed(&BattleSecret {
        battle_id: id,
        seed,
        action_seq,
    });

    wo_lose_to_the_wild(fx, w, id, u1, now + 2_000);
    assert_eq!(
        wo_hp(w, 14),
        (90, 90),
        "PRECONDITION: the bench monster 14 is conscious after the loss"
    );
    id
}

/// A (side A, the challenger) and B (side B, the accepter) fight a PvP battle that the round-9
/// Surge ends with A's units at `a_hp` and B's at `b_hp` before it. Returns the battle's id.
fn wo_surged_pvp(fx: &Fixture, w: &World<'_>, a_hp: u16, b_hp: u16, outcome: BattleOutcome) -> u64 {
    let live = live_pvp(fx, w, &PAIR, &B_PAIR);
    let t = T0 + 50_000;
    let row = wo_arm_surge(
        fx,
        w,
        live.id,
        &[
            (a(), live.a.as_slice(), a_hp),
            (b(), live.b.as_slice(), b_hp),
        ],
        t,
    );
    fire_advance(fx, t, row).expect("the round-9 advance fires");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        outcome,
        "PRECONDITION: the Surge ended the battle"
    );
    live.id
}

/// A wild battle lost with the whole party down stores the destination's zone, 0, in side A's
/// column of its tactical row and leaves side B's `None`.
///
/// kills: the columns never written; the write left to the movement tick; the wild side marked.
#[test]
fn a_lost_wild_battle_that_whites_the_player_out_marks_side_a_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let (id, u1) = wo_wild_ko_armed(&fx, &w);
    assert_eq!(
        wo_signals(&w, id),
        (None, None),
        "PRECONDITION: a running battle carries no signal"
    );

    wo_lose_to_the_wild(&fx, &w, id, u1, T0 + 2_000);
    assert_eq!(
        wo_signals(&w, id),
        (Some(0), None),
        "side A's player was whited out to zone 0; the wild side has no player"
    );
}

/// A whiteout of a character standing in zone 1 stores the DESTINATION's zone, 0.
///
/// kills: the zone the character stood in stored in place of the destination's.
#[test]
fn a_whiteout_from_zone_one_marks_the_destination_zone_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let (id, u1) = wo_wild_ko_armed(&fx, &w);
    wo_stand_a_on_zone_one(&w);

    wo_lose_to_the_wild(&fx, &w, id, u1, T0 + 2_000);
    assert_eq!(
        wo_signals(&w, id),
        (Some(0), None),
        "the stored zone is the destination's, not the character's zone 1"
    );
}

/// A whiteout of a character that already stands on the destination tile, zone 0 (8, 3), is
/// signalled like any other.
///
/// kills: a signal written only when the character's tile or zone changes.
#[test]
fn a_whiteout_on_the_destination_tile_is_still_marked_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let (id, u1) = wo_wild_ko_armed(&fx, &w);
    let stands = npd_character_of(&w, 1);
    assert_eq!(
        w.characters.remove(1),
        1,
        "PRECONDITION: A's character row is re-seeded"
    );
    w.characters.seed(&Character {
        zone_id: 0,
        tile_x: 8,
        tile_y: 3,
        ..stands
    });

    wo_lose_to_the_wild(&fx, &w, id, u1, T0 + 2_000);
    assert_eq!(
        wo_signals(&w, id),
        (Some(0), None),
        "the whiteout is signalled although the character does not move"
    );
}

/// A wild battle lost while a party monster that did not fight is conscious stores no signal.
///
/// kills: the signal inferred from the `SideBWins` outcome; the fielded units read in place of the
/// stored party.
#[test]
fn a_loss_with_a_conscious_bench_monster_marks_nobody_wr261225d_1() {
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);

    let id = wo_lose_with_a_conscious_bench(&fx, &w, T0);
    assert_eq!(
        wo_signals(&w, id),
        (None, None),
        "the player was not whited out"
    );
}

/// A won wild battle with a standing party stores no signal.
///
/// kills: the columns written on every finish; the destination computed without a whiteout.
#[test]
fn a_won_wild_battle_marks_nobody_wr261225d_1() {
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = live_pair(&fx, &w);
    seat_in_light_range(&w, live.u1, live.wild);
    w.edit_unit(live.wild, |u| {
        u.cur_hp = 1;
        u.first_stand = false;
    });
    let u1 = w.unit(live.u1);

    submit(
        &fx,
        a(),
        T0 + 25_000,
        live.id,
        live.u1,
        vec![light(&u1, live.wild)],
    )
    .expect("the KO submit is accepted");
    assert_eq!(
        w.anchor(live.id).expect("anchor").state.outcome,
        BattleOutcome::SideAWins,
        "PRECONDITION: the KO won the battle"
    );
    assert_eq!(
        wo_signals(&w, live.id),
        (None, None),
        "a win with a standing party whites nobody out"
    );
}

/// A finish that leaves the party of a player with no character in the game at 0 HP whites nobody
/// out, so it stores no signal.
///
/// kills: the signal taken from the fainted party alone.
#[test]
fn a_finish_for_a_player_without_a_character_marks_nobody_wr261225d_1() {
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);
    assert_eq!(
        (
            w.players.remove(a()),
            w.characters.remove(1),
            w.intents.remove(1)
        ),
        (1, 1, 1),
        "PRECONDITION: A's player, character and move_intent rows are removed"
    );

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    for mid in [11u64, 12] {
        assert_eq!(
            wo_hp(&w, mid),
            (0, 0),
            "PRECONDITION: monster {mid} was left fainted, not whited out"
        );
    }
    assert_eq!(
        wo_signals(&w, live.id),
        (None, None),
        "no character, no whiteout, no signal"
    );
}

/// A player whited out by one battle loses the next with a conscious party member: the second
/// battle's row carries no signal, and the first battle's row is gone (the second settlement
/// sweeps the player's earlier terminal battles), so the player reads one unmarked row.
///
/// kills: a signal carried over from the player's previous battle; a signal kept per player.
#[test]
fn a_later_loss_does_not_carry_an_earlier_battles_whiteout_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let first = wo_unloadable_wiped_pair(&fx, &w).id;
    wo_close_on_disconnect(&fx, &w, first, T0 + 7_000);
    assert_eq!(
        wo_signals(&w, first),
        (Some(0), None),
        "the first battle's row is marked"
    );
    npd_tick(&fx, T0 + 8_000);
    w.seed_monster(&party_monster(a(), QUAD[2]));
    w.seed_monster(&party_monster(a(), QUAD[3]));

    let second = wo_lose_with_a_conscious_bench(&fx, &w, T0 + 20_000);
    assert_ne!(first, second, "PRECONDITION: two battles");
    assert_eq!(
        wo_signals(&w, second),
        (None, None),
        "the second loss whited nobody out"
    );
    assert!(
        w.try_tactical(first).is_none(),
        "the first battle's row is swept by the second settlement"
    );
    assert_eq!(
        wo_read_signals(&fx, a()),
        vec![(second, None, None)],
        "A reads the second battle only, unmarked"
    );
}

/// A battle that cannot be loaded, closed through the fallback with every party unit down, whites
/// the player out and stores the signal.
///
/// kills: the signal written by the settled-close arm only.
#[test]
fn a_fallback_close_that_whites_the_player_out_marks_side_a_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let live = wo_unloadable_wiped_pair(&fx, &w);

    wo_close_on_disconnect(&fx, &w, live.id, T0 + 7_000);
    assert_eq!(
        wo_signals(&w, live.id),
        (Some(0), None),
        "the fallback close's whiteout is signalled"
    );
}

/// `white_out_if_fainted_onto` answers the destination it asked for: over a heal location in zone
/// 0 (id 1) and one in zone 1 (id 5), a wiped party whose character stands in zone 1 gets zone 1
/// tile (4, 6), one in zone 0 gets zone 0 tile (8, 3).
///
/// kills: a fixed zone answered; the character's own position answered.
#[test]
fn the_whiteout_answers_the_destination_it_asked_for_wr261225d_1() {
    let defs = [wo_heal_location(1, 0, 8, 3), wo_heal_location(5, 1, 4, 6)];
    let zone_one = crate::schema::Relocation {
        zone_id: 1,
        tile_x: 4,
        tile_y: 6,
    };
    for (zone, want) in [(1u32, zone_one), (0, WO_DESTINATION)] {
        let fx = fixture();
        let (w, _tables) = wo_world(&fx);
        w.join(a(), 1);
        for spec in PAIR {
            let mut m = party_monster(a(), spec);
            m.current_hp = 0;
            w.seed_monster(&m);
        }
        if zone == 1 {
            wo_stand_a_on_zone_one(&w);
        }

        assert_eq!(
            crate::raising::white_out_if_fainted_onto(&fx.ctx_at(at(T0)), a(), &defs),
            Some(want),
            "zone {zone}: the destination is answered"
        );
    }
}

/// `white_out_if_fainted_onto` answers `None` for each identity it does not white out: A with a
/// conscious party monster beside a fainted lead, B in the game with no party, and C with a
/// fainted party and no character. A, once its last monster is down too, gets the destination.
///
/// kills: a destination answered for any identity asked; the fainted lead read as a wiped party.
#[test]
fn the_whiteout_answers_none_when_it_whites_nobody_out_wr261225d_1() {
    let defs = [wo_heal_location(1, 0, 8, 3)];
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    w.edit_monster(11, |m| m.current_hp = 0);
    w.join(b(), 2);
    let mut wiped = party_monster(c(), (31, 1, 0, 100));
    wiped.current_hp = 0;
    w.seed_monster(&wiped);
    let ask =
        |who: Identity| crate::raising::white_out_if_fainted_onto(&fx.ctx_at(at(T0)), who, &defs);

    assert_eq!(ask(a()), None, "monster 12 is conscious");
    assert_eq!(ask(b()), None, "B has no party");
    assert_eq!(ask(c()), None, "C has no character in the game");

    w.edit_monster(12, |m| m.current_hp = 0);
    assert_eq!(
        ask(a()),
        Some(WO_DESTINATION),
        "with monster 12 down too A is whited out"
    );
}

/// A whiteout whose heal errors (the lead has no `monster_pub` row, so nothing is healed) still
/// asks for the relocation and answers its destination.
///
/// kills: `None` answered, or no relocation requested, when the heal errors.
#[test]
fn a_whiteout_whose_heal_errors_still_answers_the_destination_wr261225d_1() {
    let defs = [wo_heal_location(1, 0, 8, 3)];
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    for mid in [11u64, 12] {
        w.edit_monster(mid, |m| m.current_hp = 0);
    }
    assert_eq!(
        w.pubs.remove(11),
        1,
        "PRECONDITION: the lead's monster_pub row is removed"
    );

    assert_eq!(
        crate::raising::white_out_if_fainted_onto(&fx.ctx_at(at(T0)), a(), &defs),
        Some(WO_DESTINATION),
        "the destination is answered although the heal errored"
    );
    assert_eq!(
        w.monster(11).current_hp,
        0,
        "PRECONDITION: the heal errored at the lead"
    );
    let requested: Vec<_> = w
        .intents
        .rows()
        .into_iter()
        .map(|r| (r.entity_id, r.pending_relocation))
        .collect();
    assert_eq!(
        requested,
        vec![(1, Some(WO_DESTINATION))],
        "the relocation is requested"
    );
}

/// `white_out_if_fainted` answers what the whiteout over the shipped heal locations did: the
/// shipped destination for a wiped party, `None` when asked again of the party it healed.
///
/// kills: the shipped wrapper dropping the answer.
#[test]
fn the_shipped_whiteout_answers_the_shipped_destination_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &PAIR);
    for mid in [11u64, 12] {
        w.edit_monster(mid, |m| m.current_hp = 0);
    }

    let ctx = fx.ctx_at(at(T0));
    assert_eq!(
        crate::raising::white_out_if_fainted(&ctx, a()),
        Some(WO_DESTINATION),
        "the wiped party is whited out to zone 0 tile (8, 3)"
    );
    assert_eq!(
        crate::raising::white_out_if_fainted(&ctx, a()),
        None,
        "the healed party is conscious"
    );
}

/// The accepter (side B) of a PvP battle loses with its whole party down: B reads its own column
/// as zone 0, the challenger A reads the same battle with both columns `None`, and a third
/// identity reads no row.
///
/// kills: only side A's player checked; the two columns swapped; the loser's whiteout shown to the
/// winner.
#[test]
fn a_whited_out_accepter_alone_reads_its_whiteout_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let id = wo_surged_pvp(&fx, &w, 300, 1, BattleOutcome::SideAWins);

    assert_eq!(
        wo_read_signals(&fx, b()),
        vec![(id, None, Some(0))],
        "B, whited out, reads its own signal"
    );
    assert_eq!(
        wo_read_signals(&fx, a()),
        vec![(id, None, None)],
        "A reads the battle without B's signal"
    );
    assert!(wo_read_signals(&fx, c()).is_empty(), "C reads no battle");
}

/// The challenger (side A) of a PvP battle loses with its whole party down: A reads its own column
/// as zone 0, the accepter B reads the same battle with both columns `None`, and a third identity
/// reads no row.
///
/// kills: side A's column shown to side B; every PvP whiteout written to side B's column.
#[test]
fn a_whited_out_challenger_alone_reads_its_whiteout_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let id = wo_surged_pvp(&fx, &w, 1, 300, BattleOutcome::SideBWins);

    assert_eq!(
        wo_read_signals(&fx, a()),
        vec![(id, Some(0), None)],
        "A, whited out, reads its own signal"
    );
    assert_eq!(
        wo_read_signals(&fx, b()),
        vec![(id, None, None)],
        "B reads the battle without A's signal"
    );
    assert!(wo_read_signals(&fx, c()).is_empty(), "C reads no battle");
}

/// A PvP battle that wipes both parties (A's units fall from 10 HP, B's from 1, so A wins on HP
/// percent) whites both players out: the stored row holds both signals, and each side reads its
/// own only.
///
/// kills: the winner's whiteout skipped (a signal inferred from the outcome); the second side's
/// write overwriting the first's; a view that hides a column only when the reader's own is `None`.
#[test]
fn a_pvp_battle_that_whites_both_out_shows_each_only_its_own_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    let id = wo_surged_pvp(&fx, &w, 10, 1, BattleOutcome::SideAWins);

    assert_eq!(
        wo_signals(&w, id),
        (Some(0), Some(0)),
        "the stored row holds both whiteouts"
    );
    assert_eq!(
        wo_read_signals(&fx, a()),
        vec![(id, Some(0), None)],
        "A reads its own signal only"
    );
    assert_eq!(
        wo_read_signals(&fx, b()),
        vec![(id, None, Some(0))],
        "B reads its own signal only"
    );
}

/// A Practice battle (one identity on both sides) that fells the player's whole party reaches the
/// player as one row, read as side A: its column zone 0, side B's `None`.
///
/// kills: a Practice battle returned once per side; the player read as side B, so its signal is
/// hidden from it; the second visit of the one identity clearing the signal; side B's stored column
/// copying side A's.
#[test]
fn a_practice_whiteout_reads_once_as_side_a_wr261225d_1() {
    wo_assert_shipped_destination();
    let fx = fixture();
    let (w, _tables) = wo_world(&fx);
    w.join(a(), 1);
    w.seed_party(a(), &QUAD);
    let id = start_pvp(&fx, a(), &[11, 12], a(), &[13, 14], 2, pvp_seed(7), T0);
    deploy(&fx, a(), T0 + 2_000, id, vec![pick(11, 0), pick(12, 1)]).expect("side A staged");
    deploy(&fx, a(), T0 + 3_000, id, vec![pick(13, 0), pick(14, 1)])
        .expect("side B staged: the reveal");
    let side = |s: SideRow| -> Vec<u32> { w.side_units(id, s).iter().map(|u| u.unit_id).collect() };
    let (ua, ub) = (side(SideRow::A), side(SideRow::B));
    let t = T0 + 50_000;
    let row = wo_arm_surge(
        &fx,
        &w,
        id,
        &[(a(), ua.as_slice(), 10), (a(), ub.as_slice(), 1)],
        t,
    );

    fire_advance(&fx, t, row).expect("the round-9 advance fires");
    let tactical = w.tactical(id);
    assert_eq!(
        (tactical.kind, tactical.phase),
        (BattleKind::Practice, Phase::Finished),
        "PRECONDITION: a Practice battle finished"
    );
    assert_eq!(
        tactical.whiteout_zone_b, None,
        "the stored row holds no whiteout for side B"
    );
    assert_eq!(
        wo_read_signals(&fx, a()),
        vec![(id, Some(0), None)],
        "the player reads one row, its whiteout on side A"
    );
}

// ===========================================================================
// The shell's map-derived board fields and wild spawn tiles come from game-core's
// `map_fields` / `wild_spawn`: what `load` builds, how a wild off `spawn_b` is skipped by the
// hooks, and the refusal `materialize` keeps for such a wild row
// ===========================================================================

use game_core::tactics::map::{map_fields, wild_spawn};
use game_core::tactics::{Cell, HaltKind, PlanHaltedEvent};

/// A `wild_index` no shipped battle map has a `spawn_b` slot for.
const NO_SPAWN_B_INDEX: u8 = 9;

/// Move the wild `unit`'s index to `to` CONSISTENTLY: its `battle_unit.wild_index` and the
/// `battle_wild_unit` row holding its current index (so the seed lookup still finds it).
fn move_wild_index(w: &World<'_>, id: u64, unit: u32, to: u8) {
    let from = w
        .unit(unit)
        .wild_index
        .expect("a wild unit names its wild_index");
    w.edit_unit(unit, |u| u.wild_index = Some(to));
    rewrite_wild_row_index(w, id, from, to);
}

/// Rewrite the `battle_wild_unit` row of battle `id` holding `from` to hold `to`, in place.
fn rewrite_wild_row_index(w: &World<'_>, id: u64, from: u8, to: u8) {
    let mut row = w
        .wild_units_of(id)
        .into_iter()
        .find(|r| r.wild_index == from)
        .unwrap_or_else(|| panic!("battle {id} has a battle_wild_unit row for wild {from}"));
    assert_eq!(
        w.wild_units.remove(row.wild_unit_id),
        1,
        "battle_wild_unit {} edited in place",
        row.wild_unit_id
    );
    row.wild_index = to;
    w.wild_units.seed(&row);
}

/// `(attacks, moves, turn ends)` the transcript records for `unit`.
fn acts_in_transcript(w: &World<'_>, id: u64, unit: u32) -> (usize, usize, usize) {
    let mut acts = (0, 0, 0);
    for e in w.events_of(id) {
        let p = &e.payload;
        if matches!(p, EventPayload::Executed(x) if x.attacker == unit)
            || matches!(p, EventPayload::Missed(x) if x.attacker == unit)
        {
            acts.0 += 1;
        }
        if matches!(p, EventPayload::Moved(m) if m.unit == unit) {
            acts.1 += 1;
        }
        if matches!(p, EventPayload::TurnEnded(t) if t.unit == unit) {
            acts.2 += 1;
        }
    }
    acts
}

/// Every `PlanHalted` event of battle `id`'s transcript, in `seq` order.
fn plan_halts_of(w: &World<'_>, id: u64) -> Vec<PlanHaltedEvent> {
    w.events_of(id)
        .into_iter()
        .filter_map(|e| match e.payload {
            EventPayload::PlanHalted(h) => Some(h),
            _ => None,
        })
        .collect()
}

/// `load` builds width, height, terrain and line-of-sight blockers exactly as game-core's
/// `map_fields` does for the battle's content map, on a 7x7 and an 8x8 map with non-uniform
/// terrain. Kills: a grid taken from another map, a constant terrain fill, a grid of the wrong
/// size. Every content map is square and sets no blocker, so grid order and the blocker copy are
/// proved in game-core's own `map_fields` test.
#[test]
fn load_builds_the_map_fields_game_core_builds_for_the_battle_map_rb153() {
    let mut sizes: Vec<(u8, u8)> = Vec::new();
    let mut non_uniform = false;
    for map_id in [3_u32, 6] {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1);
        w.seed_party(a(), &PAIR);
        let id = if map_id == 3 {
            start(&fx, a(), seed_for(map_id, Some(1)), None, T0)
        } else {
            let id = start(&fx, a(), seed_for(map_id, None), Some(2), T0);
            deploy(&fx, a(), T0 + 10_000, id, vec![pick(12, 0), pick(11, 1)])
                .expect("a legal pick set deploys");
            id
        };
        let t = w.tactical(id);
        assert_eq!(
            (t.map_id, t.phase),
            (map_id, Phase::Active),
            "PRECONDITION: a live battle on map {map_id}"
        );
        let state = loaded(&fx, id, T0 + 20_000).state;
        let want = map_fields(&map_def(map_id));
        assert_eq!(state.width, want.width, "map {map_id}: width");
        assert_eq!(state.height, want.height, "map {map_id}: height");
        assert_eq!(state.terrain, want.terrain, "map {map_id}: terrain");
        assert_eq!(
            state.blocks_los, want.blocks_los,
            "map {map_id}: blocks_los"
        );
        sizes.push((want.width, want.height));
        non_uniform |= want.terrain.iter().any(|tile| *tile != want.terrain[0]);
    }
    assert_ne!(
        sizes[0], sizes[1],
        "PRECONDITION: the two maps differ in size"
    );
    assert!(
        non_uniform,
        "PRECONDITION: at least one map has more than one terrain"
    );
}

/// A wild whose `wild_index` has no `spawn_b` slot gets no wild entry in the hooks: its AI turn
/// is `[EndTurn]` (no attack, no move), every reducer call is `Ok`, and the round runs on to the
/// party's next window. The arm without the edit has the same wild attack, so the skip is the
/// only difference. Kills: a reducer refusing the battle over the missing spawn; a fallback
/// spawn tile that lets the wild plan its attack; a panic on the out-of-range index.
#[test]
fn a_wild_off_the_maps_spawn_b_ends_its_turn_and_no_reducer_refuses_rb153() {
    for skip in [true, false] {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        seat_in_light_range(&w, live.u1, live.wild);
        let map = map_def(w.tactical(live.id).map_id);
        assert!(
            map.spawn_b.len() <= usize::from(NO_SPAWN_B_INDEX),
            "PRECONDITION: the map has fewer than {} spawn_b slots",
            NO_SPAWN_B_INDEX + 1
        );
        assert_eq!(
            wild_spawn(&map, NO_SPAWN_B_INDEX),
            None,
            "PRECONDITION: game-core has no spawn tile for the index"
        );
        if skip {
            move_wild_index(&w, live.id, live.wild, NO_SPAWN_B_INDEX);
        }
        let seated = w.unit(live.wild);
        let party_hp = |w: &World<'_>| w.unit(live.u1).cur_hp + w.unit(live.u2).cur_hp;
        assert_eq!(party_hp(&w), 600, "PRECONDITION: the party is unhurt");
        assert_eq!(
            submit(
                &fx,
                a(),
                T0 + 1_000,
                live.id,
                live.u2,
                vec![QueuedAction::EndTurn]
            ),
            Ok(()),
            "skip={skip}: pre-queue u2's End"
        );
        assert_eq!(
            submit(
                &fx,
                a(),
                T0 + 2_000,
                live.id,
                live.u1,
                vec![QueuedAction::EndTurn]
            ),
            Ok(()),
            "skip={skip}: u1 ends live and the chain runs the wild's turn"
        );
        let (attacks, moves, turn_ends) = acts_in_transcript(&w, live.id, live.wild);
        if !skip {
            assert_eq!(attacks, 1, "ANTI-VACUITY: the in-range wild attacks");
            assert!(party_hp(&w) < 600, "ANTI-VACUITY: its hit landed");
            continue;
        }
        assert_eq!(
            (attacks, moves, turn_ends),
            (0, 0, 1),
            "the skipped wild's turn is a lone EndTurn"
        );
        let after = w.unit(live.wild);
        assert_eq!(
            (after.x, after.y),
            (seated.x, seated.y),
            "the wild did not move"
        );
        assert_eq!(party_hp(&w), 600, "the party keeps its HP");
        assert_eq!(
            w.anchor(live.id).expect("the anchor exists").state.outcome,
            BattleOutcome::Ongoing,
            "the battle is still live"
        );
        let t = w.tactical(live.id);
        assert_eq!(
            (t.turn_state, t.round),
            (TurnState::Advancing, 2),
            "the round ran past the wild to the boundary"
        );
        let adv = w.advances_of(live.id);
        assert_eq!(adv.len(), 1, "exactly one advance row");
        assert_eq!(
            fire_advance(&fx, T0 + 3_000, advance_args(&adv[0])),
            Ok(()),
            "the boundary fire over the skipped wild is Ok"
        );
        let next = w.tactical(live.id).turn_state;
        assert!(
            next == TurnState::Waiting(live.u1) || next == TurnState::Waiting(live.u2),
            "a party unit holds the window again, got {next:?}"
        );
    }
}

/// A pre-queued Recruit aimed at a wild off `spawn_b` halts `TargetGone` at pop and spends
/// nothing (bait, draw, AP); the seed row moves with the index, so only the missing spawn
/// makes the target gone. The arm without the edit resolves the same recruit. Kills: a fallback
/// spawn that keeps the wild recruitable; a reducer refusing the submit.
#[test]
fn a_recruit_of_a_wild_off_the_maps_spawn_b_halts_target_gone_spending_nothing_rb153() {
    for skip in [true, false] {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        let (p, q) = (w.unit(live.u1), w.unit(live.u2));
        assert_eq!(
            (p.y, q.y, p.x + 2),
            (1, 1, q.x),
            "PRECONDITION: u1 and u2 stand two tiles apart on row 1"
        );
        w.edit_unit(live.wild, |u| {
            u.x = p.x + 1;
            u.y = p.y;
        });
        w.inventory.seed(&Inventory {
            inv_id: 501,
            owner_identity: a(),
            item_id: 1,
            count: 2,
        });
        let recruit = QueuedAction::Recruit(RecruitAction {
            target: live.wild,
            bait: Some(1),
        });
        assert_eq!(
            submit(&fx, a(), T0 + 10_000, live.id, live.u2, vec![recruit]),
            Ok(()),
            "skip={skip}: a pre-queued recruit is stored"
        );
        if skip {
            move_wild_index(&w, live.id, live.wild, NO_SPAWN_B_INDEX);
        }
        let seq = w.secret(live.id).action_seq;
        assert_eq!(
            submit(
                &fx,
                a(),
                T0 + 20_000,
                live.id,
                live.u1,
                vec![QueuedAction::EndTurn]
            ),
            Ok(()),
            "skip={skip}: u1 ends its turn and u2's plan pops"
        );
        let recruit_results = w
            .events_of(live.id)
            .iter()
            .filter(|e| matches!(e.payload, EventPayload::RecruitResult(_)))
            .count();
        if !skip {
            assert_eq!(
                (plan_halts_of(&w, live.id), recruit_results),
                (Vec::new(), 1),
                "ANTI-VACUITY: the in-range wild's recruit resolves"
            );
            continue;
        }
        assert_eq!(
            plan_halts_of(&w, live.id),
            vec![PlanHaltedEvent {
                unit: live.u2,
                idx: 0,
                reason_kind: HaltKind::TargetGone
            }]
        );
        assert_eq!(recruit_results, 0, "no recruit resolves");
        let held: u32 = w
            .inventory
            .rows()
            .iter()
            .filter(|r| r.owner_identity == a() && r.item_id == 1)
            .map(|r| r.count)
            .sum();
        assert_eq!(held, 2, "the bait is untouched");
        assert_eq!(w.secret(live.id).action_seq, seq, "no draw");
        let ap_turn = load_tactics_tuning()
            .expect("tactics tuning content loads")
            .ap_turn;
        assert_eq!(w.unit(live.u2).ap, ap_turn, "no AP spent");
        assert_eq!(w.unit(live.wild).state, UnitState::Active);
        assert!(
            w.monsters
                .rows()
                .iter()
                .all(|m| PAIR.iter().any(|&(mid, ..)| mid == m.monster_id)),
            "no monster is inserted"
        );
        assert!(
            w.playtests.rows().iter().all(|e| e.battle_id != live.id),
            "a halted attempt writes no playtest row"
        );
    }
}

/// A Territorial wild at an in-range index plans from `wild_spawn(map, wild_index)`: seated
/// where only a move beyond the leash around that spawn reaches a party unit, game-core's plan
/// from the spawn holds while the plan from its own tile attacks, and the real wild turn holds
/// (no attack, no move). Kills: the leash taken from the wild's own tile instead of its spawn.
/// `a_wild_is_leashed_to_its_own_spawn_b_slot_not_another_rb153` separates the spawn slots.
#[test]
fn a_territorial_wild_plans_its_turn_from_its_spawn_b_tile_rb153() {
    let fx = fixture();
    let w = world(&fx);
    let live = live_pair(&fx, &w);
    let row = w.unit(live.wild);
    assert_eq!(
        species_def(row.species_id).tactics.stance,
        Stance::Territorial,
        "PRECONDITION: the wild's species is Territorial"
    );
    assert!(
        matches!(row.stance, Some(StanceRow::Territorial)),
        "PRECONDITION: the wild's row carries its Territorial stance"
    );
    let map = map_def(w.tactical(live.id).map_id);
    let idx = row.wild_index.expect("a wild unit names its wild_index");
    let spawn = wild_spawn(&map, idx).expect("PRECONDITION: the wild's index is on spawn_b");
    let tuning = load_tactics_tuning().expect("tactics tuning content loads");
    let plan_from = |st: &TacticalState, anchor: Cell| {
        game_core::tactics::plan(st, live.wild, Stance::Territorial, anchor, &tuning)
    };

    // The first free tile (row-major) where the spawn-leashed plan holds but the plan leashed
    // to the tile itself attacks.
    let st0 = loaded(&fx, live.id, T0).state;
    let occupied: Vec<Cell> = st0
        .units
        .iter()
        .filter(|u| u.id != live.wild)
        .map(|u| u.pos)
        .collect();
    let tile = (0..st0.height)
        .flat_map(|y| (0..st0.width).map(move |x| Cell { x, y }))
        .filter(|c| !occupied.contains(c))
        .find(|&c| {
            let mut st = st0.clone();
            st.units
                .iter_mut()
                .find(|u| u.id == live.wild)
                .expect("the wild is on the board")
                .pos = c;
            plan_from(&st, spawn) == [QueuedAction::EndTurn]
                && plan_from(&st, c)
                    .iter()
                    .any(|e| matches!(e, QueuedAction::Skill(_)))
        })
        .expect("PRECONDITION: some tile makes the spawn decide the wild's plan");
    w.edit_unit(live.wild, |u| {
        u.x = tile.x;
        u.y = tile.y;
    });

    let st = loaded(&fx, live.id, T0).state;
    let want = plan_from(&st, spawn);
    assert_eq!(
        want,
        vec![QueuedAction::EndTurn],
        "leashed to its spawn the wild holds"
    );
    assert_ne!(
        plan_from(&st, tile),
        want,
        "ANTI-VACUITY: leashed to its own tile the wild would attack"
    );

    let party_hp = |w: &World<'_>| w.unit(live.u1).cur_hp + w.unit(live.u2).cur_hp;
    assert_eq!(party_hp(&w), 600, "PRECONDITION: the party is unhurt");
    submit(
        &fx,
        a(),
        T0 + 1_000,
        live.id,
        live.u2,
        vec![QueuedAction::EndTurn],
    )
    .expect("pre-queue u2's End");
    submit(
        &fx,
        a(),
        T0 + 2_000,
        live.id,
        live.u1,
        vec![QueuedAction::EndTurn],
    )
    .expect("u1 ends live and the chain runs the wild's turn");
    assert_eq!(
        acts_in_transcript(&w, live.id, live.wild),
        (0, 0, 1),
        "the wild's real turn is the spawn-leashed EndTurn"
    );
    let after = w.unit(live.wild);
    assert_eq!(
        (after.x, after.y),
        (tile.x, tile.y),
        "the wild held its tile"
    );
    assert_eq!(party_hp(&w), 600, "the party keeps its HP");
}

/// `materialize` refuses a `battle_wild_unit` row whose `wild_index` has no `spawn_b` slot, with
/// the quoted message and before any write; the same deploy with the row restored is admitted.
/// Kills: the refusal dropped (a wild seated on a fallback tile or skipped); a write before the
/// refusal; a message naming another map or index.
#[test]
fn deploy_refuses_a_wild_row_off_the_maps_spawn_b_and_writes_nothing_rb153() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    let map_id = w.tactical(id).map_id;
    let map = map_def(map_id);
    assert_eq!(
        w.wild_units_of(id)
            .iter()
            .map(|r| r.wild_index)
            .collect::<Vec<u8>>(),
        vec![0, 1],
        "PRECONDITION: a pack of two wild rows"
    );
    assert!(
        map.spawn_b.len() <= usize::from(NO_SPAWN_B_INDEX),
        "PRECONDITION: the map has fewer than {} spawn_b slots",
        NO_SPAWN_B_INDEX + 1
    );
    assert_eq!(
        wild_spawn(&map, NO_SPAWN_B_INDEX),
        None,
        "PRECONDITION: game-core has no spawn tile for the index"
    );
    rewrite_wild_row_index(&w, id, 1, NO_SPAWN_B_INDEX);

    let before = w.snapshot();
    assert_eq!(
        deploy(&fx, a(), T0 + 10_000, id, vec![pick(12, 0), pick(11, 1)]),
        Err(format!(
            "map {map_id} has no spawn for wild {NO_SPAWN_B_INDEX}"
        ))
    );
    assert_eq!(
        changed(&before, &w.snapshot()),
        none(),
        "the refused deploy writes nothing"
    );

    rewrite_wild_row_index(&w, id, NO_SPAWN_B_INDEX, 1);
    deploy(&fx, a(), T0 + 10_000, id, vec![pick(12, 0), pick(11, 1)])
        .expect("with the row back on spawn_b the same deploy is admitted");
    assert_eq!(w.tactical(id).phase, Phase::Active);
}

/// What the transcript and the board show of a wild's plan: `(attacks, moves, final tile)`, the
/// final tile being the last Move's destination, or `from` when the plan does not move.
fn plan_outcome(plan: &[QueuedAction], from: Cell) -> (usize, usize, Cell) {
    let attacks = plan
        .iter()
        .filter(|e| matches!(e, QueuedAction::Skill(_)))
        .count();
    let dests: Vec<Cell> = plan
        .iter()
        .filter_map(|e| match e {
            QueuedAction::Move(m) => Some(m.dest()),
            _ => None,
        })
        .collect();
    (attacks, dests.len(), dests.last().copied().unwrap_or(from))
}

/// `st` with each `(unit, tile)` of `seats` standing on its tile.
fn with_units_seated(st: &TacticalState, seats: &[(u32, Cell)]) -> TacticalState {
    let mut out = st.clone();
    for &(id, tile) in seats {
        out.units
            .iter_mut()
            .find(|u| u.id == id)
            .unwrap_or_else(|| panic!("unit {id} is on the board"))
            .pos = tile;
    }
    out
}

/// For EVERY slot `k` of the map's `spawn_b`, a Territorial wild given `wild_index` k plays the
/// turn game-core plans when leashed to `wild_spawn(map, k)`. Each world is seated (wild tile,
/// and u1's tile when the wild's tile alone is not enough) so that the outcome leashed to slot k
/// (attacks, moves, final tile) differs from the outcome leashed to every other slot AND from a
/// lone `[EndTurn]` (the skipped wild); in practice the right slot lets the wild move in and
/// attack. Kills: a server leash read from `wild_index + 1` (or `- 1`), from any constant slot,
/// or from no slot at all, i.e. any server plan that disagrees with the client's
/// `wild_spawn(map, wild_index)`.
#[test]
fn a_wild_is_leashed_to_its_own_spawn_b_slot_not_another_rb153() {
    let slots = u8::try_from(map_def(1).spawn_b.len()).expect("spawn_b fits in u8");
    assert!(
        slots >= 2,
        "PRECONDITION: map 1 has two or more spawn_b slots"
    );
    let tuning = load_tactics_tuning().expect("tactics tuning content loads");
    for k in 0..slots {
        let fx = fixture();
        let w = world(&fx);
        let live = live_pair(&fx, &w);
        assert_eq!(
            w.tactical(live.id).map_id,
            1,
            "PRECONDITION: the pack-1 battle is on map 1"
        );
        let map = map_def(1);
        assert!(
            matches!(w.unit(live.wild).stance, Some(StanceRow::Territorial)),
            "PRECONDITION: the wild's row carries its Territorial stance"
        );
        if w.unit(live.wild).wild_index != Some(k) {
            move_wild_index(&w, live.id, live.wild, k);
        }
        let spawns: Vec<Cell> = (0..slots)
            .map(|j| wild_spawn(&map, j).expect("PRECONDITION: every spawn_b slot has a tile"))
            .collect();
        let seen = |st: &TacticalState, slot: u8, from: Cell| {
            let plan = game_core::tactics::plan(
                st,
                live.wild,
                Stance::Territorial,
                spawns[usize::from(slot)],
                &tuning,
            );
            plan_outcome(&plan, from)
        };
        let separates = |st: &TacticalState, from: Cell| {
            let right = seen(st, k, from);
            right != (0, 0, from)
                && (0..slots)
                    .filter(|&j| j != k)
                    .all(|j| seen(st, j, from) != right)
        };

        // The first seating (u1 at home first, then u1 on each free tile; the wild on each free
        // tile, row-major) where slot k's leash alone decides the wild's turn.
        let st0 = loaded(&fx, live.id, T0).state;
        let board: Vec<Cell> = (0..st0.height)
            .flat_map(|y| (0..st0.width).map(move |x| Cell { x, y }))
            .collect();
        let others_vec: Vec<Cell> = st0
            .units
            .iter()
            .filter(|u| u.id != live.wild && u.id != live.u1)
            .map(|u| u.pos)
            .collect();
        let others = &others_vec;
        let u1_home = st0.unit(live.u1).expect("u1 is on the board").pos;
        let (u1_at, tile) = std::iter::once(u1_home)
            .chain(board.iter().copied().filter(|&c| c != u1_home))
            .filter(|c| !others.contains(c))
            .flat_map(|p| {
                board
                    .iter()
                    .copied()
                    .filter(move |&c| c != p && !others.contains(&c))
                    .map(move |c| (p, c))
            })
            .find(|&(p, c)| separates(&with_units_seated(&st0, &[(live.u1, p), (live.wild, c)]), c))
            .unwrap_or_else(|| {
                panic!("PRECONDITION: some seating makes slot {k}'s leash alone decide the turn")
            });
        w.edit_unit(live.u1, |u| {
            u.x = u1_at.x;
            u.y = u1_at.y;
        });
        w.edit_unit(live.wild, |u| {
            u.x = tile.x;
            u.y = tile.y;
        });

        let st = loaded(&fx, live.id, T0).state;
        let want = seen(&st, k, tile);
        assert_ne!(
            want,
            (0, 0, tile),
            "slot {k}: leashed to its own slot the wild acts"
        );
        for j in (0..slots).filter(|&j| j != k) {
            assert_ne!(
                seen(&st, j, tile),
                want,
                "ANTI-VACUITY: slot {k}: leashed to slot {j} the wild's turn would differ"
            );
        }

        submit(
            &fx,
            a(),
            T0 + 1_000,
            live.id,
            live.u2,
            vec![QueuedAction::EndTurn],
        )
        .expect("pre-queue u2's End");
        submit(
            &fx,
            a(),
            T0 + 2_000,
            live.id,
            live.u1,
            vec![QueuedAction::EndTurn],
        )
        .expect("u1 ends live and the chain runs the wild's turn");
        let (attacks, moves, turn_ends) = acts_in_transcript(&w, live.id, live.wild);
        let after = w.unit(live.wild);
        assert_eq!(
            (
                attacks,
                moves,
                turn_ends,
                Cell {
                    x: after.x,
                    y: after.y
                }
            ),
            (want.0, want.1, 1, want.2),
            "slot {k}: the wild's real turn is the one leashed to spawn_b[{k}]"
        );
    }
}

/// In a pack of two, only the wild whose `wild_index` has no `spawn_b` slot is skipped: it ends
/// its turn without attacking or moving, while its packmate at an in-range index, seated where
/// its spawn-leashed plan attacks or moves, plays exactly that plan, and every reducer call is
/// `Ok`. Kills: the hooks dropping every wild of the battle as soon as one wild has no spawn tile.
#[test]
fn only_the_wild_off_the_maps_spawn_b_is_skipped_its_packmate_still_acts_rb153() {
    let fx = fixture();
    let w = world(&fx);
    let id = deploying_pair(&fx, &w);
    assert_eq!(
        deploy(&fx, a(), T0 + 1_000, id, vec![pick(11, 0), pick(12, 1)]),
        Ok(()),
        "the pack-2 battle deploys"
    );
    let party = w.side_units(id, SideRow::A);
    let wilds = w.side_units(id, SideRow::B);
    assert_eq!(
        (party.len(), wilds.len()),
        (2, 2),
        "PRECONDITION: the whole PAIR against a pack of two"
    );
    let (u1, u2) = (party[0].unit_id, party[1].unit_id);
    let (skipped, packmate) = (wilds[0].unit_id, wilds[1].unit_id);
    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Waiting(u1),
        "PRECONDITION: the fastest party member holds the first window"
    );
    let map = map_def(w.tactical(id).map_id);
    assert_eq!(
        wild_spawn(&map, NO_SPAWN_B_INDEX),
        None,
        "PRECONDITION: game-core has no spawn tile for the index"
    );
    move_wild_index(&w, id, skipped, NO_SPAWN_B_INDEX);

    let row = w.unit(packmate);
    let idx = row.wild_index.expect("a wild unit names its wild_index");
    let spawn = wild_spawn(&map, idx).expect("PRECONDITION: the packmate's index is on spawn_b");
    let stance = [Stance::Aggressive, Stance::Territorial, Stance::Skittish]
        .into_iter()
        .find(|&s| row.stance == Some(stance_row(s)))
        .expect("PRECONDITION: the packmate's row carries its stance");
    let tuning = load_tactics_tuning().expect("tactics tuning content loads");
    let seen = |st: &TacticalState, from: Cell| {
        plan_outcome(
            &game_core::tactics::plan(st, packmate, stance, spawn, &tuning),
            from,
        )
    };

    // The first seating (u1 at home first, then u1 on each free tile; the packmate on each free
    // tile, row-major) where the packmate's spawn-leashed plan is more than a lone EndTurn.
    let st0 = loaded(&fx, id, T0 + 1_000).state;
    let board: Vec<Cell> = (0..st0.height)
        .flat_map(|y| (0..st0.width).map(move |x| Cell { x, y }))
        .collect();
    let others_vec: Vec<Cell> = st0
        .units
        .iter()
        .filter(|u| u.id != packmate && u.id != u1)
        .map(|u| u.pos)
        .collect();
    let others = &others_vec;
    let u1_home = st0.unit(u1).expect("u1 is on the board").pos;
    let (u1_at, tile) = std::iter::once(u1_home)
        .chain(board.iter().copied().filter(|&c| c != u1_home))
        .filter(|c| !others.contains(c))
        .flat_map(|p| {
            board
                .iter()
                .copied()
                .filter(move |&c| c != p && !others.contains(&c))
                .map(move |c| (p, c))
        })
        .find(|&(p, c)| seen(&with_units_seated(&st0, &[(u1, p), (packmate, c)]), c) != (0, 0, c))
        .expect("PRECONDITION: some seating makes the packmate attack or move");
    w.edit_unit(u1, |u| {
        u.x = u1_at.x;
        u.y = u1_at.y;
    });
    w.edit_unit(packmate, |u| {
        u.x = tile.x;
        u.y = tile.y;
    });

    let want = seen(&loaded(&fx, id, T0 + 1_000).state, tile);
    assert_ne!(
        want,
        (0, 0, tile),
        "PRECONDITION: leashed to its spawn the packmate attacks or moves"
    );
    let skipped_at = w.unit(skipped);

    assert_eq!(
        submit(&fx, a(), T0 + 20_000, id, u2, vec![QueuedAction::EndTurn]),
        Ok(()),
        "pre-queue u2's End"
    );
    assert_eq!(
        submit(&fx, a(), T0 + 30_000, id, u1, vec![QueuedAction::EndTurn]),
        Ok(()),
        "u1 ends live and the chain runs both wild turns"
    );

    assert_eq!(
        acts_in_transcript(&w, id, skipped),
        (0, 0, 1),
        "the wild off spawn_b plays a lone EndTurn"
    );
    let skipped_after = w.unit(skipped);
    assert_eq!(
        (skipped_after.x, skipped_after.y),
        (skipped_at.x, skipped_at.y),
        "the wild off spawn_b did not move"
    );
    let (attacks, moves, turn_ends) = acts_in_transcript(&w, id, packmate);
    let after = w.unit(packmate);
    assert_eq!(
        (
            attacks,
            moves,
            turn_ends,
            Cell {
                x: after.x,
                y: after.y
            }
        ),
        (want.0, want.1, 1, want.2),
        "the packmate plays the turn leashed to its own spawn_b slot"
    );

    assert_eq!(
        w.tactical(id).turn_state,
        TurnState::Advancing,
        "the round ran past both wilds to the boundary"
    );
    let adv = w.advances_of(id);
    assert_eq!(adv.len(), 1, "exactly one advance row");
    assert_eq!(
        fire_advance(&fx, T0 + 40_000, advance_args(&adv[0])),
        Ok(()),
        "the boundary fire over the skipped wild is Ok"
    );
}

// ===========================================================================
// The item hook's count: the owner's stack net of what their trades lock
// ===========================================================================
//
// The submit reducer refuses every `Item` entry outright, so a Recruit's bait is the one plan
// entry that reaches the hook's count, and a Recruit is always alone: a plan uses its bait once.
// Each arm therefore sits the free amount on either side of 1: a stack one above the locks is
// stored, a stack the locks reach is refused with `held: 0`.

/// The bait every arm pre-queues (content item 1 carries a recruit bonus).
const LOCKED_BAIT: u32 = 1;
/// An item id the walker's locks name instead of the bait in the other-item control.
const UNRELATED_ITEM: u32 = 2;
/// The submit gate's refusal when the walker's free bait is 0 and the plan needs 1.
const NO_FREE_BAIT: &str = "submit_queue: ItemNotHeld { item_id: 1, needed: 1, held: 0 }";

/// A trade session between `a()` and `b()` whose `a()` side lists `qty` of `item_id`: `a()` opens
/// it (`walker_opens`) or is its partner, and `a()`'s side is `confirmed` or not. `b()`'s side
/// lists 3 of the bait and is always confirmed: it is never `a()`'s lock.
fn bait_lock_session(
    session_id: u64,
    walker_opens: bool,
    confirmed: bool,
    item_id: u32,
    qty: u32,
) -> crate::schema::TradeSession {
    use game_core::trading::{TradeItem, TradeSessionOffer};
    let walker_side = TradeSessionOffer {
        items: vec![TradeItem { item_id, qty }],
        ..Default::default()
    };
    let stranger_side = TradeSessionOffer {
        items: vec![TradeItem {
            item_id: LOCKED_BAIT,
            qty: 3,
        }],
        ..Default::default()
    };
    let (opener, partner) = if walker_opens { (a(), b()) } else { (b(), a()) };
    let (opener_offer, partner_offer) = if walker_opens {
        (walker_side, stranger_side)
    } else {
        (stranger_side, walker_side)
    };
    crate::schema::TradeSession {
        session_id,
        opener,
        partner,
        opener_offer,
        partner_offer,
        opener_confirmed: !walker_opens || confirmed,
        partner_confirmed: walker_opens || confirmed,
        revision: 0,
        created_at_ms: T0,
    }
}

/// An active legacy offer between `a()` and `b()` whose `a()` side lists `qty` of `item_id`:
/// `a()` initiates it (`walker_initiates`) or is its counterparty. `b()`'s side lists 3 of the
/// bait: it is never `a()`'s lock.
fn bait_lock_offer(trade_id: u64, walker_initiates: bool, item_id: u32, qty: u32) -> TradeOffer {
    use game_core::trading::TradeItem;
    let walker_items = vec![TradeItem { item_id, qty }];
    let stranger_items = vec![TradeItem {
        item_id: LOCKED_BAIT,
        qty: 3,
    }];
    if walker_initiates {
        TradeOffer {
            initiator_items: walker_items,
            counterparty_items: stranger_items,
            ..offer(trade_id, a(), b(), Vec::new())
        }
    } else {
        TradeOffer {
            initiator_items: stranger_items,
            counterparty_items: walker_items,
            ..offer(trade_id, b(), a(), Vec::new())
        }
    }
}

/// u2's pre-queued Recruit of the wild with the bait.
fn baited_recruit(live: &Live) -> QueuedAction {
    QueuedAction::Recruit(RecruitAction {
        target: live.wild,
        bait: Some(LOCKED_BAIT),
    })
}

/// One arm over a fresh live battle: `a()` holds `stack` of the bait split over two inventory
/// rows (a stranger holds 9 more), the given sessions and offers are seeded, and u2 pre-queues a
/// Recruit with the bait. `stored`: the plan is stored and only `battle_queue` changes; otherwise
/// it is refused with [`NO_FREE_BAIT`] and nothing is written.
fn assert_bait_submit(
    label: &str,
    stack: u32,
    sessions: &[crate::schema::TradeSession],
    offers: &[TradeOffer],
    stored: bool,
) {
    let fx = fixture();
    let w = world(&fx);
    let session_rows = trade_session_table(&fx);
    let live = live_pair(&fx, &w);
    for (inv_id, owner_identity, count) in [(501, a(), stack - 2), (502, a(), 2), (503, b(), 9)] {
        w.inventory.seed(&Inventory {
            inv_id,
            owner_identity,
            item_id: LOCKED_BAIT,
            count,
        });
    }
    for s in sessions {
        session_rows.seed(s);
    }
    for o in offers {
        w.offers.seed(o);
    }
    let held: u32 = w
        .inventory
        .rows()
        .iter()
        .filter(|r| r.owner_identity == a() && r.item_id == LOCKED_BAIT)
        .map(|r| r.count)
        .sum();
    assert_eq!(
        (held, session_rows.rows().len(), w.offers.rows().len()),
        (stack, sessions.len(), offers.len()),
        "{label}: PRECONDITION: the walker's stack and every lock row are seeded"
    );
    assert!(
        w.queues_of(live.id).is_empty(),
        "{label}: PRECONDITION: no plan is stored yet"
    );
    let recruit = baited_recruit(&live);
    let before = (w.snapshot(), row_set(&session_rows.rows()));
    fx.reset_writes();
    let got = submit(&fx, a(), T0 + 10_000, live.id, live.u2, vec![recruit]);
    let after = (w.snapshot(), row_set(&session_rows.rows()));
    assert_eq!(before.1, after.1, "{label}: the session rows are unchanged");
    if stored {
        assert_eq!(got, Ok(()), "{label}: the plan is stored");
        assert_eq!(
            changed(&before.0, &after.0),
            vec!["battle_queue"],
            "{label}: the stored plan is the only write"
        );
        let plans: Vec<(u32, Vec<QueuedAction>)> = w
            .queues_of(live.id)
            .into_iter()
            .map(|q| (q.unit_id, q.entries))
            .collect();
        assert_eq!(
            plans,
            vec![(live.u2, vec![recruit, QueuedAction::EndTurn])],
            "{label}: the stored plan is the Recruit plus the appended EndTurn"
        );
    } else {
        assert_eq!(got, Err(NO_FREE_BAIT.to_string()), "{label}: refused");
        assert_eq!(
            changed(&before.0, &after.0),
            none(),
            "{label}: the refusal writes nothing"
        );
        for table in ["battle_queue", "inventory", "trade_offer", "trade_session"] {
            assert_eq!(fx.writes_to(table), 0, "{label}: no write to {table}");
        }
    }
}

/// The walker's confirmed side of a session nets out of the bait count, whether the walker
/// opened the session or joined it: a stack of 5 under a lock of 5 has no free bait, a stack of 5
/// under a lock of 4 has exactly the one the plan needs.
/// kills: the hook reporting the raw stack; the opener or the partner role left out; the other
/// participant's confirmed side counted against the walker.
#[test]
fn the_bait_count_nets_the_walkers_confirmed_session_side_rb155_1() {
    for (role, walker_opens) in [("opener", true), ("partner", false)] {
        assert_bait_submit(
            &format!("{role}, stack 5, locked 5"),
            5,
            &[bait_lock_session(710, walker_opens, true, LOCKED_BAIT, 5)],
            &[],
            false,
        );
        assert_bait_submit(
            &format!("{role}, stack 5, locked 4"),
            5,
            &[bait_lock_session(710, walker_opens, true, LOCKED_BAIT, 4)],
            &[],
            true,
        );
    }
}

/// An active legacy offer nets out of the bait count, whether the walker initiated it or is its
/// counterparty: stack 5 under a lock of 5 has no free bait, under a lock of 4 it has one.
/// kills: the hook reporting the raw stack; the initiator or the counterparty chain left out; the
/// other party's offered items counted against the walker.
#[test]
fn the_bait_count_nets_the_walkers_legacy_offer_rb155_1() {
    for (role, walker_initiates) in [("initiator", true), ("counterparty", false)] {
        assert_bait_submit(
            &format!("{role}, stack 5, locked 5"),
            5,
            &[],
            &[bait_lock_offer(41, walker_initiates, LOCKED_BAIT, 5)],
            false,
        );
        assert_bait_submit(
            &format!("{role}, stack 5, locked 4"),
            5,
            &[],
            &[bait_lock_offer(41, walker_initiates, LOCKED_BAIT, 4)],
            true,
        );
    }
}

/// A confirmed session side (3) and a legacy offer (2) together lock 5: a stack of 5 has no free
/// bait, a stack of 6 has exactly one.
/// kills: netting only the sessions (5 − 3 = 2 free) or only the offers (5 − 2 = 3 free).
#[test]
fn the_bait_count_nets_a_session_and_an_offer_together_rb155_1() {
    let session = [bait_lock_session(710, true, true, LOCKED_BAIT, 3)];
    let legacy = [bait_lock_offer(41, true, LOCKED_BAIT, 2)];
    assert_bait_submit("stack 5, locked 3 + 2", 5, &session, &legacy, false);
    assert_bait_submit("stack 6, locked 3 + 2", 6, &session, &legacy, true);
}

/// An unconfirmed session side and locks on another item leave the whole stack free: a stack of
/// 5 beside each such lock of 5 stores the plan.
/// kills: counting an unconfirmed side; a lock counted whatever item it names.
#[test]
fn an_unconfirmed_side_or_another_items_lock_leaves_the_bait_free_rb155_1() {
    for (role, walker_opens) in [("opener", true), ("partner", false)] {
        assert_bait_submit(
            &format!("{role}, unconfirmed side locking 5 of the bait"),
            5,
            &[bait_lock_session(710, walker_opens, false, LOCKED_BAIT, 5)],
            &[],
            true,
        );
    }
    assert_bait_submit(
        "confirmed side and legacy offer locking 5 of another item",
        5,
        &[bait_lock_session(710, true, true, UNRELATED_ITEM, 5)],
        &[bait_lock_offer(41, true, UNRELATED_ITEM, 5)],
        true,
    );
}

/// Locks past the stack leave no free bait (never a wrapped count): stack 5 under a confirmed
/// side of 7, under a legacy offer of 7, and under both (7 + 7).
/// kills: a bare `held - locked` (overflows); a wrapping subtraction that reports a huge count.
#[test]
fn locks_past_the_stack_leave_no_free_bait_rb155_1() {
    assert_bait_submit(
        "stack 5, session lock 7",
        5,
        &[bait_lock_session(710, true, true, LOCKED_BAIT, 7)],
        &[],
        false,
    );
    assert_bait_submit(
        "stack 5, offer lock 7",
        5,
        &[],
        &[bait_lock_offer(41, false, LOCKED_BAIT, 7)],
        false,
    );
    assert_bait_submit(
        "stack 5, session lock 7 and offer lock 7",
        5,
        &[bait_lock_session(710, false, true, LOCKED_BAIT, 7)],
        &[bait_lock_offer(41, true, LOCKED_BAIT, 7)],
        false,
    );
}
