//! `npc_tests` — unit tests for pure seams in npc.rs.
//!
//! Tests `dialogue_state_from_db`, `dialogue_state_flags_to_vec`, and
//! `dialogue_state_done_to_vec` (the DB<->game_core marshal roundtrip helpers
//! that convert SpacetimeDB flat Vec<String> columns into BTreeSet-backed
//! `game_core::PlayerDialogueState`), and the `game_core::npc_decide`
//! determinism boundary (called from the M12b `npc_tick` reducer).
//!
//! Reducer-level behaviour (the talk / advance_dialogue zone + range checks, the
//! deletion gate, quest-completion rewards) runs on the native host
//! (`crate::native_host_tests`).

use super::*;

// ---------------------------------------------------------------------------
// A. Dialogue state marshal roundtrip tests
//
// ---------------------------------------------------------------------------

/// M12b: flags roundtrip through from_db → flags_to_vec yields sorted BTreeSet order.
///
/// kills: an impl that stores flags in an unsorted Vec (the client and server
/// would compare flag sets differently depending on insertion order, causing
/// false "no flag" misses on conditions like HasFlag("flag_b")).
/// BTreeSet guarantees deterministic sorted order regardless of input order.
#[test]
fn dialogue_state_from_db_round_trips_flags() {
    // Input in reverse alphabetical order: BTreeSet must sort them.
    let flags = vec!["flag_b".to_string(), "flag_a".to_string()];
    let state = dialogue_state_from_db(flags, vec![], vec![]);
    let out = dialogue_state_flags_to_vec(&state);
    assert_eq!(
        out,
        vec!["flag_a".to_string(), "flag_b".to_string()],
        "dialogue_state_flags_to_vec must return flags in BTreeSet sorted order; \
         got {:?} (input was [flag_b, flag_a] — unsorted impl would fail here)",
        out
    );
}

/// M12b: active_quest_ids passed to from_db populate state.active_quests.
///
/// kills: an impl that ignores the active_quest_ids parameter entirely, or
/// stores them in done_quests instead (quest advance conditions like
/// QuestActive("quest_001") would always return false — all quests stalled).
#[test]
fn dialogue_state_from_db_active_quests_populated() {
    let state = dialogue_state_from_db(vec![], vec![], vec!["quest_001".to_string()]);
    assert!(
        state.active_quests.contains("quest_001"),
        "state.active_quests must contain 'quest_001' after passing it as active_quest_ids; \
         got active_quests: {:?}",
        state.active_quests
    );
    assert!(
        state.done_quests.is_empty(),
        "state.done_quests must be empty when done_quests_vec is empty; \
         got: {:?}",
        state.done_quests
    );
    assert!(
        state.flags.is_empty(),
        "state.flags must be empty when flags_vec is empty; got: {:?}",
        state.flags
    );
}

/// M12b: all-empty inputs produce all-empty BTreeSets (zero-crossing invariant).
///
/// kills: an impl that pre-populates any field, or one that initialises
/// active_quests/done_quests/flags from a wrong source (e.g. treats
/// done_quests_vec as flags).
#[test]
fn dialogue_state_from_db_empty_is_all_empty() {
    let state = dialogue_state_from_db(vec![], vec![], vec![]);
    assert!(
        state.flags.is_empty(),
        "flags must be empty for empty input; got: {:?}",
        state.flags
    );
    assert!(
        state.active_quests.is_empty(),
        "active_quests must be empty for empty input; got: {:?}",
        state.active_quests
    );
    assert!(
        state.done_quests.is_empty(),
        "done_quests must be empty for empty input; got: {:?}",
        state.done_quests
    );
}

/// M12b: done_quests roundtrip through from_db → done_to_vec yields sorted order.
///
/// kills: an impl that stores done_quests in an unsorted Vec, or one that
/// confuses done_quests_vec with active_quest_ids (the two columns are additive
/// and must not be swapped — QuestDone("quest_a") would false-miss if quest_a
/// is stored in active_quests instead of done_quests).
#[test]
fn dialogue_state_done_to_vec_round_trips() {
    let done = vec!["quest_b".to_string(), "quest_a".to_string()];
    let state = dialogue_state_from_db(vec![], done, vec![]);
    let out = dialogue_state_done_to_vec(&state);
    assert_eq!(
        out,
        vec!["quest_a".to_string(), "quest_b".to_string()],
        "dialogue_state_done_to_vec must return done_quests in BTreeSet sorted order; \
         got {:?}",
        out
    );
    // Confirm active_quests not contaminated.
    assert!(
        state.active_quests.is_empty(),
        "active_quests must remain empty when only done_quests_vec is supplied; \
         got: {:?}",
        state.active_quests
    );
}

// ---------------------------------------------------------------------------
// B. npc_decide determinism (game-core boundary)
//
// These tests call game_core::npc_decide directly — the function exists and is
// pub-re-exported from game_core. They gate the server-side assumption
// that the function is deterministic (used in npc_tick to advance NPC wander
// every tick without storing the direction).
// ---------------------------------------------------------------------------

/// M12b: npc_decide is deterministic — identical inputs produce identical output.
///
/// kills: any impl that reads wall-clock, OS entropy, or a mutable global RNG
/// instead of computing deterministically from
/// (current, home, radius, facing, npc_id, tick, map).
/// The server calls npc_decide once per tick per NPC; different calls with the
/// same inputs must agree (no drift between replicas).
///
/// `npc_decide` gained `facing: Direction` and `map: &TileMap`
/// params (collision-/radius-aware wander); this call site is updated
/// positionally (facing=North, map=the real zone_0() grid) — the assertion
/// itself (determinism) is unaffected by the migration.
#[test]
fn npc_decide_same_inputs_same_direction() {
    let map = game_core::zone_0();
    let home = game_core::TilePos { x: 5, y: 5 };
    let current = game_core::TilePos { x: 4, y: 5 };
    let a = game_core::npc_decide(
        current,
        home,
        2,
        game_core::Direction::North,
        99u64,
        42u64,
        &map,
    );
    let b = game_core::npc_decide(
        current,
        home,
        2,
        game_core::Direction::North,
        99u64,
        42u64,
        &map,
    );
    assert_eq!(a, b, "npc_decide must be deterministic");
}

/// an NPC with wander_radius=0 and current == home must never move.
///
/// kills: an impl that ignores wander_radius=0 and always picks a random
/// direction (the NPC would wander off its spawn tile with no way to recall it).
/// The correct implementation special-cases `wander_radius == 0` at the top of
/// `npc_decide` (game-core/src/npc/rules.rs) to always return None.
#[test]
fn npc_decide_radius_zero_never_moves() {
    let map = game_core::zone_0();
    let home = game_core::TilePos { x: 5, y: 5 };
    let dir = game_core::npc_decide(
        home,
        home,
        0,
        game_core::Direction::South,
        42u64,
        7u64,
        &map,
    );
    assert!(
        dir.is_none(),
        "NPC with wander_radius=0 must never move; got {:?}",
        dir
    );
}

// ---------------------------------------------------------------------------
// C. advance_dialogue proximity-bypass guard (red-team RT-ADV-01)
//
// Finding RT-ADV-01 (MEDIUM): `advance_dialogue` does NOT re-check zone or
// range after `talk` succeeds. The `player_conversation` row persists until
// explicitly deleted, so a player who calls `talk` then walks or warps away
// can call `advance_dialogue` from any distance — including after warping to
// another zone — and still receive GrantItem rewards and StartQuest effects.
//
// The `talk` reducer validates zone (step 4) and Manhattan range ≤ TALK_RANGE
// (step 5) before writing the player_conversation row. `advance_dialogue` then
// reads conv.npc_entity_id to load the NPC but performs NO position recheck.
//
// This source guard permanently documents the gap. If `advance_dialogue` is
// ever amended to add a proximity check the guard goes green; if the gap is
// intentionally accepted (UI-managed) the guard stays green as documentation.
//
// The test below proves the pure seam invariant that is NEEDED for any future
// proximity-recheck: the TALK_RANGE constant and the i64 Manhattan arithmetic
// in `talk` must not overflow for extreme i32 tile coordinates.
// ---------------------------------------------------------------------------

/// RT-ADV-01 proximity arithmetic: TALK_RANGE check uses i64 subtraction so
/// extreme i32 tile coordinates never overflow.
///
/// Invariant: (i64::from(i32::MAX) - i64::from(i32::MIN)).abs() + same for y
/// must fit in i64 (no panic / wrap). If future code moves the range check into
/// a shared pure predicate the same arithmetic must be used.
///
/// kills: any reimplementation that uses i32 arithmetic for the Manhattan
/// distance (i32::MAX - i32::MIN overflows i32), which would silently produce
/// a wrong distance and either always allow or always reject the proximity check.
#[test]
fn talk_range_arithmetic_does_not_overflow_extreme_i32_tiles() {
    // Worst-case inputs: player at (i32::MIN, i32::MIN), NPC at (i32::MAX, i32::MAX).
    // Using i64 (as talk uses): each delta fits in i64; sum also fits.
    let px: i32 = i32::MIN;
    let py: i32 = i32::MIN;
    let nx: i32 = i32::MAX;
    let ny: i32 = i32::MAX;
    let dx = (i64::from(px) - i64::from(nx)).abs();
    let dy = (i64::from(py) - i64::from(ny)).abs();
    // dx == dy == 4294967295; sum == 8589934590 — must fit in i64 (max ~9.2e18).
    let manhattan = dx + dy;
    assert!(
        manhattan > 0,
        "Manhattan distance of extreme tile pair must be positive (not overflow); got {manhattan}"
    );
    assert!(
        manhattan == 8_589_934_590i64,
        "Manhattan distance of (MIN,MIN)→(MAX,MAX) must be 8589934590; got {manhattan}"
    );
    // The distance far exceeds TALK_RANGE (2): a player at the extreme corner
    // must be rejected. This confirms the range check has the correct semantics.
    assert!(
        manhattan > game_core::TALK_RANGE,
        "Extreme distance {manhattan} must exceed TALK_RANGE({}); range check must reject",
        game_core::TALK_RANGE
    );
}

// ---------------------------------------------------------------------------
// C. StartQuest idempotency in apply_effects (red-team finding RT-M12B-01)
//
// The `talk` reducer fires StartQuest effects in two places within the SAME
// call:
//
//   1. apply_node_auto_effects (auto_effects on the entry node)  ← in-memory
//   2. apply_quest_trigger (Talk TriggerEvent)                    ← in-memory
//
// Both eventually call apply_effects_to_db which checks:
//   !already_active && !state.done_quests.contains(q)
//
// The gate relies on the DB row being present after the first StartQuest write
// to prevent the second insert. This is safe BECAUSE apply_effects_to_db does
// a live DB query for already_active. But the IN-MEMORY state propagated to
// apply_quest_trigger has the quest in active_quests (added by apply_effects
// called via apply_node_auto_effects), so process_trigger may fire on the same
// quest only if the quest step also matches the Talk trigger.
//
// The tests here gate the pure idempotency contract of apply_effects itself:
// StartQuest must be idempotent (inserting the same quest twice into
// active_quests is a no-op at the BTreeSet level), and a quest that is done
// must never be re-opened by StartQuest.
// ---------------------------------------------------------------------------

/// RT-M12B-01a: apply_effects with duplicate StartQuest effects is idempotent.
///
/// Invariant: a node whose auto_effects contains StartQuest("quest_001") twice
/// (or a node + a quest trigger both firing StartQuest for the same quest in one
/// reducer call) must not corrupt active_quests or done_quests.
///
/// kills: an impl that uses Vec instead of BTreeSet for active_quests — a Vec
/// would accumulate two identical entries, causing apply_effects_to_db to
/// attempt a double DB insert when active_quests is rebuilt on the next load.
#[test]
fn start_quest_effect_is_idempotent_in_active_quests() {
    use game_core::{apply_effects, DialogueEffect};

    let mut state = game_core::PlayerDialogueState::new();
    let effects = vec![
        DialogueEffect::StartQuest("quest_001".to_string()),
        DialogueEffect::StartQuest("quest_001".to_string()),
    ];
    apply_effects(&effects, &mut state);

    // BTreeSet semantics: exactly ONE entry after two identical StartQuests.
    assert_eq!(
        state.active_quests.len(),
        1,
        "active_quests must contain exactly 1 entry after two identical StartQuest effects; \
         got {:?} (a Vec impl would produce 2 entries and trigger a duplicate DB insert \
         on the next reducer call)",
        state.active_quests
    );
    assert!(
        state.active_quests.contains("quest_001"),
        "active_quests must contain 'quest_001' after StartQuest; got {:?}",
        state.active_quests
    );
}

/// RT-M12B-01b: StartQuest on an already-done quest must NOT re-open it.
///
/// Invariant: if quest_001 is in done_quests, a StartQuest("quest_001") effect
/// must leave it in done_quests and must NOT move it into active_quests.
///
/// kills: an impl of apply_effects that blindly inserts into active_quests
/// without checking done_quests first — a completed quest would be re-activatable
/// by any dialogue node that fires StartQuest for it (e.g. if a player re-talks
/// to the same NPC), allowing infinite re-completion and repeated reward grants.
#[test]
fn start_quest_effect_does_not_reopen_done_quest() {
    use game_core::{apply_effects, DialogueEffect};

    let mut state = game_core::PlayerDialogueState::new();
    state.done_quests.insert("quest_001".to_string());

    let effects = vec![DialogueEffect::StartQuest("quest_001".to_string())];
    apply_effects(&effects, &mut state);

    assert!(
        !state.active_quests.contains("quest_001"),
        "StartQuest on a done quest must NOT move it into active_quests; \
         got active_quests: {:?} (done_quests: {:?}). \
         An impl that re-opens done quests allows infinite reward re-grant.",
        state.active_quests,
        state.done_quests
    );
    assert!(
        state.done_quests.contains("quest_001"),
        "done_quests must still contain 'quest_001' after StartQuest; \
         got: {:?}",
        state.done_quests
    );
}

// ===========================================================================
// the REKEY exists-predicate for the NPC pair, exercised
// against REAL rows instead of against its own source text.
//
// `npc::has_quest_or_dialogue_state` is the only two-armed predicate of the
// six: quest progress OR dialogue state. One test per arm, each registering
// ONLY its own table so the other arm reads an empty table — that is what makes
// each test sensitive to ITS arm alone, and what makes hollowing either arm
// (still reading the table, returning a value decoupled from the read) red
// exactly one of them.
// ===========================================================================

