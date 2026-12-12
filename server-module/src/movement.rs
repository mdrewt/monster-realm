//! `movement` — server-module domain submodule.
//!
//! Server-authoritative, per-zone movement. `game_core::MOVE_APPLY` chooses how an
//! accepted input is applied, and the build runs `Accept` (below). Under `Tick` the input
//! waits in the character's PRIVATE `move_intent` row, no public row is written, and the scheduled
//! `movement_tick` drains at most one per character through `game_core::apply_move`,
//! runs the encounter trigger for the step (a step onto a tile of an encounter
//! kind, at the rate the zone's row holds for it), which opens a TACTICAL wild
//! battle through `tactics::start_wild_tactical` (the one live wild path), takes a
//! warp, and publishes the result on the `character` row.
//! Under `Accept` the reducer call that accepts an input applies it to private walk
//! state on the same row (`apply_at_accept`): `game_core::apply_move_dated` dates it, the
//! encounter is rolled there, a warp is taken at once when the step's slot starts
//! within `game_core::EFFECT_LEAD_MS` and waits on the row when it starts later,
//! and the tick publishes each character's private state. A change in the
//! character's input, and a stop, are published in that call as a `move_event` row
//! (`game_core::input_event` and `stop_event` decide; `publish_event` inserts).
//! The module's tests pin the mode they exercise (`pin_move_apply`).
//! A battle start keeps what each battler has accepted and sets its lock
//! allowance (`grant_lock_allowance`): the intake reducers admit that many more
//! inputs during the battle and refuse the rest, so its avatar comes to rest on
//! the tile its inputs aimed at.
//! A player whose party a battle leaves with no conscious monster is the
//! exception: the tick puts its character on a heal location's tile
//! (`request_relocation`), ahead of everything else it does for the character.
//! A zone ticks only while a player's character is in it (`arm_zone_tick` on
//! entry; the tick that finds the zone empty sends its NPCs home and removes the
//! schedule). The `movement_tick_schedule` scheduled `#[table]`
//! lives HERE (not `schema.rs`) so the `scheduled(movement_tick)` attribute
//! reference resolves within the module.

use crate::battle::{lead_party, lead_party_ids, refresh_lead_level};
use crate::evolution::check_and_evolve;
use crate::guards::{
    authorize_move, escrowed_monster_ids_of, is_in_ongoing_battle, json_escape, log_reject,
    standing, standing_of_entity, validate_name,
};
use crate::marshal::{
    apply_state, char_state, monster_from_instance, now_ms, pub_from_monster,
    table_from_encounter_row,
};
use crate::raising::accrue_quality_time;
use crate::schema::{
    character, encounter, last_position, monster, monster_pub, move_event, move_intent, npc,
    player, player_conversation, species_row, Character, EffectKind, LastPosition, MoveEvent,
    MoveIntent, PendingEffect, Player, PlayerConversation, Relocation,
};
use crate::tactics::{start_wild_tactical, WildStartRefusal};
use crate::{SPRITE_PLAYER, STARTER_SPECIES_ID, ZONE_0};
use game_core::npc::rules::{in_talk_range, npc_step_due};
use game_core::{
    apply_move, apply_move_dated, can_resume_at, effect_due_ms, effect_is_early,
    encounter_step_kind, future_slots, input_event, lock_allowance, npc_decide, resolve_encounter,
    roll_starter, spawn, stop_event, warp_step, ActionState, CharacterState, DatedMove, Direction,
    EncounterKind, EventLedger, Millis, MoveApply, MoveEventKind, MoveInput, MoveKind, Slot,
    StatBlock, TileMap, TilePos, HELD_TTL_MS, MAX_SLOT_LEAD_MS, MOVE_QUEUE_CAP, STEP_MS,
};
use spacetimedb::{Identity, ReducerContext, ScheduleAt, Table};
use std::sync::Mutex;
use std::time::Duration;

/// Per-zone movement schedule: an interval row makes the scheduler call
/// `movement_tick` for THAT zone every `STEP_MS`. A zone holds a row only while a
/// player's character is in it: `arm_zone_tick` inserts it on entry and the tick
/// that finds the zone empty deletes it, so an empty zone costs no reducer call.
#[spacetimedb::table(accessor = movement_tick_schedule, scheduled(movement_tick))]
pub struct MovementTickSchedule {
    #[primary_key]
    #[auto_inc]
    pub id: u64,
    pub zone_id: u32,
    pub scheduled_at: ScheduleAt,
}

/// Arm `zone_id`'s tick. Idempotent: a zone that already holds a schedule row
/// keeps that row, so there is never more than one tick per zone per `STEP_MS`.
/// Called by every path that puts a player's character into a zone (`join_game`,
/// the tick's `arrive`, the load build's `dev_place_character`) and by
/// `ensure_zone_schedules` (init, content sync). The scan is over one row per armed zone.
pub(crate) fn arm_zone_tick(ctx: &ReducerContext, zone_id: u32) {
    if ctx
        .db
        .movement_tick_schedule()
        .iter()
        .any(|s| s.zone_id == zone_id)
    {
        return;
    }
    ctx.db
        .movement_tick_schedule()
        .insert(MovementTickSchedule {
            id: 0,
            zone_id,
            scheduled_at: ScheduleAt::Interval(
                Duration::from_millis(STEP_MS.unsigned_abs()).into(),
            ),
        });
}

/// Is this character a player's? The `player` row is the one fact that separates
/// a player's character from an NPC's.
fn is_player_character(ctx: &ReducerContext, entity_id: u64) -> bool {
    ctx.db
        .player()
        .entity_id()
        .filter(entity_id)
        .next()
        .is_some()
}

/// Put every NPC of `zone` back on its home tile, Idle. NPC position is ambient
/// state: nobody is in the zone to see it, and the next player to enter finds
/// each NPC where its content places it. Writes only the rows that differ.
fn reset_npcs_home(ctx: &ReducerContext, zone: u32) {
    let npcs: Vec<(u64, i32, i32)> = ctx
        .db
        .npc()
        .zone_id()
        .filter(zone)
        .map(|n| (n.entity_id, n.home_x, n.home_y))
        .collect();
    for (entity_id, home_x, home_y) in npcs {
        let Some(mut ch) = ctx.db.character().entity_id().find(entity_id) else {
            continue;
        };
        if ch.tile_x == home_x && ch.tile_y == home_y && ch.action == ActionState::Idle {
            continue;
        }
        ch.tile_x = home_x;
        ch.tile_y = home_y;
        ch.action = ActionState::Idle;
        ctx.db.character().entity_id().update(stamped(ctx, ch));
    }
}

/// Record where `owner`'s character `entity_id` belongs, for the next
/// `join_game`: the tile of a relocation the zone tick has not applied yet
/// (`request_relocation`), otherwise the tile it stands on; the facing is the
/// character's either way. Called where a character is destroyed while its
/// account lives on (`on_disconnect`, `move_position`), before the character's
/// `move_intent` row goes. Writes nothing when the character row is already gone
/// (an erased account's socket closing after the cascade).
pub(crate) fn save_last_position(ctx: &ReducerContext, owner: Identity, entity_id: u64) {
    let Some(ch) = ctx.db.character().entity_id().find(entity_id) else {
        return;
    };
    let intent = ctx.db.move_intent().entity_id().find(entity_id);
    let stands = standing(&ch, intent.as_ref());
    let at = intent
        .and_then(|intent| intent.pending_relocation)
        .unwrap_or(Relocation {
            zone_id: stands.zone_id,
            tile_x: stands.pos.x,
            tile_y: stands.pos.y,
        });
    // A row already on record for this owner would make the insert a
    // primary-key conflict, aborting `on_disconnect` with the presence rows
    // still in place.
    ctx.db.last_position().owner_identity().delete(owner);
    ctx.db.last_position().insert(LastPosition {
        owner_identity: owner,
        zone_id: at.zone_id,
        tile_x: at.tile_x,
        tile_y: at.tile_y,
        facing: stands.facing,
        ready_at_ms: stands.ready_at_ms,
    });
}

