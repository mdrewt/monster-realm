//! `movement` — server-module domain submodule.
//!
//! Server-paced, per-zone movement: clients buffer intent in the PRIVATE
//! `move_intent` table (an accepted input writes that one row and no public
//! row); the scheduled `movement_tick` drains at most one move/character/tick,
//! runs the encounter trigger for that step (a step onto a tile of an encounter
//! kind, at the rate the zone's row holds for it), which opens a TACTICAL wild battle
//! through `tactics::start_wild_tactical` (the one live wild path), and then
//! publishes the remaining queue and the accepted seq on the `character` row it
//! writes.
//! A battle start keeps each battler's queue and sets its lock allowance
//! (`grant_lock_allowance`): the intake reducers admit that many more inputs
//! during the battle and refuse the rest, and the tick drains a battler's queue
//! like any other, so its avatar comes to rest on the tile its inputs aimed at.
//! A player whose party a battle leaves with no conscious monster is the
//! exception: the tick puts its character on a heal location's tile
//! (`request_relocation`), ahead of whatever its queue still holds.
//! A zone ticks only while a player's character is in it (`arm_zone_tick` on
//! entry; the tick that finds the zone empty sends its NPCs home and removes the
//! schedule). The `movement_tick_schedule` scheduled `#[table]`
//! lives HERE (not `schema.rs`) so the `scheduled(movement_tick)` attribute
//! reference resolves within the module.