/// (quest arm): `npc::has_quest_or_dialogue_state` must answer
/// from the CURRENT rows of `player_quest`, for the ASKED owner — false with no
/// row, false while only a stranger owns one, true once the owner owns one,
/// false again once the owner's row is gone (while the stranger's row
/// survives). Dialogue state is never seeded here, so every true below is owed
/// to the quest arm. The paired `accounts::account_has_game_data` assertions
/// pin the NPC disjunct of the six-way `||` chain that decides whether a guest
/// holds game data.
///
/// kills:
///   - a hollowed quest arm, `let _ = <the quest read>;` followed by a return
///     value that only reflects dialogue state: the owner-row assertion goes
///     red while every source scan stays green (and the dialogue-arm test
///     below stays green, naming the broken arm).
///   - an arm that answers does-the-table-hold-ANY-row instead of
///     does-THIS-owner-hold-one: the stranger-only assertion goes red, and so
///     does the post-removal assertion (the stranger's row is still there).
///   - a latched or memoised answer that never returns to false once it has
///     seen a row: the post-removal assertion goes red.
///   - deleting the NPC disjunct from `accounts::account_has_game_data`: the
///     paired account assertion goes red while the direct predicate assertion
///     stays green.
#[test]
fn rb41_quest_state_tracks_real_quest_rows() {
    let fx = crate::native_host_tests::fixture();
    let t = fx.table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity);
    let ctx = fx.ctx();
    let owner = Identity::from_byte_array([21u8; 32]);
    let stranger = Identity::from_byte_array([22u8; 32]);

    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must be false for an owner with neither quest progress \
         nor dialogue state: both tables are empty here"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be false while the owner owns no row in ANY REKEY table: \
         no row of any kind has been seeded yet"
    );

    // Payload columns are irrelevant to a presence predicate; ownership is the
    // whole question, so they stay empty/zero on purpose.
    t.seed(&PlayerQuestRow {
        pq_id: 9_002,
        owner_identity: stranger,
        quest_id: String::new(),
        step_index: 0,
    });
    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must stay false when the ONLY quest row belongs to a \
         different owner: the quest arm answers per-owner, never table-is-non-empty"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must stay false when the only seeded row belongs to a stranger: \
         a guest claim keys on the CALLER identity, not on global table population"
    );

    t.seed(&PlayerQuestRow {
        pq_id: 9_001,
        owner_identity: owner,
        quest_id: String::new(),
        step_index: 0,
    });
    assert!(
        crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must report true through its QUEST arm while the owner \
         holds quest progress and no dialogue state at all; a quest arm that reads the table \
         and then contributes a constant false (the ADR-0222 known-limit hollow) fails exactly \
         here. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
    assert!(
        crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be true through its NPC disjunct while the owner holds \
         quest progress and nothing else; a deleted disjunct fails exactly here. Indexes the \
         generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    assert_eq!(
        t.remove(owner),
        1,
        "the owner had exactly one quest row to remove: a different count means the seeded \
         state was not the state this test reasons about"
    );
    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must return to false once the owner's quest row is gone: \
         the answer tracks live rows, so it can never latch on a row that no longer exists"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must return to false once the owner's last REKEY-table row is \
         gone: this is the state in which a guest claim is allowed to proceed"
    );
    assert!(
        crate::npc::has_quest_or_dialogue_state(&ctx, stranger),
        "removing the owner's row must leave the stranger's quest row untouched: without this \
         the negative above could be explained by an emptied table rather than by owner \
         scoping. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
}

/// (dialogue arm): `npc::has_quest_or_dialogue_state` must
/// answer from the CURRENT rows of `player_dialogue_state`, for the ASKED
/// owner — false with no row, false while only a stranger owns one, true once
/// the owner owns one, false again once the owner's row is gone (while the
/// stranger's row survives). Quest progress is never seeded here, so every true
/// below is owed to the dialogue arm. The paired
/// `accounts::account_has_game_data` assertions pin the NPC disjunct of the
/// six-way `||` chain that decides whether a guest holds game data.
///
/// kills:
///   - a hollowed dialogue arm, `let _ = <the dialogue read>;` followed by a
///     return value that only reflects quest progress: the owner-row assertion
///     goes red while every source scan stays green (and the quest-arm test
///     above stays green, naming the broken arm).
///   - dropping the dialogue arm from the `||` chain entirely: same assertion.
///   - an arm that answers does-the-table-hold-ANY-row instead of
///     does-THIS-owner-hold-one: the stranger-only assertion goes red, and so
///     does the post-removal assertion (the stranger's row is still there).
///   - a latched or memoised answer that never returns to false once it has
///     seen a row: the post-removal assertion goes red.
///   - deleting the NPC disjunct from `accounts::account_has_game_data`: the
///     paired account assertion goes red while the direct predicate assertion
///     stays green.
#[test]
fn rb41_dialogue_state_tracks_real_dialogue_rows() {
    let fx = crate::native_host_tests::fixture();
    let t = fx.table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
        r.owner_identity
    });
    let ctx = fx.ctx();
    let owner = Identity::from_byte_array([23u8; 32]);
    let stranger = Identity::from_byte_array([24u8; 32]);

    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must be false for an owner with neither dialogue state \
         nor quest progress: both tables are empty here"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be false while the owner owns no row in ANY REKEY table: \
         no row of any kind has been seeded yet"
    );

    t.seed(&PlayerDialogueStateRow {
        owner_identity: stranger,
        flags: Vec::new(),
        done_quests: Vec::new(),
    });
    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must stay false when the ONLY dialogue row belongs to a \
         different owner: the dialogue arm answers per-owner, never table-is-non-empty"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must stay false when the only seeded row belongs to a stranger: \
         a guest claim keys on the CALLER identity, not on global table population"
    );

    // An all-empty dialogue row is a legal row: presence, not payload, is what
    // the predicate answers.
    t.seed(&PlayerDialogueStateRow {
        owner_identity: owner,
        flags: Vec::new(),
        done_quests: Vec::new(),
    });
    assert!(
        crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must report true through its DIALOGUE arm while the owner \
         holds a dialogue row and no quest progress at all, whatever that row carries; a \
         dialogue arm that reads the table and then contributes a constant false (the ADR-0222 \
         known-limit hollow) fails exactly here. Indexes the generated code asked the host \
         for: {:?}",
        fx.requested_indexes()
    );
    assert!(
        crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must be true through its NPC disjunct while the owner holds a \
         dialogue row and nothing else; a deleted disjunct fails exactly here. Indexes the \
         generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    assert_eq!(
        t.remove(owner),
        1,
        "the owner had exactly one dialogue row to remove: a different count means the seeded \
         state was not the state this test reasons about"
    );
    assert!(
        !crate::npc::has_quest_or_dialogue_state(&ctx, owner),
        "has_quest_or_dialogue_state must return to false once the owner's dialogue row is \
         gone: the answer tracks live rows, so it can never latch on a row that no longer exists"
    );
    assert!(
        !crate::accounts::account_has_game_data(&ctx, owner),
        "account_has_game_data must return to false once the owner's last REKEY-table row is \
         gone: this is the state in which a guest claim is allowed to proceed"
    );
    assert!(
        crate::npc::has_quest_or_dialogue_state(&ctx, stranger),
        "removing the owner's row must leave the stranger's dialogue row untouched: without \
         this the negative above could be explained by an emptied table rather than by owner \
         scoping. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );
}

// ---------------------------------------------------------------------------
// The starter marker: `sys:starter_claimed` in the owner's dialogue row.
// ---------------------------------------------------------------------------

const MARKER: &str = "sys:starter_claimed";

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

/// `owner`'s dialogue rows as `(sorted flags, done_quests)`.
fn dialogue_rows_of(
    t: &crate::native_host_tests::Handle<'_, PlayerDialogueStateRow>,
    owner: Identity,
) -> Vec<(Vec<String>, Vec<String>)> {
    t.rows()
        .into_iter()
        .filter(|r| r.owner_identity == owner)
        .map(|r| {
            let mut flags = r.flags;
            flags.sort();
            (flags, r.done_quests)
        })
        .collect()
}

/// The claim re-key over a dialogue row that holds the starter marker: the
/// destination receives the whole row (every flag, the marker included, and the
/// done quests); the source keeps a tombstone holding only its `sys:` flags and a
/// copy of its done quests. A bystander's row is untouched.
///
/// kills: a re-key that drops the marker or the quest history on the way to the
/// account; a source left with no row (the retired guest could claim a second
/// starter); a tombstone that keeps an ordinary flag or loses the done quests.
#[test]
fn rekey_npc_state_moves_the_whole_row_and_leaves_the_source_its_sys_flags() {
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let ctx = fx.ctx();
    let guest = Identity::from_byte_array([31u8; 32]);
    let account = Identity::from_byte_array([32u8; 32]);
    let bystander = Identity::from_byte_array([33u8; 32]);
    t.seed(&PlayerDialogueStateRow {
        owner_identity: guest,
        flags: strings(&["met_elder_oak", MARKER]),
        done_quests: strings(&["quest_001"]),
    });
    t.seed(&PlayerDialogueStateRow {
        owner_identity: bystander,
        flags: strings(&[MARKER, "x"]),
        done_quests: vec![],
    });
    let bystander_before = dialogue_rows_of(&t, bystander);

    crate::npc::rekey_npc_state(&ctx, guest, account);

    assert_eq!(
        dialogue_rows_of(&t, account),
        vec![(strings(&["met_elder_oak", MARKER]), strings(&["quest_001"]))],
        "the account receives the guest's whole dialogue row"
    );
    assert_eq!(
        dialogue_rows_of(&t, guest),
        vec![(strings(&[MARKER]), strings(&["quest_001"]))],
        "the guest keeps only its sys: flags and a copy of its done quests"
    );
    assert_eq!(
        dialogue_rows_of(&t, bystander),
        bystander_before,
        "a bystander's row is untouched"
    );
}

/// The claim re-key over a dialogue row holding only ordinary flags (a guest that
/// never received the marker): the destination receives the whole row, and the
/// source keeps a tombstone holding exactly the starter marker and a copy of its
/// done quests, so the retired guest is never granted a second starter or kit.
///
/// kills: a tombstone written only when the source already held a `sys:` flag (a
/// marker-less retired guest re-joins as a fresh identity); an ordinary flag left on
/// the source (`my_sys:flag` is not reserved); the done quests dropped.
#[test]
fn rekey_npc_state_without_a_sys_flag_leaves_the_source_a_marker_only_tombstone() {
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let ctx = fx.ctx();
    let guest = Identity::from_byte_array([34u8; 32]);
    let account = Identity::from_byte_array([35u8; 32]);
    t.seed(&PlayerDialogueStateRow {
        owner_identity: guest,
        flags: strings(&["met_elder_oak", "my_sys:flag"]),
        done_quests: strings(&["quest_001"]),
    });

    crate::npc::rekey_npc_state(&ctx, guest, account);

    assert_eq!(
        dialogue_rows_of(&t, account),
        vec![(
            strings(&["met_elder_oak", "my_sys:flag"]),
            strings(&["quest_001"])
        )],
        "the account receives the whole row"
    );
    assert_eq!(
        dialogue_rows_of(&t, guest),
        vec![(strings(&[MARKER]), strings(&["quest_001"]))],
        "the source keeps exactly the marker and a copy of its done quests"
    );
}

/// The claim re-key of a source with no dialogue row at all: the destination gets
/// no row, and the source is left a tombstone holding exactly the starter marker
/// with no done quests.
///
/// kills: a tombstone written only when the source had a row; a row invented for
/// the destination.
#[test]
fn rekey_npc_state_of_a_source_with_no_row_leaves_it_a_marker_only_tombstone() {
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let ctx = fx.ctx();
    let guest = Identity::from_byte_array([36u8; 32]);
    let account = Identity::from_byte_array([37u8; 32]);

    crate::npc::rekey_npc_state(&ctx, guest, account);

    assert!(
        dialogue_rows_of(&t, account).is_empty(),
        "the destination gets no row"
    );
    assert_eq!(
        dialogue_rows_of(&t, guest),
        vec![(strings(&[MARKER]), strings(&[]))],
        "the source keeps a marker-only tombstone"
    );
}

/// The claim re-key over a dialogue row holding a kept profile name: the destination
/// receives every flag, the kept name included; the source's tombstone keeps its other
/// `sys:` flags, the marker and its done quests, and no kept name.
///
/// kills: a kept name left on the retired guest (its next join shows the account's name);
/// the kept name dropped on the way to the account; a tombstone that drops every `sys:`
/// flag along with the kept name.
#[test]
fn rekey_npc_state_moves_the_kept_name_and_leaves_the_source_none_wr261204b_x2() {
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let ctx = fx.ctx();
    let guest = Identity::from_byte_array([38u8; 32]);
    let account = Identity::from_byte_array([39u8; 32]);
    t.seed(&PlayerDialogueStateRow {
        owner_identity: guest,
        flags: strings(&[
            "met_elder_oak",
            "sys:name:Drew",
            MARKER,
            "sys:tutorial_done",
        ]),
        done_quests: strings(&["quest_001"]),
    });

    crate::npc::rekey_npc_state(&ctx, guest, account);

    assert_eq!(
        dialogue_rows_of(&t, account),
        vec![(
            strings(&[
                "met_elder_oak",
                "sys:name:Drew",
                MARKER,
                "sys:tutorial_done"
            ]),
            strings(&["quest_001"])
        )],
        "the account receives every flag, the kept name included"
    );
    assert_eq!(
        dialogue_rows_of(&t, guest),
        vec![(
            strings(&[MARKER, "sys:tutorial_done"]),
            strings(&["quest_001"])
        )],
        "the guest keeps its other sys: flags and its done quests, and no kept name"
    );
}

/// `mark_starter_claimed` inserts the owner's row when absent, adds the marker to
/// an existing row keeping every other flag and the done quests, and is
/// idempotent; `starter_claimed` reads the marker per owner.
///
/// kills: a marker written for another owner; a write that replaces the row
/// (losing flags or quest history); a second call that adds a second marker;
/// `starter_claimed` answering from another owner's row or from row presence.
#[test]
fn mark_starter_claimed_inserts_or_adds_the_marker_once_and_starter_claimed_reads_it() {
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
            r.owner_identity
        })
        .writable()
        .unique();
    let ctx = fx.ctx();
    let fresh = Identity::from_byte_array([41u8; 32]);
    let seasoned = Identity::from_byte_array([42u8; 32]);
    let stranger = Identity::from_byte_array([43u8; 32]);
    assert_eq!(crate::npc::STARTER_CLAIMED_FLAG, MARKER);
    assert!(
        game_core::is_system_flag(crate::npc::STARTER_CLAIMED_FLAG),
        "the marker is inside the namespace the content validator reserves"
    );
    t.seed(&PlayerDialogueStateRow {
        owner_identity: seasoned,
        flags: strings(&["met_elder_oak"]),
        done_quests: strings(&["quest_001"]),
    });
    t.seed(&PlayerDialogueStateRow {
        owner_identity: stranger,
        flags: strings(&[MARKER]),
        done_quests: vec![],
    });
    assert!(
        !crate::npc::starter_claimed(&ctx, fresh),
        "another owner's marker does not count"
    );
    assert!(
        !crate::npc::starter_claimed(&ctx, seasoned),
        "a dialogue row without the marker is not a claim"
    );

    crate::npc::mark_starter_claimed(&ctx, fresh);
    assert_eq!(
        dialogue_rows_of(&t, fresh),
        vec![(strings(&[MARKER]), strings(&[]))],
        "an absent row is inserted holding only the marker"
    );
    assert!(crate::npc::starter_claimed(&ctx, fresh));

    crate::npc::mark_starter_claimed(&ctx, seasoned);
    crate::npc::mark_starter_claimed(&ctx, seasoned);
    crate::npc::mark_starter_claimed(&ctx, fresh);
    assert_eq!(
        dialogue_rows_of(&t, seasoned),
        vec![(strings(&["met_elder_oak", MARKER]), strings(&["quest_001"]))],
        "the marker is added once; other flags and the done quests stay"
    );
    assert_eq!(
        dialogue_rows_of(&t, fresh),
        vec![(strings(&[MARKER]), strings(&[]))],
        "a second mark adds nothing"
    );
    assert!(crate::npc::starter_claimed(&ctx, seasoned));
    assert_eq!(
        dialogue_rows_of(&t, stranger),
        vec![(strings(&[MARKER]), strings(&[]))],
        "the stranger's row is untouched"
    );
}

/// Seed the one `player` row Step 1 / Step 1.5's joined check needs.
///
/// The handle is registered against the SAME fixture the caller's account handle
/// comes from — rows live in the host store, not in the handle. A plain struct
/// literal, the house pattern for `Player`: unlike `Account` it has no pure
/// constructor to route through and carries no legal-state invariant.
fn rb80_seed_player(fx: &crate::native_host_tests::Fixture, me: Identity) {
    let players = fx.table::<crate::schema::Player>("player", "identity", |r| r.identity);
    players.seed(&crate::schema::Player {
        identity: me,
        entity_id: 7,
        name: String::new(),
        online: true,
        discriminator: 0,
        lead_level: 0,
    });
}

/// Seed the caller's `player_conversation` row — `advance_dialogue`'s Step 1
/// PK-scoped lookup, which sits ABOVE the gate, so without this row every state
/// would return "no active conversation" and the whole five-state matrix would
/// be vacuous in both directions.
fn rb80_seed_conversation(fx: &crate::native_host_tests::Fixture, me: Identity) {
    let convs = fx.table::<crate::schema::PlayerConversation>(
        "player_conversation",
        "owner_identity",
        |r| r.owner_identity,
    );
    convs.seed(&crate::schema::PlayerConversation {
        owner_identity: me,
        npc_entity_id: 1,
        current_node_id: "n".to_string(),
    });
}

/// A mid-grace account row for somebody who is NOT the caller.
///
/// Seeded once and never removed, so the account table is never empty of
/// deleting rows. Without it a TABLE-keyed gate — refuse if ANYBODY is deleting
/// — is observationally identical to the caller-keyed one in all five states.
/// `remove` and `find` are `Identity`-keyed, so this row never disturbs the
/// per-state `remove(me) == 1` assertions.
fn rb80_seed_deleting_stranger(
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
) {
    let stranger = Identity::from_byte_array([9u8; 32]);
    acct.seed(&crate::accounts::requested_deletion(
        crate::accounts::new_account_row(stranger, String::new(), 0),
        1,
    ));
}