/// Ask the zone tick to put character `ch` on `to`. The request goes on the
/// character's private `move_intent` row, which is created from what the
/// character publishes when it has none (`seed_intent`); the row's queue, seq
/// and lock allowance stay as they are. Nothing else is written: position, the
/// published queue and the ack are the tick's to write. The next tick of the
/// character's zone applies the request ahead of everything else it does for
/// the character, and a character deleted before that tick has the tile saved
/// as its position (`save_last_position`).
pub(crate) fn request_relocation(ctx: &ReducerContext, ch: &Character, to: Relocation) {
    match ctx.db.move_intent().entity_id().find(ch.entity_id) {
        Some(mut intent) => {
            intent.pending_relocation = Some(to);
            ctx.db.move_intent().entity_id().update(intent);
        }
        None => {
            ctx.db.move_intent().insert(MoveIntent {
                pending_relocation: Some(to),
                ..seed_intent(ch)
            });
        }
    }
}

/// `row` as this transaction writes it: `written_at_ms` is the transaction's time. Every writer
/// of a `character` row writes through here; a client's server clock samples the stamp.
pub(crate) fn stamped(ctx: &ReducerContext, row: Character) -> Character {
    Character {
        written_at_ms: now_ms(ctx),
        ..row
    }
}

/// Put a character on `tile` of `zone_id`, Idle, with nothing queued: how a
/// character moves other than by a step (a warp, taken by the tick or by the
/// reducer that accepted the step onto it; a requested relocation). One
/// `character` write carries the zone, the tile, the emptied queue, the ack and
/// `held = false`; one `move_intent` write carries the emptied queue, no held
/// direction, no pending effect, no open run and the walk state standing on the
/// tile (`stand_walk`); the zone arrived in is armed. `stop` is the stop a warp
/// publishes for the zone left (`end_hold`); a relocation passes none.
fn arrive(
    ctx: &ReducerContext,
    mut row: Character,
    mut intent: MoveIntent,
    zone_id: u32,
    tile: TilePos,
    stop: Option<MoveEvent>,
) {
    row.zone_id = zone_id;
    row.tile_x = tile.x;
    row.tile_y = tile.y;
    row.action = ActionState::Idle;
    row.held = false;
    intent.queue.clear();
    intent.held = None;
    close_ledger(&mut intent);
    intent.pending_effect = None;
    stand_walk(&mut row, &mut intent);
    publish_intent(&mut row, &intent.queue, intent.last_input_seq);
    ctx.db.character().entity_id().update(stamped(ctx, row));
    write_intent(ctx, intent, stop);
    arm_zone_tick(ctx, zone_id);
}

/// Bring `intent`'s private walk state and the character row `row` together for a character
/// that was just put on `row`'s tile, standing. With inputs applied at accept the private state
/// stands on that tile, Idle, and the row carries the private facing and the latest slot's
/// start, which the tick would publish next; a row with no walk state yet takes the row's own.
/// On the queue path the private state is left unset: the `character` row is the position.
fn stand_walk(row: &mut Character, intent: &mut MoveIntent) {
    if move_apply() == MoveApply::Tick {
        intent.pos = None;
        return;
    }
    if intent.pos.is_none() {
        seed_walk(intent, row);
    }
    intent.pos = Some(TilePos {
        x: row.tile_x,
        y: row.tile_y,
    });
    intent.zone_id = row.zone_id;
    intent.action = ActionState::Idle;
    row.facing = intent.facing;
    row.move_started_at_ms = intent.slot_start_ms;
}

/// Start `intent`'s private walk state from what the character row `ch` publishes: its zone,
/// tile and facing, Idle, with no move behind it and free to move from the row's stamp on.
fn seed_walk(intent: &mut MoveIntent, ch: &Character) {
    intent.pos = Some(TilePos {
        x: ch.tile_x,
        y: ch.tile_y,
    });
    intent.zone_id = ch.zone_id;
    intent.facing = ch.facing;
    intent.action = ActionState::Idle;
    intent.slot_start_ms = ch.move_started_at_ms;
    intent.slot_dur_ms = 0;
    intent.prev_kind = None;
    intent.prev_slot_start_ms = ch.move_started_at_ms;
}

/// Write a `move_intent` row the accept path, a stop or an arrival changed, publishing `event`
/// with it, and return the stored row. Every `move_event` row but a warp step's own is inserted
/// here, in the transaction that writes the row it reports on.
fn write_intent(ctx: &ReducerContext, intent: MoveIntent, event: Option<MoveEvent>) -> MoveIntent {
    publish_event(ctx, event);
    ctx.db.move_intent().entity_id().update(intent)
}

/// Insert `event`, if there is one, for its zone's subscribers.
fn publish_event(ctx: &ReducerContext, event: Option<MoveEvent>) {
    if let Some(event) = event {
        ctx.db.move_event().insert(event);
    }
}

/// The columns of `intent` that decide what it publishes (`game_core::move_event`).
fn ledger_of(intent: &MoveIntent) -> EventLedger {
    EventLedger {
        run_open: intent.run_open,
        stepped_since_press: intent.stepped_since_press,
        debt: intent.event_debt,
        debt_at_ms: intent.event_debt_at_ms,
    }
}

/// Store `ledger` on `intent`.
fn set_ledger(intent: &mut MoveIntent, ledger: EventLedger) {
    intent.run_open = ledger.run_open;
    intent.stepped_since_press = ledger.stepped_since_press;
    intent.event_debt = ledger.debt;
    intent.event_debt_at_ms = ledger.debt_at_ms;
}

/// Close `intent`'s ledger with no stop: no open run and no step since a press, the bucket as
/// it stands (`game_core::stop_event` with no hold in force, which charges nothing).
fn close_ledger(intent: &mut MoveIntent) {
    let (ledger, _) = stop_event(ledger_of(intent), false, intent.event_debt_at_ms);
    set_ledger(intent, ledger);
}

/// End `intent`'s hold at `now`: the held direction is cleared and the ledger closed, and the
/// stop of kind `kind` is returned when the walk needs one (`game_core::stop_event`), for the
/// caller to publish with its write of the row. A hold that has lapsed (`holds_at`) publishes
/// none: the tick has published `held = false` for it. The stop is on the tile the private walk
/// state holds, in its zone, at the end of its latest slot, facing as it faces.
fn end_hold(intent: &mut MoveIntent, kind: MoveEventKind, now: i64) -> Option<MoveEvent> {
    let (ledger, published) = stop_event(ledger_of(intent), holds_at(intent, now), now);
    set_ledger(intent, ledger);
    intent.held = None;
    let from = intent.pos.filter(|_| published)?;
    Some(MoveEvent {
        entity_id: intent.entity_id,
        zone_id: intent.zone_id,
        seq: intent.last_input_seq,
        kind,
        dir: intent.facing,
        from_x: from.x,
        from_y: from.y,
        from_slot_ms: latest_slot(intent).end_ms(),
        prev_dir: intent.facing,
        accepted_at_ms: now,
    })
}

/// Where `owner`'s new character starts, consuming the saved position: the
/// saved zone, tile and facing when that zone still has a map and the tile is
/// still walkable in it (`game_core::can_resume_at`), otherwise the world spawn
/// facing South, which is also where an owner with no saved position starts.
/// The spawn is the one tile content guarantees walkable and connected to the
/// rest of the world, so a position that content has since invalidated never
/// leaves the character somewhere it cannot walk out of.
fn take_start(ctx: &ReducerContext, owner: Identity) -> (u32, TilePos, Direction, i64) {
    if let Some(saved) = ctx.db.last_position().owner_identity().find(owner) {
        ctx.db.last_position().owner_identity().delete(owner);
        let pos = TilePos {
            x: saved.tile_x,
            y: saved.tile_y,
        };
        let resumes = crate::content_cache::cached_zone_tile_map(saved.zone_id)
            .is_ok_and(|map| can_resume_at(map, pos));
        if resumes {
            return (saved.zone_id, pos, saved.facing, saved.ready_at_ms);
        }
    }
    (ZONE_0, spawn(), Direction::South, 0)
}

/// True if `owner` has a saved position (a REKEY-policy table, so it counts as
/// game data for `accounts::account_has_game_data`).
pub(crate) fn has_last_position(ctx: &ReducerContext, owner: Identity) -> bool {
    ctx.db
        .last_position()
        .owner_identity()
        .find(owner)
        .is_some()
}

/// Re-key the guest's saved position onto the claimer, so the claimed account's
/// first `join_game` resumes where the guest stood. The claim flow refuses a
/// destination that already has game data, so the two rows never coexist.
pub(crate) fn rekey_last_position(ctx: &ReducerContext, from: Identity, to: Identity) {
    let Some(row) = ctx.db.last_position().owner_identity().find(from) else {
        return;
    };
    ctx.db.last_position().owner_identity().delete(from);
    ctx.db.last_position().insert(LastPosition {
        owner_identity: to,
        ..row
    });
}

