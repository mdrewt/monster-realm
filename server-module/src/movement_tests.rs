//! `movement` server-module tests: the process-static encounter-failure
//! `RateLimiter`, and a native-host suite (`mod nh`)
//! driving the shipped `enqueue_move` / `set_move` / `clear_queue` /
//! `movement_tick` reducers for the ADR-0168 intake and drain battle locks and
//! the TR-6 trade-escrow growth skip.

// ===========================================================================
// rate-limited, JSON-escaped wild-encounter failure logs
//
// EARS criteria covered below:
//
//   M-1  A fresh `RateLimiter`'s first `check` SHALL emit, reporting zero
//        suppressed events.
//   M-2  WHILE inside the window a `check` SHALL suppress (return `None`) and
//        count; the next emit SHALL report the EXACT suppressed count and then
//        reset it to zero.
//   M-3  The window boundary SHALL be INCLUSIVE: `elapsed == window` emits,
//        `elapsed == window - 1` suppresses.
//   M-4  WHEN the injected clock goes BACKWARDS the limiter SHALL emit and
//        re-anchor to the new (earlier) instant rather than suppress forever.
//   M-5  For extreme operands (`i64::MIN`, `i64::MAX`) `check` SHALL NOT panic.
//        This workspace ships `overflow-checks = true`, so a bare subtraction
//        would PANIC the zone tick in production — the exact failure this
//        feature exists to surface.
//   M-6  `movement_tick` SHALL pass every interpolated error reason through
//        `json_escape`, including the two pre-existing `movement_tick_error`
//        sites.
//   M-7  The two swallow sites in the grass-encounter block SHALL become logged
//        no-ops, each gated by its OWN process-static limiter — a spammy
//        bad-content zone must not mask `begin_encounter` failures (one of
//        `begin_encounter`'s Err paths, "party has no conscious monster", is
//        ROUTINE gameplay and can burst).
//
// Same source-scan doctrine as the sections above (no reducer-executing
// harness, ADR-0156 P7), with one addition: the two new `evt` names live inside
// STRING literals, which `squashed_movement()` deliberately blanks. Those two
// needles therefore run against a comments-only view
// ([`squashed_movement_keeping_strings`]) while every needle with teeth — the
// limiter statics, their `.check(` calls, `json_escape(`, and the two negative
// needles — runs against the string-blanked view where only executable code
// survives.
// ===========================================================================

use super::RateLimiter;

/// The window every `RateLimiter` unit test below uses. Production picks 5000 ms;
/// the tests pass it explicitly so they pin the SEMANTICS of the
/// parameter rather than a constant that a later tuning slice may legitimately
/// change.
const TEST_WINDOW_MS: i64 = 5_000;

/// **M-1** — a fresh limiter's FIRST `check` emits, reporting zero suppressed.
///
/// kills: an impl that stores `last_emit_ms` as a plain `i64` initialised to 0
/// (or any magic sentinel) instead of `Option<i64>`. With a 0 sentinel and the
/// tick's injected clock at, say, 1_000 ms, the first `elapsed` is 1_000 — inside
/// the window — so the very first content fault is SILENTLY DROPPED, which is
/// precisely the swallowing this feature exists to end. Also kills an impl whose
/// first emit reports a non-zero suppressed count (a fabricated backlog in the
/// first log line an operator ever sees).
#[test]
fn rate_limiter_first_check_emits_zero_suppressed() {
    let limiter = RateLimiter::new();
    let first = limiter.check(1_000, TEST_WINDOW_MS);
    assert_eq!(
        first,
        Some(0),
        "TEETH (11r-g M-1, ADR-0170 D4): a fresh RateLimiter's first check must be \
         Some(0) — EMIT, with zero suppressed — but it returned {first:?}. \
         `last_emit_ms` is `Option<i64>` exactly so that never-emitted is \
         unrepresentable as a magic value: with a 0 sentinel the first check at a \
         non-zero clock reads as `elapsed = 1000 < window` and the FIRST content \
         fault is dropped, which is the swallowing ADR-0170 D4 exists to end."
    );
}

/// **M-1b** — `RateLimiter::new()` is a `const fn` and the type is `Sync`.
///
/// A COMPILE-TIME proof, not a runtime one: `static PROBE: RateLimiter =
/// RateLimiter::new();` only compiles if `new` is `const` and `RateLimiter: Sync`.
/// Both are load-bearing — ADR-0170 D4 makes the two limiters PROCESS STATICS
/// (`static X: RateLimiter = RateLimiter::new();`), and a non-const constructor
/// would force a `LazyLock`/`OnceLock` wrapper whose extra indirection is exactly
/// what the `Mutex`-inside-the-struct design avoids.
///
/// kills: an impl whose `new` is a plain `fn`, and an impl that reaches for a
/// `Cell`/`RefCell` (not `Sync`) instead of a `Mutex` — the latter would also
/// silently drop the read-decide-write-back atomicity the single lock provides.
///
/// The probe static is function-local, so it shares no state with any other test.
#[test]
fn rate_limiter_new_is_const_and_the_type_is_sync() {
    static PROBE: RateLimiter = RateLimiter::new();
    let first = PROBE.check(0, TEST_WINDOW_MS);
    assert_eq!(
        first,
        Some(0),
        "TEETH (11r-g M-1b, ADR-0170 D4): a limiter declared as a process `static` \
         must behave exactly like a locally constructed one on its first check; got \
         {first:?}. The real content of this test is that it COMPILES: \
         `static PROBE: RateLimiter = RateLimiter::new();` requires `new` to be a \
         `const fn` and `RateLimiter` to be `Sync`, which is what lets ADR-0170 D4 \
         declare the two production limiters as plain statics."
    );
}

/// **M-2** — inside the window `check` suppresses and COUNTS; the next emit
/// reports the exact count and resets it.
///
/// The sequence (window 5_000): emit at 0, three suppressed checks at 1_000 /
/// 2_000 / 3_000, an emit at 5_000 that must report exactly `Some(3)`, then one
/// suppressed check and a second emit that must report exactly `Some(1)`.
///
/// kills, in order: (a) an impl that never suppresses (every check would emit, so
/// a bad-content zone re-logs at 5 Hz per character and the rate limit does
/// nothing); (b) an impl that suppresses but does not count (the emit would
/// report `Some(0)` and the loss would be invisible — ADR-0170 D4 makes the
/// suppressed count the ONLY surviving evidence of what was dropped); (c) an impl
/// that forgets to RESET the counter on emit — the second emit would report 4
/// instead of 1, so every subsequent log line over-reports a monotonically
/// growing backlog; (d) an off-by-one in the counter (Some(2) or Some(4) at the
/// first emit).
#[test]
fn rate_limiter_suppresses_in_window_then_reports_the_exact_count() {
    let limiter = RateLimiter::new();

    let opening = limiter.check(0, TEST_WINDOW_MS);
    assert_eq!(
        opening,
        Some(0),
        "TEETH (11r-g M-2 precondition): the opening check must emit Some(0); got \
         {opening:?}. Every count below is measured relative to this anchor."
    );

    for now in [1_000i64, 2_000, 3_000] {
        let suppressed = limiter.check(now, TEST_WINDOW_MS);
        assert_eq!(
            suppressed, None,
            "TEETH (11r-g M-2, ADR-0170 D4): check({now}) is {now} ms after the emit \
             at 0 — inside the 5_000 ms window — so it must SUPPRESS (None); got \
             {suppressed:?}. An impl that emits here re-logs the same content fault \
             on every tick for every character in the zone, which is the log flood \
             the limiter exists to prevent."
        );
    }

    let after_window = limiter.check(5_000, TEST_WINDOW_MS);
    assert_eq!(
        after_window,
        Some(3),
        "TEETH (11r-g M-2, ADR-0170 D4): the emit at the window boundary must report \
         EXACTLY the three checks it suppressed — Some(3) — but it returned \
         {after_window:?}. Some(0) means the impl suppresses without counting, and \
         the suppressed count is the only surviving evidence of what was dropped (a \
         window conflates zones AND reasons, so nothing else records the loss)."
    );

    let suppressed_again = limiter.check(5_001, TEST_WINDOW_MS);
    assert_eq!(
        suppressed_again, None,
        "TEETH (11r-g M-2, ADR-0170 D4): one ms after an emit must suppress; got \
         {suppressed_again:?}. This also proves the emit at 5_000 RE-ANCHORED the \
         window rather than leaving it at 0."
    );

    let second_emit = limiter.check(10_001, TEST_WINDOW_MS);
    assert_eq!(
        second_emit,
        Some(1),
        "TEETH (11r-g M-2, ADR-0170 D4): the second emit must report exactly the ONE \
         check suppressed since the previous emit — Some(1) — but it returned \
         {second_emit:?}. Some(4) is the signature of an impl that never resets the \
         counter, which makes every later log line over-report a backlog that has \
         already been reported."
    );
}

/// **M-3** — the window boundary is INCLUSIVE.
///
/// Two independent, freshly constructed limiters so neither assertion can be
/// perturbed by the other's suppressed count:
///   * limiter A: emit at 0, then `window - 1` must SUPPRESS.
///   * limiter B: emit at 0, then exactly `window` must EMIT, with Some(0)
///     because nothing was suppressed in between.
///
/// kills: the `>` / `>=` mutant in `elapsed >= window`. A strict `>` makes
/// limiter B return None (the assertion fires); an `elapsed >= window - 1` or a
/// `>` flipped the other way makes limiter A emit. This is the single most
/// mutable line in the whole struct, and both directions are covered.
#[test]
fn rate_limiter_window_boundary_is_inclusive() {
    let just_inside = RateLimiter::new();
    let opened_a = just_inside.check(0, TEST_WINDOW_MS);
    assert_eq!(
        opened_a,
        Some(0),
        "TEETH (11r-g M-3 precondition): limiter A's opening check must emit Some(0); \
         got {opened_a:?}."
    );
    let one_short = just_inside.check(TEST_WINDOW_MS - 1, TEST_WINDOW_MS);
    assert_eq!(
        one_short, None,
        "TEETH (11r-g M-3, ADR-0170 D4): one ms SHORT of the window must suppress, \
         but check(window - 1) returned {one_short:?}. Together with the assertion \
         below this pins the comparison as `elapsed >= window`: an impl using \
         `elapsed >= window - 1` (or no comparison at all) emits here."
    );

    let exactly_at = RateLimiter::new();
    let opened_b = exactly_at.check(0, TEST_WINDOW_MS);
    assert_eq!(
        opened_b,
        Some(0),
        "TEETH (11r-g M-3 precondition): limiter B's opening check must emit Some(0); \
         got {opened_b:?}."
    );
    let at_boundary = exactly_at.check(TEST_WINDOW_MS, TEST_WINDOW_MS);
    assert_eq!(
        at_boundary,
        Some(0),
        "TEETH (11r-g M-3, ADR-0170 D4): EXACTLY at the window must emit with zero \
         suppressed, but check(window) returned {at_boundary:?}. This kills the \
         `elapsed > window` mutant, which would silently stretch every window by one \
         millisecond and — with a tick clock that lands on exact multiples — could \
         drop an emit entirely. A SECOND, freshly constructed limiter is used here \
         so limiter A's suppressed check cannot leak into this count."
    );
}

/// **M-4** — a clock that goes BACKWARDS emits and RE-ANCHORS.
///
/// ADR-0170 D4 accepts the trade explicitly: a persistently jittery host clock
/// forces an emit per oscillation, which is a host-reliability scenario and not
/// attacker-reachable; suppressing forever is the unacceptable alternative.
///
/// The sequence proves both halves. After an emit at 1_000 and one suppressed
/// check at 2_000, a check at 500 (backwards) must return `Some(1)` — it EMITS
/// and reports the suppressed check. The two follow-up probes then prove the
/// anchor moved to 500 rather than staying at 1_000: `500 + window - 1`
/// suppresses, and `500 + window` emits. With the anchor left at 1_000 the second
/// probe is only 4_500 ms elapsed and would return None.
///
/// kills: (a) an impl with NO backwards branch that just computes
/// `now.saturating_sub(last)` — it yields 0, suppresses, and (with a clock that
/// jumped back far enough) the limiter is stuck suppressing until the clock
/// catches up, so a real content fault is silently swallowed for as long as the
/// jump; (b) an impl that emits on backwards but does NOT re-anchor, which leaves
/// the window computed against a future instant.
#[test]
fn rate_limiter_clock_backwards_emits_and_reanchors() {
    let limiter = RateLimiter::new();

    let opening = limiter.check(1_000, TEST_WINDOW_MS);
    assert_eq!(
        opening,
        Some(0),
        "TEETH (11r-g M-4 precondition): the opening check at 1_000 must emit \
         Some(0); got {opening:?}."
    );
    let inside = limiter.check(2_000, TEST_WINDOW_MS);
    assert_eq!(
        inside, None,
        "TEETH (11r-g M-4 precondition): check(2_000) is inside the window and must \
         suppress; got {inside:?}."
    );

    let backwards = limiter.check(500, TEST_WINDOW_MS);
    assert_eq!(
        backwards,
        Some(1),
        "TEETH (11r-g M-4, ADR-0170 D4): a check whose clock reading is EARLIER than \
         the last emit must EMIT and report the one suppressed check — Some(1) — but \
         it returned {backwards:?}. None is the signature of an impl with no \
         backwards branch, which just computes `now.saturating_sub(last)` = 0: after \
         a backwards clock jump such a limiter suppresses until the clock catches up \
         again, silently swallowing every content fault in between."
    );

    let short_of_new_window = limiter.check(500 + TEST_WINDOW_MS - 1, TEST_WINDOW_MS);
    assert_eq!(
        short_of_new_window, None,
        "TEETH (11r-g M-4, ADR-0170 D4): one ms short of the window measured from the \
         NEW anchor (500) must suppress; got {short_of_new_window:?}."
    );
    let at_new_window = limiter.check(500 + TEST_WINDOW_MS, TEST_WINDOW_MS);
    assert_eq!(
        at_new_window,
        Some(1),
        "TEETH (11r-g M-4, ADR-0170 D4): exactly one window after the NEW anchor (500) \
         must emit, reporting the one check suppressed since — Some(1) — but it \
         returned {at_new_window:?}. This is the assertion that proves the backwards \
         check RE-ANCHORED: with the anchor left at 1_000 this instant is only 4_500 \
         ms elapsed, so a non-re-anchoring impl returns None here while passing every \
         assertion above it."
    );
}

/// **M-5** — extreme clock operands never panic.
///
/// This workspace sets `overflow-checks = true` (and `cargo test` builds with
/// them on by default), so a bare `now - last` on these operands ABORTS. In
/// production that abort is a panicking zone tick — the exact catastrophic
/// failure a LOGGING feature must never introduce, and it would fire on the very
/// path that exists to make faults visible.
///
/// kills: any non-saturating arithmetic in `check`. The decisive row is the
/// fresh limiter anchored at `i64::MIN` and then checked at `i64::MAX`:
/// `i64::MAX - i64::MIN` overflows, while `i64::MAX.saturating_sub(i64::MIN)`
/// saturates to `i64::MAX`, which is past any window and therefore emits. The
/// other rows cover the backwards branch at the extremes and the `MIN + window`
/// boundary, all of which a mutant that "fixes" only one subtraction would still
/// blow up on.
#[test]
fn rate_limiter_extreme_clock_operands_never_panic() {
    // Row 1 — an emit at 0, then the clock jumps to i64::MIN (backwards).
    let jumped_back = RateLimiter::new();
    let anchor = jumped_back.check(0, TEST_WINDOW_MS);
    assert_eq!(
        anchor,
        Some(0),
        "TEETH (11r-g M-5 precondition): the opening check at 0 must emit Some(0); \
         got {anchor:?}."
    );
    let at_min = jumped_back.check(i64::MIN, TEST_WINDOW_MS);
    assert_eq!(
        at_min,
        Some(0),
        "TEETH (11r-g M-5, ADR-0170 D4): check(i64::MIN) after an emit at 0 is the \
         backwards case at the extreme — it must emit Some(0) and re-anchor, not \
         panic; got {at_min:?}."
    );
    let min_plus_window = jumped_back.check(i64::MIN + TEST_WINDOW_MS, TEST_WINDOW_MS);
    assert_eq!(
        min_plus_window,
        Some(0),
        "TEETH (11r-g M-5, ADR-0170 D4): exactly one window after an anchor at \
         i64::MIN must emit Some(0); got {min_plus_window:?}."
    );

    // Row 2 — the decisive overflow row: anchored at i64::MIN, checked at i64::MAX.
    let full_span = RateLimiter::new();
    let anchored_at_min = full_span.check(i64::MIN, TEST_WINDOW_MS);
    assert_eq!(
        anchored_at_min,
        Some(0),
        "TEETH (11r-g M-5 precondition): a fresh limiter's first check must emit \
         Some(0) whatever the clock reads; got {anchored_at_min:?}."
    );
    let at_max = full_span.check(i64::MAX, TEST_WINDOW_MS);
    assert_eq!(
        at_max,
        Some(0),
        "TEETH (11r-g M-5, ADR-0170 D4): with the anchor at i64::MIN, a check at \
         i64::MAX must emit Some(0); got {at_max:?}. THIS IS THE OVERFLOW ROW: a bare \
         `now - last` computes `i64::MAX - i64::MIN`, which PANICS under this \
         workspace's `overflow-checks = true` — in production that is a panicking \
         zone tick raised by the very code path added to make faults visible. \
         `now.saturating_sub(last)` saturates to i64::MAX, which is past any window, \
         so the correct answer is an emit."
    );
    let immediately_again = full_span.check(i64::MAX, TEST_WINDOW_MS);
    assert_eq!(
        immediately_again, None,
        "TEETH (11r-g M-5, ADR-0170 D4): a second check at the same extreme instant \
         is zero ms elapsed and must suppress; got {immediately_again:?}. This proves \
         the saturating subtraction did not simply make every comparison true."
    );
}

// ===========================================================================
// Native-host behavioural suite (debloat Phase 2: ST-movement_tests#intake-guards).
//
// The SHIPPED reducers run through `Fixture::run_as(_at)` with a real sender and
// clock. HOST LIMIT: no transaction rollback, so every rejection is asserted as a
// refusal BEFORE any write (the store byte-identical). Growth under scheduler
// time-skip is owned by raising_tests (`nh_movement_tick_time_skip_never_grows_monsters`).
// ===========================================================================
mod nh {
    use crate::marshal::pub_from_monster;
    use crate::movement::{
        clear_queue, enqueue_move, movement_tick, publish_intent, seed_intent, set_move,
        MovementTickSchedule,
    };
    use crate::native_host_tests::{fixture, Fixture, Handle, DEFAULT_DATABASE_IDENTITY};
    use crate::raising::QT_TICK_MS;
    use crate::schema::{
        Battle, Character, Monster, MonsterPub, MoveIntent, Player, PlayerHandle, SpeciesRow,
        TradeOffer,
    };
    // bt-16: the grass-path tests run over the tactical world (its tables, content and helpers).
    use crate::tactics::tactics_tests as tt;
    use game_core::{ActionState, Affinity, BattleOutcome, Direction, MoveInput, TradeStatus};
    use spacetimedb::sats::bsatn::to_vec;
    use spacetimedb::{Identity, ScheduleAt, Timestamp};

    const T0: i64 = 1_750_000_000_000;
    const REJECT_IN_BATTLE: &str = "cannot move during an ongoing battle";

    fn a() -> Identity {
        Identity::from_byte_array([0xA1; 32])
    }
    fn b() -> Identity {
        Identity::from_byte_array([0xB2; 32])
    }
    fn at(ms: i64) -> Timestamp {
        Timestamp::from_micros_since_unix_epoch(ms * 1000)
    }

    fn battle(
        battle_id: u64,
        player: Identity,
        opponent: Identity,
        outcome: BattleOutcome,
    ) -> Battle {
        let lead = game_core::BattleMonster {
            species_id: 1,
            affinity: Affinity::Fire,
            level: 7,
            current_hp: 30,
            max_hp: 30,
            stats: game_core::StatBlock {
                hp: 30,
                attack: 20,
                defense: 20,
                speed: 20,
                sp_attack: 20,
                sp_defense: 20,
            },
            known_skill_ids: vec![1],
            status: None,
        };
        Battle {
            battle_id,
            player_identity: player,
            opponent_identity: opponent,
            state: game_core::BattleState {
                side_a: game_core::BattleSide {
                    active: 0,
                    team: vec![lead.clone()],
                },
                side_b: game_core::BattleSide {
                    active: 0,
                    team: vec![lead],
                },
                outcome,
                turn_number: 1,
                weather: None,
            },
            party_monster_ids: vec![],
            opponent_monster_ids: vec![],
            created_at_ms: 0,
        }
    }

    fn monster(monster_id: u64, owner: Identity, party_slot: u8) -> Monster {
        Monster {
            monster_id,
            owner_identity: owner,
            species_id: 1,
            nickname: format!("m{monster_id}"),
            level: 7,
            xp: 120,
            iv_hp: 10,
            iv_attack: 11,
            iv_defense: 12,
            iv_speed: 13,
            iv_sp_attack: 14,
            iv_sp_defense: 15,
            nature_kind: game_core::NatureKind::Hardy,
            ev_hp: 4,
            ev_attack: 5,
            ev_defense: 6,
            ev_speed: 7,
            ev_sp_attack: 8,
            ev_sp_defense: 9,
            stat_hp: 40,
            stat_attack: 20,
            stat_defense: 20,
            stat_speed: 20,
            stat_sp_attack: 20,
            stat_sp_defense: 20,
            current_hp: 40,
            party_slot,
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
            quality_time_ticks_total: 10,
            quality_time_accum_ms: 0,
            quality_time_window_ms: 0,
            quality_time_window_start_ms: T0,
            last_essence_train_at_ms: 0,
        }
    }

    fn species1() -> SpeciesRow {
        SpeciesRow {
            id: 1,
            name: "s1".to_string(),
            base_hp: 30,
            base_attack: 31,
            base_defense: 32,
            base_speed: 33,
            base_sp_attack: 34,
            base_sp_defense: 35,
            affinity: Affinity::Fire,
            learnable_skill_ids: vec![1],
            ability: None,
            tier: 0,
        }
    }

    fn offer(trade_id: u64, initiator: Identity, counterparty: Identity) -> TradeOffer {
        TradeOffer {
            trade_id,
            initiator,
            counterparty,
            initiator_monster_ids: vec![],
            initiator_items: vec![],
            initiator_currency: 0,
            counterparty_monster_ids: vec![],
            counterparty_items: vec![],
            counterparty_currency: 0,
            initiator_cards: vec![],
            counterparty_cards: vec![],
            status: TradeStatus::Pending,
            created_at_ms: T0,
        }
    }

    fn character(entity_id: u64, queue: Vec<MoveInput>, action: ActionState) -> Character {
        Character {
            entity_id,
            zone_id: 0,
            tile_x: 1,
            tile_y: 1,
            facing: Direction::South,
            action,
            move_started_at_ms: 0,
            sprite_id: 0,
            move_queue: queue,
            acked_seq: 0,
            written_at_ms: 0,
            held: false,
            encounter_hint: None,
        }
    }

    fn intent(entity_id: u64, queue: Vec<MoveInput>, last_input_seq: u64) -> MoveIntent {
        MoveIntent {
            entity_id,
            queue,
            last_input_seq,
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

    /// [`intent`] holding `lock_allowance`.
    fn intent_allowing(
        entity_id: u64,
        queue: Vec<MoveInput>,
        last_input_seq: u64,
        lock_allowance: u8,
    ) -> MoveIntent {
        MoveIntent {
            lock_allowance,
            ..intent(entity_id, queue, last_input_seq)
        }
    }

    /// The three battle roles a player can hold: `(label, battle.player_identity,
    /// battle.opponent_identity)`, the caller always being `a()`.
    fn battle_roles() -> [(&'static str, Identity, Identity); 3] {
        [
            ("side A vs wild", a(), crate::WILD_IDENTITY),
            ("side A vs player", a(), b()),
            ("side B (PvP opponent)", b(), a()),
        ]
    }

    /// Write calls since the last reset on every table an admitted in-battle move call
    /// leaves alone: `[character, player, monster, monster_pub, pending_evolution_notice]`.
    fn side_writes(fx: &Fixture) -> [u32; 5] {
        [
            fx.writes_to("character"),
            fx.writes_to("player"),
            fx.writes_to("monster"),
            fx.writes_to("monster_pub"),
            fx.writes_to("pending_evolution_notice"),
        ]
    }

    struct World<'a> {
        players: Handle<'a, Player>,
        chars: Handle<'a, Character, u64>,
        intents: Handle<'a, MoveIntent, u64>,
        battles: Handle<'a, Battle>,
        monsters: Handle<'a, Monster, u64>,
        pubs: Handle<'a, MonsterPub, u64>,
        offers: Handle<'a, TradeOffer>,
        ticks: Handle<'a, MovementTickSchedule, u64>,
    }

    /// Every table the movement reducers read or write: `player` (the caller's
    /// entity), `move_intent` (queue + seq guard), `character` (position and the
    /// published queue + ack), both battle-role indexes (the ADR-0122 SSOT), and
    /// the growth tail's monster / monster_pub / trade_offer / species rows.
    fn world(fx: &Fixture) -> World<'_> {
        // An input applied at accept may publish a `move_event`.
        let _ = fx
            .table_keyed::<crate::schema::MoveEvent, u32>("move_event", "zone_id", |r| r.zone_id)
            .writable();
        let _ = fx.table_keyed::<Player, u64>("player", "entity_id", |r| r.entity_id);
        let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
        let _ = fx.table::<Battle>("battle", "opponent_identity", |r| r.opponent_identity);
        let _ = fx.table::<TradeOffer>("trade_offer", "counterparty", |r| r.counterparty);
        let _ = fx.table::<Monster>("monster", "owner_identity", |r| r.owner_identity);
        let _ = fx.table_composite::<Monster, Identity, u8>(
            "monster",
            ["owner_identity", "party_slot"],
            |r| (r.owner_identity, r.party_slot),
        );
        fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id)
            .seed(&species1());
        World {
            players: fx
                .table::<Player>("player", "identity", |r| r.identity)
                .writable()
                .unique(),
            chars: fx
                .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
                .writable()
                .unique(),
            intents: fx
                .table_keyed::<MoveIntent, u64>("move_intent", "entity_id", |r| r.entity_id)
                .writable()
                .unique(),
            battles: fx.table::<Battle>("battle", "player_identity", |r| r.player_identity),
            monsters: fx
                .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
                .writable()
                .unique(),
            pubs: fx
                .table_keyed::<MonsterPub, u64>("monster_pub", "monster_id", |r| r.monster_id)
                .writable()
                .unique(),
            offers: fx.table::<TradeOffer>("trade_offer", "initiator", |r| r.initiator),
            ticks: fx
                .table_keyed::<MovementTickSchedule, u64>("movement_tick_schedule", "id", |r| r.id)
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.id, |r, v| r.id = v),
        }
    }

    /// The identity of [`World::bystander`].
    fn bystander() -> Identity {
        Identity::from_byte_array([0xEE; 32])
    }
    const BYSTANDER: u64 = 9_000;

    impl World<'_> {
        /// A joined player whose intent row is already published: the private
        /// queue and seq equal the character row's `move_queue` and `acked_seq`.
        fn join(&self, who: Identity, entity_id: u64, ch: Character) {
            self.players.seed(&Player {
                identity: who,
                entity_id,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            self.intents
                .seed(&intent(entity_id, ch.move_queue.clone(), ch.acked_seq));
            self.chars.seed(&ch);
        }
        /// A joined player standing idle in `zone_id` with nothing queued: the
        /// zone ticks only while a player's character is in it, and this one
        /// never moves, talks or rolls an encounter.
        fn bystander(&self, zone_id: u32) {
            self.join(
                bystander(),
                BYSTANDER,
                Character {
                    zone_id,
                    ..character(BYSTANDER, vec![], ActionState::Idle)
                },
            );
        }
        /// The armed zones as `(zone_id, schedule row id)`, ascending.
        fn armed(&self) -> Vec<(u32, u64)> {
            let mut v: Vec<(u32, u64)> = self
                .ticks
                .rows()
                .iter()
                .map(|t| (t.zone_id, t.id))
                .collect();
            v.sort_unstable();
            v
        }
        /// Replace the private intent row, leaving the published pair as it was.
        fn set_intent(&self, row: MoveIntent) {
            self.intents.remove(row.entity_id);
            self.intents.seed(&row);
        }
        /// The private `(queue, last_input_seq)` of `entity_id`.
        fn intent(&self, entity_id: u64) -> (Vec<MoveInput>, u64) {
            let row = self
                .intents
                .rows()
                .into_iter()
                .find(|i| i.entity_id == entity_id)
                .expect("move_intent row");
            (row.queue, row.last_input_seq)
        }
        /// The published `(move_queue, acked_seq)` on the character row.
        fn published(&self, entity_id: u64) -> (Vec<MoveInput>, u64) {
            let row = self.character(entity_id);
            (row.move_queue, row.acked_seq)
        }
        fn seed_monster(&self, m: &Monster) {
            self.pubs.seed(&pub_from_monster(m, 1));
            self.monsters.seed(m);
        }
        fn ticks(&self, id: u64) -> u32 {
            self.monsters
                .rows()
                .into_iter()
                .find(|m| m.monster_id == id)
                .expect("monster row")
                .quality_time_ticks_total
        }
        fn character(&self, entity_id: u64) -> Character {
            self.chars
                .rows()
                .into_iter()
                .find(|c| c.entity_id == entity_id)
                .expect("character row")
        }
        fn snapshot(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.players.rows()).unwrap(),
                to_vec(&self.chars.rows()).unwrap(),
                to_vec(&self.monsters.rows()).unwrap(),
                to_vec(&self.intents.rows()).unwrap(),
            ]
        }
        /// The private `(queue, last_input_seq, lock_allowance)` of `entity_id`.
        fn intent_full(&self, entity_id: u64) -> (Vec<MoveInput>, u64, u8) {
            let row = self
                .intents
                .rows()
                .into_iter()
                .find(|i| i.entity_id == entity_id)
                .expect("move_intent row");
            (row.queue, row.last_input_seq, row.lock_allowance)
        }
        /// The stored `lock_allowance` of `entity_id`.
        fn allowance(&self, entity_id: u64) -> u8 {
            self.intent_full(entity_id).2
        }
        /// Every table of the world but `move_intent`, as encoded rows.
        fn other_tables(&self) -> Vec<Vec<u8>> {
            vec![
                to_vec(&self.players.rows()).unwrap(),
                to_vec(&self.chars.rows()).unwrap(),
                to_vec(&self.battles.rows()).unwrap(),
                to_vec(&self.monsters.rows()).unwrap(),
                to_vec(&self.pubs.rows()).unwrap(),
                to_vec(&self.offers.rows()).unwrap(),
                to_vec(&self.ticks.rows()).unwrap(),
            ]
        }
        /// Every table of the world, as encoded rows.
        fn whole(&self) -> Vec<Vec<u8>> {
            let mut v = vec![to_vec(&self.intents.rows()).unwrap()];
            v.extend(self.other_tables());
            v
        }
        /// Every table of the world with `entity_id`'s `move_intent` row left out.
        fn all_but_intent(&self, entity_id: u64) -> Vec<Vec<u8>> {
            let others: Vec<MoveIntent> = self
                .intents
                .rows()
                .into_iter()
                .filter(|i| i.entity_id != entity_id)
                .collect();
            let mut v = vec![to_vec(&others).unwrap()];
            v.extend(self.other_tables());
            v
        }
    }

    /// ADR-0168 D2 intake lock, both roles: while the caller is in an Ongoing
    /// battle as side A (PvE or PvP) OR as the PvP side-B opponent,
    /// `enqueue_move` and `set_move` refuse before any write (no seq advance, no
    /// queued intent, on any of player / character / move_intent). `clear_queue` is deliberately NOT guarded
    /// and still cancels. Positive control: once the battle is decided the very
    /// same call is admitted and queues the intent.
    ///
    /// The lock sits above `authorize_move`: a seq at the guard value, which
    /// `authorize_move` would answer "stale seq", gets the battle error.
    ///
    /// kills: the lock deleted (a fresh seq is admitted) / moved below
    /// `authorize_move` (a stale seq answers "stale seq") / side-A-only
    /// predicate (the side-B arm) / keyed on the wrong identity / clear_queue
    /// gaining the lock.
    #[test]
    fn nh_intake_refuses_movement_during_an_ongoing_battle_in_either_role() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let arms: [(&str, Identity, Identity); 3] = [
            ("side A vs wild", a(), crate::WILD_IDENTITY),
            ("side A vs player", a(), b()),
            ("side B (PvP opponent)", b(), a()),
        ];
        for (label, player, opponent) in arms {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.snapshot();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    2
                )),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move"
            );
            // Seq 0 is at the joined row's `last_input_seq`, so only the gate
            // order decides which error comes back.
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 0)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move, stale seq: the lock answers first"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    0
                )),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move, stale seq: the lock answers first"
            );
            assert_eq!(w.snapshot(), before, "{label}: refused before any write");

            w.set_intent(intent(1, vec![MoveInput::Jump], 0));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 3)),
                Ok(()),
                "{label}: clear_queue is pure cancellation and stays open in battle"
            );
            assert_eq!(w.intent(1), (vec![], 3), "{label}: cancelled");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 4)),
                Ok(()),
                "{label}: a decided battle no longer locks intake"
            );
            assert_eq!(w.intent(1), (vec![MoveInput::Jump], 4), "{label}");

            // authorize_move's replay guard (guards.rs `seq <= last_input_seq`):
            // re-sending the ACKED seq is stale and queues nothing; the next seq
            // is admitted. Kills the `<=` -> `<` boundary mutant.
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 4)),
                Err("stale seq".to_string()),
                "{label}: the acked seq replayed"
            );
            assert_eq!(
                w.intent(1),
                (vec![MoveInput::Jump], 4),
                "{label}: nothing queued, the guard not advanced"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 5)),
                Ok(()),
                "{label}: the next seq"
            );
            assert_eq!(
                w.intent(1),
                (vec![MoveInput::Jump, MoveInput::Jump], 5),
                "{label}"
            );
        }
    }

    /// With inputs applied at accept, the intake battle lock refuses both reducers in every
    /// battle role before any write, ahead of the seq guard; `clear_queue` stays open; once
    /// the battle is decided an input is applied with the queue left empty, and the acked seq
    /// replayed is stale.
    #[test]
    fn nh_intake_refuses_movement_during_an_ongoing_battle_in_either_role_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let east = MoveInput::Face(Direction::East);
        let north = MoveInput::Face(Direction::North);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.snapshot();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    2
                )),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 0)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move, stale seq: the lock answers first"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    0
                )),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move, stale seq: the lock answers first"
            );
            assert_eq!(w.snapshot(), before, "{label}: refused before any write");

            w.set_intent(intent(1, vec![MoveInput::Jump], 0));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 3)),
                Ok(()),
                "{label}: clear_queue stays open in battle"
            );
            assert_eq!(w.intent(1), (vec![], 3), "{label}: cancelled");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 4)),
                Ok(()),
                "{label}: a decided battle does not lock intake"
            );
            assert_eq!(w.intent(1), (vec![], 4), "{label}: applied, nothing queued");
            assert_eq!(wo_intent_row(&w, 1).facing, Direction::East, "{label}");

            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, north, 4)),
                Err("stale seq".to_string()),
                "{label}: the acked seq replayed"
            );
            assert_eq!(
                (w.intent(1), wo_intent_row(&w, 1).facing),
                ((vec![], 4), Direction::East),
                "{label}: nothing applied, the guard not advanced"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, north, 5)),
                Ok(()),
                "{label}: the next seq"
            );
            assert_eq!(
                (w.intent(1), wo_intent_row(&w, 1).facing),
                ((vec![], 5), Direction::North),
                "{label}"
            );
        }
    }

    /// An accepted move reducer writes the private `move_intent` row and nothing
    /// a client can subscribe to: the queue change and `last_input_seq == seq`
    /// land in ONE `move_intent` write, with zero write calls (not even a
    /// byte-identical update) on `character` or `player`. A refused call writes
    /// nothing anywhere and leaves the seq guard where it was.
    ///
    /// kills: a `character` or `player` write restored in any one reducer / the
    /// seq written from a constant or the previous seq instead of the accepted
    /// one / the queue edit dropped / a second intent write / a write on a
    /// refused call.
    #[test]
    fn nh_an_accepted_move_reducer_writes_only_the_intent_row() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let public = |w: &World<'_>| {
            (
                to_vec(&w.players.rows()).unwrap(),
                to_vec(&w.chars.rows()).unwrap(),
            )
        };
        let public_before = public(&w);
        let writes = |fx: &Fixture| {
            (
                fx.writes_to("move_intent"),
                fx.writes_to("character"),
                fx.writes_to("player"),
            )
        };

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 3)),
            Ok(())
        );
        assert_eq!(w.intent(1), (vec![MoveInput::Jump], 3), "enqueue_move");
        assert_eq!(writes(&fx), (1, 0, 0), "enqueue_move");

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(
                ctx,
                MoveInput::Step(Direction::North),
                7
            )),
            Ok(())
        );
        assert_eq!(
            w.intent(1),
            (vec![MoveInput::Step(Direction::North)], 7),
            "set_move"
        );
        assert_eq!(writes(&fx), (1, 0, 0), "set_move");

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 12)),
            Ok(())
        );
        assert_eq!(w.intent(1), (vec![], 12), "clear_queue");
        assert_eq!(writes(&fx), (1, 0, 0), "clear_queue");

        assert!(
            public(&w) == public_before,
            "three accepted inputs left the player and character tables byte-identical"
        );
        assert_eq!(
            w.published(1),
            (vec![], 0),
            "nothing is published until the tick"
        );

        let before = w.snapshot();
        fx.reset_writes();
        for (label, got) in [
            (
                "enqueue_move",
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 12)),
            ),
            (
                "set_move",
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Jump, 5)),
            ),
            (
                "clear_queue",
                fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 12)),
            ),
        ] {
            assert_eq!(got, Err("stale seq".to_string()), "{label}");
        }
        assert_eq!(w.snapshot(), before, "a stale call writes nothing");
        assert_eq!(writes(&fx), (0, 0, 0), "a stale call makes no write call");
        assert_eq!(w.intent(1).1, 12, "the seq guard stays at the last accept");
    }

    /// A full queue refuses `enqueue_move` with `Err("queue full")` BEFORE the
    /// intent write: the row keeps its queue and its seq (so the refused seq is
    /// still usable), and no table sees a write call. One slot below the cap the
    /// same call is admitted and fills the queue.
    ///
    /// kills: the cap check dropped or moved after the write / `>=` weakened to
    /// `>` (cap + 1 entries) / the seq advanced on the refused call.
    #[test]
    fn nh_a_queue_full_reject_leaves_the_intent_row_untouched() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let full = vec![MoveInput::Jump; game_core::MOVE_QUEUE_CAP];
        w.set_intent(intent(1, full.clone(), 4));
        let before = w.snapshot();
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 5)),
            Err("queue full".to_string())
        );
        assert_eq!(w.snapshot(), before, "refused before any write");
        assert_eq!(
            (
                fx.writes_to("move_intent"),
                fx.writes_to("character"),
                fx.writes_to("player")
            ),
            (0, 0, 0)
        );

        let mut one_short = full.clone();
        one_short.pop();
        w.set_intent(intent(1, one_short, 4));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 5)),
            Ok(()),
            "the refused seq is still usable once there is room"
        );
        assert_eq!(w.intent(1), (full, 5));
    }

    /// The tick drains a battler like anyone else, in every battle role: a kept queue of two
    /// `Step(East)` from spawn (1,1) moves one tile per tick, each drain ONE `character` write
    /// carrying the position, the remaining queue and the seq (and one `move_intent` write);
    /// the third tick settles the character to Idle with nothing left, on (3,1). The tick
    /// grants no allowance.
    ///
    /// kills: the drain skipped for a battler (queue intact, no move); the lock keyed on one
    /// role only; two inputs drained in one tick; the remaining queue or the seq left off the
    /// drain's write; an allowance granted by the tick.
    #[test]
    fn nh_a_battlers_kept_queue_drains_to_the_tile_it_aims_at_wr261204j_1() {
        for x in 2..=3 {
            assert!(
                zone0_plain(game_core::TilePos { x, y: 1 }),
                "PRECONDITION: ({x},1) east of spawn is plain floor"
            );
        }
        let east = MoveInput::Step(Direction::East);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    acked_seq: 3,
                    ..character(1, vec![east, east], ActionState::Idle)
                },
            );
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));

            Walk::tick(&fx, T0 + 100);
            assert_eq!(tick_writes(&fx), (1, 1), "{label}: tick 1 is one drain");
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y),
                (0, 2, 1),
                "{label}: tick 1 steps one tile east"
            );
            assert_eq!(w.published(1), (vec![east], 3), "{label}: tick 1");
            assert_eq!(w.intent_full(1), (vec![east], 3, 0), "{label}: tick 1");

            Walk::tick(&fx, T0 + 200);
            assert_eq!(tick_writes(&fx), (1, 1), "{label}: tick 2 is one drain");
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y),
                (0, 3, 1),
                "{label}: tick 2 steps one more tile east"
            );
            assert_eq!(w.published(1), (vec![], 3), "{label}: tick 2");
            assert_eq!(w.intent_full(1), (vec![], 3, 0), "{label}: tick 2");

            Walk::tick(&fx, T0 + 300);
            assert_eq!(tick_writes(&fx), (1, 0), "{label}: tick 3 settles once");
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y, ch.action),
                (0, 3, 1, ActionState::Idle),
                "{label}: two tiles east of the start, at rest"
            );
            assert_eq!(w.intent_full(1), (vec![], 3, 0), "{label}: tick 3");
        }
    }

    /// A battler holding one kept input and allowance 1 (what a start leaves for a queue of
    /// one) gets one more input in, in every battle role: `enqueue_move` is admitted and writes
    /// ONE `move_intent` row, `{[E, E], seq, 0}`, and nothing else anywhere (a bystander's
    /// intent row included). Two ticks later the character stands two tiles east. Every later
    /// `enqueue_move` and `set_move` gets the battle refusal and writes nothing. Control: once
    /// the battle is decided the next input is admitted.
    ///
    /// kills: intake refused whatever the allowance; the allowance not spent, or spent on the
    /// wrong row; another row or table written by the admitted call; the admitted input not
    /// drained in battle; an input admitted at allowance 0; a refusal that writes.
    #[test]
    fn nh_a_battlers_inputs_on_the_network_at_the_start_are_admitted_then_drained_wr261204j_1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        for x in 2..=3 {
            assert!(
                zone0_plain(game_core::TilePos { x, y: 1 }),
                "PRECONDITION: ({x},1) east of spawn is plain floor"
            );
        }
        let east = MoveInput::Step(Direction::East);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.bystander(0);
            w.join(
                a(),
                1,
                Character {
                    acked_seq: 3,
                    ..character(1, vec![east], ActionState::Idle)
                },
            );
            w.set_intent(intent_allowing(1, vec![east], 3, 1));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));

            let rest = w.all_but_intent(1);
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 4)),
                Ok(()),
                "{label}: admitted under the allowance"
            );
            assert_eq!(
                w.intent_full(1),
                (vec![east, east], 4, 0),
                "{label}: queued, the seq taken, the allowance spent"
            );
            assert!(
                w.all_but_intent(1) == rest,
                "{label}: no other row of any table changed"
            );
            assert_eq!(fx.writes_to("move_intent"), 1, "{label}: one intent write");
            assert_eq!(side_writes(&fx), [0; 5], "{label}: no other table written");

            Walk::tick(&fx, T0 + 100);
            Walk::tick(&fx, T0 + 200);
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y),
                (0, 3, 1),
                "{label}: the kept and the admitted step both drained"
            );
            assert_eq!(w.published(1), (vec![], 4), "{label}: drained and acked");

            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 250), |ctx| enqueue_move(ctx, east, 5)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move with the allowance spent"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 250), |ctx| set_move(ctx, east, 6)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move with the allowance spent"
            );
            assert!(w.whole() == before, "{label}: refused before any write");
            assert_eq!(fx.writes_to("move_intent"), 0, "{label}: no write call");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 300), |ctx| enqueue_move(ctx, east, 7)),
                Ok(()),
                "{label}: control: a decided battle admits the next input"
            );
            assert_eq!(w.intent_full(1), (vec![east], 7, 0), "{label}: control");
        }
    }

    /// A battler flooding inputs, for each start state (kept queue 0 with allowance 2, 1 with
    /// 1, 2 with 0) and for `enqueue_move` only, `set_move` only and the two alternating: five
    /// rounds of one call with a fresh seq, then one tick. After every call the stored allowance
    /// and the answer (admitted, or the battle refusal) are the literal expected ones; the calls
    /// admitted equal the starting allowance; the character ends at most two tiles from its
    /// start, on the tile the kept and admitted inputs aim at (`set_move` replaces a kept input).
    ///
    /// kills: an allowance recomputed from the live queue length; an allowance re-granted by
    /// the tick; a decrement that is skipped, doubled or an increment; `set_move` not spending.
    #[test]
    fn nh_a_battlers_input_flood_is_admitted_only_up_to_its_allowance_wr261204j_3() {
        for x in 2..=4 {
            assert!(
                zone0_plain(game_core::TilePos { x, y: 1 }),
                "PRECONDITION: ({x},1) east of spawn is plain floor"
            );
        }
        let east = MoveInput::Step(Direction::East);
        /// `(label, kept queue length, starting allowance, round -> set_move?, allowance after
        /// each call, each call admitted?, final tile_x)`.
        type Arm = (
            &'static str,
            usize,
            u8,
            fn(usize) -> bool,
            [u8; 5],
            [bool; 5],
            i32,
        );
        let enq: fn(usize) -> bool = |_| false;
        let set: fn(usize) -> bool = |_| true;
        let alt: fn(usize) -> bool = |r| r % 2 == 1;
        const T: bool = true;
        const F: bool = false;
        let arms: [Arm; 9] = [
            (
                "enqueue_move, 0 kept, 2",
                0,
                2,
                enq,
                [1, 0, 0, 0, 0],
                [T, T, F, F, F],
                3,
            ),
            (
                "enqueue_move, 1 kept, 1",
                1,
                1,
                enq,
                [0, 0, 0, 0, 0],
                [T, F, F, F, F],
                3,
            ),
            (
                "enqueue_move, 2 kept, 0",
                2,
                0,
                enq,
                [0, 0, 0, 0, 0],
                [F, F, F, F, F],
                3,
            ),
            (
                "set_move, 0 kept, 2",
                0,
                2,
                set,
                [1, 0, 0, 0, 0],
                [T, T, F, F, F],
                3,
            ),
            (
                "set_move, 1 kept, 1",
                1,
                1,
                set,
                [0, 0, 0, 0, 0],
                [T, F, F, F, F],
                2,
            ),
            (
                "set_move, 2 kept, 0",
                2,
                0,
                set,
                [0, 0, 0, 0, 0],
                [F, F, F, F, F],
                3,
            ),
            (
                "alternating, 0 kept, 2",
                0,
                2,
                alt,
                [1, 0, 0, 0, 0],
                [T, T, F, F, F],
                3,
            ),
            (
                "alternating, 1 kept, 1",
                1,
                1,
                alt,
                [0, 0, 0, 0, 0],
                [T, F, F, F, F],
                3,
            ),
            (
                "alternating, 2 kept, 0",
                2,
                0,
                alt,
                [0, 0, 0, 0, 0],
                [F, F, F, F, F],
                3,
            ),
        ];
        for (label, kept, allowance, use_set, after, admitted, final_x) in arms {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    acked_seq: 3,
                    ..character(1, vec![east; kept], ActionState::Idle)
                },
            );
            w.set_intent(intent_allowing(1, vec![east; kept], 3, allowance));
            w.battles.seed(&battle(
                1,
                a(),
                crate::WILD_IDENTITY,
                BattleOutcome::Ongoing,
            ));
            let mut admitted_calls = 0u8;
            for (round, (&left, &ok)) in after.iter().zip(admitted.iter()).enumerate() {
                let now = T0 + 100 * (round as i64 + 1);
                let seq = 10 + round as u64;
                let by_set = use_set(round);
                fx.reset_writes();
                let got = fx.run_as_at(a(), at(now - 50), |ctx| {
                    if by_set {
                        set_move(ctx, east, seq)
                    } else {
                        enqueue_move(ctx, east, seq)
                    }
                });
                let want = if ok {
                    Ok(())
                } else {
                    Err(REJECT_IN_BATTLE.to_string())
                };
                assert_eq!(got, want, "{label}: call {round}");
                assert_eq!(
                    fx.writes_to("move_intent"),
                    u32::from(ok),
                    "{label}: call {round}: one intent write when admitted, none when refused"
                );
                assert_eq!(
                    w.allowance(1),
                    left,
                    "{label}: the allowance after call {round}"
                );
                if got.is_ok() {
                    admitted_calls += 1;
                }
                Walk::tick(&fx, now);
            }
            for n in 6..9 {
                Walk::tick(&fx, T0 + 100 * n);
            }
            assert_eq!(
                admitted_calls, allowance,
                "{label}: admitted calls == the starting allowance"
            );
            let ch = w.character(1);
            assert!(
                (ch.tile_x - 1).abs() <= 2,
                "{label}: at most two tiles moved, got x {}",
                ch.tile_x
            );
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y),
                (0, final_x, 1),
                "{label}: the tile the kept and admitted inputs aim at"
            );
            assert_eq!(
                w.intent_full(1).0,
                Vec::<MoveInput>::new(),
                "{label}: nothing left queued"
            );
        }
    }

    /// An `enqueue_move` admitted under the allowance is movement only: with a party whose
    /// monster mints a Quality-Time tick on this very call outside a battle, the call writes
    /// the one `move_intent` row and leaves `monster` and `monster_pub` byte-identical (no
    /// Quality-Time tick). Control in the same fixture: the same call with
    /// the battle decided mints the tick.
    ///
    /// kills: the growth tail run for an input admitted during a battle.
    #[test]
    fn nh_an_input_admitted_in_battle_writes_only_its_intent_row_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.seed_monster(&monster(11, a(), 0));
        w.set_intent(intent_allowing(1, vec![], 0, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                1
            )),
            Ok(()),
            "admitted under the allowance"
        );
        assert_eq!(w.intent_full(1), (vec![MoveInput::Jump], 1, 0));
        assert!(
            w.all_but_intent(1) == rest,
            "monster, monster_pub and every other table unchanged"
        );
        assert_eq!(w.ticks(11), 10, "no Quality-Time tick in battle");
        assert_eq!(fx.writes_to("move_intent"), 1);
        assert_eq!(side_writes(&fx), [0; 5], "no other table written");

        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                2
            )),
            Ok(())
        );
        assert_eq!(
            w.ticks(11),
            11,
            "control: out of battle the same call ticks"
        );
    }

    /// With inputs applied at accept, an `enqueue_move` admitted under the allowance writes the
    /// one `move_intent` row (the turn applied, nothing queued, the allowance spent) and mints no
    /// Quality-Time tick; with the battle decided the same call ticks.
    #[test]
    fn nh_an_input_admitted_in_battle_writes_only_its_intent_row_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.seed_monster(&monster(11, a(), 0));
        w.set_intent(intent_allowing(1, vec![], 0, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(()),
            "admitted under the allowance"
        );
        assert_eq!(w.intent_full(1), (vec![], 1, 0));
        assert_eq!(wo_intent_row(&w, 1).facing, Direction::East, "applied");
        assert!(
            w.all_but_intent(1) == rest,
            "monster, monster_pub and every other table unchanged"
        );
        assert_eq!(w.ticks(11), 10, "no Quality-Time tick in battle");
        assert_eq!(fx.writes_to("move_intent"), 1);
        assert_eq!(side_writes(&fx), [0; 5], "no other table written");

        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::North),
                2
            )),
            Ok(())
        );
        assert_eq!(
            w.ticks(11),
            11,
            "control: out of battle the same call ticks"
        );
    }

    /// An `enqueue_move` admitted under the allowance runs no evolution check: party monster 11
    /// (species 1, level 7) already meets a level-5 edge to species 2 by its stored values, and
    /// this call is timed so that out of battle it mints a Quality-Time tick, which is what
    /// runs the check. In battle the call leaves `monster`, `monster_pub` and
    /// `pending_evolution_notice` byte-identical. Control in the same fixture: with the battle
    /// decided the same call evolves monster 11 into species 2 and queues one notice for its
    /// owner, so the edge is live.
    ///
    /// kills: the in-battle tail skipping the Quality-Time credit but still running the
    /// evolution check on the party.
    #[test]
    fn nh_an_input_admitted_in_battle_runs_no_evolution_check_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id)
            .seed(&SpeciesRow {
                id: 2,
                name: "s2".to_string(),
                tier: 1,
                ..species1()
            });
        fx.table_keyed::<crate::schema::EvolutionPathRow, u32>(
            "evolution_path",
            "from_species",
            |r| r.from_species,
        )
        .seed(&crate::schema::EvolutionPathRow {
            path_id: 1,
            edge_id: 1,
            from_species: 1,
            to_species: 2,
            min_level: 5,
            essence: vec![],
            min_trust_tier: None,
            min_quality_time_tier: None,
            min_nutrition_pct: None,
        });
        let notices = fx
            .table::<crate::schema::PendingEvolutionNotice>(
                "pending_evolution_notice",
                "owner_identity",
                |r| r.owner_identity,
            )
            .writable()
            .unique();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.seed_monster(&monster(11, a(), 0));
        w.set_intent(intent_allowing(1, vec![], 0, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                1
            )),
            Ok(()),
            "admitted under the allowance"
        );
        assert_eq!(w.intent_full(1), (vec![MoveInput::Jump], 1, 0));
        assert!(
            w.all_but_intent(1) == rest,
            "monster, monster_pub and every other table unchanged"
        );
        assert!(notices.rows().is_empty(), "no evolution notice in battle");
        assert_eq!(side_writes(&fx), [0; 5], "no other table written");

        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                2
            )),
            Ok(())
        );
        let evolved = w
            .monsters
            .rows()
            .into_iter()
            .find(|m| m.monster_id == 11)
            .expect("monster row");
        assert_eq!(
            evolved.species_id, 2,
            "control: out of battle the same call evolves monster 11"
        );
        type Queued = (Identity, Vec<(u64, u32, u32)>);
        let queued: Vec<Queued> = notices
            .rows()
            .into_iter()
            .map(|n| {
                (
                    n.owner_identity,
                    n.entries
                        .iter()
                        .map(|e| (e.monster_id, e.from_species, e.to_species))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            queued,
            vec![(a(), vec![(11, 1, 2)])],
            "control: one notice for the owner"
        );
    }

    /// With inputs applied at accept, an `enqueue_move` admitted under the allowance runs no
    /// evolution check: monster 11 meets a live level-5 edge, yet `monster`, `monster_pub` and
    /// `pending_evolution_notice` stay byte-identical. With the battle decided the same call
    /// evolves monster 11 and queues one notice.
    #[test]
    fn nh_an_input_admitted_in_battle_runs_no_evolution_check_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        fx.table_keyed::<SpeciesRow, u32>("species_row", "id", |r| r.id)
            .seed(&SpeciesRow {
                id: 2,
                name: "s2".to_string(),
                tier: 1,
                ..species1()
            });
        fx.table_keyed::<crate::schema::EvolutionPathRow, u32>(
            "evolution_path",
            "from_species",
            |r| r.from_species,
        )
        .seed(&crate::schema::EvolutionPathRow {
            path_id: 1,
            edge_id: 1,
            from_species: 1,
            to_species: 2,
            min_level: 5,
            essence: vec![],
            min_trust_tier: None,
            min_quality_time_tier: None,
            min_nutrition_pct: None,
        });
        let notices = fx
            .table::<crate::schema::PendingEvolutionNotice>(
                "pending_evolution_notice",
                "owner_identity",
                |r| r.owner_identity,
            )
            .writable()
            .unique();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.seed_monster(&monster(11, a(), 0));
        w.set_intent(intent_allowing(1, vec![], 0, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(()),
            "admitted under the allowance"
        );
        assert_eq!(w.intent_full(1), (vec![], 1, 0));
        assert!(
            w.all_but_intent(1) == rest,
            "monster, monster_pub and every other table unchanged"
        );
        assert!(notices.rows().is_empty(), "no evolution notice in battle");
        assert_eq!(side_writes(&fx), [0; 5], "no other table written");

        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::North),
                2
            )),
            Ok(())
        );
        let evolved = w
            .monsters
            .rows()
            .into_iter()
            .find(|m| m.monster_id == 11)
            .expect("monster row");
        assert_eq!(
            evolved.species_id, 2,
            "control: out of battle the same call evolves monster 11"
        );
        type Queued = (Identity, Vec<(u64, u32, u32)>);
        let queued: Vec<Queued> = notices
            .rows()
            .into_iter()
            .map(|n| {
                (
                    n.owner_identity,
                    n.entries
                        .iter()
                        .map(|e| (e.monster_id, e.from_species, e.to_species))
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            queued,
            vec![(a(), vec![(11, 1, 2)])],
            "control: one notice for the owner"
        );
    }

    /// With allowance left, a stale seq in battle answers `"stale seq"` from both reducers and
    /// spends nothing: the world is byte-identical. The next fresh call is admitted and spends
    /// the one unit.
    ///
    /// kills: the stale check answered by the battle refusal while allowance is left; the
    /// allowance spent before the seq guard.
    #[test]
    fn nh_a_stale_seq_in_battle_answers_stale_seq_and_spends_nothing_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![], 5, 1));
        w.battles.seed(&battle(1, a(), b(), BattleOutcome::Ongoing));
        let before = w.whole();
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 5)),
            Err("stale seq".to_string()),
            "enqueue_move"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Jump, 4)),
            Err("stale seq".to_string()),
            "set_move"
        );
        assert!(w.whole() == before, "refused before any write");
        assert_eq!(fx.writes_to("move_intent"), 0);

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 6)),
            Ok(()),
            "the next fresh seq is admitted"
        );
        assert_eq!(w.intent_full(1), (vec![MoveInput::Jump], 6, 0));
    }

    /// With inputs applied at accept and allowance left, a stale seq in battle answers
    /// `"stale seq"` from both reducers and spends nothing; the next fresh call is applied and
    /// spends the one unit.
    #[test]
    fn nh_a_stale_seq_in_battle_answers_stale_seq_and_spends_nothing_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![], 5, 1));
        w.battles.seed(&battle(1, a(), b(), BattleOutcome::Ongoing));
        let before = w.whole();
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 5)),
            Err("stale seq".to_string()),
            "enqueue_move"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Jump, 4)),
            Err("stale seq".to_string()),
            "set_move"
        );
        assert!(w.whole() == before, "refused before any write");
        assert_eq!(fx.writes_to("move_intent"), 0);

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                6
            )),
            Ok(()),
            "the next fresh seq is admitted"
        );
        assert_eq!(w.intent_full(1), (vec![], 6, 0));
        assert_eq!(wo_intent_row(&w, 1).facing, Direction::East, "applied");
    }

    /// With allowance left, a full queue in battle answers `"queue full"` and spends nothing:
    /// the world is byte-identical. The next valid call (`set_move`, which replaces the queue)
    /// is admitted and spends the one unit.
    ///
    /// kills: the cap check answered by the battle refusal while allowance is left; the
    /// allowance spent before the cap check.
    #[test]
    fn nh_a_full_queue_in_battle_answers_queue_full_and_spends_nothing_wr261204j_3() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(
            1,
            vec![MoveInput::Jump, MoveInput::Jump],
            5,
            1,
        ));
        w.battles.seed(&battle(1, a(), b(), BattleOutcome::Ongoing));
        let before = w.whole();
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 6)),
            Err("queue full".to_string())
        );
        assert!(w.whole() == before, "refused before any write");
        assert_eq!(fx.writes_to("move_intent"), 0);

        let north = MoveInput::Step(Direction::North);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, north, 6)),
            Ok(()),
            "the next valid call is admitted"
        );
        assert_eq!(w.intent_full(1), (vec![north], 6, 0));
    }

    /// `clear_queue` stays open in battle and neither spends nor refunds the allowance: with
    /// allowance 1 it empties the queue, takes the seq and leaves 1, writing only its own row.
    /// A later input is admitted exactly once.
    ///
    /// kills: `clear_queue` spending (the later input refused) or refunding (a second later
    /// input admitted); `clear_queue` gaining the battle refusal.
    #[test]
    fn nh_clear_queue_in_battle_neither_spends_nor_refunds_the_allowance_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![MoveInput::Jump], 5, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 7)), Ok(()));
        assert_eq!(
            w.intent_full(1),
            (vec![], 7, 1),
            "emptied, seq taken, kept 1"
        );
        assert!(w.all_but_intent(1) == rest, "nothing else written");

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 8)),
            Ok(()),
            "the allowance left is still there"
        );
        assert_eq!(w.intent_full(1), (vec![MoveInput::Jump], 8, 0));
        let before = w.whole();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 9)),
            Err(REJECT_IN_BATTLE.to_string()),
            "and it was one unit, not two"
        );
        assert!(w.whole() == before, "refused before any write");
    }

    /// With inputs applied at accept, `clear_queue` in battle neither spends nor refunds the
    /// allowance: with allowance 1 it empties the queue, takes the seq and leaves 1; the next
    /// input is applied once and the one after it is refused.
    #[test]
    fn nh_clear_queue_in_battle_neither_spends_nor_refunds_the_allowance_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![MoveInput::Jump], 5, 1));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest = w.all_but_intent(1);
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 7)), Ok(()));
        assert_eq!(
            w.intent_full(1),
            (vec![], 7, 1),
            "emptied, seq taken, kept 1"
        );
        assert!(w.all_but_intent(1) == rest, "nothing else written");

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                8
            )),
            Ok(()),
            "the allowance left is still there"
        );
        assert_eq!(w.intent_full(1), (vec![], 8, 0));
        assert_eq!(wo_intent_row(&w, 1).facing, Direction::East, "applied");
        let before = w.whole();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::North),
                9
            )),
            Err(REJECT_IN_BATTLE.to_string()),
            "and it was one unit, not two"
        );
        assert!(w.whole() == before, "refused before any write");
    }

    /// A battler with no `move_intent` row has no allowance, in every battle role: both
    /// reducers answer the battle refusal and no row is seeded (the world byte-identical).
    /// Control: with the row in place, holding allowance 1, the same call is admitted.
    ///
    /// kills: the row seeded before the battle check; a missing row read as allowance left.
    #[test]
    fn nh_a_battler_without_an_intent_row_is_refused_and_no_row_is_seeded_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            assert_eq!(
                w.intents.remove(1),
                1,
                "{label}: PRECONDITION: no intent row"
            );
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Jump, 2)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move"
            );
            assert!(w.whole() == before, "{label}: refused before any write");
            assert!(w.intents.rows().is_empty(), "{label}: no row seeded");
            assert_eq!(fx.writes_to("move_intent"), 0, "{label}");

            w.intents.seed(&intent_allowing(1, vec![], 0, 1));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Ok(()),
                "{label}: control: the row with allowance 1 admits the call"
            );
            assert_eq!(
                w.intent_full(1),
                (vec![MoveInput::Jump], 1, 0),
                "{label}: control"
            );
        }
    }

    /// With inputs applied at accept, a battler with no `move_intent` row is refused by both
    /// reducers in every battle role and no row is seeded. Control: with the row in place,
    /// holding allowance 1, the call is applied and spends it.
    #[test]
    fn nh_a_battler_without_an_intent_row_is_refused_and_no_row_is_seeded_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            assert_eq!(
                w.intents.remove(1),
                1,
                "{label}: PRECONDITION: no intent row"
            );
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Jump, 2)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move"
            );
            assert!(w.whole() == before, "{label}: refused before any write");
            assert!(w.intents.rows().is_empty(), "{label}: no row seeded");
            assert_eq!(fx.writes_to("move_intent"), 0, "{label}");

            w.intents.seed(&intent_allowing(1, vec![], 0, 1));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                    ctx,
                    MoveInput::Face(Direction::East),
                    1
                )),
                Ok(()),
                "{label}: control: the row with allowance 1 admits the call"
            );
            assert_eq!(w.intent_full(1), (vec![], 1, 0), "{label}: control");
            assert_eq!(
                wo_intent_row(&w, 1).facing,
                Direction::East,
                "{label}: control: applied"
            );
        }
    }

    /// Outside an Ongoing battle intake is free and the allowance is neither read nor changed:
    /// with a decided battle and allowance 0, with a decided battle and a leftover 2, and with
    /// no battle and a leftover 2, three admitted calls in a row leave it at its seeded value. Control:
    /// the same call while the battle is Ongoing spends one unit, and once the battle is decided
    /// the next calls leave the rest.
    ///
    /// kills: the allowance read (a refusal at 0) or spent outside an ongoing battle; a
    /// decided battle read as ongoing.
    #[test]
    fn nh_intake_outside_an_ongoing_battle_leaves_the_allowance_alone_wr261204j_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let north = MoveInput::Step(Direction::North);
        let arms: [(&str, Option<BattleOutcome>, u8); 3] = [
            (
                "a decided battle, allowance 0",
                Some(BattleOutcome::SideAWins),
                0,
            ),
            (
                "a decided battle, leftover 2",
                Some(BattleOutcome::SideBWins),
                2,
            ),
            ("no battle, leftover 2", None, 2),
        ];
        for (label, outcome, allowance) in arms {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.set_intent(intent_allowing(1, vec![], 0, allowance));
            if let Some(outcome) = outcome {
                w.battles
                    .seed(&battle(1, a(), crate::WILD_IDENTITY, outcome));
            }
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
                Ok(()),
                "{label}: call 1"
            );
            assert_eq!(w.allowance(1), allowance, "{label}: call 1");
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, north, 2)),
                Ok(()),
                "{label}: call 2"
            );
            assert_eq!(w.allowance(1), allowance, "{label}: call 2");
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 3)),
                Ok(()),
                "{label}: call 3"
            );
            assert_eq!(
                w.intent_full(1),
                (vec![north, MoveInput::Jump], 3, allowance),
                "{label}: call 3"
            );
        }

        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![], 0, 2));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 1)),
            Ok(())
        );
        assert_eq!(
            w.allowance(1),
            1,
            "control: an ongoing battle spends one unit"
        );
        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, north, 2)),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, 3)),
            Ok(())
        );
        assert_eq!(
            w.intent_full(1),
            (vec![north, MoveInput::Jump], 3, 1),
            "control: decided, the rest is left alone"
        );
    }

    /// With inputs applied at accept, intake outside an ongoing battle neither reads nor changes
    /// the allowance: three applied calls leave it at its seeded value (a decided battle with 0, a
    /// decided battle with 2, no battle with 2). Control: an ongoing battle spends one unit, and
    /// once it is decided the next calls leave the rest.
    #[test]
    fn nh_intake_outside_an_ongoing_battle_leaves_the_allowance_alone_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let east = MoveInput::Face(Direction::East);
        let north = MoveInput::Face(Direction::North);
        let west = MoveInput::Face(Direction::West);
        let arms: [(&str, Option<BattleOutcome>, u8); 3] = [
            (
                "a decided battle, allowance 0",
                Some(BattleOutcome::SideAWins),
                0,
            ),
            (
                "a decided battle, leftover 2",
                Some(BattleOutcome::SideBWins),
                2,
            ),
            ("no battle, leftover 2", None, 2),
        ];
        for (label, outcome, allowance) in arms {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.set_intent(intent_allowing(1, vec![], 0, allowance));
            if let Some(outcome) = outcome {
                w.battles
                    .seed(&battle(1, a(), crate::WILD_IDENTITY, outcome));
            }
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
                Ok(()),
                "{label}: call 1"
            );
            assert_eq!(w.allowance(1), allowance, "{label}: call 1");
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, north, 2)),
                Ok(()),
                "{label}: call 2"
            );
            assert_eq!(w.allowance(1), allowance, "{label}: call 2");
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, west, 3)),
                Ok(()),
                "{label}: call 3"
            );
            assert_eq!(w.intent_full(1), (vec![], 3, allowance), "{label}: call 3");
            assert_eq!(
                wo_intent_row(&w, 1).facing,
                Direction::West,
                "{label}: applied"
            );
        }

        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.set_intent(intent_allowing(1, vec![], 0, 2));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            w.allowance(1),
            1,
            "control: an ongoing battle spends one unit"
        );
        assert_eq!(w.battles.remove(a()), 1);
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::SideAWins,
        ));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, north, 2)),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, west, 3)),
            Ok(())
        );
        assert_eq!(
            w.intent_full(1),
            (vec![], 3, 1),
            "control: decided, the rest is left alone"
        );
    }

    /// The `enqueue_move` growth tail credits Quality Time to
    /// every party monster EXCEPT one escrowed in an active trade offer, in
    /// either trade role, and never rejects the move. Positive control: the
    /// identical non-escrowed party member ticks in the same call.
    ///
    /// kills: the escrow skip deleted / initiator-role-only / counterparty-
    /// role-only / the move rejected instead of the monster skipped.
    #[test]
    fn nh_enqueue_move_growth_tail_skips_trade_escrowed_party_monsters() {
        for (label, as_initiator) in [("initiator", true), ("counterparty", false)] {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.seed_monster(&monster(11, a(), 0));
            w.seed_monster(&monster(12, a(), 1));
            let mut t = if as_initiator {
                offer(1, a(), b())
            } else {
                offer(1, b(), a())
            };
            if as_initiator {
                t.initiator_monster_ids = vec![12];
            } else {
                t.counterparty_monster_ids = vec![12];
            }
            w.offers.seed(&t);
            assert_eq!(
                fx.run_as_at(a(), at(T0 + QT_TICK_MS), |ctx| enqueue_move(
                    ctx,
                    MoveInput::Jump,
                    1
                )),
                Ok(()),
                "{label}: a pending offer never freezes the player"
            );
            assert_eq!(w.ticks(11), 11, "{label}: the free party member ticks");
            assert_eq!(w.ticks(12), 10, "{label}: the escrowed monster does not");
        }
    }

    /// ADR-0020/0066 server-authoritative warp: a PLAYER whose drained step
    /// lands on a shipped warp tile arrives Idle on the destination zone and
    /// tile with its queue cleared; an NPC (a character with no `player` row,
    /// ADR-0070 `unwrap_or(true)`) taking the same step stays on the warp tile
    /// in its home zone. The warp only fires on an actual move (a bump never
    /// warps). Uses the first shipped warp whose approach tile is walkable.
    ///
    /// kills: the warp branch deleted / `skip_warp` inverted / the moved-guard
    /// inverted (warp on bump only) / the NPC default flipped.
    #[test]
    fn nh_movement_tick_warps_a_player_but_never_an_npc() {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let dirs = [
            (Direction::North, Direction::South),
            (Direction::South, Direction::North),
            (Direction::East, Direction::West),
            (Direction::West, Direction::East),
        ];
        let (zone, warp, start, dir) = zone_maps
            .iter()
            .flat_map(|def| def.warps.iter().map(move |w| (def.zone_id, w.clone())))
            .find_map(|(zone, w)| {
                let map = game_core::map_for(zone, zone_maps).ok()?;
                dirs.iter().find_map(|&(dir, back)| {
                    let start = w.from.step(back);
                    (map.is_walkable(start) && map.warp_at(start).is_none()).then_some((
                        zone,
                        w.clone(),
                        start,
                        dir,
                    ))
                })
            })
            .expect("shipped content has a warp with a walkable, non-warp approach tile");
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = || MovementTickSchedule {
            id: 1,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        let at_start = |entity_id: u64| Character {
            zone_id: zone,
            tile_x: start.x,
            tile_y: start.y,
            ..character(
                entity_id,
                vec![MoveInput::Step(dir), MoveInput::Jump],
                ActionState::Idle,
            )
        };

        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, at_start(1));
        w.chars.seed(&at_start(2)); // an NPC: no player row
        assert_eq!(
            fx.run_as_at(module, at(T0), |ctx| movement_tick(ctx, sched())),
            Ok(())
        );
        let player = w.character(1);
        assert_eq!(
            (player.zone_id, player.tile_x, player.tile_y),
            (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
            "the player arrives on the warp's destination"
        );
        assert!(
            player.move_queue.is_empty(),
            "queued moves are cleared across the zone boundary"
        );
        assert_eq!(
            w.intent(1),
            (vec![], 0),
            "the private queue is cleared with the published one"
        );
        assert_eq!(player.action, ActionState::Idle, "and it arrives Idle");
        let npc = w.character(2);
        assert_eq!(
            (npc.zone_id, npc.tile_x, npc.tile_y),
            (zone, warp.from.x, warp.from.y),
            "an NPC walks onto the warp tile but never leaves its home zone"
        );
    }

    /// A battler's drained step onto a shipped warp tile warps it, in either battle role: it
    /// arrives Idle on the destination zone and tile, both queues empty with the seq kept, the
    /// destination zone armed, and its lock allowance unchanged (1).
    ///
    /// kills: the warp skipped for a battler; the battler's drain skipped; the warp resetting
    /// or spending the allowance; the destination left unarmed.
    #[test]
    fn nh_a_battlers_step_onto_a_warp_tile_warps_it_and_keeps_its_allowance_wr261204j_1() {
        let (zone, warp, start, dir) = sr10_warp();
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        for (label, player, opponent) in [
            ("side A vs wild", a(), crate::WILD_IDENTITY),
            ("side B (PvP opponent)", b(), a()),
        ] {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    zone_id: zone,
                    tile_x: start.x,
                    tile_y: start.y,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(intent_allowing(
                1,
                vec![MoveInput::Step(dir), MoveInput::Jump],
                5,
                1,
            ));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let sched = MovementTickSchedule {
                id: 1,
                zone_id: zone,
                scheduled_at: ScheduleAt::Time(at(T0)),
            };
            assert_eq!(
                fx.run_as_at(module, at(T0), |ctx| movement_tick(ctx, sched)),
                Ok(()),
                "{label}"
            );
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y, ch.action),
                (
                    warp.to_zone,
                    warp.to_tile.x,
                    warp.to_tile.y,
                    ActionState::Idle
                ),
                "{label}: arrives Idle on the warp's destination"
            );
            assert_eq!(
                w.published(1),
                (vec![], 5),
                "{label}: published queue cleared"
            );
            assert_eq!(
                w.intent_full(1),
                (vec![], 5, 1),
                "{label}: private queue cleared, seq and allowance kept"
            );
            assert!(
                w.armed().iter().any(|&(z, _)| z == warp.to_zone),
                "{label}: the destination zone is armed: {:?}",
                w.armed()
            );
        }
    }

    // -----------------------------------------------------------------------
    // The private intent row and its one publisher, `movement_tick`.
    //
    // The move reducers write `move_intent` only; the tick copies the private
    // `(queue, last_input_seq)` onto `character.(move_queue, acked_seq)` in the
    // write that carries the position, and writes nothing when the published
    // pair is already current. `Fixture::writes_to` counts write CALLS, so a
    // byte-identical update (which a subscriber would still be sent) is seen.
    // -----------------------------------------------------------------------

    /// `publish_intent` is the one copy from the private pair onto the character
    /// row. An equal pair returns false and leaves the row alone; a queue-only
    /// and a seq-only difference each return true and land both values.
    ///
    /// kills: the changed flag constant true (a write every tick) or constant
    /// false (never published) / `||` -> `&&` in the comparison / either
    /// assignment dropped / either comparison dropped.
    #[test]
    fn publish_intent_reports_and_applies_only_a_real_change() {
        let q = vec![MoveInput::Step(Direction::East), MoveInput::Jump];
        let base = || Character {
            acked_seq: 4,
            ..character(1, q.clone(), ActionState::Walking)
        };
        let bytes = |c: &Character| to_vec(c).unwrap();

        let mut row = base();
        assert!(!publish_intent(&mut row, &q, 4), "equal pair");
        assert!(bytes(&row) == bytes(&base()), "equal pair: row untouched");

        let mut row = base();
        assert!(publish_intent(&mut row, &q[1..], 4), "queue differs");
        assert_eq!(
            (row.move_queue.clone(), row.acked_seq),
            (q[1..].to_vec(), 4)
        );

        let mut row = base();
        assert!(publish_intent(&mut row, &q, 5), "seq differs");
        assert_eq!((row.move_queue.clone(), row.acked_seq), (q.clone(), 5));

        let mut row = base();
        assert!(publish_intent(&mut row, &[], 9), "both differ");
        assert_eq!((row.move_queue.clone(), row.acked_seq), (vec![], 9));
        let untouched = Character {
            move_queue: vec![],
            acked_seq: 9,
            ..base()
        };
        assert!(
            bytes(&row) == bytes(&untouched),
            "only the published pair is written"
        );
    }

    /// `seed_intent` builds the row for a character that has none from the
    /// character alone: its key, a copy of the queue the character publishes,
    /// and `last_input_seq == character.acked_seq`, for a non-empty and an empty
    /// queue and for seqs 0, 1, 7 and `u64::MAX`. A seeded row holds no lock allowance.
    ///
    /// kills: a constant or a zero seq / a seq off by one / an empty queue
    /// written for a non-empty one / a queue other than the character's / the
    /// wrong entity id.
    #[test]
    fn seed_intent_reads_the_entity_the_published_queue_and_the_acked_seq() {
        let walking = vec![MoveInput::Jump, MoveInput::Step(Direction::West)];
        let facing = vec![MoveInput::Face(Direction::North)];
        for (entity_id, queue) in [(41, walking), (77, facing), (5, Vec::new())] {
            for acked_seq in [0, 1, 7, u64::MAX] {
                let ch = Character {
                    acked_seq,
                    ..character(entity_id, queue.clone(), ActionState::Idle)
                };
                let got = seed_intent(&ch);
                assert_eq!(
                    (
                        got.entity_id,
                        got.queue,
                        got.last_input_seq,
                        got.lock_allowance
                    ),
                    (entity_id, queue.clone(), acked_seq, 0),
                    "entity {entity_id}, queue {queue:?}, acked_seq {acked_seq}: no allowance"
                );
                assert_eq!(
                    (ch.entity_id, ch.move_queue.clone(), ch.acked_seq),
                    (entity_id, queue.clone(), acked_seq),
                    "the character is read, not changed"
                );
            }
        }
    }

    /// A plain zone-0 tile whose step in the returned direction lands on another
    /// plain tile, and a module-run zone-0 tick.
    struct Walk {
        start: game_core::TilePos,
        dir: Direction,
    }

    impl Walk {
        fn new() -> Self {
            let (start, dir) = bt16_approach(false);
            Self { start, dir }
        }
        fn step(&self) -> MoveInput {
            MoveInput::Step(self.dir)
        }
        /// A character standing on the start tile, publishing `(queue, acked_seq)`.
        fn character(&self, queue: Vec<MoveInput>, acked_seq: u64) -> Character {
            Character {
                tile_x: self.start.x,
                tile_y: self.start.y,
                acked_seq,
                ..character(1, queue, ActionState::Idle)
            }
        }
        /// What game-core says `input` does to `before` at `now`.
        fn after(before: &Character, input: MoveInput, now: i64) -> game_core::CharacterState {
            let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
            game_core::apply_move(
                &crate::marshal::char_state(before),
                input,
                map,
                game_core::Millis(now),
            )
        }
        fn tick(fx: &Fixture, now: i64) {
            let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
            let sched = MovementTickSchedule {
                id: 1,
                zone_id: 0,
                scheduled_at: ScheduleAt::Time(at(now)),
            };
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched)),
                Ok(())
            );
        }
    }

    /// `(character, move_intent)` write calls since the last `Walk::tick`.
    fn tick_writes(fx: &Fixture) -> (u32, u32) {
        (fx.writes_to("character"), fx.writes_to("move_intent"))
    }

    fn state_of(c: &Character) -> game_core::CharacterState {
        crate::marshal::char_state(c)
    }

    /// A drain is ONE character write carrying the new position, the post-drain
    /// queue and the ack, and that published pair equals the intent row. Two
    /// queued inputs accepted as seqs 3 and 7 publish the high-water seq 7 with
    /// the first drain already, and again with the second.
    ///
    /// kills: the position and the queue split over two writes / the queue or
    /// the ack not published on the drain / the pre-drain queue published / the
    /// ack published as the drained input's own seq / the intent row not
    /// written back (the same step drains twice).
    #[test]
    fn nh_a_drain_publishes_position_queue_and_ack_in_one_character_write() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        for seq in [3, 7] {
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, walk.step(), seq)),
                Ok(())
            );
        }
        assert_eq!(w.published(1), (vec![], 0), "nothing published at accept");

        let before = w.character(1);
        let want = Walk::after(&before, walk.step(), T0 + 100);
        assert_ne!(want.pos, state_of(&before).pos, "fixture: the step moves");
        Walk::tick(&fx, T0 + 100);
        assert_eq!(tick_writes(&fx), (1, 1), "first drain");
        assert!(state_of(&w.character(1)) == want, "first drain: the step");
        assert_eq!(w.intent(1), (vec![walk.step()], 7), "first drain");
        assert_eq!(w.published(1), w.intent(1), "first drain: published");

        let before = w.character(1);
        let want = Walk::after(&before, walk.step(), T0 + 200);
        Walk::tick(&fx, T0 + 200);
        assert_eq!(tick_writes(&fx), (1, 1), "second drain");
        assert!(state_of(&w.character(1)) == want, "second drain: the step");
        assert_eq!(w.intent(1), (vec![], 7), "second drain");
        assert_eq!(w.published(1), w.intent(1), "second drain: published");
    }

    /// A held walk costs exactly one character write per step. Once the queue is
    /// empty the next tick writes once more (Walking -> Idle), and every tick
    /// after that, with the published pair current, writes nothing at all.
    ///
    /// kills: an unconditional publish write in the empty-queue arm / a second
    /// character write per step / an intent write on an idle tick.
    #[test]
    fn nh_a_held_walk_is_one_character_write_per_step_and_an_idle_tick_is_none() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        // Held key: one input accepted per step, drained by the next tick. The
        // walk goes out and back between the two plain tiles, so every step moves.
        let back = MoveInput::Step(match walk.dir {
            Direction::North => Direction::South,
            Direction::South => Direction::North,
            Direction::East => Direction::West,
            Direction::West => Direction::East,
        });
        for (n, seq) in (1u64..=4).enumerate() {
            let now = T0 + 100 * (n as i64 + 1);
            let input = if n % 2 == 0 { walk.step() } else { back };
            assert_eq!(
                fx.run_as_at(a(), at(now - 50), |ctx| enqueue_move(ctx, input, seq)),
                Ok(())
            );
            let before = state_of(&w.character(1)).pos;
            Walk::tick(&fx, now);
            assert_eq!(tick_writes(&fx), (1, 1), "step {seq}");
            assert_ne!(state_of(&w.character(1)).pos, before, "step {seq} moved");
            assert_eq!(w.published(1), (vec![], seq), "step {seq}");
        }
        assert_ne!(w.character(1).action, ActionState::Idle, "mid-walk");
        Walk::tick(&fx, T0 + 500);
        assert_eq!(tick_writes(&fx), (1, 0), "the action settles to Idle once");
        assert_eq!(w.character(1).action, ActionState::Idle);
        for n in 6..9 {
            Walk::tick(&fx, T0 + 100 * n);
            assert_eq!(tick_writes(&fx), (0, 0), "idle and published: tick {n}");
        }
        assert_eq!(w.published(1), (vec![], 4));
    }

    /// A battler's ticks write its character row once per change and then nothing: the
    /// queued step drains in one character write (position, empty queue, ack), the next tick
    /// settles it to Idle once, later ticks write nothing. A `clear_queue` in the battle
    /// reaches the owner on the next tick through the empty-queue arm, once.
    ///
    /// kills: the battler's drain skipped; a publish written on every tick in battle; the
    /// empty-queue arm not publishing a seq-only change.
    #[test]
    fn nh_a_battlers_tick_writes_its_row_once_per_change_then_is_silent_wr261204j_1() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        w.set_intent(intent(1, vec![walk.step()], 9));
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let want = Walk::after(&w.character(1), walk.step(), T0 + 100);
        assert_ne!(
            want.pos,
            state_of(&w.character(1)).pos,
            "fixture: the step moves"
        );

        Walk::tick(&fx, T0 + 100);
        assert_eq!(tick_writes(&fx), (1, 1), "the step drains in one write");
        assert!(state_of(&w.character(1)) == want, "the step is applied");
        assert_eq!(w.published(1), (vec![], 9));
        Walk::tick(&fx, T0 + 200);
        assert_eq!(tick_writes(&fx), (1, 0), "the action settles to Idle once");
        assert_eq!(w.character(1).action, ActionState::Idle);
        for n in 3..5 {
            Walk::tick(&fx, T0 + 100 * n);
            assert_eq!(tick_writes(&fx), (0, 0), "tick {n} in battle is silent");
        }

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 450), |ctx| clear_queue(ctx, 10)),
            Ok(())
        );
        Walk::tick(&fx, T0 + 500);
        assert_eq!(tick_writes(&fx), (1, 0), "the cancel is published");
        assert_eq!(w.published(1), (vec![], 10));
        Walk::tick(&fx, T0 + 600);
        assert_eq!(tick_writes(&fx), (0, 0));
    }

    /// `set_move` and `clear_queue` reach the owner through the tick like any
    /// other intent. A replaced queue is drained and published with its seq; a
    /// cancel on an already-empty queue still publishes its ack (seq-only
    /// change), once.
    ///
    /// kills: the tick reading the published queue instead of the private one
    /// (the replaced input never drains) / a seq-only change not published.
    #[test]
    fn nh_set_move_and_clear_queue_are_published_by_the_next_tick() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        // Published and private: one stale Jump. set_move replaces it privately.
        w.join(a(), 1, walk.character(vec![MoveInput::Jump], 2));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, walk.step(), 7)),
            Ok(())
        );
        assert_eq!(w.published(1), (vec![MoveInput::Jump], 2));
        let want = Walk::after(&w.character(1), walk.step(), T0 + 100);
        Walk::tick(&fx, T0 + 100);
        assert_eq!(tick_writes(&fx), (1, 1));
        assert!(
            state_of(&w.character(1)) == want,
            "the replacing step is the one drained"
        );
        assert_eq!(w.published(1), (vec![], 7));

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 150), |ctx| clear_queue(ctx, 8)),
            Ok(())
        );
        assert_eq!(w.published(1), (vec![], 7), "not published at accept");
        Walk::tick(&fx, T0 + 200);
        assert_eq!(w.published(1), (vec![], 8), "the ack advances");
        assert_eq!(w.intent(1), (vec![], 8));
        assert_eq!(fx.writes_to("move_intent"), 0);
        Walk::tick(&fx, T0 + 300);
        assert_eq!(tick_writes(&fx), (0, 0));
    }

    /// A warp is ONE character write: destination zone and tile, Idle, the
    /// emptied queue and the ack together, with the private queue cleared in
    /// the same tick.
    ///
    /// kills: the ack or the empty queue left off the warp row / a second
    /// character write for the warp / the private queue surviving the warp (the
    /// leftover input drains in the destination zone).
    #[test]
    fn nh_a_warp_is_one_character_write_with_zone_tile_queue_and_ack() {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let dirs = [
            (Direction::North, Direction::South),
            (Direction::South, Direction::North),
            (Direction::East, Direction::West),
            (Direction::West, Direction::East),
        ];
        let (zone, warp, start, dir) = zone_maps
            .iter()
            .flat_map(|def| def.warps.iter().map(move |w| (def.zone_id, w.clone())))
            .find_map(|(zone, w)| {
                let map = game_core::map_for(zone, zone_maps).ok()?;
                dirs.iter().find_map(|&(dir, back)| {
                    let start = w.from.step(back);
                    (map.is_walkable(start) && map.warp_at(start).is_none()).then_some((
                        zone,
                        w.clone(),
                        start,
                        dir,
                    ))
                })
            })
            .expect("shipped content has a warp with a walkable, non-warp approach tile");
        let fx = fixture();
        let w = world(&fx);
        let queued = vec![MoveInput::Step(dir), MoveInput::Jump];
        w.join(
            a(),
            1,
            Character {
                zone_id: zone,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.set_intent(intent(1, queued, 5));
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = MovementTickSchedule {
            id: 1,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(module, at(T0), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
        assert_eq!(tick_writes(&fx), (1, 1));
        let ch = w.character(1);
        assert_eq!(
            (ch.zone_id, ch.tile_x, ch.tile_y, ch.action),
            (
                warp.to_zone,
                warp.to_tile.x,
                warp.to_tile.y,
                ActionState::Idle
            )
        );
        assert_eq!(w.published(1), (vec![], 5));
        assert_eq!(w.intent(1), (vec![], 5));
    }

    /// An NPC (a character with no `player` and no `move_intent` row) in a zone a
    /// player stands in costs the tick one intent lookup and nothing else: no write on either table, no
    /// intent row created, and no `player` lookup. One whose action is not Idle
    /// is normalised with a single character write.
    ///
    /// The index-name half relies on one process per test (nextest), as
    /// `enqueue_move_without_a_party_reads_no_trade_offer_index_ts0b` does.
    ///
    /// kills: an intent row seeded for every character with none / an
    /// unconditional write in the no-intent arm / the player lookup hoisted
    /// above the intent lookup / the Idle normalise dropped from that arm.
    #[test]
    fn nh_an_npc_tick_is_one_intent_miss_and_no_write() {
        let fx = fixture();
        let w = world(&fx);
        w.bystander(0);
        w.chars.seed(&character(2, vec![], ActionState::Idle));
        Walk::tick(&fx, T0 + 100);
        assert_eq!(tick_writes(&fx), (0, 0));
        let only_the_bystander =
            |w: &World<'_>| w.intents.rows().iter().map(|i| i.entity_id).eq([BYSTANDER]);
        assert!(only_the_bystander(&w), "no intent row is created");
        let asked = fx.requested_indexes();
        assert!(
            asked.iter().any(|n| n == "move_intent_entity_id_idx_btree"),
            "the tick looked the intent row up: {asked:?}"
        );
        assert!(
            !asked.iter().any(|n| n == "player_entity_id_idx_btree"),
            "an idle NPC costs no player lookup: {asked:?}"
        );

        w.chars.seed(&character(3, vec![], ActionState::Walking));
        Walk::tick(&fx, T0 + 200);
        assert_eq!(
            tick_writes(&fx),
            (1, 0),
            "only the Walking one is normalised"
        );
        assert_eq!(w.character(3).action, ActionState::Idle);
        assert!(only_the_bystander(&w));
    }

    /// A joined player with NO intent row (a session that pre-dates the table)
    /// gets one from its public rows on its first move call: the published queue
    /// is carried over and the seq guard starts at `character.acked_seq`, so a
    /// seq at or below it is still stale and the next one is accepted. A player
    /// with no character is refused `Err("no character")` with nothing created;
    /// a caller who never joined is refused `Err("not joined")`.
    ///
    /// (This host has no rollback, so the row seeded by a call that then
    /// refuses stays; on a real host that insert rolls back and the next call
    /// seeds the same row again.)
    ///
    /// kills: the seeding branch replaced by an empty row (queued steps lost,
    /// the guard reset to 0) / a guard other than `acked_seq` / the stale check
    /// run before the seed / the no-character refusal dropped.
    #[test]
    fn nh_a_move_call_without_an_intent_row_seeds_it_from_the_public_rows() {
        for acked in [4u64, 9] {
            let fx = fixture();
            let w = world(&fx);
            w.players.seed(&Player {
                identity: a(),
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            w.chars.seed(&Character {
                acked_seq: acked,
                ..character(1, vec![MoveInput::Jump], ActionState::Idle)
            });
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, MoveInput::Jump, acked)),
                Err("stale seq".to_string()),
                "acked {acked}: the character's acked seq is already used"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    acked + 1
                )),
                Ok(()),
                "acked {acked}: the next seq is accepted"
            );
            assert_eq!(
                w.intent(1),
                (
                    vec![MoveInput::Jump, MoveInput::Step(Direction::North)],
                    acked + 1
                ),
                "acked {acked}: the published step is kept ahead of the new one"
            );
            assert_eq!(fx.writes_to("character"), 0, "acked {acked}");
            assert_eq!(fx.writes_to("player"), 0, "acked {acked}");
        }

        let fx = fixture();
        let w = world(&fx);
        w.players.seed(&Player {
            identity: a(),
            entity_id: 1,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 1)),
            Err("no character".to_string())
        );
        assert!(w.intents.rows().is_empty());
        assert_eq!(
            fx.run_as_at(b(), at(T0), |ctx| clear_queue(ctx, 1)),
            Err("not joined".to_string())
        );
        assert_eq!(fx.writes_to("move_intent"), 0);
    }

    /// A character that publishes a queue but has no intent row (a session that
    /// was mid-walk when the table was added) is seeded BY THE TICK and drained
    /// in that same tick: the first published step is applied, the rest stays
    /// queued, and the seq guard is the character's `acked_seq`.
    ///
    /// kills: the tick's seeding arm dropped (the walk freezes until the next
    /// input) / seeded with a seq other than `acked_seq` (the guard moves) /
    /// the seeded row not drained in the same tick.
    #[test]
    fn nh_the_tick_seeds_a_mid_walk_character_that_has_no_intent_row() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.players.seed(&Player {
            identity: a(),
            entity_id: 1,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        w.chars
            .seed(&walk.character(vec![walk.step(), MoveInput::Jump], 6));
        let want = Walk::after(&w.character(1), walk.step(), T0 + 100);
        Walk::tick(&fx, T0 + 100);
        assert!(
            state_of(&w.character(1)) == want,
            "the first step is applied"
        );
        assert_eq!(w.intent(1), (vec![MoveInput::Jump], 6));
        assert_eq!(w.published(1), w.intent(1));
        assert_eq!(fx.writes_to("character"), 1);
    }

    // -----------------------------------------------------------------------
    // bt-16 (BT16.1): the live grass path starts a TACTICAL wild battle.
    //
    // EARS: WHEN a wild encounter triggers on the live movement path, `movement_tick`
    // SHALL start a tactical battle (`tactics::start_wild_tactical`) and no 1v1 battle;
    // the trigger (the zone's Grass rate + level bands, game-core's `resolve_encounter`
    // on the DB `encounter` row) is unchanged; a refused start is a no-op that charges
    // the error limiter only for a genuine fault, and never leaves a half-written battle.
    //
    // Fixture: the tactical world (`tactics_tests::world` — every table the tactical
    // writer reads or writes, the content-version config and the shipped encounter rows)
    // plus the two indexes `movement_tick` reads (`player.entity_id`, `character.zone_id`).
    // Zone 0's `encounter` row is replaced by the case's one-entry table, so the TRIGGER is
    // the test's while the pack / map / wild rolls stay the writer's (from content). The
    // walker's party is the tactics fixture's sturdy level-5 species-1 monster 11, so a
    // one-monster party rolls pack 1 (the pack is clamped to the conscious party).
    // -----------------------------------------------------------------------

    /// A walkable, non-grass, warp-free tile of zone 0 and a direction whose one step lands
    /// on grass (`want_grass`) or on another such plain tile.
    fn bt16_approach(want_grass: bool) -> (game_core::TilePos, Direction) {
        bt16_approach_in(0, want_grass)
    }

    /// `bt16_approach` on the shipped map of `zone`.
    fn bt16_approach_in(zone: u32, want_grass: bool) -> (game_core::TilePos, Direction) {
        use game_core::TilePos;
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map =
            game_core::map_for(zone, zone_maps).unwrap_or_else(|e| panic!("zone {zone}: {e}"));
        let plain = |p: TilePos| map.is_walkable(p) && !map.is_grass(p) && map.warp_at(p).is_none();
        let dirs = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];
        (0..map.height)
            .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
            .filter(|&p| plain(p))
            .find_map(|p| {
                dirs.iter().find_map(|&d| {
                    let n = p.step(d);
                    let ok = if want_grass {
                        map.is_walkable(n) && map.is_grass(n) && map.warp_at(n).is_none()
                    } else {
                        plain(n)
                    };
                    ok.then_some((p, d))
                })
            })
            .unwrap_or_else(|| panic!("zone {zone} has the approach tile"))
    }

    /// Zone 0's always-firing one-entry table: species 1, every level.
    fn bt16_always() -> crate::schema::EncounterRow {
        crate::schema::EncounterRow {
            zone_id: 0,
            kind_rates: vec![1000],
            entries: vec![crate::schema::EncounterEntryRow {
                species_id: 1,
                weight: 1,
                min_level: 1,
                max_level: 100,
            }],
        }
    }

    /// The tactical world + the movement indexes and the `encounter_budget` table (by its owner
    /// and by the character it last counted), with zone 0's encounter row = `table`.
    fn bt16_world(fx: &Fixture, table: crate::schema::EncounterRow) -> tt::World<'_> {
        let w = tt::world(fx);
        let _ = fx.table_keyed::<Player, u64>("player", "entity_id", |r| r.entity_id);
        let _ = fx.table_keyed::<Character, u32>("character", "zone_id", |r| r.zone_id);
        let _ = fx.table_keyed::<crate::schema::EncounterBudget, u64>(
            "encounter_budget",
            "seen_entity_id",
            |r| r.seen_entity_id,
        );
        let _ = bt16_budgets(fx);
        assert_eq!(
            w.encounters.remove(0),
            1,
            "PRECONDITION: the tactical world seeds zone 0's shipped encounter row"
        );
        w.encounters.seed(&table);
        w
    }

    /// Player A (entity 1) standing on `start` with ONE queued step `dir`, and `party`.
    fn bt16_walker(
        w: &tt::World<'_>,
        start: game_core::TilePos,
        dir: Direction,
        party: Vec<Monster>,
    ) {
        w.players.seed(&Player {
            identity: a(),
            entity_id: 1,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        w.characters.seed(&Character {
            zone_id: 0,
            tile_x: start.x,
            tile_y: start.y,
            ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
        });
        w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
        for m in &party {
            w.seed_monster(m);
        }
    }

    /// The tactics fixture's sturdy level-5 species-1 party monster 11 of A.
    fn bt16_lead() -> Monster {
        tt::party_monster(a(), (11, 1, 0, 200))
    }

    /// The `encounter_budget` table, keyed by its owner.
    fn bt16_budgets(fx: &Fixture) -> Handle<'_, crate::schema::EncounterBudget> {
        fx.table::<crate::schema::EncounterBudget>("encounter_budget", "identity", |r| r.identity)
            .writable()
            .unique()
    }

    /// Ready `who`'s countdown to fire: its player row carries the lead's level, and its budget
    /// row (replacing any it has), seen for its character in `zone` at that level, is armed with
    /// no grace and a budget of 1, so its next costed step it can battle on starts a wild battle.
    fn bt16_arm(fx: &Fixture, w: &tt::World<'_>, who: Identity, zone: u32) {
        let level = bt16_lead().level;
        let mut p = w
            .players
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .expect("the walker's player row");
        assert_eq!(w.players.remove(who), 1, "the player row is re-seeded");
        p.lead_level = level;
        w.players.seed(&p);
        let budgets = bt16_budgets(fx);
        budgets.remove(who);
        budgets.seed(&crate::schema::EncounterBudget {
            identity: who,
            budget: 1,
            grace: 0,
            armed: true,
            seen_entity_id: p.entity_id,
            seen_zone: zone,
            seen_lead_level: level,
        });
    }

    /// One zone-0 `movement_tick` at `now`, run as the module (the tactical world's identity).
    fn bt16_tick(fx: &Fixture, now: i64) {
        let sched = MovementTickSchedule {
            id: 1,
            zone_id: 0,
            scheduled_at: ScheduleAt::Time(at(now)),
        };
        assert_eq!(
            fx.run_as_at(tt::module(), at(now), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
    }

    /// The walker's tile after the tick.
    fn bt16_walker_at(w: &tt::World<'_>) -> (i32, i32) {
        let ch = w
            .characters
            .rows()
            .into_iter()
            .find(|c| c.entity_id == 1)
            .expect("the walker's character row");
        (ch.tile_x, ch.tile_y)
    }

    /// Row counts of `[battle, battle_tactical, battle_secret, battle_wild_unit, battle_clock,
    /// battle_unit]` — every table a started battle writes.
    fn bt16_counts(w: &tt::World<'_>) -> [usize; 6] {
        [
            w.battles.rows().len(),
            w.tacticals.rows().len(),
            w.secrets.rows().len(),
            w.wild_units.rows().len(),
            w.clocks.rows().len(),
            w.units.rows().len(),
        ]
    }

    /// BT16.1 — a drained step onto grass whose roll triggers opens exactly ONE tactical wild
    /// battle for the walker: one `battle` anchor (walker vs `WILD_IDENTITY`, the party as side A),
    /// one `battle_tactical` row (`kind: Wild`, `Active` — a one-monster party rolls pack 1, which
    /// auto-deploys), one `battle_secret`, one `battle_wild_unit`, one side-A `battle_clock` for
    /// the walker, the walker's monster on the board as a `battle_unit` — and ZERO `battle_wild`
    /// rows (the retired 1v1 table is never written). Every arm's walker holds a budget row ready
    /// to fire: a floor step, a grass step under a Grass rate of 0, and a grass step whose only
    /// band starts above the lead's level 5 cost nothing, open nothing and leave that row as it
    /// was. The step itself is applied in every arm.
    ///
    /// kills: the grass predicate negated; the 1v1 `begin_encounter` path kept (a `battle_wild`
    /// row, no tactical rows); the step's cost ignoring the rate or the band (rate 0 /
    /// out-of-band arms open a battle); the writer called without the walker's identity.
    #[test]
    fn nh_movement_tick_opens_a_tactical_wild_battle_only_on_a_triggered_grass_step_bt16_1() {
        use crate::schema::{EncounterEntryRow, EncounterRow, SideRow};
        use game_core::tactics::{BattleKind, Phase};
        let above_the_lead = EncounterRow {
            entries: vec![EncounterEntryRow {
                species_id: 1,
                weight: 1,
                min_level: 50,
                max_level: 100,
            }],
            ..bt16_always()
        };
        let arms: [(&str, bool, EncounterRow, bool); 4] = [
            ("a triggered grass step", true, bt16_always(), true),
            ("a floor step", false, bt16_always(), false),
            (
                "a grass step at a Grass rate of 0",
                true,
                EncounterRow {
                    kind_rates: vec![0],
                    ..bt16_always()
                },
                false,
            ),
            (
                "a grass step whose only band starts above the lead's level",
                true,
                above_the_lead,
                false,
            ),
        ];
        for (label, grass, table, opens) in arms {
            let fx = fixture();
            let w = bt16_world(&fx, table);
            let (start, dir) = bt16_approach(grass);
            bt16_walker(&w, start, dir, vec![bt16_lead()]);
            bt16_arm(&fx, &w, a(), 0);
            let armed = tt::row_set(&bt16_budgets(&fx).rows());
            bt16_tick(&fx, T0);
            let to = start.step(dir);
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "{label}: the step was applied"
            );
            if !opens {
                assert_eq!(
                    bt16_counts(&w),
                    [0; 6],
                    "{label}: no battle of either engine"
                );
                assert_eq!(
                    tt::row_set(&bt16_budgets(&fx).rows()),
                    armed,
                    "{label}: the step costs nothing, so the ready budget row is unchanged"
                );
                continue;
            }
            let anchors = w.battles.rows();
            assert_eq!(anchors.len(), 1, "{label}: exactly one battle anchor");
            let anchor = &anchors[0];
            let id = anchor.battle_id;
            assert_eq!(
                (
                    anchor.player_identity,
                    anchor.opponent_identity,
                    anchor.party_monster_ids.clone()
                ),
                (a(), crate::WILD_IDENTITY, vec![11]),
                "{label}: the walker (its party as side A) fights a wild"
            );
            assert_eq!(
                w.tacticals.rows().len(),
                1,
                "{label}: exactly one battle_tactical row"
            );
            let tac = w.tactical(id);
            assert_eq!(
                (tac.kind, tac.phase),
                (BattleKind::Wild, Phase::Active),
                "{label}: a tactical WILD battle, Active (pack 1 auto-deploys)"
            );
            let secrets: Vec<u64> = w.secrets.rows().iter().map(|s| s.battle_id).collect();
            assert_eq!(secrets, vec![id], "{label}: exactly one battle_secret row");
            assert_eq!(
                (w.wild_units.rows().len(), w.wild_units_of(id).len()),
                (1, 1),
                "{label}: one wild (a one-monster party rolls pack 1), of this battle"
            );
            let clocks: Vec<_> = w
                .clocks
                .rows()
                .iter()
                .map(|c| (c.battle_id, c.side, c.player))
                .collect();
            assert_eq!(
                clocks,
                vec![(id, SideRow::A, a())],
                "{label}: exactly one clock, side A, the walker's"
            );
            assert!(
                w.units_of(id)
                    .iter()
                    .any(|u| u.owner == Some(a()) && u.monster_id == Some(11)),
                "{label}: the walker's monster is deployed as a battle_unit"
            );
        }
    }

    /// BT16.1 + plan A3 — the grass path SWALLOWS a refused start, so the writer must not leave a
    /// half battle behind: a walker whose budget row is ready to fire, with a party whose monster
    /// passes every pre-insert check but is refused by
    /// the deploy dry run (zero defense -> `ZeroDefense`; current HP above max -> `HpAboveMax`,
    /// game-core's `validate_unit`) leaves ZERO rows in `battle`, `battle_tactical`,
    /// `battle_secret`, `battle_wild_unit`, `battle_clock` and `battle_unit`, and the walker is
    /// not battle-locked. The direct call shows the refusal is the deploy's own (the writer
    /// returns it), so the arm is not vacuously satisfied by an earlier guard.
    ///
    /// kills: the writer's undo of its own fresh inserts missing (or partial: any one of the five
    /// row sets left behind); the undo keyed on the wrong battle id.
    #[test]
    fn nh_movement_tick_refused_wild_start_leaves_no_half_written_battle_bt16_1() {
        /// (label, the deploy error's variant name, the row corruption that triggers it).
        type Fault = (&'static str, &'static str, fn(&mut Monster));
        let faults: [Fault; 2] = [
            ("zero defense", "ZeroDefense", |m| m.stat_defense = 0),
            ("current HP above max", "HpAboveMax", |m| {
                m.current_hp = m.stat_hp + 1
            }),
        ];
        for (label, deploy_error, corrupt) in faults {
            let faulty = || {
                let mut m = bt16_lead();
                corrupt(&mut m);
                m
            };
            {
                let fx = fixture();
                let w = bt16_world(&fx, bt16_always());
                let (start, dir) = bt16_approach(true);
                bt16_walker(&w, start, dir, vec![faulty()]);
                bt16_arm(&fx, &w, a(), 0);
                bt16_tick(&fx, T0);
                let to = start.step(dir);
                assert_eq!(
                    bt16_walker_at(&w),
                    (to.x, to.y),
                    "{label}: the step was applied"
                );
                assert_eq!(
                    bt16_counts(&w),
                    [0; 6],
                    "{label}: the refused start left no battle rows"
                );
                assert!(
                    !crate::guards::is_in_ongoing_battle(&fx.ctx(), a()),
                    "{label}: the walker is not locked in a half battle"
                );
            }
            {
                let fx = fixture();
                let w = bt16_world(&fx, bt16_always());
                let (start, dir) = bt16_approach(true);
                bt16_walker(&w, start, dir, vec![faulty()]);
                let got = fx.run_as_at(tt::module(), at(T0), |ctx| {
                    crate::tactics::start_wild_tactical(ctx, a(), 7, 7, None)
                });
                let e = got.expect_err("the deploy refuses the corrupt monster");
                assert!(
                    matches!(
                        &e,
                        crate::tactics::WildStartRefusal::Fault(r) if r.contains(deploy_error)
                    ),
                    "{label}: the writer returns the deploy's own refusal as a fault, got {e:?}"
                );
                assert_eq!(
                    bt16_counts(&w),
                    [0; 6],
                    "{label}: the writer undid its own inserts before returning"
                );
            }
        }
    }

    // -----------------------------------------------------------------------
    // `MoveInput::Face(d)` on the server — a turn in place when the character
    // does not face `d` (one drain slot, no encounter, no warp), the step when
    // it already does; refused mid-battle like any other move.
    // -----------------------------------------------------------------------

    fn opposite(d: Direction) -> Direction {
        match d {
            Direction::North => Direction::South,
            Direction::South => Direction::North,
            Direction::East => Direction::West,
            Direction::West => Direction::East,
        }
    }

    /// Whether `p` is a plain (walkable, non-grass, warp-free) tile of zone 0's
    /// shipped map. Spawn (1,1) and its east neighbours (2,1), (3,1) are plain
    /// floor (row 1 begins `#........#`); the tests assert this as a
    /// precondition rather than assume it.
    fn zone0_plain(p: game_core::TilePos) -> bool {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(0, zone_maps).expect("zone 0 map");
        map.is_walkable(p) && !map.is_grass(p) && map.warp_at(p).is_none()
    }

    /// Whether `p` blocks movement on zone 0's shipped map.
    fn zone0_blocked(p: game_core::TilePos) -> bool {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(0, zone_maps).expect("zone 0 map");
        !map.is_walkable(p)
    }

    /// A warp-free tall-grass tile of zone 0 and a direction whose one step
    /// lands on another warp-free tall-grass tile.
    fn adjacent_grass_pair() -> (game_core::TilePos, Direction) {
        use game_core::TilePos;
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(0, zone_maps).expect("zone 0 map");
        let grass = |p: TilePos| map.is_walkable(p) && map.is_grass(p) && map.warp_at(p).is_none();
        let dirs = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];
        (0..map.height)
            .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
            .filter(|&p| grass(p))
            .find_map(|p| {
                dirs.iter()
                    .find_map(|&d| grass(p.step(d)).then_some((p, d)))
            })
            .expect("zone 0 has two adjacent grass tiles")
    }

    /// Plain tile, through the reducer: a joined player facing South
    /// on spawn (1,1) enqueues `Face(East)` (east neighbour (2,1) walkable) as
    /// seq 5; one tick turns it in place — same tile, facing East, Idle, stamped
    /// at the tick — and publishes the drained queue with the ack, the private
    /// row agreeing.
    ///
    /// kills: Face treated as Step (moves to (2,1), Walking) / the turn not
    /// applied / the ack not published / the queue not drained.
    #[test]
    fn nh_a_face_toward_a_direction_not_faced_turns_in_place_and_acks_np_c1_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        assert!(
            zone0_plain(game_core::TilePos { x: 2, y: 1 }),
            "PRECONDITION: the east neighbour of spawn is plain floor"
        );
        w.join(a(), 1, character(1, vec![], ActionState::Walking));
        assert_eq!(w.character(1).facing, Direction::South, "PRECONDITION");
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                5
            )),
            Ok(())
        );
        Walk::tick(&fx, T0 + 100);
        let ch = w.character(1);
        assert_eq!(
            (ch.zone_id, ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (0, 1, 1, Direction::East, ActionState::Idle),
            "turned in place"
        );
        assert_eq!(ch.move_started_at_ms, T0 + 100, "stamped at the tick");
        assert_eq!(w.published(1), (vec![], 5), "drained and acked on the row");
        assert_eq!(w.intent(1), (vec![], 5), "the private row agrees");
    }

    /// Tall grass: a walker whose budget row is ready to fire, standing ON a
    /// grass tile, not facing `d` (whose neighbour is grass too), with `Face(d)`
    /// queued, turns in place, opens no battle of either engine and leaves the
    /// budget row as it was. Positive control in the same fixture and party: the
    /// walker on the same tile with `Step(d)` queued moves onto the grass
    /// neighbour and opens a battle, so the fixture can encounter.
    ///
    /// kills: Face treated as Step (moves; a battle opens) / an encounter rolled
    /// for a turn / the ack not published.
    #[test]
    fn nh_a_face_turn_on_tall_grass_rolls_no_encounter_np_c1_3() {
        let (g, d) = adjacent_grass_pair();
        let facing = opposite(d);
        for (label, input, opens) in [
            ("Face, not facing d", MoveInput::Face(d), false),
            ("control: Step(d) onto grass", MoveInput::Step(d), true),
        ] {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            w.players.seed(&Player {
                identity: a(),
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            w.characters.seed(&Character {
                zone_id: 0,
                tile_x: g.x,
                tile_y: g.y,
                facing,
                ..character(1, vec![input], ActionState::Idle)
            });
            w.intents.seed(&intent(1, vec![input], 3));
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            let armed = tt::row_set(&bt16_budgets(&fx).rows());
            bt16_tick(&fx, T0);
            let ch = w
                .characters
                .rows()
                .into_iter()
                .find(|c| c.entity_id == 1)
                .expect("the walker's character row");
            if opens {
                let to = g.step(d);
                assert_eq!((ch.tile_x, ch.tile_y), (to.x, to.y), "{label}: stepped");
                assert_eq!(
                    w.battles.rows().len(),
                    1,
                    "{label}: the fixture can open a battle"
                );
            } else {
                assert_eq!(
                    (ch.zone_id, ch.tile_x, ch.tile_y, ch.facing, ch.action),
                    (0, g.x, g.y, d, ActionState::Idle),
                    "{label}: turned in place on the grass tile"
                );
                assert_eq!(
                    bt16_counts(&w),
                    [0; 6],
                    "{label}: no battle of either engine"
                );
                assert_eq!(
                    (ch.move_queue, ch.acked_seq),
                    (vec![], 3),
                    "{label}: drained and acked"
                );
                assert_eq!(
                    tt::row_set(&bt16_budgets(&fx).rows()),
                    armed,
                    "{label}: the turn costs nothing, so the ready budget row is unchanged"
                );
            }
        }
    }

    /// Warp tile: a player standing ON a shipped warp's `from` tile,
    /// facing the warp's step direction, with `Face(back)` queued (the opposite
    /// way, onto the walkable approach tile), turns in place: zone and tile
    /// unchanged, facing `back`, Idle, acked. Positive control: the same warp
    /// fires for a `Step` onto it from the approach tile.
    ///
    /// kills: Face treated as Step (moves to the approach tile) / a warp
    /// resolved for a turn / the ack not published.
    #[test]
    fn nh_a_face_turn_on_a_warp_tile_resolves_no_warp_np_c1_3() {
        let (zone, warp, start, dir) = sr10_warp();
        let back = opposite(dir);
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(zone, zone_maps).expect("source zone map");
        assert!(
            map.warp_at(warp.from).is_some(),
            "PRECONDITION: the character stands on a warp tile"
        );
        assert_eq!(
            warp.from.step(back),
            start,
            "PRECONDITION: back faces the approach"
        );
        assert!(
            map.is_walkable(start),
            "PRECONDITION: the approach is walkable"
        );
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = || MovementTickSchedule {
            id: 1,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };

        // The turn on the warp tile.
        {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    zone_id: zone,
                    tile_x: warp.from.x,
                    tile_y: warp.from.y,
                    facing: dir,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(intent(1, vec![MoveInput::Face(back)], 2));
            assert_eq!(
                fx.run_as_at(module, at(T0), |ctx| movement_tick(ctx, sched())),
                Ok(())
            );
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y, ch.facing, ch.action),
                (zone, warp.from.x, warp.from.y, back, ActionState::Idle),
                "turned in place on the warp tile; no warp resolved"
            );
            assert_eq!(w.published(1), (vec![], 2), "drained and acked");
        }

        // Positive control: the same warp fires for a step onto it.
        {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    zone_id: zone,
                    tile_x: start.x,
                    tile_y: start.y,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(intent(1, vec![MoveInput::Step(dir)], 2));
            assert_eq!(
                fx.run_as_at(module, at(T0), |ctx| movement_tick(ctx, sched())),
                Ok(())
            );
            let ch = w.character(1);
            assert_eq!(
                (ch.zone_id, ch.tile_x, ch.tile_y),
                (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
                "control: the step onto the warp tile warps"
            );
        }
    }

    /// Two `Face(East)` inputs for a player facing South on spawn
    /// (1,1), with (2,1) plain floor, drain one per tick: the first turns in
    /// place (the second still queued, the higher seq acked), the second —
    /// judged against the facing the first left — steps to (2,1), Walking.
    ///
    /// kills: both turn (the second never steps) / both step (the first tick
    /// moves) / the second input dropped / both drained in one tick.
    #[test]
    fn nh_two_faces_toward_a_new_direction_turn_then_step_np_c1_4() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        assert!(
            zone0_plain(game_core::TilePos { x: 2, y: 1 }),
            "PRECONDITION: the east neighbour of spawn is plain floor"
        );
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(w.character(1).facing, Direction::South, "PRECONDITION");
        let face = MoveInput::Face(Direction::East);
        for seq in [1, 2] {
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, seq)),
                Ok(()),
                "seq {seq}"
            );
        }

        Walk::tick(&fx, T0 + 200);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::East, ActionState::Idle),
            "tick 1: the turn"
        );
        assert_eq!(w.published(1), (vec![face], 2), "tick 1: one Face left");

        Walk::tick(&fx, T0 + 400);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (2, 1, Direction::East, ActionState::Walking),
            "tick 2: the step"
        );
        assert_eq!(w.published(1), (vec![], 2), "tick 2: drained");
    }

    /// With inputs applied at accept, two `Face(East)` for a player facing South on spawn (1,1)
    /// are applied in order: the first turns in place, the second, judged against the facing the
    /// first left, steps to (2,1), Walking; the next tick publishes the step.
    #[test]
    fn nh_two_faces_toward_a_new_direction_turn_then_step_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        assert!(
            zone0_plain(game_core::TilePos { x: 2, y: 1 }),
            "PRECONDITION: the east neighbour of spawn is plain floor"
        );
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let face = MoveInput::Face(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 1)),
            Ok(())
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.pos, r.facing, r.action),
            (
                Some(game_core::TilePos { x: 1, y: 1 }),
                Direction::East,
                ActionState::Idle
            ),
            "the first: the turn"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 2)),
            Ok(())
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.queue, r.last_input_seq, r.pos, r.facing, r.action),
            (
                vec![],
                2,
                Some(game_core::TilePos { x: 2, y: 1 }),
                Direction::East,
                ActionState::Walking
            ),
            "the second: the step"
        );

        Walk::tick(&fx, T0 + 200);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (2, 1, Direction::East, ActionState::Walking),
            "the tick publishes the step"
        );
        assert_eq!(w.published(1), (vec![], 2));
    }

    /// The intake battle lock applies to `Face`, in each of
    /// the three battle roles: `enqueue_move(Face)` and `set_move(Face)` are
    /// refused with the battle-lock error and write nothing. Control: once the
    /// battle is decided the same `enqueue_move(Face)` is admitted and the
    /// private queue holds exactly that `Face`.
    ///
    /// kills: a Face arm that bypasses the lock in either reducer / Face queued
    /// as a different input.
    #[test]
    fn nh_intake_refuses_a_face_during_an_ongoing_battle_in_either_role_np_c1_5() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let arms: [(&str, Identity, Identity); 3] = [
            ("side A vs wild", a(), crate::WILD_IDENTITY),
            ("side A vs player", a(), b()),
            ("side B (PvP opponent)", b(), a()),
        ];
        let face = MoveInput::Face(Direction::East);
        for (label, player, opponent) in arms {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.snapshot();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move(Face)"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, face, 2)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move(Face)"
            );
            assert_eq!(w.snapshot(), before, "{label}: refused before any write");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 3)),
                Ok(()),
                "{label}: a decided battle no longer locks intake"
            );
            assert_eq!(w.intent(1), (vec![face], 3), "{label}");
        }
    }

    /// With inputs applied at accept, `enqueue_move(Face)` and `set_move(Face)` are refused in
    /// every battle role and write nothing. Control: once the battle is decided the same
    /// `enqueue_move(Face)` is applied as a turn, nothing queued.
    #[test]
    fn nh_intake_refuses_a_face_during_an_ongoing_battle_in_either_role_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let face = MoveInput::Face(Direction::East);
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.snapshot();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 1)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: enqueue_move(Face)"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, face, 2)),
                Err(REJECT_IN_BATTLE.to_string()),
                "{label}: set_move(Face)"
            );
            assert_eq!(w.snapshot(), before, "{label}: refused before any write");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, face, 3)),
                Ok(()),
                "{label}: a decided battle does not lock intake"
            );
            let r = wo_intent_row(&w, 1);
            assert_eq!(
                (r.queue, r.last_input_seq, r.pos, r.facing),
                (
                    vec![],
                    3,
                    Some(game_core::TilePos { x: 1, y: 1 }),
                    Direction::East
                ),
                "{label}: turned in place at accept"
            );
        }
    }

    /// Zone 0 around spawn: (1,1) has the border wall to its north at (1,0) and
    /// plain floor to its east at (2,1).
    fn assert_spawn_wall_north_floor_east() {
        assert!(
            zone0_blocked(game_core::TilePos { x: 1, y: 0 }),
            "PRECONDITION: (1,0) north of spawn is a wall"
        );
        assert!(
            zone0_plain(game_core::TilePos { x: 2, y: 1 }),
            "PRECONDITION: (2,1) east of spawn is plain floor"
        );
    }

    /// A turn takes its own tick even with a `Step` queued behind it: a player
    /// facing South on (1,1) queues `Face(East)` then `Step(East)`. Tick 1 only
    /// turns (the step still queued and published with the higher seq); tick 2
    /// steps to (2,1).
    ///
    /// kills: the tick also draining and applying the next queued input after a
    /// `Face` that only turned.
    #[test]
    fn nh_a_turn_takes_its_own_tick_ahead_of_a_queued_step_np_c1_4() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(w.character(1).facing, Direction::South, "PRECONDITION");
        let step = MoveInput::Step(Direction::East);
        for (input, seq) in [(MoveInput::Face(Direction::East), 1), (step, 2)] {
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, input, seq)),
                Ok(()),
                "seq {seq}"
            );
        }

        Walk::tick(&fx, T0 + 200);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::East, ActionState::Idle),
            "tick 1: the turn only"
        );
        assert_eq!(w.published(1), (vec![step], 2), "tick 1: the step waits");
        assert_eq!(
            w.intent(1),
            w.published(1),
            "tick 1: the private row agrees"
        );

        Walk::tick(&fx, T0 + 400);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (2, 1, Direction::East, ActionState::Walking),
            "tick 2: the step"
        );
        assert_eq!(w.published(1), (vec![], 2), "tick 2: drained");
    }

    /// A `Face` is judged when it drains, against the facing the input before
    /// it left: a player facing EAST on (1,1) queues `Step(North)` then
    /// `Face(East)`. Both are queued as sent. Tick 1 bumps into the wall at
    /// (1,0), leaving it facing North; tick 2 is therefore a turn back to East
    /// on (1,1), not a step to (2,1).
    ///
    /// kills: `enqueue_move` rewriting `Face(d)` to `Step(d)` at intake because
    /// the row already faces `d` / a `Face` behind a `Step` not queued.
    #[test]
    fn nh_a_face_is_judged_against_the_facing_the_input_before_it_left_np_c1_4() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(
            a(),
            1,
            Character {
                facing: Direction::East,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        let north = MoveInput::Step(Direction::North);
        let face = MoveInput::Face(Direction::East);
        for (input, seq) in [(north, 1), (face, 2)] {
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, input, seq)),
                Ok(()),
                "seq {seq}"
            );
        }
        assert_eq!(w.intent(1), (vec![north, face], 2), "both queued as sent");

        Walk::tick(&fx, T0 + 200);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::North, ActionState::Idle),
            "tick 1: the bump turns it North"
        );

        Walk::tick(&fx, T0 + 400);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::East, ActionState::Idle),
            "tick 2: a turn back to East, not a step"
        );
        assert_eq!(w.published(1), (vec![], 2), "tick 2: drained");
    }

    /// With inputs applied at accept, a `Face` is judged against the facing the input before
    /// it left: a player facing East on (1,1) sends `Step(North)` then `Face(East)`. The step
    /// bumps the wall at (1,0) and leaves it facing North, so the `Face(East)` is a turn back to
    /// East on (1,1), not a step to (2,1).
    #[test]
    fn nh_a_face_is_judged_against_the_facing_the_input_before_it_left_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(
            a(),
            1,
            Character {
                facing: Direction::East,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        let spawn = Some(game_core::TilePos { x: 1, y: 1 });
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(Direction::North),
                1
            )),
            Ok(())
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.pos, r.facing),
            (spawn, Direction::North),
            "the bump turns it North"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                2
            )),
            Ok(())
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.queue, r.last_input_seq, r.pos, r.facing, r.prev_kind),
            (
                vec![],
                2,
                spawn,
                Direction::East,
                Some(game_core::MoveKind::Turn(Direction::East))
            ),
            "a turn back to East, not a step"
        );
    }

    /// `set_move` carries a `Face` as sent: a player facing South on (1,1)
    /// replaces its queue with `Face(East)` as seq 4; one tick turns it in
    /// place and publishes the drained queue with the ack.
    ///
    /// kills: `set_move` converting `Face(d)` into `Step(d)`.
    #[test]
    fn nh_set_move_carries_a_face_like_enqueue_move_np_c1_3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(w.character(1).facing, Direction::South, "PRECONDITION");
        let face = MoveInput::Face(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, face, 4)),
            Ok(())
        );
        assert_eq!(w.intent(1), (vec![face], 4), "queued as sent");

        Walk::tick(&fx, T0 + 100);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::East, ActionState::Idle),
            "turned in place"
        );
        assert_eq!(w.published(1), (vec![], 4), "drained and acked");
    }

    /// With inputs applied at accept, `set_move` carries a `Face` as sent: a player facing
    /// South on (1,1) sends `Face(East)` as seq 4, which turns it in place in the call; the
    /// next tick publishes the turn with the ack.
    #[test]
    fn nh_set_move_carries_a_face_like_enqueue_move_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let face = MoveInput::Face(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, face, 4)),
            Ok(())
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.queue, r.last_input_seq, r.pos, r.facing, r.action),
            (
                vec![],
                4,
                Some(game_core::TilePos { x: 1, y: 1 }),
                Direction::East,
                ActionState::Idle
            ),
            "turned in place at accept"
        );

        Walk::tick(&fx, T0 + 100);
        let ch = w.character(1);
        assert_eq!(
            (ch.tile_x, ch.tile_y, ch.facing, ch.action),
            (1, 1, Direction::East, ActionState::Idle),
            "turned in place"
        );
        assert_eq!(w.published(1), (vec![], 4), "acked");
    }

    /// A `Face` at the head of a battler's queue drains like any input, in either battle
    /// role: a character facing South on spawn (1,1) with `Face(East)` queued turns in place
    /// on the tick — same tile, facing East, Idle — and the drained queue is published with
    /// the ack.
    ///
    /// kills: the battler's drain skipped when the head of the queue is a `Face`; a `Face`
    /// drained as a step for a battler.
    #[test]
    fn nh_a_battlers_queued_face_turns_it_in_place_wr261204j_1() {
        assert_spawn_wall_north_floor_east();
        let sched = || MovementTickSchedule {
            id: 1,
            zone_id: 0,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let queued = vec![MoveInput::Face(Direction::East)];
        for (label, player, opponent) in
            [("side A", a(), crate::WILD_IDENTITY), ("side B", b(), a())]
        {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    acked_seq: 4,
                    ..character(1, queued.clone(), ActionState::Idle)
                },
            );
            assert_eq!(w.character(1).facing, Direction::South, "PRECONDITION");
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            assert_eq!(
                fx.run_as_at(module, at(T0 + 500), |ctx| movement_tick(ctx, sched())),
                Ok(()),
                "{label}"
            );
            let turned = w.character(1);
            assert_eq!(
                (
                    turned.zone_id,
                    turned.tile_x,
                    turned.tile_y,
                    turned.facing,
                    turned.action
                ),
                (0, 1, 1, Direction::East, ActionState::Idle),
                "{label}: the Face turns the battler in place"
            );
            assert_eq!(w.intent(1), (vec![], 4), "{label}: the Face drained");
            assert_eq!(w.published(1), (vec![], 4), "{label}: and is published");
        }
    }

    /// Every `log` record of this test PROCESS as `(target, line)`. NEXTEST-ONLY, like
    /// tactics_tests.rs's `RejectLogSink`: one logger may be installed per process, so plain
    /// `cargo test` (one process for every test) fails all but the first installer.
    struct MvLogSink(std::sync::Mutex<Vec<(String, String)>>);

    impl log::Log for MvLogSink {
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

    static MV_LOGS: MvLogSink = MvLogSink(std::sync::Mutex::new(Vec::new()));

    /// The captured lines whose `evt` is `evt`.
    fn mv_lines(evt: &str) -> Vec<(String, String)> {
        let needle = format!("\"evt\":\"{evt}\"");
        MV_LOGS
            .0
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(_, line)| line.contains(&needle))
            .cloned()
            .collect()
    }

    /// BT16.1 — the failure arms of the live wild start, each walker's budget row ready to fire,
    /// charge the `wild_start_error` limiter
    /// (`WILD_START_ERR_LIMITER`) and log by the refusal's CLASS: a deletion-gated walker (a
    /// routine refusal: `guards::REJECT_DELETION_GATED`) and an all-fainted party (routine
    /// gameplay: `battle::NO_CONSCIOUS_MONSTER_REASON`) are logged NOWHERE and consume NEITHER the
    /// limiter window NOR its suppressed counter; a genuine fault (a party monster the deploy
    /// refuses: zero defense) is logged exactly once as `{"evt":"wild_start_error","zone":0,"reason":..,
    /// "suppressed":0}` from `movement`, and a second fault inside the window is suppressed (no
    /// new line) and counted once. Limiter observation: prime at `t`, tick inside the window, ask
    /// one hour later — the answer is the number of checks suppressed in between. The retired
    /// `begin_encounter_error` event never fires.
    ///
    /// kills: the tick's match on the refusal's class inverted or widened (a routine refusal —
    /// the gated walker, the fainted party — is charged / logged, or the fault is skipped); the
    /// deletion gate or the no-conscious-monster refusal classed as a fault; the limiter check
    /// bypassed (the in-window fault logs a second line); the log line deleted or its event
    /// renamed.
    #[test]
    fn nh_movement_tick_wild_start_failures_log_and_charge_the_limiter_by_reason_only_bt16_1() {
        log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
        log::set_max_level(log::LevelFilter::Info);
        let limiter = &crate::movement::WILD_START_ERR_LIMITER;
        let window = crate::movement::ENCOUNTER_ERR_WINDOW_MS;
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        // (label, a unique base time per arm, deletion-gated walker, lead current HP).
        let routine: [(&str, i64, bool, u16); 2] = [
            ("a deletion-gated walker", T0 + 100_000_000, true, 300),
            ("an all-fainted party", T0 + 200_000_000, false, 0),
        ];
        for (label, t, gated, hp) in routine {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            if gated {
                w.accounts.seed(&crate::accounts::requested_deletion(
                    crate::accounts::new_account_row(a(), String::new(), 0),
                    1,
                ));
            }
            let mut lead = bt16_lead();
            lead.current_hp = hp;
            bt16_walker(&w, start, dir, vec![lead]);
            bt16_arm(&fx, &w, a(), 0);
            assert!(limiter.check(t, window).is_some(), "{label}: primed");
            bt16_tick(&fx, t + 1);
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "{label}: the step onto grass was applied"
            );
            assert_eq!(
                limiter.check(t + 3_600_000, window),
                Some(0),
                "{label}: neither the window nor the suppressed counter was charged"
            );
            assert_eq!(bt16_counts(&w), [0; 6], "{label}: no battle opened");
            assert_eq!(
                mv_lines("wild_start_error"),
                Vec::<(String, String)>::new(),
                "{label}: a routine refusal is never logged as an error"
            );
        }

        // A genuine fault, well past every earlier emit: logged once, then suppressed in-window.
        let t = T0 + 300_000_000;
        let fx = fixture();
        let w = bt16_world(&fx, bt16_always());
        let mut faulty = bt16_lead();
        faulty.stat_defense = 0;
        bt16_walker(&w, start, dir, vec![faulty]);
        bt16_arm(&fx, &w, a(), 0);
        bt16_tick(&fx, t);
        assert_eq!(
            bt16_walker_at(&w),
            (to.x, to.y),
            "the step onto grass was applied"
        );
        let lines = mv_lines("wild_start_error");
        assert_eq!(
            lines.len(),
            1,
            "a genuine fault is logged exactly once: {lines:?}"
        );
        let (target, line) = &lines[0];
        assert_eq!(
            target, "monster_realm_module::movement",
            "logged by movement"
        );
        assert!(
            line.starts_with("{\"evt\":\"wild_start_error\",\"zone\":0,\"reason\":\"")
                && line.ends_with("\",\"suppressed\":0}"),
            "the structured wild_start_error line: {line}"
        );
        assert!(
            line.contains("ZeroDefense"),
            "the line carries the writer's refusal: {line}"
        );
        // The same walker steps onto grass again inside the window.
        assert_eq!(w.characters.remove(1), 1, "the walker's row is re-seeded");
        w.characters.seed(&Character {
            zone_id: 0,
            tile_x: start.x,
            tile_y: start.y,
            ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
        });
        assert_eq!(w.intents.remove(1), 1, "and so is its intent row");
        w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
        // The fire redrew the budget: the row is made ready again.
        bt16_arm(&fx, &w, a(), 0);
        bt16_tick(&fx, t + 1);
        assert_eq!(
            bt16_walker_at(&w),
            (to.x, to.y),
            "the second step onto grass was applied (no half battle locks the walker)"
        );
        assert_eq!(
            mv_lines("wild_start_error").len(),
            1,
            "inside the window the second fault is suppressed, not logged"
        );
        assert_eq!(
            limiter.check(t + 3_600_000, window),
            Some(1),
            "and counted exactly once"
        );
        assert_eq!(
            mv_lines("begin_encounter_error"),
            Vec::<(String, String)>::new(),
            "the retired 1v1 begin_encounter_error event never fires"
        );
    }

    /// `who` (entity `entity_id`) standing on `start` in zone 0 with `queue` queued privately and
    /// published on its character row, `seq` on both.
    fn walker_queued(
        w: &tt::World<'_>,
        who: Identity,
        entity_id: u64,
        start: game_core::TilePos,
        queue: Vec<MoveInput>,
        seq: u64,
    ) {
        w.players.seed(&Player {
            identity: who,
            entity_id,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        w.characters.seed(&Character {
            zone_id: 0,
            tile_x: start.x,
            tile_y: start.y,
            acked_seq: seq,
            ..character(entity_id, queue.clone(), ActionState::Idle)
        });
        w.intents.seed(&intent(entity_id, queue, seq));
    }

    /// The character row of `entity_id` in the tactical world.
    fn char_row(w: &tt::World<'_>, entity_id: u64) -> Character {
        w.characters
            .rows()
            .into_iter()
            .find(|c| c.entity_id == entity_id)
            .unwrap_or_else(|| panic!("entity {entity_id} has a character row"))
    }

    /// The move_intent row of `entity_id` in the tactical world.
    fn intent_row(w: &tt::World<'_>, entity_id: u64) -> MoveIntent {
        w.intents
            .rows()
            .into_iter()
            .find(|i| i.entity_id == entity_id)
            .unwrap_or_else(|| panic!("entity {entity_id} has a move_intent row"))
    }

    /// Replace the `lock_allowance` of `entity_id`'s move_intent row in the tactical world,
    /// keeping its queue and seq.
    fn seed_allowance(w: &tt::World<'_>, entity_id: u64, lock_allowance: u8) {
        let row = intent_row(w, entity_id);
        assert_eq!(
            w.intents.remove(entity_id),
            1,
            "entity {entity_id}'s intent row is re-seeded"
        );
        w.intents.seed(&MoveIntent {
            lock_allowance,
            ..row
        });
    }

    /// Put the walker (entity 1) back on `start` with one step `dir` queued (seq 0).
    fn put_walker_back(w: &tt::World<'_>, start: game_core::TilePos, dir: Direction) {
        assert_eq!(w.characters.remove(1), 1, "the walker's row is re-seeded");
        w.characters.seed(&Character {
            zone_id: 0,
            tile_x: start.x,
            tile_y: start.y,
            ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
        });
        assert_eq!(w.intents.remove(1), 1, "and so is its intent row");
        w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
    }

    /// The battle anchors the walker `a()` plays in.
    fn walker_anchors(w: &tt::World<'_>) -> usize {
        w.battles
            .rows()
            .iter()
            .filter(|r| r.player_identity == a())
            .count()
    }

    /// With the limiter asked at `t`, a tick at `t + 1` whose grass start is refused for a
    /// trade-held lead applies the step, opens no battle, logs no `wild_start_error` line and
    /// charges neither the window nor the suppressed counter.
    fn assert_primed_trade_refusal_is_uncharged(
        label: &str,
        fx: &Fixture,
        w: &tt::World<'_>,
        t: i64,
        to: game_core::TilePos,
    ) {
        let limiter = &crate::movement::WILD_START_ERR_LIMITER;
        let window = crate::movement::ENCOUNTER_ERR_WINDOW_MS;
        assert!(limiter.check(t, window).is_some(), "{label}: primed");
        bt16_tick(fx, t + 1);
        assert_eq!(
            bt16_walker_at(w),
            (to.x, to.y),
            "{label}: the step onto grass was applied"
        );
        assert_eq!(
            limiter.check(t + 3_600_000, window),
            Some(0),
            "{label}: neither the window nor the suppressed counter was charged"
        );
        assert_eq!(bt16_counts(w), [0; 6], "{label}: no battle opened");
        assert_eq!(
            mv_lines("wild_start_error"),
            Vec::<(String, String)>::new(),
            "{label}: a trade-held party is never logged as an error"
        );
    }

    /// The refused step left the walker's budget row at 0, disarmed, its grace 0. With the trade
    /// row gone, the walker put back on the approach tile with its row made ready again steps
    /// onto the grass and exactly one battle opens for it: the countdown fires in this fixture
    /// and the trade row was the only thing refusing.
    fn assert_control_starts(
        label: &str,
        fx: &Fixture,
        w: &tt::World<'_>,
        t: i64,
        start: game_core::TilePos,
        dir: Direction,
    ) {
        let refused = bt16_budgets(fx)
            .rows()
            .into_iter()
            .find(|r| r.identity == a())
            .map(|r| (r.budget, r.grace, r.armed));
        assert_eq!(
            refused,
            Some((0, 0, false)),
            "{label}: the refused step paid its cost and disarmed the row"
        );
        put_walker_back(w, start, dir);
        bt16_arm(fx, w, a(), 0);
        bt16_tick(fx, t);
        assert_eq!(
            walker_anchors(w),
            1,
            "{label}: control: with the trade row removed the same step starts one battle"
        );
    }

    /// A grass step whose ready budget row is refused at the preflight because a party monster is
    /// held by a trade is ordinary play on the live path: no `wild_start_error` line and no charge
    /// to `WILD_START_ERR_LIMITER`, whether the limiter was never asked in this process (a charge
    /// would log) or primed (a charge shows as a suppressed count an hour later); for the walker's
    /// own offer and for its confirmed session side. Each arm's control removes the trade row,
    /// makes the row ready again, and the same step opens one battle. A writer fault (a lead of a
    /// species the content lacks) still logs one structured line and charges the limiter.
    ///
    /// kills: the trade-held refusal treated as a fault by the tick (logged, or the limiter asked);
    /// every refusal silenced (the fault arm logs nothing).
    #[test]
    fn nh_movement_tick_refuses_a_trade_held_partys_wild_start_without_a_log_line_or_a_limiter_charge_wr261204g_1(
    ) {
        log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
        log::set_max_level(log::LevelFilter::Info);
        let limiter = &crate::movement::WILD_START_ERR_LIMITER;
        let window = crate::movement::ENCOUNTER_ERR_WINDOW_MS;
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);

        // Unprimed: the limiter has never been asked in this process, so a charge would log.
        {
            let label = "an active offer, limiter unprimed";
            let t = T0 + 100_000_000;
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            bt16_walker(&w, start, dir, vec![bt16_lead()]);
            bt16_arm(&fx, &w, a(), 0);
            w.offers.seed(&tt::offer(1, a(), b(), vec![11]));
            bt16_tick(&fx, t);
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "{label}: the step onto grass was applied"
            );
            assert_eq!(bt16_counts(&w), [0; 6], "{label}: no battle opened");
            assert_eq!(
                mv_lines("wild_start_error"),
                Vec::<(String, String)>::new(),
                "{label}: a trade-held party is never logged as an error"
            );
            assert_eq!(w.offers.remove(1), 1, "{label}: the offer is withdrawn");
            assert_control_starts(label, &fx, &w, t + 4_000_000, start, dir);
        }

        // Primed, the walker's own active offer.
        {
            let label = "an active offer, limiter primed";
            let t = T0 + 200_000_000;
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            bt16_walker(&w, start, dir, vec![bt16_lead()]);
            bt16_arm(&fx, &w, a(), 0);
            w.offers.seed(&tt::offer(1, a(), b(), vec![11]));
            assert_primed_trade_refusal_is_uncharged(label, &fx, &w, t, to);
            assert_eq!(w.offers.remove(1), 1, "{label}: the offer is withdrawn");
            assert_control_starts(label, &fx, &w, t + 4_000_000, start, dir);
        }

        // Primed, the walker's confirmed side of a trade session.
        {
            let label = "a confirmed session side, limiter primed";
            let t = T0 + 300_000_000;
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            let sessions = tt::trade_session_table(&fx);
            bt16_walker(&w, start, dir, vec![bt16_lead()]);
            bt16_arm(&fx, &w, a(), 0);
            sessions.seed(&crate::schema::TradeSession {
                session_id: 700,
                opener: a(),
                partner: b(),
                opener_offer: game_core::trading::TradeSessionOffer {
                    monster_ids: vec![11],
                    ..Default::default()
                },
                partner_offer: game_core::trading::TradeSessionOffer::default(),
                opener_confirmed: true,
                partner_confirmed: false,
                revision: 0,
                created_at_ms: T0,
            });
            assert_primed_trade_refusal_is_uncharged(label, &fx, &w, t, to);
            assert_eq!(sessions.remove(700), 1, "{label}: the session is closed");
            assert_control_starts(label, &fx, &w, t + 4_000_000, start, dir);
        }

        // A writer fault, unprimed by this arm: every earlier emit is far outside the window.
        {
            let t = T0 + 400_000_000;
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            let mut lead = bt16_lead();
            lead.species_id = 9_999;
            bt16_walker(&w, start, dir, vec![lead]);
            bt16_arm(&fx, &w, a(), 0);
            bt16_tick(&fx, t);
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "the step onto grass was applied"
            );
            let lines = mv_lines("wild_start_error");
            assert_eq!(lines.len(), 1, "a writer fault is logged once: {lines:?}");
            let (target, line) = &lines[0];
            assert_eq!(
                target, "monster_realm_module::movement",
                "logged by movement"
            );
            assert!(
                line.starts_with("{\"evt\":\"wild_start_error\",\"zone\":0,\"reason\":\"")
                    && line.ends_with("\",\"suppressed\":0}"),
                "the structured wild_start_error line: {line}"
            );
            assert!(
                line.contains("species 9999 not in content"),
                "the line carries the writer's refusal: {line}"
            );
            assert_eq!(bt16_counts(&w), [0; 6], "the fault opened no battle");
            put_walker_back(&w, start, dir);
            // The fire redrew the budget: the row is made ready again.
            bt16_arm(&fx, &w, a(), 0);
            bt16_tick(&fx, t + 1);
            assert_eq!(
                mv_lines("wild_start_error").len(),
                1,
                "inside the window the second fault is suppressed, not logged"
            );
            assert_eq!(
                limiter.check(t + 3_600_000, window),
                Some(1),
                "and counted exactly once"
            );
        }
    }

    /// A tick whose grass step fires the walker's ready budget row and starts a wild battle keeps
    /// the walker's remaining queue: its one `character` write carries the new position, the
    /// queue left after the drained step and seq 9 — byte-for-byte the row the same walk
    /// publishes under a rate that never fires, but for the hint of the redrawn budget row —
    /// and the stored row is that queue, seq 9 and `lock_allowance = 2 − remaining`: 1 with one
    /// input left (a leftover 2 overwritten), 2 with none (a leftover 0 overwritten). The next
    /// tick drains the remaining input with no second battle and no allowance change. A
    /// bystander walking in the same tick, seeded before or after the walker, keeps its own
    /// post-drain queue and its allowance, and the tick writes one `character` row per character.
    ///
    /// kills: the start emptying the queue; the tick's copy of the intent row written over the
    /// allowance the start set; the drained step counted in the allowance; a leftover
    /// allowance kept; a second `character` write for the walker; a published field changed
    /// by a start; the bystander's row touched by another character's start.
    #[test]
    fn nh_a_tick_that_starts_a_wild_battle_keeps_and_publishes_the_remaining_queue_wr261204j_1() {
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        let walk = vec![MoveInput::Step(dir), MoveInput::Step(dir)];

        // The same walk under a rate that never fires: the row a tick publishes without a start.
        let quiet = {
            let fx = fixture();
            let w = bt16_world(
                &fx,
                crate::schema::EncounterRow {
                    kind_rates: vec![0],
                    ..bt16_always()
                },
            );
            walker_queued(&w, a(), 1, start, walk.clone(), 9);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            bt16_tick(&fx, T0);
            assert_eq!(
                w.battles.rows().len(),
                0,
                "quiet control: no battle started"
            );
            let quiet = char_row(&w, 1);
            assert_eq!(
                (quiet.move_queue.clone(), quiet.acked_seq),
                (vec![MoveInput::Step(dir)], 9),
                "quiet control: the tick publishes the post-drain queue with seq 9"
            );
            assert_eq!(
                quiet.encounter_hint, None,
                "quiet control: a zone whose rate is 0 reveals no hint"
            );
            quiet
        };

        // The walker alone in the zone, one input left behind the grass step.
        {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            walker_queued(&w, a(), 1, start, walk.clone(), 9);
            seed_allowance(&w, 1, 2);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            fx.reset_writes();
            bt16_tick(&fx, T0);
            let anchors = w.battles.rows();
            assert_eq!(anchors.len(), 1, "exactly one battle started");
            assert_eq!(anchors[0].player_identity, a(), "the walker is the battler");
            assert_eq!(
                anchors[0].state.outcome,
                BattleOutcome::Ongoing,
                "the battle is ongoing"
            );
            let ch = char_row(&w, 1);
            assert_eq!((ch.tile_x, ch.tile_y), (to.x, to.y), "the step was applied");
            assert_eq!(
                (ch.move_queue, ch.acked_seq),
                (vec![MoveInput::Step(dir)], 9),
                "the starting tick publishes the remaining queue with seq 9"
            );
            assert_eq!(
                fx.writes_to("character"),
                1,
                "the walker's character row is written once"
            );
            let budget = bt16_budgets(&fx)
                .rows()
                .into_iter()
                .find(|r| r.identity == a())
                .expect("the walker's budget row");
            assert_eq!(
                (budget.grace, budget.armed),
                (0, true),
                "the fire leaves the budget row armed with no grace"
            );
            let started = char_row(&w, 1);
            assert_eq!(
                started.encounter_hint,
                Some(game_core::EncounterHint {
                    left: budget.budget,
                    grace: 0
                }),
                "the published hint is the redrawn budget row's"
            );
            assert_eq!(
                tt::enc(&Character {
                    encounter_hint: quiet.encounter_hint,
                    ..started
                }),
                tt::enc(&quiet),
                "a start changes nothing else on the published row"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 1)),
                tt::enc(&intent_allowing(1, vec![MoveInput::Step(dir)], 9, 1)),
                "the stored row keeps the remaining input, seq 9, allowance 1"
            );

            bt16_tick(&fx, T0 + 1_000);
            assert_eq!(
                w.battles.rows().len(),
                1,
                "second tick: the remaining input opens no second battle"
            );
            let ch = char_row(&w, 1);
            assert_eq!(
                (ch.move_queue, ch.acked_seq),
                (Vec::<MoveInput>::new(), 9),
                "second tick: the remaining input drained and published"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 1)),
                tt::enc(&intent_allowing(1, vec![], 9, 1)),
                "second tick: the stored row is drained, the allowance unchanged"
            );
        }

        // The walker alone in the zone, nothing left behind the grass step.
        {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            walker_queued(&w, a(), 1, start, vec![MoveInput::Step(dir)], 9);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            fx.reset_writes();
            bt16_tick(&fx, T0);
            assert_eq!(walker_anchors(&w), 1, "exactly one battle started");
            let ch = char_row(&w, 1);
            assert_eq!(
                (ch.tile_x, ch.tile_y, ch.move_queue, ch.acked_seq),
                (to.x, to.y, Vec::<MoveInput>::new(), 9),
                "the step applied, the empty queue and seq 9 published"
            );
            assert_eq!(
                fx.writes_to("character"),
                1,
                "the walker's character row is written once"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 1)),
                tt::enc(&intent_allowing(1, vec![], 9, 2)),
                "the stored row is empty, seq 9, allowance 2"
            );
        }

        // A bystander walking in the same tick, in both seeding orders.
        let (by_start, by_dir) = bt16_approach(false);
        let by_to = by_start.step(by_dir);
        for bystander_first in [true, false] {
            let order = if bystander_first {
                "bystander seeded first"
            } else {
                "walker seeded first"
            };
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            let by_walk = vec![MoveInput::Step(by_dir), MoveInput::Step(by_dir)];
            if bystander_first {
                walker_queued(&w, b(), 2, by_start, by_walk, 5);
                walker_queued(&w, a(), 1, start, walk.clone(), 9);
            } else {
                walker_queued(&w, a(), 1, start, walk.clone(), 9);
                walker_queued(&w, b(), 2, by_start, by_walk, 5);
            }
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            fx.reset_writes();
            bt16_tick(&fx, T0);
            let anchors = w.battles.rows();
            assert_eq!(anchors.len(), 1, "{order}: exactly one battle started");
            assert_eq!(
                anchors[0].player_identity,
                a(),
                "{order}: the walker is the battler"
            );
            assert_eq!(
                anchors[0].state.outcome,
                BattleOutcome::Ongoing,
                "{order}: the battle is ongoing"
            );
            let ch = char_row(&w, 1);
            assert_eq!(
                (ch.tile_x, ch.tile_y, ch.move_queue, ch.acked_seq),
                (to.x, to.y, vec![MoveInput::Step(dir)], 9),
                "{order}: the walker stands on the grass with its remaining queue and seq 9 published"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 1)),
                tt::enc(&intent_allowing(1, vec![MoveInput::Step(dir)], 9, 1)),
                "{order}: the walker's stored row keeps the remaining input, seq 9, allowance 1"
            );
            let by = char_row(&w, 2);
            assert_eq!(
                (by.tile_x, by.tile_y, by.move_queue, by.acked_seq),
                (by_to.x, by_to.y, vec![MoveInput::Step(by_dir)], 5),
                "{order}: the bystander moved one tile and publishes its post-drain queue, seq 5"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 2)),
                tt::enc(&intent(2, vec![MoveInput::Step(by_dir)], 5)),
                "{order}: the bystander's private row keeps its post-drain queue, seq 5"
            );
            assert_eq!(
                fx.writes_to("character"),
                2,
                "{order}: one character write per character"
            );
        }
    }

    /// A tick whose grass step empties the walker's ready budget row and whose start is refused,
    /// routine (at the preflight) or fault, publishes the post-drain queue on
    /// the character row in its one write and keeps it in the private row: the second input stays
    /// queued with seq 9, and the row's leftover allowance (2) is left as it is. Routine: the lead
    /// in an active offer, a fainted lead, a deletion-gated walker. Fault: a zero-defense lead
    /// (refused after the battle rows were inserted and undone) and a lead of a species the
    /// content lacks (refused before any insert).
    ///
    /// kills: the tick's queue copy emptied on every grass step, or on a refusal of either class;
    /// the allowance set by a refused start.
    #[test]
    fn nh_a_tick_whose_wild_start_is_refused_publishes_and_keeps_the_post_drain_queue() {
        type Refusal = (
            &'static str,
            for<'a, 'b, 'c> fn(&'a tt::World<'b>, &'c mut Monster),
        );
        let arms: [Refusal; 5] = [
            ("routine: the lead in an active offer", |w, _| {
                w.offers.seed(&tt::offer(1, a(), b(), vec![11]));
            }),
            ("routine: a fainted lead", |_, m| {
                m.current_hp = 0;
            }),
            ("routine: a deletion-gated walker", |w, _| {
                w.accounts.seed(&crate::accounts::requested_deletion(
                    crate::accounts::new_account_row(a(), String::new(), 0),
                    1,
                ));
            }),
            ("fault: a zero-defense lead", |_, m| {
                m.stat_defense = 0;
            }),
            ("fault: a lead of a species the content lacks", |_, m| {
                m.species_id = 9_999;
            }),
        ];
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        for (label, refuse) in arms {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            let mut lead = bt16_lead();
            refuse(&w, &mut lead);
            walker_queued(
                &w,
                a(),
                1,
                start,
                vec![MoveInput::Step(dir), MoveInput::Step(dir)],
                9,
            );
            seed_allowance(&w, 1, 2);
            w.seed_monster(&lead);
            bt16_arm(&fx, &w, a(), 0);
            fx.reset_writes();
            bt16_tick(&fx, T0);
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "{label}: the step was applied"
            );
            assert_eq!(bt16_counts(&w), [0; 6], "{label}: no battle opened");
            let ch = char_row(&w, 1);
            assert_eq!(
                (ch.move_queue, ch.acked_seq),
                (vec![MoveInput::Step(dir)], 9),
                "{label}: the post-drain queue is published with seq 9"
            );
            assert_eq!(
                tt::enc(&intent_row(&w, 1)),
                tt::enc(&intent_allowing(1, vec![MoveInput::Step(dir)], 9, 2)),
                "{label}: the private row keeps the post-drain queue with seq 9 and its allowance"
            );
            assert_eq!(fx.writes_to("character"), 1, "{label}: one character write");
        }
    }

    /// A battler's drained step onto an encounter tile, its budget row ready to fire, is applied,
    /// pays its cost and starts no battle, in every battle role (side A vs wild, side A vs player,
    /// side B): no battle row of any kind is written, the row is left at budget 0 disarmed (the
    /// preflight refuses a player in a battle), and nothing is drawn from the tick's random
    /// stream — `tt::c()`, its own row ready, stepping onto the same grass after the battler in
    /// the same tick gets the very battle it gets when the battler stands still. The draw probe
    /// is what sees a fire attempted for a battler in some role: the writer refuses a battler's
    /// second battle by itself, so without the preflight no row appears and only the stream
    /// shifts.
    ///
    /// Two controls. With the battle decided, the same step starts one battle for the walker, in
    /// every role. And the probe can see a draw at all, with the probe character handled after
    /// the walker: a walker out of battle with no budget row creates one on its costed step,
    /// drawing one `u32`, and starts nothing (the new row's grace is 4), and the probe
    /// character's battle then differs from the standing run (for at least one of three tick
    /// times). Were the probe character handled first, its battle would match in every run and
    /// that control fails.
    ///
    /// kills: the battler's drain skipped; the battler's cost not paid; a fire attempted for a
    /// battler in any one role (its seed draws shift the next character's battle); a second
    /// battle started for a battler; a probe that cannot see a draw.
    #[test]
    fn nh_a_battlers_step_onto_an_encounter_tile_starts_no_battle_and_draws_nothing_wr261204j_4() {
        /// Far above any battle id the writer mints, so the seeded anchor never collides.
        const HELD: u64 = 9_000_001;
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        let level = bt16_lead().level;

        // One zone-0 tick at `now`: the walker a() on `start` (stepping onto the grass, or with
        // nothing queued), lead 11 and the lead's level on its player row, its budget row ready
        // to fire when `walker_has_row` (none otherwise), the anchor HELD between `player` and
        // `opponent`; then `tt::c()`, its row ready, on `start` stepping onto the grass. Returns
        // the walker's tile, the six battle tables, the walker's battles other than HELD and its
        // budget row as `(budget, grace, armed, seen_entity_id, seen_zone, seen_lead_level)`.
        type Ran = (
            (i32, i32),
            Vec<Vec<Vec<u8>>>,
            usize,
            Option<(u32, u8, bool, u64, u32, u8)>,
        );
        let run = |player: Identity,
                   opponent: Identity,
                   outcome: BattleOutcome,
                   walker_steps: bool,
                   walker_has_row: bool,
                   now: i64|
         -> Ran {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            let queue = if walker_steps {
                vec![MoveInput::Step(dir)]
            } else {
                vec![]
            };
            walker_queued(&w, a(), 1, start, queue, 9);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            if !walker_has_row {
                assert_eq!(
                    bt16_budgets(&fx).remove(a()),
                    1,
                    "the walker has no budget row"
                );
            }
            w.battles.seed(&battle(HELD, player, opponent, outcome));
            walker_queued(&w, tt::c(), 3, start, vec![MoveInput::Step(dir)], 9);
            w.seed_monster(&tt::party_monster(tt::c(), (31, 1, 0, 200)));
            bt16_arm(&fx, &w, tt::c(), 0);
            bt16_tick(&fx, now);
            assert_eq!(
                w.battles
                    .rows()
                    .iter()
                    .filter(|r| r.player_identity == tt::c())
                    .count(),
                1,
                "the probe character opens its battle"
            );
            let walker_battles = w
                .battles
                .rows()
                .iter()
                .filter(|r| r.battle_id != HELD && r.player_identity == a())
                .count();
            let row = bt16_budgets(&fx)
                .rows()
                .into_iter()
                .find(|r| r.identity == a())
                .map(|r| {
                    (
                        r.budget,
                        r.grace,
                        r.armed,
                        r.seen_entity_id,
                        r.seen_zone,
                        r.seen_lead_level,
                    )
                });
            (bt16_walker_at(&w), bt16_snapshot(&w), walker_battles, row)
        };

        for (label, player, opponent) in battle_roles() {
            let (tile, stepped, started, row) =
                run(player, opponent, BattleOutcome::Ongoing, true, true, T0);
            assert_eq!(tile, (to.x, to.y), "{label}: the battler's step is applied");
            assert_eq!(started, 0, "{label}: no battle started for the battler");
            assert_eq!(
                row,
                Some((0, 0, false, 1, 0, level)),
                "{label}: the battler's step pays its cost and the refused preflight disarms"
            );
            let (tile, standing, _, row) =
                run(player, opponent, BattleOutcome::Ongoing, false, true, T0);
            assert_eq!(tile, (start.x, start.y), "{label}: the standing run");
            assert_eq!(
                row,
                Some((1, 0, true, 1, 0, level)),
                "{label}: the standing run leaves the ready row"
            );
            assert!(
                stepped == standing,
                "{label}: the battler's step writes no battle row and draws nothing"
            );

            let (tile, _, started, _) =
                run(player, opponent, BattleOutcome::SideAWins, true, true, T0);
            assert_eq!(tile, (to.x, to.y), "{label}: control: the step");
            assert_eq!(
                started, 1,
                "{label}: control: with the battle decided the step starts one battle"
            );
        }

        // Control: the probe sees a draw made by a walker handled before it.
        let shifted = [T0, T0 + 1_000, T0 + 2_000].into_iter().any(|now| {
            let (tile, drawn, started, row) = run(
                a(),
                crate::WILD_IDENTITY,
                BattleOutcome::SideAWins,
                true,
                false,
                now,
            );
            assert_eq!(tile, (to.x, to.y), "control at {now}: the step");
            assert_eq!(
                started, 0,
                "control at {now}: the step that creates the budget row starts nothing"
            );
            assert_eq!(
                row.map(|(_, grace, ..)| grace),
                Some(4),
                "control at {now}: the step created the walker's row, grace 4"
            );
            let (_, still, _, _) = run(
                a(),
                crate::WILD_IDENTITY,
                BattleOutcome::SideAWins,
                false,
                false,
                now,
            );
            drawn != still
        });
        assert!(
            shifted,
            "control: a drawing walker shifts the probe character's battle, so the probe \
             character is handled after the walker and the probe can see a draw"
        );
    }

    /// The six tables a started battle writes, in `bt16_counts`' order, each as its encoded rows.
    fn bt16_snapshot(w: &tt::World<'_>) -> Vec<Vec<Vec<u8>>> {
        vec![
            w.battles.rows().iter().map(tt::enc).collect(),
            w.tacticals.rows().iter().map(tt::enc).collect(),
            w.secrets.rows().iter().map(tt::enc).collect(),
            w.wild_units.rows().iter().map(tt::enc).collect(),
            w.clocks.rows().iter().map(tt::enc).collect(),
            w.units.rows().iter().map(tt::enc).collect(),
        ]
    }

    /// A tick's wild starts draw from the tick's random stream in zone order: a character whose
    /// costed step fires its budget row draws the encounter seed, then the battle seed, starts
    /// with those seeds, then draws the new budget's `u32`; a character whose costed step creates
    /// its budget row draws that row's `u32` and fires nothing; a character whose countdown is
    /// refused at the preflight, or that fails a guard (a step onto a plain tile, no `player`
    /// row), draws nothing. Over a crowd (a player-less plain walker, a player-less grass walker,
    /// then `a()`, `b()` whose lead its own offer holds, `d` with no budget row, `tt::c()`, all
    /// stepping onto grass, every other player's row ready to fire) one tick leaves the six battle
    /// tables exactly as direct starts leave them fed from the same stream in that order: two
    /// battles, for `a()` and `tt::c()`, with `b()` refused as routine. A lone walker's tick
    /// equals the direct start fed encounter seed then battle seed, and differs from one fed the
    /// seeds swapped and from one that draws a `u32` before the seeds.
    ///
    /// kills: an extra draw for a character that fails a guard (a non-grass step, a player-less
    /// character on grass) or whose preflight refuses; the new budget's draw skipped or taken
    /// before the start; the created row's draw skipped; the two seeds swapped; a roll drawn
    /// before the seeds.
    #[test]
    fn nh_a_ticks_wild_starts_take_the_roll_then_the_two_seeds_and_only_a_rolling_character_draws()
    {
        use crate::tactics::{start_wild_tactical, WildStartRefusal};
        use spacetimedb::ReducerContext;

        /// The crowd's player with no budget row.
        fn d() -> Identity {
            Identity::from_byte_array([0xD4; 32])
        }

        /// Entity 51 (no player row) stepping onto a plain tile, entity 52 (no player row)
        /// stepping onto grass, then `a()`, `b()` (its lead in its own active offer), `d()`
        /// (entity 4, no budget row) and `tt::c()` stepping onto grass with a one-monster party
        /// each and the lead's level on their player rows — seeded in that order. `a()`, `b()`
        /// and `tt::c()` hold a budget row ready to fire.
        fn crowd(
            fx: &Fixture,
            w: &tt::World<'_>,
            plain: (game_core::TilePos, Direction),
            grass: (game_core::TilePos, Direction),
        ) {
            for (entity_id, (from, dir)) in [(51, plain), (52, grass)] {
                w.characters.seed(&Character {
                    zone_id: 0,
                    tile_x: from.x,
                    tile_y: from.y,
                    ..character(entity_id, vec![MoveInput::Step(dir)], ActionState::Idle)
                });
                w.intents
                    .seed(&intent(entity_id, vec![MoveInput::Step(dir)], 0));
            }
            let step = || vec![MoveInput::Step(grass.1)];
            walker_queued(w, a(), 1, grass.0, step(), 9);
            w.seed_monster(&bt16_lead());
            bt16_arm(fx, w, a(), 0);
            walker_queued(w, b(), 2, grass.0, step(), 9);
            w.seed_monster(&tt::party_monster(b(), (21, 1, 0, 200)));
            w.offers.seed(&tt::offer(1, b(), tt::c(), vec![21]));
            bt16_arm(fx, w, b(), 0);
            walker_queued(w, d(), 4, grass.0, step(), 9);
            w.seed_monster(&tt::party_monster(d(), (41, 1, 0, 200)));
            bt16_arm(fx, w, d(), 0);
            assert_eq!(bt16_budgets(fx).remove(d()), 1, "d() has no budget row");
            walker_queued(w, tt::c(), 3, grass.0, step(), 9);
            w.seed_monster(&tt::party_monster(tt::c(), (31, 1, 0, 200)));
            bt16_arm(fx, w, tt::c(), 0);
        }

        /// Draws a start's two seeds from a tick's random stream.
        type Draw = fn(&ReducerContext) -> (u64, u64);

        /// `a()` alone stepping onto grass, its row ready to fire, then the tick (`draw` is
        /// `None`) or a direct start fed the seeds `draw` returns from the stream the tick at `T0`
        /// sees; the six battle tables.
        fn lone(grass: (game_core::TilePos, Direction), draw: Option<Draw>) -> Vec<Vec<Vec<u8>>> {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            walker_queued(&w, a(), 1, grass.0, vec![MoveInput::Step(grass.1)], 9);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            match draw {
                None => bt16_tick(&fx, T0),
                Some(draw) => {
                    let started = fx.run_as_at(tt::module(), at(T0), |ctx| {
                        let (es, bs) = draw(ctx);
                        start_wild_tactical(ctx, a(), es, bs, None)
                    });
                    assert!(
                        started.is_ok(),
                        "the direct start opens a battle: {started:?}"
                    );
                }
            }
            bt16_snapshot(&w)
        }

        let grass = bt16_approach(true);
        let plain = bt16_approach(false);

        // Direct starts fed from the stream of the tick at T0, in the crowd's order: a()'s seeds,
        // its start and its new budget; b()'s refused start, which draws nothing; d()'s created
        // row; tt::c()'s seeds, its start and its new budget.
        let (results, reference) = {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            crowd(&fx, &w, plain, grass);
            let results: Vec<Result<u64, WildStartRefusal>> =
                fx.run_as_at(tt::module(), at(T0), |ctx| {
                    let fire = |who: Identity| -> Result<u64, WildStartRefusal> {
                        let es: u64 = ctx.random();
                        let bs: u64 = ctx.random();
                        let started = start_wild_tactical(ctx, who, es, bs, None);
                        let _new_budget: u32 = ctx.random();
                        started
                    };
                    let a_start = fire(a());
                    let b_start = start_wild_tactical(ctx, b(), 0, 0, None);
                    let _created_row: u32 = ctx.random();
                    let c_start = fire(tt::c());
                    vec![a_start, b_start, c_start]
                });
            (results, bt16_snapshot(&w))
        };
        assert_eq!(results.len(), 3, "reference: three direct starts");
        assert!(
            results[0].is_ok(),
            "reference: a()'s start opens a battle: {:?}",
            results[0]
        );
        assert_eq!(
            results[1],
            Err(WildStartRefusal::Routine(
                "monster is in an active trade".to_string()
            )),
            "reference: b()'s trade-held lead is refused as routine"
        );
        assert!(
            results[2].is_ok(),
            "reference: tt::c()'s start opens a battle: {:?}",
            results[2]
        );

        // The same crowd, one tick.
        let ticked = {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            crowd(&fx, &w, plain, grass);
            bt16_tick(&fx, T0);
            assert_eq!(
                bt16_counts(&w),
                [2, 2, 2, 2, 2, 4],
                "the tick opens two battles"
            );
            let battlers: Vec<Identity> =
                w.battles.rows().iter().map(|r| r.player_identity).collect();
            assert!(
                battlers.len() == 2 && battlers.contains(&a()) && battlers.contains(&tt::c()),
                "the battlers are a() and tt::c(): {battlers:?}"
            );
            assert_eq!(
                bt16_budgets(&fx)
                    .rows()
                    .iter()
                    .find(|r| r.identity == d())
                    .map(|r| r.grace),
                Some(4),
                "d()'s step created its budget row, grace 4"
            );
            bt16_snapshot(&w)
        };
        assert_eq!(
            ticked, reference,
            "the tick's battle tables equal the direct starts fed from the stream in order"
        );

        // The equality is sensitive to the draw order.
        let in_order: fn(&ReducerContext) -> (u64, u64) = |ctx| {
            let es: u64 = ctx.random();
            let bs: u64 = ctx.random();
            (es, bs)
        };
        let swapped: fn(&ReducerContext) -> (u64, u64) = |ctx| {
            let es: u64 = ctx.random();
            let bs: u64 = ctx.random();
            (bs, es)
        };
        let rolled_first: fn(&ReducerContext) -> (u64, u64) = |ctx| {
            let _roll: u32 = ctx.random();
            let es: u64 = ctx.random();
            let bs: u64 = ctx.random();
            (es, bs)
        };
        let lone_tick = lone(grass, None);
        assert_eq!(
            lone(grass, Some(in_order)),
            lone_tick,
            "a lone walker's tick equals the direct start fed encounter seed, battle seed"
        );
        assert_ne!(
            lone(grass, Some(swapped)),
            lone_tick,
            "control: the seeds swapped give other battle rows"
        );
        assert_ne!(
            lone(grass, Some(rolled_first)),
            lone_tick,
            "control: a u32 drawn before the seeds gives other battle rows"
        );
    }

    /// A wild start's writer fault logs one `wild_start_error` line from `movement` carrying the
    /// tick's zone, the writer's refusal and the number of faults the limiter swallowed since the
    /// last line. In zone 1 a countdown that fires for a lead of a species the content lacks logs
    /// `zone` 1, that reason and
    /// `suppressed` 0; two more faults inside the window add no line; the fault at the window's end
    /// logs the same line with `suppressed` 2. Each tick applies the step and opens no battle.
    ///
    /// kills: a hard-coded zone; a hard-coded suppressed count; a reason or field dropped from
    /// the line.
    #[test]
    fn nh_a_wild_start_fault_line_carries_its_zone_its_reason_and_the_suppressed_count() {
        log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
        log::set_max_level(log::LevelFilter::Info);
        let (start, dir) = bt16_approach_in(1, true);
        let to = start.step(dir);
        let t = T0 + 400_000_000;
        let fx = fixture();
        let w = bt16_world(&fx, bt16_always());
        assert_eq!(
            w.encounters.remove(1),
            1,
            "PRECONDITION: the tactical world seeds zone 1's shipped encounter row"
        );
        w.encounters.seed(&crate::schema::EncounterRow {
            zone_id: 1,
            ..bt16_always()
        });
        w.players.seed(&Player {
            identity: a(),
            entity_id: 1,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        let mut lead = bt16_lead();
        lead.species_id = 9_999;
        w.seed_monster(&lead);
        // One zone-1 tick at the given time over the walker, its budget row ready to fire,
        // stepping from `start` onto the grass.
        let fault_tick = |now: i64| {
            bt16_arm(&fx, &w, a(), 1);
            w.characters.seed(&Character {
                zone_id: 1,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
            });
            w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
            let sched = MovementTickSchedule {
                id: 2,
                zone_id: 1,
                scheduled_at: ScheduleAt::Time(at(now)),
            };
            assert_eq!(
                fx.run_as_at(tt::module(), at(now), |ctx| movement_tick(ctx, sched)),
                Ok(())
            );
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "the step at {now} was applied"
            );
            assert_eq!(
                bt16_counts(&w),
                [0; 6],
                "the fault at {now} opened no battle"
            );
            assert_eq!(w.characters.remove(1), 1, "the walker's row is cleared");
            assert_eq!(w.intents.remove(1), 1, "and so is its intent row");
        };
        let target = "monster_realm_module::movement".to_string();
        let first = (
            target.clone(),
            "{\"evt\":\"wild_start_error\",\"zone\":1,\"reason\":\"species 9999 not in content\",\"suppressed\":0}"
                .to_string(),
        );
        let second = (
            target,
            "{\"evt\":\"wild_start_error\",\"zone\":1,\"reason\":\"species 9999 not in content\",\"suppressed\":2}"
                .to_string(),
        );

        fault_tick(t);
        assert_eq!(
            mv_lines("wild_start_error"),
            vec![first.clone()],
            "the first fault logs its zone, its reason and suppressed 0"
        );
        fault_tick(t + 1);
        fault_tick(t + 2);
        assert_eq!(
            mv_lines("wild_start_error"),
            vec![first.clone()],
            "the faults inside the window add no line"
        );
        fault_tick(t + 5_000);
        assert_eq!(
            mv_lines("wild_start_error"),
            vec![first, second],
            "the fault at the window's end logs the two swallowed faults"
        );
    }

    /// The generated module definition's private `encounter` table holds exactly the columns
    /// `zone_id`, `kind_rates`, `entries`, in that order, with `zone_id` a u32 and `kind_rates`
    /// an array of u16.
    ///
    /// kills: a per-kind rate column kept beside `kind_rates`; the rate list under another name;
    /// a column dropped or reordered; the rate list or the zone id stored as another type.
    #[test]
    fn nh_the_generated_encounter_table_holds_one_per_kind_rate_column_wr261204r_1() {
        use spacetimedb::sats::AlgebraicType;
        use spacetimedb::spacetimedb_lib::db::raw_def::v10::RawModuleDefV10;
        let fx = fixture();
        let def: RawModuleDefV10 = fx.module_def();
        let ts = def
            .typespace()
            .unwrap_or_else(|| panic!("the generated module def carries no typespace"));
        let tables = def
            .tables()
            .unwrap_or_else(|| panic!("the generated module def carries no Tables section"));
        let Some(t) = tables.iter().find(|t| &*t.source_name == "encounter") else {
            panic!("`encounter` is not in the generated module def")
        };
        let AlgebraicType::Product(row) = &ts[t.product_type_ref] else {
            panic!("`encounter`'s row type is not a product")
        };
        let columns: Vec<String> = row
            .elements
            .iter()
            .map(|e| e.name.as_deref().unwrap_or("").to_string())
            .collect();
        assert_eq!(
            columns,
            vec![
                "zone_id".to_string(),
                "kind_rates".to_string(),
                "entries".to_string()
            ],
            "the encounter row's generated columns"
        );
        let ty_of = |name: &str| {
            &row.elements
                .iter()
                .find(|e| e.name.as_deref() == Some(name))
                .unwrap_or_else(|| panic!("`encounter` has no `{name}` column"))
                .algebraic_type
        };
        assert!(
            matches!(ty_of("zone_id"), AlgebraicType::U32),
            "`zone_id` is a u32 column: {:?}",
            ty_of("zone_id")
        );
        match ty_of("kind_rates") {
            AlgebraicType::Array(array) => assert!(
                matches!(*array.elem_ty, AlgebraicType::U16),
                "`kind_rates` is an array of u16: {:?}",
                array.elem_ty
            ),
            other => panic!("`kind_rates` is not an array column: {other:?}"),
        }
    }

    /// A player's step from floor (27, 6) onto the sand tile (28, 6) of zone 1, its budget row
    /// ready to fire, costs at the row's Sand slot: with only Sand at 1000 the tick opens exactly
    /// one tactical wild battle; with Grass and Water at 1000 and Sand at 0 it opens nothing. The
    /// step is applied in both.
    ///
    /// kills: the cost reading the Grass slot (or any one fixed slot) for every kind; the Water
    /// and Sand slots swapped; a sand step treated as a kind with no encounter.
    #[test]
    fn nh_a_step_onto_sand_rolls_at_the_rows_sand_slot_wr261204r_2() {
        use game_core::{EncounterKind, TilePos};
        let start = TilePos { x: 27, y: 6 };
        let to = TilePos { x: 28, y: 6 };
        {
            let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
            let map = game_core::map_for(1, zone_maps).expect("zone 1's shipped map");
            assert_eq!(
                (
                    map.is_walkable(start),
                    map.encounter_kind_at(start),
                    map.warp_at(start).is_none()
                ),
                (true, EncounterKind::None, true),
                "PRECONDITION: (27, 6) of zone 1 is walkable, of no encounter kind, warp-free"
            );
            assert_eq!(
                (
                    map.is_walkable(to),
                    map.encounter_kind_at(to),
                    map.warp_at(to).is_none()
                ),
                (true, EncounterKind::Sand, true),
                "PRECONDITION: (28, 6) of zone 1 is walkable sand, warp-free"
            );
            assert_eq!(
                start.step(Direction::East),
                to,
                "PRECONDITION: East leads onto it"
            );
        }
        let arms: [(&str, Vec<u16>, bool); 2] = [
            ("only Sand rated 1000", vec![0, 0, 1000], true),
            (
                "Grass and Water rated 1000, Sand 0",
                vec![1000, 1000, 0],
                false,
            ),
        ];
        for (label, kind_rates, opens) in arms {
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            assert_eq!(
                w.encounters.remove(1),
                1,
                "PRECONDITION: the tactical world seeds zone 1's shipped encounter row"
            );
            w.encounters.seed(&crate::schema::EncounterRow {
                zone_id: 1,
                kind_rates,
                ..bt16_always()
            });
            w.players.seed(&Player {
                identity: a(),
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 1);
            w.characters.seed(&Character {
                zone_id: 1,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![MoveInput::Step(Direction::East)], ActionState::Idle)
            });
            w.intents
                .seed(&intent(1, vec![MoveInput::Step(Direction::East)], 0));
            let sched = MovementTickSchedule {
                id: 2,
                zone_id: 1,
                scheduled_at: ScheduleAt::Time(at(T0)),
            };
            assert_eq!(
                fx.run_as_at(tt::module(), at(T0), |ctx| movement_tick(ctx, sched)),
                Ok(())
            );
            assert_eq!(
                bt16_walker_at(&w),
                (to.x, to.y),
                "{label}: the step onto the sand was applied"
            );
            if !opens {
                assert_eq!(
                    bt16_counts(&w),
                    [0; 6],
                    "{label}: no battle of either engine"
                );
                continue;
            }
            let counts = bt16_counts(&w);
            assert_eq!(
                (counts[0], counts[1], counts[2], counts[4]),
                (1, 1, 1, 1),
                "{label}: exactly one battle anchor, battle_tactical, battle_secret and battle_clock"
            );
            let anchor = &w.battles.rows()[0];
            assert_eq!(
                (anchor.player_identity, anchor.opponent_identity),
                (a(), crate::WILD_IDENTITY),
                "{label}: the walker fights a wild"
            );
            assert_eq!(
                w.tactical(anchor.battle_id).kind,
                game_core::tactics::BattleKind::Wild,
                "{label}: a tactical wild battle"
            );
        }
    }

    /// One zone-1 `movement_tick` over a fresh fixture: zone 1's encounter row rated
    /// `kind_rates`, player A (level-5 lead, its budget row ready to fire) on `start` with one
    /// queued `Step(dir)`. Returns the walker's character row and `bt16_counts` after the tick.
    fn wade_zone_1_tick(
        kind_rates: Vec<u16>,
        start: game_core::TilePos,
        dir: Direction,
    ) -> (Character, [usize; 6]) {
        let fx = fixture();
        let w = bt16_world(&fx, bt16_always());
        assert_eq!(
            w.encounters.remove(1),
            1,
            "PRECONDITION: the tactical world seeds zone 1's shipped encounter row"
        );
        w.encounters.seed(&crate::schema::EncounterRow {
            zone_id: 1,
            kind_rates,
            ..bt16_always()
        });
        w.players.seed(&Player {
            identity: a(),
            entity_id: 1,
            name: String::new(),
            online: true,
            discriminator: 0,
            lead_level: 0,
        });
        w.seed_monster(&bt16_lead());
        bt16_arm(&fx, &w, a(), 1);
        w.characters.seed(&Character {
            zone_id: 1,
            tile_x: start.x,
            tile_y: start.y,
            ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
        });
        w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
        let sched = MovementTickSchedule {
            id: 2,
            zone_id: 1,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        assert_eq!(
            fx.run_as_at(tt::module(), at(T0), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
        let row = w
            .characters
            .rows()
            .into_iter()
            .find(|c| c.entity_id == 1)
            .expect("the walker's character row");
        (row, bt16_counts(&w))
    }

    /// The real `movement_tick` over zone 1's shipped map moves a player from the sand (30, 6)
    /// South onto the shallow water (30, 7), walking, and turns a player on the shallow (20, 10)
    /// East toward the deep (21, 10) without moving it. Every rate is 0, and no battle opens.
    ///
    /// kills: a server step check that is not the game-core rule (a stale walkable table); deep
    /// water opened with shallow.
    #[test]
    fn nh_the_tick_moves_a_player_onto_shallow_water_and_stops_it_at_deep_water_wr261204u_1() {
        use game_core::{TileKind, TilePos};
        let sand = TilePos { x: 30, y: 6 };
        let shallow = TilePos { x: 30, y: 7 };
        let shore = TilePos { x: 20, y: 10 };
        let deep = TilePos { x: 21, y: 10 };
        {
            let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
            let map = game_core::map_for(1, zone_maps).expect("zone 1's shipped map");
            for (p, kind) in [
                (sand, TileKind::Sand),
                (shallow, TileKind::ShallowWater),
                (shore, TileKind::ShallowWater),
                (deep, TileKind::DeepWater),
            ] {
                assert_eq!(
                    (map.terrain_at(p), map.warp_at(p).is_none()),
                    (Some(kind), true),
                    "PRECONDITION: {p:?} of zone 1 is {kind:?}, warp-free"
                );
            }
            assert_eq!(sand.step(Direction::South), shallow, "PRECONDITION");
            assert_eq!(shore.step(Direction::East), deep, "PRECONDITION");
        }
        {
            let (row, counts) = wade_zone_1_tick(vec![0, 0, 0], sand, Direction::South);
            assert_eq!(
                (row.tile_x, row.tile_y),
                (shallow.x, shallow.y),
                "the step onto shallow water is applied"
            );
            assert_eq!(row.action, ActionState::Walking, "a wade walks");
            assert_eq!(counts, [0; 6], "no battle at rate 0");
        }
        {
            let (row, counts) = wade_zone_1_tick(vec![0, 0, 0], shore, Direction::East);
            assert_eq!(
                (row.tile_x, row.tile_y),
                (shore.x, shore.y),
                "deep water stops the step"
            );
            assert_eq!(row.facing, Direction::East, "the bump turns the player");
            assert_eq!(row.action, ActionState::Idle, "a bump is idle");
            assert_eq!(counts, [0; 6], "no battle at rate 0");
        }
    }

    /// A player's step from the sand (30, 6) South onto the shallow water (30, 7) of zone 1, its
    /// budget row ready to fire, costs at the row's Water slot: with only Water at 1000 the tick
    /// opens exactly one tactical wild battle; with Grass and Sand at 1000 and Water 0 it opens
    /// nothing. Under zone 0's shipped row (Grass 200 only), a step from (3, 12) East onto the
    /// pond (4, 12) with the same ready row opens nothing, while a step onto zone 0's tall grass
    /// at the same time opens a tactical wild battle. The step is applied in every arm.
    ///
    /// kills: the cost reading the Grass or Sand slot for a water step; a water step treated as
    /// a kind with no encounter; zone 0's pond costing its Grass rate (the grass control shows
    /// that rate fires the row).
    #[test]
    fn nh_a_step_onto_shallow_water_rolls_at_the_rows_water_slot_wr261204u_2() {
        use game_core::{EncounterKind, TilePos};
        let start = TilePos { x: 30, y: 6 };
        let to = TilePos { x: 30, y: 7 };
        let pond_from = TilePos { x: 3, y: 12 };
        let pond = TilePos { x: 4, y: 12 };
        {
            let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
            let map = game_core::map_for(1, zone_maps).expect("zone 1's shipped map");
            assert_eq!(
                (map.encounter_kind_at(start), map.warp_at(start).is_none()),
                (EncounterKind::Sand, true),
                "PRECONDITION: (30, 6) of zone 1 is sand, warp-free"
            );
            assert_eq!(
                (map.encounter_kind_at(to), map.warp_at(to).is_none()),
                (EncounterKind::Water, true),
                "PRECONDITION: (30, 7) of zone 1 is water, warp-free"
            );
            assert_eq!(start.step(Direction::South), to, "PRECONDITION");
            let map0 = game_core::map_for(0, zone_maps).expect("zone 0's shipped map");
            assert_eq!(
                (
                    map0.encounter_kind_at(pond_from),
                    map0.warp_at(pond_from).is_none()
                ),
                (EncounterKind::None, true),
                "PRECONDITION: (3, 12) of zone 0 is of no encounter kind, warp-free"
            );
            assert_eq!(
                (map0.encounter_kind_at(pond), map0.warp_at(pond).is_none()),
                (EncounterKind::Water, true),
                "PRECONDITION: (4, 12) of zone 0 is water, warp-free"
            );
            assert_eq!(pond_from.step(Direction::East), pond, "PRECONDITION");
        }
        let arms: [(&str, Vec<u16>, bool); 2] = [
            ("only Water rated 1000", vec![0, 1000, 0], true),
            (
                "Grass and Sand rated 1000, Water 0",
                vec![1000, 0, 1000],
                false,
            ),
        ];
        for (label, kind_rates, opens) in arms {
            let (row, counts) = wade_zone_1_tick(kind_rates, start, Direction::South);
            assert_eq!(
                (row.tile_x, row.tile_y),
                (to.x, to.y),
                "{label}: the step onto the water was applied"
            );
            if !opens {
                assert_eq!(counts, [0; 6], "{label}: no battle of either engine");
                continue;
            }
            assert_eq!(
                (counts[0], counts[1], counts[2], counts[4]),
                (1, 1, 1, 1),
                "{label}: exactly one battle anchor, battle_tactical, battle_secret and battle_clock"
            );
        }
        // One zone-0 tick at `now` over a fresh fixture under zone 0's shipped row (Grass 200,
        // no Water or Sand rate; the level-5 lead is in band): the walker's tile, the battle
        // row counts, and whether the one battle anchor is a tactical wild battle.
        let zone_0_tick = |from: TilePos, dir: Direction, now: i64| {
            let fx = fixture();
            let w = bt16_world(
                &fx,
                crate::schema::EncounterRow {
                    zone_id: 0,
                    kind_rates: vec![200, 0, 0],
                    entries: vec![
                        crate::schema::EncounterEntryRow {
                            species_id: 1,
                            weight: 10,
                            min_level: 3,
                            max_level: 7,
                        },
                        crate::schema::EncounterEntryRow {
                            species_id: 2,
                            weight: 7,
                            min_level: 3,
                            max_level: 7,
                        },
                        crate::schema::EncounterEntryRow {
                            species_id: 3,
                            weight: 5,
                            min_level: 4,
                            max_level: 8,
                        },
                    ],
                },
            );
            bt16_walker(&w, from, dir, vec![bt16_lead()]);
            bt16_arm(&fx, &w, a(), 0);
            bt16_tick(&fx, now);
            let anchors = w.battles.rows();
            let wild = anchors.len() == 1
                && anchors[0].player_identity == a()
                && anchors[0].opponent_identity == crate::WILD_IDENTITY
                && w.tactical(anchors[0].battle_id).kind == game_core::tactics::BattleKind::Wild;
            (bt16_walker_at(&w), bt16_counts(&w), wild)
        };
        let (grass_from, grass_dir) = bt16_approach(true);
        let grass = grass_from.step(grass_dir);
        let (at_tile, counts, _) = zone_0_tick(pond_from, Direction::East, T0);
        assert_eq!(
            at_tile,
            (pond.x, pond.y),
            "zone 0: the step onto the pond was applied"
        );
        assert_eq!(counts, [0; 6], "zone 0: the pond starts no battle");
        // Control: the same row, lead, budget row and time on a grass step.
        let (at_tile, _, wild) = zone_0_tick(grass_from, grass_dir, T0);
        assert_eq!(
            at_tile,
            (grass.x, grass.y),
            "zone 0: the step onto the grass was applied"
        );
        assert!(
            wild,
            "control: a zone-0 grass step at Grass 200 fires the same budget row and opens one \
             tactical wild battle"
        );
    }

    /// A step onto tall grass of a zone whose encounter row holds one slot more than
    /// `EncounterKind::RATED` starts no battle, the tick still returns Ok and applies the step,
    /// and the refusal is logged through the `encounter_table_error` limiter: one line naming
    /// zone 0 with `suppressed` 0, no line for a second refused step inside the 5000 ms window,
    /// and a line with `suppressed` 1 for a third refused step past it. The firing case of the
    /// same walker setup under a legal always-firing row is pinned by the sand-slot test above
    /// and the bt16 trigger tests.
    ///
    /// kills: a panic or `?`/abort on the refused row; the trigger falling through with some
    /// default table (a battle opens); logging on every refused step; never logging.
    #[test]
    fn nh_a_row_with_more_slots_than_kinds_starts_no_battle_and_logs_once_wr261204r_3() {
        log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
        log::set_max_level(log::LevelFilter::Info);
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        let t = T0;
        let fx = fixture();
        let w = bt16_world(
            &fx,
            crate::schema::EncounterRow {
                kind_rates: vec![1000, 1000, 1000, 1000],
                ..bt16_always()
            },
        );
        bt16_walker(&w, start, dir, vec![bt16_lead()]);
        // Put the walker back on `start` with one queued step onto the grass.
        let reseat = || {
            assert_eq!(w.characters.remove(1), 1, "the walker's row is re-seeded");
            w.characters.seed(&Character {
                zone_id: 0,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![MoveInput::Step(dir)], ActionState::Idle)
            });
            assert_eq!(w.intents.remove(1), 1, "and so is its intent row");
            w.intents.seed(&intent(1, vec![MoveInput::Step(dir)], 0));
        };

        // (a) + (b): the first refused step.
        bt16_tick(&fx, t);
        assert_eq!(
            bt16_walker_at(&w),
            (to.x, to.y),
            "the step onto grass was applied"
        );
        assert_eq!(bt16_counts(&w), [0; 6], "the refused row opened no battle");
        let lines = mv_lines("encounter_table_error");
        assert_eq!(
            lines.len(),
            1,
            "the refused row is logged exactly once: {lines:?}"
        );
        let (target, line) = &lines[0];
        assert_eq!(
            target, "monster_realm_module::movement",
            "logged by movement"
        );
        assert!(
            line.contains("\"zone\":0,"),
            "the line names zone 0: {line}"
        );
        assert!(
            line.contains("\"suppressed\":0}"),
            "the first line suppressed nothing: {line}"
        );

        // (c): a second refused step inside the window adds no line.
        reseat();
        bt16_tick(&fx, t + 1);
        assert_eq!(
            bt16_walker_at(&w),
            (to.x, to.y),
            "the second step onto grass was applied"
        );
        assert_eq!(
            bt16_counts(&w),
            [0; 6],
            "the second refused step opened no battle"
        );
        assert_eq!(
            mv_lines("encounter_table_error").len(),
            1,
            "inside the window the second refusal is suppressed, not logged"
        );

        // (d): a third refused step past the window logs the one suppressed refusal.
        reseat();
        bt16_tick(&fx, t + 5_001);
        assert_eq!(
            bt16_walker_at(&w),
            (to.x, to.y),
            "the third step onto grass was applied"
        );
        assert_eq!(
            bt16_counts(&w),
            [0; 6],
            "the third refused step opened no battle"
        );
        let lines = mv_lines("encounter_table_error");
        assert_eq!(
            lines.len(),
            2,
            "past the window the refusal logs a second line: {lines:?}"
        );
        assert!(
            lines[1].1.contains("\"zone\":0,") && lines[1].1.contains("\"suppressed\":1}"),
            "the second line names zone 0 and the one suppressed refusal: {}",
            lines[1].1
        );
    }

    /// NPC wander runs on the SERVER tick counter `now / STEP_MS`, gated by the
    /// game-core cadence (QF5.2): for a run of tick times, a wandering NPC at home
    /// ends each tick exactly where `npc_step_due(NPC, tick)`, `game_core::npc_decide`
    /// (fed that counter) and `apply_move` put it — it moves iff the tick is due AND
    /// `npc_decide` answers `Some`. The sample is self-checked to contain times where
    /// `now % STEP_MS` and `now * STEP_MS` would decide differently, a due tick that
    /// moves, and a NOT-due tick where `npc_decide` alone would have moved.
    ///
    /// kills: the tick-counter division replaced by `%` or `*`; the cadence being
    /// ignored (the NPC steps on every tick `npc_decide` allows); a cadence phase
    /// that ignores the npc_id (`tick % NPC_STEP_TICKS`; NPC 901 has a non-zero
    /// residue, so the id-less phase picks different ticks).
    #[test]
    fn nh_movement_tick_npc_wander_uses_the_step_tick_counter() {
        use game_core::npc::rules::npc_step_due;
        use game_core::{Millis, STEP_MS};
        let zone = QF5_ZONE;
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(zone, zone_maps).expect("zone 0 map");
        // The first zone-0 tile with four open neighbours (the shared qf5 helper).
        let (home, _) = qf5_homes();
        // 901 % NPC_STEP_TICKS == 1 (non-zero): an id-less phase picks other ticks.
        const NPC: u64 = 901;
        const RADIUS: u8 = QF5_RADIUS;
        let start = || Character {
            zone_id: zone,
            tile_x: home.x,
            tile_y: home.y,
            ..character(NPC, vec![], ActionState::Idle)
        };
        let decide =
            |tick: u64| game_core::npc_decide(home, home, RADIUS, start().facing, NPC, tick, &map);
        let step = STEP_MS.unsigned_abs();
        let nows: Vec<i64> = (0..40).map(|k| T0 + k * 200 + 37).collect();
        let tick = |now: i64| now.unsigned_abs() / step;
        // What the cadence-gated tick decides: only a due tick consults `npc_decide`.
        let gated = |t: u64| {
            if npc_step_due(NPC, t) {
                decide(t)
            } else {
                None
            }
        };
        assert!(
            nows.iter()
                .any(|&n| gated(tick(n)) != gated(n.unsigned_abs() % step)),
            "the sample must discriminate `/` from `%`"
        );
        assert!(
            nows.iter()
                .any(|&n| gated(tick(n)) != gated(n.unsigned_abs().wrapping_mul(step))),
            "the sample must discriminate `/` from `*`"
        );
        assert!(
            nows.iter()
                .any(|&n| npc_step_due(NPC, tick(n)) && decide(tick(n)).is_some()),
            "the sample must contain a DUE tick where the NPC moves"
        );
        assert!(
            nows.iter()
                .any(|&n| !npc_step_due(NPC, tick(n)) && decide(tick(n)).is_some()),
            "the sample must contain a NOT-due tick where npc_decide alone would move (the cadence has teeth)"
        );
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = || MovementTickSchedule {
            id: 1,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        for now in nows {
            let fx = fixture();
            // `qf5_world` registers `npc` (both indexes) and a scannable
            // `player_conversation` (QF5.1); no conversation rows are seeded here.
            let q = qf5_world(&fx);
            q.npcs.seed(&qf5_npc_row(NPC, home));
            q.w.chars.seed(&start());
            q.w.bystander(zone);
            assert_eq!(
                fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched())),
                Ok(())
            );
            let mut want = start();
            if let Some(d) = gated(tick(now)) {
                let next = game_core::apply_move(
                    &crate::marshal::char_state(&start()),
                    MoveInput::Step(d),
                    &map,
                    Millis(now),
                );
                crate::marshal::apply_state(&mut want, &next);
            }
            let got = q.w.character(NPC);
            assert_eq!(
                (got.tile_x, got.tile_y, got.facing),
                (want.tile_x, want.tile_y, want.facing),
                "NPC position after the tick at {now}"
            );
        }
    }

    // -----------------------------------------------------------------------
    // qf-5 (QF5.1 conversation pin, QF5.2 wander cadence, QF5.3 multi-tick walk)
    //
    // EARS criteria covered below:
    //   QF5.1  WHILE a `player_conversation` row references an NPC's entity id AND
    //          its owner is a joined player (a `player` row with a `character`) in
    //          the NPC's zone within `TALK_RANGE` (Manhattan 2) of the NPC,
    //          `movement_tick` SHALL NOT move that NPC (position AND facing kept);
    //          a row whose owner left (out of range, another zone, no player row, no
    //          character) does not pin; an NPC no active row references still wanders.
    //   QF5.2  `movement_tick` SHALL step an NPC only on the ticks where the
    //          game-core rule `npc_step_due(entity_id, now / STEP_MS)` holds, and
    //          SHALL consume that rule rather than re-derive it.
    //   QF5.3  Over many consecutive ticks an NPC SHALL stay in its home zone,
    //          within its wander radius, moving at most one tile per tick.
    // -----------------------------------------------------------------------

    const QF5_ZONE: u32 = 0;
    const QF5_RADIUS: u8 = 2;

    /// The `npc` role row for NPC `entity_id` wandering around `home` in zone 0.
    fn qf5_npc_row(entity_id: u64, home: game_core::TilePos) -> crate::schema::Npc {
        crate::schema::Npc {
            entity_id,
            npc_id: format!("qf5-{entity_id}"),
            zone_id: QF5_ZONE,
            home_x: home.x,
            home_y: home.y,
            wander_radius: QF5_RADIUS,
            dialogue_tree_id: String::new(),
            interaction: game_core::NpcInteraction::Dialogue,
        }
    }

    /// A live dialogue: `owner_byte` identifies the talking player.
    fn qf5_conversation(owner_byte: u8, npc_entity_id: u64) -> crate::schema::PlayerConversation {
        crate::schema::PlayerConversation {
            owner_identity: Identity::from_byte_array([owner_byte; 32]),
            npc_entity_id,
            current_node_id: "greeting".to_string(),
        }
    }

    /// The NPC's `character` row, idle at `p` facing South (the `character()` default).
    fn qf5_char(entity_id: u64, p: game_core::TilePos) -> Character {
        Character {
            zone_id: QF5_ZONE,
            tile_x: p.x,
            tile_y: p.y,
            ..character(entity_id, vec![], ActionState::Idle)
        }
    }

    fn qf5_pos(c: &Character) -> (i32, i32, Direction) {
        (c.tile_x, c.tile_y, c.facing)
    }

    /// Every table the NPC wander block reads: the movement world plus `npc` (both
    /// indexes) and a SCANNABLE `player_conversation` (the pin's full-table scan).
    struct Qf5<'a> {
        w: World<'a>,
        npcs: Handle<'a, crate::schema::Npc, u64>,
        conv: Handle<'a, crate::schema::PlayerConversation>,
    }

    fn qf5_world(fx: &Fixture) -> Qf5<'_> {
        let w = world(fx);
        let npcs = fx.table_keyed::<crate::schema::Npc, u64>("npc", "entity_id", |r| r.entity_id);
        let _ = fx.table_keyed::<crate::schema::Npc, u32>("npc", "zone_id", |r| r.zone_id);
        let conv = fx
            .table::<crate::schema::PlayerConversation>(
                "player_conversation",
                "owner_identity",
                |r| r.owner_identity,
            )
            .scannable();
        Qf5 { w, npcs, conv }
    }

    /// Two distinct shipped zone-0 homes: the first has four open neighbours, the
    /// second is the farthest other tile with at least three.
    fn qf5_homes() -> (game_core::TilePos, game_core::TilePos) {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(QF5_ZONE, zone_maps).expect("zone 0 map");
        let dirs = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];
        let open = |p: game_core::TilePos| map.is_walkable(p) && map.warp_at(p).is_none();
        let open_neighbours =
            |p: game_core::TilePos| dirs.iter().filter(|&&d| open(p.step(d))).count();
        let tiles: Vec<game_core::TilePos> = (0..map.height)
            .flat_map(|y| (0..map.width).map(move |x| game_core::TilePos { x, y }))
            .collect();
        let first = tiles
            .iter()
            .copied()
            .find(|&p| open(p) && open_neighbours(p) == 4)
            .expect("zone 0 has an open tile with four open neighbours");
        let second = tiles
            .iter()
            .copied()
            .filter(|&p| p != first && open(p) && open_neighbours(p) >= 3)
            .max_by_key(|&p| {
                (i64::from(p.x) - i64::from(first.x)).abs()
                    + (i64::from(p.y) - i64::from(first.y)).abs()
            })
            .expect("zone 0 has a second open tile with three open neighbours");
        (first, second)
    }

    /// The server's tick counter for a scheduler timestamp.
    fn qf5_tick_of(now: i64) -> u64 {
        now.unsigned_abs() / game_core::STEP_MS.unsigned_abs()
    }

    /// The game-core cadence rule, fed the server's tick counter.
    fn qf5_due(npc: u64, now: i64) -> bool {
        game_core::npc::rules::npc_step_due(npc, qf5_tick_of(now))
    }

    /// `npc_decide` alone (no cadence), fed the server's tick counter.
    fn qf5_decision(
        from: game_core::TilePos,
        facing: Direction,
        npc: u64,
        home: game_core::TilePos,
        now: i64,
    ) -> Option<Direction> {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(QF5_ZONE, zone_maps).expect("zone 0 map");
        game_core::npc_decide(from, home, QF5_RADIUS, facing, npc, qf5_tick_of(now), &map)
    }

    /// Where the cadence-gated rule leaves an idle NPC standing at `from` facing
    /// `facing`: unchanged unless the tick is due AND `npc_decide` answers `Some`.
    fn qf5_expected(
        from: game_core::TilePos,
        facing: Direction,
        npc: u64,
        home: game_core::TilePos,
        now: i64,
    ) -> (i32, i32, Direction) {
        let mut want = Character {
            facing,
            ..qf5_char(npc, from)
        };
        if qf5_due(npc, now) {
            if let Some(d) = qf5_decision(from, facing, npc, home, now) {
                let zone_maps =
                    crate::content_cache::cached_zone_maps().expect("shipped zone maps");
                let map = game_core::map_for(QF5_ZONE, zone_maps).expect("zone 0 map");
                let next = game_core::apply_move(
                    &crate::marshal::char_state(&want),
                    MoveInput::Step(d),
                    &map,
                    game_core::Millis(now),
                );
                crate::marshal::apply_state(&mut want, &next);
            }
        }
        qf5_pos(&want)
    }

    /// One shipped `movement_tick` for zone 0 at `now`, as the scheduler module.
    fn qf5_tick(fx: &Fixture, now: i64) {
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = MovementTickSchedule {
            id: 1,
            zone_id: QF5_ZONE,
            scheduled_at: ScheduleAt::Time(at(T0)),
        };
        assert_eq!(
            fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
    }

    /// How the owner of a `player_conversation` row stands in the world. An owner
    /// that is simply ABSENT from a fixture's owner list has no `player` row at all.
    #[derive(Clone, Copy)]
    enum Qf5Owner {
        /// A joined player (`player` + `character` rows, empty move queue) standing
        /// in `zone_id` on the tile.
        Joined(u32, game_core::TilePos),
        /// A `player` row whose `entity_id` has NO `character` row.
        PlayerWithoutCharacter,
    }

    /// One arm of the owner-left test: (label, the owners seeded as `(owner byte,
    /// standing)`, whether the NPC is expected to stay pinned).
    type Qf5Arm = (&'static str, Vec<(u8, Qf5Owner)>, bool);

    /// The character entity id of the player whose identity is `[owner_byte; 32]`.
    fn qf5_owner_entity(owner_byte: u8) -> u64 {
        5_000 + u64::from(owner_byte)
    }

    /// The first shipped zone-0 tile (row-major) that is walkable, carries no warp
    /// and sits at Manhattan distance EXACTLY `dist` from `home`.
    fn qf5_tile_near(home: game_core::TilePos, dist: i64) -> game_core::TilePos {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(QF5_ZONE, zone_maps).expect("zone 0 map");
        (0..map.height)
            .flat_map(|y| (0..map.width).map(move |x| game_core::TilePos { x, y }))
            .find(|&p| {
                map.is_walkable(p)
                    && map.warp_at(p).is_none()
                    && (i64::from(p.x) - i64::from(home.x)).abs()
                        + (i64::from(p.y) - i64::from(home.y)).abs()
                        == dist
            })
            .expect("zone 0 has an open, warp-free tile at that distance from home")
    }

    /// A fresh fixture holding NPCs (id, home) at home facing South, the
    /// conversation rows (owner byte, npc entity id, seeded in the given order) and
    /// the owners' world state (owner byte, standing); runs ONE tick at `now` and
    /// returns each NPC's (tile_x, tile_y, facing) afterwards, in input order.
    /// Owner characters have an empty queue, so they never move or roll encounters.
    /// A bystander who owns no conversation keeps the zone occupied in every arm.
    fn qf5_one_tick(
        npcs: &[(u64, game_core::TilePos)],
        convs: &[(u8, u64)],
        owners: &[(u8, Qf5Owner)],
        now: i64,
    ) -> Vec<(i32, i32, Direction)> {
        let fx = fixture();
        let q = qf5_world(&fx);
        for &(id, home) in npcs {
            q.npcs.seed(&qf5_npc_row(id, home));
            q.w.chars.seed(&qf5_char(id, home));
        }
        for &(owner_byte, standing) in owners {
            let who = Identity::from_byte_array([owner_byte; 32]);
            let entity_id = qf5_owner_entity(owner_byte);
            match standing {
                Qf5Owner::Joined(zone_id, at_tile) => q.w.join(
                    who,
                    entity_id,
                    Character {
                        zone_id,
                        tile_x: at_tile.x,
                        tile_y: at_tile.y,
                        ..character(entity_id, vec![], ActionState::Idle)
                    },
                ),
                Qf5Owner::PlayerWithoutCharacter => q.w.players.seed(&Player {
                    identity: who,
                    entity_id,
                    name: String::new(),
                    online: true,
                    discriminator: 0,
                    lead_level: 0,
                }),
            }
        }
        for &(owner, npc) in convs {
            q.conv.seed(&qf5_conversation(owner, npc));
        }
        q.w.bystander(QF5_ZONE);
        qf5_tick(&fx, now);
        let out: Vec<(i32, i32, Direction)> = npcs
            .iter()
            .map(|&(id, _)| qf5_pos(&q.w.character(id)))
            .collect();
        out
    }

    /// **QF5.1** — an NPC a live conversation references never moves (position
    /// AND facing), on due ticks where it would otherwise step, while the
    /// conversation's owner is a joined player in the NPC's zone within talk
    /// range (here one tile away). Control: the identical fixture (owner present)
    /// WITHOUT the conversation row steps exactly where the cadence-gated rule says.
    ///
    /// kills: the pin deleted; the pin keyed on the wrong column (owner / node id /
    /// a different NPC id); `||` -> `&&` in the skip predicate (pin only on
    /// non-due ticks); the scan filtering the wrong table or reading `.next()` of
    /// an unrelated row; a pin that also freezes unreferenced NPCs (control arm
    /// still moves); an active-owner check so strict it drops an in-range owner (a
    /// wrong-column player lookup, a wrong-entity character lookup, a zone or range
    /// comparison that rejects the owner standing one tile from the NPC). The sample
    /// is self-checked to hold a due tick with `npc_decide` = Some, so none of those
    /// can hide behind a no-op tick.
    #[test]
    fn nh_qf5_1_npc_in_conversation_never_moves() {
        // 901 % NPC_STEP_TICKS == 1: non-zero residue. The id is reused by sibling
        // tests, but every fixture here is fresh (`fixture()` wipes the store).
        const NPC: u64 = 901;
        const OWNER: u8 = 0xC3;
        let (home, _) = qf5_homes();
        let owners = [(OWNER, Qf5Owner::Joined(QF5_ZONE, qf5_tile_near(home, 1)))];
        let start = qf5_char(NPC, home);
        let start_pos = qf5_pos(&start);
        let nows: Vec<i64> = (0..40).map(|k| T0 + k * 200 + 37).collect();
        assert!(
            nows.iter()
                .any(|&n| qf5_due(NPC, n)
                    && qf5_decision(home, start.facing, NPC, home, n).is_some()),
            "the sample must contain a DUE tick where npc_decide moves the NPC"
        );
        let mut control_moves = 0usize;
        for &now in &nows {
            let pinned = qf5_one_tick(&[(NPC, home)], &[(OWNER, NPC)], &owners, now);
            assert_eq!(
                pinned[0], start_pos,
                "NPC {NPC} is in a conversation: position and facing must not change (tick at {now})"
            );
            let control = qf5_one_tick(&[(NPC, home)], &[], &owners, now);
            assert_eq!(
                control[0],
                qf5_expected(home, start.facing, NPC, home, now),
                "control (no conversation row): the NPC wanders per the cadence rule (tick at {now})"
            );
            if control[0] != start_pos {
                control_moves += 1;
            }
        }
        assert!(
            control_moves > 0,
            "the control arm must actually move on some due tick, else the pin proves nothing"
        );
    }

    /// **QF5.1** — the pin is per-NPC and survives ANY row position: four
    /// conversation rows (owner bytes order the primary key, and the seeds go in
    /// that order) reference, in scan order, pinned NPC 901, the non-NPC id 777, the
    /// non-NPC id 778, and pinned NPC 903 LAST. Both pinned NPCs (owners joined in
    /// range, same zone) never move on a due tick where they would otherwise
    /// step, while the unreferenced NPC 902 still ends every tick exactly where
    /// `npc_step_due` + `npc_decide` + `apply_move` put it.
    ///
    /// kills: a pin that freezes every NPC in the zone whenever any conversation
    /// row exists (`!is_empty()`); a pin keyed on the owner / node instead of
    /// `npc_entity_id`; a scan that looks at only a prefix of the rows
    /// (`.take(1)` / `.take(2)` / `.take(3)` never sees the LAST row's NPC 903),
    /// that drops the first row (`.skip(1)` leaves NPC 901 unpinned) or that keeps
    /// only the last (`.last()` leaves NPC 901 unpinned); a pin keyed on only the
    /// FIRST row (`.next()`); a skip that `break`s the loop instead of
    /// `continue`ing past a pinned NPC (the NPCs after it would go unvisited).
    #[test]
    fn nh_qf5_1_conversation_pins_only_the_referenced_npc() {
        const PINNED_FIRST: u64 = 901; // 901 % 5 == 1
        const FREE: u64 = 902; // 902 % 5 == 2
        const PINNED_LAST: u64 = 903; // 903 % 5 == 3
        const OWNER_FIRST: u8 = 0x01;
        const OWNER_LAST: u8 = 0xFE;
        let (home_first, home_last) = qf5_homes();
        assert_ne!(home_first, home_last, "the pinned NPCs need distinct homes");
        let nows: Vec<i64> = (0..40).map(|k| T0 + k * 200 + 37).collect();
        for (npc, home) in [(PINNED_FIRST, home_first), (PINNED_LAST, home_last)] {
            assert!(
                nows.iter().any(|&n| qf5_due(npc, n)
                    && qf5_decision(home, Direction::South, npc, home, n).is_some()),
                "the sample must contain a due tick where pinned NPC {npc} would otherwise move"
            );
        }
        assert!(
            nows.iter().any(|&n| qf5_due(FREE, n)
                && qf5_decision(home_first, Direction::South, FREE, home_first, n).is_some()),
            "the sample must contain a due tick where the unpinned NPC moves"
        );
        let owners = [
            (
                OWNER_FIRST,
                Qf5Owner::Joined(QF5_ZONE, qf5_tile_near(home_first, 1)),
            ),
            (
                OWNER_LAST,
                Qf5Owner::Joined(QF5_ZONE, qf5_tile_near(home_last, 1)),
            ),
        ];
        // Ascending owner-byte order: first and last row are the two real pins.
        let convs = [
            (OWNER_FIRST, PINNED_FIRST),
            (0x02, 777),
            (0x03, 778),
            (OWNER_LAST, PINNED_LAST),
        ];
        let first_start = qf5_pos(&qf5_char(PINNED_FIRST, home_first));
        let last_start = qf5_pos(&qf5_char(PINNED_LAST, home_last));
        let free_start = qf5_pos(&qf5_char(FREE, home_first));
        let mut free_moves = 0usize;
        for &now in &nows {
            let got = qf5_one_tick(
                &[
                    (PINNED_FIRST, home_first),
                    (FREE, home_first),
                    (PINNED_LAST, home_last),
                ],
                &convs,
                &owners,
                now,
            );
            assert_eq!(
                got[0], first_start,
                "NPC {PINNED_FIRST} is referenced by the FIRST row and must not move (tick at {now})"
            );
            assert_eq!(
                got[2], last_start,
                "NPC {PINNED_LAST} is referenced by the LAST row and must not move (tick at {now})"
            );
            assert_eq!(
                got[1],
                qf5_expected(home_first, free_start.2, FREE, home_first, now),
                "NPC {FREE} is unreferenced and must wander per the cadence rule (tick at {now})"
            );
            if got[1] != free_start {
                free_moves += 1;
            }
        }
        assert!(
            free_moves > 0,
            "the unpinned NPC must actually move on some tick"
        );
    }

    /// **QF5.1** — a conversation row pins its NPC only while its owner is still
    /// there (a joined player in the NPC's zone within `TALK_RANGE` = Manhattan 2):
    /// an idle client that talks then walks away, changes zone, or never had a
    /// player row cannot freeze an NPC for everyone. Five arms, each in a fresh
    /// fixture per tick of a sample that is self-checked to contain a due tick where
    /// `npc_decide` answers `Some`: (a) owner joined in the same zone at Manhattan 3,
    /// (b) owner joined at Manhattan 1 by tiles but in a DIFFERENT `zone_id`, (c) no
    /// `player` row at all, (d) a `player` row whose character row is missing: in all
    /// four the NPC wanders exactly per the cadence-gated rule (and does move on some
    /// tick); (e) control: owner at Manhattan exactly 2 (the inclusive boundary) is
    /// still pinned.
    ///
    /// kills: a scan that pins on any row regardless of its owner (a, b, c, d all
    /// freeze the NPC); one that checks only that a `player` row exists (a, b, d);
    /// one that ignores the zone (b); one that checks range but not that the
    /// character exists (d); a range of 1 or an exclusive `< 2` boundary (e fails);
    /// a range of 3 or more (a fails).
    #[test]
    fn nh_qf5_1_conversation_whose_owner_left_does_not_pin() {
        const NPC: u64 = 901;
        const OWNER: u8 = 0xC3;
        let (home, _) = qf5_homes();
        let start = qf5_char(NPC, home);
        let start_pos = qf5_pos(&start);
        let nows: Vec<i64> = (0..40).map(|k| T0 + k * 200 + 37).collect();
        assert!(
            nows.iter()
                .any(|&n| qf5_due(NPC, n)
                    && qf5_decision(home, start.facing, NPC, home, n).is_some()),
            "the sample must contain a DUE tick where npc_decide moves the NPC"
        );
        let arms: [Qf5Arm; 5] = [
            (
                "owner 3 tiles away in the same zone",
                vec![(OWNER, Qf5Owner::Joined(QF5_ZONE, qf5_tile_near(home, 3)))],
                false,
            ),
            (
                "owner in range by tiles but in another zone",
                vec![(
                    OWNER,
                    Qf5Owner::Joined(QF5_ZONE + 1, qf5_tile_near(home, 1)),
                )],
                false,
            ),
            ("owner has no player row", vec![], false),
            (
                "owner has a player row but no character row",
                vec![(OWNER, Qf5Owner::PlayerWithoutCharacter)],
                false,
            ),
            (
                "control: owner exactly 2 tiles away (the inclusive boundary)",
                vec![(OWNER, Qf5Owner::Joined(QF5_ZONE, qf5_tile_near(home, 2)))],
                true,
            ),
        ];
        for (label, owners, pinned) in &arms {
            let mut moves = 0usize;
            for &now in &nows {
                let got = qf5_one_tick(&[(NPC, home)], &[(OWNER, NPC)], owners, now);
                let want = if *pinned {
                    start_pos
                } else {
                    qf5_expected(home, start.facing, NPC, home, now)
                };
                assert_eq!(
                    got[0], want,
                    "{label}: NPC {NPC} after the tick at {now} (pinned = {pinned})"
                );
                if got[0] != start_pos {
                    moves += 1;
                }
            }
            if *pinned {
                assert_eq!(moves, 0, "{label}: a pinned NPC never moves");
            } else {
                assert!(
                    moves > 0,
                    "{label}: the NPC must actually wander on some tick, else the arm proves nothing"
                );
            }
        }
    }

    /// **QF5.3** — a single NPC on the shipped zone-0 map over many CONSECUTIVE
    /// ticks in ONE fixture (state carried tick to tick, as the live scheduler
    /// does): its `zone_id` never changes, it moves at most one tile per tick,
    /// stays within its wander radius, moves only on due ticks, matches the
    /// cadence-gated rule tick by tick, and does move.
    ///
    /// kills: an NPC leaving its home zone; a multi-tile step; a radius escape; a
    /// move on a non-due tick (cadence not consumed); a pin that freezes an
    /// un-referenced NPC for good (moves == 0); a drifting fixture state (the
    /// per-tick comparison starts from the STORED row, not a replayed model).
    #[test]
    fn nh_qf5_3_npc_multi_tick_walk_stays_home_zone_within_radius() {
        const NPC: u64 = 902; // 902 % 5 == 2
        let (home, _) = qf5_homes();
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&qf5_char(NPC, home));
        q.w.bystander(QF5_ZONE);
        let manhattan = |ax: i32, ay: i32, bx: i32, by: i32| {
            (i64::from(ax) - i64::from(bx)).abs() + (i64::from(ay) - i64::from(by)).abs()
        };
        let mut moves = 0usize;
        let mut due_ticks = 0usize;
        for k in 0..90i64 {
            let now = T0 + k * 200 + 37;
            let before = q.w.character(NPC);
            qf5_tick(&fx, now);
            let after = q.w.character(NPC);
            assert_eq!(
                after.zone_id, QF5_ZONE,
                "tick {k}: an NPC stays in its home zone"
            );
            assert!(
                manhattan(before.tile_x, before.tile_y, after.tile_x, after.tile_y) <= 1,
                "tick {k}: moved {:?} -> {:?}, at most one tile per tick",
                (before.tile_x, before.tile_y),
                (after.tile_x, after.tile_y)
            );
            assert!(
                manhattan(after.tile_x, after.tile_y, home.x, home.y) <= i64::from(QF5_RADIUS),
                "tick {k}: {:?} left wander radius {QF5_RADIUS} around {home:?}",
                (after.tile_x, after.tile_y)
            );
            let due = qf5_due(NPC, now);
            if due {
                due_ticks += 1;
            }
            let moved = (before.tile_x, before.tile_y) != (after.tile_x, after.tile_y);
            if moved {
                moves += 1;
                assert!(due, "tick {k}: the NPC moved on a NOT-due tick");
            }
            if !due {
                assert_eq!(
                    qf5_pos(&after),
                    qf5_pos(&before),
                    "tick {k}: a not-due tick leaves position and facing untouched"
                );
            }
            assert_eq!(
                qf5_pos(&after),
                qf5_expected(
                    game_core::TilePos {
                        x: before.tile_x,
                        y: before.tile_y
                    },
                    before.facing,
                    NPC,
                    home,
                    now
                ),
                "tick {k}: the stored row follows the cadence-gated rule"
            );
        }
        assert_eq!(
            due_ticks, 18,
            "90 consecutive ticks hold exactly 18 due ticks"
        );
        assert!(
            moves >= 5,
            "the NPC must actually wander over 18 due ticks (lower bound); moved {moves} times"
        );
    }

    // -----------------------------------------------------------------------
    // An NPC's step as the tick publishes it: dated at its slot start (the
    // tick's time), stamped with the write, never held, at most one a second,
    // and never a second step inside the slot of the first.
    // -----------------------------------------------------------------------

    /// The first tick `T0 + k * 200 + offset` (k < 400) on which NPC `npc`, standing on `home`
    /// facing `facing`, is due and steps, while the tick `gap` ms later is due and the NPC's
    /// decision from the tile it reached is a step; returned with that tile and facing.
    fn wander_two_step_ticks(
        npc: u64,
        home: game_core::TilePos,
        facing: Direction,
        offset: i64,
        gap: i64,
    ) -> (i64, (i32, i32, Direction)) {
        (0..400i64)
            .map(|k| T0 + k * 200 + offset)
            .find_map(|n| {
                if !qf5_due(npc, n) || !qf5_due(npc, n + gap) {
                    return None;
                }
                qf5_decision(home, facing, npc, home, n)?;
                let reached = qf5_expected(home, facing, npc, home, n);
                let from = game_core::TilePos {
                    x: reached.0,
                    y: reached.1,
                };
                qf5_decision(from, reached.2, npc, home, n + gap).map(|_| (n, reached))
            })
            .expect("a due tick on which the NPC steps, and steps again from the tile it reached")
    }

    /// Over 6 s of ticks 200 ms apart, off the 200 ms grid, two NPCs with different phases on
    /// one fixture, their rows seeded with stamps no tick carries: every tick leaves each NPC
    /// where the cadence rule says; a tick that changes an NPC's tile is a due tick and publishes
    /// the step with `move_started_at_ms` and `written_at_ms` at that tick's time and `held`
    /// false; one NPC's steps are at least 1000 ms apart.
    ///
    /// kills: the `npc_step_due` gate dropped; the counter taken from a count of ticks instead of
    /// the clock; the step stamped with a stale or zero time; the row written without `stamped`;
    /// `held` set true on a step; a slot guard that blocks a due step a second after the last.
    #[test]
    fn nh_npc_steps_are_published_at_their_slot_start_and_not_held_wr261204_z2() {
        let (home_first, home_second) = qf5_homes();
        // 901 % 5 == 1 and 902 % 5 == 2: the two step on different ticks.
        let npcs = [(901u64, home_first), (902u64, home_second)];
        let fx = fixture();
        let q = qf5_world(&fx);
        for &(id, home) in &npcs {
            q.npcs.seed(&qf5_npc_row(id, home));
            q.w.chars.seed(&p1_seeded(qf5_char(id, home)));
        }
        p1_bystander(&q.w, QF5_ZONE);
        let mut last_step: [Option<i64>; 2] = [None, None];
        let mut steps = 0usize;
        let mut spaced = 0usize;
        for k in 0..30i64 {
            let now = T0 + k * 200 + 37;
            let before: Vec<Character> = npcs.iter().map(|&(id, _)| q.w.character(id)).collect();
            p1_tick(&fx, QF5_ZONE, now);
            for (n, &(id, home)) in npcs.iter().enumerate() {
                let was = &before[n];
                let after = q.w.character(id);
                let from = game_core::TilePos {
                    x: was.tile_x,
                    y: was.tile_y,
                };
                assert_eq!(
                    qf5_pos(&after),
                    qf5_expected(from, was.facing, id, home, now),
                    "NPC {id}, tick {k}: the stored row follows the cadence-gated rule"
                );
                if (after.tile_x, after.tile_y) == (was.tile_x, was.tile_y) {
                    continue;
                }
                assert!(
                    qf5_due(id, now),
                    "NPC {id}, tick {k}: its tile changed on a tick that is not due"
                );
                assert_eq!(
                    (after.move_started_at_ms, after.written_at_ms, after.held),
                    (now, now, false),
                    "NPC {id}, tick {k}: the step is dated at the tick, stamped with it, not held"
                );
                if let Some(prev) = last_step[n] {
                    assert!(
                        now - prev >= 1000,
                        "NPC {id}: steps at {prev} and {now} are less than 1000 ms apart"
                    );
                    spaced += 1;
                }
                last_step[n] = Some(now);
                steps += 1;
            }
        }
        assert!(
            steps >= 2,
            "the NPCs must step at least twice; stepped {steps} times"
        );
        assert!(
            spaced >= 1,
            "one NPC must step twice, so the spacing is checked; {spaced} pairs"
        );
    }

    /// The tick after an NPC's step writes its row Idle on the step's tile with the step's
    /// `move_started_at_ms`, stamped with that tick's time and not held; the tick after that
    /// writes no `character` row and leaves the NPC's row as it was.
    ///
    /// kills: the Idle normalisation restamping `move_started_at_ms`; the normalisation written
    /// without `stamped`; `held` set true by it; the normalisation rewriting an Idle row on every
    /// tick, stamped or not.
    #[test]
    fn nh_the_tick_after_an_npc_step_writes_it_idle_once_wr261204_z2() {
        const NPC: u64 = 901;
        let (home, _) = qf5_homes();
        let step_at = sr10_stepping_now(NPC, home);
        let idle_at = step_at + 200;
        let quiet_at = step_at + 400;
        assert!(
            !qf5_due(NPC, idle_at) && !qf5_due(NPC, quiet_at),
            "PRECONDITION: neither later tick is due"
        );
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&p1_seeded(Character {
            facing: Direction::East,
            ..qf5_char(NPC, home)
        }));
        p1_bystander(&q.w, QF5_ZONE);

        p1_tick(&fx, QF5_ZONE, step_at);
        let stepped = q.w.character(NPC);
        assert_ne!(
            (stepped.tile_x, stepped.tile_y),
            (home.x, home.y),
            "PRECONDITION: the NPC stepped"
        );
        assert_eq!(
            stepped.action,
            ActionState::Walking,
            "PRECONDITION: a step leaves the row Walking"
        );

        p1_tick(&fx, QF5_ZONE, idle_at);
        let idle = q.w.character(NPC);
        assert_eq!(
            fx.writes_to("character"),
            1,
            "the NPC's row alone is written"
        );
        assert_eq!(
            (
                idle.tile_x,
                idle.tile_y,
                idle.facing,
                idle.action,
                idle.move_started_at_ms,
                idle.written_at_ms,
                idle.held
            ),
            (
                stepped.tile_x,
                stepped.tile_y,
                stepped.facing,
                ActionState::Idle,
                stepped.move_started_at_ms,
                idle_at,
                false
            ),
            "Idle on the step's tile, the step's slot start kept, stamped with this tick"
        );

        p1_tick(&fx, QF5_ZONE, quiet_at);
        assert_eq!(
            fx.writes_to("character"),
            0,
            "an Idle NPC on a tick that is not due is not written"
        );
        assert_eq!(
            to_vec(&q.w.character(NPC)).unwrap(),
            to_vec(&idle).unwrap(),
            "the NPC's row is unchanged"
        );
    }

    /// Two due ticks in one 200 ms counter, the NPC's decision a step from both the tile it
    /// starts on and the tile the first step reaches: the first tick steps it, and the second,
    /// 190 ms later and inside the first step's slot, leaves its tile, facing and
    /// `move_started_at_ms` as the first left them.
    ///
    /// kills: the slot guard dropped (two steps 190 ms apart, their slots overlapping).
    #[test]
    fn nh_an_npc_does_not_step_twice_in_one_slot_wr261204_z2() {
        const NPC: u64 = 901;
        let (home, _) = qf5_homes();
        let (first_at, reached) = wander_two_step_ticks(NPC, home, Direction::East, 0, 190);
        let second_at = first_at + 190;
        assert_eq!(
            qf5_tick_of(first_at),
            qf5_tick_of(second_at),
            "PRECONDITION: both ticks fall in one counter"
        );
        let from = game_core::TilePos {
            x: reached.0,
            y: reached.1,
        };
        assert_ne!(
            qf5_expected(from, reached.2, NPC, home, second_at),
            reached,
            "PRECONDITION: the cadence rule alone would step the NPC again on the second tick"
        );
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&p1_seeded(Character {
            facing: Direction::East,
            ..qf5_char(NPC, home)
        }));
        p1_bystander(&q.w, QF5_ZONE);

        p1_tick(&fx, QF5_ZONE, first_at);
        let stepped = q.w.character(NPC);
        assert_eq!(
            (qf5_pos(&stepped), stepped.move_started_at_ms),
            (reached, first_at),
            "PRECONDITION: the first tick steps the NPC"
        );

        p1_tick(&fx, QF5_ZONE, second_at);
        let after = q.w.character(NPC);
        assert_eq!(
            (
                after.tile_x,
                after.tile_y,
                after.facing,
                after.move_started_at_ms
            ),
            (reached.0, reached.1, reached.2, first_at),
            "a tick 190 ms after the NPC's step, inside its slot, does not step it again"
        );
        assert!(!after.held, "an NPC's row is never held");
    }

    /// An NPC that stepped is stepped again by its next due tick, 1000 ms later, with no tick
    /// between: that tick first writes the row Idle (stamping it with the tick's time), and the
    /// step follows, dated and stamped at the tick, not held.
    ///
    /// kills: the slot guard reading `written_at_ms` instead of `move_started_at_ms` (the Idle
    /// write of the same tick stamps it with the tick's time); a guard that never admits a second
    /// step.
    #[test]
    fn nh_a_due_npc_steps_again_once_its_slot_has_ended_wr261204_z2() {
        const NPC: u64 = 901;
        let (home, _) = qf5_homes();
        let (first_at, reached) = wander_two_step_ticks(NPC, home, Direction::East, 37, 1000);
        let next_at = first_at + 1000;
        let from = game_core::TilePos {
            x: reached.0,
            y: reached.1,
        };
        let want = qf5_expected(from, reached.2, NPC, home, next_at);
        assert_ne!(
            (want.0, want.1),
            (reached.0, reached.1),
            "PRECONDITION: the cadence rule steps the NPC on the next due tick"
        );
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&p1_seeded(Character {
            facing: Direction::East,
            ..qf5_char(NPC, home)
        }));
        p1_bystander(&q.w, QF5_ZONE);

        p1_tick(&fx, QF5_ZONE, first_at);
        let stepped = q.w.character(NPC);
        assert_eq!(
            (qf5_pos(&stepped), stepped.action),
            (reached, ActionState::Walking),
            "PRECONDITION: the first tick steps the NPC and leaves it Walking"
        );

        p1_tick(&fx, QF5_ZONE, next_at);
        let after = q.w.character(NPC);
        assert_eq!(
            (
                qf5_pos(&after),
                after.move_started_at_ms,
                after.written_at_ms,
                after.held
            ),
            (want, next_at, next_at, false),
            "the next due tick steps the NPC, dated and stamped at that tick"
        );
    }

    /// An NPC outside its wander radius whose way home is a wall bumps on each due tick: its
    /// tile stays, it faces the wall, Idle, and the row is stamped as a step is
    /// (`move_started_at_ms` and `written_at_ms` at the tick's time, `held` false); a tick that
    /// is not due writes no `character` row.
    ///
    /// kills: a bump dated with a stale or zero time or written without `stamped`; `held` set
    /// true on a bump; the `npc_step_due` gate dropped (a write on a tick that is not due); the
    /// Idle normalisation rewriting an Idle row on every tick.
    #[test]
    fn nh_an_npc_bumping_a_wall_is_stamped_like_a_step_and_not_held_wr261204_z2() {
        const NPC: u64 = 901;
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let map = game_core::map_for(QF5_ZONE, zone_maps).expect("zone 0 map");
        let dirs = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];
        let (stand, wall_dir) = (0..map.height)
            .flat_map(|y| (0..map.width).map(move |x| game_core::TilePos { x, y }))
            .filter(|&p| map.is_walkable(p) && map.warp_at(p).is_none())
            .find_map(|p| {
                dirs.iter()
                    .copied()
                    .find(|&d| !map.is_walkable(p.step(d)))
                    .map(|d| (p, d))
            })
            .expect("zone 0 has an open tile beside a wall");
        // Three tiles beyond the wall: outside radius 2, straight along the wall's direction.
        let home = stand.step(wall_dir).step(wall_dir).step(wall_dir);
        let nows: Vec<i64> = (0..10i64).map(|k| T0 + k * 200 + 37).collect();
        for &n in &nows {
            assert_eq!(
                qf5_decision(stand, Direction::South, NPC, home, n),
                Some(wall_dir),
                "PRECONDITION: the NPC heads home into the wall at {n}"
            );
        }
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&p1_seeded(qf5_char(NPC, stand)));
        p1_bystander(&q.w, QF5_ZONE);
        let mut bumps = 0usize;
        for &now in &nows {
            let before = q.w.character(NPC);
            p1_tick(&fx, QF5_ZONE, now);
            let after = q.w.character(NPC);
            if qf5_due(NPC, now) {
                bumps += 1;
                assert_eq!(
                    (
                        after.tile_x,
                        after.tile_y,
                        after.facing,
                        after.action,
                        after.move_started_at_ms,
                        after.written_at_ms,
                        after.held
                    ),
                    (
                        stand.x,
                        stand.y,
                        wall_dir,
                        ActionState::Idle,
                        now,
                        now,
                        false
                    ),
                    "a due tick at {now}: the bump keeps the tile and is stamped with the tick"
                );
                assert_eq!(fx.writes_to("character"), 1, "the bump is written at {now}");
            } else {
                assert_eq!(
                    fx.writes_to("character"),
                    0,
                    "a tick that is not due writes nothing at {now}"
                );
                assert_eq!(
                    to_vec(&after).unwrap(),
                    to_vec(&before).unwrap(),
                    "a tick that is not due leaves the row at {now}"
                );
            }
        }
        assert_eq!(bumps, 2, "ten ticks hold exactly two due ticks");
    }

    /// An NPC whose row carries a `move_started_at_ms` an hour after the tick's time (the host
    /// clock running behind the stamp) still steps on a due tick whose decision is a step, and
    /// the step is dated and stamped at the tick, not held.
    ///
    /// kills: a slot guard that holds the slot for any stamp in the future (the NPC frozen for
    /// as long as the clock runs behind); a lead bound measured in hours.
    #[test]
    fn nh_an_npc_stamped_far_ahead_of_the_clock_still_steps_wr261204_z2() {
        const NPC: u64 = 901;
        let (home, _) = qf5_homes();
        let step_at = sr10_stepping_now(NPC, home);
        assert!(qf5_due(NPC, step_at), "PRECONDITION: the tick is due");
        assert!(
            qf5_decision(home, Direction::East, NPC, home, step_at).is_some(),
            "PRECONDITION: the NPC's decision on the tick is a move"
        );
        let want = qf5_expected(home, Direction::East, NPC, home, step_at);
        assert_ne!(
            (want.0, want.1),
            (home.x, home.y),
            "PRECONDITION: the cadence rule moves the NPC off its tile"
        );
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(NPC, home));
        q.w.chars.seed(&Character {
            facing: Direction::East,
            move_started_at_ms: step_at + 3_600_000,
            written_at_ms: step_at + 3_600_000,
            ..qf5_char(NPC, home)
        });
        p1_bystander(&q.w, QF5_ZONE);

        p1_tick(&fx, QF5_ZONE, step_at);
        let after = q.w.character(NPC);
        assert_eq!(
            (
                qf5_pos(&after),
                after.move_started_at_ms,
                after.written_at_ms,
                after.held
            ),
            (want, step_at, step_at, false),
            "the due tick steps the NPC, dated and stamped at the tick"
        );
    }

    // -----------------------------------------------------------------------
    // SR10 — a zone with no player's character in it does no work.
    //
    // A zone's `movement_tick_schedule` row exists only while a player's
    // character is in the zone: `arm_zone_tick` inserts it on entry (join, warp,
    // the content sync's reconcile) and the tick that finds the zone empty sends
    // its NPCs home and deletes the row. The host fires a scheduled reducer only
    // for rows in the schedule table, so "no row" is "no further tick".
    // -----------------------------------------------------------------------

    use crate::movement::arm_zone_tick;

    /// One shipped `movement_tick` for `zone` through schedule row `id` at `now`.
    fn sr10_tick(fx: &Fixture, zone: u32, id: u64, now: i64) {
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = MovementTickSchedule {
            id,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(now)),
        };
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
    }

    /// A schedule row as `arm_zone_tick` writes it, with a chosen id.
    fn sr10_row(id: u64, zone_id: u32) -> MovementTickSchedule {
        MovementTickSchedule {
            id,
            zone_id,
            scheduled_at: ScheduleAt::Interval(
                std::time::Duration::from_millis(game_core::STEP_MS.unsigned_abs()).into(),
            ),
        }
    }

    /// An NPC of `zone` (role row + character) standing at `at_tile`, `action`,
    /// facing East, with a non-zero `move_started_at_ms` the reset must keep.
    fn sr10_npc(
        q: &Qf5<'_>,
        entity_id: u64,
        zone: u32,
        home: game_core::TilePos,
        at_tile: game_core::TilePos,
        action: ActionState,
    ) -> Character {
        q.npcs.seed(&crate::schema::Npc {
            zone_id: zone,
            ..qf5_npc_row(entity_id, home)
        });
        let ch = Character {
            zone_id: zone,
            facing: Direction::East,
            action,
            move_started_at_ms: 123,
            ..qf5_char(entity_id, at_tile)
        };
        q.w.chars.seed(&ch);
        ch
    }

    /// A due tick of `npc` on which `npc_decide` moves it off `home` (facing East).
    fn sr10_stepping_now(npc: u64, home: game_core::TilePos) -> i64 {
        (0..200)
            .map(|k| T0 + k * 200 + 37)
            .find(|&n| {
                qf5_due(npc, n) && qf5_decision(home, Direction::East, npc, home, n).is_some()
            })
            .expect("a due tick on which the NPC steps")
    }

    /// `arm_zone_tick` inserts one `STEP_MS` interval row for a zone that has
    /// none and leaves an armed zone's row alone; zones are armed independently.
    ///
    /// kills: the already-armed check dropped or inverted (a second row per call,
    /// or never a row), the check comparing another column, a wrong interval, a
    /// row written for another zone.
    #[test]
    fn sr10_arm_zone_tick_arms_each_zone_exactly_once() {
        let fx = fixture();
        let w = world(&fx);
        fx.run_as(a(), |ctx| arm_zone_tick(ctx, 3));
        let rows = w.ticks.rows();
        assert_eq!(rows.len(), 1, "one row for the zone");
        assert_eq!(rows[0].zone_id, 3);
        assert_eq!(
            rows[0].scheduled_at,
            sr10_row(0, 3).scheduled_at,
            "the tick interval is STEP_MS (5 Hz)"
        );
        let first = w.armed();
        fx.run_as(a(), |ctx| arm_zone_tick(ctx, 3));
        assert_eq!(w.armed(), first, "arming an armed zone changes nothing");
        fx.run_as(a(), |ctx| arm_zone_tick(ctx, 5));
        fx.run_as(a(), |ctx| arm_zone_tick(ctx, 3));
        fx.run_as(a(), |ctx| arm_zone_tick(ctx, 5));
        let armed = w.armed();
        assert_eq!(
            armed.iter().map(|&(z, _)| z).collect::<Vec<_>>(),
            vec![3, 5],
            "one row per armed zone"
        );
        assert_eq!(armed[0], first[0], "zone 3 keeps its row");
    }

    /// The tables a marker-less joiner's starter kit writes: `inventory` (read by owner,
    /// updated by `inv_id`, inserted with an auto-inc key), `player_wallet` and
    /// `player_dialogue_state` (the starter marker).
    fn sr10_kit_tables(fx: &Fixture) {
        let _ = fx
            .table::<crate::schema::Inventory>("inventory", "owner_identity", |r| r.owner_identity)
            .writable()
            .auto_inc(|r| r.inv_id, |r, id| r.inv_id = id);
        let _ = fx
            .table_keyed::<crate::schema::Inventory, u64>("inventory", "inv_id", |r| r.inv_id)
            .unique();
        let _ = fx
            .table::<crate::schema::PlayerWallet>("player_wallet", "owner_identity", |r| {
                r.owner_identity
            })
            .writable()
            .unique();
        let _ = fx
            .table::<crate::schema::PlayerDialogueStateRow>(
                "player_dialogue_state",
                "owner_identity",
                |r| r.owner_identity,
            )
            .writable()
            .unique();
    }

    /// The `player_handle` table a join mints the caller's handle into: keyed by owner, its
    /// `discriminator` drawn from the table's sequence (cast through `u64`) and unique.
    fn sr10_handle_table(fx: &Fixture) {
        let _ = fx
            .table::<PlayerHandle>("player_handle", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique()
            .auto_inc(
                |r| u64::from(r.discriminator),
                |r, v| {
                    r.discriminator = u32::try_from(v).expect("a test sequence value fits a u32")
                },
            );
        let _ = fx
            .table_keyed::<PlayerHandle, u32>("player_handle", "discriminator", |r| r.discriminator)
            .unique();
    }

    /// `join_game` arms the spawn zone; a second player joining the armed zone
    /// adds no row.
    ///
    /// kills: the arm dropped from join_game, a row per joiner.
    #[test]
    fn sr10_join_game_arms_the_spawn_zone_once() {
        let fx = fixture();
        let w = world(&fx);
        let _ = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        sr10_kit_tables(&fx);
        sr10_handle_table(&fx);
        // A monster each, so join_game grants no starter monster; the joiners hold no
        // starter marker, so each join grants the starter kit.
        w.seed_monster(&monster(11, a(), 0));
        w.seed_monster(&monster(12, b(), 0));
        assert!(w.armed().is_empty(), "nobody has joined: no zone is armed");
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| crate::movement::join_game(
                ctx,
                "Ada".to_string()
            )),
            Ok(())
        );
        let armed = w.armed();
        assert_eq!(
            armed.iter().map(|&(z, _)| z).collect::<Vec<_>>(),
            vec![crate::ZONE_0],
            "the first join arms the spawn zone"
        );
        assert_eq!(
            fx.run_as_at(b(), at(T0 + 1), |ctx| crate::movement::join_game(
                ctx,
                "Bea".to_string()
            )),
            Ok(())
        );
        assert_eq!(w.armed(), armed, "a second join keeps the one row");
        assert_eq!(w.players.rows().len(), 2, "both joined");
    }

    // --- SR11: a session resumes where it left off ---------------------------

    use crate::schema::LastPosition;

    /// The movement world plus what `join_game` needs beyond it: an auto-inc
    /// `character` key, the `last_position` table and the `player_handle` table.
    fn sr11_world(fx: &Fixture) -> (World<'_>, Handle<'_, LastPosition>) {
        let w = world(fx);
        let _ = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        let saved = fx
            .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        sr10_kit_tables(fx);
        sr10_handle_table(fx);
        // A monster each, so join_game grants no starter monster; the joiners hold no
        // starter marker, so each join grants the starter kit.
        w.seed_monster(&monster(11, a(), 0));
        w.seed_monster(&monster(12, b(), 0));
        (w, saved)
    }

    fn sr11_saved(who: Identity, zone_id: u32, x: i32, y: i32, facing: Direction) -> LastPosition {
        LastPosition {
            owner_identity: who,
            zone_id,
            tile_x: x,
            tile_y: y,
            facing,
            ready_at_ms: 0,
        }
    }

    fn sr11_join(fx: &Fixture, who: Identity) -> Result<(), String> {
        fx.run_as_at(who, at(T0), |ctx| {
            crate::movement::join_game(ctx, "Ada".to_string())
        })
    }

    /// `who`'s character as `(zone, x, y, facing, action)`.
    fn sr11_stands(w: &World<'_>, who: Identity) -> (u32, i32, i32, Direction, ActionState) {
        let p = w
            .players
            .rows()
            .into_iter()
            .find(|p| p.identity == who)
            .expect("a player row");
        let c = w.character(p.entity_id);
        (c.zone_id, c.tile_x, c.tile_y, c.facing, c.action)
    }

    fn sr11_zones(w: &World<'_>) -> Vec<u32> {
        w.armed().iter().map(|&(z, _)| z).collect()
    }

    fn sr11_spawn() -> (u32, i32, i32, Direction, ActionState) {
        let sp = game_core::spawn();
        (
            crate::ZONE_0,
            sp.x,
            sp.y,
            Direction::South,
            ActionState::Idle,
        )
    }

    /// An identity with no saved position starts on the authored spawn of zone
    /// 0 facing South, and the join writes no saved position, whoever else has
    /// one.
    ///
    /// kills: a start read from another owner's row; a join that saves.
    #[test]
    fn sr11_a_first_join_starts_on_the_spawn_and_saves_nothing() {
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        let other = sr11_saved(b(), 1, 2, 4, Direction::West);
        saved.seed(&other);
        fx.reset_writes();
        assert_eq!(sr11_join(&fx, a()), Ok(()));
        assert_eq!(sr11_stands(&w, a()), sr11_spawn());
        assert_eq!(sr11_zones(&w), vec![crate::ZONE_0]);
        assert_eq!(fx.writes_to("last_position"), 0, "nothing to consume");
        assert_eq!(
            to_vec(&saved.rows()).unwrap(),
            to_vec(&vec![other]).unwrap(),
            "another owner's saved position is untouched"
        );
    }

    /// A returning identity's character stands on its saved zone, tile and
    /// facing, Idle; the saved row is consumed; the zone it resumes in is the
    /// one armed. Another owner's row stays.
    ///
    /// kills: the saved row ignored (zone-0 spawn), its facing dropped, the row
    /// left behind, the wrong owner's row consumed, zone 0 armed instead of (or
    /// as well as) the resumed zone.
    #[test]
    fn sr11_a_returning_join_resumes_on_the_saved_tile_and_arms_that_zone() {
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        let other = sr11_saved(b(), 0, 2, 1, Direction::North);
        saved.seed(&other);
        saved.seed(&sr11_saved(a(), 1, 2, 4, Direction::West));
        assert_eq!(sr11_join(&fx, a()), Ok(()));
        assert_eq!(
            sr11_stands(&w, a()),
            (1, 2, 4, Direction::West, ActionState::Idle)
        );
        assert_eq!(sr11_zones(&w), vec![1], "only the resumed zone is armed");
        assert_eq!(
            to_vec(&saved.rows()).unwrap(),
            to_vec(&vec![other]).unwrap(),
            "the joiner's row is consumed and only it"
        );
        let p = w.players.rows().into_iter().find(|p| p.identity == a());
        assert_eq!(
            w.intent(p.expect("joined").entity_id),
            (vec![], 0),
            "the resumed character has its empty intent row"
        );
    }

    /// A saved position the current content no longer allows falls back to the
    /// world spawn facing South, and the row is still consumed: a zone with no
    /// map, a blocking tile, and a tile off each edge of the map.
    ///
    /// kills: the zone check or the walkability check dropped or inverted (the
    /// character is put in a wall, off the map or in a zone nothing ticks); the
    /// saved facing kept on the fallback; the invalid row left to be retried.
    #[test]
    fn sr11_a_saved_position_content_no_longer_allows_falls_back_to_the_spawn() {
        let zone1 = crate::content_cache::cached_zone_tile_map(1).expect("zone 1 map");
        let cases: [(&str, u32, i32, i32); 7] = [
            ("a zone with no map", 99, 1, 1),
            ("a wall", 1, 0, 0),
            ("a rock", 1, 4, 3),
            ("west of the map", 1, -1, 1),
            ("north of the map", 1, 1, -1),
            ("east of the map", 1, zone1.width, 1),
            ("south of the map", 1, 1, zone1.height),
        ];
        assert!(
            crate::content_cache::cached_zone_tile_map(99).is_err(),
            "zone 99 has no map"
        );
        assert!(
            !zone1.is_walkable(game_core::TilePos { x: 4, y: 3 }) && zone1.width > 4,
            "zone 1 (4,3) is an in-bounds blocking tile"
        );
        for (label, zone, x, y) in cases {
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            saved.seed(&sr11_saved(a(), zone, x, y, Direction::West));
            assert_eq!(sr11_join(&fx, a()), Ok(()), "{label}");
            assert_eq!(sr11_stands(&w, a()), sr11_spawn(), "{label}");
            assert_eq!(sr11_zones(&w), vec![crate::ZONE_0], "{label}");
            assert!(saved.rows().is_empty(), "{label}: the row is consumed");
        }
    }

    /// A warp tile and a tile another character stands on are both resumed on:
    /// the arrival tile of a warp is the tile of the warp back, and characters
    /// do not block each other. The resumed character stays in the saved zone.
    ///
    /// kills: a warp tile refused or followed at join; occupancy treated as a
    /// reason to move.
    #[test]
    fn sr11_a_warp_tile_and_an_occupied_tile_are_resumed_on() {
        let (_, warp, _, _) = sr10_warp();
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        // b is already standing on the warp's arrival tile.
        w.join(
            b(),
            700,
            Character {
                zone_id: warp.to_zone,
                tile_x: warp.to_tile.x,
                tile_y: warp.to_tile.y,
                ..character(700, vec![], ActionState::Idle)
            },
        );
        let map = crate::content_cache::cached_zone_tile_map(warp.to_zone).expect("map");
        assert!(
            map.warp_at(warp.to_tile).is_some(),
            "the arrival tile is itself a warp tile"
        );
        saved.seed(&sr11_saved(
            a(),
            warp.to_zone,
            warp.to_tile.x,
            warp.to_tile.y,
            Direction::East,
        ));
        assert_eq!(sr11_join(&fx, a()), Ok(()));
        assert_eq!(
            sr11_stands(&w, a()),
            (
                warp.to_zone,
                warp.to_tile.x,
                warp.to_tile.y,
                Direction::East,
                ActionState::Idle
            )
        );
        let b_stands = sr11_stands(&w, b());
        assert_eq!(
            (b_stands.0, b_stands.1, b_stands.2),
            (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
            "the character already on the tile is not moved"
        );
    }

    /// The saved position is written at disconnect and consumed at join, never
    /// per step: the three intent reducers and a tick that drains a step, a
    /// tick that warps and a tick with nothing to do make no write call to
    /// `last_position`, and a row seeded for the walker is byte-identical after.
    ///
    /// kills: a save moved into (or added to) the tick or a move reducer.
    #[test]
    fn sr11_moving_never_writes_the_saved_position() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let (zone, warp, start, dir) = sr10_warp();
        let fx = fixture();
        let q = qf5_world(&fx);
        let w = &q.w;
        let saved = fx
            .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        let row = sr11_saved(a(), 1, 2, 4, Direction::West);
        saved.seed(&row);
        // The walker stands on the warp's approach tile: one step in `dir` warps.
        let back = match dir {
            Direction::North => Direction::South,
            Direction::South => Direction::North,
            Direction::East => Direction::West,
            Direction::West => Direction::East,
        };
        w.join(
            a(),
            1,
            Character {
                zone_id: zone,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.ticks.seed(&sr10_row(7, zone));
        fx.reset_writes();

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Step(back), 1)),
            Ok(())
        );
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 2)), Ok(()));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(dir),
                3
            )),
            Ok(())
        );
        let tick = |zone: u32, id: u64, now: i64| {
            let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
            let sched = MovementTickSchedule {
                id,
                zone_id: zone,
                scheduled_at: ScheduleAt::Time(at(now)),
            };
            assert_eq!(
                fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched)),
                Ok(())
            );
        };
        tick(zone, 7, T0 + 200);
        assert_eq!(w.character(1).zone_id, warp.to_zone, "the step warped");
        assert!(fx.writes_to("character") > 0, "the walk did write rows");
        // A tick with nothing queued, in the zone the walker is now in.
        let dest = w
            .armed()
            .into_iter()
            .find(|&(z, _)| z == warp.to_zone)
            .expect("the destination is armed")
            .1;
        tick(warp.to_zone, dest, T0 + 400);
        // The emptied source zone's disarming tick.
        tick(zone, 7, T0 + 400);

        assert_eq!(fx.writes_to("last_position"), 0);
        assert_eq!(to_vec(&saved.rows()).unwrap(), to_vec(&vec![row]).unwrap());
    }

    /// With inputs applied at accept, moving never writes the saved position: the three
    /// intent reducers (a turn, a cancel, a step that warps in the call), a tick of the
    /// destination and the source zone's disarming tick make no write call to `last_position`,
    /// and the walker's saved row is byte-identical after.
    #[test]
    fn sr11_moving_never_writes_the_saved_position_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let (zone, warp, start, dir) = sr10_warp();
        let fx = fixture();
        let q = qf5_world(&fx);
        let w = &q.w;
        let saved = fx
            .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        let row = sr11_saved(a(), 1, 2, 4, Direction::West);
        saved.seed(&row);
        // The walker stands on the warp's approach tile with its back to the warp: a turn to
        // `dir`, then one step in `dir` warps.
        w.join(
            a(),
            1,
            Character {
                zone_id: zone,
                tile_x: start.x,
                tile_y: start.y,
                facing: opposite(dir),
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.ticks.seed(&sr10_row(7, zone));
        fx.reset_writes();

        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Face(dir), 1)),
            Ok(())
        );
        assert_eq!(fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 2)), Ok(()));
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 200), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(dir),
                3
            )),
            Ok(())
        );
        assert_eq!(w.character(1).zone_id, warp.to_zone, "the step warped");
        assert!(fx.writes_to("character") > 0, "the walk did write rows");
        let tick = |zone: u32, id: u64, now: i64| {
            let sched = MovementTickSchedule {
                id,
                zone_id: zone,
                scheduled_at: ScheduleAt::Time(at(now)),
            };
            assert_eq!(
                fx.run_as_at(w_module(), at(now), |ctx| movement_tick(ctx, sched)),
                Ok(())
            );
        };
        let dest = w
            .armed()
            .into_iter()
            .find(|&(z, _)| z == warp.to_zone)
            .expect("the destination is armed")
            .1;
        tick(warp.to_zone, dest, T0 + 400);
        // The emptied source zone's disarming tick.
        tick(zone, 7, T0 + 400);

        assert_eq!(fx.writes_to("last_position"), 0);
        assert_eq!(to_vec(&saved.rows()).unwrap(), to_vec(&vec![row]).unwrap());
    }

    /// The first shipped warp with a walkable, warp-free approach tile:
    /// `(source zone, warp, approach tile, step direction)`.
    fn sr10_warp() -> (u32, game_core::WarpDef, game_core::TilePos, Direction) {
        let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
        let dirs = [
            (Direction::North, Direction::South),
            (Direction::South, Direction::North),
            (Direction::East, Direction::West),
            (Direction::West, Direction::East),
        ];
        zone_maps
            .iter()
            .flat_map(|def| def.warps.iter().map(move |w| (def.zone_id, w.clone())))
            .find_map(|(zone, w)| {
                let map = game_core::map_for(zone, zone_maps).ok()?;
                dirs.iter().find_map(|&(dir, back)| {
                    let start = w.from.step(back);
                    (map.is_walkable(start) && map.warp_at(start).is_none()).then_some((
                        zone,
                        w.clone(),
                        start,
                        dir,
                    ))
                })
            })
            .expect("shipped content has a warp with a walkable, non-warp approach tile")
    }

    /// A warp arms the destination zone in the tick that moves the player, and
    /// the source zone — still armed in that tick, because the player was in it —
    /// sends its NPC home and disarms on its NEXT tick. The destination keeps
    /// ticking while the player stands in it. A destination that is already
    /// armed keeps its one row.
    ///
    /// kills: the arm dropped from the warp arm or keyed on the source zone, the
    /// source disarmed in the warp tick itself or never, the empty tick deleting
    /// another zone's row, a second row for an armed destination.
    #[test]
    fn sr10_a_warp_arms_the_destination_and_the_source_disarms_on_its_next_tick() {
        let (zone, warp, start, dir) = sr10_warp();
        assert_ne!(zone, warp.to_zone, "the warp crosses zones");
        const SRC_ROW: u64 = 7;
        for dest_already_armed in [false, true] {
            let fx = fixture();
            let q = qf5_world(&fx);
            let w = &q.w;
            w.join(
                a(),
                1,
                Character {
                    zone_id: zone,
                    tile_x: start.x,
                    tile_y: start.y,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(intent(1, vec![MoveInput::Step(dir)], 1));
            let home = game_core::TilePos { x: 2, y: 2 };
            let away = game_core::TilePos { x: 3, y: 2 };
            sr10_npc(&q, 901, zone, home, away, ActionState::Idle);
            w.ticks.seed(&sr10_row(SRC_ROW, zone));
            if dest_already_armed {
                w.ticks.seed(&sr10_row(50, warp.to_zone));
            }

            sr10_tick(&fx, zone, SRC_ROW, T0);
            assert_eq!(w.character(1).zone_id, warp.to_zone, "the player warped");
            let armed = w.armed();
            let dest: Vec<u64> = armed
                .iter()
                .filter(|&&(z, _)| z == warp.to_zone)
                .map(|&(_, id)| id)
                .collect();
            assert_eq!(dest.len(), 1, "the destination is armed exactly once");
            if dest_already_armed {
                assert_eq!(dest, vec![50], "an armed destination keeps its row");
            }
            assert!(
                armed.contains(&(zone, SRC_ROW)),
                "the source stays armed in the tick the player left through"
            );
            assert_eq!(armed.len(), 2);

            // 37 ms off the step grid, like the scheduler's own jitter.
            sr10_tick(&fx, zone, SRC_ROW, T0 + 237);
            assert_eq!(
                w.armed(),
                vec![(warp.to_zone, dest[0])],
                "the source's next tick disarms it and only it"
            );
            let npc = w.character(901);
            assert_eq!(
                (npc.tile_x, npc.tile_y),
                (home.x, home.y),
                "the emptied zone's NPC is back on its home tile"
            );

            sr10_tick(&fx, warp.to_zone, dest[0], T0 + 437);
            assert_eq!(
                w.armed(),
                vec![(warp.to_zone, dest[0])],
                "the destination keeps ticking while the player is in it"
            );
        }
    }

    /// The tick that finds no player's character in its zone puts each NPC of
    /// the zone on its home tile, Idle, writing only the rows that differ, runs
    /// no wander step, and deletes the zone's schedule row. Another zone's NPCs
    /// and schedule row are untouched. Afterwards the schedule table holds no
    /// row for the zone, so the host has nothing left to fire for it.
    ///
    /// Entering again arms a fresh row, and the first tick steps the NPC exactly
    /// as the cadence rule says for that tick's clock time: the tick counter is
    /// the clock in STEP_MS units, so it is the value a zone that never
    /// disarmed would read at the same instant.
    ///
    /// kills: the reset dropped, or writing every NPC, or skipping one that is
    /// off its home column / row only, or one that is home but Walking; a reset
    /// that reaches another zone's NPCs; the schedule row surviving the empty
    /// tick or a different row deleted; the wander block running on the empty
    /// tick; a tick counter that restarts or counts ticks after a re-arm.
    #[test]
    fn sr10_the_empty_tick_sends_npcs_home_disarms_and_a_re_entry_resumes_the_clock() {
        let (home, second) = qf5_homes();
        let east = |p: game_core::TilePos| game_core::TilePos { x: p.x + 1, y: p.y };
        let south = |p: game_core::TilePos| game_core::TilePos { x: p.x, y: p.y + 1 };
        let now = sr10_stepping_now(901, home);
        let fx = fixture();
        let q = qf5_world(&fx);
        let w = &q.w;
        let at_home = sr10_npc(&q, 901, QF5_ZONE, home, home, ActionState::Idle);
        let off_column = sr10_npc(&q, 902, QF5_ZONE, home, east(home), ActionState::Idle);
        let off_row = sr10_npc(&q, 903, QF5_ZONE, second, south(second), ActionState::Idle);
        let walking = sr10_npc(&q, 904, QF5_ZONE, second, second, ActionState::Walking);
        let elsewhere = sr10_npc(&q, 905, 1, home, east(home), ActionState::Walking);
        w.ticks.seed(&sr10_row(4, QF5_ZONE));
        w.ticks.seed(&sr10_row(8, 1));

        sr10_tick(&fx, QF5_ZONE, 4, now);

        let homed = |ch: &Character, home: game_core::TilePos| Character {
            entity_id: ch.entity_id,
            zone_id: ch.zone_id,
            tile_x: home.x,
            tile_y: home.y,
            facing: ch.facing,
            action: ActionState::Idle,
            move_started_at_ms: ch.move_started_at_ms,
            sprite_id: ch.sprite_id,
            move_queue: ch.move_queue.clone(),
            acked_seq: ch.acked_seq,
            written_at_ms: now,
            held: false,
            encounter_hint: None,
        };
        let row = |id: u64| to_vec(&w.character(id)).unwrap();
        assert_eq!(
            row(901),
            to_vec(&at_home).unwrap(),
            "an NPC already home and Idle is not touched, and takes no wander step"
        );
        assert_eq!(row(902), to_vec(&homed(&off_column, home)).unwrap());
        assert_eq!(row(903), to_vec(&homed(&off_row, second)).unwrap());
        assert_eq!(row(904), to_vec(&homed(&walking, second)).unwrap());
        assert_eq!(
            row(905),
            to_vec(&elsewhere).unwrap(),
            "another zone's NPC is not reset"
        );
        assert_eq!(
            fx.writes_to("character"),
            3,
            "exactly the three NPCs that differed are written"
        );
        assert_eq!(
            w.armed(),
            vec![(1, 8)],
            "the empty zone's row is gone and the other zone's row stays"
        );

        // Nothing is armed for the zone until a player enters it again.
        w.bystander(QF5_ZONE);
        fx.run_as(bystander(), |ctx| arm_zone_tick(ctx, QF5_ZONE));
        let rearmed: Vec<(u32, u64)> = w
            .armed()
            .into_iter()
            .filter(|&(z, _)| z == QF5_ZONE)
            .collect();
        assert_eq!(rearmed.len(), 1, "re-entry arms one fresh row");
        let later = sr10_stepping_now(901, home) + 40 * 200;
        let later = (0..200)
            .map(|k| later + k * 200)
            .find(|&n| {
                qf5_due(901, n) && qf5_decision(home, Direction::East, 901, home, n).is_some()
            })
            .expect("a later due tick on which the NPC steps");
        sr10_tick(&fx, QF5_ZONE, rearmed[0].1, later);
        assert_eq!(
            qf5_pos(&w.character(901)),
            qf5_expected(home, Direction::East, 901, home, later),
            "the first tick after re-entry reads the clock-derived tick counter"
        );
        assert_ne!(
            qf5_pos(&w.character(901)),
            qf5_pos(&at_home),
            "and the NPC wanders again"
        );
        assert_eq!(w.armed().len(), 2, "an occupied zone keeps its row");
    }

    /// An empty zone whose map does not load disarms like any other: the
    /// occupancy check runs before the map is read, so the zone's NPC goes home
    /// and the schedule row is removed on the first tick.
    ///
    /// kills: the disarm gated on the map loading (the row would stay and the
    /// zone would log `movement_tick_error` at 5 Hz for ever).
    #[test]
    fn sr10_an_empty_zone_without_a_map_still_disarms() {
        const NO_MAP_ZONE: u32 = 9_999;
        assert!(
            crate::content_cache::cached_zone_tile_map(NO_MAP_ZONE).is_err(),
            "the zone under test ships no map"
        );
        let (home, _) = qf5_homes();
        let away = game_core::TilePos {
            x: home.x + 1,
            y: home.y,
        };
        let fx = fixture();
        let q = qf5_world(&fx);
        let w = &q.w;
        sr10_npc(&q, 906, NO_MAP_ZONE, home, away, ActionState::Walking);
        w.ticks.seed(&sr10_row(6, NO_MAP_ZONE));

        sr10_tick(&fx, NO_MAP_ZONE, 6, sr10_stepping_now(906, home));

        assert_eq!(w.armed(), vec![], "the zone's schedule row is removed");
        let npc = w.character(906);
        assert_eq!(
            (npc.tile_x, npc.tile_y, npc.action),
            (home.x, home.y, ActionState::Idle),
            "and its NPC is sent home"
        );
    }

    /// A zone stays armed for every kind of player presence: a player with an
    /// intent row, a player in an ongoing battle, and a session that has a
    /// `player` row but no `move_intent` row. Its NPCs are not sent home.
    ///
    /// kills: presence read from the intent row alone (a session without one is
    /// treated as absent), from the battle lock, or from a constant.
    #[test]
    fn sr10_a_zone_with_any_player_in_it_stays_armed() {
        let (home, _) = qf5_homes();
        let away = game_core::TilePos {
            x: home.x + 1,
            y: home.y,
        };
        for arm in ["intent row", "in battle", "no intent row"] {
            let fx = fixture();
            let q = qf5_world(&fx);
            let w = &q.w;
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            match arm {
                "in battle" => w.battles.seed(&battle(1, a(), b(), BattleOutcome::Ongoing)),
                "no intent row" => assert_eq!(w.intents.remove(1), 1),
                _ => {}
            }
            // 904 % NPC_STEP_TICKS picks ticks other than this one: T0 is not due.
            let npc = sr10_npc(&q, 904, QF5_ZONE, home, away, ActionState::Idle);
            let now = (0..5)
                .map(|k| T0 + k * 200)
                .find(|&n| !qf5_due(904, n))
                .expect("a tick on which the NPC is not due");
            w.ticks.seed(&sr10_row(4, QF5_ZONE));
            sr10_tick(&fx, QF5_ZONE, 4, now);
            assert_eq!(
                w.armed(),
                vec![(QF5_ZONE, 4)],
                "{arm}: the zone stays armed"
            );
            assert_eq!(
                to_vec(&w.character(904)).unwrap(),
                to_vec(&npc).unwrap(),
                "{arm}: the NPC is not sent home while a player is present"
            );
        }
    }

    /// A world that armed every zone converges by ticking: of two armed zones,
    /// the one a player stands in keeps its row and the empty one removes its own.
    ///
    /// kills: an empty tick that leaves its row, or that removes rows by zone
    /// membership of the wrong zone.
    #[test]
    fn sr10_armed_zones_converge_to_the_occupied_ones() {
        let fx = fixture();
        let q = qf5_world(&fx);
        let w = &q.w;
        w.join(
            a(),
            1,
            Character {
                zone_id: 1,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.ticks.seed(&sr10_row(1, 0));
        w.ticks.seed(&sr10_row(2, 1));
        sr10_tick(&fx, 1, 2, T0);
        assert_eq!(
            w.armed(),
            vec![(0, 1), (1, 2)],
            "the occupied zone ticks on"
        );
        sr10_tick(&fx, 0, 1, T0 + 10);
        assert_eq!(w.armed(), vec![(1, 2)], "the empty zone disarms itself");
        sr10_tick(&fx, 1, 2, T0 + 200);
        assert_eq!(w.armed(), vec![(1, 2)]);
    }

    /// Code-only view of a Rust source: comments (line, nested block) and the
    /// CONTENT of string / raw-string / char literals are removed and all
    /// whitespace is squashed, so a needle matches only executable tokens and a
    /// decoy in a comment or a string cannot forge or hide one.
    fn qf5_code_view(src: &str) -> String {
        let b: Vec<char> = src.chars().collect();
        let n = b.len();
        let mut out = String::new();
        let mut i = 0usize;
        while i < n {
            let c = b[i];
            let next = b.get(i + 1).copied();
            if c == '/' && next == Some('/') {
                while i < n && b[i] != '\n' {
                    i += 1;
                }
            } else if c == '/' && next == Some('*') {
                let mut depth = 1usize;
                i += 2;
                while i < n && depth > 0 {
                    if b[i] == '/' && b.get(i + 1) == Some(&'*') {
                        depth += 1;
                        i += 2;
                    } else if b[i] == '*' && b.get(i + 1) == Some(&'/') {
                        depth -= 1;
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
            } else if c == 'r' && (i == 0 || !(b[i - 1].is_alphanumeric() || b[i - 1] == '_')) && {
                let mut j = i + 1;
                while j < n && b[j] == '#' {
                    j += 1;
                }
                j < n && b[j] == '"'
            } {
                let mut hashes = 0usize;
                let mut j = i + 1;
                while b[j] == '#' {
                    hashes += 1;
                    j += 1;
                }
                j += 1; // opening quote
                loop {
                    if j >= n {
                        break;
                    }
                    if b[j] == '"' && (0..hashes).all(|h| b.get(j + 1 + h) == Some(&'#')) {
                        j += 1 + hashes;
                        break;
                    }
                    j += 1;
                }
                out.push_str("\"\"");
                i = j;
            } else if c == '"' {
                i += 1;
                while i < n && b[i] != '"' {
                    if b[i] == '\\' {
                        i += 1;
                    }
                    i += 1;
                }
                i += 1;
                out.push_str("\"\"");
            } else if c == '\'' {
                if next == Some('\\') {
                    let mut j = i + 3;
                    while j < n && b[j] != '\'' {
                        j += 1;
                    }
                    i = j + 1;
                    out.push_str("''");
                } else if b.get(i + 2) == Some(&'\'') {
                    i += 3;
                    out.push_str("''");
                } else {
                    out.push(c); // a lifetime tick
                    i += 1;
                }
            } else {
                if !c.is_whitespace() {
                    out.push(c);
                }
                i += 1;
            }
        }
        out
    }

    /// **QF5.2** — `movement.rs` CONSUMES the game-core cadence rule: exactly one
    /// `npc_step_due(` call, positioned inside the NPC wander loop (after its
    /// `for entity_id in npc_entity_ids` header) and BEFORE the `npc_decide(` call
    /// it gates; and the server does not re-derive the rule (no `NPC_STEP_TICKS`
    /// token, no `% 5`, no `is_multiple_of(5` / `rem_euclid(5`). The behavioural
    /// tests above prove the effect; this pins that the rule has ONE home.
    ///
    /// kills: a server-side copy of the modulus (`tick % 5`), a second cadence
    /// call site, the gate placed after `npc_decide` (decide runs on non-due
    /// ticks), the gate placed outside / above the loop, and the constant being
    /// re-imported to build a local rule; a server-side re-derivation of the talk
    /// range (a `TALK_RANGE` token, or no / a second `in_talk_range(` call site).
    /// Comments and string literals are
    /// stripped first so a decoy there neither satisfies nor trips a needle.
    #[test]
    fn nh_qf5_2_movement_rs_consumes_the_game_core_cadence_rule() {
        let code = qf5_code_view(include_str!("movement.rs"));
        assert_eq!(
            code.matches("npc_step_due(").count(),
            1,
            "movement.rs must call game_core's npc_step_due exactly once"
        );
        let loop_at = code
            .find("forentity_idinnpc_entity_ids")
            .expect("the NPC wander loop header `for entity_id in npc_entity_ids`");
        let due_at = code.find("npc_step_due(").expect("the cadence call");
        let decide_at = code.find("npc_decide(").expect("the npc_decide call");
        assert!(
            loop_at < due_at,
            "npc_step_due( ({due_at}) must appear after the wander loop header ({loop_at})"
        );
        assert!(
            due_at < decide_at,
            "npc_step_due( ({due_at}) must gate, i.e. appear BEFORE, npc_decide( ({decide_at})"
        );
        assert!(
            !code.contains("NPC_STEP_TICKS"),
            "movement.rs must not name NPC_STEP_TICKS: the cadence lives in game-core"
        );
        assert!(
            !code.contains("is_multiple_of(5") && !code.contains("rem_euclid(5"),
            "movement.rs must not re-derive the cadence modulus"
        );
        assert!(
            !code.contains("TALK_RANGE"),
            "movement.rs must not name TALK_RANGE: the range rule lives in game-core's in_talk_range"
        );
        assert_eq!(
            code.matches("in_talk_range(").count(),
            1,
            "movement.rs must call game_core's in_talk_range exactly once"
        );
        let bytes = code.as_bytes();
        for (idx, _) in code.match_indices("%5") {
            let continues_number = bytes
                .get(idx + 2)
                .is_some_and(|&d| d.is_ascii_digit() || d == b'_');
            assert!(
                continues_number,
                "movement.rs must not contain a `% 5` cadence modulus (at squashed offset {idx})"
            );
        }
    }

    // --- a join writes the lead monster's level onto the player row ----------

    /// The movement world plus what a join needs beyond it (as `sr11_world`, with no
    /// monster seeded): an auto-inc `character` key, the starter-kit tables and the
    /// `player_handle` table.
    fn ih2_join_world(fx: &Fixture) -> World<'_> {
        let w = world(fx);
        let _ = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        // The starter insert draws its `monster_id` from the key's sequence.
        let _ = fx
            .table_keyed::<Monster, u64>("monster", "monster_id", |r| r.monster_id)
            .unique()
            .auto_inc(|r| r.monster_id, |r, id| r.monster_id = id);
        sr10_kit_tables(fx);
        sr10_handle_table(fx);
        w
    }

    /// `who` already holds the starter marker, so its join grants neither the kit nor
    /// a starter monster.
    fn ih2_mark_claimed(fx: &Fixture, who: Identity) {
        fx.table::<crate::schema::PlayerDialogueStateRow>(
            "player_dialogue_state",
            "owner_identity",
            |r| r.owner_identity,
        )
        .writable()
        .unique()
        .seed(&crate::schema::PlayerDialogueStateRow {
            owner_identity: who,
            flags: vec![crate::npc::STARTER_CLAIMED_FLAG.to_string()],
            done_quests: Vec::new(),
        });
    }

    /// A movement-world monster at `level` in `party_slot`.
    fn ih2_monster(monster_id: u64, owner: Identity, party_slot: u8, level: u8) -> Monster {
        Monster {
            level,
            ..monster(monster_id, owner, party_slot)
        }
    }

    /// `who`'s `player.lead_level` values, one per row.
    fn ih2_lead_levels(w: &World<'_>, who: Identity) -> Vec<u8> {
        w.players
            .rows()
            .into_iter()
            .filter(|p| p.identity == who)
            .map(|p| p.lead_level)
            .collect()
    }

    fn ih2_join(fx: &Fixture, who: Identity, ms: i64) -> Result<(), String> {
        fx.run_as_at(who, at(ms), |ctx| {
            crate::movement::join_game(ctx, "Ada".to_string())
        })
    }

    /// A fresh identity (no monster, no marker) joins and is granted the starter: its
    /// `player.lead_level` is the level of the one `monster` row the join inserted.
    ///
    /// kills: no refresh at join (the row keeps the 0 the insert wrote).
    #[test]
    fn a_first_join_mirrors_the_granted_starters_level_on_the_player_row_ih2_1() {
        let fx = fixture();
        let w = ih2_join_world(&fx);
        assert_eq!(ih2_join(&fx, a(), T0), Ok(()), "the first join completes");
        let starters: Vec<Monster> = w
            .monsters
            .rows()
            .into_iter()
            .filter(|m| m.owner_identity == a())
            .collect();
        let [starter] = starters.as_slice() else {
            panic!(
                "the first join inserts exactly one monster for the joiner, got {}",
                starters.len()
            );
        };
        assert_ne!(
            starter.party_slot,
            crate::PARTY_SLOT_NONE,
            "fixture: the starter goes into the party"
        );
        assert_ne!(starter.level, 0, "fixture: the starter's level is non-zero");
        assert_eq!(
            ih2_lead_levels(&w, a()),
            vec![starter.level],
            "the joiner's lead_level is its starter's level"
        );
    }

    /// An identity that already owns a party and holds the starter marker joins: no
    /// monster is granted, and `lead_level` is the level of its lowest-slot party
    /// monster. The lead (22, slot 1) has a higher id than the other party monster
    /// (21, slot 4), and a higher-level monster (20) sits in Storage.
    ///
    /// kills: a join that copies the level of a starter it rolled; a lead picked by
    /// `monster_id` (21 -> 19); a lead picked from Storage (20 -> 33); no refresh at
    /// join (0).
    #[test]
    fn a_rejoin_with_a_party_mirrors_the_lowest_slot_monsters_level_ih2_1() {
        let fx = fixture();
        let w = ih2_join_world(&fx);
        ih2_mark_claimed(&fx, a());
        let lead = ih2_monster(22, a(), 1, 12);
        w.seed_monster(&ih2_monster(20, a(), crate::PARTY_SLOT_NONE, 33));
        w.seed_monster(&ih2_monster(21, a(), 4, 19));
        w.seed_monster(&lead);
        assert_eq!(ih2_join(&fx, a(), T0), Ok(()), "the rejoin completes");
        let mut ids: Vec<u64> = w
            .monsters
            .rows()
            .iter()
            .filter(|m| m.owner_identity == a())
            .map(|m| m.monster_id)
            .collect();
        ids.sort_unstable();
        assert_eq!(
            ids,
            vec![20, 21, 22],
            "a marked joiner is granted no monster"
        );
        assert_eq!(
            ih2_lead_levels(&w, a()),
            vec![lead.level],
            "lead_level is the lowest-slot party monster's level"
        );
    }

    /// An identity that owns only boxed monsters (one of them level 40) and holds the
    /// marker joins: its `lead_level` is 0 and `player` took exactly one write, the
    /// insert. A second identity with a party joining in the same fixture first shows
    /// the join refreshes at all here (its row reads its lead's level).
    ///
    /// kills: a lead picked from Storage (40 or 9); an unconditional second `player`
    /// write; no refresh at join (the positive control reads 0).
    #[test]
    fn a_join_with_only_boxed_monsters_mirrors_zero_in_one_player_write_ih2_1() {
        let fx = fixture();
        let w = ih2_join_world(&fx);
        ih2_mark_claimed(&fx, a());
        ih2_mark_claimed(&fx, b());
        w.seed_monster(&ih2_monster(31, a(), crate::PARTY_SLOT_NONE, 40));
        w.seed_monster(&ih2_monster(32, a(), crate::PARTY_SLOT_NONE, 9));
        let b_lead = ih2_monster(41, b(), 0, 15);
        w.seed_monster(&b_lead);

        assert_eq!(ih2_join(&fx, b(), T0), Ok(()), "the control join completes");
        assert_eq!(
            ih2_lead_levels(&w, b()),
            vec![b_lead.level],
            "positive control: a joiner with a party reads its lead's level"
        );

        fx.reset_writes();
        assert_eq!(ih2_join(&fx, a(), T0 + 1), Ok(()), "the join completes");
        assert_eq!(
            w.monsters
                .rows()
                .iter()
                .filter(|m| m.owner_identity == a())
                .count(),
            2,
            "a marked joiner is granted no monster"
        );
        assert_eq!(
            ih2_lead_levels(&w, a()),
            vec![0],
            "no party monster: lead_level is 0, whatever sits in Storage"
        );
        assert_eq!(
            fx.writes_to("player"),
            1,
            "the join wrote player exactly once (the insert)"
        );
    }

    // --- ownership at join ---------------------------------------------------

    /// The real `join_game` on a dev-enforcing build (`dev_issuers` named,
    /// `open_join` not): a caller without an entitled dev-issuer token is
    /// refused with the one fixed error before anything is written, and an
    /// entitled one joins as an open join does.
    #[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
    mod acs6_enforcing {
        use super::{a, at, b, sr11_saved, sr11_world, World, T0};
        use crate::accounts::{
            DEV_LOGIN_ISSUERS, ERR_OWNERSHIP_REQUIRED, PRODUCTION_LOGIN_ISSUERS,
        };
        use crate::native_host_tests::{fixture, Fixture, Handle};
        use crate::schema::{
            Account, AccountStatus, Inventory, LastPosition, PlayerDialogueStateRow, PlayerHandle,
            PlayerWallet, SpeciesRow, WorldAccess, WorldAccessRule,
        };
        use game_core::Direction;
        use spacetimedb::sats::bsatn::to_vec;
        use spacetimedb::{Identity, Serialize};

        const AUD: &str = r#""monster-realm""#;
        const CLAIM: &str = r#"["base-game"]"#;

        /// Every table the join world registers, and `account`, which the
        /// deletion gate reads.
        const TABLES: [&str; 15] = [
            "player",
            "character",
            "move_intent",
            "battle",
            "monster",
            "monster_pub",
            "trade_offer",
            "movement_tick_schedule",
            "last_position",
            "inventory",
            "player_wallet",
            "player_dialogue_state",
            "player_handle",
            "species_row",
            "account",
        ];

        fn conn_of(who: Identity) -> u128 {
            0xAC56_0000 + u128::from(who.to_byte_array()[0])
        }

        /// A JWT payload: `aud` and the `mr_ent` value are raw JSON.
        fn payload(iss: &str, aud: &str, ent: Option<&str>) -> String {
            let claim = ent.map(|e| format!(r#","mr_ent":{e}"#)).unwrap_or_default();
            format!(r#"{{"iss":"{iss}","sub":"sub-join","aud":{aud}{claim},"iat":1,"exp":2}}"#)
        }

        fn host_minted() -> String {
            r#"{"iss":"localhost","sub":"host-sub","aud":["spacetimedb"],"iat":1}"#.to_string()
        }

        /// `join_game` as `who` over a client connection carrying `jwt`
        /// (`None`: a connection with no token).
        fn join_as(fx: &Fixture, who: Identity, jwt: Option<&str>) -> Result<(), String> {
            fx.run_as_conn_at(who, conn_of(who), jwt, at(T0), |ctx| {
                crate::movement::join_game(ctx, "Ada".to_string())
            })
        }

        /// Read-only handles on the join world's tables `World` holds no handle
        /// for, through an index name no shipped code asks for (so the
        /// registrations the join reads through stay as `sr11_world` set them).
        struct Rest<'a> {
            inventory: Handle<'a, Inventory>,
            wallet: Handle<'a, PlayerWallet>,
            dialogue: Handle<'a, PlayerDialogueStateRow>,
            handle: Handle<'a, PlayerHandle>,
            species: Handle<'a, SpeciesRow, u32>,
        }

        fn rest(fx: &Fixture) -> Rest<'_> {
            Rest {
                inventory: fx.table::<Inventory>("inventory", "acs6_rows", |r| r.owner_identity),
                wallet: fx
                    .table::<PlayerWallet>("player_wallet", "acs6_rows", |r| r.owner_identity),
                dialogue: fx.table::<PlayerDialogueStateRow>(
                    "player_dialogue_state",
                    "acs6_rows",
                    |r| r.owner_identity,
                ),
                handle: fx
                    .table::<PlayerHandle>("player_handle", "acs6_rows", |r| r.owner_identity),
                species: fx.table_keyed::<SpeciesRow, u32>("species_row", "acs6_rows", |r| r.id),
            }
        }

        fn enc<R: Serialize>(rows: Vec<R>) -> Vec<Vec<u8>> {
            let mut out: Vec<Vec<u8>> = rows
                .iter()
                .map(|r| to_vec(r).expect("a row always BSATN-encodes"))
                .collect();
            out.sort();
            out
        }

        /// Every row of every table the join world registers, by table.
        fn snapshot(
            w: &World<'_>,
            saved: &Handle<'_, LastPosition>,
            r: &Rest<'_>,
        ) -> Vec<(&'static str, Vec<Vec<u8>>)> {
            vec![
                ("player", enc(w.players.rows())),
                ("character", enc(w.chars.rows())),
                ("move_intent", enc(w.intents.rows())),
                ("battle", enc(w.battles.rows())),
                ("monster", enc(w.monsters.rows())),
                ("monster_pub", enc(w.pubs.rows())),
                ("trade_offer", enc(w.offers.rows())),
                ("movement_tick_schedule", enc(w.ticks.rows())),
                ("last_position", enc(saved.rows())),
                ("inventory", enc(r.inventory.rows())),
                ("player_wallet", enc(r.wallet.rows())),
                ("player_dialogue_state", enc(r.dialogue.rows())),
                ("player_handle", enc(r.handle.rows())),
                ("species_row", enc(r.species.rows())),
            ]
        }

        fn writes(fx: &Fixture) -> Vec<(&'static str, u32)> {
            TABLES.iter().map(|t| (*t, fx.writes_to(t))).collect()
        }

        /// `join_game` over `jwt` answers exactly the ownership error, and no
        /// table gained, lost or changed a row or took a write call. The caller
        /// has a saved position, which a join that went ahead would consume.
        fn assert_refused(jwt: Option<&str>, label: &str) {
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            let r = rest(&fx);
            saved.seed(&sr11_saved(a(), 1, 2, 4, Direction::West));
            let before = snapshot(&w, &saved, &r);
            assert!(
                before.iter().any(|(_, rows)| !rows.is_empty()),
                "fixture: the world holds rows"
            );
            fx.reset_writes();
            assert_eq!(
                join_as(&fx, a(), jwt),
                Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                "{label}: the ownership error"
            );
            assert_eq!(
                snapshot(&w, &saved, &r),
                before,
                "{label}: every table as it was"
            );
            for (t, n) in writes(&fx) {
                assert_eq!(n, 0, "{label}: {t} took a write call");
            }
        }

        // No entitlement at all.

        #[test]
        fn acs6_1_a_connection_with_no_token_is_refused_and_nothing_is_written() {
            assert_refused(None, "a connection with no token");
        }

        #[test]
        fn acs6_1_a_host_minted_token_is_refused_and_nothing_is_written() {
            assert_refused(Some(&host_minted()), "the host-minted token");
        }

        #[test]
        fn acs6_1_an_unlisted_issuer_naming_the_claim_is_refused() {
            assert_refused(
                Some(&payload("localhost", AUD, Some(CLAIM))),
                "an unlisted issuer with the audience and the claim",
            );
            assert_refused(
                Some(&payload(PRODUCTION_LOGIN_ISSUERS[0], AUD, Some(CLAIM))),
                "the production issuer on a dev-enforcing build",
            );
        }

        #[test]
        fn acs6_1_a_call_with_no_connection_is_refused_and_nothing_is_written() {
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            let r = rest(&fx);
            let before = snapshot(&w, &saved, &r);
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| crate::movement::join_game(
                    ctx,
                    "Ada".to_string()
                )),
                Err(ERR_OWNERSHIP_REQUIRED.to_string())
            );
            assert_eq!(snapshot(&w, &saved, &r), before);
            for (t, n) in writes(&fx) {
                assert_eq!(n, 0, "{t} took a write call");
            }
        }

        /// The admission check runs first: in a password world an unadmitted
        /// connection gets the admission error, not the ownership error.
        #[test]
        fn acs6_1_the_admission_check_answers_before_the_ownership_check() {
            let fx = fixture();
            let _w = sr11_world(&fx);
            fx.table_keyed::<WorldAccess, u32>("world_access", "id", |r| r.id)
                .unique()
                .seed(&WorldAccess {
                    id: 0,
                    rule: WorldAccessRule::Password,
                });
            assert_eq!(
                join_as(&fx, a(), None),
                Err(crate::access::REJECT_NOT_ADMITTED.to_string())
            );
        }

        /// The ownership check runs before the deletion gate: an unentitled
        /// caller whose account is mid-deletion gets the ownership error, and
        /// an entitled one gets the deletion error.
        #[test]
        fn acs6_1_the_ownership_check_answers_before_the_deletion_gate() {
            let fx = fixture();
            let _w = sr11_world(&fx);
            fx.table::<Account>("account", "identity", |r| r.identity)
                .unique()
                .seed(&Account {
                    identity: a(),
                    auth_issuer: DEV_LOGIN_ISSUERS[0].to_string(),
                    created_at_ms: 10,
                    last_login_at_ms: 20,
                    status: AccountStatus::PendingDeletion,
                    deletion_requested_at_ms: Some(30),
                    claimed_from: None,
                    claimed_at_ms: None,
                    terminal_at_ms: None,
                });
            assert_eq!(
                join_as(&fx, a(), None),
                Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                "unentitled and mid-deletion"
            );
            let entitled = payload(DEV_LOGIN_ISSUERS[0], AUD, Some(CLAIM));
            assert_eq!(
                join_as(&fx, a(), Some(&entitled)),
                Err(crate::guards::REJECT_DELETION_GATED.to_string()),
                "entitled and mid-deletion"
            );
        }

        // A token from a trusted issuer that does not entitle.

        #[test]
        fn acs6_2_a_dev_token_without_mr_ent_is_refused() {
            for iss in DEV_LOGIN_ISSUERS {
                assert_refused(Some(&payload(iss, AUD, None)), iss);
            }
        }

        #[test]
        fn acs6_2_a_dev_token_naming_only_another_entitlement_is_refused() {
            assert_refused(
                Some(&payload(
                    DEV_LOGIN_ISSUERS[0],
                    AUD,
                    Some(r#"["soundtrack"]"#),
                )),
                "mr_ent names soundtrack",
            );
        }

        #[test]
        fn acs6_2_a_dev_token_with_an_empty_mr_ent_is_refused() {
            assert_refused(
                Some(&payload(DEV_LOGIN_ISSUERS[1], AUD, Some("[]"))),
                "mr_ent is empty",
            );
        }

        #[test]
        fn acs6_2_a_dev_token_with_the_claim_for_another_audience_is_refused() {
            assert_refused(
                Some(&payload(
                    DEV_LOGIN_ISSUERS[0],
                    r#"["other-app"]"#,
                    Some(CLAIM),
                )),
                "another audience",
            );
        }

        #[test]
        fn acs6_2_a_dev_token_with_the_claim_only_as_text_is_refused() {
            assert_refused(
                Some(&payload(DEV_LOGIN_ISSUERS[0], AUD, Some(r#""base-game""#))),
                "mr_ent a string",
            );
            let in_sub = format!(
                r#"{{"iss":"{}","sub":"x\",\"mr_ent\":[\"base-game\"]","aud":{AUD}}}"#,
                DEV_LOGIN_ISSUERS[0]
            );
            assert_refused(Some(&in_sub), "the claim's text inside sub");
        }

        // An entitled dev-issuer token joins as an open join does.

        /// For each dev issuer: the entitled join answers `Ok`, writes exactly
        /// the rows (and the write calls) that the open join's body writes for
        /// the same caller at the same instant, and a second call answers
        /// `already joined`.
        #[test]
        fn acs6_3_an_entitled_dev_token_joins_as_an_open_join_does() {
            for iss in DEV_LOGIN_ISSUERS {
                let open = {
                    let fx = fixture();
                    let (w, saved) = sr11_world(&fx);
                    let r = rest(&fx);
                    fx.reset_writes();
                    assert_eq!(
                        fx.run_as_at(a(), at(T0), |ctx| crate::movement::join_with_kit(
                            ctx,
                            "Ada".to_string(),
                            crate::content_cache::cached_starter_kit()
                        )),
                        Ok(()),
                        "the open join's body"
                    );
                    (snapshot(&w, &saved, &r), writes(&fx))
                };

                let fx = fixture();
                let (w, saved) = sr11_world(&fx);
                let r = rest(&fx);
                let jwt = payload(iss, AUD, Some(CLAIM));
                fx.reset_writes();
                assert_eq!(join_as(&fx, a(), Some(&jwt)), Ok(()), "{iss}: joins");
                assert_eq!(
                    snapshot(&w, &saved, &r),
                    open.0,
                    "{iss}: the open join's rows"
                );
                assert_eq!(writes(&fx), open.1, "{iss}: the open join's write calls");
                let mine: Vec<_> = w
                    .players
                    .rows()
                    .into_iter()
                    .filter(|p| p.identity == a())
                    .collect();
                assert_eq!(mine.len(), 1, "{iss}: one player row");
                assert_eq!(mine[0].name, "Ada", "{iss}: the name given");
                assert_eq!(
                    w.chars
                        .rows()
                        .iter()
                        .filter(|c| c.entity_id == mine[0].entity_id)
                        .count(),
                    1,
                    "{iss}: its character"
                );
                assert_eq!(
                    w.intents
                        .rows()
                        .iter()
                        .filter(|i| i.entity_id == mine[0].entity_id)
                        .count(),
                    1,
                    "{iss}: its move intent"
                );
                assert_eq!(
                    r.handle
                        .rows()
                        .iter()
                        .filter(|h| h.owner_identity == a())
                        .count(),
                    1,
                    "{iss}: its handle"
                );
                assert_eq!(
                    join_as(&fx, a(), Some(&jwt)),
                    Err("already joined".to_string()),
                    "{iss}: a second call"
                );
            }
        }

        /// Two entitled players join one after the other; neither refusal of a
        /// third, unentitled caller touches their rows.
        #[test]
        fn acs6_3_entitled_players_join_beside_a_refused_one() {
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            let r = rest(&fx);
            let ada = payload(DEV_LOGIN_ISSUERS[0], AUD, Some(CLAIM));
            let bea = payload(
                DEV_LOGIN_ISSUERS[1],
                r#"["other-app","monster-realm"]"#,
                Some(r#"["soundtrack","base-game"]"#),
            );
            assert_eq!(join_as(&fx, a(), Some(&ada)), Ok(()), "the first");
            assert_eq!(join_as(&fx, b(), Some(&bea)), Ok(()), "the second");
            let joined = snapshot(&w, &saved, &r);
            fx.reset_writes();
            let stranger = Identity::from_byte_array([0xC3; 32]);
            assert_eq!(
                join_as(&fx, stranger, None),
                Err(ERR_OWNERSHIP_REQUIRED.to_string())
            );
            assert_eq!(snapshot(&w, &saved, &r), joined);
            assert_eq!(w.players.rows().len(), 2, "both entitled players joined");
        }

        /// An entitled caller whose character was moved to another identity is refused the
        /// join and nothing is written; with its `world_move` row gone it joins.
        ///
        /// kills: `join_game` without the moved check on a dev-enforcing build.
        #[test]
        fn an_entitled_caller_holding_a_world_move_row_is_refused_the_join_lpw42_1() {
            let jwt = payload(DEV_LOGIN_ISSUERS[0], AUD, Some(CLAIM));
            super::lpw42_join_refused_while_moved(|fx, who| join_as(fx, who, Some(&jwt)));
        }
    }

    /// The movement intake on a dev-enforcing build: a joined player whose checked account
    /// says it does not own the game is refused every move with the ownership error and
    /// nothing is written; the same player with a row that says it owns the game moves.
    #[cfg(all(feature = "dev_issuers", not(feature = "open_join")))]
    mod acs6_enforcing_moves {
        use super::{a, at, bystander, character, world, World, T0};
        use crate::account_checks::WorldAccount;
        use crate::accounts::{entitled, BUILD_PROFILE, DEV_LOGIN_ISSUERS, ERR_OWNERSHIP_REQUIRED};
        use crate::movement::{clear_queue, enqueue_move, set_move};
        use crate::native_host_tests::{fixture, Fixture, Handle};
        use game_core::{ActionState, Direction, MoveInput};
        use spacetimedb::sats::bsatn::to_vec;
        use spacetimedb::{Identity, ReducerContext};

        /// The joined player's entity.
        const ENTITY: u64 = 1;

        /// Every table the joined world registers.
        const TABLES: [&str; 10] = [
            "player",
            "character",
            "move_intent",
            "battle",
            "monster",
            "monster_pub",
            "trade_offer",
            "movement_tick_schedule",
            "species_row",
            "world_account",
        ];

        fn conn_of(who: Identity) -> u128 {
            0xAC36_0000 + u128::from(who.to_byte_array()[0])
        }

        /// A dev-issuer token addressed to the game that names no entitlement.
        fn unclaimed_token() -> String {
            format!(
                r#"{{"iss":"{}","sub":"s","aud":"monster-realm","iat":1,"exp":2}}"#,
                DEV_LOGIN_ISSUERS[0]
            )
        }

        fn account(who: Identity, handle: &str, entitled: bool) -> WorldAccount {
            WorldAccount {
                handle: handle.to_string(),
                identity: who,
                entitled,
                checked_at_ms: T0 - 5_000,
                is_host: false,
            }
        }

        /// The queue the joined player's intent and character hold.
        fn queued() -> Vec<MoveInput> {
            vec![MoveInput::Step(Direction::East)]
        }

        struct Joined<'a> {
            w: World<'a>,
            accounts: Handle<'a, WorldAccount>,
        }

        /// The movement world where [`a`] has joined (its `player`, its `character` and its
        /// `move_intent`, one step queued at seq 0) and holds a `world_account` row that says
        /// `entitled`; an idle bystander has joined beside it with a row that says entitled.
        /// `world_account` is read-only: a write to it aborts the test.
        fn joined_world(fx: &Fixture, entitled: bool) -> Joined<'_> {
            let w = world(fx);
            let accounts = fx
                .table::<WorldAccount>("world_account", "identity", |r| r.identity)
                .unique();
            w.join(a(), ENTITY, character(ENTITY, queued(), ActionState::Idle));
            w.bystander(0);
            accounts.seed(&account(a(), "k1.joined-player", entitled));
            accounts.seed(&account(bystander(), "k1.bystander", true));
            Joined { w, accounts }
        }

        /// `f` as [`a`] over a client connection carrying [`unclaimed_token`].
        fn as_player<T>(fx: &Fixture, f: impl FnOnce(&ReducerContext) -> T) -> T {
            let jwt = unclaimed_token();
            fx.run_as_conn_at(a(), conn_of(a()), Some(&jwt), at(T0), f)
        }

        /// Every row of every registered table.
        fn snapshot(j: &Joined<'_>) -> Vec<Vec<u8>> {
            let mut all = j.w.snapshot();
            all.push(to_vec(&j.w.battles.rows()).expect("rows encode"));
            all.push(to_vec(&j.w.pubs.rows()).expect("rows encode"));
            all.push(to_vec(&j.w.offers.rows()).expect("rows encode"));
            all.push(to_vec(&j.w.ticks.rows()).expect("rows encode"));
            all.push(to_vec(&j.accounts.rows()).expect("rows encode"));
            all
        }

        /// `act`, called by the joined player whose row says not entitled, answers exactly the
        /// ownership error; its character, its intent and its queue are as they were, and no
        /// table changed or took a write call.
        fn assert_refused(label: &str, act: impl FnOnce(&ReducerContext) -> Result<(), String>) {
            let fx = fixture();
            let j = joined_world(&fx, false);
            assert_eq!(
                as_player(&fx, |ctx| crate::access::require_rule_admits(ctx, "probe")),
                Ok(()),
                "fixture: the rule admits the player"
            );
            assert!(
                !as_player(&fx, |ctx| entitled(ctx, &BUILD_PROFILE)),
                "fixture: the player is not entitled"
            );
            let character_before =
                to_vec(&j.w.character(ENTITY)).expect("the character row encodes");
            let before = snapshot(&j);
            fx.reset_writes();
            assert_eq!(
                as_player(&fx, act),
                Err(ERR_OWNERSHIP_REQUIRED.to_string()),
                "{label}"
            );
            assert_eq!(
                to_vec(&j.w.character(ENTITY)).expect("the character row encodes"),
                character_before,
                "{label}: its character as it was"
            );
            assert_eq!(
                j.w.intent(ENTITY),
                (queued(), 0),
                "{label}: its intent's queue and seq as they were"
            );
            assert_eq!(
                j.w.published(ENTITY),
                (queued(), 0),
                "{label}: its published queue as it was"
            );
            assert_eq!(snapshot(&j), before, "{label}: every table as it was");
            for t in TABLES {
                assert_eq!(fx.writes_to(t), 0, "{label}: {t} took a write call");
            }
        }

        /// `act`, called by the same player with a row that says entitled, answers `Ok` and
        /// leaves its intent at `want`; the character row is not written.
        fn assert_moves(
            label: &str,
            act: impl FnOnce(&ReducerContext) -> Result<(), String>,
            want: (Vec<MoveInput>, u64),
        ) {
            let fx = fixture();
            let j = joined_world(&fx, true);
            assert!(
                as_player(&fx, |ctx| entitled(ctx, &BUILD_PROFILE)),
                "fixture: the row entitles the player"
            );
            let character_before =
                to_vec(&j.w.character(ENTITY)).expect("the character row encodes");
            assert_eq!(as_player(&fx, act), Ok(()), "{label}");
            assert_eq!(j.w.intent(ENTITY), want, "{label}: the intent");
            assert_eq!(
                to_vec(&j.w.character(ENTITY)).expect("the character row encodes"),
                character_before,
                "{label}: the character row as it was"
            );
        }

        /// kills: `enqueue_move` with no ownership check; the check reading the bystander's
        /// row; the check made after the intent is written.
        #[test]
        fn a_joined_player_whose_row_says_not_entitled_is_refused_enqueue_move_lpw36_1() {
            assert_refused("enqueue_move", |ctx| enqueue_move(ctx, MoveInput::Jump, 1));
        }

        /// kills: `set_move` with no ownership check; the check made after the intent is
        /// written.
        #[test]
        fn a_joined_player_whose_row_says_not_entitled_is_refused_set_move_lpw36_1() {
            assert_refused("set_move", |ctx| {
                set_move(ctx, MoveInput::Step(Direction::North), 1)
            });
        }

        /// kills: `clear_queue` with no ownership check; the check made after the intent is
        /// written.
        #[test]
        fn a_joined_player_whose_row_says_not_entitled_is_refused_clear_queue_lpw36_1() {
            assert_refused("clear_queue", |ctx| clear_queue(ctx, 1));
        }

        /// kills: a gate that refuses every caller; a gate blind to the `world_account` row.
        #[test]
        fn a_joined_player_whose_row_says_entitled_enqueues_a_move_lpw36_1() {
            assert_moves(
                "enqueue_move",
                |ctx| enqueue_move(ctx, MoveInput::Jump, 1),
                (vec![MoveInput::Step(Direction::East), MoveInput::Jump], 1),
            );
        }

        /// kills: a gate that refuses every caller; a gate blind to the `world_account` row.
        #[test]
        fn a_joined_player_whose_row_says_entitled_sets_a_move_lpw36_1() {
            assert_moves(
                "set_move",
                |ctx| set_move(ctx, MoveInput::Step(Direction::North), 1),
                (vec![MoveInput::Step(Direction::North)], 1),
            );
        }

        /// kills: a gate that refuses every caller; a gate blind to the `world_account` row.
        #[test]
        fn a_joined_player_whose_row_says_entitled_clears_its_queue_lpw36_1() {
            assert_moves("clear_queue", |ctx| clear_queue(ctx, 1), (vec![], 1));
        }
    }

    /// The real `join_game` on a test build (`open_join` named): anyone joins,
    /// whatever token the connection carries.
    #[cfg(feature = "open_join")]
    mod acs6_open {
        use super::{a, at, sr11_world, World, T0};
        use crate::accounts::BUILD_PROFILE;
        use crate::native_host_tests::{fixture, Fixture};
        use spacetimedb::Identity;

        fn joined(w: &World<'_>, who: Identity) -> Vec<String> {
            w.players
                .rows()
                .into_iter()
                .filter(|p| p.identity == who)
                .map(|p| p.name)
                .collect()
        }

        fn join_as(fx: &Fixture, who: Identity, jwt: Option<&str>) -> Result<(), String> {
            fx.run_as_conn_at(who, 0xAC56_0400, jwt, at(T0), |ctx| {
                crate::movement::join_game(ctx, "Ada".to_string())
            })
        }

        #[test]
        fn acs6_4_a_test_build_does_not_enforce_ownership() {
            let profile = std::hint::black_box(BUILD_PROFILE);
            assert!(
                !profile.enforces_ownership,
                "the test build must not enforce ownership"
            );
            assert_eq!(BUILD_PROFILE.name, "test");
        }

        #[test]
        fn acs6_4_a_connection_with_no_token_joins() {
            let fx = fixture();
            let (w, _saved) = sr11_world(&fx);
            assert_eq!(join_as(&fx, a(), None), Ok(()));
            assert_eq!(joined(&w, a()), vec!["Ada".to_string()]);
        }

        #[test]
        fn acs6_4_a_call_with_no_connection_joins() {
            let fx = fixture();
            let (w, _saved) = sr11_world(&fx);
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| crate::movement::join_game(
                    ctx,
                    "Ada".to_string()
                )),
                Ok(())
            );
            assert_eq!(joined(&w, a()), vec!["Ada".to_string()]);
        }

        #[test]
        fn acs6_4_a_host_minted_token_joins() {
            let fx = fixture();
            let (w, _saved) = sr11_world(&fx);
            let host = r#"{"iss":"localhost","sub":"host-sub","aud":["spacetimedb"],"iat":1}"#;
            assert_eq!(join_as(&fx, a(), Some(host)), Ok(()));
            assert_eq!(joined(&w, a()), vec!["Ada".to_string()]);
        }

        #[test]
        fn acs6_4_a_dev_token_without_the_claim_joins() {
            let fx = fixture();
            let (w, _saved) = sr11_world(&fx);
            let dev = format!(
                r#"{{"iss":"{}","sub":"sub-join","aud":"monster-realm"}}"#,
                crate::accounts::DEV_LOGIN_ISSUERS[0]
            );
            assert_eq!(join_as(&fx, a(), Some(&dev)), Ok(()));
            assert_eq!(joined(&w, a()), vec!["Ada".to_string()]);
        }

        /// A caller whose character was moved to another identity is refused the join on a
        /// build that does not enforce ownership, and nothing is written; with its
        /// `world_move` row gone it joins.
        ///
        /// kills: `join_game` without the moved check; the check placed only on an
        /// enforcing branch.
        #[test]
        fn a_caller_holding_a_world_move_row_is_refused_the_join_lpw42_1() {
            super::lpw42_join_refused_while_moved(|fx, who| join_as(fx, who, None));
        }
    }

    // --- a character moved to another identity ---------------------------------

    use crate::account_checks::{WorldMove, REJECT_CHARACTER_MOVED};

    /// The `world_move` table on its primary key. Not writable: nothing under test here
    /// writes it, so a write aborts the test.
    fn lpw42_moves(fx: &Fixture) -> Handle<'_, WorldMove> {
        fx.table::<WorldMove>("world_move", "identity", |r| r.identity)
            .unique()
    }

    /// The movement world plus the `last_position` table `move_position` writes.
    fn lpw42_world(fx: &Fixture) -> (World<'_>, Handle<'_, LastPosition>) {
        let w = world(fx);
        let saved = fx
            .table::<LastPosition>("last_position", "owner_identity", |r| r.owner_identity)
            .writable()
            .unique();
        (w, saved)
    }

    /// Rows as sorted BSATN encodings: a table compared as a set of byte-equal rows.
    fn lpw42_enc<R: spacetimedb::Serialize>(rows: Vec<R>) -> Vec<Vec<u8>> {
        let mut out: Vec<Vec<u8>> = rows
            .iter()
            .map(|r| to_vec(r).expect("a row always BSATN-encodes"))
            .collect();
        out.sort();
        out
    }

    /// A third identity, neither the source nor the destination of a move.
    fn lpw42_c() -> Identity {
        Identity::from_byte_array([0xC3; 32])
    }

    const LPW42_ENTITY: u64 = 42;

    /// `who` in the game: its character stands in zone 1 on (5, 7) facing West, which is
    /// none of the spawn's zone, tile or facing, with a step queued and a seq of 6.
    fn lpw42_live(w: &World<'_>, who: Identity) {
        w.join(
            who,
            LPW42_ENTITY,
            Character {
                zone_id: 1,
                tile_x: 5,
                tile_y: 7,
                facing: Direction::West,
                acked_seq: 6,
                ..character(
                    LPW42_ENTITY,
                    vec![MoveInput::Step(Direction::North)],
                    ActionState::Idle,
                )
            },
        );
    }

    /// The player, character and move_intent rows of the movement world, by table.
    fn lpw42_presence(w: &World<'_>) -> Vec<Vec<Vec<u8>>> {
        vec![
            lpw42_enc(w.players.rows()),
            lpw42_enc(w.chars.rows()),
            lpw42_enc(w.intents.rows()),
        ]
    }

    /// The bystander's own player, character and move_intent rows.
    fn lpw42_bystander_rows(w: &World<'_>) -> Vec<Vec<Vec<u8>>> {
        vec![
            lpw42_enc(
                w.players
                    .rows()
                    .into_iter()
                    .filter(|p| p.identity == bystander())
                    .collect(),
            ),
            lpw42_enc(
                w.chars
                    .rows()
                    .into_iter()
                    .filter(|c| c.entity_id == BYSTANDER)
                    .collect(),
            ),
            lpw42_enc(
                w.intents
                    .rows()
                    .into_iter()
                    .filter(|i| i.entity_id == BYSTANDER)
                    .collect(),
            ),
        ]
    }

    /// A source in the game: the destination holds exactly one `last_position` row, the
    /// live zone, tile and facing; the source holds no `player`, `character`, `move_intent`
    /// or `last_position` row, the destination no presence row; a bystander's presence is
    /// byte-equal.
    ///
    /// kills: `move_position` a no-op; the position read from the spawn or a default; the
    /// facing dropped; the presence rows re-keyed to the destination instead of deleted;
    /// the `move_intent` or `character` delete dropped; a delete keyed on the wrong identity.
    #[test]
    fn a_live_character_carries_its_position_and_leaves_no_presence_lpw42_4() {
        let fx = fixture();
        let (w, saved) = lpw42_world(&fx);
        lpw42_live(&w, a());
        w.bystander(1);
        let sp = game_core::spawn();
        assert_ne!(
            (1, 5, 7, Direction::West),
            (crate::ZONE_0, sp.x, sp.y, Direction::South),
            "fixture: the live position is not the spawn"
        );
        let bystander_before = lpw42_bystander_rows(&w);

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, a(), b())
        });

        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![sr11_saved(b(), 1, 5, 7, Direction::West)]),
            "the destination holds the live position, and no other row exists"
        );
        assert!(
            w.players
                .rows()
                .iter()
                .all(|p| p.identity != a() && p.identity != b()),
            "no player row at the source, none re-keyed to the destination"
        );
        assert!(
            w.chars.rows().iter().all(|c| c.entity_id != LPW42_ENTITY),
            "the source's character is deleted"
        );
        assert!(
            w.intents.rows().iter().all(|i| i.entity_id != LPW42_ENTITY),
            "the source's move_intent is deleted"
        );
        assert_eq!(
            lpw42_bystander_rows(&w),
            bystander_before,
            "the bystander's presence is untouched"
        );
    }

    /// A source in the game that also holds a stale `last_position` row: none is left at
    /// the source, and the destination's row is the live position, not the stale one.
    ///
    /// kills: the stale row re-keyed instead of the live position saved; the stale row
    /// left at the source.
    #[test]
    fn a_live_character_moves_its_live_position_over_a_stale_saved_one_lpw42_4() {
        let fx = fixture();
        let (w, saved) = lpw42_world(&fx);
        lpw42_live(&w, a());
        saved.seed(&sr11_saved(a(), 2, 9, 9, Direction::North));

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, a(), b())
        });

        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![sr11_saved(b(), 1, 5, 7, Direction::West)]),
            "one row, at the destination, holding the live position"
        );
        assert!(
            w.players.rows().iter().all(|p| p.identity != a()),
            "no player row at the source"
        );
    }

    /// A source not in the game with a saved position: the row is re-keyed to the
    /// destination, zone, tile and facing unchanged; no `player`, `character` or
    /// `move_intent` row is written or deleted; another owner's saved row stays.
    ///
    /// kills: `move_position` a no-op; the saved row copied but left at the source; a field
    /// of the row changed; a presence write on the saved-position path.
    #[test]
    fn a_saved_position_is_rekeyed_to_the_destination_lpw42_1() {
        let fx = fixture();
        let (w, saved) = lpw42_world(&fx);
        w.bystander(0);
        let other = sr11_saved(lpw42_c(), 0, 2, 1, Direction::North);
        saved.seed(&other);
        saved.seed(&sr11_saved(a(), 1, 3, 4, Direction::East));
        let presence_before = lpw42_presence(&w);
        fx.reset_writes();

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, a(), b())
        });

        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![sr11_saved(b(), 1, 3, 4, Direction::East), other]),
            "the source's row is at the destination unchanged; the other owner's row stays"
        );
        assert_eq!(
            lpw42_presence(&w),
            presence_before,
            "presence rows as they were"
        );
        for table in ["player", "character", "move_intent"] {
            assert_eq!(fx.writes_to(table), 0, "{table} took a write call");
        }
    }

    /// A source with neither a `player` row nor a saved position: no write to any of the
    /// four tables. The control moves a third identity's saved row in the same fixture, so
    /// the silence is the empty source's, not a no-op move.
    ///
    /// kills: a write (an empty insert, a delete) on the empty path; another owner's row
    /// moved for an empty source.
    #[test]
    fn a_source_with_no_position_writes_nothing_lpw42_1() {
        let fx = fixture();
        let (w, saved) = lpw42_world(&fx);
        w.bystander(0);
        let other = sr11_saved(lpw42_c(), 0, 2, 1, Direction::North);
        saved.seed(&other);
        let presence_before = lpw42_presence(&w);
        fx.reset_writes();

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, a(), b())
        });

        for table in ["player", "character", "move_intent", "last_position"] {
            assert_eq!(fx.writes_to(table), 0, "{table} took a write call");
        }
        assert_eq!(
            lpw42_presence(&w),
            presence_before,
            "presence rows as they were"
        );
        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![other]),
            "the other owner's saved row stays where it is"
        );

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, lpw42_c(), b())
        });
        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![sr11_saved(b(), 0, 2, 1, Direction::North)]),
            "control: a source that holds a saved row is moved"
        );
    }

    /// `join_game` as a caller that holds a `world_move` row answers the moved refusal and
    /// writes no presence, starter, kit or handle row and consumes no saved position; the
    /// same caller with the row removed joins. `join` runs the reducer as the build's own
    /// admission and entitlement checks admit.
    #[cfg(feature = "dev_issuers")]
    fn lpw42_join_refused_while_moved(join: impl Fn(&Fixture, Identity) -> Result<(), String>) {
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        let moves = lpw42_moves(&fx);
        let inventory =
            fx.table::<crate::schema::Inventory>("inventory", "lpw42_rows", |r| r.owner_identity);
        let handles = fx.table::<PlayerHandle>("player_handle", "lpw42_rows", |r| r.owner_identity);
        saved.seed(&sr11_saved(a(), 1, 2, 4, Direction::West));
        moves.seed(&WorldMove {
            identity: a(),
            moved_at_ms: T0 - 1,
        });
        let snapshot = || {
            vec![
                lpw42_enc(w.players.rows()),
                lpw42_enc(w.chars.rows()),
                lpw42_enc(w.intents.rows()),
                lpw42_enc(w.monsters.rows()),
                lpw42_enc(w.pubs.rows()),
                lpw42_enc(inventory.rows()),
                lpw42_enc(handles.rows()),
                lpw42_enc(saved.rows()),
                lpw42_enc(moves.rows()),
            ]
        };
        let before = snapshot();
        fx.reset_writes();

        assert_eq!(
            join(&fx, a()),
            Err(REJECT_CHARACTER_MOVED.to_string()),
            "a moved caller is refused the join"
        );
        assert_eq!(snapshot(), before, "every table as it was");
        for table in [
            "player",
            "character",
            "move_intent",
            "monster",
            "monster_pub",
            "inventory",
            "player_handle",
            "last_position",
            "world_move",
        ] {
            assert_eq!(fx.writes_to(table), 0, "{table} took a write call");
        }

        assert_eq!(
            moves.remove(a()),
            1,
            "the caller's world_move row is removed"
        );
        assert_eq!(join(&fx, a()), Ok(()), "control: without the row it joins");
        assert_eq!(
            w.players
                .rows()
                .iter()
                .filter(|p| p.identity == a())
                .count(),
            1,
            "control: the join wrote its player row"
        );
    }

    /// `require_not_moved` admits a sender that holds no `world_move` row and refuses the
    /// same sender once it holds one, with the moved refusal's exact text; it writes nothing.
    ///
    /// kills: a check that always refuses; one that never refuses; one that writes.
    #[test]
    fn require_not_moved_admits_a_sender_with_no_row_lpw42_1() {
        assert_eq!(
            REJECT_CHARACTER_MOVED,
            "this character is playing on another client; sign in again to play here"
        );
        let fx = fixture();
        let moves = lpw42_moves(&fx);
        let check = |who: Identity| {
            fx.run_as_at(who, at(T0), |ctx| {
                crate::account_checks::require_not_moved(ctx, "join_game")
            })
        };
        assert_eq!(check(a()), Ok(()), "no row: admitted");
        moves.seed(&WorldMove {
            identity: a(),
            moved_at_ms: T0 - 1,
        });
        assert_eq!(
            check(a()),
            Err(REJECT_CHARACTER_MOVED.to_string()),
            "control: the sender's own row refuses it"
        );
        assert_eq!(fx.writes_to("world_move"), 0, "the check writes nothing");
    }

    /// `require_not_moved` admits a sender when only another identity holds a `world_move`
    /// row, and refuses that other identity.
    ///
    /// kills: a check that reads any row of the table (a scan, the first row) instead of
    /// the sender's own.
    #[test]
    fn require_not_moved_ignores_another_identitys_row_lpw42_1() {
        let fx = fixture();
        let moves = lpw42_moves(&fx);
        moves.seed(&WorldMove {
            identity: b(),
            moved_at_ms: T0 - 1,
        });
        let check = |who: Identity| {
            fx.run_as_at(who, at(T0), |ctx| {
                crate::account_checks::require_not_moved(ctx, "join_game")
            })
        };
        assert_eq!(
            check(a()),
            Ok(()),
            "another identity's row does not refuse the sender"
        );
        assert_eq!(
            check(b()),
            Err(REJECT_CHARACTER_MOVED.to_string()),
            "control: the row's own identity is refused"
        );
    }

    // --- A pending relocation, applied by the zone's next tick ---------------

    /// The request a whiteout stores: zone 0 tile (8, 3).
    fn wo_request() -> Option<crate::schema::Relocation> {
        Some(crate::schema::Relocation {
            zone_id: 0,
            tile_x: 8,
            tile_y: 3,
        })
    }

    /// The stored `move_intent` row of `entity_id`.
    fn wo_intent_row(w: &World<'_>, entity_id: u64) -> MoveIntent {
        w.intents
            .rows()
            .into_iter()
            .find(|i| i.entity_id == entity_id)
            .expect("move_intent row")
    }

    /// `entity_id`'s character as `(zone, x, y, facing, action)`.
    fn wo_stands(w: &World<'_>, entity_id: u64) -> (u32, i32, i32, Direction, ActionState) {
        let c = w.character(entity_id);
        (c.zone_id, c.tile_x, c.tile_y, c.facing, c.action)
    }

    /// `entity_id`'s `character` and `move_intent` rows, encoded.
    fn wo_rows_of(w: &World<'_>, entity_id: u64) -> (Vec<u8>, Vec<u8>) {
        (
            to_vec(&w.character(entity_id)).unwrap(),
            to_vec(&wo_intent_row(w, entity_id)).unwrap(),
        )
    }

    /// Every table of the world but `character` and `move_intent`, encoded.
    fn wo_rest(w: &World<'_>) -> Vec<Vec<u8>> {
        vec![
            to_vec(&w.players.rows()).unwrap(),
            to_vec(&w.battles.rows()).unwrap(),
            to_vec(&w.monsters.rows()).unwrap(),
            to_vec(&w.pubs.rows()).unwrap(),
            to_vec(&w.offers.rows()).unwrap(),
            to_vec(&w.ticks.rows()).unwrap(),
        ]
    }

    /// A standing character whose intent row holds a pending relocation is put on the
    /// request's tile by its zone's next tick: Idle, facing kept, both queues empty, the
    /// accepted seq published, the allowance 0 and the request cleared, in one `character`
    /// write and one `move_intent` write. A bystander of the zone is left byte-equal, and a
    /// later tick writes nothing.
    ///
    /// kills: the request read only after the empty-queue branch (a standing character is
    /// never relocated); the request left set (relocated again every tick); the action left as
    /// it was; every character of the zone relocated; the facing reset.
    #[test]
    fn nh_a_pending_relocation_puts_a_standing_character_on_its_tile_idle_wr261204k_1() {
        let fx = fixture();
        let w = world(&fx);
        w.ticks.seed(&sr10_row(1, 0));
        w.bystander(0);
        w.join(
            a(),
            1,
            Character {
                tile_x: 2,
                tile_y: 1,
                facing: Direction::East,
                acked_seq: 9,
                ..character(1, vec![], ActionState::Walking)
            },
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent(1, vec![], 9)
        });
        let bystander_before = wo_rows_of(&w, BYSTANDER);
        let rest_before = wo_rest(&w);

        Walk::tick(&fx, T0 + 100);
        assert_eq!(
            tick_writes(&fx),
            (1, 1),
            "one character write and one move_intent write"
        );
        assert_eq!(
            wo_stands(&w, 1),
            (0, 8, 3, Direction::East, ActionState::Idle),
            "the character stands Idle on zone 0 (8, 3), still facing East"
        );
        assert_eq!(w.published(1), (vec![], 9), "the published pair is ([], 9)");
        assert_eq!(
            w.intent_full(1),
            (vec![], 9, 0),
            "the intent row is ([], 9) with allowance 0"
        );
        assert_eq!(
            wo_intent_row(&w, 1).pending_relocation,
            None,
            "the request is cleared"
        );
        assert_eq!(
            wo_rows_of(&w, BYSTANDER),
            bystander_before,
            "the bystander's character and intent rows are byte-equal"
        );
        assert!(
            wo_rest(&w) == rest_before,
            "every other table is byte-equal (zone 0 keeps its one schedule row)"
        );

        Walk::tick(&fx, T0 + 200);
        assert_eq!(tick_writes(&fx), (0, 0), "a later tick writes nothing");
        assert_eq!(
            wo_stands(&w, 1),
            (0, 8, 3, Direction::East, ActionState::Idle),
            "the character stays on the heal tile"
        );
    }

    /// A pending relocation is applied ahead of a battler's kept queue: the tick puts the
    /// character on the request's tile with no step taken from either tile, empties both
    /// queues, sets the allowance to 0, clears the request and publishes the seq unchanged,
    /// in one `character` write and one `move_intent` write. The battle row is untouched and
    /// the next tick writes nothing.
    ///
    /// kills: the kept step drained first (the relocation overtaken); a step drained from the
    /// destination in the same tick; the queue or the allowance kept; the ack rewound or bumped.
    #[test]
    fn nh_a_pending_relocation_is_applied_ahead_of_a_kept_queue_and_clears_it_wr261204k_1() {
        for x in 1..=3 {
            assert!(
                zone0_plain(game_core::TilePos { x, y: 1 }),
                "PRECONDITION: ({x}, 1) is plain floor"
            );
        }
        for (x, y) in [(7, 3), (8, 3)] {
            assert!(
                zone0_plain(game_core::TilePos { x, y }),
                "PRECONDITION: ({x}, {y}) is plain floor, so a step west of the heal tile moves"
            );
        }
        let west = MoveInput::Step(Direction::West);
        let fx = fixture();
        let w = world(&fx);
        w.ticks.seed(&sr10_row(1, 0));
        w.join(
            a(),
            1,
            Character {
                tile_x: 3,
                tile_y: 1,
                acked_seq: 5,
                ..character(1, vec![west, west], ActionState::Idle)
            },
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent_allowing(1, vec![west, west], 5, 1)
        });
        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let rest_before = wo_rest(&w);

        Walk::tick(&fx, T0 + 100);
        assert_eq!(
            tick_writes(&fx),
            (1, 1),
            "one character write and one move_intent write"
        );
        assert_eq!(
            wo_stands(&w, 1),
            (0, 8, 3, Direction::South, ActionState::Idle),
            "the character stands Idle exactly on zone 0 (8, 3), facing kept"
        );
        assert_eq!(w.published(1), (vec![], 5), "the published pair is ([], 5)");
        assert_eq!(
            w.intent_full(1),
            (vec![], 5, 0),
            "the intent row is ([], 5) with allowance 0"
        );
        assert_eq!(
            wo_intent_row(&w, 1).pending_relocation,
            None,
            "the request is cleared"
        );
        assert!(
            wo_rest(&w) == rest_before,
            "the battle row and every other table are byte-equal"
        );

        Walk::tick(&fx, T0 + 200);
        assert_eq!(tick_writes(&fx), (0, 0), "a later tick writes nothing");
        assert_eq!(
            wo_stands(&w, 1),
            (0, 8, 3, Direction::South, ActionState::Idle),
            "the character stays on the heal tile"
        );
    }

    /// A pending relocation into another zone moves the character row there and arms that
    /// zone's tick: zone 0 holds exactly one schedule row afterwards, whether it held none or
    /// one before (the one it held is kept).
    ///
    /// kills: the tile written without the zone; the destination zone left unarmed (the
    /// character never ticks again); a second schedule row for an armed zone.
    #[test]
    fn nh_a_pending_relocation_into_another_zone_moves_the_row_and_arms_that_zones_tick_wr261204k_1(
    ) {
        let zone1 = crate::content_cache::cached_zone_tile_map(1).expect("zone 1 map");
        let start = game_core::TilePos { x: 2, y: 1 };
        assert!(
            zone1.is_walkable(start) && zone1.warp_at(start).is_none(),
            "PRECONDITION: zone 1 (2, 1) is walkable and no warp"
        );
        for armed_before in [false, true] {
            let fx = fixture();
            let w = world(&fx);
            w.ticks.seed(&sr10_row(7, 1));
            if armed_before {
                w.ticks.seed(&sr10_row(8, 0));
            }
            w.join(
                a(),
                1,
                Character {
                    zone_id: 1,
                    tile_x: start.x,
                    tile_y: start.y,
                    acked_seq: 4,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(MoveIntent {
                pending_relocation: wo_request(),
                ..intent(1, vec![], 4)
            });

            sr10_tick(&fx, 1, 7, T0 + 100);
            assert_eq!(
                tick_writes(&fx),
                (1, 1),
                "zone 0 armed before: {armed_before}: one write each"
            );
            assert_eq!(
                wo_stands(&w, 1),
                (0, 8, 3, Direction::South, ActionState::Idle),
                "zone 0 armed before: {armed_before}: the character is in zone 0 on (8, 3)"
            );
            assert_eq!(w.published(1), (vec![], 4), "armed before: {armed_before}");
            assert_eq!(
                w.intent_full(1),
                (vec![], 4, 0),
                "armed before: {armed_before}"
            );
            assert_eq!(
                wo_intent_row(&w, 1).pending_relocation,
                None,
                "armed before: {armed_before}: the request is cleared"
            );
            let zone0: Vec<u64> = w
                .ticks
                .rows()
                .iter()
                .filter(|t| t.zone_id == 0)
                .map(|t| t.id)
                .collect();
            assert_eq!(
                zone0.len(),
                1,
                "zone 0 armed before: {armed_before}: zone 0 holds exactly one schedule row"
            );
            if armed_before {
                assert_eq!(zone0, vec![8], "the row zone 0 held is the one it keeps");
            }
        }
    }

    /// Each intake reducer accepted between the request and the tick keeps the request on
    /// the intent row; the tick then relocates, empties both queues and publishes the
    /// accepted seq.
    ///
    /// kills: an intake reducer that rebuilds the row without the request; a tick that keeps
    /// the accepted input queued (or drains it) after the relocation.
    #[test]
    fn nh_an_input_accepted_before_the_tick_keeps_the_pending_relocation_wr261204k_1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let west = MoveInput::Step(Direction::West);
        for label in ["enqueue_move", "set_move", "clear_queue"] {
            let fx = fixture();
            let w = world(&fx);
            w.ticks.seed(&sr10_row(1, 0));
            w.join(
                a(),
                1,
                Character {
                    tile_x: 2,
                    tile_y: 1,
                    acked_seq: 3,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(MoveIntent {
                pending_relocation: wo_request(),
                ..intent(1, vec![], 3)
            });
            let (got, queued) = match label {
                "enqueue_move" => (
                    fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, west, 4)),
                    vec![west],
                ),
                "set_move" => (
                    fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, west, 4)),
                    vec![west],
                ),
                _ => (fx.run_as_at(a(), at(T0), |ctx| clear_queue(ctx, 4)), vec![]),
            };
            assert_eq!(got, Ok(()), "{label} is accepted");
            let row = wo_intent_row(&w, 1);
            assert_eq!(
                (row.queue, row.last_input_seq, row.pending_relocation),
                (
                    queued,
                    4,
                    Some(crate::schema::Relocation {
                        zone_id: 0,
                        tile_x: 8,
                        tile_y: 3,
                    })
                ),
                "{label}: the intent row holds the input, seq 4 and the request"
            );

            Walk::tick(&fx, T0 + 100);
            assert_eq!(
                wo_stands(&w, 1),
                (0, 8, 3, Direction::South, ActionState::Idle),
                "{label}: the character stands Idle on zone 0 (8, 3)"
            );
            assert_eq!(
                w.published(1),
                (vec![], 4),
                "{label}: the accepted seq is published with an empty queue"
            );
            assert_eq!(
                w.intent_full(1),
                (vec![], 4, 0),
                "{label}: the intent queue is empty"
            );
            assert_eq!(
                wo_intent_row(&w, 1).pending_relocation,
                None,
                "{label}: the request is cleared"
            );
        }
    }

    /// A relocated character's next step is taken from the request's tile: a `Step(West)`
    /// accepted after the relocating tick puts it on (7, 3) of zone 0.
    ///
    /// kills: a relocation that leaves the row in a state the next step is computed from the
    /// tile the character stood on before.
    #[test]
    fn nh_a_relocated_character_walks_on_from_its_tile_wr261204k_1() {
        assert!(
            zone0_plain(game_core::TilePos { x: 7, y: 3 }),
            "PRECONDITION: zone 0 (7, 3), west of the heal tile, is plain floor and no warp"
        );
        let fx = fixture();
        let w = world(&fx);
        w.ticks.seed(&sr10_row(1, 0));
        w.join(
            a(),
            1,
            Character {
                tile_x: 2,
                tile_y: 1,
                acked_seq: 3,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent(1, vec![], 3)
        });
        Walk::tick(&fx, T0 + 100);
        let c = w.character(1);
        assert_eq!(
            (c.zone_id, c.tile_x, c.tile_y),
            (0, 8, 3),
            "the relocating tick puts the character on zone 0 (8, 3)"
        );

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 150), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(Direction::West),
                4
            )),
            Ok(())
        );
        Walk::tick(&fx, T0 + 200);
        assert_eq!(
            wo_stands(&w, 1),
            (0, 7, 3, Direction::West, ActionState::Walking),
            "the step west is taken from (8, 3)"
        );
        assert_eq!(w.published(1), (vec![], 4), "the step's seq is published");
    }

    /// `save_last_position` saves a pending relocation's zone and tile with the character's
    /// own facing; a character whose intent row holds no request, and one with no intent row,
    /// are saved on their own zone, tile and facing.
    ///
    /// kills: the request ignored (the character's tile saved); the request's tile saved with
    /// a reset facing; a character without a request or without an intent row saved
    /// somewhere else.
    #[test]
    fn nh_save_last_position_saves_a_pending_relocations_tile_with_the_characters_facing_wr261204k_3(
    ) {
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        let c = Identity::from_byte_array([0xC3; 32]);
        w.join(
            a(),
            1,
            Character {
                zone_id: 1,
                tile_x: 3,
                tile_y: 4,
                facing: Direction::West,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent(1, vec![], 0)
        });
        w.join(
            b(),
            2,
            Character {
                tile_x: 2,
                tile_y: 1,
                facing: Direction::North,
                ..character(2, vec![], ActionState::Idle)
            },
        );
        w.chars.seed(&Character {
            zone_id: 1,
            tile_x: 6,
            tile_y: 2,
            facing: Direction::East,
            ..character(3, vec![], ActionState::Idle)
        });
        for (who, entity_id) in [(a(), 1u64), (b(), 2), (c, 3)] {
            fx.run_as_at(who, at(T0), |ctx| {
                crate::movement::save_last_position(ctx, who, entity_id);
            });
        }
        let row_of = |who: Identity| {
            to_vec(
                &saved
                    .rows()
                    .into_iter()
                    .find(|r| r.owner_identity == who)
                    .expect("a saved row"),
            )
            .unwrap()
        };
        assert_eq!(saved.rows().len(), 3, "one saved row per owner");
        assert_eq!(
            row_of(a()),
            to_vec(&sr11_saved(a(), 0, 8, 3, Direction::West)).unwrap(),
            "A is saved on the request's zone 0 (8, 3), facing West"
        );
        assert_eq!(
            row_of(b()),
            to_vec(&sr11_saved(b(), 0, 2, 1, Direction::North)).unwrap(),
            "B, with no request, is saved where it stands"
        );
        assert_eq!(
            row_of(c),
            to_vec(&sr11_saved(c, 1, 6, 2, Direction::East)).unwrap(),
            "a character with no intent row is saved where it stands"
        );
    }

    /// A player who leaves with a pending relocation joins again on the request's tile: the
    /// disconnect's save, then the deletion of its `character`, `move_intent` and `player`
    /// rows, then `join_game` puts the character on zone 0 (8, 3) with its facing, Idle, and
    /// consumes the saved row.
    ///
    /// kills: the request lost with the intent row (the player back where it stood, far from
    /// the healer); the destination not resumable by `join_game`.
    #[test]
    fn nh_a_player_who_left_with_a_pending_relocation_joins_on_its_tile_wr261204k_3() {
        let fx = fixture();
        let (w, saved) = sr11_world(&fx);
        w.join(
            a(),
            1,
            Character {
                tile_x: 2,
                tile_y: 1,
                facing: Direction::North,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent(1, vec![], 0)
        });
        fx.run_as_at(a(), at(T0), |ctx| {
            crate::movement::save_last_position(ctx, a(), 1);
        });
        assert_eq!(w.chars.remove(1), 1, "the character row is removed");
        assert_eq!(w.intents.remove(1), 1, "the move_intent row is removed");
        assert_eq!(w.players.remove(a()), 1, "the player row is removed");

        assert_eq!(sr11_join(&fx, a()), Ok(()));
        assert_eq!(
            sr11_stands(&w, a()),
            (0, 8, 3, Direction::North, ActionState::Idle),
            "the character joins Idle on zone 0 (8, 3), facing North"
        );
        assert!(saved.rows().is_empty(), "the saved row is consumed");
    }

    /// An account move of a source in the game whose intent row holds a pending relocation
    /// saves, under the destination, the request's zone and tile with the character's facing,
    /// and leaves the source no `player`, `character` or `move_intent` row.
    ///
    /// kills: the account move saves the character's own tile and drops the pending
    /// relocation; the request's tile saved with a reset facing; the request's tile saved
    /// under the source identity.
    #[test]
    fn nh_an_account_move_carries_a_pending_relocations_tile_to_the_destination_wr261204k_3() {
        let fx = fixture();
        let (w, saved) = lpw42_world(&fx);
        lpw42_live(&w, a());
        let requested = MoveIntent {
            pending_relocation: wo_request(),
            ..intent(LPW42_ENTITY, vec![MoveInput::Step(Direction::North)], 6)
        };
        let requested_bytes = to_vec(&requested).unwrap();
        w.set_intent(requested);
        let live = w.character(LPW42_ENTITY);
        assert_eq!(
            (live.zone_id, live.tile_x, live.tile_y, live.facing),
            (1, 5, 7, Direction::West),
            "PRECONDITION: A stands in zone 1 on (5, 7) facing West"
        );
        assert_ne!(
            (live.zone_id, live.tile_x, live.tile_y),
            (0, 8, 3),
            "PRECONDITION: the live zone and tile are not the request's"
        );
        assert_eq!(
            to_vec(&wo_intent_row(&w, LPW42_ENTITY)).unwrap(),
            requested_bytes,
            "PRECONDITION: A's intent row holds the request to zone 0 (8, 3)"
        );

        fx.run_as_at(b(), at(T0), |ctx| {
            crate::movement::move_position(ctx, a(), b())
        });

        assert_eq!(
            lpw42_enc(saved.rows()),
            lpw42_enc(vec![sr11_saved(b(), 0, 8, 3, Direction::West)]),
            "one row, at the destination, holding the request's zone 0 (8, 3) facing West"
        );
        assert!(
            w.players
                .rows()
                .iter()
                .all(|p| p.identity != a() && p.identity != b()),
            "no player row at the source, none re-keyed to the destination"
        );
        assert!(
            w.chars.rows().iter().all(|c| c.entity_id != LPW42_ENTITY),
            "the source's character is deleted"
        );
        assert!(
            w.intents.rows().iter().all(|i| i.entity_id != LPW42_ENTITY),
            "the source's move_intent is deleted"
        );
    }

    // --- character.written_at_ms: every writer stamps its transaction's time ---

    /// The time of the transaction under test: equal to no seeded field.
    const P1_T: i64 = T0 + 123_457;
    /// The stamp every pre-existing row is seeded with.
    const P1_SENTINEL: i64 = 11;
    /// The `move_started_at_ms` seeded on rows whose writer leaves it alone.
    const P1_STARTED: i64 = 5;

    /// One `movement_tick` of `zone` through schedule row 1 at `now`; the schedule row names
    /// another instant, so only the transaction's own timestamp reads `now`.
    fn p1_tick(fx: &Fixture, zone: u32, now: i64) {
        let module = Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY);
        let sched = MovementTickSchedule {
            id: 1,
            zone_id: zone,
            scheduled_at: ScheduleAt::Time(at(now - 7_919)),
        };
        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(module, at(now), |ctx| movement_tick(ctx, sched)),
            Ok(())
        );
    }

    /// `ch` stamped with the sentinel and a `move_started_at_ms` of [`P1_STARTED`].
    fn p1_seeded(ch: Character) -> Character {
        Character {
            move_started_at_ms: P1_STARTED,
            written_at_ms: P1_SENTINEL,
            ..ch
        }
    }

    /// A joined idle player in `zone_id` whose published pair is current, stamped with the
    /// sentinel: no tick writes its row.
    fn p1_bystander(w: &World<'_>, zone_id: u32) {
        w.join(
            bystander(),
            BYSTANDER,
            p1_seeded(Character {
                zone_id,
                ..character(BYSTANDER, vec![], ActionState::Idle)
            }),
        );
    }

    /// A player's drained step stamps its row with the tick's time.
    #[test]
    fn nh_a_drained_step_stamps_the_tick_time_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, p1_seeded(walk.character(vec![], 0)));
        w.set_intent(intent(1, vec![walk.step()], 3));
        let before = state_of(&w.character(1)).pos;
        p1_tick(&fx, 0, P1_T);
        assert_eq!(tick_writes(&fx), (1, 1), "PRECONDITION: the step drained");
        assert_ne!(
            state_of(&w.character(1)).pos,
            before,
            "PRECONDITION: the step moved"
        );
        assert_eq!(w.character(1).written_at_ms, P1_T);
    }

    /// A standing write (Walking settled to Idle; a seq-only publish) stamps the tick's time,
    /// which is not the row's `move_started_at_ms`.
    #[test]
    fn nh_a_standing_write_stamps_the_tick_time_wr261204p_1() {
        for (label, action, intent_seq) in [
            ("Walking settles to Idle", ActionState::Walking, 4),
            ("a seq-only publish", ActionState::Idle, 5),
        ] {
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                p1_seeded(Character {
                    acked_seq: 4,
                    ..character(1, vec![], action)
                }),
            );
            w.set_intent(intent(1, vec![], intent_seq));
            p1_tick(&fx, 0, P1_T);
            assert_eq!(tick_writes(&fx), (1, 0), "PRECONDITION {label}: one write");
            let ch = w.character(1);
            assert_eq!(
                (ch.written_at_ms, ch.move_started_at_ms),
                (P1_T, P1_STARTED),
                "{label}: stamped with the tick time, move start kept"
            );
        }
    }

    /// A character with no intent row normalised to Idle is stamped with the tick's time.
    #[test]
    fn nh_an_intent_less_character_normalised_to_idle_stamps_the_tick_time_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        p1_bystander(&w, 0);
        w.chars
            .seed(&p1_seeded(character(3, vec![], ActionState::Walking)));
        p1_tick(&fx, 0, P1_T);
        let ch = w.character(3);
        assert_eq!(ch.action, ActionState::Idle, "PRECONDITION: normalised");
        assert_eq!(
            (ch.written_at_ms, ch.move_started_at_ms),
            (P1_T, P1_STARTED)
        );
    }

    /// An NPC's wander step stamps its row with the tick's time.
    #[test]
    fn nh_an_npc_wander_step_stamps_the_tick_time_wr261204p_1() {
        let (home, _) = qf5_homes();
        let now = sr10_stepping_now(901, home);
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(901, home));
        q.w.chars.seed(&p1_seeded(Character {
            facing: Direction::East,
            ..qf5_char(901, home)
        }));
        p1_bystander(&q.w, QF5_ZONE);
        p1_tick(&fx, QF5_ZONE, now);
        let ch = q.w.character(901);
        assert_eq!(
            qf5_pos(&ch),
            qf5_expected(home, Direction::East, 901, home, now),
            "PRECONDITION: the NPC stepped as the cadence rule says"
        );
        assert_ne!((ch.tile_x, ch.tile_y), (home.x, home.y), "PRECONDITION");
        assert_eq!(ch.written_at_ms, now);
    }

    /// The empty tick that sends an NPC home stamps the row it writes with the tick's time; an
    /// NPC already home is not written and keeps its stamp.
    #[test]
    fn nh_an_npc_sent_home_by_the_empty_tick_stamps_the_tick_time_wr261204p_1() {
        let (home, _) = qf5_homes();
        let east = game_core::TilePos {
            x: home.x + 1,
            y: home.y,
        };
        let fx = fixture();
        let q = qf5_world(&fx);
        q.npcs.seed(&qf5_npc_row(901, home));
        q.npcs.seed(&qf5_npc_row(902, home));
        q.w.chars.seed(&p1_seeded(qf5_char(901, home)));
        q.w.chars.seed(&p1_seeded(Character {
            action: ActionState::Walking,
            ..qf5_char(902, east)
        }));
        q.w.ticks.seed(&sr10_row(1, QF5_ZONE));
        p1_tick(&fx, QF5_ZONE, P1_T);
        assert_eq!(fx.writes_to("character"), 1, "PRECONDITION: one NPC reset");
        let sent = q.w.character(902);
        assert_eq!(
            (sent.tile_x, sent.tile_y, sent.action),
            (home.x, home.y, ActionState::Idle),
            "PRECONDITION: sent home"
        );
        assert_eq!(
            (sent.written_at_ms, sent.move_started_at_ms),
            (P1_T, P1_STARTED)
        );
        assert_eq!(
            q.w.character(901).written_at_ms,
            P1_SENTINEL,
            "the NPC already home keeps its stamp"
        );
    }

    /// A step through a warp arrives with the tick's time stamped.
    #[test]
    fn nh_a_warp_arrival_stamps_the_tick_time_wr261204p_1() {
        let (zone, warp, start, dir) = sr10_warp();
        let fx = fixture();
        let w = world(&fx);
        w.join(
            a(),
            1,
            p1_seeded(Character {
                zone_id: zone,
                tile_x: start.x,
                tile_y: start.y,
                ..character(1, vec![], ActionState::Idle)
            }),
        );
        w.set_intent(intent(1, vec![MoveInput::Step(dir)], 2));
        p1_tick(&fx, zone, P1_T);
        let ch = w.character(1);
        assert_eq!(
            (ch.zone_id, ch.tile_x, ch.tile_y),
            (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
            "PRECONDITION: the player warped"
        );
        assert_eq!(ch.written_at_ms, P1_T);
    }

    /// A requested relocation arrives with the tick's time stamped; the row's
    /// `move_started_at_ms` is left as it was.
    #[test]
    fn nh_a_relocation_arrival_stamps_the_tick_time_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        w.join(
            a(),
            1,
            p1_seeded(Character {
                tile_x: 2,
                tile_y: 1,
                acked_seq: 9,
                ..character(1, vec![], ActionState::Walking)
            }),
        );
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..intent(1, vec![], 9)
        });
        p1_tick(&fx, 0, P1_T);
        let ch = w.character(1);
        assert_eq!(
            (ch.zone_id, ch.tile_x, ch.tile_y),
            (0, 8, 3),
            "PRECONDITION: relocated"
        );
        assert_eq!(
            (ch.written_at_ms, ch.move_started_at_ms),
            (P1_T, P1_STARTED)
        );
    }

    /// `join_game` inserts the character stamped with the join's time; a later join stamps
    /// its own row with its own time and leaves the first row's stamp alone.
    #[test]
    fn nh_join_game_stamps_the_inserted_character_with_the_join_time_wr261204p_1() {
        let fx = fixture();
        let (w, _saved) = sr11_world(&fx);
        let later = P1_T + 1_000;
        let stamp_of = |who: Identity| {
            let p = w
                .players
                .rows()
                .into_iter()
                .find(|p| p.identity == who)
                .expect("a player row");
            w.character(p.entity_id).written_at_ms
        };
        assert_eq!(
            fx.run_as_at(a(), at(P1_T), |ctx| crate::movement::join_game(
                ctx,
                "Ada".to_string()
            )),
            Ok(())
        );
        assert_eq!(stamp_of(a()), P1_T, "the first join");
        assert_eq!(
            fx.run_as_at(b(), at(later), |ctx| crate::movement::join_game(
                ctx,
                "Bea".to_string()
            )),
            Ok(())
        );
        assert_eq!(
            (stamp_of(a()), stamp_of(b())),
            (P1_T, later),
            "each join stamps its own row"
        );
    }

    /// A character the tick does not write keeps its stamp while a neighbour in the same tick
    /// is stamped.
    #[test]
    fn nh_an_unwritten_neighbour_keeps_its_stamp_through_a_writing_tick_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, p1_seeded(walk.character(vec![], 0)));
        w.set_intent(intent(1, vec![walk.step()], 3));
        p1_bystander(&w, 0);
        p1_tick(&fx, 0, P1_T);
        assert_eq!(
            tick_writes(&fx),
            (1, 1),
            "PRECONDITION: only the mover is written"
        );
        assert_eq!(
            (
                w.character(1).written_at_ms,
                w.character(BYSTANDER).written_at_ms
            ),
            (P1_T, P1_SENTINEL)
        );
    }

    /// A tick that writes no character row leaves every stamp as the last write set it.
    #[test]
    fn nh_a_tick_that_writes_no_row_leaves_the_stamp_wr261204p_1() {
        let fx = fixture();
        let w = world(&fx);
        w.join(
            a(),
            1,
            p1_seeded(Character {
                acked_seq: 4,
                ..character(1, vec![], ActionState::Walking)
            }),
        );
        w.set_intent(intent(1, vec![], 4));
        p1_tick(&fx, 0, P1_T);
        assert_eq!(tick_writes(&fx), (1, 0), "PRECONDITION: the settle writes");
        assert_eq!(w.character(1).written_at_ms, P1_T, "the settle stamps");
        p1_tick(&fx, 0, P1_T + 200);
        assert_eq!(tick_writes(&fx), (0, 0), "PRECONDITION: nothing to write");
        assert_eq!(w.character(1).written_at_ms, P1_T, "the silent tick");
    }

    // --- wr261204-w: the held direction ----------------------------------------

    /// The module's identity: the scheduler's, and the battle starts'.
    fn w_module() -> Identity {
        Identity::from_byte_array(DEFAULT_DATABASE_IDENTITY)
    }

    /// `entity_id`'s private `(held, held_until_ms)`.
    fn w_held(w: &World<'_>, entity_id: u64) -> (Option<Direction>, i64) {
        let row = wo_intent_row(w, entity_id);
        (row.held, row.held_until_ms)
    }

    /// `(move_intent, character, player)` write calls since the last reset.
    fn w_writes(fx: &Fixture) -> (u32, u32, u32) {
        (
            fx.writes_to("move_intent"),
            fx.writes_to("character"),
            fx.writes_to("player"),
        )
    }

    /// `release_move` called by `who` at `now`.
    fn w_release(fx: &Fixture, who: Identity, now: i64) -> Result<(), String> {
        fx.run_as_at(who, at(now), crate::movement::release_move)
    }

    /// `who` (entity `entity_id`) on `start` in zone 0 with one step `dir` queued at seq 9, holding
    /// `dir` until `until` and publishing `held = true`: a press made inside its TTL.
    fn w_held_walker(
        w: &tt::World<'_>,
        who: Identity,
        entity_id: u64,
        start: game_core::TilePos,
        dir: Direction,
        until: i64,
    ) {
        walker_queued(w, who, entity_id, start, vec![MoveInput::Step(dir)], 9);
        let ch = char_row(w, entity_id);
        assert_eq!(
            w.characters.remove(entity_id),
            1,
            "entity {entity_id}'s character row is re-seeded"
        );
        w.characters.seed(&Character { held: true, ..ch });
        let row = intent_row(w, entity_id);
        assert_eq!(
            w.intents.remove(entity_id),
            1,
            "entity {entity_id}'s intent row is re-seeded"
        );
        w.intents.seed(&MoveIntent {
            held: Some(dir),
            held_until_ms: until,
            ..row
        });
    }

    /// An accepted `Face(d)` or `Step(d)` holds `d` until 2_000 ms after its accept, in the one
    /// `move_intent` write that accepts it; a later press replaces both values.
    #[test]
    fn nh_an_accepted_face_or_step_holds_its_direction_for_two_seconds_wr261204_w1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let east = MoveInput::Face(Direction::East);
        let north = MoveInput::Step(Direction::North);

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "a Face(East) accepted at T0 holds East until T0 + 2_000"
        );
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "the hold rides the one move_intent write that accepts the Face"
        );

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 700), |ctx| enqueue_move(ctx, north, 2)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::North), T0 + 2_700),
            "a later Step(North) replaces the direction and the deadline"
        );
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "the replaced hold rides the one move_intent write that accepts the Step"
        );
        assert_eq!(
            w.intent(1),
            (vec![east, north], 2),
            "the queue and the seq are accepted as before"
        );
    }

    /// With inputs applied at accept, an accepted `Face(d)` or `Step(d)` holds `d` until 2_000 ms
    /// after its accept, in the one `move_intent` write that applies it; a later press replaces
    /// both values.
    #[test]
    fn nh_an_accepted_face_or_step_holds_its_direction_for_two_seconds_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let east = MoveInput::Face(Direction::East);
        let north = MoveInput::Step(Direction::North);

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "a Face(East) accepted at T0 holds East until T0 + 2_000"
        );
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "the hold rides the one move_intent write that applies the Face"
        );

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 700), |ctx| enqueue_move(ctx, north, 2)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::North), T0 + 2_700),
            "a later Step(North) replaces the direction and the deadline"
        );
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "the replaced hold rides the one move_intent write that applies the Step"
        );
        assert_eq!(w.intent(1), (vec![], 2), "applied: nothing queued");
    }

    /// `set_move` holds the direction of the `Step(d)` or `Face(d)` it accepts, like `enqueue_move`.
    #[test]
    fn nh_set_move_holds_the_direction_of_its_step_or_face_wr261204_w1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let west = MoveInput::Step(Direction::West);
        let south = MoveInput::Face(Direction::South);

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 40), |ctx| set_move(ctx, west, 1)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::West), T0 + 40 + game_core::HELD_TTL_MS),
            "set_move Step(West) holds West for HELD_TTL_MS"
        );
        assert_eq!(w_writes(&fx), (1, 0, 0), "in its one move_intent write");

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 90), |ctx| set_move(ctx, south, 2)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::South), T0 + 90 + game_core::HELD_TTL_MS),
            "set_move Face(South) replaces the hold"
        );
        assert_eq!(w.intent(1), (vec![south], 2), "set_move replaced the queue");
    }

    /// With inputs applied at accept, `set_move` holds the direction of the `Step(d)` or
    /// `Face(d)` it applies, like `enqueue_move`.
    #[test]
    fn nh_set_move_holds_the_direction_of_its_step_or_face_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        assert_spawn_wall_north_floor_east();
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let north = MoveInput::Step(Direction::North);
        let south = MoveInput::Face(Direction::South);

        fx.reset_writes();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 40), |ctx| set_move(ctx, north, 1)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::North), T0 + 40 + game_core::HELD_TTL_MS),
            "set_move Step(North) holds North for HELD_TTL_MS"
        );
        assert_eq!(w_writes(&fx), (1, 0, 0), "in its one move_intent write");

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 90), |ctx| set_move(ctx, south, 2)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::South), T0 + 90 + game_core::HELD_TTL_MS),
            "set_move Face(South) replaces the hold"
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.queue, r.last_input_seq, r.facing),
            (vec![], 2, Direction::South),
            "applied: nothing queued"
        );
    }

    /// A `Jump` accepted by either reducer leaves the held direction and its deadline as the last
    /// press set them.
    #[test]
    fn nh_a_jump_leaves_the_held_direction_and_its_deadline_alone_wr261204_w1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        let held = (Some(Direction::East), T0 + 2_000);
        assert_eq!(w_held(&w, 1), held, "PRECONDITION: the Face holds East");

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 600), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                2
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            held,
            "an enqueued Jump neither clears nor refreshes the hold"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 900), |ctx| set_move(ctx, MoveInput::Jump, 3)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            held,
            "a set_move Jump neither clears nor refreshes the hold"
        );
        assert_eq!(
            w.intent(1),
            (vec![MoveInput::Jump], 3),
            "the Jump was accepted"
        );
    }

    /// With inputs applied at accept, a `Jump` applied by either reducer leaves the held
    /// direction and its deadline as the last press set them.
    #[test]
    fn nh_a_jump_leaves_the_held_direction_and_its_deadline_alone_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        for x in 2..=3 {
            assert!(
                zone0_plain(game_core::TilePos { x, y: 1 }),
                "PRECONDITION: ({x},1) east of spawn is plain floor"
            );
        }
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        let held = (Some(Direction::East), T0 + 2_000);
        assert_eq!(w_held(&w, 1), held, "PRECONDITION: the Face holds East");

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 600), |ctx| enqueue_move(
                ctx,
                MoveInput::Jump,
                2
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            held,
            "an enqueued Jump neither clears nor refreshes the hold"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 900), |ctx| set_move(ctx, MoveInput::Jump, 3)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            held,
            "a set_move Jump neither clears nor refreshes the hold"
        );
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.queue, r.last_input_seq, r.prev_kind),
            (vec![], 3, Some(game_core::MoveKind::Jump)),
            "the Jump was applied"
        );
    }

    /// A refused move call (a stale seq, a battle with no allowance left, a full queue) leaves the
    /// held direction and every row as they were.
    #[test]
    fn nh_a_refused_move_call_leaves_the_held_direction_as_it_was_wr261204_w1() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let north = MoveInput::Step(Direction::North);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                5
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: the Face holds East"
        );

        let before = w.whole();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 300), |ctx| enqueue_move(ctx, north, 5)),
            Err("stale seq".to_string())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 300), |ctx| set_move(ctx, north, 4)),
            Err("stale seq".to_string())
        );
        assert!(
            w.whole() == before,
            "a stale-seq refusal changes no row, the hold included"
        );

        w.battles.seed(&battle(
            1,
            a(),
            crate::WILD_IDENTITY,
            BattleOutcome::Ongoing,
        ));
        let before = w.whole();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 400), |ctx| enqueue_move(ctx, north, 6)),
            Err(REJECT_IN_BATTLE.to_string())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 400), |ctx| set_move(ctx, north, 6)),
            Err(REJECT_IN_BATTLE.to_string())
        );
        assert!(
            w.whole() == before,
            "a battle refusal with no allowance changes no row, the hold included"
        );
        assert_eq!(w.battles.remove(a()), 1);

        let row = wo_intent_row(&w, 1);
        w.set_intent(MoveIntent {
            queue: vec![MoveInput::Jump; game_core::MOVE_QUEUE_CAP],
            ..row
        });
        let before = w.whole();
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 500), |ctx| enqueue_move(ctx, north, 6)),
            Err("queue full".to_string())
        );
        assert!(
            w.whole() == before,
            "a queue-full refusal changes no row, the hold included"
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "East is still held until T0 + 2_000"
        );
    }

    /// `release_move` with a direction held clears it in ONE `move_intent` write, keeps the rest
    /// of the intent row, and writes no `character` row and no other table.
    #[test]
    fn nh_release_move_clears_the_held_direction_in_one_intent_write_wr261204_w1() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                4
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: the Face holds East"
        );
        let before = wo_intent_row(&w, 1);
        let rest = w.all_but_intent(1);

        fx.reset_writes();
        assert_eq!(w_release(&fx, a(), T0 + 300), Ok(()));
        let after = wo_intent_row(&w, 1);
        assert_eq!(after.held, None, "release_move clears the held direction");
        assert_eq!(
            (
                after.queue,
                after.last_input_seq,
                after.lock_allowance,
                after.pending_relocation
            ),
            (
                before.queue,
                before.last_input_seq,
                before.lock_allowance,
                before.pending_relocation
            ),
            "the queue, the seq, the allowance and the relocation are kept"
        );
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "one move_intent write, no character or player write"
        );
        assert!(w.all_but_intent(1) == rest, "no other table changed");
    }

    /// A release reaches the owner through the next tick: `held = false` in that tick's one
    /// `character` write, well inside the 2_000 ms the press had left.
    #[test]
    fn nh_a_release_is_published_held_false_by_the_next_tick_wr261204_w1() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, walk.step(), 1)),
            Ok(())
        );
        Walk::tick(&fx, T0 + 100);
        assert!(
            w.character(1).held,
            "PRECONDITION: the step's tick publishes held true"
        );

        fx.reset_writes();
        assert_eq!(w_release(&fx, a(), T0 + 150), Ok(()));
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "the release writes its intent row and no character row"
        );
        assert!(w.character(1).held, "nothing is published at the release");

        Walk::tick(&fx, T0 + 200);
        assert_eq!(
            tick_writes(&fx),
            (1, 0),
            "the next tick publishes the release in one character write"
        );
        assert!(
            !w.character(1).held,
            "the released hold is published as held false"
        );
        Walk::tick(&fx, T0 + 300);
        assert_eq!(tick_writes(&fx), (0, 0), "and then nothing");
    }

    /// An input admitted during an ongoing battle under the lock allowance holds nothing, in every
    /// battle role. Control: once the battle is decided the same kind of input holds its direction.
    #[test]
    fn nh_an_input_admitted_under_the_battle_lock_allowance_holds_nothing_wr261204_w1() {
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.set_intent(intent_allowing(1, vec![], 0, 2));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                    ctx,
                    MoveInput::Face(Direction::East),
                    1
                )),
                Ok(()),
                "{label}: the Face is admitted under the allowance"
            );
            assert_eq!(
                w_held(&w, 1).0,
                None,
                "{label}: an enqueue_move admitted in battle holds nothing"
            );
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 100), |ctx| set_move(
                    ctx,
                    MoveInput::Step(Direction::North),
                    2
                )),
                Ok(()),
                "{label}: the Step is admitted under the allowance"
            );
            assert_eq!(
                w_held(&w, 1).0,
                None,
                "{label}: a set_move admitted in battle holds nothing"
            );
            assert_eq!(w.allowance(1), 0, "{label}: PRECONDITION: both spent");

            assert_eq!(w.battles.remove(player), 1);
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::SideAWins));
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 200), |ctx| enqueue_move(
                    ctx,
                    MoveInput::Step(Direction::West),
                    3
                )),
                Ok(())
            );
            assert_eq!(
                w_held(&w, 1),
                (Some(Direction::West), T0 + 2_200),
                "{label}: control: out of battle the same kind of input holds"
            );
        }
    }

    /// A battle start's lock-allowance grant (the PvP start and the wild start both end in it)
    /// clears the battler's held direction and keeps its queue and seq; another player's hold is
    /// not touched.
    #[test]
    fn nh_a_battle_starts_allowance_grant_clears_the_battlers_held_direction_wr261204_w1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.join(b(), 2, character(2, vec![], ActionState::Idle));
        let east = MoveInput::Face(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(b(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(Direction::North),
                1
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: A holds East"
        );
        let b_before = to_vec(&wo_intent_row(&w, 2)).unwrap();

        fx.run_as_at(w_module(), at(T0 + 100), |ctx| {
            crate::movement::grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
        });
        let row = wo_intent_row(&w, 1);
        assert_eq!(row.held, None, "the battle start clears A's held direction");
        assert_eq!(
            (row.queue, row.last_input_seq, row.lock_allowance),
            (vec![east], 1, game_core::lock_allowance(1)),
            "A's queue and seq are kept and the allowance granted"
        );
        assert_eq!(
            to_vec(&wo_intent_row(&w, 2)).unwrap(),
            b_before,
            "B's intent row, its hold included, is not the start's to change"
        );
    }

    /// With inputs applied at accept, a battle start's lock-allowance grant clears the
    /// battler's held direction, keeps its seq and private walk state, and grants the allowance
    /// of its slots (none starts after the start); another player's row is not touched.
    #[test]
    fn nh_a_battle_starts_allowance_grant_clears_the_battlers_held_direction_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.join(b(), 2, character(2, vec![], ActionState::Idle));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(b(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(Direction::North),
                1
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: A holds East"
        );
        let a_walk = {
            let r = wo_intent_row(&w, 1);
            (r.pos, r.facing, r.slot_start_ms)
        };
        let b_before = to_vec(&wo_intent_row(&w, 2)).unwrap();

        fx.run_as_at(w_module(), at(T0 + 100), |ctx| {
            crate::movement::grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
        });
        let row = wo_intent_row(&w, 1);
        assert_eq!(row.held, None, "the battle start clears A's held direction");
        assert_eq!(
            (row.queue, row.last_input_seq, row.lock_allowance),
            (vec![], 1, game_core::lock_allowance(0)),
            "A's seq is kept and the allowance granted"
        );
        assert_eq!(
            (row.pos, row.facing, row.slot_start_ms),
            a_walk,
            "A's private walk state is kept"
        );
        assert_eq!(
            to_vec(&wo_intent_row(&w, 2)).unwrap(),
            b_before,
            "B's intent row, its hold included, is not the start's to change"
        );
    }

    /// A wild battle the tick's encounter countdown starts clears the battler's held direction;
    /// a bystander walking in the same tick keeps its own.
    #[test]
    fn nh_a_wild_start_in_the_tick_clears_only_the_battlers_held_direction_wr261204_w1() {
        let (start, dir) = bt16_approach(true);
        let (by_start, by_dir) = bt16_approach(false);
        let fx = fixture();
        let w = bt16_world(&fx, bt16_always());
        w_held_walker(&w, a(), 1, start, dir, T0 + 2_000);
        w_held_walker(&w, b(), 2, by_start, by_dir, T0 + 2_000);
        w.seed_monster(&bt16_lead());
        bt16_arm(&fx, &w, a(), 0);
        bt16_tick(&fx, T0 + 100);
        assert_eq!(
            walker_anchors(&w),
            1,
            "PRECONDITION: the grass step started A's battle"
        );
        assert_eq!(
            intent_row(&w, 1).held,
            None,
            "the wild start clears the battler's held direction"
        );
        let by = intent_row(&w, 2);
        assert_eq!(
            (by.held, by.held_until_ms),
            (Some(by_dir), T0 + 2_000),
            "the bystander's hold is not the battle's to clear"
        );
    }

    /// A warp step clears the held direction, and the warp's one `character` write publishes
    /// `held = false`.
    #[test]
    fn nh_a_warp_step_clears_the_held_direction_and_publishes_held_false_wr261204_w1() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let (zone, warp, start, dir) = sr10_warp();
        let fx = fixture();
        let w = world(&fx);
        w.join(
            a(),
            1,
            Character {
                zone_id: zone,
                tile_x: start.x,
                tile_y: start.y,
                held: true,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Step(dir),
                1
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(dir), T0 + 2_000),
            "PRECONDITION: the step holds its direction"
        );
        p1_tick(&fx, zone, T0 + 100);
        let ch = w.character(1);
        assert_eq!(
            (ch.zone_id, ch.tile_x, ch.tile_y),
            (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
            "PRECONDITION: the player warped"
        );
        assert_eq!(
            wo_intent_row(&w, 1).held,
            None,
            "the warp clears the held direction"
        );
        assert!(!ch.held, "the warp's character write publishes held false");
        assert_eq!(tick_writes(&fx), (1, 1), "in its one character write");
    }

    /// An applied pending relocation clears the held direction, and its one `character` write
    /// publishes `held = false`.
    #[test]
    fn nh_a_relocation_clears_the_held_direction_and_publishes_held_false_wr261204_w1() {
        let fx = fixture();
        let w = world(&fx);
        w.join(
            a(),
            1,
            Character {
                tile_x: 2,
                tile_y: 1,
                held: true,
                ..character(1, vec![], ActionState::Idle)
            },
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: the Face holds East"
        );
        let row = wo_intent_row(&w, 1);
        w.set_intent(MoveIntent {
            pending_relocation: wo_request(),
            ..row
        });
        Walk::tick(&fx, T0 + 100);
        assert_eq!(
            (w.character(1).tile_x, w.character(1).tile_y),
            (8, 3),
            "PRECONDITION: relocated"
        );
        assert_eq!(
            wo_intent_row(&w, 1).held,
            None,
            "the relocation clears the held direction"
        );
        assert!(
            !w.character(1).held,
            "the relocation's character write publishes held false"
        );
        assert_eq!(tick_writes(&fx), (1, 1), "in its one character write");
    }

    /// 1,000 `release_move` calls with nothing held are each `Ok` and write no row. Control: with
    /// a direction held one release is one `move_intent` write, and 1,000 more after it write
    /// nothing.
    #[test]
    fn nh_a_thousand_releases_with_nothing_held_write_no_row_wr261204_w2() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let before = w.whole();
        fx.reset_writes();
        for i in 0..1_000i64 {
            assert_eq!(w_release(&fx, a(), T0 + i), Ok(()), "release {i}");
        }
        assert_eq!(
            w_writes(&fx),
            (0, 0, 0),
            "1,000 releases with nothing held: 0 character writes, 0 intent writes"
        );
        assert!(w.whole() == before, "and no row changed");

        assert_eq!(
            fx.run_as_at(a(), at(T0 + 1_000), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        fx.reset_writes();
        assert_eq!(w_release(&fx, a(), T0 + 1_100), Ok(()));
        assert_eq!(
            w_writes(&fx),
            (1, 0, 0),
            "control: a release with a direction held is one intent write"
        );

        let before = w.whole();
        fx.reset_writes();
        for i in 0..1_000i64 {
            assert_eq!(
                w_release(&fx, a(), T0 + 1_200 + i),
                Ok(()),
                "released, release {i}"
            );
        }
        assert_eq!(
            w_writes(&fx),
            (0, 0, 0),
            "1,000 releases after the release write nothing"
        );
        assert!(w.whole() == before, "and no row changed");
    }

    /// `release_move` from a caller with no `player` row, or with no `move_intent` row, is `Ok`,
    /// writes nothing and seeds no row; another player's hold is untouched.
    #[test]
    fn nh_release_move_without_a_player_or_intent_row_is_ok_and_writes_nothing_wr261204_w2() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(
                ctx,
                MoveInput::Face(Direction::East),
                1
            )),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 2_000),
            "PRECONDITION: A holds East"
        );

        let before = w.whole();
        fx.reset_writes();
        assert_eq!(
            w_release(&fx, b(), T0 + 100),
            Ok(()),
            "a caller with no player row"
        );
        assert_eq!(w_writes(&fx), (0, 0, 0), "no player row: no write");
        assert!(
            w.whole() == before,
            "no player row: no row changed, A's hold included"
        );

        w.join(b(), 2, character(2, vec![], ActionState::Idle));
        assert_eq!(w.intents.remove(2), 1, "PRECONDITION: B has no intent row");
        let before = w.whole();
        fx.reset_writes();
        assert_eq!(
            w_release(&fx, b(), T0 + 200),
            Ok(()),
            "a player with no intent row"
        );
        assert_eq!(w_writes(&fx), (0, 0, 0), "no intent row: no write");
        assert!(
            w.whole() == before,
            "no intent row: no row changed or seeded"
        );
        assert!(
            w.intents.rows().iter().all(|i| i.entity_id != 2),
            "no intent row is seeded for B"
        );
    }

    /// A press held at T0 is published `held = true` while `now <= T0 + 2_000` (the step's tick,
    /// the settle at T0 + 1_000, nothing written at exactly T0 + 2_000), then `held = false` in
    /// exactly one `character` write at T0 + 2_001, and nothing after.
    #[test]
    fn nh_a_lapsed_hold_is_published_held_false_once_on_the_first_tick_past_it_wr261204_w3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Tick);
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, walk.step(), 1)),
            Ok(())
        );
        let from = state_of(&w.character(1)).pos;

        Walk::tick(&fx, T0 + 100);
        assert_eq!(tick_writes(&fx), (1, 1), "PRECONDITION: the step drained");
        assert_ne!(state_of(&w.character(1)).pos, from, "PRECONDITION: moved");
        assert!(w.character(1).held, "the step's tick publishes held true");

        Walk::tick(&fx, T0 + 1_000);
        assert_eq!(tick_writes(&fx), (1, 0), "PRECONDITION: the settle to Idle");
        assert!(w.character(1).held, "held true at T0 + 1_000");

        Walk::tick(&fx, T0 + 2_000);
        assert_eq!(
            tick_writes(&fx),
            (0, 0),
            "at exactly T0 + 2_000 the hold still stands: nothing to write"
        );
        assert!(w.character(1).held, "held true at T0 + 2_000");

        Walk::tick(&fx, T0 + 2_001);
        assert_eq!(
            fx.writes_to("character"),
            1,
            "1 ms past the deadline: exactly one character write"
        );
        assert!(
            !w.character(1).held,
            "the lapsed hold is published held false"
        );

        Walk::tick(&fx, T0 + 2_201);
        assert_eq!(tick_writes(&fx), (0, 0), "the next tick writes nothing");
        assert!(!w.character(1).held);
    }

    /// With inputs applied at accept, a press held at T0 is published `held = true` while
    /// `now <= T0 + 2_000` (the step's publish, the settle at T0 + 1_000, nothing written at
    /// exactly T0 + 2_000), then `held = false` in exactly one `character` write at T0 + 2_001,
    /// and nothing after.
    #[test]
    fn nh_a_lapsed_hold_is_published_held_false_once_on_the_first_tick_past_it_wr261204_x3() {
        let _mode = crate::movement::pin_move_apply(game_core::MoveApply::Accept);
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, walk.step(), 1)),
            Ok(())
        );
        let from = state_of(&w.character(1)).pos;

        Walk::tick(&fx, T0 + 100);
        assert_eq!(
            fx.writes_to("character"),
            1,
            "PRECONDITION: the step published"
        );
        assert_ne!(state_of(&w.character(1)).pos, from, "PRECONDITION: moved");
        assert!(w.character(1).held, "the step's publish carries held true");

        Walk::tick(&fx, T0 + 1_000);
        assert_eq!(
            fx.writes_to("character"),
            1,
            "PRECONDITION: the settle to Idle"
        );
        assert!(w.character(1).held, "held true at T0 + 1_000");

        Walk::tick(&fx, T0 + 2_000);
        assert_eq!(
            tick_writes(&fx),
            (0, 0),
            "at exactly T0 + 2_000 the hold still stands: nothing to write"
        );
        assert!(w.character(1).held, "held true at T0 + 2_000");

        Walk::tick(&fx, T0 + 2_001);
        assert_eq!(
            fx.writes_to("character"),
            1,
            "1 ms past the deadline: exactly one character write"
        );
        assert!(
            !w.character(1).held,
            "the lapsed hold is published held false"
        );

        Walk::tick(&fx, T0 + 2_201);
        assert_eq!(tick_writes(&fx), (0, 0), "the next tick writes nothing");
        assert!(!w.character(1).held);
    }

    /// A step whose encounter countdown starts a wild battle publishes `held = false` in the same
    /// one `character` write as the new tile; the same step, with the same ready budget row,
    /// under a rate that never fires publishes `held = true` there.
    #[test]
    fn nh_a_step_that_starts_a_wild_battle_publishes_held_false_with_its_tile_wr261204_w3() {
        let (start, dir) = bt16_approach(true);
        let to = start.step(dir);
        let quiet = crate::schema::EncounterRow {
            kind_rates: vec![0],
            ..bt16_always()
        };
        for (label, table, starts) in [
            ("quiet control: a rate that never fires", quiet, false),
            ("an always-firing rate", bt16_always(), true),
        ] {
            let fx = fixture();
            let w = bt16_world(&fx, table);
            w_held_walker(&w, a(), 1, start, dir, T0 + 2_000);
            w.seed_monster(&bt16_lead());
            bt16_arm(&fx, &w, a(), 0);
            fx.reset_writes();
            bt16_tick(&fx, T0 + 100);
            assert_eq!(
                walker_anchors(&w),
                usize::from(starts),
                "{label}: PRECONDITION: battles started"
            );
            let ch = char_row(&w, 1);
            assert_eq!(
                (ch.tile_x, ch.tile_y, ch.held),
                (to.x, to.y, !starts),
                "{label}: the new tile and the held flag after the roll"
            );
            assert_eq!(
                fx.writes_to("character"),
                1,
                "{label}: one character write carries the tile and the held flag"
            );
        }
    }

    /// A walk under a held key publishes `held = true` with each step, in that step's one
    /// `character` write; an NPC in the same zone stays `held = false`.
    #[test]
    fn nh_a_held_walk_publishes_held_true_with_each_step_wr261204_w3() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        w.chars.seed(&Character {
            tile_x: 8,
            tile_y: 3,
            ..character(2, vec![], ActionState::Walking)
        });
        let back = MoveInput::Step(opposite(walk.dir));
        for (seq, input) in [(1u64, walk.step()), (2, back)] {
            let now = T0 + 100 * seq as i64;
            assert_eq!(
                fx.run_as_at(a(), at(now - 50), |ctx| enqueue_move(ctx, input, seq)),
                Ok(())
            );
            let from = state_of(&w.character(1)).pos;
            Walk::tick(&fx, now);
            assert_ne!(
                state_of(&w.character(1)).pos,
                from,
                "PRECONDITION: step {seq} moved"
            );
            assert_eq!(
                fx.writes_to("character"),
                if seq == 1 { 2 } else { 1 },
                "step {seq}: one write for the walker (and one Idle settle of the NPC on tick 1)"
            );
            assert!(
                w.character(1).held,
                "step {seq}: the step's write publishes held true"
            );
            assert!(!w.character(2).held, "step {seq}: an NPC is never held");
        }
    }

    // Red-team tests (wr261204-w): contract edges the gating tests leave open.
    #[test]
    fn same_direction_press_refreshes_the_deadline_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let east = MoveInput::Step(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 1_500), |ctx| enqueue_move(ctx, east, 2)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 1_500 + 2_000),
            "enqueue refresh"
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 3_000), |ctx| set_move(ctx, east, 3)),
            Ok(())
        );
        assert_eq!(
            w_held(&w, 1),
            (Some(Direction::East), T0 + 3_000 + 2_000),
            "set_move refresh"
        );
    }

    #[test]
    fn release_keeps_allowance_and_queue_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        w.intents.remove(1);
        w.intents.seed(&MoveIntent {
            queue: vec![MoveInput::Face(Direction::East)],
            last_input_seq: 5,
            lock_allowance: 2,
            held: Some(Direction::East),
            held_until_ms: T0 + 2_000,
            ..intent(1, vec![], 0)
        });
        assert_eq!(w_release(&fx, a(), T0 + 10), Ok(()));
        let r = wo_intent_row(&w, 1);
        assert_eq!(
            (r.lock_allowance, r.queue.len(), r.last_input_seq, r.held),
            (2, 1, 5, None)
        );
    }

    #[test]
    fn clear_queue_leaves_the_hold_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        w.join(a(), 1, character(1, vec![], ActionState::Idle));
        let east = MoveInput::Step(Direction::East);
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, east, 1)),
            Ok(())
        );
        assert_eq!(
            fx.run_as_at(a(), at(T0 + 10), |ctx| clear_queue(ctx, 2)),
            Ok(())
        );
        assert_eq!(w_held(&w, 1), (Some(Direction::East), T0 + 2_000));
    }

    #[test]
    fn a_step_drained_after_its_hold_lapsed_publishes_held_false_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| enqueue_move(ctx, walk.step(), 1)),
            Ok(())
        );
        // the zone tick stalled 2.5 s: the step drains after the deadline
        Walk::tick(&fx, T0 + 2_500);
        assert!(
            !w.character(1).held,
            "a step drained past T0+2000 publishes held false"
        );
    }

    #[test]
    fn an_intentless_character_with_a_published_queue_seeds_no_hold_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![walk.step()], 3));
        w.intents.remove(1);
        Walk::tick(&fx, T0 + 100);
        let r = wo_intent_row(&w, 1);
        assert_eq!(r.held, None, "seed_intent holds nothing");
        assert!(!w.character(1).held);
    }

    #[test]
    fn join_game_starts_with_nothing_held_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        let _ = fx
            .table_keyed::<Character, u64>("character", "entity_id", |r| r.entity_id)
            .auto_inc(|r| r.entity_id, |r, id| r.entity_id = id);
        sr10_kit_tables(&fx);
        sr10_handle_table(&fx);
        w.seed_monster(&monster(11, a(), 0));
        assert_eq!(
            fx.run_as_at(a(), at(T0), |ctx| crate::movement::join_game(
                ctx,
                "Ada".to_string()
            )),
            Ok(())
        );
        let c = w.chars.rows().into_iter().next().expect("character");
        assert!(!c.held);
        let i = w.intents.rows().into_iter().next().expect("intent");
        assert_eq!((i.held, i.held_until_ms), (None, 0));
    }

    #[test]
    fn face_release_flapping_costs_one_character_write_per_tick_wr261204_w_redteam() {
        let fx = fixture();
        let w = world(&fx);
        let walk = Walk::new();
        w.join(a(), 1, walk.character(vec![], 0));
        let mut writes = 0u32;
        let n = 100i64;
        for i in 0..n {
            let t = T0 + 250 * i;
            // a press on even rounds (Face East and Face West in turn), a release on odd ones
            if i % 2 == 0 {
                assert_eq!(
                    fx.run_as_at(a(), at(t), |ctx| set_move(
                        ctx,
                        MoveInput::Face(if i % 4 == 0 {
                            Direction::East
                        } else {
                            Direction::West
                        }),
                        (i + 1) as u64
                    )),
                    Ok(())
                );
            } else {
                assert_eq!(w_release(&fx, a(), t), Ok(()));
            }
            Walk::tick(&fx, t + 100);
            let c = fx.writes_to("character");
            assert!(c <= 1, "at most one character write per tick, got {c}");
            writes += c;
        }
        assert!(writes <= n as u32);
    }

    #[test]
    fn release_during_a_battle_is_ok_writes_nothing_and_spends_nothing_wr261204_w_redteam() {
        for (label, player, opponent) in battle_roles() {
            let fx = fixture();
            let w = world(&fx);
            w.join(a(), 1, character(1, vec![], ActionState::Idle));
            w.set_intent(intent_allowing(
                1,
                vec![MoveInput::Face(Direction::East)],
                4,
                2,
            ));
            w.battles
                .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
            let before = w.whole();
            fx.reset_writes();
            for i in 0..50i64 {
                assert_eq!(w_release(&fx, a(), T0 + i), Ok(()), "{label}");
            }
            assert_eq!(w_writes(&fx), (0, 0, 0), "{label}");
            assert!(w.whole() == before, "{label}");
            assert_eq!(
                w.allowance(1),
                2,
                "{label}: the allowance is not spent by a release"
            );
        }
    }

    // --- wr261204-x: an accepted input is applied to the private walk state --------

    mod apply_at_accept {
        use super::*;
        use crate::movement::{
            grant_lock_allowance, move_apply, pin_move_apply, save_last_position,
        };
        use crate::schema::{EffectKind, PendingEffect};
        use game_core::{MoveApply, MoveKind, TilePos};

        /// The start of the walker's last slot when nothing it did is recent.
        const IDLE_SINCE: i64 = T0 - 10_000;

        /// A last slot as `(slot_start_ms, slot_dur_ms, prev_kind)`.
        type LastSlot = (i64, i64, Option<MoveKind>);

        /// The private walk columns of a `move_intent` row, in schema order.
        type WalkCols = (
            Option<TilePos>,
            u32,
            Direction,
            ActionState,
            i64,
            i64,
            Option<MoveKind>,
            bool,
            Option<PendingEffect>,
            i64,
        );

        /// `(queue, last_input_seq, lock_allowance, pending_relocation, held, held_until_ms)`.
        type IntakeCols = (
            Vec<MoveInput>,
            u64,
            u8,
            Option<crate::schema::Relocation>,
            Option<Direction>,
            i64,
        );

        /// `(zone, x, y, facing, action, move_started_at_ms, move_queue, acked_seq,
        /// written_at_ms, held)` of a `character` row.
        type PubCols = (
            u32,
            i32,
            i32,
            Direction,
            ActionState,
            i64,
            Vec<MoveInput>,
            u64,
            i64,
            bool,
        );

        fn walk_of(r: &MoveIntent) -> WalkCols {
            (
                r.pos,
                r.zone_id,
                r.facing,
                r.action,
                r.slot_start_ms,
                r.slot_dur_ms,
                r.prev_kind,
                r.stepped_since_press,
                r.pending_effect,
                r.prev_slot_start_ms,
            )
        }

        fn intake_of(r: &MoveIntent) -> IntakeCols {
            (
                r.queue.clone(),
                r.last_input_seq,
                r.lock_allowance,
                r.pending_relocation,
                r.held,
                r.held_until_ms,
            )
        }

        fn pub_of(c: &Character) -> PubCols {
            (
                c.zone_id,
                c.tile_x,
                c.tile_y,
                c.facing,
                c.action,
                c.move_started_at_ms,
                c.move_queue.clone(),
                c.acked_seq,
                c.written_at_ms,
                c.held,
            )
        }

        const DIRS: [Direction; 4] = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];

        /// `p` moved `k` tiles towards `d`.
        fn ahead(p: TilePos, d: Direction, k: i32) -> TilePos {
            (0..k).fold(p, |t, _| t.step(d))
        }

        /// A plain zone-0 tile and a direction whose next `len` tiles are plain too.
        fn plain_run(len: i32) -> (TilePos, Direction) {
            let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
            (0..map.height)
                .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
                .find_map(|p| {
                    DIRS.iter().find_map(|&d| {
                        (0..=len)
                            .all(|k| zone0_plain(ahead(p, d, k)))
                            .then_some((p, d))
                    })
                })
                .expect("zone 0 has a straight run of plain tiles")
        }

        /// A plain zone-0 tile and a direction whose neighbour blocks.
        fn bump_spot() -> (TilePos, Direction) {
            let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
            (0..map.height)
                .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
                .filter(|&p| zone0_plain(p))
                .find_map(|p| {
                    DIRS.iter()
                        .find_map(|&d| zone0_blocked(p.step(d)).then_some((p, d)))
                })
                .expect("zone 0 has a plain tile beside a blocking one")
        }

        /// A direction whose step from `p` lands on a plain zone-0 tile.
        fn plain_step_from(p: TilePos) -> Direction {
            DIRS.into_iter()
                .find(|&d| zone0_plain(p.step(d)))
                .expect("a plain neighbour")
        }

        fn idle() -> LastSlot {
            (IDLE_SINCE, 0, None)
        }

        /// Entity 1's intent row with its private walk state seeded on `tile` of `zone`,
        /// facing `facing`, Idle, its last slot `slot`; nothing queued, seq 0.
        fn seeded(zone: u32, tile: TilePos, facing: Direction, slot: LastSlot) -> MoveIntent {
            let (start, dur, kind) = slot;
            MoveIntent {
                pos: Some(tile),
                zone_id: zone,
                facing,
                action: ActionState::Idle,
                slot_start_ms: start,
                slot_dur_ms: dur,
                prev_kind: kind,
                prev_slot_start_ms: start,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                ..intent(1, vec![], 0)
            }
        }

        /// Player `a()` (entity 1) published on `tile` of `zone` facing `facing`, its
        /// private walk state seeded on the same tile ([`seeded`]).
        fn walker(w: &World<'_>, zone: u32, tile: TilePos, facing: Direction, slot: LastSlot) {
            w.join(
                a(),
                1,
                Character {
                    zone_id: zone,
                    tile_x: tile.x,
                    tile_y: tile.y,
                    facing,
                    ..character(1, vec![], ActionState::Idle)
                },
            );
            w.set_intent(seeded(zone, tile, facing, slot));
        }

        /// Player `a()` (entity 1) on `tile` of the tactical world's zone 0 facing South,
        /// its private walk state seeded there, with the sturdy lead monster 11.
        fn tt_walker(w: &tt::World<'_>, tile: TilePos, slot: LastSlot) {
            w.players.seed(&Player {
                identity: a(),
                entity_id: 1,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            w.characters.seed(&Character {
                zone_id: 0,
                tile_x: tile.x,
                tile_y: tile.y,
                ..character(1, vec![], ActionState::Idle)
            });
            w.intents.seed(&seeded(0, tile, Direction::South, slot));
            w.seed_monster(&bt16_lead());
        }

        /// `enqueue_move(input, seq)` from `a()` at `now`.
        fn step(fx: &Fixture, input: MoveInput, seq: u64, now: i64) -> Result<(), String> {
            fx.run_as_at(a(), at(now), |ctx| enqueue_move(ctx, input, seq))
        }

        /// One `movement_tick` of `zone` at `now`, write counters reset first.
        fn tick(fx: &Fixture, zone: u32, now: i64) {
            sr10_tick(fx, zone, 1, now);
        }

        /// Entity 1's `move_intent` row.
        fn row(w: &World<'_>) -> MoveIntent {
            wo_intent_row(w, 1)
        }

        /// `input` accepted from the walker as seq 1 at T0: one `move_intent` write and every
        /// other row of the world as it was. Returns the written row.
        fn accepted(fx: &Fixture, w: &World<'_>, input: MoveInput) -> MoveIntent {
            let rest = w.all_but_intent(1);
            fx.reset_writes();
            assert_eq!(step(fx, input, 1, T0), Ok(()), "{input:?} is accepted");
            assert_eq!(
                w_writes(fx),
                (1, 0, 0),
                "{input:?}: one move_intent write and no character write"
            );
            assert!(
                w.all_but_intent(1) == rest,
                "{input:?}: every other row is left as it was"
            );
            row(w)
        }

        // --- the accepted input, applied in the call --------------------------------

        /// A step is applied to the private row in the call: the next tile, Walking, a slot
        /// dated at the accept, the seq, the hold; the queue stays empty.
        #[test]
        fn an_accepted_step_is_applied_to_the_private_row_in_the_call_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let r = accepted(&fx, &w, MoveInput::Step(d));
            assert_eq!(
                walk_of(&r),
                (
                    Some(p.step(d)),
                    0,
                    d,
                    ActionState::Walking,
                    T0,
                    game_core::STEP_MS,
                    Some(MoveKind::Step(d)),
                    true,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!(
                intake_of(&r),
                (vec![], 1, 0, None, Some(d), T0 + game_core::HELD_TTL_MS)
            );
        }

        /// A turn is applied in the call: same tile, the new facing, Idle, a `TURN_MS` slot.
        #[test]
        fn an_accepted_turn_is_applied_to_the_private_row_in_the_call_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let t = opposite(d);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let r = accepted(&fx, &w, MoveInput::Face(t));
            assert_eq!(
                walk_of(&r),
                (
                    Some(p),
                    0,
                    t,
                    ActionState::Idle,
                    T0,
                    game_core::TURN_MS,
                    Some(MoveKind::Turn(t)),
                    false,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!(
                intake_of(&r),
                (vec![], 1, 0, None, Some(t), T0 + game_core::HELD_TTL_MS)
            );
        }

        /// A step into a wall is applied in the call as a bump: same tile, Idle, a `STEP_MS` slot.
        #[test]
        fn an_accepted_bump_is_applied_to_the_private_row_in_the_call_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = bump_spot();
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let r = accepted(&fx, &w, MoveInput::Step(d));
            assert_eq!(
                walk_of(&r),
                (
                    Some(p),
                    0,
                    d,
                    ActionState::Idle,
                    T0,
                    game_core::STEP_MS,
                    Some(MoveKind::Bump(d)),
                    false,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!(
                intake_of(&r),
                (vec![], 1, 0, None, Some(d), T0 + game_core::HELD_TTL_MS)
            );
        }

        /// A jump is applied in the call: one tile on, Jumping, a `STEP_MS` slot, no hold.
        #[test]
        fn an_accepted_jump_is_applied_to_the_private_row_in_the_call_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let r = accepted(&fx, &w, MoveInput::Jump);
            assert_eq!(
                walk_of(&r),
                (
                    Some(p.step(d)),
                    0,
                    d,
                    ActionState::Jumping,
                    T0,
                    game_core::STEP_MS,
                    Some(MoveKind::Jump),
                    false,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!(intake_of(&r), (vec![], 1, 0, None, None, 0));
        }

        /// `set_move` applies its input in the call exactly as `enqueue_move` does.
        #[test]
        fn set_move_applies_its_input_to_the_private_row_in_the_call_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let rest = w.all_but_intent(1);
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Step(d), 1)),
                Ok(())
            );
            assert_eq!(w_writes(&fx), (1, 0, 0));
            assert!(w.all_but_intent(1) == rest);
            let r = row(&w);
            assert_eq!(
                walk_of(&r),
                (
                    Some(p.step(d)),
                    0,
                    d,
                    ActionState::Walking,
                    T0,
                    game_core::STEP_MS,
                    Some(MoveKind::Step(d)),
                    true,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!(
                intake_of(&r),
                (vec![], 1, 0, None, Some(d), T0 + game_core::HELD_TTL_MS)
            );
        }

        /// The tick after a continued step publishes it with `move_started_at_ms` = its slot
        /// start (T0 + 200), which is neither the accept time (T0 + 230) nor the tick's.
        #[test]
        fn the_next_tick_publishes_the_step_dated_at_its_slot_start_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(2);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 100);
            assert_eq!(step(&fx, MoveInput::Step(d), 2, T0 + 230), Ok(()));
            tick(&fx, 0, T0 + 300);
            assert_eq!(tick_writes(&fx).0, 1, "one character write");
            let to = ahead(p, d, 2);
            assert_eq!(
                pub_of(&w.character(1)),
                (
                    0,
                    to.x,
                    to.y,
                    d,
                    ActionState::Walking,
                    T0 + 200,
                    vec![],
                    2,
                    T0 + 300,
                    true
                )
            );
        }

        /// A tick with nothing new since the last publish writes no `character` row.
        #[test]
        fn a_tick_with_nothing_new_writes_no_character_row_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 100);
            assert_eq!(tick_writes(&fx).0, 1, "PRECONDITION: the step is published");
            tick(&fx, 0, T0 + 150);
            assert_eq!(tick_writes(&fx).0, 0, "nothing new: no character write");
        }

        /// Two steps accepted before one tick publish as one row two tiles on, dated at the
        /// second step's slot start.
        #[test]
        fn two_steps_accepted_before_a_tick_publish_as_one_row_two_tiles_on_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(2);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            assert_eq!(step(&fx, MoveInput::Step(d), 2, T0 + 10), Ok(()));
            tick(&fx, 0, T0 + 100);
            assert_eq!(tick_writes(&fx).0, 1, "one character write");
            let to = ahead(p, d, 2);
            assert_eq!(
                pub_of(&w.character(1)),
                (
                    0,
                    to.x,
                    to.y,
                    d,
                    ActionState::Walking,
                    T0 + 200,
                    vec![],
                    2,
                    T0 + 100,
                    true
                )
            );
        }

        /// Three same-direction steps in one millisecond are accepted (slots T0, +200, +400);
        /// the fourth (slot T0 + 600, past T0 + 550) is refused "too early" with nothing written.
        #[test]
        fn a_fourth_step_in_one_millisecond_is_refused_too_early_writing_nothing_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(4);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            for seq in 1..=3 {
                assert_eq!(step(&fx, MoveInput::Step(d), seq, T0), Ok(()), "step {seq}");
            }
            assert_eq!(
                row(&w).slot_start_ms,
                T0 + 400,
                "PRECONDITION: the third slot"
            );
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                step(&fx, MoveInput::Step(d), 4, T0),
                Err("too early".to_string())
            );
            assert_eq!(w_writes(&fx), (0, 0, 0));
            assert!(w.whole() == before, "a refusal changes no row");
        }

        /// The seq a "too early" refusal answered is not consumed: the same seq is accepted
        /// 100 ms later, dated T0 + 600.
        #[test]
        fn a_too_early_refusal_leaves_its_seq_for_a_later_accept_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(4);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            for seq in 1..=3 {
                assert_eq!(step(&fx, MoveInput::Step(d), seq, T0), Ok(()), "step {seq}");
            }
            assert_eq!(
                step(&fx, MoveInput::Step(d), 4, T0),
                Err("too early".to_string()),
                "PRECONDITION: refused"
            );
            assert_eq!(step(&fx, MoveInput::Step(d), 4, T0 + 100), Ok(()));
            let r = row(&w);
            assert_eq!(
                (r.last_input_seq, r.slot_start_ms, r.pos),
                (4, T0 + 600, Some(ahead(p, d, 4)))
            );
        }

        /// `join_game` seeds the private walk state on the start tile, Idle, its slot at the
        /// join time with no duration and no kind.
        #[test]
        fn a_join_seeds_the_private_walk_state_at_the_join_time_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let (w, _saved) = sr11_world(&fx);
            assert_eq!(sr11_join(&fx, a()), Ok(()));
            let p = w
                .players
                .rows()
                .into_iter()
                .find(|p| p.identity == a())
                .expect("joined");
            let r = wo_intent_row(&w, p.entity_id);
            assert_eq!(
                walk_of(&r),
                (
                    Some(game_core::spawn()),
                    crate::ZONE_0,
                    Direction::South,
                    ActionState::Idle,
                    T0,
                    0,
                    None,
                    false,
                    None,
                    T0
                )
            );
        }

        /// A saved position whose `ready_at_ms` is later than the join seeds the slot there; one
        /// that has passed seeds the join time.
        #[test]
        fn a_join_seeds_the_slot_at_a_saved_ready_time_still_to_come_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            for (ready_at, want) in [(T0 + 300, T0 + 300), (T0 - 300, T0)] {
                let fx = fixture();
                let (w, saved) = sr11_world(&fx);
                saved.seed(&crate::schema::LastPosition {
                    ready_at_ms: ready_at,
                    ..sr11_saved(a(), 1, 2, 4, Direction::West)
                });
                assert_eq!(sr11_join(&fx, a()), Ok(()));
                let p = w
                    .players
                    .rows()
                    .into_iter()
                    .find(|p| p.identity == a())
                    .expect("joined");
                let r = wo_intent_row(&w, p.entity_id);
                assert_eq!(
                    walk_of(&r),
                    (
                        Some(TilePos { x: 2, y: 4 }),
                        1,
                        Direction::West,
                        ActionState::Idle,
                        want,
                        0,
                        None,
                        false,
                        None,
                        want
                    ),
                    "saved ready_at {ready_at}"
                );
            }
        }

        /// A saved ready time more than 750 ms after the join seeds the slot, and the published
        /// move start, 750 ms after the join.
        #[test]
        fn a_join_seeds_the_slot_no_more_than_750_ms_ahead_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            saved.seed(&crate::schema::LastPosition {
                ready_at_ms: T0 + 10_000,
                ..sr11_saved(a(), 1, 2, 4, Direction::West)
            });
            assert_eq!(sr11_join(&fx, a()), Ok(()));
            let entity = w
                .players
                .rows()
                .into_iter()
                .find(|p| p.identity == a())
                .expect("joined")
                .entity_id;
            let r = wo_intent_row(&w, entity);
            assert_eq!(
                (r.slot_start_ms, r.prev_slot_start_ms),
                (T0 + 750, T0 + 750)
            );
            assert_eq!(w.character(entity).move_started_at_ms, T0 + 750);
        }

        /// With Accept pinned, an input to a row that still holds queued inputs is appended to
        /// the queue and not applied.
        #[test]
        fn an_input_to_a_row_holding_a_queue_is_appended_not_applied_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(3);
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    tile_x: p.x,
                    tile_y: p.y,
                    facing: d,
                    acked_seq: 1,
                    ..character(1, vec![MoveInput::Step(d)], ActionState::Idle)
                },
            );
            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(d), 2, T0), Ok(()));
            assert_eq!(w_writes(&fx), (1, 0, 0));
            let r = row(&w);
            assert_eq!(
                (r.queue, r.last_input_seq, r.pos),
                (vec![MoveInput::Step(d), MoveInput::Step(d)], 2, None)
            );
        }

        /// The tick drains a held queue one input per tick; once it is empty the next input
        /// is applied at accept from the tile the drain left.
        #[test]
        fn once_a_held_queue_has_drained_the_next_input_is_applied_at_accept_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(3);
            let fx = fixture();
            let w = world(&fx);
            w.join(
                a(),
                1,
                Character {
                    tile_x: p.x,
                    tile_y: p.y,
                    facing: d,
                    acked_seq: 1,
                    ..character(1, vec![MoveInput::Step(d)], ActionState::Idle)
                },
            );
            assert_eq!(step(&fx, MoveInput::Step(d), 2, T0), Ok(()));
            tick(&fx, 0, T0 + 100);
            let c = w.character(1);
            assert_eq!(
                (c.tile_x, c.tile_y),
                (p.step(d).x, p.step(d).y),
                "first drain"
            );
            assert_eq!(w.intent(1), (vec![MoveInput::Step(d)], 2), "one input left");
            tick(&fx, 0, T0 + 300);
            let to = ahead(p, d, 2);
            let c = w.character(1);
            assert_eq!((c.tile_x, c.tile_y), (to.x, to.y), "second drain");
            assert_eq!(w.intent(1), (vec![], 2), "drained");

            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(d), 3, T0 + 400), Ok(()));
            assert_eq!(
                w_writes(&fx),
                (1, 0, 0),
                "applied at accept: no character write"
            );
            let r = row(&w);
            assert_eq!(
                (r.queue, r.pos, r.slot_start_ms, r.last_input_seq),
                (vec![], Some(ahead(p, d, 3)), T0 + 400, 3)
            );
        }

        /// With Tick pinned, the tick's drain writes the intent row with no private position.
        #[test]
        fn a_tick_mode_drain_leaves_no_private_position_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Tick);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                queue: vec![MoveInput::Step(d)],
                last_input_seq: 1,
                ..seeded(0, p, d, idle())
            });
            tick(&fx, 0, T0 + 100);
            let c = w.character(1);
            assert_eq!(
                (c.tile_x, c.tile_y, c.acked_seq),
                (p.step(d).x, p.step(d).y, 1)
            );
            assert_eq!(row(&w).pos, None);
        }

        /// With Tick pinned, `enqueue_move` queues its input and leaves the private walk
        /// columns as they were.
        #[test]
        fn a_tick_mode_input_is_queued_and_applies_nothing_wr261204_x3() {
            let _mode = pin_move_apply(MoveApply::Tick);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            let walk_before = walk_of(&row(&w));
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            let r = row(&w);
            assert_eq!(r.queue, vec![MoveInput::Step(d)]);
            assert_eq!(walk_of(&r), walk_before);
        }

        /// `move_apply()` answers `game_core::MOVE_APPLY` unless a pin is held, the innermost
        /// pin while one is, and the outer one again once an inner pin is dropped.
        #[test]
        fn the_apply_mode_is_the_game_core_constant_unless_pinned_wr261204_x3() {
            assert_eq!(move_apply(), game_core::MOVE_APPLY, "unpinned");
            {
                let _accept = pin_move_apply(MoveApply::Accept);
                assert_eq!(move_apply(), MoveApply::Accept);
                {
                    let _tick = pin_move_apply(MoveApply::Tick);
                    assert_eq!(move_apply(), MoveApply::Tick);
                }
                assert_eq!(move_apply(), MoveApply::Accept, "the outer pin again");
            }
            assert_eq!(move_apply(), game_core::MOVE_APPLY, "no pin held");
        }

        // --- a pending relocation ---------------------------------------------------

        /// With a relocation pending, `enqueue_move` is refused "relocating" and writes nothing;
        /// with the request gone, the same call is accepted.
        #[test]
        fn enqueue_move_is_refused_relocating_while_a_relocation_is_pending_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                pending_relocation: wo_request(),
                ..seeded(0, p, d, idle())
            });
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                step(&fx, MoveInput::Step(d), 1, T0),
                Err("relocating".to_string())
            );
            assert_eq!(w_writes(&fx), (0, 0, 0));
            assert!(w.whole() == before, "a refusal changes no row");

            w.set_intent(seeded(0, p, d, idle()));
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()), "control");
        }

        /// With a relocation pending, `set_move` is refused "relocating" and writes nothing;
        /// with the request gone, the same call is accepted.
        #[test]
        fn set_move_is_refused_relocating_while_a_relocation_is_pending_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                pending_relocation: wo_request(),
                ..seeded(0, p, d, idle())
            });
            let before = w.whole();
            fx.reset_writes();
            let call = || fx.run_as_at(a(), at(T0), |ctx| set_move(ctx, MoveInput::Step(d), 1));
            assert_eq!(call(), Err("relocating".to_string()));
            assert_eq!(w_writes(&fx), (0, 0, 0));
            assert!(w.whole() == before, "a refusal changes no row");

            w.set_intent(seeded(0, p, d, idle()));
            assert_eq!(call(), Ok(()), "control");
        }

        /// The walker of `sr10_warp`'s source zone, published on the approach tile (seq 0)
        /// while its private state ran ahead onto the warp tile: a step slotted at T0 + 400
        /// (after one at T0 + 200), its warp pending (due T0 + 250), allowance 2, a hold, seq 5,
        /// and a relocation to zone 0 (8, 3) requested. Then one tick of the source zone at
        /// T0 + 300, when the warp is due as well.
        fn relocated_while_ahead(fx: &Fixture, w: &World<'_>) -> (game_core::WarpDef, Direction) {
            let (zone, warp, start, dir) = sr10_warp();
            assert_ne!(
                (warp.to_zone, warp.to_tile),
                (0, TilePos { x: 8, y: 3 }),
                "PRECONDITION: the warp and the relocation lead to different tiles"
            );
            walker(w, zone, start, dir, idle());
            w.set_intent(MoveIntent {
                pos: Some(warp.from),
                action: ActionState::Walking,
                slot_start_ms: T0 + 400,
                slot_dur_ms: 200,
                prev_kind: Some(MoveKind::Step(dir)),
                prev_slot_start_ms: T0 + 200,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                pending_effect: Some(PendingEffect {
                    kind: EffectKind::Warp,
                    due_ms: T0 + 250,
                    slot_ms: T0 + 400,
                }),
                lock_allowance: 2,
                held: Some(dir),
                held_until_ms: T0 + 2_000,
                pending_relocation: wo_request(),
                last_input_seq: 5,
                ..seeded(zone, start, dir, idle())
            });
            tick(fx, zone, T0 + 300);
            (warp, dir)
        }

        /// The tick applies the relocation before the due warp and the publish: the character
        /// stands on the relocation's tile in its zone, Idle, acked; the effect, the hold, the
        /// request and the allowance are cleared and the private tile is the relocation's.
        #[test]
        fn the_tick_applies_a_relocation_before_a_due_effect_and_the_publish_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (_, dir) = relocated_while_ahead(&fx, &w);
            let c = w.character(1);
            assert_eq!(
                (
                    c.zone_id,
                    c.tile_x,
                    c.tile_y,
                    c.facing,
                    c.action,
                    c.acked_seq,
                    c.held
                ),
                (0, 8, 3, dir, ActionState::Idle, 5, false)
            );
            let r = row(&w);
            assert_eq!(
                (
                    r.pos,
                    r.zone_id,
                    r.action,
                    r.pending_effect,
                    r.lock_allowance
                ),
                (Some(TilePos { x: 8, y: 3 }), 0, ActionState::Idle, None, 0)
            );
            assert_eq!((r.pending_relocation, r.held), (None, None));
        }

        /// A relocation pulls a slot that starts after the tick back to the tick time and
        /// keeps its end (T0 + 600); the slot before it keeps its start.
        #[test]
        fn a_relocation_pulls_a_future_slot_back_to_the_tick_keeping_its_end_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            relocated_while_ahead(&fx, &w);
            let r = row(&w);
            assert_eq!(
                (r.slot_start_ms, r.slot_dur_ms, r.prev_slot_start_ms),
                (T0 + 300, 300, T0 + 200)
            );
            assert_eq!(w.character(1).move_started_at_ms, T0 + 300);
        }

        /// A relocation's tick pulls both of the last two slots that start after it back to
        /// the tick time, keeping the latest slot's end, so a battle start then sets allowance 2.
        #[test]
        fn a_relocation_leaves_no_slot_of_either_of_the_last_two_moves_ahead_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                pos: Some(p.step(d)),
                action: ActionState::Walking,
                slot_start_ms: T0 + 400,
                slot_dur_ms: 200,
                prev_kind: Some(MoveKind::Step(d)),
                prev_slot_start_ms: T0 + 200,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                lock_allowance: 1,
                pending_relocation: wo_request(),
                ..seeded(0, p, d, idle())
            });
            tick(&fx, 0, T0);
            let r = row(&w);
            assert_eq!(
                (
                    r.slot_start_ms,
                    r.slot_start_ms + r.slot_dur_ms,
                    r.prev_slot_start_ms,
                    r.lock_allowance,
                    r.pending_relocation
                ),
                (T0, T0 + 600, T0, 0, None)
            );
            fx.run_as_at(w_module(), at(T0), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(row(&w).lock_allowance, 2);
        }

        /// A relocation's tick leaves a slot that has started, and the one before it, as they
        /// are.
        #[test]
        fn a_relocation_keeps_a_slot_that_has_started_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                pos: Some(p.step(d)),
                action: ActionState::Walking,
                slot_start_ms: T0 - 100,
                slot_dur_ms: 200,
                prev_kind: Some(MoveKind::Step(d)),
                prev_slot_start_ms: T0 - 300,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                pending_relocation: wo_request(),
                ..seeded(0, p, d, idle())
            });
            tick(&fx, 0, T0);
            let r = row(&w);
            assert_eq!(
                (r.slot_start_ms, r.slot_dur_ms, r.prev_slot_start_ms),
                (T0 - 100, 200, T0 - 300)
            );
            assert_eq!(
                r.pending_relocation, None,
                "PRECONDITION: the tick applied the relocation"
            );
        }

        /// The input after the relocating tick is accepted and applied from the relocation's tile.
        #[test]
        fn the_input_after_a_relocation_is_applied_from_its_tile_wr261204_x4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            relocated_while_ahead(&fx, &w);
            let from = TilePos { x: 8, y: 3 };
            let d = plain_step_from(from);
            assert_eq!(step(&fx, MoveInput::Step(d), 6, T0 + 310), Ok(()));
            let r = row(&w);
            assert_eq!((r.pos, r.zone_id), (Some(from.step(d)), 0));
        }

        // --- Idle from the slot's end -------------------------------------------------

        /// A tick before the step's slot ends (T0 + 199 < T0 + 200) publishes Walking.
        #[test]
        fn a_tick_before_the_slot_ends_publishes_walking_wr261204_x5() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 199);
            let c = w.character(1);
            assert_eq!(
                (c.tile_x, c.tile_y, c.action),
                (p.step(d).x, p.step(d).y, ActionState::Walking)
            );
        }

        /// The first tick at the slot's end (T0 + 200) publishes Idle on the same tile, in one
        /// write.
        #[test]
        fn the_first_tick_at_the_slot_end_publishes_idle_wr261204_x5() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 100);
            assert_eq!(
                w.character(1).action,
                ActionState::Walking,
                "PRECONDITION: Walking mid-slot"
            );
            tick(&fx, 0, T0 + 200);
            assert_eq!(tick_writes(&fx).0, 1);
            let c = w.character(1);
            assert_eq!(
                (c.tile_x, c.tile_y, c.action, c.move_started_at_ms),
                (p.step(d).x, p.step(d).y, ActionState::Idle, T0)
            );
        }

        /// A step whose slot has ended by its first publish (T0 + 250) is published Idle on
        /// the new tile.
        #[test]
        fn a_step_whose_slot_ended_before_its_first_publish_is_published_idle_wr261204_x5() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 250);
            let c = w.character(1);
            assert_eq!(
                (
                    c.tile_x,
                    c.tile_y,
                    c.action,
                    c.move_started_at_ms,
                    c.acked_seq
                ),
                (p.step(d).x, p.step(d).y, ActionState::Idle, T0, 1)
            );
        }

        /// Once a step is published Idle, later ticks write no `character` row.
        #[test]
        fn ticks_after_the_idle_publish_write_nothing_wr261204_x5() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            tick(&fx, 0, T0 + 250);
            assert_eq!(
                w.character(1).action,
                ActionState::Idle,
                "PRECONDITION: published Idle"
            );
            for now in [T0 + 400, T0 + 600] {
                tick(&fx, 0, now);
                assert_eq!(tick_writes(&fx).0, 0, "tick at {now}");
            }
        }

        // --- a warp at accept, an encounter rolled at accept -------------------------

        /// A warp step whose slot starts at the accept arrives in the call: the one
        /// `character` write carries the destination, Idle, the step's facing, the slot start,
        /// the seq and `held = false`; the private row stands on the destination with no hold
        /// and no pending effect; the destination zone is armed.
        #[test]
        fn a_warp_step_starting_now_arrives_in_the_reducer_call_wr261204_x6() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (zone, warp, start, dir) = sr10_warp();
            let fx = fixture();
            let w = world(&fx);
            walker(&w, zone, start, dir, idle());
            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(fx.writes_to("character"), 1, "exactly one character write");
            assert_eq!(
                pub_of(&w.character(1)),
                (
                    warp.to_zone,
                    warp.to_tile.x,
                    warp.to_tile.y,
                    dir,
                    ActionState::Idle,
                    T0,
                    vec![],
                    1,
                    T0,
                    false
                )
            );
            let r = row(&w);
            assert_eq!(
                walk_of(&r),
                (
                    Some(warp.to_tile),
                    warp.to_zone,
                    dir,
                    ActionState::Idle,
                    T0,
                    game_core::STEP_MS,
                    // The arrival keeps the slot and ends the continuation: no step continues it.
                    Some(MoveKind::Jump),
                    false,
                    None,
                    IDLE_SINCE
                )
            );
            assert_eq!((r.held, r.last_input_seq), (None, 1));
            assert!(
                w.armed().iter().any(|&(z, _)| z == warp.to_zone),
                "the destination zone is armed: {:?}",
                w.armed()
            );
        }

        /// A warp step whose slot starts exactly 150 ms after the accept still arrives in the
        /// call, its row dated at that slot start.
        #[test]
        fn a_warp_step_starting_150_ms_ahead_arrives_in_the_reducer_call_wr261204_x6() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (zone, warp, start, dir) = sr10_warp();
            let fx = fixture();
            let w = world(&fx);
            // The previous step in the same direction ends at T0 + 150: the warp step continues it.
            walker(
                &w,
                zone,
                start,
                dir,
                (T0 - 50, 200, Some(MoveKind::Step(dir))),
            );
            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(fx.writes_to("character"), 1, "exactly one character write");
            let c = w.character(1);
            assert_eq!(
                (
                    c.zone_id,
                    c.tile_x,
                    c.tile_y,
                    c.move_started_at_ms,
                    c.acked_seq
                ),
                (warp.to_zone, warp.to_tile.x, warp.to_tile.y, T0 + 150, 1)
            );
            let r = row(&w);
            assert_eq!(
                (r.pos, r.zone_id, r.slot_start_ms, r.pending_effect),
                (Some(warp.to_tile), warp.to_zone, T0 + 150, None)
            );
        }

        /// A step onto grass runs the encounter countdown in the reducer call (no tick runs): a
        /// budget row ready to fire starts a battle, which clears the stored hold.
        #[test]
        fn a_grass_step_rolls_the_encounter_in_the_reducer_call_and_clears_held_wr261204_x6() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (start, dir) = bt16_approach(true);
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            tt_walker(&w, start, idle());
            bt16_arm(&fx, &w, a(), 0);
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(walker_anchors(&w), 1, "the step started a battle");
            assert_eq!(
                intent_row(&w, 1).held,
                None,
                "the battle start cleared the hold"
            );
        }

        /// A step that starts a battle still accrues Quality Time: the lead's Quality Time
        /// columns end as a floor step that starts nothing leaves them. Both walkers hold a
        /// budget row ready to fire; only the grass step costs budget.
        #[test]
        fn a_battle_starting_step_accrues_quality_time_as_a_floor_step_does_wr261204_x6() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let mut qt = Vec::new();
            for (grass, battles) in [(true, 1), (false, 0)] {
                let (start, dir) = bt16_approach(grass);
                let fx = fixture();
                let w = bt16_world(&fx, bt16_always());
                tt_walker(&w, start, idle());
                bt16_arm(&fx, &w, a(), 0);
                let seeded_lead = to_vec(&w.monster(11)).unwrap();
                assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
                assert_eq!(walker_anchors(&w), battles, "grass {grass}: battles");
                let m = w.monster(11);
                if !grass {
                    assert!(
                        to_vec(&m).unwrap() != seeded_lead,
                        "PRECONDITION: the floor step's accrual wrote the lead"
                    );
                }
                qt.push((
                    m.quality_time_ticks_total,
                    m.quality_time_accum_ms,
                    m.quality_time_window_ms,
                    m.quality_time_window_start_ms,
                ));
            }
            assert_eq!(
                qt[0], qt[1],
                "the battle-starting step accrued as the floor step did"
            );
        }

        /// A battler's step onto grass, admitted by its lock allowance, is applied and rolls
        /// nothing: no second battle, the allowance spent.
        #[test]
        fn a_step_under_the_battle_allowance_rolls_no_encounter_wr261204_x6() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (start, dir) = bt16_approach(true);
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            tt_walker(&w, start, idle());
            seed_allowance(&w, 1, 1);
            w.battles.seed(&battle(
                1,
                a(),
                crate::WILD_IDENTITY,
                BattleOutcome::Ongoing,
            ));
            let counts = bt16_counts(&w);
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(
                bt16_counts(&w),
                counts,
                "no battle row of any table is added"
            );
            let r = intent_row(&w, 1);
            assert_eq!(
                (r.pos, r.lock_allowance),
                (Some(start.step(dir)), 0),
                "the step is applied and spends the allowance"
            );
        }

        // --- the lock allowance counts future slots ------------------------------------

        /// A battle start made outside the walk at T0, after a step at T0 and then 0, 1, 2 or
        /// 3 turns accepted at T0 (slots T0 + 200, + 350, + 500), sets the allowance to
        /// 2, 1, 0, 0.
        #[test]
        fn a_battle_start_sets_the_allowance_from_the_future_slots_wr261204_x7() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(1);
            let turns: Vec<Direction> = DIRS.into_iter().filter(|&t| t != d).collect();
            for (future, want) in [(0usize, 2u8), (1, 1), (2, 0), (3, 0)] {
                let fx = fixture();
                let w = world(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
                for (&t, seq) in turns.iter().take(future).zip(2u64..) {
                    assert_eq!(
                        step(&fx, MoveInput::Face(t), seq, T0),
                        Ok(()),
                        "{future} future slots: the turn {seq}"
                    );
                }
                fx.run_as_at(w_module(), at(T0), |ctx| {
                    grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
                });
                assert_eq!(
                    row(&w).lock_allowance,
                    want,
                    "{future} slots start after the battle start"
                );
            }
        }

        /// A wild battle started by an accepted step whose own slot starts at the accept
        /// counts no future slot: allowance 2.
        #[test]
        fn a_wild_start_by_a_step_slotted_now_counts_no_future_slot_wr261204_x7() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (start, dir) = bt16_approach(true);
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            tt_walker(&w, start, idle());
            bt16_arm(&fx, &w, a(), 0);
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(
                walker_anchors(&w),
                1,
                "PRECONDITION: the step started a battle"
            );
            assert_eq!(intent_row(&w, 1).lock_allowance, 2);
        }

        /// A wild battle started by an accepted step whose own slot starts 100 ms after the
        /// accept counts that slot: allowance 1. The slot is within the 150 ms effect lead, so
        /// the countdown runs in the accepting call.
        #[test]
        fn a_wild_start_by_a_step_slotted_ahead_counts_its_own_slot_wr261204_x7() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (start, dir) = bt16_approach(true);
            let fx = fixture();
            let w = bt16_world(&fx, bt16_always());
            // The previous step in the same direction ends at T0 + 100.
            tt_walker(&w, start, (T0 - 100, 200, Some(MoveKind::Step(dir))));
            bt16_arm(&fx, &w, a(), 0);
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(
                walker_anchors(&w),
                1,
                "PRECONDITION: the step started a battle"
            );
            let r = intent_row(&w, 1);
            assert_eq!((r.slot_start_ms, r.lock_allowance), (T0 + 100, 1));
        }

        /// A row seeded by a join holds no move still to begin, even when its slot is seeded
        /// at a saved ready time after now: a battle start at the join time sets allowance 2.
        #[test]
        fn a_rejoined_row_with_a_ready_time_ahead_has_no_move_still_to_begin_wr261204_x7() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            saved.seed(&crate::schema::LastPosition {
                ready_at_ms: T0 + 300,
                ..sr11_saved(a(), 1, 2, 4, Direction::West)
            });
            assert_eq!(sr11_join(&fx, a()), Ok(()));
            let entity = w
                .players
                .rows()
                .into_iter()
                .find(|p| p.identity == a())
                .expect("joined")
                .entity_id;
            assert_eq!(
                wo_intent_row(&w, entity).slot_start_ms,
                T0 + 300,
                "PRECONDITION: the slot is seeded at the saved ready time"
            );
            fx.run_as_at(w_module(), at(T0), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(wo_intent_row(&w, entity).lock_allowance, 2);
        }

        /// The first step after a join is one move still to begin, not two: a battle start at
        /// its accept time sets allowance 1; a second step accepted then leaves allowance 0.
        #[test]
        fn the_first_step_after_a_rejoin_counts_as_one_move_still_to_begin_wr261204_x7() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (p, d) = plain_run(2);
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            saved.seed(&crate::schema::LastPosition {
                ready_at_ms: T0 + 300,
                ..sr11_saved(a(), 0, p.x, p.y, d)
            });
            assert_eq!(sr11_join(&fx, a()), Ok(()));
            let entity = w
                .players
                .rows()
                .into_iter()
                .find(|pl| pl.identity == a())
                .expect("joined")
                .entity_id;
            assert_eq!(
                wo_intent_row(&w, entity).pos,
                Some(p),
                "PRECONDITION: the join resumed on the saved tile"
            );

            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0 + 10), Ok(()));
            let r = wo_intent_row(&w, entity);
            assert_eq!(
                (r.pos, r.slot_start_ms),
                (Some(p.step(d)), T0 + 300),
                "PRECONDITION: the step is applied, dated at the saved ready time"
            );
            assert_eq!(r.prev_slot_start_ms, T0 + 10);
            fx.run_as_at(w_module(), at(T0 + 10), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(
                wo_intent_row(&w, entity).lock_allowance,
                1,
                "one step ahead"
            );

            assert_eq!(step(&fx, MoveInput::Step(d), 2, T0 + 10), Ok(()));
            assert_eq!(
                wo_intent_row(&w, entity).slot_start_ms,
                T0 + 500,
                "PRECONDITION: the second step continues the first"
            );
            fx.run_as_at(w_module(), at(T0 + 10), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(
                wo_intent_row(&w, entity).lock_allowance,
                0,
                "two steps ahead"
            );
        }

        // --- a deferred warp ------------------------------------------------------------

        /// `sr10_warp`'s walker on the approach tile, its last step (in the warp's direction)
        /// slotted at T0 + 200, and the warp step accepted at T0 as seq 1: a continuation
        /// dated T0 + 400, so its warp is due at T0 + 250.
        fn deferred_warp(fx: &Fixture, w: &World<'_>) -> (u32, game_core::WarpDef, Direction) {
            let (zone, warp, start, dir) = sr10_warp();
            walker(
                w,
                zone,
                start,
                dir,
                (T0 + 200, 200, Some(MoveKind::Step(dir))),
            );
            assert_eq!(
                step(fx, MoveInput::Step(dir), 1, T0),
                Ok(()),
                "PRECONDITION: the warp step is accepted"
            );
            (zone, warp, dir)
        }

        /// The warp of [`deferred_warp`].
        fn due_at_250() -> Option<PendingEffect> {
            Some(PendingEffect {
                kind: EffectKind::Warp,
                due_ms: T0 + 250,
                slot_ms: T0 + 400,
            })
        }

        /// A warp step slotted 400 ms ahead is applied and dated, its warp recorded as due at
        /// the slot start less 150 ms; no `character` row is written.
        #[test]
        fn a_warp_step_slotted_ahead_records_its_warp_and_writes_no_character_row_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (zone, warp, start, dir) = sr10_warp();
            let fx = fixture();
            let w = world(&fx);
            walker(
                &w,
                zone,
                start,
                dir,
                (T0 + 200, 200, Some(MoveKind::Step(dir))),
            );
            let rest = w.all_but_intent(1);
            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(w_writes(&fx), (1, 0, 0));
            assert!(w.all_but_intent(1) == rest, "no other row is written");
            let r = row(&w);
            assert_eq!(
                walk_of(&r),
                (
                    Some(warp.from),
                    zone,
                    dir,
                    ActionState::Walking,
                    T0 + 400,
                    game_core::STEP_MS,
                    Some(MoveKind::Step(dir)),
                    true,
                    due_at_250(),
                    T0 + 200
                )
            );
            assert_eq!(r.last_input_seq, 1);
        }

        /// A warp step slotted 151 ms ahead is deferred, due 1 ms after the accept.
        #[test]
        fn a_warp_step_slotted_151_ms_ahead_is_deferred_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (zone, warp, start, dir) = sr10_warp();
            let fx = fixture();
            let w = world(&fx);
            // The previous step in the same direction ends at T0 + 151.
            walker(
                &w,
                zone,
                start,
                dir,
                (T0 - 49, 200, Some(MoveKind::Step(dir))),
            );
            fx.reset_writes();
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(fx.writes_to("character"), 0);
            let r = row(&w);
            assert_eq!(
                (r.pos, r.zone_id, r.pending_effect),
                (
                    Some(warp.from),
                    zone,
                    Some(PendingEffect {
                        kind: EffectKind::Warp,
                        due_ms: T0 + 1,
                        slot_ms: T0 + 151,
                    })
                )
            );
        }

        /// Before the warp is due, `enqueue_move` is refused "effect pending" with nothing
        /// written; at the due time the same seq is accepted.
        #[test]
        fn enqueue_move_before_the_warp_is_due_is_refused_effect_pending_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (_, _, dir) = deferred_warp(&fx, &w);
            let input = MoveInput::Face(opposite(dir));
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                step(&fx, input, 2, T0 + 249),
                Err("effect pending".to_string())
            );
            assert_eq!(w_writes(&fx), (0, 0, 0));
            assert!(w.whole() == before, "a refusal changes no row");
            assert_eq!(
                step(&fx, input, 2, T0 + 250),
                Ok(()),
                "control: at the due time"
            );
        }

        /// Before the warp is due, `set_move` is refused "effect pending" with nothing written.
        #[test]
        fn set_move_before_the_warp_is_due_is_refused_effect_pending_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (_, _, dir) = deferred_warp(&fx, &w);
            let before = w.whole();
            fx.reset_writes();
            assert_eq!(
                fx.run_as_at(a(), at(T0 + 100), |ctx| set_move(
                    ctx,
                    MoveInput::Face(opposite(dir)),
                    2
                )),
                Err("effect pending".to_string())
            );
            assert_eq!(w_writes(&fx), (0, 0, 0));
            assert!(w.whole() == before, "a refusal changes no row");
        }

        /// `release_move` is accepted with a warp pending: it clears the hold and keeps the warp.
        #[test]
        fn release_move_is_accepted_with_a_warp_pending_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (_, _, dir) = deferred_warp(&fx, &w);
            assert_eq!(row(&w).held, Some(dir), "PRECONDITION: the step holds");
            assert_eq!(w_release(&fx, a(), T0 + 100), Ok(()));
            let r = row(&w);
            assert_eq!((r.held, r.pending_effect), (None, due_at_250()));
        }

        /// A tick before the warp is due publishes the step onto the warp tile in the source
        /// zone and does not arrive.
        #[test]
        fn a_tick_before_the_warp_is_due_publishes_the_step_without_arriving_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (zone, warp, dir) = deferred_warp(&fx, &w);
            tick(&fx, zone, T0 + 200);
            assert_eq!(
                pub_of(&w.character(1)),
                (
                    zone,
                    warp.from.x,
                    warp.from.y,
                    dir,
                    ActionState::Walking,
                    T0 + 400,
                    vec![],
                    1,
                    T0 + 200,
                    true
                )
            );
            assert_eq!(
                row(&w).pending_effect,
                due_at_250(),
                "the warp is still pending"
            );
        }

        /// The first tick at or after the due time arrives on the warp's destination: the
        /// character Idle there with `held = false`, the effect and the hold cleared, the
        /// destination armed.
        #[test]
        fn the_first_tick_at_or_after_the_due_time_arrives_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            for now in [T0 + 250, T0 + 300] {
                let fx = fixture();
                let w = world(&fx);
                let (zone, warp, _) = deferred_warp(&fx, &w);
                tick(&fx, zone, now);
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y, c.action, c.acked_seq, c.held),
                    (
                        warp.to_zone,
                        warp.to_tile.x,
                        warp.to_tile.y,
                        ActionState::Idle,
                        1,
                        false
                    ),
                    "tick at {now}"
                );
                let r = row(&w);
                assert_eq!(
                    (r.pos, r.zone_id, r.pending_effect, r.held),
                    (Some(warp.to_tile), warp.to_zone, None, None),
                    "tick at {now}"
                );
                assert!(
                    w.armed().iter().any(|&(z, _)| z == warp.to_zone),
                    "tick at {now}: the destination is armed"
                );
            }
        }

        /// An input at the due time, before any tick, executes the warp and is consumed: one
        /// `character` write acks it on the destination; nothing of it is applied there.
        #[test]
        fn an_input_at_the_due_time_executes_the_warp_and_is_consumed_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (_, warp, dir) = deferred_warp(&fx, &w);
            fx.reset_writes();
            assert_eq!(
                step(&fx, MoveInput::Face(opposite(dir)), 2, T0 + 250),
                Ok(())
            );
            assert_eq!(
                w_writes(&fx),
                (1, 1, 0),
                "one move_intent and one character write"
            );
            let c = w.character(1);
            assert_eq!(
                (c.zone_id, c.tile_x, c.tile_y, c.action, c.acked_seq),
                (
                    warp.to_zone,
                    warp.to_tile.x,
                    warp.to_tile.y,
                    ActionState::Idle,
                    2
                )
            );
            let r = row(&w);
            assert_eq!(
                (
                    r.pos,
                    r.zone_id,
                    r.facing,
                    r.slot_start_ms,
                    r.pending_effect,
                    r.last_input_seq
                ),
                (Some(warp.to_tile), warp.to_zone, dir, T0 + 400, None, 2)
            );
        }

        /// In every battle role, an input that executes a due warp is accepted under the
        /// allowance: its seq is taken, the character arrives on the warp's destination, the
        /// warp is cleared and one input of the allowance is spent.
        #[test]
        fn an_input_spent_on_a_due_warp_in_a_battle_takes_one_from_the_allowance_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            for (label, player, opponent) in battle_roles() {
                let fx = fixture();
                let w = world(&fx);
                let (_, warp, dir) = deferred_warp(&fx, &w);
                w.battles
                    .seed(&battle(1, player, opponent, BattleOutcome::Ongoing));
                w.set_intent(MoveIntent {
                    lock_allowance: 2,
                    ..row(&w)
                });
                assert_eq!(
                    row(&w).pending_effect,
                    due_at_250(),
                    "{label}: PRECONDITION: the warp is pending"
                );
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(dir)), 2, T0 + 250),
                    Ok(()),
                    "{label}: the input is accepted"
                );
                let r = row(&w);
                assert_eq!(
                    (r.last_input_seq, r.lock_allowance, r.pending_effect),
                    (2, 1, None),
                    "{label}: the seq taken, one input spent, the warp cleared"
                );
                assert_eq!(
                    (r.pos, r.zone_id),
                    (Some(warp.to_tile), warp.to_zone),
                    "{label}: the private row stands on the destination"
                );
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y),
                    (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
                    "{label}: the character arrives on the destination"
                );
            }
        }

        /// A relocation's tick clears the pending warp: the character stands on the
        /// relocation's tile and is still there after a tick past the warp's due time.
        #[test]
        fn a_relocation_clears_a_pending_warp_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (zone, _, _) = deferred_warp(&fx, &w);
            w.set_intent(MoveIntent {
                pending_relocation: wo_request(),
                ..row(&w)
            });
            tick(&fx, zone, T0 + 100);
            assert_eq!(
                row(&w).pending_effect,
                None,
                "the relocation cleared the warp"
            );
            tick(&fx, 0, T0 + 300);
            let c = w.character(1);
            assert_eq!(
                (c.zone_id, c.tile_x, c.tile_y),
                (0, 8, 3),
                "the character never arrives at the warp's destination"
            );
        }

        /// The position saved for the next join with a warp pending is the step's: the warp
        /// tile in the source zone, ready at the step's slot end (T0 + 600).
        #[test]
        fn the_saved_position_with_a_warp_pending_is_the_steps_tile_wr261204_x13() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let (w, saved) = sr11_world(&fx);
            let (zone, warp, dir) = deferred_warp(&fx, &w);
            fx.run_as_at(a(), at(T0 + 100), |ctx| save_last_position(ctx, a(), 1));
            let want = crate::schema::LastPosition {
                ready_at_ms: T0 + 600,
                ..sr11_saved(a(), zone, warp.from.x, warp.from.y, dir)
            };
            assert!(
                to_vec(&saved.rows()).unwrap() == to_vec(&vec![want]).unwrap(),
                "one saved position: the warp tile, its zone, the step's facing"
            );
        }

        // --- the first step after an arrival ----------------------------------------------

        /// `sr10_warp`'s walker, idle, steps onto the warp at T0 as seq 1: the step's slot is
        /// T0 to T0 + 200 and it arrives in the call. Returns the warp and the step's direction.
        fn arrived_by_warp_at_t0(fx: &Fixture, w: &World<'_>) -> (game_core::WarpDef, Direction) {
            let (zone, warp, start, dir) = sr10_warp();
            let dest = crate::content_cache::cached_zone_tile_map(warp.to_zone)
                .expect("destination zone map");
            let next = warp.to_tile.step(dir);
            assert!(
                dest.is_walkable(next) && !dest.is_grass(next) && dest.warp_at(next).is_none(),
                "PRECONDITION: the tile past the destination in the warp step's direction is plain"
            );
            walker(w, zone, start, dir, idle());
            assert_eq!(
                step(fx, MoveInput::Step(dir), 1, T0),
                Ok(()),
                "PRECONDITION: the warp step is accepted"
            );
            let r = row(w);
            assert_eq!(
                (
                    r.pos,
                    r.zone_id,
                    r.slot_start_ms,
                    r.slot_start_ms + r.slot_dur_ms
                ),
                (Some(warp.to_tile), warp.to_zone, T0, T0 + 200),
                "PRECONDITION: arrived in the call, the warp step's slot T0 to T0 + 200"
            );
            (warp, dir)
        }

        /// A held step in the warp step's direction, accepted from the walker of
        /// [`arrived_by_warp_at_t0`] as seq 2 `late` ms after the warp step's slot ends: its
        /// slot starts at the accept, and it is applied as any accepted step is (one tile on in
        /// the destination, Walking, facing the direction, the hold renewed, nothing queued). A
        /// tick of the destination 70 ms later publishes it dated at the accept.
        fn held_step_after_a_warp_is_dated_at_its_accept(late: i64) {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (warp, dir) = arrived_by_warp_at_t0(&fx, &w);
            let accept = T0 + 200 + late;
            assert_eq!(
                step(&fx, MoveInput::Step(dir), 2, accept),
                Ok(()),
                "the held step is accepted"
            );
            let r = row(&w);
            assert_eq!(r.slot_start_ms, accept, "the slot starts at the accept");
            let to = warp.to_tile.step(dir);
            assert_eq!(
                (
                    r.pos,
                    r.zone_id,
                    r.facing,
                    r.action,
                    r.slot_dur_ms,
                    r.prev_kind,
                    r.pending_effect
                ),
                (
                    Some(to),
                    warp.to_zone,
                    dir,
                    ActionState::Walking,
                    game_core::STEP_MS,
                    Some(MoveKind::Step(dir)),
                    None
                )
            );
            assert_eq!(
                intake_of(&r),
                (
                    vec![],
                    2,
                    0,
                    None,
                    Some(dir),
                    accept + game_core::HELD_TTL_MS
                )
            );
            tick(&fx, warp.to_zone, accept + 70);
            assert_eq!(
                pub_of(&w.character(1)),
                (
                    warp.to_zone,
                    to.x,
                    to.y,
                    dir,
                    ActionState::Walking,
                    accept,
                    vec![],
                    2,
                    accept + 70,
                    true
                )
            );
        }

        /// A held step 30 ms after the warp step's slot end is dated at its accept, not at
        /// that end.
        #[test]
        fn a_held_step_30_ms_after_a_warp_steps_end_is_dated_at_its_accept_wr261204_y6_4() {
            held_step_after_a_warp_is_dated_at_its_accept(30);
        }

        /// A held step 120 ms after the warp step's slot end is dated at its accept.
        #[test]
        fn a_held_step_120_ms_after_a_warp_steps_end_is_dated_at_its_accept_wr261204_y6_4() {
            held_step_after_a_warp_is_dated_at_its_accept(120);
        }

        /// A walker whose latest step (West, T0 - 100 to T0 + 100) has started when the tick at
        /// T0 applies a relocation to zone 0 (8, 3); a held step West accepted 30 ms after that
        /// slot's end is dated at its accept and moves the walker from the relocation's tile one
        /// tile West, Walking, the hold renewed.
        #[test]
        fn the_first_held_step_after_a_relocation_is_dated_at_its_accept_wr261204_y6_4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let to = TilePos { x: 7, y: 3 };
            assert!(
                zone0_plain(to),
                "PRECONDITION: (7, 3) is plain, so a step West of (8, 3) moves"
            );
            let (p, _) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, Direction::West, idle());
            w.set_intent(MoveIntent {
                action: ActionState::Walking,
                slot_start_ms: T0 - 100,
                slot_dur_ms: 200,
                prev_kind: Some(MoveKind::Step(Direction::West)),
                prev_slot_start_ms: T0 - 300,
                pending_relocation: wo_request(),
                ..seeded(0, p, Direction::West, idle())
            });
            tick(&fx, 0, T0);
            let r = row(&w);
            assert_eq!(
                (
                    r.pos,
                    r.pending_relocation,
                    r.slot_start_ms + r.slot_dur_ms
                ),
                (Some(TilePos { x: 8, y: 3 }), None, T0 + 100),
                "PRECONDITION: the tick applied the relocation; the latest slot still ends at T0 + 100"
            );
            assert_eq!(
                step(&fx, MoveInput::Step(Direction::West), 1, T0 + 130),
                Ok(()),
                "the held step is accepted"
            );
            let r = row(&w);
            assert_eq!(r.slot_start_ms, T0 + 130, "the slot starts at the accept");
            assert_eq!(
                (
                    r.pos,
                    r.zone_id,
                    r.facing,
                    r.action,
                    r.slot_dur_ms,
                    r.prev_kind,
                    r.pending_effect
                ),
                (
                    Some(to),
                    0,
                    Direction::West,
                    ActionState::Walking,
                    game_core::STEP_MS,
                    Some(MoveKind::Step(Direction::West)),
                    None
                )
            );
            assert_eq!(
                intake_of(&r),
                (
                    vec![],
                    1,
                    0,
                    None,
                    Some(Direction::West),
                    T0 + 130 + game_core::HELD_TTL_MS
                )
            );
        }

        /// A battle start right after a deferred warp's arrival (the tick at T0 + 250, the warp
        /// step's slot starting at T0 + 400) counts that slot as a move still to begin.
        #[test]
        fn a_battle_start_right_after_a_deferred_warp_arrival_counts_its_slot_wr261204_y6_4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let fx = fixture();
            let w = world(&fx);
            let (zone, warp, _) = deferred_warp(&fx, &w);
            tick(&fx, zone, T0 + 250);
            let r = row(&w);
            assert_eq!(
                (r.pos, r.zone_id, r.slot_start_ms, r.pending_effect),
                (Some(warp.to_tile), warp.to_zone, T0 + 400, None),
                "PRECONDITION: arrived, the warp step's slot still starting at T0 + 400"
            );
            fx.run_as_at(w_module(), at(T0 + 250), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(row(&w).lock_allowance, game_core::lock_allowance(1));
        }

        /// A battle start right after a warp step slotted 150 ms ahead arrives in the call
        /// counts that slot as a move still to begin.
        #[test]
        fn a_battle_start_right_after_a_warp_arrival_in_the_call_counts_its_slot_wr261204_y6_4() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (zone, warp, start, dir) = sr10_warp();
            let fx = fixture();
            let w = world(&fx);
            // The previous step in the same direction ends at T0 + 150: the warp step continues it.
            walker(
                &w,
                zone,
                start,
                dir,
                (T0 - 50, 200, Some(MoveKind::Step(dir))),
            );
            assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            let r = row(&w);
            assert_eq!(
                (r.pos, r.zone_id, r.slot_start_ms),
                (Some(warp.to_tile), warp.to_zone, T0 + 150),
                "PRECONDITION: arrived in the call, the warp step's slot starting at T0 + 150"
            );
            fx.run_as_at(w_module(), at(T0), |ctx| {
                grant_lock_allowance(ctx, a(), game_core::MoveEventKind::StopLock)
            });
            assert_eq!(row(&w).lock_allowance, game_core::lock_allowance(1));
        }

        // --- the tick's live-conversation check ------------------------------------------

        const CONV_NPC: u64 = 901;
        const CONV_OWNER: u8 = 0xC3;

        /// One zone-0 tick at `now` over NPC [`CONV_NPC`] at `home`, in a conversation with
        /// [`CONV_OWNER`], whose character is published on `public` while its private walk
        /// state stands on `private` with its latest slot starting at `slot_start`. Returns
        /// the NPC's `(x, y, facing)` after the tick.
        fn conv_tick(
            home: TilePos,
            public: TilePos,
            private: TilePos,
            slot_start: i64,
            now: i64,
        ) -> (i32, i32, Direction) {
            let fx = fixture();
            let q = qf5_world(&fx);
            q.npcs.seed(&qf5_npc_row(CONV_NPC, home));
            q.w.chars.seed(&qf5_char(CONV_NPC, home));
            let who = Identity::from_byte_array([CONV_OWNER; 32]);
            let eid = qf5_owner_entity(CONV_OWNER);
            q.w.join(
                who,
                eid,
                Character {
                    zone_id: QF5_ZONE,
                    tile_x: public.x,
                    tile_y: public.y,
                    ..character(eid, vec![], ActionState::Idle)
                },
            );
            q.w.set_intent(MoveIntent {
                pos: Some(private),
                zone_id: QF5_ZONE,
                facing: Direction::South,
                action: ActionState::Walking,
                slot_start_ms: slot_start,
                slot_dur_ms: game_core::STEP_MS,
                prev_kind: Some(MoveKind::Step(Direction::South)),
                prev_slot_start_ms: slot_start - game_core::STEP_MS,
                run_open: false,
                event_debt: 0,
                event_debt_at_ms: 0,
                ..intent(eid, vec![], 0)
            });
            q.conv.seed(&qf5_conversation(CONV_OWNER, CONV_NPC));
            q.w.bystander(QF5_ZONE);
            qf5_tick(&fx, now);
            qf5_pos(&q.w.character(CONV_NPC))
        }

        /// Forty tick times 200 ms apart, checked to hold a due tick where the NPC would step.
        fn conv_nows(home: TilePos) -> Vec<i64> {
            let nows: Vec<i64> = (0..40).map(|k| T0 + k * 200 + 37).collect();
            assert!(
                nows.iter().any(|&n| qf5_due(CONV_NPC, n)
                    && qf5_decision(home, Direction::South, CONV_NPC, home, n).is_some()),
                "PRECONDITION: the sample holds a due tick where the NPC steps"
            );
            nows
        }

        /// An owner whose latest slot starts 151 ms after the tick is moving: its NPC stays
        /// pinned though the owner stands 3 tiles away.
        #[test]
        fn a_conversation_whose_owner_is_moving_pins_its_npc_wr261204_x16() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (home, _) = qf5_homes();
            let far = qf5_tile_near(home, 3);
            let start = qf5_pos(&qf5_char(CONV_NPC, home));
            for now in conv_nows(home) {
                assert_eq!(
                    conv_tick(home, far, far, now + 151, now),
                    start,
                    "tick at {now}: pinned"
                );
            }
        }

        /// An owner whose latest slot starts exactly 150 ms after the tick is not moving: its
        /// private tile 3 away decides, though its published tile is 1 away; the NPC wanders.
        #[test]
        fn an_owner_not_moving_out_of_range_on_its_private_tile_leaves_the_npc_free_wr261204_x16() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (home, _) = qf5_homes();
            let near = qf5_tile_near(home, 1);
            let far = qf5_tile_near(home, 3);
            let start = qf5_pos(&qf5_char(CONV_NPC, home));
            let mut moves = 0usize;
            for now in conv_nows(home) {
                let got = conv_tick(home, near, far, now + 150, now);
                assert_eq!(
                    got,
                    qf5_expected(home, Direction::South, CONV_NPC, home, now),
                    "tick at {now}: the NPC wanders per the cadence rule"
                );
                if got != start {
                    moves += 1;
                }
            }
            assert!(moves > 0, "the NPC wanders on some tick");
        }

        /// An owner not moving whose private tile is 1 away keeps its NPC pinned, though its
        /// published tile is 3 away.
        #[test]
        fn an_owner_not_moving_in_range_on_its_private_tile_pins_the_npc_wr261204_x16() {
            let _mode = pin_move_apply(MoveApply::Accept);
            let (home, _) = qf5_homes();
            let near = qf5_tile_near(home, 1);
            let far = qf5_tile_near(home, 3);
            let start = qf5_pos(&qf5_char(CONV_NPC, home));
            for now in conv_nows(home) {
                assert_eq!(
                    conv_tick(home, far, near, now - 500, now),
                    start,
                    "tick at {now}: pinned"
                );
            }
        }

        // --- wr261204-y: input changes are published as `move_event` rows -------------

        mod move_events {
            use super::*;
            use crate::schema::MoveEvent;
            use game_core::{EncounterKind, MoveEventKind};
            use proptest::prelude::{prop, Just, ProptestConfig, Strategy};

            /// `(entity_id, zone_id, seq, kind, dir, from_x, from_y, from_slot_ms, prev_dir,
            /// accepted_at_ms)` of a `move_event` row.
            type EventCols = (
                u64,
                u32,
                u64,
                MoveEventKind,
                Direction,
                i32,
                i32,
                i64,
                Direction,
                i64,
            );

            /// The `move_event` table, writable: registered before the first reducer call.
            fn event_table(fx: &Fixture) -> Handle<'_, MoveEvent, u32> {
                fx.table_keyed::<MoveEvent, u32>("move_event", "zone_id", |r| r.zone_id)
                    .writable()
            }

            fn cols(e: &MoveEvent) -> EventCols {
                (
                    e.entity_id,
                    e.zone_id,
                    e.seq,
                    e.kind,
                    e.dir,
                    e.from_x,
                    e.from_y,
                    e.from_slot_ms,
                    e.prev_dir,
                    e.accepted_at_ms,
                )
            }

            /// Every published row's columns, in insertion order.
            fn all_cols(ev: &Handle<'_, MoveEvent, u32>) -> Vec<EventCols> {
                ev.rows().iter().map(cols).collect()
            }

            /// The kinds of every published row, in insertion order.
            fn kinds(ev: &Handle<'_, MoveEvent, u32>) -> Vec<MoveEventKind> {
                ev.rows().iter().map(|e| e.kind).collect()
            }

            /// The kinds of the rows published after the first `seen`.
            fn kinds_after(ev: &Handle<'_, MoveEvent, u32>, seen: usize) -> Vec<MoveEventKind> {
                ev.rows().iter().skip(seen).map(|e| e.kind).collect()
            }

            fn none() -> Vec<MoveEventKind> {
                Vec::new()
            }

            /// `input` from `a()` as `seq` at `at_ms`, accepted in one `move_intent` write with no
            /// `character` write and every other row of the world as it was. Returns the kinds
            /// the call published.
            fn accept(
                fx: &Fixture,
                w: &World<'_>,
                ev: &Handle<'_, MoveEvent, u32>,
                input: MoveInput,
                seq: u64,
                at_ms: i64,
            ) -> Vec<MoveEventKind> {
                let rest = w.all_but_intent(1);
                let seen = ev.rows().len();
                fx.reset_writes();
                assert_eq!(
                    step(fx, input, seq, at_ms),
                    Ok(()),
                    "{input:?} as seq {seq} at {at_ms} is accepted"
                );
                assert_eq!(
                    (fx.writes_to("move_intent"), fx.writes_to("character")),
                    (1, 0),
                    "{input:?} at {at_ms}: one move_intent write and no character write"
                );
                assert!(
                    w.all_but_intent(1) == rest,
                    "{input:?} at {at_ms}: every other row is left as it was"
                );
                kinds_after(ev, seen)
            }

            /// `release_move` from `a()` at `at_ms`, accepted. Returns the kinds it published.
            fn release(
                fx: &Fixture,
                ev: &Handle<'_, MoveEvent, u32>,
                at_ms: i64,
            ) -> Vec<MoveEventKind> {
                let seen = ev.rows().len();
                assert_eq!(w_release(fx, a(), at_ms), Ok(()), "release at {at_ms}");
                kinds_after(ev, seen)
            }

            /// A battle start's grant of the lock allowance to `a()` at `at_ms`, made as the
            /// module with stop kind `stop`. Returns the kinds it published.
            fn lock(
                fx: &Fixture,
                ev: &Handle<'_, MoveEvent, u32>,
                stop: MoveEventKind,
                at_ms: i64,
            ) -> Vec<MoveEventKind> {
                let seen = ev.rows().len();
                fx.run_as_at(w_module(), at(at_ms), |ctx| {
                    grant_lock_allowance(ctx, a(), stop)
                });
                kinds_after(ev, seen)
            }

            /// [`walker`] on `p` of zone 0 facing `facing`, idle, its event bucket empty
            /// (debt 4000) as of T0.
            fn empty_bucket_walker(w: &World<'_>, p: TilePos, facing: Direction) {
                walker(w, 0, p, facing, idle());
                w.set_intent(MoveIntent {
                    event_debt: 4_000,
                    event_debt_at_ms: T0,
                    ..seeded(0, p, facing, idle())
                });
            }

            // --- y.1: which accepted inputs publish ------------------------------------

            /// y.1 "insert a `move_event` for the first move after rest": one `Move`, in the
            /// call's one `move_intent` write, a bystander's rows untouched.
            #[test]
            fn the_first_move_after_rest_publishes_a_move_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                w.bystander(0);
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
            }

            /// y.1 "insert none for a steady step": a held step continuing the previous one is
            /// applied and publishes nothing.
            #[test]
            fn a_steady_step_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(2);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move],
                    "PRECONDITION: the first step publishes"
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 2, T0 + 200),
                    none(),
                    "the steady step publishes nothing"
                );
                assert_eq!(
                    row(&w).pos,
                    Some(ahead(p, d, 2)),
                    "the steady step is applied"
                );
            }

            /// y.1 "a move whose kind or direction differs from the previous one": a held step
            /// back the way the walker came publishes a `Move`.
            #[test]
            fn a_move_whose_direction_differs_publishes_a_move_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                w.bystander(0);
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(opposite(d)), 2, T0 + 200),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(row(&w).pos, Some(p), "the step back is applied");
            }

            /// y.1 "a move whose kind ... differs": `Step`, `Jump`, `Step` in one direction
            /// publishes all three, the second step because the move before it is a jump.
            #[test]
            fn a_move_after_a_jump_publishes_a_move_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(3);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Jump, 2, T0 + 200),
                    vec![MoveEventKind::Jump]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 3, T0 + 400),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(row(&w).pos, Some(ahead(p, d, 3)));
            }

            /// y.1 "insert a `move_event` for ... a turn".
            #[test]
            fn a_turn_publishes_a_turn_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(opposite(d)), 1, T0),
                    vec![MoveEventKind::Turn]
                );
            }

            /// y.1 "insert a `move_event` for ... the first bump of a run".
            #[test]
            fn the_first_bump_of_a_run_publishes_a_bump_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = bump_spot();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Bump]
                );
            }

            /// y.1 "insert none for ... a steady bump": held steps into the same wall after the
            /// first bump publish nothing.
            #[test]
            fn a_steady_bump_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = bump_spot();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Bump],
                    "PRECONDITION: the first bump publishes"
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 2, T0 + 200),
                    none()
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 3, T0 + 400),
                    none()
                );
            }

            /// y.1 "the first bump of a run": a press of the faced direction into the wall after
            /// a held bump starts a new run, so its bump publishes.
            #[test]
            fn a_press_into_the_wall_after_a_held_bump_publishes_a_bump_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = bump_spot();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Bump]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(d), 2, T0 + 200),
                    vec![MoveEventKind::Bump]
                );
            }

            /// y.1 "insert a `move_event` for ... a jump".
            #[test]
            fn a_jump_publishes_a_jump_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Jump, 1, T0),
                    vec![MoveEventKind::Jump]
                );
            }

            /// y.1 "`StopReleased` only while `stepped_since_press` is set, so a facing-direction
            /// tap publishes its stop": `Face(d)` facing `d` onto floor, then a release.
            #[test]
            fn a_facing_direction_tap_publishes_its_move_and_its_stop_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(row(&w).pos, Some(p.step(d)), "the press stepped");
                assert_eq!(
                    release(&fx, &ev, T0 + 100),
                    vec![MoveEventKind::StopReleased]
                );
            }

            /// y.1 "insert none for ... a tap-turn followed by a release": the turn publishes, the
            /// release publishes no stop.
            #[test]
            fn a_tap_turn_then_a_release_publishes_no_stop_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(opposite(d)), 1, T0),
                    vec![MoveEventKind::Turn]
                );
                assert_eq!(release(&fx, &ev, T0 + 100), none());
                assert_eq!(
                    row(&w).held,
                    None,
                    "PRECONDITION: the release let go of the direction"
                );
            }

            /// y.1 "a stop": a release with no direction held writes nothing and publishes
            /// nothing.
            #[test]
            fn a_release_with_nothing_held_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                fx.reset_writes();
                assert_eq!(release(&fx, &ev, T0), none());
                assert_eq!(fx.writes_to("move_intent"), 0);
            }

            /// y.1 "insert none for ... a refused input": a turn refused "too early" publishes
            /// nothing and leaves the ledger and every row as they were; the same turn accepted
            /// 100 ms later publishes.
            #[test]
            fn a_too_early_input_publishes_nothing_and_keeps_the_ledger_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(3);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(accept(&fx, &w, &ev, MoveInput::Step(d), 2, T0), none());
                assert_eq!(accept(&fx, &w, &ev, MoveInput::Step(d), 3, T0), none());
                let before = w.whole();
                let seen = ev.rows().len();
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(d)), 4, T0),
                    Err("too early".to_string())
                );
                assert_eq!(
                    kinds_after(&ev, seen),
                    none(),
                    "the refusal publishes nothing"
                );
                assert!(w.whole() == before, "the refusal changes no row");
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(opposite(d)), 4, T0 + 100),
                    vec![MoveEventKind::Turn],
                    "control: the turn accepted later publishes"
                );
            }

            /// y.1 "insert none for ... a refused input": a stale seq publishes nothing and
            /// changes no row; the next seq is accepted and publishes.
            #[test]
            fn a_stale_seq_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                let before = w.whole();
                let seen = ev.rows().len();
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(d)), 1, T0 + 300),
                    Err("stale seq".to_string())
                );
                assert_eq!(kinds_after(&ev, seen), none());
                assert!(w.whole() == before, "the refusal changes no row");
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(opposite(d)), 2, T0 + 300),
                    vec![MoveEventKind::Turn],
                    "control: the next seq publishes"
                );
            }

            /// y.1 "insert none for ... a refused input": an input refused by the battle lock
            /// publishes nothing; with one input of allowance the same input publishes.
            #[test]
            fn an_input_refused_by_the_battle_lock_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                w.battles.seed(&battle(
                    1,
                    a(),
                    crate::WILD_IDENTITY,
                    BattleOutcome::Ongoing,
                ));
                let before = w.whole();
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(d)), 1, T0),
                    Err(REJECT_IN_BATTLE.to_string())
                );
                assert_eq!(kinds(&ev), none());
                assert!(w.whole() == before, "the refusal changes no row");
                w.set_intent(MoveIntent {
                    lock_allowance: 1,
                    ..seeded(0, p, d, idle())
                });
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(opposite(d)), 1, T0),
                    vec![MoveEventKind::Turn],
                    "control: admitted by the allowance, the turn publishes"
                );
            }

            /// y.1 "insert none for ... a refused input": an input refused "effect pending"
            /// publishes nothing and changes no row.
            #[test]
            fn an_input_refused_effect_pending_publishes_nothing_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                let (_, _, dir) = deferred_warp(&fx, &w);
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move],
                    "PRECONDITION: the warp step publishes its move"
                );
                let before = w.whole();
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(dir)), 2, T0 + 249),
                    Err("effect pending".to_string())
                );
                assert_eq!(kinds(&ev), vec![MoveEventKind::Move]);
                assert!(w.whole() == before, "the refusal changes no row");
            }

            /// y.1 "a stop": a battle start's grant after a held step publishes the stop kind it
            /// is given, with the release's fields, and clears the hold.
            fn stop_after_a_held_step(stop: MoveEventKind) {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(lock(&fx, &ev, stop, T0 + 100), vec![stop]);
                let to = p.step(d);
                let want: Vec<EventCols> =
                    vec![(1, 0, 1, stop, d, to.x, to.y, T0 + 200, d, T0 + 100)];
                let mut got = all_cols(&ev);
                assert_eq!(got.split_off(1), want);
                assert_eq!(row(&w).held, None, "the grant clears the hold");
            }

            /// y.1 "a stop": a PvP start's grant after a held step publishes `StopLock`.
            #[test]
            fn a_battle_lock_after_a_held_step_publishes_stop_lock_wr261204_y1() {
                stop_after_a_held_step(MoveEventKind::StopLock);
            }

            /// y.1 "a stop": a wild start's grant after a held step publishes `StopEncounter`.
            #[test]
            fn a_wild_start_after_a_held_step_publishes_stop_encounter_wr261204_y1() {
                stop_after_a_held_step(MoveEventKind::StopEncounter);
            }

            /// y.1 "a stop": a battle start's grant to a character that stands publishes no stop.
            #[test]
            fn a_battle_start_publishes_no_stop_for_a_character_that_stands_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                for stop in [MoveEventKind::StopLock, MoveEventKind::StopEncounter] {
                    assert_eq!(lock(&fx, &ev, stop, T0), none(), "{stop:?}");
                }
            }

            /// y.1 "a stop": a grass step that starts a wild battle in the call publishes its
            /// `Move`, then the battle start's `StopEncounter`.
            #[test]
            fn a_grass_step_that_starts_a_battle_publishes_its_move_then_stop_encounter_wr261204_y1(
            ) {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (start, dir) = bt16_approach(true);
                let fx = fixture();
                let w = bt16_world(&fx, bt16_always());
                let ev = event_table(&fx);
                tt_walker(&w, start, idle());
                bt16_arm(&fx, &w, a(), 0);
                assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
                assert_eq!(
                    walker_anchors(&w),
                    1,
                    "PRECONDITION: the step started a battle"
                );
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move, MoveEventKind::StopEncounter]
                );
            }

            /// y.1 "a stop": a warp the step deferred publishes `StopWarp` when the tick takes it,
            /// in the zone left, from the warp tile at the end of the step's slot.
            #[test]
            fn a_deferred_warp_taken_by_the_tick_publishes_stop_warp_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                let (zone, warp, dir) = deferred_warp(&fx, &w);
                tick(&fx, zone, T0 + 250);
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move, MoveEventKind::StopWarp]
                );
                let want: Vec<EventCols> = vec![(
                    1,
                    zone,
                    1,
                    MoveEventKind::StopWarp,
                    dir,
                    warp.from.x,
                    warp.from.y,
                    T0 + 600,
                    dir,
                    T0 + 250,
                )];
                let mut got = all_cols(&ev);
                assert_eq!(got.split_off(1), want);
            }

            /// y.1 "a stop": a release before the deferred warp is taken publishes the stop; the
            /// tick that takes the warp publishes none.
            #[test]
            fn a_deferred_warp_after_a_release_publishes_no_stop_warp_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                let (zone, warp, _) = deferred_warp(&fx, &w);
                assert_eq!(
                    release(&fx, &ev, T0 + 100),
                    vec![MoveEventKind::StopReleased]
                );
                tick(&fx, zone, T0 + 250);
                assert_eq!(
                    row(&w).zone_id,
                    warp.to_zone,
                    "PRECONDITION: the tick took the warp"
                );
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move, MoveEventKind::StopReleased]
                );
            }

            /// y.1: under `MoveApply::Tick` no reducer publishes: `enqueue_move`, `set_move`, the
            /// tick's drain, `release_move` and a battle start's grant.
            #[test]
            fn under_tick_no_reducer_publishes_an_event_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Tick);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
                assert_eq!(
                    fx.run_as_at(a(), at(T0 + 10), |ctx| set_move(
                        ctx,
                        MoveInput::Face(opposite(d)),
                        2
                    )),
                    Ok(())
                );
                tick(&fx, 0, T0 + 100);
                assert_eq!(
                    w.character(1).acked_seq,
                    2,
                    "PRECONDITION: the tick drained the input"
                );
                assert_eq!(w_release(&fx, a(), T0 + 120), Ok(()));
                assert_eq!(step(&fx, MoveInput::Step(d), 3, T0 + 200), Ok(()));
                tick(&fx, 0, T0 + 300);
                fx.run_as_at(w_module(), at(T0 + 350), |ctx| {
                    grant_lock_allowance(ctx, a(), MoveEventKind::StopLock)
                });
                assert_eq!(kinds(&ev), none());
            }

            // --- y.3: the fields of a published row ---------------------------------------

            /// y.3 "set `from` and `from_slot_ms` to the tile and slot time the change begins
            /// at, `prev_dir` to the direction of the run that reached `from`": a first move
            /// from rest, its slot starting at a ready time 100 ms after the accept.
            #[test]
            fn a_first_move_from_rest_carries_its_tile_slot_and_facing_wr261204_y3() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let back = opposite(d);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, back, (T0 + 100, 0, None));
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 7, T0),
                    vec![MoveEventKind::Move]
                );
                let want: Vec<EventCols> = vec![(
                    1,
                    0,
                    7,
                    MoveEventKind::Move,
                    d,
                    p.x,
                    p.y,
                    T0 + 100,
                    back,
                    T0,
                )];
                assert_eq!(all_cols(&ev), want);
            }

            /// y.3 "a turn after three steady steps included": the `Turn` starts on the tile
            /// three steps on, at the turn's slot start, `prev_dir` the walk's direction.
            #[test]
            fn a_turn_after_three_steady_steps_starts_three_tiles_on_wr261204_y3() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(3);
                let t = opposite(d);
                let running: LastSlot = (T0 - 200, 200, Some(MoveKind::Step(d)));
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, running);
                w.set_intent(MoveIntent {
                    held: Some(d),
                    held_until_ms: T0 + 2_000,
                    ..seeded(0, p, d, running)
                });
                for (seq, at_ms) in [(1u64, T0), (2, T0 + 200), (3, T0 + 400)] {
                    assert_eq!(
                        accept(&fx, &w, &ev, MoveInput::Step(d), seq, at_ms),
                        none(),
                        "steady step {seq}"
                    );
                }
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(t), 4, T0 + 450),
                    vec![MoveEventKind::Turn]
                );
                let to = ahead(p, d, 3);
                let want: Vec<EventCols> = vec![(
                    1,
                    0,
                    4,
                    MoveEventKind::Turn,
                    t,
                    to.x,
                    to.y,
                    T0 + 600,
                    d,
                    T0 + 450,
                )];
                assert_eq!(all_cols(&ev), want);
            }

            /// y.3 "for a stop `from` to the stop tile and `from_slot_ms` to the end of the last
            /// slot": a release after a step and a steady step.
            #[test]
            fn a_stop_carries_the_stop_tile_and_the_last_slots_end_wr261204_y3() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(2);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 2, T0 + 100),
                    none()
                );
                assert_eq!(
                    release(&fx, &ev, T0 + 150),
                    vec![MoveEventKind::StopReleased]
                );
                let to = ahead(p, d, 2);
                let want: Vec<EventCols> = vec![
                    (1, 0, 1, MoveEventKind::Move, d, p.x, p.y, T0, d, T0),
                    (
                        1,
                        0,
                        2,
                        MoveEventKind::StopReleased,
                        d,
                        to.x,
                        to.y,
                        T0 + 400,
                        d,
                        T0 + 150,
                    ),
                ];
                assert_eq!(all_cols(&ev), want);
            }

            /// y.3: a step onto a warp tile that arrives in the call publishes its `Move` from the
            /// approach tile, then a `StopWarp` in the zone left, from the warp tile at the end of
            /// the step's slot.
            #[test]
            fn a_warp_step_publishes_its_move_then_a_stop_warp_in_the_zone_left_wr261204_y3() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (zone, warp, start, dir) = sr10_warp();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, zone, start, dir, idle());
                assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
                assert_eq!(
                    row(&w).zone_id,
                    warp.to_zone,
                    "PRECONDITION: the step arrived"
                );
                let want: Vec<EventCols> = vec![
                    (
                        1,
                        zone,
                        1,
                        MoveEventKind::Move,
                        dir,
                        start.x,
                        start.y,
                        T0,
                        dir,
                        T0,
                    ),
                    (
                        1,
                        zone,
                        1,
                        MoveEventKind::StopWarp,
                        dir,
                        warp.from.x,
                        warp.from.y,
                        T0 + 200,
                        dir,
                        T0,
                    ),
                ];
                assert_eq!(all_cols(&ev), want);
            }

            // --- y.2: the event bucket ----------------------------------------------------

            /// y.2 "20 alternating taps inside one second": every accepted tap is applied, and
            /// the published `Turn`s are exactly those a bucket of burst 4 refilled at 3 a second
            /// pays for. A tap refused "too early" is skipped.
            #[test]
            fn twenty_alternating_taps_publish_what_the_bucket_pays_for_wr261204_y2() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, _) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, Direction::West, idle());
                let mut accepted: Vec<(u64, i64)> = Vec::new();
                for (k, seq) in (0..20i64).zip(1u64..) {
                    let at_ms = T0 + 50 * k;
                    let dir = opposite(row(&w).facing);
                    match step(&fx, MoveInput::Face(dir), seq, at_ms) {
                        Ok(()) => {
                            let r = row(&w);
                            assert_eq!(
                                (r.last_input_seq, r.facing),
                                (seq, dir),
                                "tap {seq} is applied"
                            );
                            accepted.push((seq, at_ms));
                        }
                        Err(e) => assert_eq!(e, "too early", "tap {seq}"),
                    }
                    assert_eq!(w_release(&fx, a(), at_ms + 25), Ok(()), "release {seq}");
                }
                // 4000 of credit; an event costs 1000; 3 earned back per millisecond.
                let (mut debt, mut debt_at) = (0i64, 0i64);
                let mut paid: Vec<u64> = Vec::new();
                for &(seq, at_ms) in &accepted {
                    let settled = (debt - 3 * (at_ms - debt_at)).max(0);
                    debt_at = at_ms;
                    if settled + 1_000 <= 4_000 {
                        debt = settled + 1_000;
                        paid.push(seq);
                    } else {
                        debt = settled;
                    }
                }
                assert!(
                    paid.len() < accepted.len(),
                    "PRECONDITION: the taps outrun the bucket ({} of {})",
                    paid.len(),
                    accepted.len()
                );
                let got: Vec<(MoveEventKind, u64)> =
                    ev.rows().iter().map(|e| (e.kind, e.seq)).collect();
                let want: Vec<(MoveEventKind, u64)> =
                    paid.iter().map(|&s| (MoveEventKind::Turn, s)).collect();
                assert_eq!(got, want);
            }

            /// y.2 "3 s held into a wall emits one `Bump`, and the `Turn` and the first `Move`
            /// away after it are both published".
            #[test]
            fn three_seconds_held_into_a_wall_publish_one_bump_then_the_turn_and_move_away_wr261204_y2(
            ) {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = bump_spot();
                let away = plain_step_from(p);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                for (k, seq) in (0..15i64).zip(1u64..) {
                    let want = if k == 0 {
                        vec![MoveEventKind::Bump]
                    } else {
                        none()
                    };
                    assert_eq!(
                        accept(&fx, &w, &ev, MoveInput::Step(d), seq, T0 + 200 * k),
                        want,
                        "bump {seq}"
                    );
                }
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(away), 16, T0 + 3_000),
                    vec![MoveEventKind::Turn]
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(away), 17, T0 + 3_150),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    kinds(&ev),
                    vec![
                        MoveEventKind::Bump,
                        MoveEventKind::Turn,
                        MoveEventKind::Move
                    ]
                );
                assert_eq!(row(&w).pos, Some(p.step(away)));
            }

            /// y.2 "Step → release → `Face(d′)` publishes one exempt event": with the bucket
            /// empty (debt 4000) and no time to refill, a steady step in an open run, a release
            /// and a turn publish only the `StopReleased`; the turn is skipped and still applied.
            #[test]
            fn step_release_turn_on_an_empty_bucket_publishes_only_the_stop_wr261204_y2() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let t = opposite(d);
                let running: LastSlot = (T0 - 200, 200, Some(MoveKind::Step(d)));
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, running);
                w.set_intent(MoveIntent {
                    held: Some(d),
                    held_until_ms: T0 + 2_000,
                    event_debt: 4_000,
                    event_debt_at_ms: T0,
                    ..seeded(0, p, d, running)
                });
                assert_eq!(accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0), none());
                assert_eq!(release(&fx, &ev, T0), vec![MoveEventKind::StopReleased]);
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Face(t), 2, T0),
                    none(),
                    "the turn is skipped"
                );
                let r = row(&w);
                assert_eq!(
                    (r.facing, r.last_input_seq, r.prev_kind),
                    (t, 2, Some(MoveKind::Turn(t))),
                    "the skipped turn is applied"
                );
                assert_eq!(kinds(&ev), vec![MoveEventKind::StopReleased]);
            }

            /// y.2 "publish every stop": with the bucket empty a step from rest is skipped and
            /// still applied, and a battle start's `StopLock` after it is published.
            #[test]
            fn a_stop_is_published_on_an_empty_bucket_wr261204_y2() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                empty_bucket_walker(&w, p, d);
                assert_eq!(accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0), none());
                assert_eq!(row(&w).pos, Some(p.step(d)), "the skipped step is applied");
                assert_eq!(
                    lock(&fx, &ev, MoveEventKind::StopLock, T0),
                    vec![MoveEventKind::StopLock]
                );
            }

            // --- the zone, the facing, a lapsed hold, a lock, an arrival --------------------

            /// `(run_open, stepped_since_press, event_debt, event_debt_at_ms)` of a row.
            fn ledger_cols(r: &MoveIntent) -> (bool, bool, u16, i64) {
                (
                    r.run_open,
                    r.stepped_since_press,
                    r.event_debt,
                    r.event_debt_at_ms,
                )
            }

            /// A walkable zone-1 tile with no warp and no encounter, and a direction whose step
            /// lands on another such tile.
            fn zone1_quiet_step() -> (TilePos, Direction) {
                let map = crate::content_cache::cached_zone_tile_map(1).expect("zone 1 map");
                let quiet = |p: TilePos| {
                    map.is_walkable(p)
                        && map.warp_at(p).is_none()
                        && map.encounter_kind_at(p) == EncounterKind::None
                };
                (0..map.height)
                    .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
                    .filter(|&p| quiet(p))
                    .find_map(|p| {
                        DIRS.iter()
                            .find_map(|&d| quiet(p.step(d)).then_some((p, d)))
                    })
                    .expect("zone 1 has two quiet tiles side by side")
            }

            /// A plain zone-0 tile whose step towards `d` lands on a plain tile.
            fn plain_step_towards(d: Direction) -> TilePos {
                let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
                (0..map.height)
                    .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
                    .find(|&p| zone0_plain(p) && zone0_plain(p.step(d)))
                    .expect("zone 0 has a plain step in each direction")
            }

            /// y.3 "`zone_id`": a walker in zone 1 publishes its `Move` and its `StopReleased`
            /// with `zone_id` 1.
            #[test]
            fn events_carry_the_walkers_zone_other_than_zone_0_wr261204_y3() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = zone1_quiet_step();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 1, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    release(&fx, &ev, T0 + 100),
                    vec![MoveEventKind::StopReleased]
                );
                let to = p.step(d);
                let want: Vec<EventCols> = vec![
                    (1, 1, 1, MoveEventKind::Move, d, p.x, p.y, T0, d, T0),
                    (
                        1,
                        1,
                        1,
                        MoveEventKind::StopReleased,
                        d,
                        to.x,
                        to.y,
                        T0 + 200,
                        d,
                        T0 + 100,
                    ),
                ];
                assert_eq!(all_cols(&ev), want);
            }

            /// A walker facing away from `d` steps towards `d` and lets go: the `Move` turns from
            /// the old facing to `d`, and the stop's `dir` and `prev_dir` are both `d`.
            fn stop_faces_the_walk(d: Direction) {
                let _mode = pin_move_apply(MoveApply::Accept);
                let p = plain_step_towards(d);
                let back = opposite(d);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, back, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move],
                    "{d:?}"
                );
                assert_eq!(
                    release(&fx, &ev, T0 + 100),
                    vec![MoveEventKind::StopReleased],
                    "{d:?}"
                );
                let to = p.step(d);
                let want: Vec<EventCols> = vec![
                    (1, 0, 1, MoveEventKind::Move, d, p.x, p.y, T0, back, T0),
                    (
                        1,
                        0,
                        1,
                        MoveEventKind::StopReleased,
                        d,
                        to.x,
                        to.y,
                        T0 + 200,
                        d,
                        T0 + 100,
                    ),
                ];
                assert_eq!(all_cols(&ev), want, "{d:?}");
            }

            /// y.3 "`dir` ... (the facing, for a jump or a stop) and `prev_dir`": a stop after a
            /// walk east and a stop after a walk north each face the walk.
            #[test]
            fn a_stop_faces_the_direction_walked_east_and_north_wr261204_y3() {
                stop_faces_the_walk(Direction::East);
                stop_faces_the_walk(Direction::North);
            }

            /// y.1 "a stop": a warp deferred by a step is taken by the next input that finds it
            /// due. That input is spent on the arrival; the `StopWarp` is published in the zone
            /// left, from the warp tile at the end of the step's slot, carrying that input's seq,
            /// and the character stands in the destination zone.
            #[test]
            fn a_deferred_warp_taken_by_an_input_publishes_stop_warp_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                let (zone, warp, dir) = deferred_warp(&fx, &w);
                assert_ne!(zone, warp.to_zone, "PRECONDITION: the warp leaves its zone");
                assert_eq!(
                    step(&fx, MoveInput::Face(opposite(dir)), 2, T0 + 250),
                    Ok(())
                );
                let want: Vec<EventCols> = vec![
                    (
                        1,
                        zone,
                        1,
                        MoveEventKind::Move,
                        dir,
                        warp.from.step(opposite(dir)).x,
                        warp.from.step(opposite(dir)).y,
                        T0 + 400,
                        dir,
                        T0,
                    ),
                    (
                        1,
                        zone,
                        2,
                        MoveEventKind::StopWarp,
                        dir,
                        warp.from.x,
                        warp.from.y,
                        T0 + 600,
                        dir,
                        T0 + 250,
                    ),
                ];
                assert_eq!(all_cols(&ev), want);
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y),
                    (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
                    "the character stands in the destination zone"
                );
                let r = row(&w);
                assert_eq!(
                    (r.zone_id, r.pos, r.facing, r.last_input_seq),
                    (warp.to_zone, Some(warp.to_tile), dir, 2),
                    "the input is spent on the arrival, its seq accepted"
                );
            }

            /// y.1 "a stop": a release after the hold lapsed (2001 ms after the step that set it)
            /// publishes nothing and charges nothing; it clears the hold and closes the ledger.
            #[test]
            fn a_release_after_the_hold_lapsed_publishes_no_stop_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                let before = row(&w);
                assert_eq!(
                    (
                        before.held,
                        before.held_until_ms,
                        before.stepped_since_press
                    ),
                    (Some(d), T0 + 2_000, true),
                    "PRECONDITION: the step holds to T0 + 2000 with a step since the press"
                );
                assert_eq!(release(&fx, &ev, T0 + 2_001), none());
                let r = row(&w);
                assert_eq!(r.held, None, "the release clears the hold");
                assert_eq!(
                    ledger_cols(&r),
                    (false, false, before.event_debt, before.event_debt_at_ms)
                );
                assert_eq!(kinds(&ev), vec![MoveEventKind::Move]);
            }

            /// y.1 "a stop": a release at the last millisecond of the hold (2000 ms after the step)
            /// publishes `StopReleased`.
            #[test]
            fn a_release_at_the_end_of_the_hold_publishes_its_stop_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(
                    release(&fx, &ev, T0 + 2_000),
                    vec![MoveEventKind::StopReleased]
                );
                assert_eq!(row(&w).held, None);
            }

            /// `Step(d)` from rest at T0 and a steady `Step(d)` at T0 + 200 (the hold then runs
            /// to T0 + 2200), then the bucket emptied (debt 4000) as of `at_ms` and a `Step` back
            /// the way the walker came at `at_ms`. Returns what that step published.
            fn turn_away_from_an_open_run_at(
                fx: &Fixture,
                w: &World<'_>,
                ev: &Handle<'_, MoveEvent, u32>,
                p: TilePos,
                d: Direction,
                at_ms: i64,
            ) -> Vec<MoveEventKind> {
                assert_eq!(
                    accept(fx, w, ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(accept(fx, w, ev, MoveInput::Step(d), 2, T0 + 200), none());
                let r = row(w);
                assert_eq!(
                    (r.pos, r.run_open, r.held, r.held_until_ms),
                    (Some(ahead(p, d, 2)), true, Some(d), T0 + 2_200),
                    "PRECONDITION: two tiles on, a run is open under a hold to T0 + 2200"
                );
                w.set_intent(MoveIntent {
                    event_debt: 4_000,
                    event_debt_at_ms: at_ms,
                    ..row(w)
                });
                accept(fx, w, ev, MoveInput::Step(opposite(d)), 3, at_ms)
            }

            /// y.2 "the one change that ends a held run" is exempt only while the hold is in
            /// force: 2001 ms after the last step the run is closed, so a step away on an empty
            /// bucket is not exempt, publishes nothing, and is applied all the same.
            #[test]
            fn a_lapsed_hold_closes_the_run_so_a_step_away_is_not_exempt_wr261204_y2() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(2);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    turn_away_from_an_open_run_at(&fx, &w, &ev, p, d, T0 + 2_201),
                    none()
                );
                let r = row(&w);
                assert_eq!(r.pos, Some(ahead(p, d, 1)), "the skipped step is applied");
                assert_eq!(ledger_cols(&r), (false, true, 4_000, T0 + 2_201));
                assert_eq!(kinds(&ev), vec![MoveEventKind::Move]);
            }

            /// y.2: the same step away at the last millisecond of the hold (2000 ms after the
            /// last step) ends the open run, so it is exempt and published on an empty bucket.
            #[test]
            fn a_step_away_while_the_hold_is_in_force_is_exempt_wr261204_y2() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(2);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    turn_away_from_an_open_run_at(&fx, &w, &ev, p, d, T0 + 2_200),
                    vec![MoveEventKind::Move]
                );
                let r = row(&w);
                assert_eq!(r.pos, Some(ahead(p, d, 1)));
                assert_eq!(ledger_cols(&r), (true, true, 4_000, T0 + 2_200));
            }

            /// y.1: a step made under a battle's lock allowance after the lock's stop publishes
            /// one `Move` (nothing is held, so it is not steady), and a release after it writes
            /// nothing and publishes nothing.
            #[test]
            fn a_move_under_the_battle_lock_publishes_a_move_and_no_stop_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(2);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 1, T0),
                    vec![MoveEventKind::Move]
                );
                w.battles.seed(&battle(
                    1,
                    a(),
                    crate::WILD_IDENTITY,
                    BattleOutcome::Ongoing,
                ));
                assert_eq!(
                    lock(&fx, &ev, MoveEventKind::StopLock, T0 + 100),
                    vec![MoveEventKind::StopLock]
                );
                assert!(
                    row(&w).lock_allowance >= 1,
                    "PRECONDITION: the lock admits a further input"
                );
                assert_eq!(
                    accept(&fx, &w, &ev, MoveInput::Step(d), 2, T0 + 200),
                    vec![MoveEventKind::Move]
                );
                assert_eq!(row(&w).pos, Some(ahead(p, d, 2)), "the step is applied");
                fx.reset_writes();
                assert_eq!(release(&fx, &ev, T0 + 300), none());
                assert_eq!(fx.writes_to("move_intent"), 0, "the release writes nothing");
                let got: Vec<(MoveEventKind, u64)> =
                    ev.rows().iter().map(|e| (e.kind, e.seq)).collect();
                assert_eq!(
                    got,
                    vec![
                        (MoveEventKind::Move, 1),
                        (MoveEventKind::StopLock, 1),
                        (MoveEventKind::Move, 2)
                    ]
                );
            }

            /// y.1 "a relocation ... publishes nothing": the tick that takes a relocation from a
            /// walker with a run open under a hold closes the ledger, leaves the bucket's debt
            /// and its stamp as they were, and publishes no event.
            #[test]
            fn a_relocation_taken_by_the_tick_closes_the_ledger_and_keeps_the_bucket_wr261204_y1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                w.set_intent(MoveIntent {
                    run_open: true,
                    stepped_since_press: true,
                    event_debt: 2_500,
                    event_debt_at_ms: T0 - 300,
                    held: Some(d),
                    held_until_ms: T0 + 2_000,
                    pending_relocation: wo_request(),
                    ..seeded(0, p, d, idle())
                });
                tick(&fx, 0, T0);
                let r = row(&w);
                assert_eq!(
                    (r.pending_relocation, r.pos),
                    (None, Some(TilePos { x: 8, y: 3 })),
                    "PRECONDITION: the tick took the relocation"
                );
                assert_eq!(ledger_cols(&r), (false, false, 2_500, T0 - 300));
                assert_eq!(kinds(&ev), none());
            }

            // --- y13.1: a departure other than by a warp publishes a leave ------------------

            /// The time of the departure under test: equal to no seeded field.
            const LEAVE_AT: i64 = T0 + 4_321;

            /// Player `a()` (entity 1) published in `zone` on (2, 1) facing West, acked 4, its slot
            /// stamped 5 s before T0; its intent row (seq 4) holds the whiteout's request for
            /// zone 0 (8, 3).
            fn whited_out(w: &World<'_>, zone: u32) {
                w.join(
                    a(),
                    1,
                    Character {
                        zone_id: zone,
                        tile_x: 2,
                        tile_y: 1,
                        facing: Direction::West,
                        acked_seq: 4,
                        move_started_at_ms: T0 - 5_000,
                        ..character(1, vec![], ActionState::Idle)
                    },
                );
                w.set_intent(MoveIntent {
                    pending_relocation: wo_request(),
                    ..intent(1, vec![], 4)
                });
            }

            /// The tick of zone 1 at `LEAVE_AT` relocates the whited-out walker into zone 0 and
            /// publishes exactly one `Leave`: zone 1 (the zone left), the row's tile, facing and
            /// ack, both times the tick's; no further presence write.
            fn relocation_publishes_one_leave(mode: MoveApply) {
                let _mode = pin_move_apply(mode);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                whited_out(&w, 1);
                tick(&fx, 1, LEAVE_AT);
                assert_eq!(
                    wo_stands(&w, 1).0,
                    0,
                    "PRECONDITION: {mode:?}: the tick relocated the character into zone 0"
                );
                assert_eq!(tick_writes(&fx), (1, 1), "{mode:?}: one write each");
                let want: Vec<EventCols> = vec![(
                    1,
                    1,
                    4,
                    MoveEventKind::Leave,
                    Direction::West,
                    2,
                    1,
                    LEAVE_AT,
                    Direction::West,
                    LEAVE_AT,
                )];
                assert_eq!(all_cols(&ev), want, "{mode:?}");
            }

            /// y13.1 "a whiteout's return to the healer": a relocation into another zone publishes
            /// one leave in the zone left, dated the tick's time.
            #[test]
            fn a_relocation_into_another_zone_publishes_one_leave_in_the_zone_left_wr261204_y13_1()
            {
                relocation_publishes_one_leave(MoveApply::Accept);
            }

            /// y13.1: the same leave under `MoveApply::Tick` (a leave is not an input change).
            #[test]
            fn under_tick_a_relocation_into_another_zone_publishes_one_leave_wr261204_y13_1() {
                relocation_publishes_one_leave(MoveApply::Tick);
            }

            /// y13.1: the leave is read from the public row, never the private walk state, which
            /// differs from it in zone, tile, facing and seq.
            #[test]
            fn a_relocations_leave_carries_the_rows_columns_not_the_private_walk_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                whited_out(&w, 1);
                w.set_intent(MoveIntent {
                    pos: Some(TilePos { x: 5, y: 6 }),
                    zone_id: 2,
                    facing: Direction::North,
                    pending_relocation: wo_request(),
                    ..intent(1, vec![], 9)
                });
                tick(&fx, 1, LEAVE_AT);
                let want: Vec<EventCols> = vec![(
                    1,
                    1,
                    4,
                    MoveEventKind::Leave,
                    Direction::West,
                    2,
                    1,
                    LEAVE_AT,
                    Direction::West,
                    LEAVE_AT,
                )];
                assert_eq!(all_cols(&ev), want);
            }

            /// y13.1: a relocation inside the row's zone leaves no zone and publishes no event.
            #[test]
            fn a_relocation_inside_the_rows_zone_publishes_no_event_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                whited_out(&w, 0);
                tick(&fx, 0, LEAVE_AT);
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y),
                    (0, 8, 3),
                    "PRECONDITION: the tick took the relocation"
                );
                assert_eq!(kinds(&ev), none());
            }

            /// y13.1 "a leave is not budgeted": a relocation's leave spends no event token; the
            /// ledger is closed as any relocation closes it and the bucket is left as it was.
            #[test]
            fn a_relocations_leave_spends_no_event_token_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                whited_out(&w, 1);
                w.set_intent(MoveIntent {
                    run_open: true,
                    stepped_since_press: true,
                    event_debt: 2_500,
                    event_debt_at_ms: T0 - 300,
                    pending_relocation: wo_request(),
                    ..intent(1, vec![], 4)
                });
                tick(&fx, 1, LEAVE_AT);
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Leave],
                    "PRECONDITION: the relocation published its leave"
                );
                assert_eq!(ledger_cols(&row(&w)), (false, false, 2_500, T0 - 300));
            }

            /// y13.1 "none for a door's zone change": a warp taken by the step that reaches it
            /// publishes its `Move` and `StopWarp` and no `Leave`.
            #[test]
            fn a_warp_taken_at_accept_publishes_no_leave_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (zone, warp, start, dir) = sr10_warp();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, zone, start, dir, idle());
                assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
                assert_ne!(zone, warp.to_zone, "PRECONDITION: the warp leaves its zone");
                assert_eq!(
                    w.character(1).zone_id,
                    warp.to_zone,
                    "PRECONDITION: the step arrived"
                );
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move, MoveEventKind::StopWarp]
                );
            }

            /// y13.1 "none for a door's zone change": a deferred warp taken by the tick publishes
            /// its `Move` and `StopWarp` and no `Leave`.
            #[test]
            fn a_deferred_warp_taken_by_the_tick_publishes_no_leave_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                let (zone, warp, _) = deferred_warp(&fx, &w);
                tick(&fx, zone, T0 + 250);
                assert_ne!(zone, warp.to_zone, "PRECONDITION: the warp leaves its zone");
                assert_eq!(
                    w.character(1).zone_id,
                    warp.to_zone,
                    "PRECONDITION: the tick took the warp"
                );
                assert_eq!(
                    kinds(&ev),
                    vec![MoveEventKind::Move, MoveEventKind::StopWarp]
                );
            }

            /// y13.1 "none for a door's zone change": under `MoveApply::Tick` a queued step the
            /// tick takes onto a warp publishes no event, a `Leave` included.
            #[test]
            fn under_tick_a_warp_taken_by_the_tick_publishes_no_event_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Tick);
                let (zone, warp, start, dir) = sr10_warp();
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, zone, start, dir, idle());
                assert_eq!(step(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
                tick(&fx, zone, T0 + 100);
                assert_ne!(zone, warp.to_zone, "PRECONDITION: the warp leaves its zone");
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y),
                    (warp.to_zone, warp.to_tile.x, warp.to_tile.y),
                    "PRECONDITION: the tick took the warp"
                );
                assert_eq!(kinds(&ev), none());
            }

            /// y13.1: `publish_leave` for a character row inserts exactly that row's leave, dated
            /// the call's time, and writes no presence row; a bystander publishes nothing.
            #[test]
            fn publish_leave_for_a_character_row_inserts_its_one_leave_wr261204_y13_1() {
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                w.bystander(0);
                whited_out(&w, 1);
                fx.reset_writes();
                fx.run_as_at(w_module(), at(LEAVE_AT), |ctx| {
                    crate::movement::publish_leave(ctx, 1)
                });
                let want: Vec<EventCols> = vec![(
                    1,
                    1,
                    4,
                    MoveEventKind::Leave,
                    Direction::West,
                    2,
                    1,
                    LEAVE_AT,
                    Direction::West,
                    LEAVE_AT,
                )];
                assert_eq!(all_cols(&ev), want);
                assert_eq!(
                    tick_writes(&fx),
                    (0, 0),
                    "a leave writes no character or move_intent row"
                );
            }

            /// y13.1: `publish_leave` for an entity with no `character` row writes nothing, though
            /// another character is in the game.
            #[test]
            fn publish_leave_without_a_character_row_writes_nothing_wr261204_y13_1() {
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                w.bystander(0);
                fx.run_as_at(w_module(), at(LEAVE_AT), |ctx| {
                    crate::movement::publish_leave(ctx, 1)
                });
                assert_eq!(kinds(&ev), none());
            }

            /// y13.1 "a reconnect into another zone" by an account move: `move_position` with a
            /// source in the game publishes one leave for the source's character, in its zone,
            /// from its row, dated the move's time.
            #[test]
            fn an_account_move_of_a_source_in_the_game_publishes_one_leave_wr261204_y13_1() {
                let fx = fixture();
                let (w, _saved) = lpw42_world(&fx);
                let ev = event_table(&fx);
                lpw42_live(&w, a());
                fx.run_as_at(b(), at(LEAVE_AT), |ctx| {
                    crate::movement::move_position(ctx, a(), b())
                });
                assert!(
                    w.chars.rows().iter().all(|c| c.entity_id != LPW42_ENTITY),
                    "PRECONDITION: the source's character is deleted"
                );
                let want: Vec<EventCols> = vec![(
                    LPW42_ENTITY,
                    1,
                    6,
                    MoveEventKind::Leave,
                    Direction::West,
                    5,
                    7,
                    LEAVE_AT,
                    Direction::West,
                    LEAVE_AT,
                )];
                assert_eq!(all_cols(&ev), want);
            }

            /// y13.1: `move_position` with a source not in the game leaves no zone and publishes
            /// nothing, though another character is in the game.
            #[test]
            fn an_account_move_of_a_source_not_in_the_game_publishes_nothing_wr261204_y13_1() {
                let fx = fixture();
                let (w, _saved) = lpw42_world(&fx);
                let ev = event_table(&fx);
                w.bystander(1);
                fx.run_as_at(b(), at(LEAVE_AT), |ctx| {
                    crate::movement::move_position(ctx, a(), b())
                });
                assert_eq!(kinds(&ev), none());
            }

            /// y13.1: `join_game` leaves no zone and publishes no event.
            #[test]
            fn join_game_publishes_no_event_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let fx = fixture();
                let (w, _saved) = sr11_world(&fx);
                let ev = event_table(&fx);
                assert_eq!(sr11_join(&fx, a()), Ok(()));
                assert!(
                    w.players.rows().iter().any(|p| p.identity == a()),
                    "PRECONDITION: the join put a() in the game"
                );
                assert_eq!(kinds(&ev), none());
            }

            /// y13.1: a load placement into another zone publishes one leave for the zone left,
            /// from the row, dated the call's time.
            #[cfg(feature = "load_test_zones")]
            #[test]
            fn a_load_placement_into_another_zone_publishes_one_leave_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    fx.run_as_at(a(), at(LEAVE_AT), |ctx| {
                        crate::movement::dev_place_character(ctx, 1, 10_042, TilePos { x: 1, y: 1 })
                    }),
                    Ok(())
                );
                let want: Vec<EventCols> = vec![(
                    1,
                    0,
                    0,
                    MoveEventKind::Leave,
                    d,
                    p.x,
                    p.y,
                    LEAVE_AT,
                    d,
                    LEAVE_AT,
                )];
                assert_eq!(all_cols(&ev), want);
            }

            /// y13.1: a load placement inside the character's zone publishes no event.
            #[cfg(feature = "load_test_zones")]
            #[test]
            fn a_load_placement_inside_the_zone_publishes_no_event_wr261204_y13_1() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                walker(&w, 0, p, d, idle());
                assert_eq!(
                    fx.run_as_at(a(), at(LEAVE_AT), |ctx| {
                        crate::movement::dev_place_character(ctx, 1, 0, p.step(d))
                    }),
                    Ok(())
                );
                let c = w.character(1);
                assert_eq!(
                    (c.zone_id, c.tile_x, c.tile_y),
                    (0, p.step(d).x, p.step(d).y),
                    "PRECONDITION: the placement moved the character"
                );
                assert_eq!(kinds(&ev), none());
            }

            // --- y.6: exempt events are bounded by the moves -------------------------------

            /// One operation of the property's walker.
            #[derive(Debug, Clone, Copy)]
            enum Op {
                Step(Direction),
                Face(Direction),
                Jump,
                Release,
            }

            /// An accepted operation: whether it moved the private tile, and how many of the
            /// rows it published were stops or events the shadow bucket could not pay for.
            struct Done {
                moved: bool,
                exempt: usize,
            }

            /// The walker's event bucket as the published rows spend it: 3 earned back per
            /// millisecond up to 4000 of credit, 1000 an event.
            struct Shadow {
                debt: i64,
                at_ms: i64,
            }

            impl Shadow {
                /// Spend one event at `at_ms`; whether the bucket could pay for it.
                fn pays(&mut self, at_ms: i64) -> bool {
                    let settled = (self.debt - 3 * (at_ms - self.at_ms).max(0)).max(0);
                    self.at_ms = at_ms;
                    self.debt = (settled + 1_000).min(4_000);
                    settled + 1_000 <= 4_000
                }
            }

            fn zone0_map() -> &'static game_core::TileMap {
                crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map")
            }

            /// A walkable zone-0 tile with no warp and no encounter.
            fn safe(p: TilePos) -> bool {
                let map = zone0_map();
                map.is_walkable(p)
                    && map.warp_at(p).is_none()
                    && map.encounter_kind_at(p) == EncounterKind::None
            }

            /// The tile `op` would move a walker on `pos` facing `facing` onto, if any.
            fn landing(op: Op, pos: TilePos, facing: Direction) -> Option<TilePos> {
                match op {
                    Op::Step(d) => Some(pos.step(d)),
                    Op::Face(d) if d == facing => Some(pos.step(d)),
                    Op::Jump => Some(pos.step(facing)),
                    Op::Face(_) | Op::Release => None,
                }
            }

            fn is_stop(k: MoveEventKind) -> bool {
                matches!(
                    k,
                    MoveEventKind::StopReleased
                        | MoveEventKind::StopLock
                        | MoveEventKind::StopWarp
                        | MoveEventKind::StopEncounter
                )
            }

            /// Run `ops` (each with its time) through the reducers for `a()`, whose bucket the
            /// caller seeded empty as of T0. An op that would land on a warp or an encounter tile
            /// is skipped, and so is an input refused "too early" (which must publish nothing);
            /// any other refusal is an error. Returns each accepted op's record.
            fn run_ops(
                fx: &Fixture,
                w: &World<'_>,
                ev: &Handle<'_, MoveEvent, u32>,
                ops: &[(Op, i64)],
            ) -> Result<Vec<Done>, String> {
                let mut shadow = Shadow {
                    debt: 4_000,
                    at_ms: T0,
                };
                let mut done = Vec::new();
                let mut seq = 0u64;
                for &(op, at_ms) in ops {
                    let before = row(w);
                    let pos = before.pos.ok_or("the walker has a private tile")?;
                    if landing(op, pos, before.facing)
                        .is_some_and(|t| zone0_map().is_walkable(t) && !safe(t))
                    {
                        continue;
                    }
                    let seen = ev.rows().len();
                    let input = match op {
                        Op::Step(d) => Some(MoveInput::Step(d)),
                        Op::Face(d) => Some(MoveInput::Face(d)),
                        Op::Jump => Some(MoveInput::Jump),
                        Op::Release => None,
                    };
                    let result = match input {
                        Some(input) => {
                            seq += 1;
                            step(fx, input, seq, at_ms)
                        }
                        None => w_release(fx, a(), at_ms),
                    };
                    let fresh = kinds_after(ev, seen);
                    match result {
                        Ok(()) => {}
                        Err(e) if e == "too early" => {
                            if !fresh.is_empty() {
                                return Err(format!(
                                    "{op:?} at {at_ms}: refused, published {fresh:?}"
                                ));
                            }
                            continue;
                        }
                        Err(e) => return Err(format!("{op:?} at {at_ms}: refused {e:?}")),
                    }
                    let mut exempt = 0;
                    for &k in &fresh {
                        let paid = shadow.pays(at_ms);
                        if is_stop(k) || !paid {
                            exempt += 1;
                        }
                    }
                    let moved = row(w).pos != Some(pos);
                    done.push(Done { moved, exempt });
                }
                Ok(done)
            }

            /// In every contiguous window of `done`, the stops and unpaid events are at most one
            /// plus the operations that moved the tile.
            fn bound_holds(done: &[Done]) -> Result<(), String> {
                for first in 0..done.len() {
                    let (mut exempt, mut moves) = (0usize, 0usize);
                    for (last, op) in done.iter().enumerate().skip(first) {
                        exempt += op.exempt;
                        moves += usize::from(op.moved);
                        if exempt > 1 + moves {
                            return Err(format!(
                                "accepted ops {first}..={last}: {exempt} stops or unpaid events, {moves} moves"
                            ));
                        }
                    }
                }
                Ok(())
            }

            fn op_strategy() -> impl Strategy<Value = (Op, i64)> {
                let dir = || prop::sample::select(DIRS.to_vec());
                (
                    proptest::prop_oneof![
                        dir().prop_map(Op::Step),
                        dir().prop_map(Op::Face),
                        Just(Op::Jump),
                        Just(Op::Release),
                    ],
                    prop::sample::select(vec![0i64, 50, 150, 200, 400]),
                )
            }

            proptest::proptest! {
                #![proptest_config(ProptestConfig::with_cases(64))]

                /// y.6 "publish no more exempt events (stops and run-ending changes) in any window
                /// than one plus the moves onto a new tile accepted in it": random steps, presses,
                /// jumps and releases on open floor from an empty bucket.
                #[test]
                fn exempt_events_in_any_window_are_at_most_one_plus_the_moves_wr261204_y6(
                    steps in prop::collection::vec(op_strategy(), 1..40)
                ) {
                    let _mode = pin_move_apply(MoveApply::Accept);
                    let (p, d) = plain_run(1);
                    let fx = fixture();
                    let w = world(&fx);
                    let ev = event_table(&fx);
                    empty_bucket_walker(&w, p, d);
                    let mut clock = T0;
                    let ops: Vec<(Op, i64)> = steps
                        .iter()
                        .map(|&(op, dt)| {
                            clock += dt;
                            (op, clock)
                        })
                        .collect();
                    let result = run_ops(&fx, &w, &ev, &ops);
                    proptest::prop_assert!(result.is_ok(), "{:?}", result.as_ref().err());
                    let verdict = bound_holds(&result.unwrap_or_default());
                    proptest::prop_assert!(verdict.is_ok(), "{:?}", verdict);
                }
            }

            /// A safe zone-0 tile and two perpendicular directions whose staircase of `legs`
            /// steps (first, second, first, ...) lands only on safe tiles.
            fn staircase(legs: usize) -> (TilePos, Direction, Direction) {
                let map = zone0_map();
                let tiles =
                    (0..map.height).flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }));
                for p in tiles.filter(|&p| safe(p)) {
                    for first in DIRS {
                        for second in DIRS {
                            if second == first || second == opposite(first) {
                                continue;
                            }
                            let mut t = p;
                            let mut clear = true;
                            for leg in 0..legs {
                                t = t.step(if leg % 2 == 0 { first } else { second });
                                clear &= safe(t);
                            }
                            if clear {
                                return (p, first, second);
                            }
                        }
                    }
                }
                panic!("zone 0 has a staircase of {legs} safe steps");
            }

            /// y.6 "a rolling-key staircase": 8 legs of `Face` then `Step`, the next key pressed
            /// before the last is let go, from an empty bucket. Every leg's step is skipped, every
            /// leg's turn but the first is published, and the window bound holds.
            #[test]
            fn a_rolling_key_staircase_publishes_the_turns_and_skips_the_moves_wr261204_y6() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, first, second) = staircase(8);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                empty_bucket_walker(&w, p, second);
                let ops: Vec<(Op, i64)> = (0..8i64)
                    .flat_map(|leg| {
                        let dir = if leg % 2 == 0 { first } else { second };
                        let t = T0 + 350 * leg;
                        [(Op::Face(dir), t), (Op::Step(dir), t + 150)]
                    })
                    .collect();
                let done = run_ops(&fx, &w, &ev, &ops).expect("the staircase runs");
                assert_eq!(done.len(), 16, "every input is accepted");
                let got: Vec<(MoveEventKind, u64)> =
                    ev.rows().iter().map(|e| (e.kind, e.seq)).collect();
                let want: Vec<(MoveEventKind, u64)> = (1..8u64)
                    .map(|leg| (MoveEventKind::Turn, 2 * leg + 1))
                    .collect();
                assert_eq!(got, want);
                assert_eq!(bound_holds(&done), Ok(()));
            }

            /// y.6 "a facing-direction tap": `Face(d)` facing `d` onto floor from an empty bucket,
            /// then a release: the move is skipped, the stop is published, the bound holds.
            #[test]
            fn a_facing_direction_tap_on_an_empty_bucket_publishes_only_its_stop_wr261204_y6() {
                let _mode = pin_move_apply(MoveApply::Accept);
                let (p, d) = plain_run(1);
                let fx = fixture();
                let w = world(&fx);
                let ev = event_table(&fx);
                empty_bucket_walker(&w, p, d);
                let done = run_ops(&fx, &w, &ev, &[(Op::Face(d), T0), (Op::Release, T0)])
                    .expect("the tap runs");
                assert_eq!(done.len(), 2, "both are accepted");
                assert_eq!(row(&w).pos, Some(p.step(d)), "the tap stepped");
                let got: Vec<(MoveEventKind, u64)> =
                    ev.rows().iter().map(|e| (e.kind, e.seq)).collect();
                assert_eq!(got, vec![(MoveEventKind::StopReleased, 1)]);
                assert_eq!(bound_holds(&done), Ok(()));
            }
        }

        // --- a row holding queued inputs: nothing drains or appends them --------------

        /// The zone tick moves no character from inputs its `move_intent` row still holds:
        /// the published tile and the private walk tile both stay where the walker stands.
        #[test]
        fn tick_drains_no_queued_input_wr261204_z1() {
            let (p, d) = plain_run(1);
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                queue: vec![MoveInput::Step(d)],
                ..seeded(0, p, d, idle())
            });
            tick(&fx, 0, T0);
            let c = w.character(1);
            assert_eq!(
                (c.zone_id, c.tile_x, c.tile_y),
                (0, p.x, p.y),
                "published tile"
            );
            assert_eq!(row(&w).pos, Some(p), "private walk tile");
        }

        /// `enqueue_move` on a row holding two queued inputs applies the step at accept: `Ok`,
        /// the private walk tile one step on, and the row's queue exactly what it held.
        #[test]
        fn enqueue_move_applies_at_accept_whatever_the_queue_holds_wr261204_z1() {
            let (p, d) = plain_run(1);
            let held = vec![MoveInput::Face(d), MoveInput::Face(d)];
            let fx = fixture();
            let w = world(&fx);
            walker(&w, 0, p, d, idle());
            w.set_intent(MoveIntent {
                queue: held.clone(),
                ..seeded(0, p, d, idle())
            });
            assert_eq!(step(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            let r = row(&w);
            assert_eq!(r.pos, Some(p.step(d)), "applied at accept");
            assert_eq!(r.queue, held, "nothing appended");
        }
    }

    // -----------------------------------------------------------------------
    // The encounter countdown on the accept path: the private budget row, its
    // grace, the countdown a step slotted ahead defers, and the published hint.
    // Every world is the tactical world with zone 0's Grass at one rate.
    // -----------------------------------------------------------------------
    mod countdown {
        use super::*;
        use crate::schema::{EffectKind, EncounterBudget, EncounterRow, MoveEvent, PendingEffect};
        use game_core::{EncounterHint, MoveEventKind, TilePos};

        /// The walker's entity id.
        const WALKER: u64 = 1;
        /// The walker's lead party monster.
        const LEAD: u64 = 11;
        /// The start of the walker's last slot when nothing it did is recent.
        const RESTED: i64 = T0 - 10_000;
        /// Zone 0's Grass rate, per mille.
        const RATE: u16 = 200;
        /// The slot of a grass step accepted at T0 + 10 behind one accepted at T0.
        const SLOT: i64 = T0 + 200;
        /// When that step's countdown is due: its slot less `EFFECT_LEAD_MS` (150).
        const DUE: i64 = SLOT - 150;

        const DIRS: [Direction; 4] = [
            Direction::North,
            Direction::South,
            Direction::East,
            Direction::West,
        ];

        /// `(budget, grace, armed, seen_entity_id, seen_zone, seen_lead_level)` of a budget row.
        type BudgetCols = (u32, u8, bool, u64, u32, u8);
        /// `(seen_entity_id, seen_zone, seen_lead_level)`.
        type Seen = (u64, u32, u8);
        /// Every table of a countdown world but `encounter_budget`, each as its sorted rows.
        type Tables = Vec<Vec<Vec<u8>>>;
        /// After one input of a refused walk: the budget row, every other table, the walker's battles.
        type Recorded = (BudgetCols, Tables, usize);

        /// Zone 0's encounter row: Grass at `rate` per mille, species 1 at every level.
        fn grass_rate(rate: u16) -> EncounterRow {
            EncounterRow {
                kind_rates: vec![rate],
                ..bt16_always()
            }
        }

        /// What one step onto zone-0 grass costs.
        fn grass_cost() -> u32 {
            game_core::encounter_cost(RATE)
        }

        /// REVEAL of a zone whose encounter row is `row`.
        fn reveal_of(row: &EncounterRow) -> u32 {
            let table = crate::marshal::table_from_encounter_row(row).expect("a well-formed row");
            game_core::encounter_reveal(Some(&table))
        }

        struct Cd<'a> {
            w: tt::World<'a>,
            budgets: Handle<'a, EncounterBudget>,
            events: Handle<'a, MoveEvent, u32>,
        }

        /// The tactical world with zone 0's Grass at `RATE`, the budget table, the published
        /// move events, and the tick schedule an arrival arms.
        fn cd_world(fx: &Fixture) -> Cd<'_> {
            let w = bt16_world(fx, grass_rate(RATE));
            let _ = fx
                .table_keyed::<MovementTickSchedule, u64>("movement_tick_schedule", "id", |r| r.id)
                .writable()
                .scannable()
                .unique()
                .auto_inc(|r| r.id, |r, v| r.id = v);
            // `bt16_world` registers the table by both of its indexes.
            let budgets = bt16_budgets(fx);
            let events = fx
                .table_keyed::<MoveEvent, u32>("move_event", "zone_id", |r| r.zone_id)
                .writable();
            Cd { w, budgets, events }
        }

        /// The lead's level.
        fn lead_level() -> u8 {
            bt16_lead().level
        }

        /// The walker's own `seen_*` in zone 0.
        fn home() -> Seen {
            (WALKER, 0, lead_level())
        }

        /// `entity_id`'s intent row standing on `tile` of `zone` facing `facing`, its last slot long over.
        fn rested_intent(
            entity_id: u64,
            zone: u32,
            tile: TilePos,
            facing: Direction,
        ) -> MoveIntent {
            MoveIntent {
                pos: Some(tile),
                zone_id: zone,
                facing,
                action: ActionState::Idle,
                slot_start_ms: RESTED,
                slot_dur_ms: 0,
                prev_kind: None,
                prev_slot_start_ms: RESTED,
                ..intent(entity_id, vec![], 0)
            }
        }

        /// Player `a()` (entity 1) on `tile` of `zone` facing `facing`, published where its private
        /// walk state stands, with the sturdy lead monster 11 and the lead's level on its player row.
        fn walker_on(cd: &Cd<'_>, zone: u32, tile: TilePos, facing: Direction) {
            let lead = bt16_lead();
            cd.w.players.seed(&Player {
                identity: a(),
                entity_id: WALKER,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: lead.level,
            });
            cd.w.characters.seed(&Character {
                zone_id: zone,
                tile_x: tile.x,
                tile_y: tile.y,
                facing,
                move_started_at_ms: RESTED,
                ..character(WALKER, vec![], ActionState::Idle)
            });
            cd.w.intents
                .seed(&rested_intent(WALKER, zone, tile, facing));
            cd.w.seed_monster(&lead);
        }

        /// Seed the walker's budget row.
        fn seed_budget(cd: &Cd<'_>, budget: u32, grace: u8, armed: bool, seen: Seen) {
            let (seen_entity_id, seen_zone, seen_lead_level) = seen;
            cd.budgets.seed(&EncounterBudget {
                identity: a(),
                budget,
                grace,
                armed,
                seen_entity_id,
                seen_zone,
                seen_lead_level,
            });
        }

        fn budget_cols(r: &EncounterBudget) -> BudgetCols {
            (
                r.budget,
                r.grace,
                r.armed,
                r.seen_entity_id,
                r.seen_zone,
                r.seen_lead_level,
            )
        }

        fn budget_of(cd: &Cd<'_>, who: Identity) -> Option<BudgetCols> {
            cd.budgets
                .rows()
                .iter()
                .find(|r| r.identity == who)
                .map(budget_cols)
        }

        /// The walker's budget row.
        fn budget_now(cd: &Cd<'_>) -> BudgetCols {
            budget_of(cd, a()).expect("the walker has an encounter_budget row")
        }

        /// Every budget row, encoded.
        fn budget_bytes(cd: &Cd<'_>) -> Vec<Vec<u8>> {
            tt::row_set(&cd.budgets.rows())
        }

        /// `enqueue_move(input, seq)` from the walker at `now`.
        fn send(fx: &Fixture, input: MoveInput, seq: u64, now: i64) -> Result<(), String> {
            fx.run_as_at(a(), at(now), |ctx| enqueue_move(ctx, input, seq))
        }

        /// A direction at right angles to `d`.
        fn across(d: Direction) -> Direction {
            match d {
                Direction::North | Direction::South => Direction::East,
                Direction::East | Direction::West => Direction::North,
            }
        }

        /// The walker going back and forth between `home` and the tile `out` of it, numbering its
        /// inputs from seq 1.
        struct Shuttle {
            home: TilePos,
            out: Direction,
            at: TilePos,
            facing: Direction,
            seq: u64,
        }

        impl Shuttle {
            fn new(home: TilePos, out: Direction) -> Self {
                Self {
                    home,
                    out,
                    at: home,
                    facing: out,
                    seq: 0,
                }
            }

            /// A step to the other tile at `now`, accepted.
            fn step(&mut self, fx: &Fixture, now: i64) {
                let dir = if self.at == self.home {
                    self.out
                } else {
                    opposite(self.out)
                };
                self.seq += 1;
                assert_eq!(
                    send(fx, MoveInput::Step(dir), self.seq, now),
                    Ok(()),
                    "the step as seq {} at {now} is accepted",
                    self.seq
                );
                self.at = self.at.step(dir);
                self.facing = dir;
            }

            /// A turn in place at `now`, accepted.
            fn turn(&mut self, fx: &Fixture, now: i64) {
                let dir = across(self.facing);
                self.seq += 1;
                assert_eq!(
                    send(fx, MoveInput::Face(dir), self.seq, now),
                    Ok(()),
                    "the turn as seq {} at {now} is accepted",
                    self.seq
                );
                self.facing = dir;
            }
        }

        /// Replace the lead with `change` applied, the player's public lead level kept on its level.
        fn change_lead(cd: &Cd<'_>, change: impl FnOnce(&mut Monster)) {
            let mut m = cd.w.monster(LEAD);
            change(&mut m);
            assert_eq!(cd.w.monsters.remove(LEAD), 1, "the lead is re-seeded");
            assert_eq!(cd.w.pubs.remove(LEAD), 1, "with its public row");
            cd.w.seed_monster(&m);
            let mut p =
                cd.w.players
                    .rows()
                    .into_iter()
                    .find(|p| p.identity == a())
                    .expect("the walker's player row");
            p.lead_level = m.level;
            assert_eq!(cd.w.players.remove(a()), 1, "the player row is re-seeded");
            cd.w.players.seed(&p);
        }

        /// Remove every row a started battle wrote, so the walker is in no battle.
        fn end_every_battle(w: &tt::World<'_>) {
            for r in w.battles.rows() {
                w.battles.remove(r.battle_id);
            }
            for r in w.tacticals.rows() {
                w.tacticals.remove(r.battle_id);
            }
            for r in w.secrets.rows() {
                w.secrets.remove(r.battle_id);
            }
            for r in w.wild_units.rows() {
                w.wild_units.remove(r.wild_unit_id);
            }
            for r in w.clocks.rows() {
                w.clocks.remove(r.clock_id);
            }
            for r in w.units.rows() {
                w.units.remove(r.unit_id);
            }
            for r in w.queues.rows() {
                w.queues.remove(r.unit_id);
            }
            for r in w.deploys.rows() {
                w.deploys.remove(r.deploy_id);
            }
            for r in w.deadlines.rows() {
                w.deadlines.remove(r.scheduled_id);
            }
            for r in w.advances.rows() {
                w.advances.remove(r.scheduled_id);
            }
            for r in w.gcs.rows() {
                w.gcs.remove(r.scheduled_id);
            }
            for r in w.events.rows() {
                w.events.remove(r.event_id);
            }
        }

        /// Every table of the world but `encounter_budget`.
        fn rest_of_world(cd: &Cd<'_>) -> Tables {
            let w = &cd.w;
            vec![
                tt::row_set(&w.battles.rows()),
                tt::row_set(&w.tacticals.rows()),
                tt::row_set(&w.secrets.rows()),
                tt::row_set(&w.wild_units.rows()),
                tt::row_set(&w.clocks.rows()),
                tt::row_set(&w.units.rows()),
                tt::row_set(&w.queues.rows()),
                tt::row_set(&w.deploys.rows()),
                tt::row_set(&w.events.rows()),
                tt::row_set(&w.summaries.rows()),
                tt::row_set(&w.deadlines.rows()),
                tt::row_set(&w.advances.rows()),
                tt::row_set(&w.gcs.rows()),
                tt::row_set(&w.monsters.rows()),
                tt::row_set(&w.pubs.rows()),
                tt::row_set(&w.offers.rows()),
                tt::row_set(&w.accounts.rows()),
                tt::row_set(&w.players.rows()),
                tt::row_set(&w.characters.rows()),
                tt::row_set(&w.intents.rows()),
                tt::row_set(&w.last_positions.rows()),
                tt::row_set(&w.inventory.rows()),
                tt::row_set(&w.wallets.rows()),
                tt::row_set(&cd.events.rows()),
            ]
        }

        /// The walker's published `StopEncounter` events as `(entity_id, zone_id, from_x, from_y)`.
        fn stops(cd: &Cd<'_>) -> Vec<(u64, u32, i32, i32)> {
            cd.events
                .rows()
                .iter()
                .filter(|e| e.kind == MoveEventKind::StopEncounter)
                .map(|e| (e.entity_id, e.zone_id, e.from_x, e.from_y))
                .collect()
        }

        /// The first three draws of a call at `now`: two `u64`, then a `u32`.
        fn fire_draws(fx: &Fixture, now: i64) -> (u64, u64, u32) {
            fx.run_as_at(a(), at(now), |ctx| {
                let encounter_seed: u64 = ctx.random();
                let battle_seed: u64 = ctx.random();
                let budget_draw: u32 = ctx.random();
                (encounter_seed, battle_seed, budget_draw)
            })
        }

        /// How many log lines this test process has captured.
        fn log_len() -> usize {
            MV_LOGS.0.lock().unwrap_or_else(|e| e.into_inner()).len()
        }

        /// Whether `p` is a warp-free tall-grass tile of zone 0.
        fn zone0_grass(p: TilePos) -> bool {
            let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
            map.is_walkable(p) && map.is_grass(p) && map.warp_at(p).is_none()
        }

        /// A zone-0 tile and a direction whose tile and next two tiles all satisfy `ok`.
        fn run3(ok: fn(TilePos) -> bool) -> (TilePos, Direction) {
            let map = crate::content_cache::cached_zone_tile_map(0).expect("zone 0 map");
            (0..map.height)
                .flat_map(|y| (0..map.width).map(move |x| TilePos { x, y }))
                .find_map(|p| {
                    DIRS.iter().find_map(|&d| {
                        (ok(p) && ok(p.step(d)) && ok(p.step(d).step(d))).then_some((p, d))
                    })
                })
                .expect("zone 0 has a straight run of three such tiles")
        }

        /// Three warp-free grass tiles of zone 0 in a line.
        fn grass_run3() -> (TilePos, Direction) {
            run3(zone0_grass)
        }

        /// Three plain tiles of zone 0 in a line.
        fn plain_run3() -> (TilePos, Direction) {
            run3(zone0_plain)
        }

        /// The zone-1 warp into zone 0, a walkable warp-free zone-1 tile beside it, and the
        /// direction from that tile onto the warp.
        fn warp_into_zone0() -> (game_core::WarpDef, TilePos, Direction) {
            let zone_maps = crate::content_cache::cached_zone_maps().expect("shipped zone maps");
            let warp = zone_maps
                .iter()
                .filter(|def| def.zone_id == 1)
                .flat_map(|def| def.warps.iter())
                .find(|w| w.to_zone == 0)
                .expect("zone 1 has a warp into zone 0")
                .clone();
            let map = crate::content_cache::cached_zone_tile_map(1).expect("zone 1 map");
            let (start, dir) = DIRS
                .iter()
                .find_map(|&d| {
                    let s = warp.from.step(opposite(d));
                    (map.is_walkable(s) && map.warp_at(s).is_none()).then_some((s, d))
                })
                .expect("the warp has a walkable, warp-free approach tile");
            (warp, start, dir)
        }

        /// Three accepted grass steps from `from`, 200 ms apart, after the input that set grace 4:
        /// each starts nothing and leaves the owed budget at 0 with grace 3, 2, 1.
        fn held_three(fx: &Fixture, cd: &Cd<'_>, sh: &mut Shuttle, from: i64, seen: Seen) {
            for (now, grace) in [(from, 3u8), (from + 200, 2), (from + 400, 1)] {
                sh.step(fx, now);
                assert_eq!(
                    walker_anchors(&cd.w),
                    0,
                    "the input at {now} (grace {grace}) starts no battle"
                );
                assert_eq!(
                    budget_now(cd),
                    (0, grace, true, seen.0, seen.1, seen.2),
                    "the budget row after the input at {now}"
                );
            }
        }

        // --- the geometric rate and the grace -----------------------------------------

        /// 20,000 accepted grass steps at a Grass rate of 200: the costed steps from one fire to
        /// the next are geometric with p = 0.2, and no battle starts on a step that leaves grace
        /// above 0.
        ///
        /// The battle each fire starts is ended at once (its rows removed, no input sent during
        /// it), so the walker stays armed and a fire leaves grace 0: the next gap counts from the
        /// redraw. Every tenth fire the lead's level changes, so the next input relatches and
        /// sets grace: a gap holding a step that left grace above 0 is not counted (its fire waits
        /// on the grace, not on the budget), and neither is the first gap, which ends the
        /// test's own seeded budget.
        ///
        /// Statistics, over the counted gaps (n of them, at least 3,200): chi-square over bins
        /// 1..=29 and a 30-and-over tail (29 degrees of freedom) below 58.30, the 0.999 quantile;
        /// the mean within 0.32 of 1/p = 5. The geometric standard deviation is sqrt(0.8)/0.2 =
        /// 4.47, so the standard error of the mean is at most 0.079 at n = 3,200 and 0.32 is four
        /// of them (a bound of 1 % on the mean needs some 800,000 gaps).
        #[test]
        fn an_armed_walker_fires_at_the_geometric_rate_and_never_in_grace_over_20000_steps_wr261204_l1(
        ) {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, game_core::draw_budget(0x9E37_79B9), 0, true, home());
            let mut sh = Shuttle::new(p, d);
            let mut level = lead_level();
            let mut gaps: Vec<u32> = Vec::new();
            let mut since = 0u32;
            let mut counted = false;
            let mut fires = 0u32;
            let mut fires_in_grace = 0u32;
            let mut held_back = 0u32;
            for k in 0..20_000i64 {
                sh.step(&fx, T0 + 200 * k);
                since += 1;
                let (budget, grace, armed, ..) = budget_now(&cd);
                let fired = walker_anchors(&cd.w) > 0;
                if grace > 0 {
                    counted = false;
                    if fired {
                        fires_in_grace += 1;
                    }
                    if budget == 0 && armed {
                        held_back += 1;
                    }
                }
                if fired {
                    fires += 1;
                    if counted {
                        gaps.push(since);
                    }
                    since = 0;
                    counted = true;
                    end_every_battle(&cd.w);
                    if fires.is_multiple_of(10) {
                        level = if level == lead_level() {
                            lead_level() + 1
                        } else {
                            lead_level()
                        };
                        change_lead(&cd, move |m| m.level = level);
                    }
                }
            }
            assert_eq!(
                fires_in_grace, 0,
                "no battle starts on a step that leaves grace above 0"
            );
            assert!(
                held_back > 0,
                "the run holds owed fires back under grace ({fires} fires)"
            );
            let n = gaps.len();
            assert!(
                n >= 3_200,
                "enough counted gaps for the tolerance: {n} of {fires} fires"
            );
            let nf = f64::from(u32::try_from(n).expect("the gap count fits u32"));
            let p_fire: f64 = 200.0 / 1000.0;
            let mut observed = [0u32; 30];
            for &g in &gaps {
                let bin = usize::try_from(g.min(30)).expect("a bin index") - 1;
                observed[bin] += 1;
            }
            let chi2: f64 = observed
                .iter()
                .enumerate()
                .map(|(i, &o)| {
                    let k = i32::try_from(i).expect("a bin index");
                    let expected = if i < 29 {
                        nf * p_fire * (1.0 - p_fire).powi(k)
                    } else {
                        nf * (1.0 - p_fire).powi(29)
                    };
                    let diff = f64::from(o) - expected;
                    diff * diff / expected
                })
                .sum();
            assert!(
                chi2 < 58.30,
                "chi-square {chi2} over 30 bins (29 dof) stays below 58.30: {observed:?}"
            );
            let mean = gaps.iter().map(|&g| f64::from(g)).sum::<f64>() / nf;
            assert!(
                (mean - 5.0).abs() <= 0.32,
                "the mean gap {mean} is within 0.32 of 5 over {n} gaps"
            );
        }

        /// An armed row with no grace and a budget of three steps fires on the third grass step,
        /// not the first or the second.
        #[test]
        fn an_armed_row_with_three_steps_of_budget_fires_on_the_third_grass_step_wr261204_l1() {
            let c = grass_cost();
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 3 * c, 0, true, home());
            let mut sh = Shuttle::new(p, d);
            let lvl = lead_level();
            sh.step(&fx, T0);
            assert_eq!(walker_anchors(&cd.w), 0, "the first step starts nothing");
            assert_eq!(budget_now(&cd), (2 * c, 0, true, WALKER, 0, lvl));
            sh.step(&fx, T0 + 200);
            assert_eq!(walker_anchors(&cd.w), 0, "the second step starts nothing");
            assert_eq!(budget_now(&cd), (c, 0, true, WALKER, 0, lvl));
            sh.step(&fx, T0 + 400);
            assert_eq!(walker_anchors(&cd.w), 1, "the third step starts the battle");
        }

        /// A step onto floor never fires, even with the row armed, no grace and budget 0: no
        /// battle and no budget write.
        #[test]
        fn a_floor_step_at_budget_0_starts_nothing_and_writes_no_budget_wr261204_l1() {
            let (start, dir) = bt16_approach(false);
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, start, dir);
            seed_budget(&cd, 0, 0, true, home());
            let before = budget_bytes(&cd);
            fx.reset_writes();
            assert_eq!(send(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            assert_eq!(
                intent_row(&cd.w, WALKER).pos,
                Some(start.step(dir)),
                "PRECONDITION: the floor step is applied"
            );
            assert_eq!(walker_anchors(&cd.w), 0, "no battle");
            assert_eq!(fx.writes_to("encounter_budget"), 0, "no budget write");
            assert!(budget_bytes(&cd) == before, "the budget row is as seeded");
        }

        // --- a player who cannot battle ----------------------------------------------

        /// Why the walker cannot battle.
        #[derive(Clone, Copy, PartialEq, Eq, Debug)]
        enum Blocker {
            /// The only party monster has fainted.
            Fainted,
            /// The only party monster is held by the walker's open offer.
            Trade,
            /// The walker's account has a deletion request.
            Gated,
            /// The walker has no party monster; its public lead level stays where it was.
            NoParty,
        }

        fn impose(cd: &Cd<'_>, blocker: Blocker) {
            match blocker {
                Blocker::NoParty => {
                    assert_eq!(cd.w.monsters.remove(LEAD), 1, "the lead is removed");
                    assert_eq!(cd.w.pubs.remove(LEAD), 1, "with its public row");
                }
                Blocker::Fainted => change_lead(cd, |m| m.current_hp = 0),
                Blocker::Trade => cd.w.offers.seed(&tt::offer(1, a(), b(), vec![LEAD])),
                Blocker::Gated => cd.w.accounts.seed(&crate::accounts::requested_deletion(
                    crate::accounts::new_account_row(a(), String::new(), 0),
                    1,
                )),
            }
        }

        fn lift(cd: &Cd<'_>, blocker: Blocker) {
            match blocker {
                Blocker::NoParty => cd.w.seed_monster(&bt16_lead()),
                Blocker::Fainted => change_lead(cd, |m| m.current_hp = m.stat_hp),
                Blocker::Trade => assert_eq!(cd.w.offers.remove(1), 1, "the offer is withdrawn"),
                Blocker::Gated => assert_eq!(
                    cd.w.accounts.remove(a()),
                    1,
                    "the deletion request is withdrawn"
                ),
            }
        }

        /// The walker's row seeded `(budget, no grace, armed)`, then walked under `blocker`.
        /// Fainted or trade-held: four grass steps 200 ms apart from T0. Deletion-gated (the move
        /// reducers refuse a gated caller, so the gate falls on a deferred step): a grass step at
        /// T0, a second at T0 + 10 (due T0 + 50), the gate, the tick at T0 + 50. `after` runs
        /// after each of them. Returns when the next input starts no earlier than its slot.
        fn walk_refused(
            fx: &Fixture,
            cd: &Cd<'_>,
            sh: &mut Shuttle,
            blocker: Blocker,
            budget: u32,
            mut after: impl FnMut(),
        ) -> i64 {
            seed_budget(cd, budget, 0, true, home());
            if blocker == Blocker::Gated {
                sh.step(fx, T0);
                after();
                sh.step(fx, T0 + 10);
                after();
                impose(cd, blocker);
                bt16_tick(fx, T0 + 50);
                after();
                T0 + 400
            } else {
                impose(cd, blocker);
                for k in 0..4 {
                    sh.step(fx, T0 + 200 * k);
                    after();
                }
                T0 + 800
            }
        }

        /// [`walk_refused`] in a world of its own, recorded after each input, and the log lines
        /// the walk added.
        fn record_refused(blocker: Blocker, budget: u32) -> (Vec<Recorded>, usize) {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            let mut sh = Shuttle::new(p, d);
            let mut out = Vec::new();
            let logs = log_len();
            walk_refused(&fx, &cd, &mut sh, blocker, budget, || {
                out.push((budget_now(&cd), rest_of_world(&cd), walker_anchors(&cd.w)));
            });
            (out, log_len() - logs)
        }

        /// The refused walk seeded at `seeded` leaves the budget rows `want` (with the walker's
        /// own `seen_*`), starts no battle, logs nothing of its own and leaves every other table
        /// as the same walk with a budget that never comes near 0 leaves it.
        fn assert_refused_walk(blocker: Blocker, seeded: u32, want: &[(u32, u8, bool)]) {
            let (got, lines) = record_refused(blocker, seeded);
            let (control, control_lines) = record_refused(blocker, u32::MAX);
            let budgets: Vec<BudgetCols> = got.iter().map(|r| r.0).collect();
            let (e, z, l) = home();
            let want: Vec<BudgetCols> = want
                .iter()
                .map(|&(bu, g, ar)| (bu, g, ar, e, z, l))
                .collect();
            assert_eq!(
                budgets, want,
                "{blocker:?}: the budget falls to 0 and the walker is disarmed"
            );
            assert_eq!(
                got.len(),
                control.len(),
                "{blocker:?}: both walks take the same inputs"
            );
            for (k, (mine, theirs)) in got.iter().zip(&control).enumerate() {
                assert_eq!(mine.2, 0, "{blocker:?}, input {k}: no battle");
                assert!(
                    mine.1 == theirs.1,
                    "{blocker:?}, input {k}: every other table equals the walk far from 0"
                );
            }
            assert_eq!(
                lines, control_lines,
                "{blocker:?}: the countdown logs no line of its own"
            );
            assert_eq!(
                mv_lines("wild_start_error"),
                Vec::<(String, String)>::new(),
                "{blocker:?}: no wild_start_error line"
            );
        }

        /// A fainted party pays each grass step down to 0 and is disarmed, with no battle, no log
        /// line and no other row changed.
        #[test]
        fn a_fainted_party_pays_its_grass_steps_and_starts_and_logs_nothing_wr261204_l2() {
            log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let c = grass_cost();
            assert_refused_walk(
                Blocker::Fainted,
                3 * c,
                &[
                    (2 * c, 0, false),
                    (c, 0, false),
                    (0, 0, false),
                    (0, 0, false),
                ],
            );
        }

        /// A party monster held by an open offer: each grass step is paid down to 0 and the walker
        /// is disarmed, with no battle, no log line and no other row changed.
        #[test]
        fn a_trade_held_party_pays_its_grass_steps_and_starts_and_logs_nothing_wr261204_l2() {
            log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let c = grass_cost();
            assert_refused_walk(
                Blocker::Trade,
                3 * c,
                &[
                    (2 * c, 0, false),
                    (c, 0, false),
                    (0, 0, false),
                    (0, 0, false),
                ],
            );
        }

        /// A deletion request made while a grass step is deferred: the tick at due pays the step
        /// down to 0 and disarms the walker, with no battle, no log line and no other row changed.
        #[test]
        fn a_deletion_gated_walker_pays_its_deferred_step_and_starts_and_logs_nothing_wr261204_l2()
        {
            log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let c = grass_cost();
            assert_refused_walk(
                Blocker::Gated,
                2 * c,
                &[(c, 0, true), (c, 0, true), (0, 0, false)],
            );
        }

        /// A walker with no party monster: each grass step is paid down to 0 and the walker is
        /// disarmed, with no battle, no log line and no other row changed.
        #[test]
        fn a_walker_with_no_party_monster_pays_its_grass_steps_and_starts_and_logs_nothing_wr261204_l2(
        ) {
            log::set_logger(&MV_LOGS).expect("no logger installed in this test process (nextest)");
            log::set_max_level(log::LevelFilter::Info);
            let c = grass_cost();
            assert_refused_walk(
                Blocker::NoParty,
                3 * c,
                &[
                    (2 * c, 0, false),
                    (c, 0, false),
                    (0, 0, false),
                    (0, 0, false),
                ],
            );
        }

        /// A player with no budget row whose accepted inputs cost nothing (two floor steps, a
        /// turn in place) gets no row: no write to `encounter_budget` in any of those calls.
        #[test]
        fn uncosted_inputs_of_a_player_with_no_budget_row_create_no_row_wr261204_l2() {
            let (p, d) = plain_run3();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            let inputs = [
                (
                    "the first floor step",
                    MoveInput::Step(d),
                    T0,
                    Some(p.step(d)),
                ),
                (
                    "the second floor step",
                    MoveInput::Step(d),
                    T0 + 200,
                    Some(p.step(d).step(d)),
                ),
                (
                    "a turn in place",
                    MoveInput::Face(across(d)),
                    T0 + 400,
                    Some(p.step(d).step(d)),
                ),
            ];
            for (seq, (label, input, now, pos)) in (1u64..).zip(inputs) {
                fx.reset_writes();
                assert_eq!(send(&fx, input, seq, now), Ok(()), "{label} is accepted");
                assert_eq!(
                    intent_row(&cd.w, WALKER).pos,
                    pos,
                    "{label}: PRECONDITION: the input is applied"
                );
                assert_eq!(
                    fx.writes_to("encounter_budget"),
                    0,
                    "{label}: no budget write"
                );
                assert_eq!(budget_of(&cd, a()), None, "{label}: no budget row");
                assert_eq!(
                    budget_bytes(&cd),
                    Vec::<Vec<u8>>::new(),
                    "{label}: the table stays empty"
                );
            }
            assert_eq!(walker_anchors(&cd.w), 0, "no battle");
        }

        /// The walker brought to an owed battle under `blocker`, the blocker lifted: the input that
        /// observes arming sets grace 4 and starts nothing, the next three start nothing (grace
        /// 3, 2, 1), and the battle starts on the fourth after it, or on the first grass step
        /// after a turn in place there.
        fn owed_battle_after_lift(blocker: Blocker, turn_fourth: bool) {
            let c = grass_cost();
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            let mut sh = Shuttle::new(p, d);
            let seeded = if blocker == Blocker::Gated {
                2 * c
            } else {
                3 * c
            };
            let next = walk_refused(&fx, &cd, &mut sh, blocker, seeded, || {});
            let (e, z, l) = home();
            assert_eq!(
                budget_now(&cd),
                (0, 0, false, e, z, l),
                "{blocker:?}: PRECONDITION: the battle is owed and the walker disarmed"
            );
            assert_eq!(
                walker_anchors(&cd.w),
                0,
                "{blocker:?}: PRECONDITION: no battle"
            );
            lift(&cd, blocker);
            sh.step(&fx, next);
            assert_eq!(
                walker_anchors(&cd.w),
                0,
                "{blocker:?}: the input that observes arming starts nothing"
            );
            assert_eq!(
                budget_now(&cd),
                (0, 4, true, e, z, l),
                "{blocker:?}: the input that observes arming sets grace 4"
            );
            held_three(&fx, &cd, &mut sh, next + 200, home());
            if turn_fourth {
                sh.turn(&fx, next + 800);
                assert_eq!(
                    walker_anchors(&cd.w),
                    0,
                    "{blocker:?}: a turn in place costs nothing and starts nothing"
                );
                assert_eq!(
                    budget_now(&cd),
                    (0, 0, true, e, z, l),
                    "{blocker:?}: after the turn"
                );
                sh.step(&fx, next + 1_000);
            } else {
                sh.step(&fx, next + 800);
            }
            assert_eq!(
                walker_anchors(&cd.w),
                1,
                "{blocker:?}: the owed battle starts"
            );
        }

        /// For each reason, once it is lifted the owed battle starts on the fourth accepted input
        /// after the one that observes arming.
        #[test]
        fn the_owed_battle_starts_on_the_fourth_input_after_the_one_that_observes_arming_wr261204_l2(
        ) {
            for blocker in [Blocker::Fainted, Blocker::Trade, Blocker::Gated] {
                owed_battle_after_lift(blocker, false);
            }
        }

        /// For each reason, a turn in place as that fourth input starts nothing and the owed
        /// battle starts on the first grass step after it.
        #[test]
        fn a_turn_as_the_fourth_input_defers_the_owed_battle_to_the_next_grass_step_wr261204_l2() {
            for blocker in [Blocker::Fainted, Blocker::Trade, Blocker::Gated] {
                owed_battle_after_lift(blocker, true);
            }
        }

        // --- relatching ----------------------------------------------------------------

        /// A warp step into zone 0 with the row armed, no grace and budget 0: the warp step sets
        /// grace 4 and `seen_zone` 0, the three inputs after it start nothing, the fourth (a grass
        /// step) starts the battle.
        #[test]
        fn a_warp_into_a_zone_holds_off_a_due_battle_for_the_warp_and_three_inputs_wr261204_l4() {
            let (warp, start, dir) = warp_into_zone0();
            let path = [
                Direction::North,
                Direction::East,
                Direction::East,
                Direction::East,
            ];
            let tiles: Vec<TilePos> = path
                .iter()
                .scan(warp.to_tile, |t, &d| {
                    *t = t.step(d);
                    Some(*t)
                })
                .collect();
            assert!(
                zone0_plain(tiles[0]) && zone0_plain(tiles[1]),
                "PRECONDITION: two floor tiles lead from the arrival: {tiles:?}"
            );
            assert!(
                zone0_grass(tiles[2]) && zone0_grass(tiles[3]),
                "PRECONDITION: then two grass tiles: {tiles:?}"
            );
            let lvl = lead_level();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 1, start, dir);
            seed_budget(&cd, 0, 0, true, (WALKER, 1, lvl));
            assert_eq!(send(&fx, MoveInput::Step(dir), 1, T0), Ok(()));
            let r = intent_row(&cd.w, WALKER);
            assert_eq!(
                (r.zone_id, r.pos),
                (0, Some(warp.to_tile)),
                "PRECONDITION: the warp step arrives in the call"
            );
            assert_eq!(walker_anchors(&cd.w), 0, "the warp step starts nothing");
            assert_eq!(
                budget_now(&cd),
                (0, 4, true, WALKER, 0, lvl),
                "the warp step sets grace 4 and the zone it arrives in"
            );
            for (((now, seq), &d), grace) in (1i64..)
                .map(|k| T0 + 200 * k)
                .zip(2u64..)
                .zip(&path)
                .zip([3u8, 2, 1, 0])
            {
                assert_eq!(
                    send(&fx, MoveInput::Step(d), seq, now),
                    Ok(()),
                    "the step {d:?} at {now}"
                );
                if grace > 0 {
                    assert_eq!(
                        walker_anchors(&cd.w),
                        0,
                        "the input at {now} starts no battle"
                    );
                    assert_eq!(budget_now(&cd), (0, grace, true, WALKER, 0, lvl));
                } else {
                    assert_eq!(
                        walker_anchors(&cd.w),
                        1,
                        "the fourth input after the warp starts the battle"
                    );
                }
            }
        }

        /// A budget row seen by another entity id (a rejoin, same zone and lead): the first grass
        /// step sets grace 4 and `seen_entity_id`, the next three start nothing, the fourth does.
        #[test]
        fn a_new_entity_id_holds_off_a_due_battle_for_its_first_input_and_three_more_wr261204_l4() {
            let (p, d) = adjacent_grass_pair();
            let lvl = lead_level();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 0, 0, true, (77, 0, lvl));
            let mut sh = Shuttle::new(p, d);
            sh.step(&fx, T0);
            assert_eq!(
                walker_anchors(&cd.w),
                0,
                "the input that observes the rejoin starts nothing"
            );
            assert_eq!(budget_now(&cd), (0, 4, true, WALKER, 0, lvl));
            held_three(&fx, &cd, &mut sh, T0 + 200, home());
            sh.step(&fx, T0 + 800);
            assert_eq!(
                walker_anchors(&cd.w),
                1,
                "the fourth input after it starts the battle"
            );
        }

        /// The lead re-levelled between inputs: the first grass step after it sets grace 4 and
        /// `seen_lead_level`, the next three start nothing, the fourth does. A turn before the
        /// change, with nothing changed, writes nothing.
        #[test]
        fn a_lead_level_change_holds_off_a_due_battle_for_its_first_input_and_three_more_wr261204_l4(
        ) {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 0, 0, true, home());
            let mut sh = Shuttle::new(p, d);
            let before = budget_bytes(&cd);
            sh.turn(&fx, T0);
            assert_eq!(walker_anchors(&cd.w), 0, "a turn starts nothing");
            assert!(
                budget_bytes(&cd) == before,
                "a turn with nothing changed leaves the row"
            );
            let up = lead_level() + 1;
            change_lead(&cd, move |m| m.level = up);
            sh.step(&fx, T0 + 200);
            assert_eq!(
                walker_anchors(&cd.w),
                0,
                "the input that observes the change starts nothing"
            );
            assert_eq!(budget_now(&cd), (0, 4, true, WALKER, 0, up));
            held_three(&fx, &cd, &mut sh, T0 + 400, (WALKER, 0, up));
            sh.step(&fx, T0 + 1_000);
            assert_eq!(
                walker_anchors(&cd.w),
                1,
                "the fourth input after it starts the battle"
            );
        }

        /// A disarmed row at budget 0 that the next grass step finds able to battle: that step
        /// arms it with grace 4, the next three start nothing, the fourth does.
        #[test]
        fn becoming_armed_holds_off_a_due_battle_for_its_first_input_and_three_more_wr261204_l4() {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 0, 0, false, home());
            let mut sh = Shuttle::new(p, d);
            sh.step(&fx, T0);
            let (e, z, l) = home();
            assert_eq!(
                walker_anchors(&cd.w),
                0,
                "the input that arms starts nothing"
            );
            assert_eq!(budget_now(&cd), (0, 4, true, e, z, l));
            held_three(&fx, &cd, &mut sh, T0 + 200, home());
            sh.step(&fx, T0 + 800);
            assert_eq!(
                walker_anchors(&cd.w),
                1,
                "the fourth input after it starts the battle"
            );
        }

        /// One turn in place that finds another character, another zone or another lead level
        /// stores the walker's own `seen_*`, while budget, grace (back to 4) and armed come out
        /// as they were seeded.
        #[test]
        fn a_relatching_turn_stores_the_new_seen_triple_when_the_countdown_comes_out_equal_wr261204_l4(
        ) {
            let reveal = reveal_of(&grass_rate(RATE));
            let (e, z, l) = home();
            let (p, d) = adjacent_grass_pair();
            let cases: [(&str, Seen); 3] = [
                ("another character", (e + 1, z, l)),
                ("another zone", (e, z + 1, l)),
                ("another lead level", (e, z, l + 1)),
            ];
            for (label, seen) in cases {
                let fx = fixture();
                let cd = cd_world(&fx);
                walker_on(&cd, 0, p, d);
                seed_budget(&cd, reveal, 4, true, seen);
                let mut sh = Shuttle::new(p, d);
                sh.turn(&fx, T0);
                assert_eq!(walker_anchors(&cd.w), 0, "{label}: the turn starts nothing");
                assert_eq!(
                    budget_now(&cd),
                    (reveal, 4, true, WALKER, 0, lead_level()),
                    "{label}: the row holds the walker's own seen_* after the turn"
                );
            }
        }

        /// After a turn relatches a row last counted for another character, the next tick
        /// publishes that row's hint on the walker's character row; before the turn it publishes
        /// none.
        #[test]
        fn after_a_relatching_turn_the_tick_publishes_the_rows_hint_wr261204_l4() {
            let reveal = reveal_of(&grass_rate(RATE));
            let (e, z, l) = home();
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, reveal, 4, true, (e + 1, z, l));
            bt16_tick(&fx, T0 - 100);
            assert_eq!(
                char_row(&cd.w, WALKER).encounter_hint,
                None,
                "control: before the turn the row last counted another character"
            );
            let mut sh = Shuttle::new(p, d);
            sh.turn(&fx, T0);
            bt16_tick(&fx, T0 + 100);
            assert_eq!(
                char_row(&cd.w, WALKER).encounter_hint,
                Some(EncounterHint {
                    left: reveal,
                    grace: 4
                }),
                "the tick after the turn publishes the relatched row's hint"
            );
        }

        // --- a fire in the reducer call, and the tick writes no budget ----------------------

        /// A grass step that empties an armed row with no grace starts the battle in that
        /// `enqueue_move` call (no tick run), clears `held` and publishes one `StopEncounter` from
        /// the tile the step ended on.
        #[test]
        fn a_fire_on_an_accepted_step_starts_the_battle_clears_held_and_stops_on_the_fire_tile_wr261204_l6(
        ) {
            let (p, d) = adjacent_grass_pair();
            let q = p.step(d);
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 1, 0, true, home());
            assert_eq!(send(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            assert_eq!(
                bt16_counts(&cd.w),
                [1, 1, 1, 1, 1, 2],
                "the battle's rows exist after the call"
            );
            assert_eq!(walker_anchors(&cd.w), 1, "the battle is the walker's");
            let r = intent_row(&cd.w, WALKER);
            assert_eq!(
                (r.pos, r.held),
                (Some(q), None),
                "the step is applied and held cleared"
            );
            assert_eq!(
                stops(&cd),
                vec![(WALKER, 0, q.x, q.y)],
                "one StopEncounter from the fire tile"
            );
        }

        /// A fire draws the encounter seed, the battle seed, then the new budget's `u32`: the
        /// battle's secret seed is the second draw, and the row holds `draw_budget` of the third
        /// with grace 0, armed and its `seen_*` kept.
        #[test]
        fn a_fire_draws_two_seeds_then_the_new_budget_wr261204_l6() {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 1, 0, true, home());
            let (_, battle_seed, budget_draw) = fire_draws(&fx, T0);
            assert_eq!(send(&fx, MoveInput::Step(d), 1, T0), Ok(()));
            let id =
                cd.w.battles
                    .rows()
                    .iter()
                    .find(|r| r.player_identity == a())
                    .map(|r| r.battle_id)
                    .expect("the step started a battle");
            assert_eq!(
                cd.w.secret(id).seed,
                game_core::tactics::splitmix64(battle_seed ^ crate::tactics::BATTLE_SEED_SALT),
                "the battle's secret seed is the salted mix of the second draw"
            );
            let (e, z, l) = home();
            assert_eq!(
                budget_now(&cd),
                (game_core::draw_budget(budget_draw), 0, true, e, z, l),
                "the new budget is drawn from the third draw, a u32"
            );
        }

        /// 1,000 ticks at 200 ms spacing over an idle player standing on grass with a budget row
        /// and a walker whose grass steps are all accepted on time: no tick writes
        /// `encounter_budget`, while each step pays its cost in its own call.
        #[test]
        fn a_thousand_ticks_without_a_pending_effect_write_no_budget_row_wr261204_l6() {
            let c = grass_cost();
            let (p, d) = adjacent_grass_pair();
            let (s, sd) = bt16_approach(true);
            let idle_tile = s.step(sd);
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, u32::MAX, 0, false, home());
            cd.w.players.seed(&Player {
                identity: b(),
                entity_id: 2,
                name: String::new(),
                online: true,
                discriminator: 0,
                lead_level: 0,
            });
            cd.w.characters.seed(&Character {
                zone_id: 0,
                tile_x: idle_tile.x,
                tile_y: idle_tile.y,
                move_started_at_ms: RESTED,
                ..character(2, vec![], ActionState::Idle)
            });
            cd.w.intents
                .seed(&rested_intent(2, 0, idle_tile, Direction::South));
            cd.budgets.seed(&EncounterBudget {
                identity: b(),
                budget: 5,
                grace: 2,
                armed: true,
                seen_entity_id: 2,
                seen_zone: 0,
                seen_lead_level: 0,
            });
            let idle_row = budget_of(&cd, b());
            let mut sh = Shuttle::new(p, d);
            let mut writing: Vec<(i64, u32)> = Vec::new();
            for k in 0..1_000i64 {
                sh.step(&fx, T0 + 200 * k);
                fx.reset_writes();
                bt16_tick(&fx, T0 + 200 * k + 100);
                let n = fx.writes_to("encounter_budget");
                if n > 0 {
                    writing.push((k, n));
                }
            }
            assert_eq!(
                writing,
                Vec::<(i64, u32)>::new(),
                "no tick writes encounter_budget"
            );
            assert_eq!(
                budget_now(&cd).0,
                u32::MAX - 1_000 * c,
                "control: each accepted step paid its cost in its own call"
            );
            assert_eq!(
                budget_of(&cd, b()),
                idle_row,
                "the idle player's row is as seeded"
            );
        }

        // --- the published hint ----------------------------------------------------------

        /// After a tick the walker's row carries `Some(EncounterHint)` equal to its budget row
        /// when armed with a budget at or below the reveal, and `None` one above it, disarmed, or
        /// with no budget row, or with a row that last counted another character's input; a tick
        /// writes the row only for a changed hint.
        #[test]
        fn the_tick_publishes_a_hint_only_for_an_armed_budget_within_the_reveal_wr261204_l3() {
            let reveal = reveal_of(&grass_rate(RATE));
            let (_, zone, level) = home();
            let elsewhere: Seen = (WALKER + 1, zone, level);
            type Stored = Option<(u32, u8, bool, Seen)>;
            let cases: [(&str, Stored, Option<EncounterHint>); 6] = [
                (
                    "armed at the reveal",
                    Some((reveal, 2, true, home())),
                    Some(EncounterHint {
                        left: reveal,
                        grace: 2,
                    }),
                ),
                (
                    "armed one above the reveal",
                    Some((reveal + 1, 2, true, home())),
                    None,
                ),
                (
                    "disarmed at the reveal",
                    Some((reveal, 2, false, home())),
                    None,
                ),
                (
                    "armed at 0",
                    Some((0, 0, true, home())),
                    Some(EncounterHint { left: 0, grace: 0 }),
                ),
                ("no budget row", None, None),
                (
                    "armed at the reveal, last counted for another character",
                    Some((reveal, 2, true, elsewhere)),
                    None,
                ),
            ];
            let (p, d) = adjacent_grass_pair();
            for (label, row, want) in cases {
                let fx = fixture();
                let cd = cd_world(&fx);
                walker_on(&cd, 0, p, d);
                if let Some((budget, grace, armed, seen)) = row {
                    seed_budget(&cd, budget, grace, armed, seen);
                }
                fx.reset_writes();
                bt16_tick(&fx, T0);
                assert_eq!(char_row(&cd.w, WALKER).encounter_hint, want, "{label}");
                assert_eq!(
                    fx.writes_to("character"),
                    u32::from(want.is_some()),
                    "{label}: the row is written only for a changed hint"
                );
            }
        }

        /// An NPC's row the tick writes carries no hint, while the walker's in the same tick does.
        #[test]
        fn an_npc_row_carries_no_hint_wr261204_l3() {
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 0, 0, true, home());
            cd.w.characters.seed(&Character {
                tile_x: 2,
                tile_y: 1,
                ..character(51, vec![], ActionState::Walking)
            });
            for now in [T0, T0 + 200] {
                bt16_tick(&fx, now);
                let npc = char_row(&cd.w, 51);
                assert_eq!(
                    npc.action,
                    ActionState::Idle,
                    "PRECONDITION: the tick wrote the NPC's row"
                );
                assert_eq!(
                    npc.encounter_hint, None,
                    "the NPC's row carries no hint at {now}"
                );
                assert_eq!(
                    char_row(&cd.w, WALKER).encounter_hint,
                    Some(EncounterHint { left: 0, grace: 0 }),
                    "control: the walker's row carries its hint at {now}"
                );
            }
        }

        /// A standing walker: a tick with nothing changed writes nothing; a tick whose only change
        /// is the hint writes the row once with the rest of it as it was; the next tick writes
        /// nothing again.
        #[test]
        fn a_hint_change_alone_writes_the_row_and_no_change_writes_nothing_wr261204_l3() {
            let reveal = reveal_of(&grass_rate(RATE));
            let (p, d) = adjacent_grass_pair();
            let fx = fixture();
            let cd = cd_world(&fx);
            walker_on(&cd, 0, p, d);
            let published = |c: &Character| {
                (
                    c.zone_id,
                    c.tile_x,
                    c.tile_y,
                    c.facing,
                    c.action,
                    c.move_started_at_ms,
                    c.move_queue.clone(),
                    c.acked_seq,
                    c.held,
                )
            };
            let standing = published(&char_row(&cd.w, WALKER));
            let tick_at = |now: i64| {
                fx.reset_writes();
                bt16_tick(&fx, now);
                fx.writes_to("character")
            };
            assert_eq!(tick_at(T0), 0, "control: nothing changed, nothing written");
            seed_budget(&cd, reveal, 2, true, home());
            assert_eq!(tick_at(T0 + 200), 1, "the new hint alone writes the row");
            let ch = char_row(&cd.w, WALKER);
            assert_eq!(
                ch.encounter_hint,
                Some(EncounterHint {
                    left: reveal,
                    grace: 2
                })
            );
            assert_eq!(published(&ch), standing, "the rest of the row is as it was");
            assert_eq!(tick_at(T0 + 400), 0, "an unchanged hint writes nothing");
            assert_eq!(cd.budgets.remove(a()), 1, "the budget row is replaced");
            seed_budget(&cd, reveal, 1, true, home());
            assert_eq!(tick_at(T0 + 600), 1, "a changed grace writes the row");
            assert_eq!(
                char_row(&cd.w, WALKER).encounter_hint,
                Some(EncounterHint {
                    left: reveal,
                    grace: 1
                })
            );
            assert_eq!(cd.budgets.remove(a()), 1, "the budget row is replaced");
            seed_budget(&cd, reveal, 1, false, home());
            assert_eq!(tick_at(T0 + 800), 1, "disarming writes the row");
            assert_eq!(char_row(&cd.w, WALKER).encounter_hint, None);
            assert_eq!(tick_at(T0 + 1_000), 0, "and the next tick writes nothing");
        }

        /// With the latest step's countdown deferred, the tick's one write carries that step's
        /// tile and seq and the hint that step's countdown leaves (budget less its cost, grace
        /// less 1), while the budget row itself is unchanged; at due the row becomes that hint.
        #[test]
        fn with_a_countdown_pending_the_hint_and_the_position_describe_the_same_step_wr261204_l3() {
            let c = grass_cost();
            let lvl = lead_level();
            let fx = fixture();
            let cd = cd_world(&fx);
            let (p, d) = deferred_walker(&cd, (4 * c, 3, true));
            take_two(&fx, d);
            assert_eq!(
                budget_now(&cd),
                (3 * c, 2, true, WALKER, 0, lvl),
                "PRECONDITION: the first step's countdown ran, the second's waits"
            );
            fx.reset_writes();
            bt16_tick(&fx, T0 + 20);
            assert_eq!(fx.writes_to("character"), 1, "one character write");
            assert_eq!(fx.writes_to("encounter_budget"), 0, "no budget write");
            let ch = char_row(&cd.w, WALKER);
            let to = p.step(d).step(d);
            assert_eq!(
                (ch.tile_x, ch.tile_y, ch.acked_seq, ch.encounter_hint),
                (
                    to.x,
                    to.y,
                    2,
                    Some(EncounterHint {
                        left: 2 * c,
                        grace: 1
                    })
                ),
                "the position and the hint are both after the second step"
            );
            assert_eq!(
                budget_now(&cd),
                (3 * c, 2, true, WALKER, 0, lvl),
                "the budget row is unchanged before due"
            );
            bt16_tick(&fx, DUE);
            assert_eq!(
                budget_now(&cd),
                (2 * c, 1, true, WALKER, 0, lvl),
                "at due the row is the hint"
            );
            assert_eq!(
                char_row(&cd.w, WALKER).encounter_hint,
                Some(EncounterHint {
                    left: 2 * c,
                    grace: 1
                })
            );
        }

        /// With the latest step's countdown deferred and the public lead level changed after the
        /// row last counted, the tick's hint is that step's countdown with the relatch applied
        /// (budget less its cost, grace 4), while the budget row is unchanged; at due the row
        /// becomes that hint.
        #[test]
        fn with_a_countdown_pending_the_hint_applies_a_lead_level_relatch_wr261204_l3() {
            let c = grass_cost();
            let lvl = lead_level();
            let up = lvl + 1;
            let fx = fixture();
            let cd = cd_world(&fx);
            let (p, d) = grass_run3();
            walker_on(&cd, 0, p, d);
            seed_budget(&cd, 4 * c, 1, true, home());
            assert_eq!(
                send(&fx, MoveInput::Step(d), 1, T0),
                Ok(()),
                "the first step"
            );
            assert_eq!(
                budget_now(&cd),
                (3 * c, 0, true, WALKER, 0, lvl),
                "PRECONDITION: the first step's countdown ran"
            );
            change_lead(&cd, move |m| m.level = up);
            assert_eq!(
                send(&fx, MoveInput::Step(d), 2, T0 + 10),
                Ok(()),
                "the second step"
            );
            assert_eq!(
                intent_row(&cd.w, WALKER).pending_effect,
                Some(PendingEffect {
                    kind: EffectKind::Encounter,
                    due_ms: DUE,
                    slot_ms: SLOT,
                }),
                "PRECONDITION: the second step's countdown waits"
            );
            fx.reset_writes();
            bt16_tick(&fx, T0 + 20);
            assert_eq!(fx.writes_to("encounter_budget"), 0, "no budget write");
            let ch = char_row(&cd.w, WALKER);
            let to = p.step(d).step(d);
            assert_eq!(
                (ch.tile_x, ch.tile_y, ch.encounter_hint),
                (
                    to.x,
                    to.y,
                    Some(EncounterHint {
                        left: 2 * c,
                        grace: 4
                    })
                ),
                "the hint is the second step's countdown with the lead level relatched"
            );
            assert_eq!(
                budget_now(&cd),
                (3 * c, 0, true, WALKER, 0, lvl),
                "the budget row is unchanged before due"
            );
            bt16_tick(&fx, DUE);
            assert_eq!(
                budget_now(&cd),
                (2 * c, 4, true, WALKER, 0, up),
                "at due the row is the hint"
            );
        }

        // --- the deferred countdown -----------------------------------------------------

        /// A row whose deferred step fires: armed, grace 2, two steps of budget.
        fn firing_seed() -> (u32, u8, bool) {
            (2 * grass_cost(), 2, true)
        }

        /// A row whose deferred step does not fire: armed, grace 3, three steps of budget.
        fn quiet_seed() -> (u32, u8, bool) {
            (3 * grass_cost(), 3, true)
        }

        /// The walker on the first tile of three grass tiles in a line, its row seeded `seed`
        /// with its own `seen_*`, and a lock allowance of 2 left from an earlier battle.
        fn deferred_walker(cd: &Cd<'_>, seed: (u32, u8, bool)) -> (TilePos, Direction) {
            let (p, d) = grass_run3();
            walker_on(cd, 0, p, d);
            let (budget, grace, armed) = seed;
            seed_budget(cd, budget, grace, armed, home());
            seed_allowance(&cd.w, WALKER, 2);
            (p, d)
        }

        /// Two grass steps along `d`, accepted at T0 and T0 + 10: the second is dated T0 + 200.
        fn take_two(fx: &Fixture, d: Direction) {
            assert_eq!(
                send(fx, MoveInput::Step(d), 1, T0),
                Ok(()),
                "the first step"
            );
            assert_eq!(
                send(fx, MoveInput::Step(d), 2, T0 + 10),
                Ok(()),
                "the second step"
            );
        }

        /// A grass step slotted more than 150 ms ahead, firing or not, is applied with
        /// `pending_effect = Encounter` due at its slot less 150 ms, and writes no budget, starts
        /// no battle and leaves the lock allowance.
        #[test]
        fn a_costed_step_slotted_ahead_records_an_encounter_effect_and_leaves_the_budget_wr261204_l7(
        ) {
            for (label, seed) in [("firing", firing_seed()), ("quiet", quiet_seed())] {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (p, d) = deferred_walker(&cd, seed);
                assert_eq!(
                    send(&fx, MoveInput::Step(d), 1, T0),
                    Ok(()),
                    "{label}: the first step"
                );
                let before = budget_bytes(&cd);
                fx.reset_writes();
                assert_eq!(
                    send(&fx, MoveInput::Step(d), 2, T0 + 10),
                    Ok(()),
                    "{label}: the second step"
                );
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    (r.pos, r.slot_start_ms),
                    (Some(p.step(d).step(d)), SLOT),
                    "{label}: the step is applied, dated T0 + 200"
                );
                assert_eq!(
                    r.pending_effect,
                    Some(PendingEffect {
                        kind: EffectKind::Encounter,
                        due_ms: SLOT - 150,
                        slot_ms: SLOT,
                    }),
                    "{label}: the countdown is due 150 ms before the slot"
                );
                assert_eq!(
                    fx.writes_to("encounter_budget"),
                    0,
                    "{label}: no budget write"
                );
                assert!(
                    budget_bytes(&cd) == before,
                    "{label}: the budget row is as before"
                );
                assert_eq!(walker_anchors(&cd.w), 0, "{label}: no battle");
                assert_eq!(
                    r.lock_allowance, 2,
                    "{label}: the lock allowance is as before"
                );
            }
        }

        /// Before due, firing or not: `enqueue_move` and `set_move` are refused "effect pending"
        /// with the whole world as it was, `release_move` is accepted and keeps the pending
        /// effect, and a tick runs no countdown.
        #[test]
        fn an_input_before_due_is_refused_effect_pending_and_release_is_accepted_wr261204_l7() {
            for (label, seed) in [("firing", firing_seed()), ("quiet", quiet_seed())] {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (_, d) = deferred_walker(&cd, seed);
                take_two(&fx, d);
                let pending = intent_row(&cd.w, WALKER).pending_effect;
                let before = (rest_of_world(&cd), budget_bytes(&cd));
                fx.reset_writes();
                assert_eq!(
                    send(&fx, MoveInput::Face(opposite(d)), 3, DUE - 1),
                    Err("effect pending".to_string()),
                    "{label}: enqueue_move before due"
                );
                assert_eq!(
                    fx.run_as_at(a(), at(DUE - 1), |ctx| set_move(
                        ctx,
                        MoveInput::Face(opposite(d)),
                        3
                    )),
                    Err("effect pending".to_string()),
                    "{label}: set_move before due"
                );
                assert_eq!(
                    (
                        fx.writes_to("move_intent"),
                        fx.writes_to("encounter_budget")
                    ),
                    (0, 0),
                    "{label}: the refusals write nothing"
                );
                assert!(
                    (rest_of_world(&cd), budget_bytes(&cd)) == before,
                    "{label}: the refusals change no row"
                );
                assert_eq!(
                    w_release(&fx, a(), DUE - 1),
                    Ok(()),
                    "{label}: release_move"
                );
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    (r.held, r.pending_effect),
                    (None, pending),
                    "{label}: the release clears the hold and keeps the effect"
                );
                assert!(
                    budget_bytes(&cd) == before.1,
                    "{label}: the release leaves the budget"
                );
                bt16_tick(&fx, DUE - 1);
                assert_eq!(
                    intent_row(&cd.w, WALKER).pending_effect,
                    pending,
                    "{label}: a tick before due keeps the effect"
                );
                assert!(
                    budget_bytes(&cd) == before.1,
                    "{label}: and leaves the budget"
                );
                assert_eq!(walker_anchors(&cd.w), 0, "{label}: and starts nothing");
            }
        }

        /// Every table but the budget after the two steps, after a refused input and after a
        /// release, all before due.
        fn before_due(seed: (u32, u8, bool)) -> Vec<Tables> {
            let fx = fixture();
            let cd = cd_world(&fx);
            let (_, d) = deferred_walker(&cd, seed);
            take_two(&fx, d);
            let mut seen = vec![rest_of_world(&cd)];
            assert_eq!(
                send(&fx, MoveInput::Face(opposite(d)), 3, DUE - 1),
                Err("effect pending".to_string())
            );
            seen.push(rest_of_world(&cd));
            assert_eq!(w_release(&fx, a(), DUE - 1), Ok(()));
            seen.push(rest_of_world(&cd));
            seen
        }

        /// Before due a world whose deferred step fires and one whose step does not differ in
        /// nothing but the budget row.
        #[test]
        fn before_due_a_firing_and_a_quiet_countdown_differ_only_in_the_budget_row_wr261204_l7() {
            assert!(
                before_due(firing_seed()) == before_due(quiet_seed()),
                "every table but encounter_budget is the same in both worlds before due"
            );
        }

        /// The first tick at due runs the deferred countdown: the firing one starts the battle,
        /// publishes `StopEncounter` from the step's tile, sets the lock allowance for the one
        /// move still to begin then (1), clears the effect and redraws the budget; the quiet one
        /// pays the step and takes 1 from the grace.
        #[test]
        fn the_first_tick_at_due_runs_the_countdown_wr261204_l7() {
            let c = grass_cost();
            let (e, z, l) = home();
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (p, d) = deferred_walker(&cd, firing_seed());
                take_two(&fx, d);
                let (_, _, budget_draw) = fire_draws(&fx, DUE);
                bt16_tick(&fx, DUE);
                assert_eq!(
                    walker_anchors(&cd.w),
                    1,
                    "firing: the tick at due starts the battle"
                );
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    (r.pending_effect, r.held),
                    (None, None),
                    "firing: effect and hold cleared"
                );
                // At DUE the second step's slot (T0 + 200) is still to begin; the first's (T0) has begun.
                assert_eq!(
                    r.lock_allowance, 1,
                    "firing: the allowance for one move still to begin"
                );
                assert_eq!(r.lock_allowance, game_core::lock_allowance(1));
                let to = p.step(d).step(d);
                assert_eq!(
                    stops(&cd),
                    vec![(WALKER, 0, to.x, to.y)],
                    "firing: one StopEncounter"
                );
                assert_eq!(
                    budget_now(&cd),
                    (game_core::draw_budget(budget_draw), 0, true, e, z, l),
                    "firing: the budget is redrawn"
                );
            }
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (_, d) = deferred_walker(&cd, quiet_seed());
                take_two(&fx, d);
                bt16_tick(&fx, DUE);
                assert_eq!(walker_anchors(&cd.w), 0, "quiet: no battle");
                assert_eq!(
                    intent_row(&cd.w, WALKER).pending_effect,
                    None,
                    "quiet: effect cleared"
                );
                assert_eq!(stops(&cd), Vec::new(), "quiet: no StopEncounter");
                assert_eq!(
                    budget_now(&cd),
                    (c, 1, true, e, z, l),
                    "quiet: the deferred step is paid and its grace taken"
                );
            }
        }

        /// An input at due runs the deferred countdown and is applied itself. Firing: accepted,
        /// one battle, the input taking one from the allowance just set (1 to 0), holding
        /// nothing, the budget redrawn (and disarmed by the input's own countdown when the new
        /// budget is within the reveal, since the walker is now in a battle). Quiet: accepted,
        /// no battle, the step paid and both inputs' grace taken.
        #[test]
        fn an_input_at_due_runs_the_countdown_and_is_applied_wr261204_l7() {
            let c = grass_cost();
            let (e, z, l) = home();
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (p, d) = deferred_walker(&cd, firing_seed());
                take_two(&fx, d);
                let (_, _, budget_draw) = fire_draws(&fx, DUE);
                let turn = across(d);
                assert_eq!(
                    send(&fx, MoveInput::Face(turn), 3, DUE),
                    Ok(()),
                    "firing: accepted"
                );
                assert_eq!(walker_anchors(&cd.w), 1, "firing: exactly one battle");
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    (
                        r.last_input_seq,
                        r.facing,
                        r.held,
                        r.pending_effect,
                        r.lock_allowance
                    ),
                    (3, turn, None, None, 0),
                    "firing: the turn applied under the allowance, holding nothing"
                );
                let to = p.step(d).step(d);
                assert_eq!(
                    stops(&cd),
                    vec![(WALKER, 0, to.x, to.y)],
                    "firing: one StopEncounter"
                );
                let redrawn = game_core::draw_budget(budget_draw);
                let reveal = reveal_of(&grass_rate(RATE));
                assert_eq!(
                    budget_now(&cd),
                    (redrawn, 0, redrawn > reveal, e, z, l),
                    "firing: the budget redrawn, the turn's countdown run in the battle"
                );
            }
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (_, d) = deferred_walker(&cd, quiet_seed());
                take_two(&fx, d);
                let turn = across(d);
                assert_eq!(
                    send(&fx, MoveInput::Face(turn), 3, DUE),
                    Ok(()),
                    "quiet: accepted"
                );
                assert_eq!(walker_anchors(&cd.w), 0, "quiet: no battle");
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    (r.last_input_seq, r.facing, r.held, r.pending_effect),
                    (3, turn, Some(turn), None),
                    "quiet: the turn applied"
                );
                assert_eq!(
                    budget_now(&cd),
                    (c, 0, true, e, z, l),
                    "quiet: the deferred step paid, the grace taken by it and by the turn"
                );
            }
        }

        /// The state at due decides the deferred countdown: a party that faints after the accept
        /// starts nothing and is disarmed at due; a party fainted at the accept and healed before
        /// due is armed at due with grace 4 and starts nothing.
        #[test]
        fn the_state_at_due_decides_the_deferred_countdown_wr261204_l7() {
            let c = grass_cost();
            let (e, z, l) = home();
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (_, d) = deferred_walker(&cd, firing_seed());
                take_two(&fx, d);
                change_lead(&cd, |m| m.current_hp = 0);
                bt16_tick(&fx, DUE);
                assert_eq!(walker_anchors(&cd.w), 0, "fainted by due: no battle");
                assert_eq!(
                    budget_now(&cd),
                    (0, 0, false, e, z, l),
                    "fainted by due: disarmed"
                );
                assert_eq!(intent_row(&cd.w, WALKER).pending_effect, None);
            }
            {
                let fx = fixture();
                let cd = cd_world(&fx);
                let (_, d) = deferred_walker(&cd, firing_seed());
                change_lead(&cd, |m| m.current_hp = 0);
                take_two(&fx, d);
                assert_eq!(
                    budget_now(&cd),
                    (c, 1, false, e, z, l),
                    "PRECONDITION: the first step disarms the fainted walker"
                );
                change_lead(&cd, |m| m.current_hp = m.stat_hp);
                bt16_tick(&fx, DUE);
                assert_eq!(
                    walker_anchors(&cd.w),
                    0,
                    "healed by due: no battle under the new grace"
                );
                assert_eq!(
                    budget_now(&cd),
                    (0, 4, true, e, z, l),
                    "healed by due: armed with grace 4"
                );
            }
        }

        /// An input slotted more than 150 ms ahead onto no encounter tile (a floor step, a turn)
        /// is not deferred: no pending effect, and its grace is taken in the call.
        #[test]
        fn an_early_input_onto_no_encounter_tile_is_not_deferred_wr261204_l7() {
            let reveal = reveal_of(&grass_rate(RATE));
            let far = 1_000_000;
            assert!(
                far > reveal,
                "PRECONDITION: the seeded budget is above the reveal"
            );
            let (p, d) = plain_run3();
            for (label, second) in [
                ("a floor step", MoveInput::Step(d)),
                ("a turn", MoveInput::Face(across(d))),
            ] {
                let fx = fixture();
                let cd = cd_world(&fx);
                walker_on(&cd, 0, p, d);
                seed_budget(&cd, far, 3, false, home());
                assert_eq!(
                    send(&fx, MoveInput::Step(d), 1, T0),
                    Ok(()),
                    "{label}: the first step"
                );
                assert_eq!(
                    send(&fx, second, 2, T0 + 10),
                    Ok(()),
                    "{label}: the second input"
                );
                let r = intent_row(&cd.w, WALKER);
                assert_eq!(
                    r.slot_start_ms, SLOT,
                    "{label}: PRECONDITION: the input is dated T0 + 200"
                );
                assert_eq!(r.pending_effect, None, "{label}: nothing is deferred");
                let (e, z, l) = home();
                assert_eq!(
                    budget_now(&cd),
                    (far, 1, false, e, z, l),
                    "{label}: both inputs took their grace in their own call"
                );
            }
        }
    }
}