/// The five-state executed matrix, driven once per gated reducer so a single
/// dropped gate fails with a message naming which one.
///
/// `call` is a closure rather than a reducer path because the two reducers take
/// different argument lists. `ordinary` is the exact next-guard error of the
/// admitted states, pinned EXACTLY rather than as any-error: otherwise a
/// regression in the joined check (which returns a different error) would
/// masquerade as a pass in all three admitted states and the whole positive
/// control would go quietly vacuous.
fn rb80_assert_refused_only_while_gated(
    what: &str,
    fx: &crate::native_host_tests::Fixture,
    acct: &crate::native_host_tests::Handle<'_, crate::schema::Account>,
    me: Identity,
    call: &dyn Fn() -> Result<(), String>,
    ordinary_text: &str,
) {
    let ordinary: Result<(), String> = Err(ordinary_text.to_string());
    let gated: Result<(), String> = Err(crate::guards::REJECT_DELETION_GATED.to_string());

    let active = crate::accounts::new_account_row(me, String::new(), 0);
    let pending = crate::accounts::requested_deletion(active.clone(), 1);
    let terminal = crate::accounts::terminal_account(pending.clone(), 2);

    rb80_seed_deleting_stranger(acct);

    // --- State 1: no account row for the caller (a guest) -------------------
    let got = call();
    assert_eq!(
        got,
        ordinary,
        "rb-80 E1 FAIL (admitted state, no account row): `{what}` returned {got:?} for a joined \
         caller with NO account row, while a STRANGER's row is mid-grace. A caller who never \
         authenticated is not inside the deletion gate and must be admitted into the ordinary \
         guard chain. A deletion reject here means the gate answers from the TABLE rather than \
         from the caller's own row. Indexes the generated code asked the host for: {:?}",
        fx.requested_indexes()
    );

    // --- State 2: an Active account row --------------------------------------
    acct.seed(&active);
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, Active account): `{what}` returned {got:?} for a caller \
         whose account row is `Active` (a stranger's row is mid-grace). This is the ordinary \
         player, and refusing them is a TOTAL DIALOGUE OUTAGE that every source pin in this slice \
         would report as correctly gated — the call text is byte-identical whichever way the \
         decision runs. It is also exactly what a row-EXISTS-keyed fake produces, what an \
         any-row-pending TABLE scan produces, and what an inverted branch produces."
    );

    // --- State 3: mid-grace (PendingDeletion) --------------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture ({what}): exactly one `Active` account row was seeded for the CALLER and \
         must be removed before the next state is pushed — `seed` appends rather than upserting, \
         so a miscount would leave two rows for one identity and the unique-index lookup would \
         assert instead of answering. `remove` is Identity-keyed, so the stranger's row is \
         deliberately untouched and must never be counted here."
    );
    acct.seed(&pending);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, mid-grace): `{what}` returned {got:?} for a caller whose \
         account is `PendingDeletion`; it must return the module's single static deletion reject. \
         THIS IS THE RED STATE AT HEAD — at HEAD neither dialogue reducer carries a deletion \
         gate, so a mid-grace account still starts quests, collects turn-in rewards and takes \
         item grants into rows the cascade is about to erase. The expected value is compared \
         against the CONSTANT, never a re-typed literal, so a reworded reason cannot drift \
         silently into text no client ever receives."
    );

    // --- State 4: terminal (PendingDeletion + the marker) -------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture ({what}): exactly one `PendingDeletion` account row was seeded for the \
         CALLER and must be removed before the terminal row is pushed (`seed` appends, it never \
         upserts; the stranger's row is Identity-keyed and stays put)."
    );
    acct.seed(&terminal);
    let got = call();
    assert_eq!(
        got, gated,
        "rb-80 E1 FAIL (refused state, terminal): `{what}` returned {got:?} for a caller whose \
         account carries the M22 terminal marker. An already-erased account has no inventory, no \
         wallet and no quest rows left — the cascade deleted them — so a grant here would \
         recreate rows the deletion just removed. The pure decision is an explicit disjunction \
         (`accounts::should_reject_for_deletion`) precisely so this state is fail-closed even on \
         the illegal `Active`-plus-marker shape."
    );

    // --- State 5: the caller's row is gone again -----------------------------
    assert_eq!(
        acct.remove(me),
        1,
        "rb-80 fixture ({what}): exactly one terminal account row was seeded for the CALLER and \
         must be removable; the stranger's mid-grace row stays."
    );
    let got = call();
    assert_eq!(
        got, ordinary,
        "rb-80 E1 FAIL (admitted state, row removed): `{what}` returned {got:?} once the caller's \
         account row was gone again (the stranger's mid-grace row is still there). The verdict \
         must track LIVE rows FOR THE CALLER: an answer that latches on a row it has already seen \
         — a memoised predicate, a cached decision, a process-wide flag — would keep refusing this \
         identity forever, and an any-row-pending answer would refuse it because of somebody \
         else. No state above can distinguish either of those from a correct gate on its own."
    );
}

/// `talk` refuses a deletion-gated caller, ADMITS everybody
/// else, and answers from the CALLER's own row.
///
/// Five account states with a mid-grace STRANGER row
/// present throughout. The three admitted states are the positive control and
/// they are what make the two refused states mean anything.
///
/// WHY THE ADMITTED STATES ERR: `Fixture::table` keys rows by the indexed
/// column, so the `u64`-keyed `character` index is never registered; an
/// unregistered index yields no rows in this host, so the character lookup finds
/// nothing and the reducer stops ONE guard past the gate — well before the NPC
/// lookup, the dialogue-tree read, the auto-effects and the quest trigger. Every
/// write syscall ABORTS the process, which is why this test asserts refusals and
/// admissions and nothing deeper.
///
/// kills: M2 (the dropped `talk` gate) · M5 (a discarded verdict) · M8 (an
/// unreachable placement) · M11 (a constant reject in `guards` — the three
/// admitted states) · M12 (inverted polarity, invisible to every source pin in
/// this slice) · a row-EXISTS-keyed fake (the `Active` state) · a TABLE-WIDE or
/// any-row-pending fake (the three admitted states, while the stranger is
/// mid-grace) · a latched or memoised answer (the removed-row state). It ALSO
/// kills a gate wired into `advance_dialogue` only.
#[test]
fn rb80_talk_is_refused_only_while_the_caller_is_deletion_gated() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    rb80_seed_player(&fx, me);

    let call = || crate::npc::talk(&ctx, 1);
    rb80_assert_refused_only_while_gated("talk", &fx, &acct, me, &call, "character not found");
}

/// `advance_dialogue` refuses a deletion-gated caller,
/// ADMITS everybody else, and answers from the CALLER's own row.
///
/// The same five-state progression, with the caller's `player_conversation` row
/// seeded because Step 1's PK-scoped lookup sits ABOVE the gate: without it every
/// state would stop at "no active conversation" and the matrix would be vacuous
/// in both directions. A SEPARATE `#[test]` from `talk` on purpose — the two
/// reducers carry separate call sites, so one dropped gate must fail with a
/// message naming which.
///
/// kills: M3 (the dropped `advance_dialogue` gate) · M5 · M8 · M11 · M12 · a
/// row-EXISTS-keyed fake · a TABLE-WIDE or any-row-pending fake · a latched
/// answer · a gate wired into `talk` only.
#[test]
fn rb80_advance_dialogue_is_refused_only_while_the_caller_is_deletion_gated() {
    let fx = crate::native_host_tests::fixture();
    let acct = fx.table::<crate::schema::Account>("account", "identity", |r| r.identity);
    let ctx = fx.ctx();
    let me = ctx.sender();
    rb80_seed_player(&fx, me);
    rb80_seed_conversation(&fx, me);

    let call = || crate::npc::advance_dialogue(&ctx, 0);
    rb80_assert_refused_only_while_gated(
        "advance_dialogue",
        &fx,
        &acct,
        me,
        &call,
        "character not found",
    );
}

/// THE EARS PROOF, executed against the REAL process static and
/// the REAL window constant.
///
/// PROVES: a second `check` at the SAME instant returns `None` (the emission is
/// SUPPRESSED); a check one millisecond before the window closes is still
/// suppressed; the window boundary is INCLUSIVE and REPORTS the two suppressed
/// checks rather than silently losing them.
///
/// KILLS the two shapes that produce a limiter which never suppresses — both of
/// which leave every source needle in (b)..(i) fully satisfiable: a ZERO window
/// (`now.saturating_sub(last) >= 0` holds for any pair of checks, so every call
/// takes the emit branch) and a limiter constructed FRESH at each use (a
/// fn-local `const` is a new value at every mention — the reason the sibling is
/// a `static`).
///
/// SOLE CONSUMER of `QUEST_DEFS_LOAD_ERR_LIMITER` in this binary — see the
/// section header for why a second one would be a real defect that `nextest`
/// would hide.
#[test]
fn s20rc_load_error_limiter_suppresses_the_second_immediate_check() {
    let w = super::QUEST_DEFS_LOAD_ERR_WINDOW_MS;
    let check = |now: i64| super::QUEST_DEFS_LOAD_ERR_LIMITER.check(now, w);

    // A BACKWARDS clock always re-anchors and EMITS (movement.rs's `check`
    // documents the trade), so this test establishes the limiter's whole
    // observable history itself instead of assuming nothing else in the process
    // has touched the static.
    assert!(
        check(i64::MIN).is_some(),
        "20r-c (a) FIXTURE: a check at i64::MIN must ALWAYS emit — `RateLimiter::check` treats a \
         backwards clock as a RE-ANCHOR rather than a suppression, which is exactly what makes \
         this test independent of test ORDER inside the shared process. A None here means the \
         static is not the movement.rs limiter this criterion is written against."
    );
    assert_eq!(
        check(1_000),
        Some(0),
        "20r-c (a): the first check after the re-anchor above must EMIT and report ZERO suppressed \
         checks, because an emit resets the counter. Anything else means `check` is not the \
         ADR-0170 D4 state machine the rest of this test reasons about."
    );
    assert_eq!(
        check(1_000),
        None,
        "TEETH (20r-c a) — THE EARS PROOF: the SECOND check at the SAME instant must be SUPPRESSED \
         (None). A `Some(0)` here means one of exactly two things and both ship the unbounded \
         flood this slice exists to stop: the window is ZERO (every pair of checks is at least 0 \
         ms apart, so the emit branch is always taken), or the limiter is a FRESH instance per use \
         — a fn-local `const`, or a `RateLimiter::new()` evaluated at the call site — and so has \
         no memory of the first check. Remember what is being logged: a RON parse error behind a \
         `LazyLock`, which repeats on every talk() of every player for the life of the process."
    );
    assert_eq!(
        check(1_000 + w - 1),
        None,
        "TEETH (20r-c a): a check ONE MILLISECOND before the window closes must still be \
         suppressed. An off-by-one that opens the window early — a `>` against a decremented \
         bound, or a window operand read from a different constant — shows up here and nowhere \
         else in the slice."
    );
    assert_eq!(
        check(1_000 + w),
        Some(2),
        "TEETH (20r-c a): at EXACTLY window_ms the gate must reopen (the boundary is INCLUSIVE) \
         and it must report how many checks it suppressed — TWO here: the same-instant check and \
         the one-millisecond-early check above. A `Some(0)` means the suppressed checks were \
         silently LOST, which is the `accounts.rs` `.is_some()` shape ADR-0173 D4 rejects: an \
         operator reading the emitted line then cannot tell one parse fault from ten thousand."
    );
    assert_eq!(
        w, 60_000,
        "TEETH (20r-c a): the window constant must be 60_000 ms. This assertion is \
         SPELLING-INDEPENDENT — it reads the constant's VALUE rather than its source spelling, so \
         a `60000` literal, a `60 * 1_000` expression or a constant aliased in from elsewhere is \
         judged on what it evaluates to (each of those would separately RED the source-shape pin \
         in (e), which is also what ties this same constant to the gate's window OPERAND — this \
         clause alone says nothing about which constant the gate passes). A defanged 0 would \
         already have failed the EARS assertion above; what THIS clause catches is a merely WRONG \
         window (600, 600_000) that still suppresses and still reads plausibly at the call site."
    );
}

// ===========================================================================
// Native-host behaviour (debloat Phase 2: EV-economy-sinks-sources#sink-source-wiring,
// quest source). Replaces the economy_tests.rs `apply_quest_trigger_calls_grant_currency`
// text twin: the balance DELTA is asserted, not the call token.
// ===========================================================================

/// Completing a quest credits EXACTLY its content-authored `reward.currency` (the
/// process-wide quest cache `talk` passes in, handed in here too) on top of an existing
/// balance, removes the finished `player_quest` row, moves the quest to done, and pays
/// nobody else. A non-matching trigger pays nothing.
/// kills: `grant_currency(ctx, owner, reward.currency)` deleted / wrong owner / wrong
/// amount, QuestComplete arm skipped, trigger-match ignored.
#[test]
fn nh_quest_complete_grants_exactly_the_content_currency_reward() {
    use crate::native_host_tests::fixture;
    use crate::schema::{Inventory, PlayerWallet};
    let defs = crate::content_cache::cached_quest_defs().expect("shipped quest RON parses");
    let def = defs
        .iter()
        .find(|d| d.steps.len() == 1 && d.reward.currency > 0)
        .expect("shipped content has a one-step quest with a currency reward");
    let game_core::StepTrigger::Talk { npc_id } = &def.steps[0].trigger else {
        panic!("expected the one-step currency quest to be a Talk trigger: {def:?}");
    };
    let me = Identity::from_byte_array([0x51; 32]);
    let other = Identity::from_byte_array([0x52; 32]);
    let fx = fixture();
    let wallets = fx
        .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
        .writable()
        .unique();
    let _ = fx
        .table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity)
        .writable()
        .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id);
    let _ = fx
        .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
        .unique();
    let quests = fx
        .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
        .writable();
    let _ = fx
        .table_keyed::<PlayerQuestRow, u64>("player_quest", "pq_id", |r| r.pq_id)
        .unique();
    for (pq_id, owner) in [(1, me), (2, other)] {
        quests.seed(&PlayerQuestRow {
            pq_id,
            owner_identity: owner,
            quest_id: def.id.clone(),
            step_index: 0,
        });
    }
    for owner in [me, other] {
        wallets.seed(&PlayerWallet {
            owner_identity: owner,
            balance: 7,
        });
    }
    let balance = |who: Identity| {
        wallets
            .rows()
            .into_iter()
            .find(|w| w.owner_identity == who)
            .map(|w| w.balance)
    };
    let mut state = PlayerDialogueState {
        flags: Default::default(),
        active_quests: [def.id.clone()].into_iter().collect(),
        done_quests: Default::default(),
    };
    let ctx = fx.ctx();

    assert_eq!(
        apply_quest_trigger(
            &ctx,
            me,
            &TriggerEvent::Talked {
                npc_id: format!("{npc_id}-not-this-one"),
            },
            &mut state,
            Ok(defs.as_slice()),
        ),
        Ok(())
    );
    assert_eq!(balance(me), Some(7), "a non-matching trigger pays nothing");
    assert_eq!(quests.rows().len(), 2, "and completes nothing");

    assert_eq!(
        apply_quest_trigger(
            &ctx,
            me,
            &TriggerEvent::Talked {
                npc_id: npc_id.clone(),
            },
            &mut state,
            Ok(defs.as_slice()),
        ),
        Ok(())
    );
    assert_eq!(
        balance(me),
        Some(7 + def.reward.currency),
        "completion credits exactly reward.currency on top of the balance"
    );
    assert_eq!(
        balance(other),
        Some(7),
        "another player on the same quest is not paid"
    );
    assert_eq!(
        quests.rows().iter().map(|r| r.pq_id).collect::<Vec<_>>(),
        vec![2],
        "only the completer's player_quest row is removed"
    );
    assert!(state.done_quests.contains(&def.id) && !state.active_quests.contains(&def.id));
}

// ===========================================================================
// sr-3 (sr-3.1): `player_quest` is PRIVATE and clients read it ONLY through the
// SHIPPED `my_player_quest` view, run here through the runtime's own view entry
// point (`Fixture::call_view`) with a chosen sender. The table registers its
// `owner_identity` index (the `my_inventory` view test's shape) and is also
// scannable, so a view that reads the whole table gets every row back and fails
// on the rows it leaks, not on an unmodelled scan.
// ===========================================================================

/// Every field of each row, sorted: the comparison is order-insensitive and
/// covers the whole row, not only its key.
fn quest_row_fields(rows: &[PlayerQuestRow]) -> Vec<(u64, Identity, String, u32)> {
    let mut out: Vec<(u64, Identity, String, u32)> = rows
        .iter()
        .map(|r| (r.pq_id, r.owner_identity, r.quest_id.clone(), r.step_index))
        .collect();
    out.sort_unstable();
    out
}

/// A `player_quest` row on `quest_001`.
fn quest_001_row(pq_id: u64, owner_identity: Identity, step_index: u32) -> PlayerQuestRow {
    PlayerQuestRow {
        pq_id,
        owner_identity,
        quest_id: "quest_001".to_string(),
        step_index,
    }
}

/// A holds two `player_quest` rows and B one, ALL on the same `quest_id` and
/// each at a different step: `my_player_quest` serves A exactly A's two rows and
/// B exactly B's one, every field intact.
///
/// kills: a whole-table view (`iter().collect()`: A and B each see all three);
/// a view keyed on `quest_id` (all three rows share it); a view keyed on
/// anything but `ctx.sender()`; a view that returns only the first matching
/// row (`find` for `filter`: A sees one of its two).
#[test]
fn my_player_quest_view_serves_each_caller_exactly_its_own_rows_sr3_1() {
    use crate::native_host_tests::VIEW_MY_PLAYER_QUEST;
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
        .scannable();
    let a = Identity::from_byte_array([0x31; 32]);
    let b = Identity::from_byte_array([0x32; 32]);
    let a_rows = [quest_001_row(7_001, a, 0), quest_001_row(7_003, a, 2)];
    let b_rows = [quest_001_row(7_002, b, 1)];
    for row in a_rows.iter().chain(b_rows.iter()) {
        t.seed(row);
    }
    let seen = |who: Identity| {
        quest_row_fields(&fx.call_view::<PlayerQuestRow>(VIEW_MY_PLAYER_QUEST, who))
    };

    assert_eq!(
        seen(a),
        quest_row_fields(&a_rows),
        "A sees exactly its own two quest rows, every field intact, and none of B's \
         (all three rows share quest_001)"
    );
    assert_eq!(
        seen(b),
        quest_row_fields(&b_rows),
        "B sees exactly its own quest row and none of A's"
    );
}

/// A caller C that holds no `player_quest` row gets exactly no row from
/// `my_player_quest` while A and B hold rows; A's call, the control, still
/// returns A's rows, so C's empty answer is owed to the owner filter and not to
/// an empty view.
///
/// kills: a view that falls back to every row when the caller has none
/// (`if mine.is_empty() { iter().collect() }`, or a full-range read of the
/// `owner_identity` index); a whole-table view; a view that serves the first
/// row of the table to a caller with none of its own.
#[test]
fn my_player_quest_view_serves_a_caller_with_no_quests_nothing_sr3_1() {
    use crate::native_host_tests::VIEW_MY_PLAYER_QUEST;
    let fx = crate::native_host_tests::fixture();
    let t = fx
        .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
        .scannable();
    let a = Identity::from_byte_array([0x41; 32]);
    let b = Identity::from_byte_array([0x42; 32]);
    let c = Identity::from_byte_array([0x43; 32]);
    let a_rows = [quest_001_row(8_001, a, 0), quest_001_row(8_002, a, 1)];
    for row in &a_rows {
        t.seed(row);
    }
    t.seed(&quest_001_row(8_003, b, 3));
    let seen = |who: Identity| {
        quest_row_fields(&fx.call_view::<PlayerQuestRow>(VIEW_MY_PLAYER_QUEST, who))
    };

    assert_eq!(
        seen(a),
        quest_row_fields(&a_rows),
        "control: the view serves A its own rows from this table"
    );
    assert_eq!(
        seen(c),
        Vec::<(u64, Identity, String, u32)>::new(),
        "C holds no quest row, so C receives none of A's or B's"
    );
}