/// Carry `from`'s position to `to`, whose next `join_game` starts there, and leave `from` no
/// position and no presence. Called only from `accounts::move_character`.
///
/// A `from` that is in the game has its character's position saved as `to`'s
/// (`save_last_position`: the zone and tile of a pending relocation when one is pending), and
/// its `character`, `move_intent` and `player` rows deleted, the `player` row last. Its later
/// `on_disconnect` finds no `player` row and writes nothing of the character. The presence rows
/// are not re-keyed: `to` joins a new character, whose input sequence starts over. A `from` that
/// is not in the game has its saved position re-keyed.
pub(crate) fn move_position(ctx: &ReducerContext, from: Identity, to: Identity) {
    let Some(p) = ctx.db.player().identity().find(from) else {
        rekey_last_position(ctx, from, to);
        return;
    };
    save_last_position(ctx, to, p.entity_id);
    erase_last_position(ctx, from);
    ctx.db.character().entity_id().delete(p.entity_id);
    ctx.db.move_intent().entity_id().delete(p.entity_id);
    ctx.db.player().identity().delete(from);
}

/// Delete `owner`'s saved position (the deletion cascade).
pub(crate) fn erase_last_position(ctx: &ReducerContext, owner: Identity) {
    ctx.db.last_position().owner_identity().delete(owner);
}

/// The name of a player who has set no profile name and joins offering none.
const DEFAULT_PLAYER_NAME: &str = "Player";

/// Join: one `player` + one `character` + its `move_intent` row, and the starter grant
/// `onboarding` decides (the starter kit and the starter `monster`, once per starter marker: an
/// identity whose starter marker is set gets the three presence rows and nothing else).
/// The `player` row carries the identity's discriminator, minted by its first join and
/// read back by every later one (`onboarding::ensure_handle`), and the level of its lead
/// party monster (`battle::refresh_lead_level`, 0 with no party).
/// Its name is the profile name the identity set (`npc::kept_name`), whatever `name`
/// offers. An identity that set none is named `name`, or [`DEFAULT_PLAYER_NAME`] when
/// `name` is empty, which offers no name. Any other `name` is validated
/// (`guards::validate_name`), and an invalid one refuses the join even when a kept name
/// would have been used.
/// The character stands where the account's last one stood when it disconnected
/// (`take_start`), or on the spawn. Rejects a double-join within the same session, and a
/// caller whose character plays under another identity, until it checks its account in
/// again (`account_checks::require_not_moved`).
#[spacetimedb::reducer]
pub fn join_game(ctx: &ReducerContext, name: String) -> Result<(), String> {
    crate::access::require_admitted(ctx, "join_game")?;
    // Deletion gate: before every other table read and every write.
    crate::guards::require_not_deleting(ctx, "join_game")?;
    // A caller whose character plays under another identity checks its account in first.
    crate::account_checks::require_not_moved(ctx, "join_game")?;
    join_with_kit(ctx, name, crate::content_cache::cached_starter_kit())
}

/// `join_game` over the starter kit the content cache answered. A kit that failed to load
/// refuses the join before anything is written.
pub(crate) fn join_with_kit(
    ctx: &ReducerContext,
    name: String,
    kit: Result<&game_core::StarterKit, String>,
) -> Result<(), String> {
    let me = ctx.sender();
    let offered = if name.is_empty() {
        None
    } else {
        Some(validate_name(&name).inspect_err(|e| log_reject("join_game", me, e))?)
    };
    if ctx.db.player().identity().find(me).is_some() {
        let e = "already joined".to_string();
        log_reject("join_game", me, &e);
        return Err(e);
    }
    let kit = kit.inspect_err(|e| log_reject("join_game", me, e))?;
    // Before the first presence write: a join that cannot be given a handle writes no
    // presence row. The mint, when there is one, is the join's first write.
    let discriminator = crate::onboarding::ensure_handle(ctx, me)
        .inspect_err(|e| log_reject("join_game", me, e))?;
    let (zone_id, pos, facing, ready_at_ms) = take_start(ctx, me);
    let now = now_ms(ctx);
    // The walk the last character left unfinished still occupies this one: its first move is
    // dated no earlier than that walk's end, so leaving and joining again gains no time.
    let free_at_ms = match move_apply() {
        MoveApply::Accept => ready_at_ms
            .min(now.saturating_add(MAX_SLOT_LEAD_MS))
            .max(now),
        MoveApply::Tick => now,
    };
    let ch = ctx.db.character().insert(stamped(
        ctx,
        Character {
            entity_id: 0,
            zone_id,
            tile_x: pos.x,
            tile_y: pos.y,
            facing,
            action: ActionState::Idle,
            move_started_at_ms: free_at_ms,
            sprite_id: SPRITE_PLAYER,
            move_queue: Vec::new(),
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
        },
    ));
    // Created here so a move reducer finds the row and never takes its seeding branch.
    let mut intent = seed_intent(&ch);
    if move_apply() == MoveApply::Accept {
        seed_walk(&mut intent, &ch);
    }
    ctx.db.move_intent().insert(intent);
    let name = crate::npc::kept_name(ctx, me)
        .or(offered)
        .unwrap_or_else(|| DEFAULT_PLAYER_NAME.to_string());
    ctx.db.player().insert(Player {
        identity: me,
        entity_id: ch.entity_id,
        name,
        online: true,
        discriminator,
        lead_level: 0,
    });
    arm_zone_tick(ctx, zone_id);

    // The starter grant: the kit is granted (or skipped) inside `onboard`, the monster here.
    let grant = crate::onboarding::onboard(ctx, me, kit);
    if grant.monster {
        let Some(species) = ctx.db.species_row().id().find(STARTER_SPECIES_ID) else {
            let e =
                format!("starter species {STARTER_SPECIES_ID} not found — content sync required");
            log_reject("join_game", me, &e);
            return Err(e);
        };
        let species_core = game_core::Species {
            id: species.id,
            name: species.name.clone(),
            base_stats: StatBlock {
                hp: species.base_hp,
                attack: species.base_attack,
                defense: species.base_defense,
                speed: species.base_speed,
                sp_attack: species.base_sp_attack,
                sp_defense: species.base_sp_defense,
            },
            affinity: species.affinity,
            learnable_skill_ids: species.learnable_skill_ids.clone(),
            ability: None,
            tier: species.tier,
        };
        let seed: u32 = ctx.random();
        let inst = roll_starter(seed, &species_core);
        let row = monster_from_instance(me, &inst, 0); // party slot 0
        let inserted = ctx.db.monster().insert(row);
        // FRESH tier: creation site — the species row is in hand.
        let pub_row = pub_from_monster(&inserted, species.tier);
        ctx.db.monster_pub().insert(pub_row);
        log::info!(
            "{{\"evt\":\"starter_granted\",\"sender\":\"{me}\",\"monster_id\":{}}}",
            inserted.monster_id
        );
    }

    // After the starter grant: the lead is the starter on a first join, and the party the
    // identity already owns on a later one.
    refresh_lead_level(ctx, me);

    log::info!("{{\"evt\":\"join\",\"sender\":\"{me}\"}}");
    Ok(())
}

/// The `move_intent` row for a character that has none. It starts from what the
/// character row publishes: its queue, so queued steps survive, and its
/// `acked_seq`, so the guard never moves backwards. It holds no private walk
/// state: the `character` row is the position until an input is applied at accept.
pub(crate) fn seed_intent(ch: &Character) -> MoveIntent {
    MoveIntent {
        entity_id: ch.entity_id,
        queue: ch.move_queue.clone(),
        last_input_seq: ch.acked_seq,
        lock_allowance: 0,
        pending_relocation: None,
        held: None,
        held_until_ms: 0,
        pos: None,
        zone_id: 0,
        facing: Direction::South,
        action: ActionState::Idle,
        slot_start_ms: 0,
        slot_dur_ms: 0,
        prev_kind: None,
        stepped_since_press: false,
        pending_effect: None,
        prev_slot_start_ms: 0,
        run_open: false,
        event_debt: 0,
        event_debt_at_ms: 0,
    }
}

