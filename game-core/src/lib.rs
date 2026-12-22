//! monster-realm `game-core` — the single, pure, deterministic rule layer.
//!
//! Every game rule lives here exactly once (SSOT). The server runs it
//! for truth; the client runs the *same compiled code* (via `client-wasm`) for
//! prediction. Re-implementing a rule elsewhere is the desync bug.
//!
//! Purity is mechanically enforced: `clippy.toml` (`disallowed-methods`) bans
//! wall-clock reads and unseeded RNG workspace-wide. Time and randomness are
//! *injected*: the server passes `ctx.timestamp` as `Millis`, tests seed an
//! explicit RNG, and `sim-harness` drives a deterministic clock + seed.

#![forbid(unsafe_code)]

pub mod accounts;
pub mod combat;
pub mod content;
pub mod currency;
pub mod dialogue;
pub mod evolution;
pub mod interact;
pub mod monster;
pub mod move_event;
pub mod npc;
pub mod quest;
pub mod raising;
pub mod ranking;
pub mod tactics;
pub mod taming;
pub mod trading;
pub mod types;
pub mod world;

#[cfg(test)]
mod grass_encounter_tests;
#[cfg(test)]
mod interact_tests;
#[cfg(test)]
mod protocol_tests;

pub use accounts::{
    is_deletion_due, DELETION_GRACE_MS_DEFAULT, EXPORT_CHUNK_ROWS, STATE_TRANSITION_OWNERS,
    TOMBSTONE_AUTH_ISSUER, TOMBSTONE_DISPLAY_NAME, TOMBSTONE_IDENTITY_BYTES,
};
pub use combat::{
    accuracy_check, apply_ability_modifiers, apply_entry_ability, apply_post_turn_effects,
    apply_pre_turn_effects, apply_xp_gain, base_stat_total, battle_xp_reward, calc_damage,
    is_challenge_stale, pick_best_skill, pvp_forfeit_outcome, resolve_enemy_turn,
    resolve_full_turn, resolve_player_swap, resolve_turn, tick_status, AbilityEffect, AbilityStore,
    BattleEvent, BattleMonster, BattleOutcome, BattleSide, BattleState, BattleStatusStore,
    Effectiveness, SideId, StatusEffect, StatusKind, StatusVariance, TurnChoice, TurnVariance,
    TypeChart, CHALLENGE_TTL_MS,
};
pub use content::{
    is_system_flag, load_abilities, load_dialogue_trees, load_encounters, load_evolution_paths,
    load_heal_locations, load_items, load_npc_defs, load_quest_defs, load_shops, load_skills,
    load_species, load_starter_kit, load_type_chart, load_zone_maps, load_zones,
    parse_dialogue_trees_parts, parse_evolution_paths_parts, parse_heal_locations_parts,
    parse_items, parse_npc_defs_parts, parse_quest_defs_parts, parse_skills, parse_type_chart,
    parse_zone_maps, parse_zone_maps_parts, validate_abilities, validate_content,
    validate_encounters, validate_evolution_paths, validate_npc_content, validate_npc_interactions,
    validate_shops, validate_starter_kit, validate_zones, AbilityDef, EssenceRequirement,
    EvolutionPath, HealLocationDef, ItemDef, NpcDef, ShopDef, ShopStockEntry, SkillDef, Species,
    StarterKit, TrustTier, TypeRelation, WarpDef, ZoneDef, ZoneMapDef,
};
pub use currency::battle_currency_reward;
pub use dialogue::{
    apply_choice, apply_effects, apply_node_auto_effects, available_choices, evaluate_condition,
    find_entry_node, Condition, DialogueChoice, DialogueEffect, DialogueError, DialogueNode,
    DialogueTree, PlayerDialogueState,
};
pub use evolution::{
    eligible_evolution_paths, evolve, nutrition_pct_from_ev_total, nutrition_pct_of,
    path_satisfied, quality_time_tier_of, trust_tier_of, unmet_requirement,
    QUALITY_TIME_TIER_TICKS, TRUST_BAND_PCT, TRUST_K,
};
pub use interact::{interact_candidates, InteractEntity, InteractKind};
pub use monster::{
    build_monster, derive_stats, level_bounds, level_for_xp, roll_individuality, roll_starter,
    xp_for_level, Affinity, EVs, IVs, Level, MonsterInstance, Nature, NatureKind, StatBlock,
    StatKind, Xp,
};
pub use move_event::{
    input_event, stop_event, EventLedger, EVENT_BURST, EVENT_REFILL_PER_MS, EVENT_TOKEN,
};
pub use npc::{npc_decide, TALK_RANGE};
pub use quest::{
    can_start_quest, process_trigger, trigger_matches, PlayerQuestProgress, QuestAdvance, QuestDef,
    QuestReward, QuestStep, RewardItem, StepTrigger, TriggerEvent,
};
pub use raising::{
    focus_train, is_cooldown_ready, FocusTrainError, FocusTrainResult, CARE_COOLDOWN_MS,
};
pub use ranking::{
    apply_elo, compute_rating_update, ladder_order, ladder_top, LadderEntry, INITIAL_RATING,
    LEADERBOARD_TOP_K,
};
pub use tactics::{
    find_path, load_battle_maps, load_tactics_items, load_tactics_skills, load_tactics_species,
    load_tactics_tuning, load_tactics_zones, parse_battle_map, resolve_attack, run_golden,
    run_upkeep, target_set, validate_tactics_content, BattleMapEntry, EventPayload, QueuedAction,
    TacticalBattle, TacticsItemDef, TacticsRegistries, TacticsSkillDef, TacticsSpeciesDef,
    TacticsTuning, TacticsZoneDef,
};
pub use taming::{
    attempt_recruit, draw_budget, encounter_cost, encounter_step_cost, encounter_triggers,
    predicted_stop, recruit_chance, resolve_encounter, resolve_spawn, roll_encounter, CostState,
    EncounterContent, EncounterEntry, EncounterHint, EncounterTable, KindRate, Mover,
    PredictedStop, WildSpawn, MISSING_HP_FACTOR, RECRUIT_BASE_RATE,
};
pub use trading::{
    authorize_confirm, authorize_respond, build_swap_plan, check_currency_headroom, check_headroom,
    check_item_headroom, is_offer_stale, make_monster_card, validate_proposal, ApplyStep,
    CurrencyTransfer, ItemStack, ItemTransfer, LiveMonsterOwner, MonsterCard, MonsterTransfer,
    ProposalSide, SwapPlan, TradeError, TradeItem, TradeSide, TradeStatus, MAX_ITEM_STACK,
    MAX_TRADE_MONSTERS_PER_SIDE, TRADE_OFFER_TTL_MS,
};
pub use types::{
    ActionState, CharacterState, Direction, EncounterKind, Millis, MoveEventKind, MoveInput,
    NpcInteraction, TileKind, TilePos,
};
pub use world::{
    apply_move, apply_move_coded, apply_move_dated, can_resume_at, check_party_slot,
    countdown_hint, countdown_step, effect_due_ms, effect_is_early, encounter_reveal,
    encounter_step_kind, future_slots, lock_allowance, map_for, move_kind, next_held_slot,
    next_slot, spawn, validate_zone_maps, warp_step, zone_0, Countdown, CountdownStep, DatedMove,
    MoveApply, MoveKind, Slot, SlotError, TileMap, TooEarly, ZoneTileMaps, ALLOW_MS,
    EFFECT_LEAD_MS, ENCOUNTER_HORIZON, HELD_TTL_MS, MAX_INPUTS_IN_FLIGHT, MAX_SLOT_LEAD_MS,
    MOVE_APPLY, MOVE_QUEUE_CAP, PARTY_SIZE, PARTY_SLOT_NONE, STEP_MS, TOO_EARLY_MS, TURN_MS,
};