use crate::battle::{lead_party, lead_party_ids, refresh_lead_level};
use crate::evolution::check_and_evolve;
use crate::guards::{
    authorize_move, escrowed_monster_ids_of, is_in_ongoing_battle, json_escape, log_reject,
    validate_name,
};
use crate::marshal::{
    apply_state, char_state, monster_from_instance, now_ms, pub_from_monster,
    table_from_encounter_row,
};
use crate::raising::accrue_quality_time;
use crate::schema::{
    character, encounter, last_position, monster, monster_pub, move_intent, npc, player,
    player_conversation, species_row, Character, LastPosition, MoveIntent, Player,
    PlayerConversation, Relocation,
};
use crate::tactics::{start_wild_tactical, WildStartRefusal};
use crate::{SPRITE_PLAYER, STARTER_SPECIES_ID, ZONE_0};
use game_core::npc::rules::{in_talk_range, npc_step_due};
use game_core::{
    apply_move, can_resume_at, encounter_step_kind, lock_allowance, npc_decide, resolve_encounter,
    roll_starter, spawn, warp_step, ActionState, Direction, EncounterKind, Millis, MoveInput,
    StatBlock, TileMap, TilePos, HELD_TTL_MS, MOVE_QUEUE_CAP, STEP_MS,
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
    let at = intent
        .and_then(|intent| intent.pending_relocation)
        .unwrap_or(Relocation {
            zone_id: ch.zone_id,
            tile_x: ch.tile_x,
            tile_y: ch.tile_y,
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
        facing: ch.facing,
        ready_at_ms: 0,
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

/// Put a character on `tile` of `zone_id`, Idle, with nothing queued: how the
/// tick moves a character other than by a step (a warp, a requested
/// relocation). One `character` write carries the zone, the tile, the emptied
/// queue, the ack and `held = false`; one `move_intent` write carries the
/// emptied queue and no held direction; the zone arrived in is armed.
fn arrive(
    ctx: &ReducerContext,
    mut row: Character,
    mut intent: MoveIntent,
    zone_id: u32,
    tile: TilePos,
) {
    row.zone_id = zone_id;
    row.tile_x = tile.x;
    row.tile_y = tile.y;
    row.action = ActionState::Idle;
    row.held = false;
    intent.queue.clear();
    intent.held = None;
    publish_intent(&mut row, &intent.queue, intent.last_input_seq);
    ctx.db.character().entity_id().update(stamped(ctx, row));
    ctx.db.move_intent().entity_id().update(intent);
    arm_zone_tick(ctx, zone_id);
}

/// Where `owner`'s new character starts, consuming the saved position: the
/// saved zone, tile and facing when that zone still has a map and the tile is
/// still walkable in it (`game_core::can_resume_at`), otherwise the world spawn
/// facing South, which is also where an owner with no saved position starts.
/// The spawn is the one tile content guarantees walkable and connected to the
/// rest of the world, so a position that content has since invalidated never
/// leaves the character somewhere it cannot walk out of.
fn take_start(ctx: &ReducerContext, owner: Identity) -> (u32, TilePos, Direction) {
    if let Some(saved) = ctx.db.last_position().owner_identity().find(owner) {
        ctx.db.last_position().owner_identity().delete(owner);
        let pos = TilePos {
            x: saved.tile_x,
            y: saved.tile_y,
        };
        let resumes = crate::content_cache::cached_zone_tile_map(saved.zone_id)
            .is_ok_and(|map| can_resume_at(map, pos));
        if resumes {
            return (saved.zone_id, pos, saved.facing);
        }
    }
    (ZONE_0, spawn(), Direction::South)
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
/// `onboarding` decides (the starter kit and the starter `monster`, once per identity: an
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
    let (zone_id, pos, facing) = take_start(ctx, me);
    let ch = ctx.db.character().insert(stamped(
        ctx,
        Character {
            entity_id: 0,
            zone_id,
            tile_x: pos.x,
            tile_y: pos.y,
            facing,
            action: ActionState::Idle,
            move_started_at_ms: now_ms(ctx),
            sprite_id: SPRITE_PLAYER,
            move_queue: Vec::new(),
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
        },
    ));
    // Created here so a move reducer finds the row and never takes its seeding branch.
    ctx.db.move_intent().insert(MoveIntent {
        entity_id: ch.entity_id,
        queue: Vec::new(),
        last_input_seq: 0,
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
    });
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
/// `acked_seq`, so the guard never moves backwards.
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
    }
}

/// CONTRACT STUB (wr261204-x red phase).
pub(crate) fn move_apply() -> game_core::MoveApply {
    #[cfg(test)]
    if let Some(mode) = MOVE_APPLY_PIN.with(std::cell::Cell::get) {
        return mode;
    }
    game_core::MOVE_APPLY
}

#[cfg(test)]
thread_local! {
    static MOVE_APPLY_PIN: std::cell::Cell<Option<game_core::MoveApply>> =
        const { std::cell::Cell::new(None) };
}

/// A test's pin of the apply mode: `move_apply()` answers `mode` on this thread until the
/// returned guard is dropped, which restores what it answered before.
#[cfg(test)]
pub(crate) fn pin_move_apply(mode: game_core::MoveApply) -> MoveApplyPin {
    MoveApplyPin(MOVE_APPLY_PIN.with(|pin| pin.replace(Some(mode))))
}

/// The guard of [`pin_move_apply`].
#[cfg(test)]
pub(crate) struct MoveApplyPin(Option<game_core::MoveApply>);

#[cfg(test)]
impl Drop for MoveApplyPin {
    fn drop(&mut self) {
        MOVE_APPLY_PIN.with(|pin| pin.set(self.0));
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

/// Append one intent to the bounded queue (anti-flood: reject when full). Buffers
/// intent only — NEVER computes movement. One private `move_intent` write carries
/// the queue, the seq and, for an input made outside a battle, the held direction
/// (`hold_input`). The caller's `player` row is read for its entity id; no
/// `character` row is read, and neither table is written.
#[spacetimedb::reducer]
pub fn enqueue_move(ctx: &ReducerContext, input: MoveInput, seq: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "enqueue_move")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "enqueue_move")?;
    let allowance_left = battle_allowance_after_input(ctx, "enqueue_move")?;
    let mut intent = authorize_move(ctx, "enqueue_move", seq)?;
    if intent.queue.len() >= MOVE_QUEUE_CAP {
        let e = "queue full".to_string();
        log_reject("enqueue_move", ctx.sender(), &e);
        return Err(e);
    }
    intent.queue.push(input);
    match allowance_left {
        Some(left) => intent.lock_allowance = left,
        None => hold_input(&mut intent, input, now_ms(ctx)),
    }
    ctx.db.move_intent().entity_id().update(intent);
    if allowance_left.is_some() {
        // An input admitted during a battle is the rest of a walk the battle
        // interrupted: it writes its intent row and nothing else. Quality Time
        // and the auto-evolution check below would write `monster` rows the
        // battle is using.
        return Ok(());
    }
    // THE movement call site — a genuinely player-triggered reducer
    // (never movement_tick). Once per party monster over lead_party's
    // FULL id list (not just the lead); accrual first, auto-evolution
    // check LAST. No party -> credit nothing.
    if let Some(party_ids) = lead_party_ids(ctx, ctx.sender()) {
        // Trade escrow: a party monster a trade holds (an active offer, or a
        // session side its owner has confirmed) stays in the party until the
        // trade ends, so without this it would keep accruing Quality Time and
        // could AUTO-EVOLVE under the trade. care, train and evolve refuse a
        // held monster (`reject_if_monster_locked`).
        // Collect the caller's held ids ONCE, from BOTH trade roles (the
        // guards wrapper owns that read), and SKIP those monsters — never
        // reject the move (a pending trade must not freeze the player).
        // Collected inside this arm on purpose: a caller with no party pays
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
    Ok(())
}

/// Replace the ENTIRE undrained queue with one input (a responsive turn/direction
/// change). Cap-safe (length 1).
#[spacetimedb::reducer]
pub fn set_move(ctx: &ReducerContext, input: MoveInput, seq: u64) -> Result<(), String> {
    crate::access::require_admitted(ctx, "set_move")?;
    // Deletion gate: straight after the admission check, before every other read and every write.
    crate::guards::require_not_deleting(ctx, "set_move")?;
    // The same battle lock as `enqueue_move`: `set_move` also adds movement intent.
    let allowance_left = battle_allowance_after_input(ctx, "set_move")?;
    let mut intent = authorize_move(ctx, "set_move", seq)?;
    intent.queue.clear();
    intent.queue.push(input);
    match allowance_left {
        Some(left) => intent.lock_allowance = left,
        None => hold_input(&mut intent, input, now_ms(ctx)),
    }
    ctx.db.move_intent().entity_id().update(intent);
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
    if intent.held.take().is_some() {
        ctx.db.move_intent().entity_id().update(intent);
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
/// (`tactics::start_wild_tactical`, `tactics::start_pvp_tactical`): the queue
/// and the accepted seq stay as they are, and `lock_allowance` becomes
/// `game_core::lock_allowance` of the queue's length, replacing whatever an
/// earlier battle left there, and the held direction is cleared: an input the
/// allowance admits holds nothing (`enqueue_move`). The kept queue drains on the zone's ticks and the
/// intake reducers admit that many more inputs during the battle, so the
/// battler's avatar ends on the tile its inputs aimed at and moves at most
/// `MAX_INPUTS_IN_FLIGHT` tiles after the start (docs/DECISIONS.md "Battle
/// lifecycle and PvP"). A relocation the tick applies (`request_relocation`)
/// ends both: it clears the queue and sets the allowance to 0.
///
/// Writes only the private `move_intent` row, and nothing when `player` has no
/// `player` row or no intent row. A start made inside `movement_tick` (a wild
/// battle) reads the row that tick has already written, with the drained step
/// gone from its queue.
pub(crate) fn grant_lock_allowance(ctx: &ReducerContext, player: Identity) {
    let Some(p) = ctx.db.player().identity().find(player) else {
        return;
    };
    let Some(mut intent) = ctx.db.move_intent().entity_id().find(p.entity_id) else {
        return;
    };
    intent.lock_allowance = lock_allowance(intent.queue.len());
    intent.held = None;
    ctx.db.move_intent().entity_id().update(intent);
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

/// Per-zone, server-paced tick: drain ≤1 move per character in THIS zone, compute
/// the outcome via `game_core::apply_move`, write back. Scheduler-only.
///
/// The tick is the only writer of `character.move_queue` and
/// `character.acked_seq`: whenever a character's private `move_intent` pair
/// differs from the published pair, this tick writes the character row, and a
/// drained step carries position, remaining queue and seq in that one write.
/// A relocation asked for through `request_relocation` is applied here too, in
/// place of that tick's drain.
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
            let tile = TilePos {
                x: to.tile_x,
                y: to.tile_y,
            };
            arrive(ctx, row, intent, to.zone_id, tile);
            continue;
        }
        if intent.queue.is_empty() {
            publish_standing(ctx, row, &intent, now.0);
            continue;
        }
        let input = intent.queue.remove(0);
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
                arrive(ctx, row, intent, warp.to_zone, warp.to_tile);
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
            .filter(|c| conversation_is_live(ctx, c, zone))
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

/// The encounter trigger for one drained step from `prev` to `pos`: it may
/// start a wild battle for the player of character `entity_id`. The roll uses
/// the zone's rate for the encounter kind of the tile stepped onto. Every
/// failure mode starts nothing and never panics, so one character cannot abort
/// the zone tick. `ctx.random()` is drawn only once every guard above the roll
/// has passed (a player's step onto a tile of an encounter kind, no battle
/// running, a party, a well-formed encounter row): once for the trigger roll
/// and, on a hit, twice more for the writer's seeds, whether or not the start is
/// then refused. A character that fails a guard draws nothing, so it cannot
/// shift the draws of the characters after it in the same tick.
///
/// Of the stored `character` row the start reads the zone alone, which a
/// non-warp step leaves as it is, so the tick calls this before it writes the
/// row. A start sets the lock allowance on the stored `move_intent` row
/// (`grant_lock_allowance`), which the tick has written by then and does not
/// write again.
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
    // A battler's step starts no second battle. The tick drains the queue a
    // battle start kept and the inputs its lock allowance admits, so such a step
    // does reach this point; it is asked through the shared both-role predicate
    // before any `ctx.random()` draw. The argument is the CHARACTER's own
    // identity: `movement_tick` is scheduler-only, so `ctx.sender()` here is the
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
/// within talk range of the NPC: a row left behind by a player who walked off (or
/// idles elsewhere) must not freeze the NPC for everyone.
fn conversation_is_live(ctx: &ReducerContext, conv: &PlayerConversation, zone: u32) -> bool {
    let Some(owner) = ctx.db.player().identity().find(conv.owner_identity) else {
        return false;
    };
    let chars = ctx.db.character().entity_id();
    let (Some(me), Some(npc_ch)) = (chars.find(owner.entity_id), chars.find(conv.npc_entity_id))
    else {
        return false;
    };
    me.zone_id == zone && in_talk_range(char_state(&me).pos, char_state(&npc_ch).pos)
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