/// When an accepted input is applied (`game_core::MOVE_APPLY`): by the reducer that accepts it,
/// or by the zone tick from the character's queue.
pub(crate) fn move_apply() -> MoveApply {
    #[cfg(test)]
    if let Some(mode) = move_apply_pin().get() {
        return mode;
    }
    game_core::MOVE_APPLY
}

/// Whether `intent`'s inputs go through its queue for the tick to drain: always when the tick
/// applies inputs, and otherwise while the row still holds queued inputs (a world published
/// over while characters had some), so those are drained before anything is applied at accept.
fn queues(intent: &MoveIntent) -> bool {
    move_apply() == MoveApply::Tick || !intent.queue.is_empty()
}

/// The mode a test pinned on this thread (`pin_move_apply`), if any.
#[cfg(test)]
fn move_apply_pin() -> &'static std::thread::LocalKey<std::cell::Cell<Option<MoveApply>>> {
    thread_local! {
        static PIN: std::cell::Cell<Option<MoveApply>> = const { std::cell::Cell::new(None) };
    }
    &PIN
}

/// A test's pin of the apply mode: `move_apply()` answers `mode` on this thread until the
/// returned guard is dropped, which restores what it answered before.
#[cfg(test)]
pub(crate) fn pin_move_apply(mode: MoveApply) -> MoveApplyPin {
    MoveApplyPin(move_apply_pin().replace(Some(mode)))
}

/// The guard of [`pin_move_apply`].
#[cfg(test)]
pub(crate) struct MoveApplyPin(Option<MoveApply>);

#[cfg(test)]
impl Drop for MoveApplyPin {
    fn drop(&mut self) {
        move_apply_pin().set(self.0);
    }
}

/// Copy the private queue and seq onto the character row. Returns whether the
/// row changed, so a tick that has nothing new to tell the owner writes nothing.
/// Every `movement_tick` branch that holds an intent row publishes through here.
pub(crate) fn publish_intent(row: &mut Character, queue: &[MoveInput], seq: u64) -> bool {
    let changed = row.move_queue != queue || row.acked_seq != seq;
    if changed {
        row.move_queue = queue.to_vec();
        row.acked_seq = seq;
    }
    changed
}

/// Whether `intent` holds a direction at `now`: one is set and its time has not
/// passed. What the tick publishes as `character.held`.
fn holds_at(intent: &MoveIntent, now: i64) -> bool {
    intent.held.is_some() && now <= intent.held_until_ms
}

/// What an accepted input made outside a battle does to the held direction: a
/// press or a step holds its direction until `HELD_TTL_MS` after `now`,
/// replacing any held before; a jump leaves it as it was.
fn hold_input(intent: &mut MoveIntent, input: MoveInput, now: i64) {
    match input {
        MoveInput::Face(dir) | MoveInput::Step(dir) => {
            intent.held = Some(dir);
            intent.held_until_ms = now.saturating_add(HELD_TTL_MS);
        }
        MoveInput::Jump => {}
    }
}

/// A character with nothing queued this tick: publish its intent and whether it
/// holds a direction at `now`, and normalise `action` to Idle, writing the row
/// only if any of them changed it.
fn publish_standing(ctx: &ReducerContext, mut row: Character, intent: &MoveIntent, now: i64) {
    let mut dirty = publish_intent(&mut row, &intent.queue, intent.last_input_seq);
    let held = holds_at(intent, now);
    if row.held != held {
        row.held = held;
        dirty = true;
    }
    if row.action != ActionState::Idle {
        row.action = ActionState::Idle;
        dirty = true;
    }
    if dirty {
        ctx.db.character().entity_id().update(stamped(ctx, row));
    }
}

/// Publish the private walk state of a character whose inputs are applied at accept: the tile
/// and facing it holds, its action while the latest slot runs and Idle from the slot's end on,
/// the slot's start as `move_started_at_ms`, the accepted seq and whether it holds a direction
/// at `now`. The row is written only if one of them changed it. A row with no private walk
/// state is published standing where the `character` row has it (`publish_standing`).
fn publish_walk(ctx: &ReducerContext, mut row: Character, intent: &MoveIntent, now: i64) {
    let Some(pos) = intent.pos else {
        publish_standing(ctx, row, intent, now);
        return;
    };
    let action = if now < latest_slot(intent).end_ms() {
        intent.action
    } else {
        ActionState::Idle
    };
    let walk = (
        pos.x,
        pos.y,
        intent.facing,
        action,
        intent.slot_start_ms,
        holds_at(intent, now),
    );
    let published = (
        row.tile_x,
        row.tile_y,
        row.facing,
        row.action,
        row.move_started_at_ms,
        row.held,
    );
    let mut dirty = publish_intent(&mut row, &intent.queue, intent.last_input_seq);
    if published != walk {
        (
            row.tile_x,
            row.tile_y,
            row.facing,
            row.action,
            row.move_started_at_ms,
            row.held,
        ) = walk;
        dirty = true;
    }
    if dirty {
        ctx.db.character().entity_id().update(stamped(ctx, row));
    }
}

/// Accept one movement input. A row on the queue path (`queues`) has the input appended to
/// its bounded queue (anti-flood: reject when full) for the tick to apply. Otherwise the input
/// is applied to the character's private walk state in this call (`apply_at_accept`): dated
/// into a slot, never written to the `character` row, which the zone tick publishes, except by
/// a warp step that arrives at once. Either way one private `move_intent` write carries the
/// seq and, for an input made outside a battle, the held direction (`hold_input`).
///
/// Outside a battle the call then accrues Quality Time, and last rolls the encounter of a step
/// applied here, so a battle that step starts finds the party as the accrual left it.
#[spacetimedb::reducer]
pub fn enqueue_move(ctx: &ReducerContext, input: MoveInput, seq: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "enqueue_move")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "enqueue_move")?;
    let allowance_left = battle_allowance_after_input(ctx, "enqueue_move")?;
    let mut intent = authorize_move(ctx, "enqueue_move", seq)?;
    let step = if queues(&intent) {
        if intent.queue.len() >= MOVE_QUEUE_CAP {
            let e = "queue full".to_string();
            log_reject("enqueue_move", ctx.sender(), &e);
            return Err(e);
        }
        intent.queue.push(input);
        spend_or_hold(&mut intent, allowance_left, input, now_ms(ctx));
        ctx.db.move_intent().entity_id().update(intent);
        None
    } else {
        apply_at_accept(ctx, "enqueue_move", intent, input, allowance_left)?
    };
    if allowance_left.is_none() {
        accrue_walk_quality_time(ctx);
    }
    // An input admitted during a battle is the rest of a walk the battle interrupted: it rolls
    // nothing (`roll_encounter_step` starts no second battle).
    if let Some(step) = step {
        roll_applied_step(ctx, &step);
    }
    Ok(())
}

/// Quality Time for a walking party: THE movement call site, a genuinely player-triggered
/// reducer (never `movement_tick`). Once per party monster over `lead_party`'s FULL id list
/// (not just the lead); accrual first, auto-evolution check LAST. No party: nothing credited.
/// Not called for an input admitted during a battle: the accrual and the auto-evolution check
/// would write `monster` rows the battle is using.
fn accrue_walk_quality_time(ctx: &ReducerContext) {
    let Some(party_ids) = lead_party_ids(ctx, ctx.sender()) else {
        return;
    };
    // Trade escrow: a party monster a trade holds (an active offer, or a
    // session side its owner has confirmed) stays in the party until the
    // trade ends, so without this it would keep accruing Quality Time and
    // could AUTO-EVOLVE under the trade. care, train and evolve refuse a
    // held monster (`reject_if_monster_locked`).
    // Collect the caller's held ids ONCE, from BOTH trade roles (the
    // guards wrapper owns that read), and SKIP those monsters — never
    // reject the move (a pending trade must not freeze the player).
    // Collected after the party read on purpose: a caller with no party pays
    // zero trade index reads on the hottest reducer in the game.
    let escrowed = escrowed_monster_ids_of(ctx, ctx.sender());
    for mid in party_ids {
        if escrowed.contains(&mid) {
            continue;
        }
        // PERF: walking can only move the Quality-Time gate, so the
        // eligibility read runs only when this call actually minted a
        // tick. The other call sites check unconditionally — they mutate
        // other gate values.
        if accrue_quality_time(ctx, mid) {
            check_and_evolve(ctx, mid);
        }
    }
}