// ===========================================================================
// Native-host behaviour. Replaces the talk / advance_dialogue operator-mutant
// text pins (`*_uses_ne_not_eq`, `*_uses_subtraction_not_addition`,
// `*_uses_gt_not_lt`, ...): the SHIPPED reducers run with a real sender
// against a zone + Manhattan-range matrix. The NPC's dialogue tree id matches
// no shipped tree, so an ADMITTED call stops at `dialogue tree not found` —
// past both checks, before any write.
// ===========================================================================
mod nh_range {
    use crate::native_host_tests::{fixture, Fixture, Handle};
    use crate::schema::{Character, Npc, Player, PlayerConversation};
    use game_core::{ActionState, Direction, NpcInteraction};
    use spacetimedb::Identity;

    const NPC: u64 = 50;
    const ADMITTED: &str = "dialogue tree not found";

    fn me() -> Identity {
        Identity::from_byte_array([0x5A; 32])
    }

    fn character(entity_id: u64, zone_id: u32, tile_x: i32, tile_y: i32) -> Character {
        Character {
            entity_id,
            zone_id,
            tile_x,
            tile_y,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            move_queue: vec![],
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        }
    }

    /// The player stands at (5, 5) in zone 0; the NPC's character is re-seeded
    /// per case. Returns the character handle for the per-case NPC moves.
    fn world(fx: &Fixture) -> Handle<'_, Character, u64> {
        fx.table::<Player>("player", "identity", |r| r.identity)
            .seed(&Player {
                identity: me(),
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
        fx.table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id)
            .seed(&Npc {
                entity_id: NPC,
                npc_id: "nh-range-npc".to_string(),
                zone_id: 0,
                home_x: 5,
                home_y: 5,
                wander_radius: 0,
                dialogue_tree_id: "nh-range-no-such-tree".to_string(),
                interaction: NpcInteraction::Dialogue,
            });
        let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
        chars.seed(&character(1, 0, 5, 5));
        chars
    }

    /// `(label, npc zone, npc x, npc y, in range)` around the player at (5, 5):
    /// the TALK_RANGE = 2 Manhattan boundary on both signs of both axes, the
    /// mixed-axis boundary, one step past each, and the same tile in ANOTHER zone.
    const CASES: [(&str, u32, i32, i32, Option<bool>); 11] = [
        ("same tile", 0, 5, 5, Some(true)),
        ("diagonal 1+1", 0, 6, 6, Some(true)),
        ("+x 2", 0, 7, 5, Some(true)),
        ("-x 2", 0, 3, 5, Some(true)),
        ("-y 2", 0, 5, 3, Some(true)),
        ("+x 3", 0, 8, 5, Some(false)),
        ("-x 3", 0, 2, 5, Some(false)),
        ("+y 3", 0, 5, 8, Some(false)),
        ("1+2", 0, 6, 7, Some(false)),
        ("-1-2", 0, 4, 3, Some(false)),
        ("same tile, other zone", 1, 5, 5, None),
    ];

    /// `talk` admits exactly the in-range, same-zone cases and refuses the rest
    /// with the zone or range error, before any write (no conversation row).
    #[test]
    fn nh_talk_enforces_same_zone_and_manhattan_talk_range() {
        let fx = fixture();
        let chars = world(&fx);
        let convs = fx.table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
            r.owner_identity
        });
        for (label, zone, x, y, in_range) in CASES {
            chars.remove(NPC);
            chars.seed(&character(NPC, zone, x, y));
            let want = match in_range {
                Some(true) => ADMITTED,
                Some(false) => "too far away",
                None => "npc not in same zone",
            };
            assert_eq!(
                fx.run_as(me(), |ctx| super::talk(ctx, NPC)),
                Err(want.to_string()),
                "talk, {label}"
            );
            assert!(convs.rows().is_empty(), "talk, {label}: nothing written");
        }
    }

    /// `owner`'s conversation with the NPC `npc_entity_id`, at the node `start`.
    fn conv_of(owner: Identity, npc_entity_id: u64) -> PlayerConversation {
        PlayerConversation {
            owner_identity: owner,
            npc_entity_id,
            current_node_id: "start".to_string(),
        }
    }

    /// Conversation rows field by field (`PlayerConversation` derives no `PartialEq`).
    fn conv_fields(rows: &[PlayerConversation]) -> Vec<(Identity, u64, String)> {
        rows.iter()
            .map(|r| (r.owner_identity, r.npc_entity_id, r.current_node_id.clone()))
            .collect()
    }

    /// QF6.1: a refused `advance_dialogue` writes NOTHING. It re-checks zone and
    /// range against the NPC's CURRENT tile: in range it proceeds (here to
    /// `dialogue tree not found`, before any write); out of range or zone it
    /// refuses with its own error and the caller's conversation row is left
    /// exactly as it was. The conversation then ends through the explicit
    /// dismissal path: the client answers the refusal with `dismiss_dialogue`,
    /// whose delete is the one that persists.
    ///
    /// REPLACES `nh_advance_dialogue_rechecks_zone_and_range_and_dismisses_on_refusal`,
    /// which asserted the row DELETED on refusal. QF6.1 says the dismissal must
    /// PERSIST, and a delete followed by `Err` never does: in production the `Err`
    /// aborts the transaction, the delete rolls back and the overlay wedges open
    /// (the promoted WALKEDAWAYROLLBACK residual). The old test encoded that lie and
    /// only passed because this native host models no rollback (a reducer that
    /// errors after a write leaves the write in the store). So a refusal may never
    /// half-write, and this host can see it.
    ///
    /// kills: the delete-then-`Err` kept in the walked-away or wrong-zone branch;
    /// any other write on refusal (the row's NPC or node rewritten); commit-then-`Ok`
    /// (the exact `Err` strings are pinned, so a refusal that reports success fails).
    #[test]
    fn nh_advance_dialogue_refusal_keeps_the_conversation_row_qf6_1() {
        let fx = fixture();
        let chars = world(&fx);
        let convs = fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique();
        for (label, zone, x, y, in_range) in CASES {
            chars.remove(NPC);
            chars.seed(&character(NPC, zone, x, y));
            convs.remove(me());
            convs.seed(&conv_of(me(), NPC));
            let want = match in_range {
                Some(true) => ADMITTED,
                Some(false) => "walked too far away",
                None => "no longer in same zone",
            };
            assert_eq!(
                fx.run_as(me(), |ctx| super::advance_dialogue(ctx, 0)),
                Err(want.to_string()),
                "advance_dialogue, {label}"
            );
            assert_eq!(
                conv_fields(&convs.rows()),
                conv_fields(&[conv_of(me(), NPC)]),
                "advance_dialogue, {label}: the conversation row is kept exactly as it was \
                 (a refusal writes nothing; dismiss_dialogue ends the conversation)"
            );
        }
    }

    /// QF6.1: the npc-existence refusals write nothing either, and
    /// `dismiss_dialogue` is the path that ends the conversation. A conversation
    /// whose NPC row is gone is refused `npc not found`; one whose NPC row exists
    /// but whose character row is gone is refused `npc character not found`; each
    /// time the caller's row is kept exactly as it was, and a stranger's
    /// conversation is never touched. Then `dismiss_dialogue` as the caller succeeds
    /// and deletes the caller's row, and only that row.
    ///
    /// kills: the delete-then-`Err` kept in either npc-existence branch (the
    /// caller's row would vanish on this host); a refusal that rewrites or deletes
    /// another player's row; a dismiss that fails, keeps the caller's row, or
    /// deletes every conversation.
    #[test]
    fn nh_advance_dialogue_npc_gone_refusal_then_dismiss_ends_the_conversation_qf6_1() {
        // An entity id with no `npc` row at all.
        const NO_SUCH_NPC: u64 = 999;
        // An `npc` row whose character row is never seeded.
        const GHOST: u64 = 51;
        let fx = fixture();
        let _chars = world(&fx);
        fx.table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id)
            .seed(&Npc {
                entity_id: GHOST,
                npc_id: "nh-range-ghost".to_string(),
                zone_id: 0,
                home_x: 5,
                home_y: 5,
                wander_radius: 0,
                dialogue_tree_id: "nh-range-no-such-tree".to_string(),
                interaction: NpcInteraction::Dialogue,
            });
        let convs = fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique();
        let stranger = Identity::from_byte_array([0x5B; 32]);
        convs.seed(&conv_of(stranger, NPC));
        let of = |who: Identity| {
            let mine: Vec<PlayerConversation> = convs
                .rows()
                .into_iter()
                .filter(|r| r.owner_identity == who)
                .collect();
            conv_fields(&mine)
        };

        for (npc_entity_id, want) in [
            (NO_SUCH_NPC, "npc not found"),
            (GHOST, "npc character not found"),
        ] {
            convs.remove(me());
            convs.seed(&conv_of(me(), npc_entity_id));
            assert_eq!(
                fx.run_as(me(), |ctx| super::advance_dialogue(ctx, 0)),
                Err(want.to_string()),
                "advance_dialogue at npc {npc_entity_id}"
            );
            assert_eq!(
                of(me()),
                conv_fields(&[conv_of(me(), npc_entity_id)]),
                "{want}: the caller's conversation row is kept exactly as it was"
            );
            assert_eq!(
                of(stranger),
                conv_fields(&[conv_of(stranger, NPC)]),
                "{want}: a stranger's conversation is untouched"
            );
            assert_eq!(convs.rows().len(), 2, "{want}: no row added or lost");
        }

        assert_eq!(
            fx.run_as(me(), super::dismiss_dialogue),
            Ok(()),
            "dismiss_dialogue ends the refused conversation"
        );
        assert!(of(me()).is_empty(), "the caller's conversation row is gone");
        assert_eq!(
            conv_fields(&convs.rows()),
            conv_fields(&[conv_of(stranger, NPC)]),
            "only the caller's conversation is removed; the stranger's is byte-for-byte kept"
        );
    }

    // --- talk and the conversation step over the private walk -----------------
    // A caller whose latest slot starts more than `EFFECT_LEAD_MS` after now, or whose
    // intent row holds a pending effect, is moving and is refused "moving"; otherwise
    // range is judged on its private tile (its `character` row with no private walk).
    // The NPC has no intent row. Every call runs at `WALK_T0`; the NPC stands on (5, 5).

    const WALK_T0: i64 = 1_750_000_000_000;
    const MOVING: &str = "moving";
    /// A tile 3 east of the NPC: out of talk range.
    const FAR: (i32, i32) = (8, 5);
    /// The NPC's tile.
    const NEAR: (i32, i32) = (5, 5);

    /// The caller's private walk on `tile` of zone 0 whose latest slot, a step, starts at
    /// `slot_start_ms`.
    fn walk_row(tile: (i32, i32), slot_start_ms: i64) -> crate::schema::MoveIntent {
        crate::schema::MoveIntent {
            entity_id: 1,
            queue: vec![],
            last_input_seq: 4,
            lock_allowance: 0,
            pending_relocation: None,
            held: None,
            held_until_ms: 0,
            pos: Some(game_core::TilePos {
                x: tile.0,
                y: tile.1,
            }),
            zone_id: 0,
            facing: Direction::South,
            action: ActionState::Walking,
            slot_start_ms,
            slot_dur_ms: game_core::STEP_MS,
            prev_kind: Some(game_core::MoveKind::Step(Direction::South)),
            stepped_since_press: false,
            pending_effect: None,
            prev_slot_start_ms: slot_start_ms - game_core::STEP_MS,
            run_open: false,
            event_debt: 0,
            event_debt_at_ms: 0,
        }
    }

    /// [`walk_row`] holding a pending warp for a slot that started 50 ms ago.
    fn walk_warping(tile: (i32, i32)) -> crate::schema::MoveIntent {
        let slot_start_ms = WALK_T0 - 50;
        crate::schema::MoveIntent {
            pending_effect: Some(crate::schema::PendingEffect {
                kind: crate::schema::EffectKind::Warp,
                due_ms: slot_start_ms - game_core::EFFECT_LEAD_MS,
                slot_ms: slot_start_ms,
            }),
            ..walk_row(tile, slot_start_ms)
        }
    }

    /// The world of this module with the NPC on `NEAR`, the caller's character on `public`
    /// and its intent row `walk` (`None`: no intent row).
    fn walk_world(
        fx: &Fixture,
        public: (i32, i32),
        walk: Option<crate::schema::MoveIntent>,
    ) -> Handle<'_, crate::schema::MoveIntent, u64> {
        let chars = world(fx);
        chars.remove(1);
        chars.seed(&character(1, 0, public.0, public.1));
        chars.seed(&character(NPC, 0, NEAR.0, NEAR.1));
        let intents = fx
            .table_keyed::<crate::schema::MoveIntent, u64>("move_intent", "entity_id", |r| {
                r.entity_id
            })
            .unique();
        if let Some(row) = walk {
            intents.seed(&row);
        }
        intents
    }

    fn walk_at() -> spacetimedb::Timestamp {
        spacetimedb::Timestamp::from_micros_since_unix_epoch(WALK_T0 * 1000)
    }

    /// `talk(NPC)` by the caller in [`walk_world`]. A refusal opens no conversation and
    /// writes no intent row.
    fn walk_talk(
        public: (i32, i32),
        walk: Option<crate::schema::MoveIntent>,
    ) -> Result<(), String> {
        use spacetimedb::sats::bsatn::to_vec;
        let fx = fixture();
        let intents = walk_world(&fx, public, walk);
        let convs = fx.table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
            r.owner_identity
        });
        let walks_before = to_vec(&intents.rows()).unwrap();
        let got = fx.run_as_at(me(), walk_at(), |ctx| super::talk(ctx, NPC));
        assert!(convs.rows().is_empty(), "talk: no conversation written");
        assert_eq!(
            to_vec(&intents.rows()).unwrap(),
            walks_before,
            "talk writes no intent row"
        );
        got
    }

    /// `advance_dialogue(0)` by the caller in [`walk_world`] with its conversation with the NPC
    /// open. A refusal keeps the conversation row exactly as it was.
    fn walk_advance(
        public: (i32, i32),
        walk: Option<crate::schema::MoveIntent>,
    ) -> Result<(), String> {
        let fx = fixture();
        let _intents = walk_world(&fx, public, walk);
        let convs = fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique();
        convs.seed(&conv_of(me(), NPC));
        let got = fx.run_as_at(me(), walk_at(), |ctx| super::advance_dialogue(ctx, 0));
        assert_eq!(
            conv_fields(&convs.rows()),
            conv_fields(&[conv_of(me(), NPC)]),
            "advance_dialogue: the conversation row is kept"
        );
        got
    }

    /// The caller's latest slot starting 1 ms past the effect lead refuses talk and the
    /// conversation step "moving".
    #[test]
    fn talk_and_the_step_by_a_caller_whose_slot_starts_past_the_effect_lead_are_refused_moving_wr261204_x16(
    ) {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let late = WALK_T0 + game_core::EFFECT_LEAD_MS + 1;
        let moving = Err(MOVING.to_string());
        assert_eq!(walk_talk(NEAR, Some(walk_row(NEAR, late))), moving, "talk");
        assert_eq!(
            walk_advance(NEAR, Some(walk_row(NEAR, late))),
            moving,
            "advance_dialogue"
        );
    }

    /// A slot starting exactly at the effect lead is not moving: both calls pass the range
    /// check (and stop at the missing dialogue tree).
    #[test]
    fn talk_and_the_step_with_a_slot_exactly_at_the_effect_lead_are_not_refused_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let edge = WALK_T0 + game_core::EFFECT_LEAD_MS;
        let admitted = Err(ADMITTED.to_string());
        assert_eq!(
            walk_talk(NEAR, Some(walk_row(NEAR, edge))),
            admitted,
            "talk"
        );
        assert_eq!(
            walk_advance(NEAR, Some(walk_row(NEAR, edge))),
            admitted,
            "advance_dialogue"
        );
    }

    /// A pending effect on the caller's intent row, its slot already started, refuses talk and
    /// the conversation step "moving".
    #[test]
    fn talk_and_the_step_with_a_pending_effect_are_refused_moving_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let moving = Err(MOVING.to_string());
        assert_eq!(walk_talk(NEAR, Some(walk_warping(NEAR))), moving, "talk");
        assert_eq!(
            walk_advance(NEAR, Some(walk_warping(NEAR))),
            moving,
            "advance_dialogue"
        );
    }

    /// The slot started, the `character` row beside the NPC and the private tile 3 away: talk
    /// and the conversation step get their out-of-range refusals.
    #[test]
    fn talk_and_the_step_are_refused_out_of_range_on_a_far_private_tile_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let started = WALK_T0 - 100;
        assert_eq!(
            walk_talk(NEAR, Some(walk_row(FAR, started))),
            Err("too far away".to_string()),
            "talk"
        );
        assert_eq!(
            walk_advance(NEAR, Some(walk_row(FAR, started))),
            Err("walked too far away".to_string()),
            "advance_dialogue"
        );
    }

    /// The slot started, the `character` row 3 away and the private tile on the NPC's: talk and
    /// the conversation step pass the range check.
    #[test]
    fn talk_and_the_step_pass_on_a_near_private_tile_whatever_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let started = WALK_T0 - 100;
        let admitted = Err(ADMITTED.to_string());
        assert_eq!(
            walk_talk(FAR, Some(walk_row(NEAR, started))),
            admitted,
            "talk"
        );
        assert_eq!(
            walk_advance(FAR, Some(walk_row(NEAR, started))),
            admitted,
            "advance_dialogue"
        );
    }

    /// With the tick mode pinned, a slot past the effect lead is not moving and range is the
    /// `character` row's: a far private tile passes, a far `character` row is refused.
    #[test]
    fn under_the_tick_mode_talk_and_the_step_are_judged_on_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let late = WALK_T0 + game_core::EFFECT_LEAD_MS + 1;
        let admitted = Err(ADMITTED.to_string());
        assert_eq!(
            walk_talk(NEAR, Some(walk_row(FAR, late))),
            admitted,
            "talk, near row"
        );
        assert_eq!(
            walk_advance(NEAR, Some(walk_row(FAR, late))),
            admitted,
            "advance_dialogue, near row"
        );
        assert_eq!(
            walk_talk(FAR, Some(walk_row(NEAR, late))),
            Err("too far away".to_string()),
            "talk, far row"
        );
        assert_eq!(
            walk_advance(FAR, Some(walk_row(NEAR, late))),
            Err("walked too far away".to_string()),
            "advance_dialogue, far row"
        );
    }

    /// A caller with no intent row is never moving and is judged on its `character` row.
    #[test]
    fn talk_and_the_step_with_no_intent_row_are_judged_on_the_character_row_wr261204_x16() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let admitted = Err(ADMITTED.to_string());
        assert_eq!(walk_talk(NEAR, None), admitted, "talk, near");
        assert_eq!(walk_advance(NEAR, None), admitted, "advance_dialogue, near");
        assert_eq!(
            walk_talk(FAR, None),
            Err("too far away".to_string()),
            "talk, far"
        );
        assert_eq!(
            walk_advance(FAR, None),
            Err("walked too far away".to_string()),
            "advance_dialogue, far"
        );
    }
}