/// The protocol number of this build. It rises by one with every change to the entry
/// `client/src/net/wireContract.json` records for the generated client bindings, and that change
/// records the new number's entry (`client/src/net/wireContract.test.ts` fails the client test run
/// until both are done). The module records it in `module_info.protocol`, and `client-wasm`
/// exports it as `protocol_version()`.
pub const PROTOCOL_VERSION: u32 = 15;
/// The oldest client protocol a server of this build still speaks to, recorded in
/// `module_info.min_client_protocol`; `client-wasm` exports it as `min_client_protocol()`. It
/// rises above every entry of `client/src/net/wireContract.json` that the current bindings break
/// (the wire-contract test names them), and only then, and it never exceeds [`PROTOCOL_VERSION`].
pub const MIN_CLIENT_PROTOCOL: u32 = 15;
/// The version of the content compiled into this build: the RON under `game-core/content/`. It
/// rises with every edit there (`evals/content-version.eval.mjs` fails until it does). The server
/// module reseeds its content tables when the stored `config.content_version` differs from it and
/// then stores it; `client-wasm` exports it as `content_version()`, and a client leaves a server
/// whose stored number is not its own.
pub const CONTENT_VERSION: u32 = 32;

/// a pure, deterministic state transition over an
/// explicit seed (splitmix64-style mix). Identical `(state, input, seed)`
/// returns byte-identical output on every target (native server path and the
/// wasm client path).
#[must_use]
pub fn tick_seed(state: u64, input: u64, seed: u64) -> u64 {
    let mut z = state
        .wrapping_add(input)
        .wrapping_add(seed)
        .wrapping_add(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

// The generated load-test zones; the default build compiles only the module's constants and hook
// macros.
pub mod load_test_zones;

#[cfg(test)]
mod tests {
    use super::tick_seed;

    #[test]
    fn tick_seed_is_referentially_deterministic() {
        assert_eq!(tick_seed(1, 2, 3), tick_seed(1, 2, 3));
    }

    #[test]
    fn tick_seed_replay_is_byte_identical() {
        let trace_a: Vec<u64> = (0..1000)
            .map(|i| tick_seed(i, i.wrapping_mul(7), i ^ 0xDEAD))
            .collect();
        let trace_b: Vec<u64> = (0..1000)
            .map(|i| tick_seed(i, i.wrapping_mul(7), i ^ 0xDEAD))
            .collect();
        assert_eq!(trace_a, trace_b);
    }

    #[test]
    fn tick_seed_depends_on_seed() {
        assert_ne!(tick_seed(1, 2, 3), tick_seed(1, 2, 4));
    }

    // -----------------------------------------------------------------------
    // Any XOR/shift mutation (`^`->`|`, `^`->`&`, `>>`->`<<`) alters every
    // vector below.
    // -----------------------------------------------------------------------

    /// Kills: all bit-mixing mutants in `tick_seed`.
    /// Vectors computed with an independent Python splitmix64 replica;
    /// `tick_seed(0,0,0)` equals the canonical first splitmix64(0) output.
    #[test]
    fn tick_seed_known_answer_vectors() {
        assert_eq!(tick_seed(0, 0, 0), 0xE220_A839_7B1D_CDAF);
        assert_eq!(tick_seed(1, 2, 3), 0xBD64_A5D9_ADEF_E000);
        assert_eq!(
            tick_seed(0xDEAD_BEEF, 0x1234_5678, 0x9ABC_DEF0),
            0x3FDF_67C5_BA9F_477A
        );
        assert_eq!(
            tick_seed(u64::MAX, u64::MAX, u64::MAX),
            0xF75F_04CB_B5A1_A1DD
        );
    }
}