/// What an accepted input does to the battle lock and the held direction: an input admitted
/// during a battle takes one from the lock allowance (`left` is what remains) and holds
/// nothing; any other holds its direction (`hold_input`).
fn spend_or_hold(intent: &mut MoveIntent, allowance_left: Option<u8>, input: MoveInput, now: i64) {
    match allowance_left {
        Some(left) => intent.lock_allowance = left,
        None => hold_input(intent, input, now),
    }
}

/// A step applied at accept that may start a wild battle: what `roll_encounter_step` reads.
struct AppliedStep {
    zone: u32,
    map: &'static TileMap,
    prev: TilePos,
    pos: TilePos,
    entity_id: u64,
}

/// Roll the encounter of `step` at the reducer's time (`roll_encounter_step`).
fn roll_applied_step(ctx: &ReducerContext, step: &AppliedStep) {
    roll_encounter_step(
        ctx,
        step.zone,
        step.map,
        step.prev,
        step.pos,
        step.entity_id,
        Millis(now_ms(ctx)),
    );
}

/// The slot of the latest move `intent` holds. A row with no move behind it still has a time
/// it is free from (`slot_start_ms`, of no length); it is given a kind no step continues.
fn latest_slot(intent: &MoveIntent) -> Slot {
    Slot {
        start_ms: intent.slot_start_ms,
        dur_ms: intent.slot_dur_ms,
        kind: intent.prev_kind.unwrap_or(MoveKind::Jump),
    }
}

/// How many moves `intent` has accepted that start after `now` (`game_core::future_slots` of
/// its latest two slots). A row with no move since it was seeded has none: the time it is
/// free from is not a move.
fn moves_ahead(intent: &MoveIntent, now: i64) -> usize {
    match intent.prev_kind {
        Some(_) => future_slots(intent.slot_start_ms, intent.prev_slot_start_ms, now),
        None => 0,
    }
}

/// Where the warp `intent`'s latest step owes leads: the warp on its private tile in its
/// private zone. `None` when content has no warp there any more.
fn owed_warp(intent: &MoveIntent) -> Option<(u32, TilePos)> {
    let map = crate::content_cache::cached_zone_tile_map(intent.zone_id).ok()?;
    let warp = map.warp_at(intent.pos?)?;
    Some((warp.to_zone, warp.to_tile))
}

/// Apply `input` to the private walk state of the caller's row `intent` (as `authorize_move`
/// returned it, the seq already advanced) and write the row. `reducer` names the caller in the
/// reject log; `allowance_left` is the battle half of the intake check.
///
/// Refused, nothing written: `"relocating"` while a relocation waits for the tick,
/// `"effect pending"` while a warp the latest step owes is not due yet, `"too early"` when the
/// move's slot would start more than `TOO_EARLY_MS` ahead (`game_core::next_slot`),
/// `"no character"` when the row's character is gone, and the map error of a zone with no map.
///
/// A warp that is due is taken here and this input is spent on it: it was aimed from the tile
/// left behind, so its seq is accepted and nothing is applied on the tile arrived on.
///
/// Otherwise `game_core::apply_move_dated` decides the move and dates it, and the row takes
/// the new tile, facing and action, the slot, and the held direction or the allowance. A move
/// onto a warp tile arrives at once when its slot starts within `EFFECT_LEAD_MS` (the one
/// `character` write made at accept) and is recorded as `pending_effect` when it starts later.
/// Any other move is returned for the caller to roll its encounter.
fn apply_at_accept(
    ctx: &ReducerContext,
    reducer: &str,
    mut intent: MoveIntent,
    input: MoveInput,
    allowance_left: Option<u8>,
) -> Result<Option<AppliedStep>, String> {
    let me = ctx.sender();
    let now = now_ms(ctx);
    let refuse = |reason: &str| {
        log_reject(reducer, me, reason);
        Err(reason.to_string())
    };
    if intent.pending_relocation.is_some() {
        return refuse("relocating");
    }
    if let Some(effect) = intent.pending_effect {
        if now < effect.due_ms {
            return refuse("effect pending");
        }
        if let Some(left) = allowance_left {
            intent.lock_allowance = left;
        }
        match (
            owed_warp(&intent),
            ctx.db.character().entity_id().find(intent.entity_id),
        ) {
            (Some((zone_id, tile)), Some(row)) => {
                let stop = end_hold(&mut intent, MoveEventKind::StopWarp, now);
                arrive(ctx, row, intent, zone_id, tile, stop);
            }
            _ => {
                intent.pending_effect = None;
                write_intent(ctx, intent, None);
            }
        }
        return Ok(None);
    }
    let prev = match intent.pos {
        Some(pos) => pos,
        None => {
            let Some(ch) = ctx.db.character().entity_id().find(intent.entity_id) else {
                return refuse("no character");
            };
            seed_walk(&mut intent, &ch);
            char_state(&ch).pos
        }
    };
    let map = match crate::content_cache::cached_zone_tile_map(intent.zone_id) {
        Ok(map) => map,
        Err(e) => return refuse(&e),
    };
    let before = CharacterState {
        pos: prev,
        facing: intent.facing,
        action: intent.action,
        move_started_at: Millis(intent.slot_start_ms),
    };
    let Ok(DatedMove { state: after, slot }) =
        apply_move_dated(&before, Some(latest_slot(&intent)), input, map, now)
    else {
        return refuse("too early");
    };
    let (start, kind) = (slot.start_ms, slot.kind);
    // What the move publishes is decided on the row as the input found it: the hold in force,
    // the move before it and the facing that move left.
    let (ledger, published) = input_event(
        ledger_of(&intent),
        holds_at(&intent, now),
        intent.prev_kind,
        intent.facing,
        input,
        kind,
        now,
    );
    set_ledger(&mut intent, ledger);
    let event = published.map(|published| MoveEvent {
        entity_id: intent.entity_id,
        zone_id: intent.zone_id,
        seq: intent.last_input_seq,
        kind: published,
        dir: after.facing,
        from_x: prev.x,
        from_y: prev.y,
        from_slot_ms: start,
        prev_dir: intent.facing,
        accepted_at_ms: now,
    });
    intent.pos = Some(after.pos);
    intent.facing = after.facing;
    intent.action = after.action;
    // The time a seeded row is free from is not a move, so it is never one still to begin.
    intent.prev_slot_start_ms = match intent.prev_kind {
        Some(_) => intent.slot_start_ms,
        None => intent.slot_start_ms.min(now),
    };
    intent.slot_start_ms = start;
    intent.slot_dur_ms = kind.dur_ms();
    intent.prev_kind = Some(kind);
    spend_or_hold(&mut intent, allowance_left, input, now);
    if let Some(warp) = warp_step(prev, after.pos, map) {
        if effect_is_early(start, now) {
            intent.pending_effect = Some(PendingEffect {
                kind: EffectKind::Warp,
                due_ms: effect_due_ms(start),
                slot_ms: start,
            });
            write_intent(ctx, intent, event);
        } else {
            let Some(row) = ctx.db.character().entity_id().find(intent.entity_id) else {
                return refuse("no character");
            };
            // The step's own event first, then the stop on the warp tile, both for the zone left.
            publish_event(ctx, event);
            let stop = end_hold(&mut intent, MoveEventKind::StopWarp, now);
            arrive(ctx, row, intent, warp.to_zone, warp.to_tile, stop);
        }
        return Ok(None);
    }
    let step = AppliedStep {
        zone: intent.zone_id,
        map,
        prev,
        pos: after.pos,
        entity_id: intent.entity_id,
    };
    write_intent(ctx, intent, event);
    Ok(Some(step))
}

/// Accept one input as a responsive turn or direction change. It is applied as `enqueue_move`
/// applies it, without the Quality Time accrual; a row on the queue path has its ENTIRE
/// undrained queue replaced by the input. Cap-safe (length 1).
#[spacetimedb::reducer]
pub fn set_move(ctx: &ReducerContext, input: MoveInput, seq: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "set_move")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "set_move")?;
    // The same battle lock as `enqueue_move`: `set_move` also adds movement intent.
    let allowance_left = battle_allowance_after_input(ctx, "set_move")?;
    let mut intent = authorize_move(ctx, "set_move", seq)?;
    if queues(&intent) {
        intent.queue.clear();
        intent.queue.push(input);
        spend_or_hold(&mut intent, allowance_left, input, now_ms(ctx));
        ctx.db.move_intent().entity_id().update(intent);
        return Ok(());
    }
    if let Some(step) = apply_at_accept(ctx, "set_move", intent, input, allowance_left)? {
        roll_applied_step(ctx, &step);
    }
    Ok(())
}