// ===========================================================================
// Native-host dialogue security. Replaces function-body needles
// (`apply_choice(`, `player_conversation()`, `owner_identity().find(`) with the
// observable refusals, and the view-scope pin with the SHIPPED `my_conversation`
// view served through the runtime's own view entry point.
// ===========================================================================
mod nh_dialogue_security {
    use crate::native_host_tests::{fixture, Fixture, Handle, VIEW_MY_CONVERSATION};
    use crate::schema::{
        Character, Npc, Player, PlayerConversation, PlayerDialogueStateRow, PlayerQuestRow,
    };
    use game_core::{ActionState, Direction, NpcInteraction};
    use spacetimedb::Identity;

    const NPC: u64 = 60;
    /// The shipped one-node tree: `greeting` has exactly ONE choice (index 0,
    /// StartQuest("quest_001"), ends the conversation).
    const TREE: &str = "elder_oak_talk";

    fn a() -> Identity {
        Identity::from_byte_array([0x6A; 32])
    }
    fn b() -> Identity {
        Identity::from_byte_array([0x6B; 32])
    }
    fn c() -> Identity {
        Identity::from_byte_array([0x6C; 32])
    }

    fn conv(owner: Identity, node: &str) -> PlayerConversation {
        PlayerConversation {
            owner_identity: owner,
            npc_entity_id: NPC,
            current_node_id: node.to_string(),
        }
    }

    fn bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
        spacetimedb::sats::bsatn::to_vec(row).expect("rows encode")
    }

    struct World<'a> {
        convs: Handle<'a, PlayerConversation>,
        states: Handle<'a, PlayerDialogueStateRow>,
        quests: Handle<'a, PlayerQuestRow>,
    }

    /// A and B are joined and stand next to the NPC (zone 0) whose dialogue tree is
    /// the shipped `elder_oak_talk`.
    fn world(fx: &Fixture) -> World<'_> {
        let players = fx.table::<Player>("player", "identity", |r| r.identity);
        let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
        for (i, who) in [a(), b()].into_iter().enumerate() {
            let entity_id = i as u64 + 1;
            players.seed(&Player {
                identity: who,
                entity_id,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            chars.seed(&Character {
                entity_id,
                zone_id: 0,
                tile_x: 5,
                tile_y: 5,
                facing: Direction::South,
                action: ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                move_queue: vec![],
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            });
        }
        chars.seed(&Character {
            entity_id: NPC,
            zone_id: 0,
            tile_x: 6,
            tile_y: 5,
            facing: Direction::South,
            action: ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            move_queue: vec![],
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
        fx.table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id)
            .seed(&Npc {
                entity_id: NPC,
                npc_id: "nh-dialogue-npc".to_string(),
                zone_id: 0,
                home_x: 6,
                home_y: 5,
                wander_radius: 0,
                dialogue_tree_id: TREE.to_string(),
                interaction: NpcInteraction::Dialogue,
            });
        World {
            convs: fx
                .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                    r.owner_identity
                })
                .writable()
                .scannable()
                .unique(),
            states: fx
                .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
                    r.owner_identity
                })
                .writable()
                .unique(),
            quests: fx
                .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
                .writable()
                .auto_inc(|r| r.pq_id, |r, id| r.pq_id = id),
        }
    }

    /// C1: the server re-checks the chosen index against the node. An index the
    /// node does not offer is refused before ANY write — no dialogue state, no
    /// quest, the conversation untouched — while the offered index 0 (positive
    /// control, same world) starts the quest and ends the conversation.
    /// (The choice-CONDITION half of apply_choice is game-core's
    /// `apply_choice_unavailable_choice_error`; no shipped tree carries a
    /// conditional choice to drive it through the reducer.)
    /// kills: apply_choice skipped / its Err swallowed, the choice indexed without
    /// a bounds check, effects written before the gate.
    #[test]
    fn nh_advance_dialogue_refuses_a_choice_the_node_does_not_offer() {
        let fx = fixture();
        let w = world(&fx);
        w.convs.seed(&conv(a(), "greeting"));
        for idx in [1u32, 7, u32::MAX] {
            let got = fx.run_as(a(), |ctx| super::advance_dialogue(ctx, idx));
            assert!(got.is_err(), "choice {idx} must be refused, got {got:?}");
            assert!(
                w.states.rows().is_empty(),
                "choice {idx}: no dialogue state written"
            );
            assert!(w.quests.rows().is_empty(), "choice {idx}: no quest started");
            assert_eq!(
                w.convs.rows().iter().map(bytes).collect::<Vec<_>>(),
                vec![bytes(&conv(a(), "greeting"))],
                "choice {idx}: the conversation is untouched"
            );
        }
        let got = fx.run_as(a(), |ctx| super::advance_dialogue(ctx, 0));
        assert_eq!(got, Ok(()), "control: the offered choice 0 is admitted");
        assert_eq!(
            w.quests
                .rows()
                .iter()
                .map(|q| (q.owner_identity, q.quest_id.clone()))
                .collect::<Vec<_>>(),
            vec![(a(), "quest_001".to_string())],
            "control: choice 0 starts quest_001 for the caller"
        );
        assert!(
            w.convs.rows().is_empty(),
            "control: the one-node tree ends the conversation"
        );
    }

    /// The StartQuest choice against each prior dialogue state (choice 0 of the
    /// shipped tree starts quest_001):
    /// - no prior state: quest_001 starts and a dialogue-state row is written;
    /// - an unrelated quest already active: quest_001 still starts;
    /// - quest_001 already active: no duplicate row;
    /// - quest_001 already DONE (flags `f1`): nothing starts, and the stored
    ///   flags / done list survive the write-back.
    ///
    /// kills: the dialogue-state load returning a default (done list and flags
    /// lost); the write-back dropped; the already-active match inverted; the
    /// not-active-and-not-done test widened to `||`.
    #[test]
    fn nh_advance_dialogue_start_quest_respects_the_stored_dialogue_state() {
        let quests_of = |w: &World<'_>| -> Vec<String> {
            let mut q: Vec<String> = w
                .quests
                .rows()
                .iter()
                .filter(|r| r.owner_identity == a())
                .map(|r| r.quest_id.clone())
                .collect();
            q.sort();
            q
        };
        type Setup = fn(&World<'_>);
        let cases: [(&str, Setup, Vec<&str>); 3] = [
            ("no prior state", |_| {}, vec!["quest_001"]),
            (
                "unrelated quest active",
                |w| {
                    w.quests.seed(&PlayerQuestRow {
                        pq_id: 900,
                        owner_identity: a(),
                        quest_id: "quest_other".to_string(),
                        step_index: 0,
                    })
                },
                vec!["quest_001", "quest_other"],
            ),
            (
                "quest_001 already active",
                |w| {
                    w.quests.seed(&PlayerQuestRow {
                        pq_id: 901,
                        owner_identity: a(),
                        quest_id: "quest_001".to_string(),
                        step_index: 0,
                    })
                },
                vec!["quest_001"],
            ),
        ];
        for (label, setup, want) in cases {
            let fx = fixture();
            let w = world(&fx);
            w.convs.seed(&conv(a(), "greeting"));
            setup(&w);
            assert_eq!(
                fx.run_as(a(), |ctx| super::advance_dialogue(ctx, 0)),
                Ok(()),
                "{label}"
            );
            assert_eq!(quests_of(&w), want, "{label}");
            assert_eq!(
                w.states
                    .rows()
                    .iter()
                    .map(|r| r.owner_identity)
                    .collect::<Vec<_>>(),
                vec![a()],
                "{label}: the caller's dialogue state is written back"
            );
        }

        let fx = fixture();
        let w = world(&fx);
        w.convs.seed(&conv(a(), "greeting"));
        let done = PlayerDialogueStateRow {
            owner_identity: a(),
            flags: vec!["f1".to_string()],
            done_quests: vec!["quest_001".to_string()],
        };
        w.states.seed(&done);
        assert_eq!(
            fx.run_as(a(), |ctx| super::advance_dialogue(ctx, 0)),
            Ok(())
        );
        assert!(quests_of(&w).is_empty(), "a done quest never restarts");
        assert_eq!(
            w.states.rows().iter().map(bytes).collect::<Vec<_>>(),
            vec![bytes(&done)],
            "stored flags and done list survive the write-back"
        );
    }

    /// C8/C9: the conversation lookup is keyed on the SENDER. A caller with no
    /// conversation of their own is refused even while another player holds one
    /// with the same NPC, and that player's row is left exactly as it was.
    /// kills: a lookup that takes any/the first conversation row, or keys on the
    /// NPC instead of ctx.sender().
    #[test]
    fn nh_advance_dialogue_never_advances_another_players_conversation() {
        let fx = fixture();
        let w = world(&fx);
        w.convs.seed(&conv(b(), "greeting"));
        assert_eq!(
            fx.run_as(a(), |ctx| super::advance_dialogue(ctx, 0)),
            Err("no active conversation".to_string()),
            "A has no conversation of their own"
        );
        assert_eq!(
            w.convs.rows().iter().map(bytes).collect::<Vec<_>>(),
            vec![bytes(&conv(b(), "greeting"))],
            "B's conversation is untouched"
        );
        assert!(w.quests.rows().is_empty(), "nothing started for anyone");
        assert!(w.states.rows().is_empty(), "no dialogue state for anyone");
    }

    /// `my_conversation` (the only client read path onto the private
    /// `player_conversation`) serves each sender exactly their own row.
    /// kills: a view that scans the table, keys on anything but ctx.sender(), or
    /// returns a fixed/first row.
    #[test]
    fn nh_my_conversation_view_returns_only_the_senders_row() {
        let fx = fixture();
        let w = world(&fx);
        w.convs.seed(&conv(a(), "greeting"));
        w.convs.seed(&conv(b(), "elsewhere"));
        for (who, node) in [(a(), "greeting"), (b(), "elsewhere")] {
            let seen: Vec<PlayerConversation> = fx.call_view(VIEW_MY_CONVERSATION, who);
            assert_eq!(
                seen.iter().map(bytes).collect::<Vec<_>>(),
                vec![bytes(&conv(who, node))],
                "each sender sees exactly their own conversation"
            );
        }
        let stranger: Vec<PlayerConversation> = fx.call_view(VIEW_MY_CONVERSATION, c());
        assert!(
            stranger.is_empty(),
            "a sender with no conversation sees no row"
        );
    }
}

// ===========================================================================
// ctl-16 (CTL16.1, CTL16.2, CTL16.4): no talking or advancing a dialogue during an
// Ongoing battle. The SHIPPED reducers run as a caller in an Ongoing battle in
// either role (wild and PvP side A, PvP side B, practice) against the shipped
// `elder_oak_talk` tree and `quest_001`: talk and advance_dialogue must refuse with
// the store byte-identical, while dismiss_dialogue still succeeds. Every case and
// every control (no battle row, the caller's finished battles, a stranger's Ongoing
// battle) gets a fresh fixture, because the host has no rollback.
// ===========================================================================
mod ctl16_battle_guard {
    use crate::native_host_tests::{fixture, Fixture, Handle};
    use crate::schema::{
        Battle, Character, Inventory, Npc, Player, PlayerConversation, PlayerDialogueStateRow,
        PlayerQuestRow, PlayerWallet,
    };
    use game_core::{ActionState, BattleOutcome, Direction, NpcInteraction};
    use spacetimedb::Identity;

    const ME: Identity = Identity::from_byte_array([0xC1; 32]);
    const OTHER: Identity = Identity::from_byte_array([0xC2; 32]);
    const THIRD: Identity = Identity::from_byte_array([0xC3; 32]);
    const WILD: Identity = crate::WILD_IDENTITY;
    /// The elder's entity id.
    const NPC: u64 = 70;
    /// The NPC of the caller's older conversation (it needs no row of its own).
    const ELSEWHERE: u64 = 71;
    const ELDER: &str = "elder_oak";
    const TREE: &str = "elder_oak_talk";
    const QUEST: &str = "quest_001";
    /// Stored by the elder's `greeting` node on entry.
    const FLAG: &str = "met_elder_oak";
    const TALK_REFUSED: &str = "cannot talk during an ongoing battle";
    const ADVANCE_REFUSED: &str = "cannot advance dialogue during an ongoing battle";

    /// The caller in an Ongoing battle, in either role: (label, side A, side B).
    const ONGOING: [(&str, Identity, Identity); 4] = [
        ("wild, side A", ME, WILD),
        ("PvP, side A", ME, OTHER),
        ("PvP, side B", OTHER, ME),
        ("practice", ME, ME),
    ];

    /// One battle row: (side A, side B, outcome).
    type Spec = (Identity, Identity, BattleOutcome);

    /// Production keeps each player's latest finished battle, so a caller can hold a
    /// finished row next to an Ongoing one: (label, row seeded first, row seeded second).
    const TWO_ROWS: [(&str, Spec, Spec); 2] = [
        (
            "finished A, then Ongoing A",
            (ME, OTHER, BattleOutcome::SideAWins),
            (ME, WILD, BattleOutcome::Ongoing),
        ),
        (
            "Ongoing B, then finished B",
            (THIRD, ME, BattleOutcome::Ongoing),
            (OTHER, ME, BattleOutcome::Fled),
        ),
    ];

    /// talk's sub-cases: (npc entity id, seed the older conversation first, label).
    const TALK_CASES: [(u64, bool, &str); 4] = [
        (NPC, true, "elder, older conversation"),
        (NPC, false, "elder, no conversation"),
        (404, true, "no such npc, older conversation"),
        (404, false, "no such npc, no conversation"),
    ];

    /// Battles that leave the caller free: their own finished battle (every terminal
    /// outcome, on side A and on side B) and a stranger's Ongoing battle.
    const ADMITTED: [(&str, Identity, Identity, BattleOutcome); 8] = [
        ("A/SideAWins", ME, OTHER, BattleOutcome::SideAWins),
        ("A/SideBWins", ME, OTHER, BattleOutcome::SideBWins),
        ("A/Fled", ME, OTHER, BattleOutcome::Fled),
        ("B/SideAWins", OTHER, ME, BattleOutcome::SideAWins),
        ("B/SideBWins", OTHER, ME, BattleOutcome::SideBWins),
        ("B/Fled", OTHER, ME, BattleOutcome::Fled),
        ("stranger/wild", OTHER, WILD, BattleOutcome::Ongoing),
        ("stranger/PvP", OTHER, THIRD, BattleOutcome::Ongoing),
    ];

    fn empty_side() -> game_core::BattleSide {
        game_core::BattleSide {
            active: 0,
            team: vec![],
        }
    }

    /// A battle row in `outcome`, `player` on side A and `opponent` on side B.
    fn battle(
        battle_id: u64,
        player: Identity,
        opponent: Identity,
        outcome: BattleOutcome,
    ) -> Battle {
        Battle {
            battle_id,
            player_identity: player,
            opponent_identity: opponent,
            state: game_core::BattleState {
                side_a: empty_side(),
                side_b: empty_side(),
                outcome,
                turn_number: 1,
                weather: None,
            },
            party_monster_ids: vec![],
            opponent_monster_ids: vec![],
            created_at_ms: 0,
        }
    }

    /// Every refused world, as the battle rows to seed in order: each `ONGOING` battle
    /// alone, then each `TWO_ROWS` pair (distinct battle ids).
    fn refused_worlds() -> Vec<(&'static str, Vec<Battle>)> {
        let mut out = Vec::new();
        for (label, a, b) in ONGOING {
            out.push((label, vec![battle(1, a, b, BattleOutcome::Ongoing)]));
        }
        for (label, (a1, b1, o1), (a2, b2, o2)) in TWO_ROWS {
            let rows = vec![battle(1, a1, b1, o1), battle(2, a2, b2, o2)];
            out.push((label, rows));
        }
        out
    }

    /// Every admitted world: no battle row at all, then each `ADMITTED` battle.
    fn controls() -> Vec<(&'static str, Vec<Battle>)> {
        let mut out = vec![("no battle row", vec![])];
        for (label, a, b, outcome) in ADMITTED {
            out.push((label, vec![battle(1, a, b, outcome)]));
        }
        out
    }