/// Empty the queue (key release).
#[spacetimedb::reducer]
pub fn clear_queue(ctx: &ReducerContext, seq: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "clear_queue")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "clear_queue")?;
    // Deliberately NOT battle-guarded: pure cancellation — it cannot cause
    // movement, and guarding it would refuse an honest key-release cancel sent
    // while the battle overlay is opening. During a battle it empties the queue
    // the start kept; the lock allowance is neither spent nor given back.
    let mut intent = authorize_move(ctx, "clear_queue", seq)?;
    intent.queue.clear();
    ctx.db.move_intent().entity_id().update(intent);
    Ok(())
}

/// Let go of the held direction: the client sends it once it holds no movement
/// direction for the world any more (its last key up, or the movement gate closed
/// under a held key). It cancels nothing: the queue, the seq and the lock allowance
/// stay as they are, and the next tick publishes `held = false`. With a direction
/// held, one `move_intent` write clears it; with none held (or no `player` or
/// intent row) it writes nothing.
#[spacetimedb::reducer]
pub fn release_move(ctx: &ReducerContext) -> Result<(), String> {
    crate::access::require_admitted(ctx, "release_move")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "release_move")?;
    let Some(player) = ctx.db.player().identity().find(ctx.sender()) else {
        return Ok(());
    };
    let Some(mut intent) = ctx.db.move_intent().entity_id().find(player.entity_id) else {
        return Ok(());
    };
    if intent.held.is_some() {
        let stop = end_hold(&mut intent, MoveEventKind::StopReleased, now_ms(ctx));
        write_intent(ctx, intent, stop);
    }
    Ok(())
}

/// The battle half of the intake check for `enqueue_move` and `set_move`
/// (`reducer` names the caller in the reject log). Reject, never clamp:
///
/// - `Ok(None)`: the caller is in no ongoing battle, and its lock allowance is
///   neither read nor changed.
/// - `Ok(Some(left))`: the caller is in an ongoing battle (either role) with
///   allowance to spend. `left` is what this input leaves of it, for the caller
///   to store in the one `move_intent` write that accepts the input; a later
///   refusal of the same call (a stale seq, a full queue) writes nothing and so
///   spends nothing.
/// - `Err`: in an ongoing battle with no allowance left, or with no intent row
///   to hold one. Decided before the seq guard and before any write.
///
/// `ctx.sender()` is the player here: both callers are player-called reducers.
fn battle_allowance_after_input(ctx: &ReducerContext, reducer: &str) -> Result<Option<u8>, String> {
    let me = ctx.sender();
    if !is_in_ongoing_battle(ctx, me) {
        return Ok(None);
    }
    let left = ctx
        .db
        .player()
        .identity()
        .find(me)
        .and_then(|p| ctx.db.move_intent().entity_id().find(p.entity_id))
        .and_then(|intent| intent.lock_allowance.checked_sub(1));
    if left.is_none() {
        let e = "cannot move during an ongoing battle".to_string();
        log_reject(reducer, me, &e);
        return Err(e);
    }
    Ok(left)
}

/// What a battle start does to each battler's movement intent
/// (`tactics::start_wild_tactical`, `tactics::start_pvp_tactical`): what the
/// battler has accepted and the accepted seq stay as they are, the held
/// direction is cleared (an input the allowance admits holds nothing), and
/// `lock_allowance` becomes `game_core::lock_allowance` of the moves the battler
/// has accepted and not begun, replacing whatever an earlier battle left there.
/// With inputs applied at accept those are the slots that start after the
/// battle does (`game_core::future_slots`; the slot of a step that itself
/// starts the battle counts when it starts later); on the queue path they are
/// the queued inputs. The intake reducers admit that many more inputs during
/// the battle, so the battler's avatar ends on the tile its inputs aimed at. A
/// client that keeps at most `MAX_INPUTS_IN_FLIGHT` inputs unanswered moves at
/// most that many tiles after the start; `TOO_EARLY_MS` lets any client have
/// three moves still to begin, and those are admitted nothing more
/// (docs/DECISIONS.md "Battle lifecycle and PvP"). A relocation the tick applies
/// (`request_relocation`) ends both: it clears the queue and sets the allowance
/// to 0.
///
/// Writes the private `move_intent` row and, when `end_hold` finds a walk to
/// stop, publishes a `move_event` of kind `stop` with it (`StopEncounter` from
/// `start_wild_tactical`, `StopLock` from `start_pvp_tactical`). Writes nothing
/// when `player` has no `player` row or no intent row. A start made by a step (a wild battle) reads
/// the row as that step's write left it.
pub(crate) fn grant_lock_allowance(ctx: &ReducerContext, player: Identity, stop: MoveEventKind) {
    let Some(p) = ctx.db.player().identity().find(player) else {
        return;
    };
    let Some(mut intent) = ctx.db.move_intent().entity_id().find(p.entity_id) else {
        return;
    };
    let now = now_ms(ctx);
    intent.lock_allowance = lock_allowance(if queues(&intent) {
        intent.queue.len()
    } else {
        moves_ahead(&intent, now)
    });
    let stop = end_hold(&mut intent, stop, now);
    write_intent(ctx, intent, stop);
}

// --- Rate-limited encounter-failure logging -------------

/// A process-static log rate limiter: at most one emit per
/// window, counting what was suppressed in between.
///
/// ONE `Mutex` over `(last_emit_ms, suppressed)` makes read-decide-write-back
/// atomic by construction; `Option<i64>` makes never-emitted unrepresentable
/// as a magic value (no sentinel a real clock could collide with). All
/// arithmetic saturates: the workspace ships `overflow-checks = true`, so a
/// bare subtraction on an extreme clock operand would panic the zone tick from
/// the very logging path added to make faults visible.
pub(crate) struct RateLimiter {
    state: Mutex<(Option<i64>, u32)>,
}

impl RateLimiter {
    /// `const` so the two production limiters can be plain process `static`s.
    pub(crate) const fn new() -> Self {
        Self {
            state: Mutex::new((None, 0)),
        }
    }

    /// Decide whether to emit at `now` (ms on the caller's injected clock):
    /// `Some(suppressed)` means EMIT and report how many checks were suppressed
    /// since the last emit (then re-anchor and reset the count); `None` means
    /// suppress and count. The parameter is `now`, not a name shadowing the
    /// imported `marshal::now_ms` helper (the landmine raising.rs's evaluate
    /// helpers deliberately avoid).
    ///
    /// Emits on the first-ever check, at `elapsed >= window_ms` (boundary
    /// INCLUSIVE), and when the clock runs BACKWARDS — re-anchoring to the new
    /// earlier instant rather than suppressing until the clock catches up.
    /// A poisoned lock is recovered: one unrelated panic must not silence the
    /// encounter log path for the process lifetime.
    pub(crate) fn check(&self, now: i64, window_ms: i64) -> Option<u32> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let (last, suppressed) = *state;
        let emit = match last {
            None => true,
            Some(l) => now < l || now.saturating_sub(l) >= window_ms,
        };
        if emit {
            *state = (Some(now), 0);
            Some(suppressed)
        } else {
            *state = (last, suppressed.saturating_add(1));
            None
        }
    }
}

/// Shared emit window for both encounter failure limiters: at most one
/// `log::error!` per limiter per 5000 ms of the tick's injected clock.
/// A NAMED constant so both arms provably share one window value instead
/// of drifting apart.
const ENCOUNTER_ERR_WINDOW_MS: i64 = 5000;

/// Gates `encounter_table_error` logging (a failed `table_from_encounter_row`).
static ENCOUNTER_TABLE_ERR_LIMITER: RateLimiter = RateLimiter::new();

/// Gates `wild_start_error` logging. Asked only for a
/// `WildStartRefusal::Fault`: a routine refusal never reaches it, so a player
/// walking encounter tiles in an ordinary state cannot use up the window a fault needs.
/// A SECOND, independent limiter on purpose: a zone whose encounter row is
/// malformed must not mask a failing start, nor a failing start that row.
static WILD_START_ERR_LIMITER: RateLimiter = RateLimiter::new();

/// Per-zone, server-paced tick. Scheduler-only. For each player character of
/// THIS zone, in order: a relocation asked for through `request_relocation` is
/// applied, and nothing else that tick; a warp the latest step owes is taken
/// once it is due; otherwise the private walk state is published
/// (`publish_walk`). A character on the queue path (`queues`) has at most one
/// queued input drained instead, its outcome computed by `game_core::apply_move`
/// and its encounter rolled here. NPCs then wander.
///
/// The `character` row is written only when what it publishes changed, and the
/// position, `move_queue` and `acked_seq` it carries are always from one
/// `move_intent` row, in one write.
#[spacetimedb::reducer]
pub fn movement_tick(ctx: &ReducerContext, sched: MovementTickSchedule) -> Result<(), String> {
    if ctx.sender() != ctx.database_identity() {
        return Err("movement_tick is scheduler-only".to_string());
    }
    let zone = sched.zone_id;
    // Snapshot BEFORE mutating (never mutate the table mid-iteration): each
    // character of the zone with its private intent row, if it has one. A copy
    // taken here is written back below, so nothing the loop calls may write the
    // intent row of a character the loop has not reached yet: a battle the tick
    // starts touches only the stepping character's own row, after the tick's
    // write of it.
    let chars: Vec<(u64, Option<MoveIntent>)> = ctx
        .db
        .character()
        .zone_id()
        .filter(zone)
        .map(|c| {
            let intent = ctx.db.move_intent().entity_id().find(c.entity_id);
            (c.entity_id, intent)
        })
        .collect();
    // A zone with no player's character in it does no work: this tick puts its
    // NPCs home and removes the schedule row, so no further tick fires until
    // `arm_zone_tick` runs for the zone. Leaving, warping out, disconnecting and
    // timing out all end here, because each of them removes the character from
    // the zone and the next tick sees the zone without it. An intent row is
    // proof of a player (only a player's character ever gets one), so a zone
    // with a player in it pays no `player` read for this; the `player` lookups
    // run only when no character has an intent row, where they find a player's
    // character that lacks one. Checked before the map is read so a zone
    // whose content fails to load still stops ticking.
    let occupied = chars.iter().any(|(_, intent)| intent.is_some())
        || chars.iter().any(|&(id, _)| is_player_character(ctx, id));
    if !occupied {
        reset_npcs_home(ctx, zone);
        ctx.db.movement_tick_schedule().id().delete(sched.id);
        return Ok(());
    }
    let now = Millis(now_ms(ctx));
    // The zone's map: built once per process from the compile-time-embedded
    // RON, borrowed here every tick (never rebuilt per tick).
    let map = match crate::content_cache::cached_zone_tile_map(zone) {
        Ok(m) => m,
        Err(e) => {
            // Reason through json_escape: a RON parse error is
            // exactly the shape that carries a double quote into hand-built JSON.
            log::error!(
                "{{\"evt\":\"movement_tick_error\",\"zone\":{zone},\"reason\":\"{}\"}}",
                json_escape(&e)
            );
            return Ok(()); // logged no-op: a content failure must not abort the tick
        }
    };
    for (id, intent) in chars {
        let Some(mut row) = ctx.db.character().entity_id().find(id) else {
            continue;
        };
        let mut intent = match intent {
            Some(intent) => intent,
            // No intent row and nothing published to drain: an NPC, or an idle
            // player's character that lacks one. Normalise to Idle write-on-change.
            None if row.move_queue.is_empty() => {
                if row.action != ActionState::Idle {
                    row.action = ActionState::Idle;
                    ctx.db.character().entity_id().update(stamped(ctx, row));
                }
                continue;
            }
            // A published queue with no intent row (`join_game` creates the two
            // together): the row is created from what the character published.
            None => ctx.db.move_intent().insert(seed_intent(&row)),
        };
        // A requested relocation comes before everything else the tick does for
        // the character: the standing branch below would never reach it, and a
        // step of a kept queue must not be taken ahead of it. The queue and the
        // lock allowance go with it, so no input aimed from the tile left behind
        // is drained or admitted from the tile arrived on.
        if let Some(to) = intent.pending_relocation.take() {
            intent.lock_allowance = 0;
            // No slot is left ahead: one that was starts now and ends when it did, so the
            // character arrives standing and its next move is dated no sooner than its walk
            // allowed.
            let end_ms = latest_slot(&intent).end_ms();
            intent.slot_start_ms = intent.slot_start_ms.min(now.0);
            intent.slot_dur_ms = end_ms.saturating_sub(intent.slot_start_ms);
            intent.prev_slot_start_ms = intent.prev_slot_start_ms.min(now.0);
            let tile = TilePos {
                x: to.tile_x,
                y: to.tile_y,
            };
            arrive(ctx, row, intent, to.zone_id, tile, None);
            continue;
        }
        if !queues(&intent) {
            // Inputs were applied when they were accepted: a warp the latest step owes is
            // taken once it is due, and otherwise the private walk state is published.
            if intent
                .pending_effect
                .is_some_and(|effect| now.0 >= effect.due_ms)
            {
                if let Some((zone_id, tile)) = owed_warp(&intent) {
                    let stop = end_hold(&mut intent, MoveEventKind::StopWarp, now.0);
                    arrive(ctx, row, intent, zone_id, tile, stop);
                    continue;
                }
                intent.pending_effect = None;
                intent = write_intent(ctx, intent, None);
            }
            publish_walk(ctx, row, &intent, now.0);
            continue;
        }
        if intent.queue.is_empty() {
            publish_standing(ctx, row, &intent, now.0);
            continue;
        }
        let input = intent.queue.remove(0);
        // The drain moves the character on its `character` row: the row is the position.
        intent.pos = None;
        let prev = char_state(&row).pos; // capture BEFORE apply_move
        let next = apply_move(&char_state(&row), input, map, now);
        apply_state(&mut row, &next);
        let entity_id = row.entity_id; // capture before any move/borrow

        // Server-authoritative warp resolution, by the rule `taming::predicted_stop`
        // shares (`warp_step`). A player's character goes through the warp, in a
        // battle or out of one; a character with no `player` row is an NPC, which
        // stays in its home zone.
        if let Some(warp) = warp_step(prev, next.pos, map) {
            if is_player_character(ctx, entity_id) {
                arrive(ctx, row, intent, warp.to_zone, warp.to_tile, None);
                // skip the encounter trigger — a warp step is not an encounter step
                continue;
            }
        }

        // Normal (non-warp) path. The intent row is written BEFORE the encounter
        // is decided and nothing below writes it again: a battle the step starts
        // works on the stored row (its lock allowance and held direction, a
        // relocation asked for by a battle that also ends inside the start), and
        // what it leaves there stands. The ONE character write carries position,
        // the queue, the accepted seq and the held flag of the step, the flag read
        // from the row as the roll left it.
        let intent = ctx.db.move_intent().entity_id().update(intent);
        roll_encounter_step(ctx, zone, map, prev, next.pos, entity_id, now);
        let intent = ctx
            .db
            .move_intent()
            .entity_id()
            .find(entity_id)
            .unwrap_or(intent);
        publish_intent(&mut row, &intent.queue, intent.last_input_seq);
        row.held = holds_at(&intent, now.0);
        ctx.db.character().entity_id().update(stamped(ctx, row));
    }

    // NPC wander: deterministic, cadence-gated wander via game_core::npc_decide.
    // The tick counter is the server clock in `STEP_MS` units, never a count of
    // ticks that ran: it keeps advancing while a zone's schedule is removed, so a
    // zone that empties and is entered again cannot replay or rewind an NPC's
    // step sequence.
    let tick_counter: u64 = now.0.unsigned_abs() / (STEP_MS.unsigned_abs().max(1));
    let npc_entity_ids: Vec<u64> = ctx
        .db
        .npc()
        .zone_id()
        .filter(zone)
        .map(|n| n.entity_id)
        .collect();
    // QF5.1: an NPC in a live conversation never moves. A full scan: `npc_entity_id`
    // has no index, and the table holds at most one row per player (deleted on
    // disconnect). Skipped when the zone has no NPCs.
    let conversing: Vec<u64> = if npc_entity_ids.is_empty() {
        Vec::new()
    } else {
        ctx.db
            .player_conversation()
            .iter()
            .filter(|c| npc_entity_ids.contains(&c.npc_entity_id))
            .filter(|c| conversation_is_live(ctx, c, zone, now.0))
            .map(|c| c.npc_entity_id)
            .collect()
    };
    for entity_id in npc_entity_ids {
        // QF5.2: the game-core cadence decides WHEN an NPC may step at all.
        if !npc_step_due(entity_id, tick_counter) || conversing.contains(&entity_id) {
            continue;
        }
        let Some(npc_row) = ctx.db.npc().entity_id().find(entity_id) else {
            continue;
        };
        let Some(mut ch) = ctx.db.character().entity_id().find(entity_id) else {
            continue;
        };
        let current = TilePos {
            x: ch.tile_x,
            y: ch.tile_y,
        };
        let home = TilePos {
            x: npc_row.home_x,
            y: npc_row.home_y,
        };
        let st = char_state(&ch);
        let Some(dir) = npc_decide(
            current,
            home,
            npc_row.wander_radius,
            st.facing,
            entity_id,
            tick_counter,
            map,
        ) else {
            continue;
        };
        let next_state = apply_move(&st, MoveInput::Step(dir), map, now);
        apply_state(&mut ch, &next_state);
        // apply_state writes ONLY tile_x/tile_y/facing/action/move_started_at, never
        // zone_id: an NPC stays in its home zone. The wander step resolves no warp,
        // so npc.zone_id and character.zone_id stay equal.
        ctx.db.character().entity_id().update(stamped(ctx, ch));
    }

    Ok(())
}