    fn conv(owner: Identity, npc_entity_id: u64, node: &str) -> PlayerConversation {
        PlayerConversation {
            owner_identity: owner,
            npc_entity_id,
            current_node_id: node.to_string(),
        }
    }

    fn wallet(balance: u64) -> PlayerWallet {
        PlayerWallet {
            owner_identity: ME,
            balance,
        }
    }

    fn bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
        spacetimedb::sats::bsatn::to_vec(row).expect("rows encode")
    }

    /// quest_001's content-authored currency reward, read from the cache the shipped
    /// code reads. Also checks the fixture's premise: one Talk step, at the elder.
    fn quest_001_reward() -> u64 {
        let defs = crate::content_cache::cached_quest_defs().expect("quest RON parses");
        let def = defs.iter().find(|d| d.id == QUEST).expect("shipped");
        let talk = game_core::StepTrigger::Talk {
            npc_id: ELDER.to_string(),
        };
        let triggers: Vec<_> = def.steps.iter().map(|s| &s.trigger).collect();
        assert_eq!(
            triggers,
            [&talk],
            "fixture: quest_001 is one Talk step at the elder"
        );
        assert!(def.reward.currency > 0, "fixture: paid");
        def.reward.currency
    }

    /// The tables these tests seed or compare.
    struct World<'a> {
        npcs: Handle<'a, Npc, u64>,
        battles: Handle<'a, Battle>,
        convs: Handle<'a, PlayerConversation>,
        states: Handle<'a, PlayerDialogueStateRow>,
        quests: Handle<'a, PlayerQuestRow>,
        wallets: Handle<'a, PlayerWallet>,
        stacks: Handle<'a, Inventory>,
    }

    /// The caller is joined at (5, 5) in zone 0, next to the elder at (6, 5) whose
    /// tree is the shipped `elder_oak_talk`. The battle table is registered under
    /// BOTH participant indexes (one row store: seed a battle once, through
    /// `battles`), and every table the admitted paths write is writable.
    fn world(fx: &Fixture) -> World<'_> {
        fx.table::<Player>("player", "identity", |r| r.identity)
            .seed(&Player {
                identity: ME,
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
        let chars = fx.table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id);
        for (entity_id, tile_x) in [(1, 5), (NPC, 6)] {
            chars.seed(&Character {
                entity_id,
                zone_id: 0,
                tile_x,
                tile_y: 5,
                facing: Direction::South,
                action: ActionState::Idle,
                move_started_at_ms: 0,
                sprite_id: 0,
                move_queue: vec![],
                acked_seq: 0,
                written_at_ms: 0,
                held: false,
                encounter_hint: None,
            });
        }
        let npcs = fx.table_keyed::<Npc, u64>("npc", "entity_id", |r| r.entity_id);
        npcs.seed(&Npc {
            entity_id: NPC,
            npc_id: ELDER.to_string(),
            zone_id: 0,
            home_x: 6,
            home_y: 5,
            wander_radius: 0,
            dialogue_tree_id: TREE.to_string(),
            interaction: NpcInteraction::Dialogue,
        });
        let battles = fx.table::<Battle>("battle", "player_identity", |r| r.player_identity);
        let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
        let _ = fx
            .table_keyed::<PlayerQuestRow, u64>("player_quest", "pq_id", |r| r.pq_id)
            .unique();
        let _ = fx
            .table_keyed::<Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .unique();
        World {
            npcs,
            battles,
            convs: fx
                .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                    r.owner_identity
                })
                .writable()
                .unique(),
            states: fx
                .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
                    r.owner_identity
                })
                .writable()
                .unique(),
            quests: fx
                .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
                .writable()
                .auto_inc(|r| r.pq_id, |r, id| r.pq_id = id),
            wallets: fx
                .table::<PlayerWallet>("player_wallet", "owner_identity", |r| r.owner_identity)
                .writable()
                .unique(),
            stacks: fx
                .table::<Inventory>("inventory", "owner_identity", |r| r.owner_identity)
                .writable()
                .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id),
        }
    }

    impl World<'_> {
        /// Every table the three reducers could write, as BSATN.
        fn snapshot(&self) -> [Vec<u8>; 5] {
            [
                bytes(&self.convs.rows()),
                bytes(&self.states.rows()),
                bytes(&self.quests.rows()),
                bytes(&self.wallets.rows()),
                bytes(&self.stacks.rows()),
            ]
        }
        fn conv_rows(&self) -> Vec<Vec<u8>> {
            self.convs.rows().iter().map(bytes).collect()
        }
        fn wallet_rows(&self) -> Vec<Vec<u8>> {
            self.wallets.rows().iter().map(bytes).collect()
        }
        /// Seeds `rows` in order, through the one `battles` handle.
        fn seed_battles(&self, rows: &[Battle]) {
            for row in rows {
                self.battles.seed(row);
            }
        }
        /// The caller's older conversation, with another NPC at another node.
        fn seed_older_conversation(&self) {
            self.convs.seed(&conv(ME, ELSEWHERE, "elsewhere"));
        }
    }

    /// `world` plus what makes an admitted talk visible: the caller holds quest_001
    /// (completed by talking to the elder) and a wallet of 7.
    fn talk_world(fx: &Fixture) -> World<'_> {
        let w = world(fx);
        w.quests.seed(&PlayerQuestRow {
            pq_id: 900,
            owner_identity: ME,
            quest_id: QUEST.to_string(),
            step_index: 0,
        });
        w.wallets.seed(&wallet(7));
        w
    }

    /// `world` plus the caller's conversation at the elder's `greeting`, whose choice 0
    /// is `StartQuest("quest_001")` and ends the conversation.
    fn advance_world(fx: &Fixture) -> World<'_> {
        let w = world(fx);
        w.convs.seed(&conv(ME, NPC, "greeting"));
        w
    }

    /// CTL16.1: a caller in an Ongoing battle, in any role, is refused `talk` with the
    /// exact message and nothing is written: no conversation is created (none held) or
    /// replaced (an older one held), no flag is stored, quest_001 is not completed and
    /// the wallet is not paid. The same refusal when the NPC does not exist: the guard
    /// precedes the NPC reads.
    /// kills: no guard in talk; a check of one role, or of one row per role, only; a
    /// guard keyed on an existing conversation; the guard after a write or the NPC
    /// lookup.
    #[test]
    fn ctl16_1_talk_refused_in_ongoing_battle_either_role_store_unchanged() {
        for (label, rows) in refused_worlds() {
            for (npc, older, case) in TALK_CASES {
                let fx = fixture();
                let w = talk_world(&fx);
                if older {
                    w.seed_older_conversation();
                }
                w.seed_battles(&rows);
                let before = w.snapshot();
                assert_eq!(
                    fx.run_as(ME, |ctx| super::talk(ctx, npc)),
                    Err(TALK_REFUSED.to_string()),
                    "{label}, {case}"
                );
                assert_eq!(w.snapshot(), before, "{label}, {case}: unchanged");
            }
        }
    }

    /// CTL16.1 controls: with no battle row, only the caller's finished battles, or a
    /// stranger's Ongoing battle, talk is admitted and its effects are visible. The
    /// caller's conversation (created, or the older one replaced) is at the elder's
    /// greeting, the flag is stored, quest_001 is done and its row gone, and the wallet
    /// gains exactly the content reward. This makes the refusal's "unchanged"
    /// non-vacuous.
    /// kills: a guard ignoring the outcome; a table-wide "any Ongoing battle" check; a
    /// guard that refuses everything.
    #[test]
    fn ctl16_1_talk_admitted_without_an_ongoing_battle_of_the_callers() {
        let reward = quest_001_reward();
        for (label, rows) in controls() {
            for (older, case) in [(true, "replaced"), (false, "created")] {
                let fx = fixture();
                let w = talk_world(&fx);
                if older {
                    w.seed_older_conversation();
                }
                w.seed_battles(&rows);
                assert_eq!(
                    fx.run_as(ME, |ctx| super::talk(ctx, NPC)),
                    Ok(()),
                    "{label}, {case}: talk admitted"
                );
                assert_eq!(
                    w.conv_rows(),
                    vec![bytes(&conv(ME, NPC, "greeting"))],
                    "{label}, {case}: the caller's conversation is at the elder's greeting"
                );
                let states = w.states.rows();
                assert_eq!(states.len(), 1, "{label}, {case}: one state");
                assert!(
                    states[0].flags.contains(&FLAG.to_string()),
                    "{label}, {case}: the greeting's flag is stored"
                );
                assert_eq!(
                    states[0].done_quests,
                    [QUEST],
                    "{label}, {case}: quest_001 is done"
                );
                assert!(
                    w.quests.rows().is_empty(),
                    "{label}, {case}: quest_001's row is gone"
                );
                assert_eq!(
                    w.wallet_rows(),
                    vec![bytes(&wallet(7 + reward))],
                    "{label}, {case}: credited exactly the content reward"
                );
            }
        }
    }

    /// CTL16.2: a caller in an Ongoing battle, in any role, is refused
    /// `advance_dialogue` with the exact message before choice 0's StartQuest applies:
    /// no quest row, no dialogue state, the conversation kept. The same when the
    /// conversation's NPC row is gone: that branch refuses with another error (and,
    /// since qf-6, writes nothing either); the guard precedes it.
    /// kills: no guard in advance_dialogue; a check of one role, or of one row per
    /// role, only; the guard after the NPC / zone / range re-checks or the effects.
    #[test]
    fn ctl16_2_advance_dialogue_refused_in_ongoing_battle_either_role_store_unchanged() {
        for (label, rows) in refused_worlds() {
            for (npc_row, case) in [(true, "npc present"), (false, "npc row absent")] {
                let fx = fixture();
                let w = advance_world(&fx);
                w.seed_battles(&rows);
                if !npc_row {
                    assert_eq!(w.npcs.remove(NPC), 1, "fixture: npc row removed");
                }
                let before = w.snapshot();
                assert_eq!(
                    fx.run_as(ME, |ctx| super::advance_dialogue(ctx, 0)),
                    Err(ADVANCE_REFUSED.to_string()),
                    "{label}, {case}"
                );
                assert_eq!(w.snapshot(), before, "{label}, {case}: unchanged");
            }
        }
    }

    /// CTL16.2 controls: with no battle row, only the caller's finished battles, or a
    /// stranger's Ongoing battle, choice 0 applies: quest_001 starts for the caller
    /// and the one-node tree ends the conversation.
    /// kills: a guard ignoring the outcome; a table-wide check; refuse-everything.
    #[test]
    fn ctl16_2_advance_dialogue_admitted_without_an_ongoing_battle_of_the_callers() {
        for (label, rows) in controls() {
            let fx = fixture();
            let w = advance_world(&fx);
            w.seed_battles(&rows);
            assert_eq!(
                fx.run_as(ME, |ctx| super::advance_dialogue(ctx, 0)),
                Ok(()),
                "{label}: advance admitted"
            );
            let quests = w.quests.rows();
            assert_eq!(quests.len(), 1, "{label}: one quest started");
            assert_eq!(quests[0].owner_identity, ME, "{label}: caller's");
            assert_eq!(quests[0].quest_id, QUEST, "{label}: quest_001");
            assert!(w.convs.rows().is_empty(), "{label}: ended");
        }
    }

    /// CTL16.4: dismiss_dialogue stays available in every refused world (Start can pop
    /// a dialogue suspended under a battle): Ok, the caller's conversation is gone and
    /// a stranger's conversation is byte-identical.
    /// kills: the battle guard copied into dismiss_dialogue; a dismiss that deletes
    /// every conversation.
    #[test]
    fn ctl16_4_dismiss_dialogue_succeeds_during_an_ongoing_battle() {
        for (label, rows) in refused_worlds() {
            let fx = fixture();
            let w = advance_world(&fx);
            w.convs.seed(&conv(THIRD, NPC, "greeting"));
            w.seed_battles(&rows);
            assert_eq!(
                fx.run_as(ME, super::dismiss_dialogue),
                Ok(()),
                "{label}: dismiss admitted"
            );
            assert_eq!(
                w.conv_rows(),
                vec![bytes(&conv(THIRD, NPC, "greeting"))],
                "{label}: only the caller's conversation is removed"
            );
        }
    }

    /// The starter marker survives the dialogue write path: a caller whose row
    /// holds `sys:starter_claimed` talks to the elder (the greeting stores
    /// `met_elder_oak`) and takes choice 0 (StartQuest). Afterwards the caller has
    /// one dialogue row holding both flags.
    ///
    /// kills: a dialogue-state write that rebuilds the flags from content-visible
    /// state only (the marker is lost, and the next join grants a second starter).
    #[test]
    fn the_starter_marker_survives_talk_and_advance_dialogue() {
        let fx = fixture();
        let w = world(&fx);
        let marker = "sys:starter_claimed".to_string();
        w.states.seed(&PlayerDialogueStateRow {
            owner_identity: ME,
            flags: vec![marker.clone()],
            done_quests: vec![],
        });
        assert_eq!(fx.run_as(ME, |ctx| super::talk(ctx, NPC)), Ok(()), "talk");
        assert_eq!(
            fx.run_as(ME, |ctx| super::advance_dialogue(ctx, 0)),
            Ok(()),
            "advance_dialogue"
        );
        let states = w.states.rows();
        assert_eq!(states.len(), 1, "one dialogue row");
        assert_eq!(states[0].owner_identity, ME);
        let mut flags = states[0].flags.clone();
        flags.sort();
        assert_eq!(
            flags,
            vec![FLAG.to_string(), marker],
            "the greeting's flag joins the marker; the marker stays"
        );
        assert_eq!(w.quests.rows().len(), 1, "choice 0 started quest_001");
    }
}

// ===========================================================================
// Rewards are refused, never clamped. A quest-completion reward or a dialogue
// `GrantItem` that would push a stack past `MAX_ITEM_STACK` or the balance past
// `MAX_BALANCE` refuses the whole call before any write: the quest stays active,
// the dialogue does not advance, and no stack, wallet, quest, dialogue-state or
// conversation row changes. The check covers the whole reward of the call. The
// host has no rollback, so every refusal is asserted as a byte snapshot of the
// five tables plus a zero write count on each of them.
// ===========================================================================

use crate::native_host_tests::{Fixture as RwFixture, Handle as RwHandle};

const RW_ME: Identity = Identity::from_byte_array([0x7A; 32]);
const RW_OTHER: Identity = Identity::from_byte_array([0x7B; 32]);
/// The caller's character entity id.
const RW_ME_ENTITY: u64 = 1;
/// The NPC's entity id.
const RW_NPC: u64 = 80;
/// The `npc_id` every test quest's Talk step names.
const RW_NPC_ID: &str = "rw_npc";
const RW_ITEM: u32 = 600;
const RW_OTHER_ITEM: u32 = 601;
const RW_CAP: u32 = game_core::MAX_ITEM_STACK;
const RW_MAX_BALANCE: u64 = game_core::currency::MAX_BALANCE;
/// Every table a reward, a dialogue step or a talk writes.
const RW_TABLES: [&str; 5] = [
    "player_conversation",
    "player_dialogue_state",
    "player_quest",
    "player_wallet",
    "inventory",
];

fn rw_bytes<T: spacetimedb::Serialize>(row: &T) -> Vec<u8> {
    spacetimedb::sats::bsatn::to_vec(row).expect("rows encode")
}

/// The refusal text for crediting `qty` of `item_id` onto a stack of `count`.
fn rw_item_cap_err(count: u32, qty: u32, item_id: u32) -> String {
    game_core::check_item_headroom(count, qty, item_id)
        .expect_err("fixture: the grant must overflow the stack cap")
        .to_string()
}

/// The refusal text for crediting `amount` onto a balance of `balance`.
fn rw_currency_cap_err(balance: u64, amount: u64) -> String {
    game_core::check_currency_headroom(balance, amount)
        .expect_err("fixture: the credit must overflow the balance cap")
        .to_string()
}

/// The five tables a reward writes, each writable under the index the shipped code
/// reads and writes through.
struct RwWorld<'a> {
    wallets: RwHandle<'a, crate::schema::PlayerWallet>,
    stacks: RwHandle<'a, crate::schema::Inventory>,
    quests: RwHandle<'a, PlayerQuestRow>,
    states: RwHandle<'a, PlayerDialogueStateRow>,
    convs: RwHandle<'a, PlayerConversation>,
}

/// NPC `RW_NPC` at home (6, 5) in zone 0, with `npc_id` and dialogue tree `tree_id`.
fn rw_npc_row(npc_id: &str, tree_id: &str) -> crate::schema::Npc {
    crate::schema::Npc {
        entity_id: RW_NPC,
        npc_id: npc_id.to_string(),
        zone_id: 0,
        home_x: 6,
        home_y: 5,
        wander_radius: 0,
        dialogue_tree_id: tree_id.to_string(),
        interaction: game_core::NpcInteraction::Dialogue,
    }
}