/// The encounter trigger for one step from `prev` to `pos`: it may start a wild
/// battle for the player of character `entity_id`. The roll uses the zone's
/// rate for the encounter kind of the tile stepped onto. Every failure mode
/// starts nothing and never panics, so one character cannot abort the zone tick
/// or the reducer that accepted the step. `ctx.random()` is drawn only once
/// every guard above the roll has passed (a player's step onto a tile of an
/// encounter kind, no battle running, a party, a well-formed encounter row):
/// once for the trigger roll and, on a hit, twice more for the writer's seeds,
/// whether or not the start is then refused. A character that fails a guard
/// draws nothing, so it cannot shift the draws of the characters after it in the
/// same tick.
///
/// Of the stored `character` row the start reads the zone alone, which a
/// non-warp step leaves as it is. A start sets the lock allowance on the stored
/// `move_intent` row (`grant_lock_allowance`): the caller writes that row before
/// it calls this and does not write it again.
fn roll_encounter_step(
    ctx: &ReducerContext,
    zone: u32,
    map: &TileMap,
    prev: TilePos,
    pos: TilePos,
    entity_id: u64,
    now: Millis,
) {
    let kind = encounter_step_kind(prev, pos, map);
    if kind == EncounterKind::None {
        return;
    }
    // Player-only: an NPC character has no `player` row.
    let Some(player) = ctx.db.player().entity_id().filter(entity_id).next() else {
        return;
    };
    let player_identity = player.identity;
    // A battler's step starts no second battle. The inputs a battle's lock
    // allowance admits do reach this point; it is asked through the shared
    // both-role predicate before any `ctx.random()` draw. The argument is the
    // CHARACTER's own identity: under `movement_tick` `ctx.sender()` is the
    // module's identity, which is in no battle.
    if is_in_ongoing_battle(ctx, player_identity) {
        return;
    }
    // Lead party level (no party: no encounter); the writer re-reads the party itself.
    let Some((_, player_level)) = lead_party(ctx, player_identity) else {
        return;
    };
    // The zone's PRIVATE encounter table (a missing row: no encounter). The trigger
    // rolls on this row; the writer re-reads the same registry through `content()`:
    // both are `sync_content` projections of one RON table.
    let Some(enc_row) = ctx.db.encounter().zone_id().find(zone) else {
        return;
    };
    // A malformed encounter row stops every wild encounter in its zone: logged,
    // rate-limited, and never an abort of the tick.
    let table = match table_from_encounter_row(&enc_row) {
        Ok(t) => t,
        Err(e) => {
            if let Some(suppressed) =
                ENCOUNTER_TABLE_ERR_LIMITER.check(now.0, ENCOUNTER_ERR_WINDOW_MS)
            {
                log::error!(
                    "{{\"evt\":\"encounter_table_error\",\"zone\":{zone},\"reason\":\"{}\",\"suppressed\":{suppressed}}}",
                    json_escape(&e)
                );
            }
            return;
        }
    };
    let seed: u32 = ctx.random();
    if resolve_encounter(&table, kind, seed, player_level).is_none() {
        return;
    }
    // The trigger fired: the tactical writer rolls the pack, the map and every wild
    // from `encounter_seed`; `battle_seed` alone feeds the private roll stream.
    let encounter_seed: u64 = ctx.random();
    let battle_seed: u64 = ctx.random();
    match start_wild_tactical(ctx, player_identity, encounter_seed, battle_seed, None) {
        // The battle started, or ordinary play refused it (a deletion requested, a
        // party monster held by a trade, no conscious monster): nothing is logged.
        Ok(_) | Err(WildStartRefusal::Routine(_)) => {}
        // Content or stored data the start cannot use: a rate-limited error line,
        // and the tick carries on.
        Err(WildStartRefusal::Fault(reason)) => {
            if let Some(suppressed) = WILD_START_ERR_LIMITER.check(now.0, ENCOUNTER_ERR_WINDOW_MS) {
                log::error!(
                    "{{\"evt\":\"wild_start_error\",\"zone\":{zone},\"reason\":\"{}\",\"suppressed\":{suppressed}}}",
                    json_escape(&reason)
                );
            }
        }
    }
}

/// A conversation pins its NPC only while the owner's character is in `zone` and
/// within talk range of the NPC, judged on where the owner stands for the server
/// (`guards::standing`): a row left behind by a player who walked off (or idles
/// elsewhere) must not freeze the NPC for everyone. An owner ahead of the present
/// (`Standing::is_moving`) keeps the conversation: range is not judged on a tile
/// the walk has not reached.
fn conversation_is_live(
    ctx: &ReducerContext,
    conv: &PlayerConversation,
    zone: u32,
    now: i64,
) -> bool {
    let Some(owner) = ctx.db.player().identity().find(conv.owner_identity) else {
        return false;
    };
    let (Some(me), Some(npc)) = (
        standing_of_entity(ctx, owner.entity_id),
        standing_of_entity(ctx, conv.npc_entity_id),
    ) else {
        return false;
    };
    me.is_moving(now) || (me.zone_id == zone && in_talk_range(me.pos, npc.pos))
}

/// LOAD TEST (`load_dev::dev_place_in_load_zone`): put character `entity_id` on `pos` of
/// `zone_id` as the tick's warp arm does. It arrives Idle, keeps its facing, and is stamped with
/// the call's time. Its queued moves are cleared, with the seq kept, and published on the same row
/// write. The zone's tick is armed as a join arms it. The zone it left disarms on its own next tick
/// once empty. Refuses with the reason, writing nothing, when the character or its intent row is
/// missing.
///
/// Gated after the file's last production item, so no line of the default build moves for it.
#[cfg(feature = "load_test_zones")]
pub(crate) fn dev_place_character(
    ctx: &ReducerContext,
    entity_id: u64,
    zone_id: u32,
    pos: TilePos,
) -> Result<(), &'static str> {
    let Some(mut row) = ctx.db.character().entity_id().find(entity_id) else {
        return Err("caller has no character");
    };
    let Some(mut intent) = ctx.db.move_intent().entity_id().find(entity_id) else {
        return Err("caller has no move intent row");
    };
    row.zone_id = zone_id;
    row.tile_x = pos.x;
    row.tile_y = pos.y;
    row.action = ActionState::Idle;
    row.move_started_at_ms = now_ms(ctx);
    row.held = false;
    intent.queue.clear();
    intent.held = None;
    close_ledger(&mut intent);
    intent.pending_effect = None;
    // The placement is where the character stands and when it is free to move.
    intent.pos = None;
    stand_walk(&mut row, &mut intent);
    publish_intent(&mut row, &intent.queue, intent.last_input_seq);
    ctx.db.character().entity_id().update(stamped(ctx, row));
    ctx.db.move_intent().entity_id().update(intent);
    arm_zone_tick(ctx, zone_id);
    Ok(())
}

// movement.rs is a file-module (declared `mod movement;` in `lib.rs`), so a plain
// `mod movement_tests;` would resolve under `src/movement/`; `#[path]` keeps the
// test file a sibling in `src/`.
#[cfg(test)]
#[path = "movement_tests.rs"]
mod movement_tests;