/// The caller (`RW_ME`) is joined and stands at (5, 5) in zone 0 beside NPC `RW_NPC`
/// at (6, 5), whose `npc_id` is `npc_id` and whose dialogue tree is `tree_id`; no
/// battle, no deletion state. The five reward tables are registered and empty.
fn rw_world<'a>(fx: &'a RwFixture, npc_id: &str, tree_id: &str) -> RwWorld<'a> {
    fx.table::<crate::schema::Player>("player", "identity", |r| r.identity)
        .seed(&crate::schema::Player {
            identity: RW_ME,
            entity_id: RW_ME_ENTITY,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
    let chars =
        fx.table_keyed::<crate::schema::Character, u64>("character", "entity_id", |r| r.entity_id);
    for (entity_id, tile_x) in [(RW_ME_ENTITY, 5), (RW_NPC, 6)] {
        chars.seed(&crate::schema::Character {
            entity_id,
            zone_id: 0,
            tile_x,
            tile_y: 5,
            facing: game_core::Direction::South,
            action: game_core::ActionState::Idle,
            move_started_at_ms: 0,
            sprite_id: 0,
            move_queue: vec![],
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        });
    }
    fx.table_keyed::<crate::schema::Npc, u64>("npc", "entity_id", |r| r.entity_id)
        .seed(&rw_npc_row(npc_id, tree_id));
    let _ = fx
        .table_keyed::<PlayerQuestRow, u64>("player_quest", "pq_id", |r| r.pq_id)
        .unique();
    let _ = fx
        .table_keyed::<crate::schema::Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
        .unique();
    RwWorld {
        wallets: fx
            .table::<crate::schema::PlayerWallet>("player_wallet", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
        stacks: fx
            .table::<crate::schema::Inventory>("inventory", "owner_identity", |r| r.owner_identity)
            .writable()
            .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id),
        quests: fx
            .table::<PlayerQuestRow>("player_quest", "owner_identity", |r| r.owner_identity)
            .writable()
            .auto_inc(|r| r.pq_id, |r, id| r.pq_id = id),
        states: fx
            .table::<PlayerDialogueStateRow>("player_dialogue_state", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
        convs: fx
            .table::<PlayerConversation>("player_conversation", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique(),
    }
}

impl RwWorld<'_> {
    /// The five tables, as BSATN.
    fn snapshot(&self) -> [Vec<u8>; 5] {
        [
            rw_bytes(&self.convs.rows()),
            rw_bytes(&self.states.rows()),
            rw_bytes(&self.quests.rows()),
            rw_bytes(&self.wallets.rows()),
            rw_bytes(&self.stacks.rows()),
        ]
    }
    fn wallet(&self, balance: u64) {
        self.wallets.seed(&crate::schema::PlayerWallet {
            owner_identity: RW_ME,
            balance,
        });
    }
    /// Replace every stack of `owner` with one stack of `count` x `item_id`. Seeded
    /// ids are far above the modelled auto-inc (1, 2, ...).
    fn only_stack(&self, owner: Identity, item_id: u32, count: u32) {
        self.stacks.remove(owner);
        self.stacks.seed(&crate::schema::Inventory {
            inv_id: 100_000 + u64::from(owner.to_byte_array()[0]) * 1_000 + u64::from(item_id),
            owner_identity: owner,
            item_id,
            count,
        });
    }
    fn count(&self, owner: Identity, item_id: u32) -> Option<u32> {
        self.stacks
            .rows()
            .into_iter()
            .find(|r| r.owner_identity == owner && r.item_id == item_id)
            .map(|r| r.count)
    }
    fn balance(&self) -> Option<u64> {
        self.wallets
            .rows()
            .into_iter()
            .find(|r| r.owner_identity == RW_ME)
            .map(|r| r.balance)
    }
    /// One active quest row of the caller.
    fn quest(&self, pq_id: u64, quest_id: &str, step_index: u32) {
        self.quests.seed(&PlayerQuestRow {
            pq_id,
            owner_identity: RW_ME,
            quest_id: quest_id.to_string(),
            step_index,
        });
    }
    /// The caller's quest rows as `(quest_id, step_index)`, in store order.
    fn quest_rows(&self) -> Vec<(String, u32)> {
        self.quests
            .rows()
            .into_iter()
            .filter(|r| r.owner_identity == RW_ME)
            .map(|r| (r.quest_id, r.step_index))
            .collect()
    }
}

/// Nothing was written to any of the five reward tables since the last
/// `reset_writes`.
fn rw_no_writes(fx: &RwFixture, label: &str) {
    for table in RW_TABLES {
        assert_eq!(fx.writes_to(table), 0, "{label}: no write to {table}");
    }
}

/// A quest of `steps` Talk steps at `RW_NPC_ID` (no step conditions) rewarding
/// `items` and `currency`.
fn rw_quest(id: &str, steps: usize, items: &[(u32, u32)], currency: u64) -> game_core::QuestDef {
    game_core::QuestDef {
        id: id.to_string(),
        name: id.to_string(),
        start_conditions: vec![],
        steps: (0..steps)
            .map(|_| game_core::QuestStep {
                trigger: game_core::StepTrigger::Talk {
                    npc_id: RW_NPC_ID.to_string(),
                },
                conditions: vec![],
            })
            .collect(),
        reward: game_core::QuestReward {
            xp: 0,
            items: items
                .iter()
                .map(|&(item_id, qty)| game_core::RewardItem { item_id, qty })
                .collect(),
            currency,
        },
    }
}

fn rw_talked() -> TriggerEvent {
    TriggerEvent::Talked {
        npc_id: RW_NPC_ID.to_string(),
    }
}

/// A dialogue state with `active` quests, one stored flag and one old done quest (so
/// an unchanged state is distinguishable from a default one).
fn rw_state(active: &[&str]) -> PlayerDialogueState {
    PlayerDialogueState {
        flags: ["rw_flag".to_string()].into_iter().collect(),
        active_quests: active.iter().map(|q| q.to_string()).collect(),
        done_quests: ["rw_old".to_string()].into_iter().collect(),
    }
}

fn rw_conv(node: &str) -> PlayerConversation {
    PlayerConversation {
        owner_identity: RW_ME,
        npc_entity_id: RW_NPC,
        current_node_id: node.to_string(),
    }
}

fn rw_choice(effects: Vec<DialogueEffect>, next_node: Option<&str>) -> game_core::DialogueChoice {
    game_core::DialogueChoice {
        text: "go".to_string(),
        conditions: vec![],
        effects,
        next_node: next_node.map(str::to_string),
    }
}

fn rw_node(
    id: &str,
    entry_conditions: Vec<game_core::Condition>,
    auto_effects: Vec<DialogueEffect>,
    choices: Vec<game_core::DialogueChoice>,
) -> game_core::DialogueNode {
    game_core::DialogueNode {
        id: id.to_string(),
        text: id.to_string(),
        entry_conditions,
        auto_effects,
        choices,
    }
}

fn rw_tree(id: &str, nodes: Vec<game_core::DialogueNode>) -> game_core::DialogueTree {
    game_core::DialogueTree {
        id: id.to_string(),
        root_node_id: nodes[0].id.clone(),
        nodes,
    }
}

/// A quest whose completion reward would overflow the caller's stack is refused
/// with the stack-cap text: the `player_quest` row, every stack, the wallet and the
/// in-memory dialogue state are unchanged and nothing is written — at the cap, and
/// one unit past it. With room for exactly the reward, the same call completes the
/// quest and credits exactly the reward (the quest stayed completable).
///
/// kills:
///   - a clamping grant (the quest completes, its row is deleted, the stack sits at
///     the cap and the overflow is destroyed).
///   - the headroom check after the quest-row delete or the state update.
///   - a check that ignores the held count (at cap - 2 a reward of 3 passes).
///   - `>=` for `>` against the cap (exactly filling the stack refused).
///   - a refused reward that still marks the quest done in `state`.
#[test]
fn quest_completion_at_a_full_stack_is_refused_and_the_quest_stays_active() {
    let fx = crate::native_host_tests::fixture();
    let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
    let defs = [rw_quest("rw_q1", 1, &[(RW_ITEM, 3)], 0)];
    w.wallet(7);
    w.only_stack(RW_OTHER, RW_ITEM, 4);
    w.quest(1, "rw_q1", 0);
    let ctx = fx.ctx();

    for held in [RW_CAP, RW_CAP - 2] {
        w.only_stack(RW_ME, RW_ITEM, held);
        let mut state = rw_state(&["rw_q1"]);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(held, 3, RW_ITEM)),
            "a reward of 3 onto a stack of {held}"
        );
        assert_eq!(state, state_before, "held {held}: the state is unchanged");
        assert_eq!(w.snapshot(), before, "held {held}: every row is unchanged");
        rw_no_writes(&fx, &format!("held {held}"));
        assert_eq!(
            w.quest_rows(),
            vec![("rw_q1".to_string(), 0)],
            "held {held}: the quest stays active"
        );
    }

    w.only_stack(RW_ME, RW_ITEM, RW_CAP - 3);
    let mut state = rw_state(&["rw_q1"]);
    assert_eq!(
        apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
        Ok(()),
        "a reward of 3 onto a stack of cap - 3 fits exactly"
    );
    assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP), "credited exactly 3");
    assert!(w.quest_rows().is_empty(), "the quest row is gone");
    assert!(
        state.done_quests.contains("rw_q1") && !state.active_quests.contains("rw_q1"),
        "the quest is done in the state"
    );
    assert_eq!(w.balance(), Some(7), "no currency reward, no change");
    assert_eq!(
        w.count(RW_OTHER, RW_ITEM),
        Some(4),
        "a stranger's stack is untouched"
    );
}

/// A dialogue choice (taken through `choose_in_dialogue`, the dialogue half of
/// `advance_dialogue`) whose `GrantItem` would overflow the caller's stack is refused
/// with the stack-cap text before any write: the conversation row byte-identical
/// (still at the choosing node), no dialogue-state, quest, stack or wallet change and
/// no write to any of the five tables. `dismiss_dialogue` still ends the
/// conversation. With room, the same choice advances to its next node, stores its
/// flag and grants exactly.
///
/// kills:
///   - a clamping `GrantItem` (the dialogue advances and the overflow is destroyed).
///   - the dialogue state written before the grant is checked.
///   - the conversation moved to the next node before the check.
#[test]
fn a_dialogue_reward_at_a_full_stack_is_refused_and_the_dialogue_does_not_advance() {
    const TREE: &str = "rw_take_tree";
    let trees = [rw_tree(
        TREE,
        vec![
            rw_node(
                "start",
                vec![],
                vec![],
                vec![rw_choice(
                    vec![
                        DialogueEffect::SetFlag("rw_took".to_string()),
                        DialogueEffect::GrantItem(RW_ITEM, 2),
                    ],
                    Some("after"),
                )],
            ),
            rw_node(
                "after",
                vec![game_core::Condition::HasFlag("rw_never".to_string())],
                vec![],
                vec![rw_choice(vec![], None)],
            ),
        ],
    )];
    let fx = crate::native_host_tests::fixture();
    let w = rw_world(&fx, RW_NPC_ID, TREE);
    w.convs.seed(&rw_conv("start"));
    w.only_stack(RW_ME, RW_ITEM, RW_CAP - 1);
    w.wallet(7);
    let advance = || {
        fx.run_as(RW_ME, |ctx| {
            choose_in_dialogue(ctx, RW_ME, rw_conv("start"), &trees[0], 0)
        })
    };

    let before = w.snapshot();
    fx.reset_writes();
    assert_eq!(
        advance(),
        Err(rw_item_cap_err(RW_CAP - 1, 2, RW_ITEM)),
        "a grant of 2 onto a stack of cap - 1"
    );
    assert_eq!(w.snapshot(), before, "every row is unchanged");
    rw_no_writes(&fx, "refused choice");
    assert_eq!(
        w.convs.rows().iter().map(rw_bytes).collect::<Vec<_>>(),
        vec![rw_bytes(&rw_conv("start"))],
        "the conversation is still at the choosing node"
    );

    assert_eq!(fx.run_as(RW_ME, dismiss_dialogue), Ok(()));
    assert!(
        w.convs.rows().is_empty(),
        "dismiss_dialogue still ends the conversation"
    );

    w.convs.seed(&rw_conv("start"));
    w.only_stack(RW_ME, RW_ITEM, RW_CAP - 2);
    assert_eq!(advance(), Ok(()), "a grant of 2 onto cap - 2 fits exactly");
    assert_eq!(
        w.convs.rows().iter().map(rw_bytes).collect::<Vec<_>>(),
        vec![rw_bytes(&rw_conv("after"))],
        "the conversation advanced to the choice's next node"
    );
    assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP), "granted exactly 2");
    let states = w.states.rows();
    assert_eq!(states.len(), 1, "one dialogue-state row");
    assert!(
        states[0].flags.contains(&"rw_took".to_string()),
        "the choice's flag is stored"
    );
    assert_eq!(w.balance(), Some(7), "the wallet is untouched");
}

/// The cap check covers the WHOLE reward of a call, never one grant at a time, and
/// never wraps or clamps:
/// - two `GrantItem`s of one item that each fit and together do not are refused, and
///   a `StartQuest` earlier in the same list starts nothing; together exactly filling
///   the stack they are admitted;
/// - a zero-quantity grant onto a full stack, or of an item never held, is admitted
///   and writes nothing;
/// - two quests completing in one trigger whose item rewards (and, separately, whose
///   currency rewards) together overflow are refused and neither completes; exactly
///   filling is admitted;
/// - an effect-list grant followed by a quest reward of the same item sums (the quest
///   reward sees the stack the grant left);
/// - a currency reward of `u64::MAX`, and two rewards that sum past `u64::MAX`, are
///   refused;
/// - the cap is checked against the RAW stack: a stack at cap - 1 with 5 of it locked
///   in a confirmed trade session refuses a reward of 2, through a quest and through
///   a `GrantItem`;
/// - a zero-quantity grant asks for no room even on a stack already over the cap,
///   alone and beside a grant of another item that fits.
///
/// kills: a per-grant check (each grant fits on its own); a check per quest that
/// runs between that quest's writes; a sum that wraps (`u64::MAX - 1 + 2` reads 0
/// and passes); a zero grant that writes a row or refuses at the cap; a refusal that
/// leaves the earlier `StartQuest` row behind; headroom computed on the stack net of
/// trade locks (`item_count - escrowed_item_qty_of` admits the reward and the grant
/// clamps it); a zero-quantity grant checked against the cap (an over-cap stack
/// refuses the whole call); a per-item sum with `wrapping_add` (two item rewards of
/// `u32::MAX / 2 + 1` wrap to 0, pass, and the grants clamp at the cap).
#[test]
fn a_reward_is_checked_against_the_caps_as_a_whole() {
    // Two GrantItems in one effect list.
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let state = PlayerDialogueState::default();
        w.wallet(7);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 6);
        let over = [
            DialogueEffect::StartQuest("rw_q9".to_string()),
            DialogueEffect::GrantItem(RW_ITEM, 3),
            DialogueEffect::GrantItem(RW_ITEM, 4),
        ];
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_effects_to_db(&ctx, RW_ME, &state, &over),
            Err(rw_item_cap_err(RW_CAP - 6, 7, RW_ITEM)),
            "3 + 4 onto cap - 6"
        );
        assert_eq!(w.snapshot(), before, "3 + 4: every row is unchanged");
        rw_no_writes(&fx, "3 + 4");

        let fill = [
            DialogueEffect::StartQuest("rw_q9".to_string()),
            DialogueEffect::GrantItem(RW_ITEM, 3),
            DialogueEffect::GrantItem(RW_ITEM, 3),
        ];
        assert_eq!(
            apply_effects_to_db(&ctx, RW_ME, &state, &fill),
            Ok(()),
            "3 + 3 onto cap - 6 fills exactly"
        );
        assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP), "granted exactly 6");
        assert_eq!(
            w.quest_rows(),
            vec![("rw_q9".to_string(), 0)],
            "the StartQuest of the admitted list starts the quest"
        );

        let zero = [
            DialogueEffect::GrantItem(RW_ITEM, 0),
            DialogueEffect::GrantItem(RW_OTHER_ITEM, 0),
        ];
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_effects_to_db(&ctx, RW_ME, &state, &zero),
            Ok(()),
            "a zero grant onto a full stack is not a refusal"
        );
        assert_eq!(w.snapshot(), before, "a zero grant changes nothing");
        rw_no_writes(&fx, "zero grants");
    }

    // Two quests completing in one trigger: item rewards, then currency rewards.
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let defs = [
            rw_quest("rw_qa", 1, &[(RW_ITEM, 3)], 0),
            rw_quest("rw_qb", 1, &[(RW_ITEM, 3)], 0),
        ];
        w.wallet(7);
        w.quest(1, "rw_qa", 0);
        w.quest(2, "rw_qb", 0);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 5);
        let mut state = rw_state(&["rw_qa", "rw_qb"]);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(RW_CAP - 5, 6, RW_ITEM)),
            "two rewards of 3 onto cap - 5"
        );
        assert_eq!(state, state_before, "two item rewards: state unchanged");
        assert_eq!(w.snapshot(), before, "two item rewards: neither completes");
        rw_no_writes(&fx, "two item rewards");

        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 6);
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Ok(()),
            "two rewards of 3 onto cap - 6 fill exactly"
        );
        assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP));
        assert!(w.quest_rows().is_empty(), "both quests completed");
    }
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let defs = [
            rw_quest("rw_qc", 1, &[], 400),
            rw_quest("rw_qd", 1, &[], 400),
        ];
        w.wallet(RW_MAX_BALANCE - 799);
        w.quest(1, "rw_qc", 0);
        w.quest(2, "rw_qd", 0);
        let mut state = rw_state(&["rw_qc", "rw_qd"]);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_currency_cap_err(RW_MAX_BALANCE - 799, 800)),
            "two rewards of 400 onto MAX_BALANCE - 799"
        );
        assert_eq!(state, state_before, "two currency rewards: state unchanged");
        assert_eq!(
            w.snapshot(),
            before,
            "two currency rewards: neither completes"
        );
        rw_no_writes(&fx, "two currency rewards");

        assert_eq!(w.wallets.remove(RW_ME), 1, "fixture: the caller's wallet");
        w.wallet(RW_MAX_BALANCE - 800);
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Ok(()),
            "two rewards of 400 onto MAX_BALANCE - 800 fill exactly"
        );
        assert_eq!(w.balance(), Some(RW_MAX_BALANCE), "credited exactly 800");
        assert!(w.quest_rows().is_empty(), "both quests completed");
    }

    // An effect-list grant, then a quest reward of the same item.
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let defs = [rw_quest("rw_qe", 1, &[(RW_ITEM, 3)], 0)];
        w.wallet(7);
        w.quest(1, "rw_qe", 0);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 5);
        let mut state = rw_state(&["rw_qe"]);
        assert_eq!(
            apply_effects_to_db(
                &ctx,
                RW_ME,
                &state,
                &[DialogueEffect::GrantItem(RW_ITEM, 3)]
            ),
            Ok(()),
            "3 onto cap - 5 fits"
        );
        assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP - 2));
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(RW_CAP - 2, 3, RW_ITEM)),
            "the quest's 3 onto the cap - 2 the grant left"
        );
        assert_eq!(state, state_before, "effect then quest: state unchanged");
        assert_eq!(
            w.snapshot(),
            before,
            "effect then quest: the quest stays active"
        );
        rw_no_writes(&fx, "effect then quest");
    }

    // The cap reads the RAW stack: cap - 1 held, 5 of it locked by a confirmed
    // session side, a reward of 2.
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let sessions =
            fx.table::<crate::schema::TradeSession>("trade_session", "opener", |r| r.opener);
        let _ = fx.table::<crate::schema::TradeSession>("trade_session", "partner", |r| r.partner);
        let _ = fx.table::<crate::schema::TradeOffer>("trade_offer", "initiator", |r| r.initiator);
        let _ = fx
            .table::<crate::schema::TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
        let locked_side = game_core::trading::TradeSessionOffer {
            monster_ids: vec![],
            items: vec![game_core::TradeItem {
                item_id: RW_ITEM,
                qty: 5,
            }],
            currency: 0,
            cards: vec![],
        };
        let empty_side = game_core::trading::TradeSessionOffer {
            monster_ids: vec![],
            items: vec![],
            currency: 0,
            cards: vec![],
        };
        sessions.seed(&crate::schema::TradeSession {
            session_id: 1,
            opener: RW_ME,
            partner: RW_OTHER,
            opener_offer: locked_side,
            partner_offer: empty_side,
            opener_confirmed: true,
            partner_confirmed: false,
            revision: 1,
            created_at_ms: 0,
        });
        let ctx = fx.ctx();
        let defs = [rw_quest("rw_ql", 1, &[(RW_ITEM, 2)], 0)];
        w.wallet(7);
        w.quest(1, "rw_ql", 0);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 1);
        assert_eq!(
            crate::guards::escrowed_item_qty_of(&ctx, RW_ME, RW_ITEM),
            5,
            "fixture: the session lock is visible to the lock reader"
        );

        let mut state = rw_state(&["rw_ql"]);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(RW_CAP - 1, 2, RW_ITEM)),
            "a quest reward of 2 onto a raw cap - 1, 5 of it locked"
        );
        assert_eq!(state, state_before, "locked stack, quest: state unchanged");
        assert_eq!(
            w.snapshot(),
            before,
            "locked stack, quest: the quest stays active, stack and wallet unchanged"
        );
        rw_no_writes(&fx, "locked stack, quest");
        assert_eq!(
            w.quest_rows(),
            vec![("rw_ql".to_string(), 0)],
            "locked stack: the quest row is still there"
        );

        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_effects_to_db(
                &ctx,
                RW_ME,
                &PlayerDialogueState::default(),
                &[DialogueEffect::GrantItem(RW_ITEM, 2)]
            ),
            Err(rw_item_cap_err(RW_CAP - 1, 2, RW_ITEM)),
            "a GrantItem of 2 onto a raw cap - 1, 5 of it locked"
        );
        assert_eq!(
            w.snapshot(),
            before,
            "locked stack, grant: every row unchanged"
        );
        rw_no_writes(&fx, "locked stack, grant");
    }

    // A zero grant onto a stack already over the cap.
    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let state = PlayerDialogueState::default();
        w.wallet(7);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP + 7);
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_effects_to_db(
                &ctx,
                RW_ME,
                &state,
                &[DialogueEffect::GrantItem(RW_ITEM, 0)]
            ),
            Ok(()),
            "a zero grant onto an over-cap stack asks for no room"
        );
        assert_eq!(w.snapshot(), before, "over-cap zero grant: nothing changed");
        assert_eq!(
            fx.writes_to("inventory"),
            0,
            "over-cap zero grant: no inventory write"
        );

        assert_eq!(
            apply_effects_to_db(
                &ctx,
                RW_ME,
                &state,
                &[
                    DialogueEffect::GrantItem(RW_ITEM, 0),
                    DialogueEffect::GrantItem(RW_OTHER_ITEM, 4),
                ]
            ),
            Ok(()),
            "a zero grant beside a fitting grant of another item"
        );
        assert_eq!(
            w.count(RW_ME, RW_OTHER_ITEM),
            Some(4),
            "the other item is granted exactly"
        );
        assert_eq!(
            w.count(RW_ME, RW_ITEM),
            Some(RW_CAP + 7),
            "the over-cap stack is unchanged"
        );
    }

    // Item rewards whose sum would wrap a u32, onto no stack at all.
    {
        const HALF: u32 = u32::MAX / 2 + 1;
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        let defs = [
            rw_quest("rw_qx", 1, &[(RW_ITEM, HALF)], 0),
            rw_quest("rw_qy", 1, &[(RW_ITEM, HALF)], 0),
        ];
        w.wallet(7);
        w.quest(1, "rw_qx", 0);
        w.quest(2, "rw_qy", 0);
        let mut state = rw_state(&["rw_qx", "rw_qy"]);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(0, u32::MAX, RW_ITEM)),
            "two item rewards of u32::MAX / 2 + 1 onto no stack"
        );
        assert_eq!(state, state_before, "u32 wrap, quests: state unchanged");
        assert_eq!(
            w.snapshot(),
            before,
            "u32 wrap, quests: every row unchanged"
        );
        rw_no_writes(&fx, "u32 wrap, quests");
        assert_eq!(
            w.quest_rows(),
            vec![("rw_qx".to_string(), 0), ("rw_qy".to_string(), 0)],
            "u32 wrap: both quest rows are still there"
        );

        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_effects_to_db(
                &ctx,
                RW_ME,
                &PlayerDialogueState::default(),
                &[
                    DialogueEffect::GrantItem(RW_ITEM, HALF),
                    DialogueEffect::GrantItem(RW_ITEM, HALF),
                ]
            ),
            Err(rw_item_cap_err(0, u32::MAX, RW_ITEM)),
            "two GrantItems of u32::MAX / 2 + 1 onto no stack"
        );
        assert_eq!(
            w.snapshot(),
            before,
            "u32 wrap, grants: every row unchanged"
        );
        rw_no_writes(&fx, "u32 wrap, grants");
    }

    // Currency rewards that would wrap a u64.
    for (label, rewards) in [
        ("one reward of u64::MAX", vec![u64::MAX]),
        ("u64::MAX - 1 and 2", vec![u64::MAX - 1, 2]),
    ] {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        w.wallet(0);
        let mut defs = Vec::new();
        let mut ids = Vec::new();
        for (i, amount) in rewards.into_iter().enumerate() {
            let id = format!("rw_wrap{i}");
            defs.push(rw_quest(&id, 1, &[], amount));
            w.quest(u64::try_from(i).expect("small") + 1, &id, 0);
            ids.push(id);
        }
        let active: Vec<&str> = ids.iter().map(String::as_str).collect();
        let mut state = rw_state(&active);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_currency_cap_err(0, u64::MAX)),
            "{label}"
        );
        assert_eq!(state, state_before, "{label}: state unchanged");
        assert_eq!(
            w.snapshot(),
            before,
            "{label}: nothing completes, nothing paid"
        );
        rw_no_writes(&fx, label);
    }
}

/// When one quest's completion reward is refused, no OTHER quest of the same trigger
/// moves: quest A (two Talk steps) would advance a step and quest B's completion
/// overflows the stack — in both row orders A's `step_index` stays 0 and
/// `player_quest` takes no write. The success twins: with room, A advances and B
/// completes in one call; and quest B whose step requires quest A done (A's row
/// first) completes in the same call as A.
///
/// kills: a check per quest that lets an earlier quest's step advance or completion
/// land before a later quest's refusal; a two-pass rewrite that evaluates every quest
/// against the state from before the call (the dependent quest B never completes).
#[test]
fn a_refused_quest_reward_advances_no_other_quest() {
    let defs = [
        rw_quest("rw_qa", 2, &[], 0),
        rw_quest("rw_qb", 1, &[(RW_ITEM, 2)], 0),
    ];
    for order in [["rw_qa", "rw_qb"], ["rw_qb", "rw_qa"]] {
        let label = format!("rows {order:?}");
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
        let ctx = fx.ctx();
        w.wallet(7);
        w.quest(1, order[0], 0);
        w.quest(2, order[1], 0);
        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 1);
        let mut state = rw_state(&order);
        let state_before = state.clone();
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Err(rw_item_cap_err(RW_CAP - 1, 2, RW_ITEM)),
            "{label}"
        );
        assert_eq!(
            fx.writes_to("player_quest"),
            0,
            "{label}: no quest row written"
        );
        rw_no_writes(&fx, &label);
        assert_eq!(w.snapshot(), before, "{label}: every row unchanged");
        assert!(
            w.quest_rows()
                .iter()
                .any(|(id, step)| id == "rw_qa" && *step == 0),
            "{label}: quest A is still at step 0"
        );
        assert_eq!(state, state_before, "{label}: state unchanged");

        w.only_stack(RW_ME, RW_ITEM, RW_CAP - 2);
        assert_eq!(
            apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
            Ok(()),
            "{label}, with room"
        );
        assert_eq!(
            w.quest_rows(),
            vec![("rw_qa".to_string(), 1)],
            "{label}, with room: A advanced, B completed"
        );
        assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP), "{label}: B paid 2");
    }

    let fx = crate::native_host_tests::fixture();
    let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
    let ctx = fx.ctx();
    let mut second = rw_quest("rw_second", 1, &[], 7);
    second.steps[0].conditions = vec![game_core::Condition::QuestDone("rw_first".to_string())];
    let defs = [rw_quest("rw_first", 1, &[], 5), second];
    w.wallet(10);
    w.quest(1, "rw_first", 0);
    w.quest(2, "rw_second", 0);
    let mut state = rw_state(&["rw_first", "rw_second"]);
    assert_eq!(
        apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
        Ok(())
    );
    assert!(
        w.quest_rows().is_empty(),
        "both quests completed in one call"
    );
    assert_eq!(w.balance(), Some(10 + 5 + 7), "both rewards paid exactly");
    assert!(
        state.done_quests.contains("rw_first") && state.done_quests.contains("rw_second"),
        "both quests are done in the state"
    );
}

/// Through the `talk` reducer with shipped content (the elder `elder_oak`, tree
/// `elder_oak_talk`, whose entry node only sets a flag, and an active `quest_001`):
/// a balance one past room for the content reward is refused with the balance-cap
/// text and NOTHING is written — no conversation, no dialogue state, no quest, wallet
/// or stack change. With exactly room, talk completes the quest: the balance lands on
/// `MAX_BALANCE`, the quest row is gone and the conversation row is present (the
/// completion acknowledgement). Through `open_dialogue` (the dialogue half of `talk`)
/// with a tree whose entry node auto-grants one item onto a full stack, the talk is
/// refused with zero writes; with room it opens the conversation and grants exactly.
///
/// kills: a clamping quest reward in `talk` (the quest completes and the balance
/// saturates); the conversation upsert or the state write before the reward check;
/// a clamping auto-effect grant; the acknowledgement broken (the conversation row
/// missing after a completion).
#[test]
fn talk_refuses_a_reward_over_the_cap_before_any_write() {
    let shipped = crate::content_cache::cached_quest_defs().expect("shipped quest RON parses");
    let reward = shipped
        .iter()
        .find(|d| d.id == "quest_001")
        .expect("shipped quest_001")
        .reward
        .currency;
    assert!(reward > 0, "fixture: quest_001 pays currency");

    {
        let fx = crate::native_host_tests::fixture();
        let w = rw_world(&fx, "elder_oak", "elder_oak_talk");
        w.quest(900, "quest_001", 0);
        w.wallet(RW_MAX_BALANCE - reward + 1);
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            fx.run_as(RW_ME, |ctx| talk(ctx, RW_NPC)),
            Err(rw_currency_cap_err(RW_MAX_BALANCE - reward + 1, reward)),
            "quest_001's reward onto one past room"
        );
        assert_eq!(w.snapshot(), before, "refused talk: every row unchanged");
        rw_no_writes(&fx, "refused talk");

        assert_eq!(w.wallets.remove(RW_ME), 1, "fixture: the caller's wallet");
        w.wallet(RW_MAX_BALANCE - reward);
        assert_eq!(fx.run_as(RW_ME, |ctx| talk(ctx, RW_NPC)), Ok(()));
        assert_eq!(
            w.balance(),
            Some(RW_MAX_BALANCE),
            "the reward lands exactly on the cap"
        );
        assert!(w.quest_rows().is_empty(), "quest_001's row is gone");
        assert_eq!(
            w.convs.rows().iter().map(rw_bytes).collect::<Vec<_>>(),
            vec![rw_bytes(&rw_conv("greeting"))],
            "the conversation row is present beside the completion"
        );
    }

    const TREE: &str = "rw_gift_tree";
    let trees = [rw_tree(
        TREE,
        vec![rw_node(
            "gift",
            vec![game_core::Condition::NotFlag("rw_gifted".to_string())],
            vec![
                DialogueEffect::SetFlag("rw_gifted".to_string()),
                DialogueEffect::GrantItem(RW_ITEM, 1),
            ],
            vec![rw_choice(vec![], None)],
        )],
    )];
    let fx = crate::native_host_tests::fixture();
    let w = rw_world(&fx, RW_NPC_ID, TREE);
    w.wallet(7);
    w.only_stack(RW_ME, RW_ITEM, RW_CAP);
    let npc_row = rw_npc_row(RW_NPC_ID, TREE);
    let before = w.snapshot();
    fx.reset_writes();
    assert_eq!(
        fx.run_as(RW_ME, |ctx| open_dialogue(ctx, RW_ME, &npc_row, &trees[0])),
        Err(rw_item_cap_err(RW_CAP, 1, RW_ITEM)),
        "an auto-granted item onto a full stack"
    );
    assert_eq!(
        w.snapshot(),
        before,
        "refused auto grant: every row unchanged"
    );
    rw_no_writes(&fx, "refused auto grant");

    w.only_stack(RW_ME, RW_ITEM, RW_CAP - 1);
    assert_eq!(
        fx.run_as(RW_ME, |ctx| open_dialogue(ctx, RW_ME, &npc_row, &trees[0])),
        Ok(())
    );
    assert_eq!(w.count(RW_ME, RW_ITEM), Some(RW_CAP), "granted exactly 1");
    assert_eq!(
        w.convs.rows().iter().map(rw_bytes).collect::<Vec<_>>(),
        vec![rw_bytes(&rw_conv("gift"))],
        "the conversation opened at the entry node"
    );
}

/// A quest-definition load error is logged, never a refusal: `apply_quest_trigger`
/// with `Err` definitions returns `Ok`, writes nothing and leaves the state alone,
/// even with a quest row that would complete. A `player_quest` row whose id has no
/// definition is skipped, never a refusal: beside it a completable quest completes
/// and pays, and the unknown row is left as it was.
///
/// kills: the load error propagated as `Err` (every talk refused after a bad
/// republish); an unknown quest id answered with `Err` or treated as complete
/// (its row deleted); processing stopped at the unknown row.
#[test]
fn missing_quest_definitions_refuse_nothing() {
    let fx = crate::native_host_tests::fixture();
    let w = rw_world(&fx, RW_NPC_ID, "rw_no_tree");
    let ctx = fx.ctx();
    let defs = [rw_quest("rw_q1", 1, &[], 5)];
    w.wallet(7);
    w.quest(1, "rw_q1", 0);

    let mut state = rw_state(&["rw_q1"]);
    let state_before = state.clone();
    let before = w.snapshot();
    fx.reset_writes();
    assert_eq!(
        apply_quest_trigger(
            &ctx,
            RW_ME,
            &rw_talked(),
            &mut state,
            Err("quest RON did not parse".to_string()),
        ),
        Ok(()),
        "a definition load error is not a refusal"
    );
    assert_eq!(state, state_before, "load error: state unchanged");
    assert_eq!(w.snapshot(), before, "load error: every row unchanged");
    rw_no_writes(&fx, "load error");

    assert_eq!(w.quests.remove(RW_ME), 1, "fixture: the caller's quest row");
    w.quest(1, "rw_gone", 0);
    w.quest(2, "rw_q1", 0);
    let mut state = rw_state(&["rw_gone", "rw_q1"]);
    assert_eq!(
        apply_quest_trigger(&ctx, RW_ME, &rw_talked(), &mut state, Ok(defs.as_slice())),
        Ok(()),
        "an unknown quest id is skipped, not refused"
    );
    assert_eq!(
        w.quest_rows(),
        vec![("rw_gone".to_string(), 0)],
        "the unknown row is untouched; the known quest completed"
    );
    assert_eq!(w.balance(), Some(12), "the known quest paid exactly 5");
    assert!(
        state.done_quests.contains("rw_q1") && state.active_quests.contains("rw_gone"),
        "the known quest is done, the unknown one still active"
    );
}
