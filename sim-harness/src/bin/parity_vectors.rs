//! Native test-vector generator for the prediction-parity eval: prints the
//! game-core rule output (the SERVER path) for a fixed set of inputs as JSON.
//! The eval feeds the same inputs through the wasm-pack build and asserts
//! identical output (no feature-flag/target divergence). u64 fields are strings
//! so JS reads them losslessly via BigInt.
//!
//! With the argument `dated` it prints the dated move rule instead: one walk over
//! `zone_0()`, each input applied and dated after the one before by
//! `game_core::apply_move_dated`, as the server does when it accepts a move.
//!
//! With the argument `exports` it prints the native answers of the rules behind six client
//! exports, over the embedded content: `next_slot`, `next_held_slot`, `predicted_stop`,
//! `stop_owed`, `stop_bound` and `encounter_horizon`. Each case names the export, gives the
//! arguments in the export's own order, and spells the answer as text.

use game_core::taming::rules::{stop_bound, stop_owed};
use game_core::{
    apply_move_dated, load_encounters, load_zone_maps, next_held_slot, next_slot, predicted_stop,
    tick_seed, zone_0, ActionState, CharacterState, CostState, DatedMove, Direction,
    EncounterContent, EncounterHint, Millis, MoveInput, MoveKind, Slot, TilePos, TooEarly,
    ZoneTileMaps, ENCOUNTER_HORIZON, STEP_MS, TURN_MS,
};

/// The walk the dated case replays: each input and the clock it is accepted on. It holds a
/// step, a step queued behind it, a turn, a step a wall stops, an input refused as too
/// early, a jump, a step after the chain has run out, and two held steps South that arrive
/// late: the first 120 ms after the previous slot's end (5 400 ms, so at 5 520 ms) and the
/// second 225 ms after that step's end (5 670 ms, so at 5 895 ms).
const DATED_WALK: [(MoveInput, i64); 11] = [
    (MoveInput::Step(Direction::East), 1_000),
    (MoveInput::Step(Direction::East), 1_010),
    (MoveInput::Face(Direction::North), 1_020),
    (MoveInput::Step(Direction::North), 1_030),
    (MoveInput::Step(Direction::East), 1_040),
    (MoveInput::Jump, 1_400),
    (MoveInput::Face(Direction::South), 1_900),
    (MoveInput::Step(Direction::South), 5_000),
    (MoveInput::Step(Direction::South), 5_199),
    (MoveInput::Step(Direction::South), 5_520),
    (MoveInput::Step(Direction::South), 5_895),
];

/// `input` in the shape serde gives it across the wasm boundary.
fn input_json(input: MoveInput) -> String {
    match input {
        MoveInput::Step(d) => format!("{{\"Step\":\"{d:?}\"}}"),
        MoveInput::Face(d) => format!("{{\"Face\":\"{d:?}\"}}"),
        MoveInput::Jump => "\"Jump\"".to_owned(),
    }
}

/// One line per dated move: the state after it, then its slot. The eval builds the same
/// line from the wasm export's answer.
fn dated_line(DatedMove { state, slot }: &DatedMove) -> String {
    format!(
        "{},{},{:?},{:?},{}|{},{},{:?}",
        state.pos.x,
        state.pos.y,
        state.facing,
        state.action,
        state.move_started_at.0,
        slot.start_ms,
        slot.dur_ms,
        slot.kind
    )
}

fn dated() {
    let map = zone_0();
    let mut state = CharacterState {
        pos: TilePos { x: 1, y: 1 },
        facing: Direction::South,
        action: ActionState::Idle,
        move_started_at: Millis(0),
    };
    let mut prev: Option<Slot> = None;
    let items: Vec<String> = DATED_WALK
        .iter()
        .map(|&(input, now)| {
            let out = match apply_move_dated(&state, prev, input, &map, now) {
                Ok(dated) => {
                    let line = dated_line(&dated);
                    state = dated.state;
                    prev = Some(dated.slot);
                    line
                }
                Err(refused) => refused.to_string(),
            };
            format!(
                "{{\"input\":{},\"now\":{now},\"out\":\"{out}\"}}",
                input_json(input)
            )
        })
        .collect();
    println!("[{}]", items.join(","));
}

/// The clock the slot cases run on: a present-day epoch time, which does not fit 32 bits.
const CLOCK: i64 = 1_790_000_000_000;

/// A dating rule: `next_slot` or `next_held_slot`.
type SlotRule = fn(Option<Slot>, MoveKind, i64) -> Result<i64, TooEarly>;

/// What a stop case asks about: a character's row, its zone and hint, and the lead's level.
#[derive(Clone, Copy)]
struct StopCase {
    row: CharacterState,
    zone_id: u32,
    hint: Option<EncounterHint>,
    lead_level: u8,
}

/// A row at (`x`, 2) in zone 0 facing East, with `left` and `grace` on its hint and a lead of
/// level 5. (1,2) is floor, (2,2) and (3,2) are tall grass, and level 5 is in the zone's bands.
fn at(x: i32, left: u32, grace: u8) -> StopCase {
    StopCase {
        row: CharacterState {
            pos: TilePos { x, y: 2 },
            facing: Direction::East,
            action: ActionState::Idle,
            move_started_at: Millis(0),
        },
        zone_id: 0,
        hint: Some(EncounterHint { left, grace }),
        lead_level: 5,
    }
}

/// `case` with one thing changed that leaves it no battle: no hint, a zone the content does not
/// hold, and a lead in no band of zone 0's encounter table.
fn without_battle(case: StopCase) -> [(&'static str, StopCase); 3] {
    [
        ("no hint", StopCase { hint: None, ..case }),
        (
            "a zone the content does not hold",
            StopCase {
                zone_id: 999,
                ..case
            },
        ),
        (
            "a lead in no band",
            StopCase {
                lead_level: 9,
                ..case
            },
        ),
    ]
}

/// `value` as `text` spells it, or the word `missing`: `null` in JSON, `none` in an answer.
fn text_or<T>(missing: &str, value: Option<T>, text: impl Fn(T) -> String) -> String {
    value.map_or_else(|| missing.to_owned(), text)
}

/// `kind` in the shape serde gives it across the wasm boundary.
fn kind_json(kind: MoveKind) -> String {
    match kind {
        MoveKind::Step(d) => format!("{{\"Step\":\"{d:?}\"}}"),
        MoveKind::Turn(d) => format!("{{\"Turn\":\"{d:?}\"}}"),
        MoveKind::Bump(d) => format!("{{\"Bump\":\"{d:?}\"}}"),
        MoveKind::Jump => "\"Jump\"".to_owned(),
    }
}

fn slot_json(slot: Slot) -> String {
    format!(
        "{{\"start_ms\":{},\"dur_ms\":{},\"kind\":{}}}",
        slot.start_ms,
        slot.dur_ms,
        kind_json(slot.kind)
    )
}

fn row_json(row: &CharacterState) -> String {
    format!(
        "{{\"pos\":{{\"x\":{},\"y\":{}}},\"facing\":\"{:?}\",\"action\":\"{:?}\",\"move_started_at\":{}}}",
        row.pos.x, row.pos.y, row.facing, row.action, row.move_started_at.0
    )
}

fn hint_json(hint: EncounterHint) -> String {
    format!("{{\"left\":{},\"grace\":{}}}", hint.left, hint.grace)
}

/// The arguments the three stop exports share, in their order.
fn row_args(case: &StopCase) -> String {
    format!(
        "{},{},{}",
        row_json(&case.row),
        case.zone_id,
        text_or("null", case.hint, hint_json)
    )
}

/// One case as the eval reads it. `args` is the inside of the JSON argument list.
fn export_json(export: &str, case: &str, args: &str, out: &str) -> String {
    format!("{{\"fn\":\"{export}\",\"case\":\"{case}\",\"args\":[{args}],\"out\":\"{out}\"}}")
}

/// The dating cases of `next_slot` and `next_held_slot`.
fn slot_cases() -> Vec<String> {
    let east = MoveKind::Step(Direction::East);
    let north = MoveKind::Step(Direction::North);
    let slot = |start: i64, dur_ms: i64, kind: MoveKind| {
        Some(Slot {
            start_ms: CLOCK + start,
            dur_ms,
            kind,
        })
    };
    let step = slot(1_000, STEP_MS, east);
    let turn = slot(1_000, TURN_MS, MoveKind::Turn(Direction::East));
    let far_step = slot(1_400, STEP_MS, east);
    let press: (&str, SlotRule) = ("next_slot", next_slot);
    let held: (&str, SlotRule) = ("next_held_slot", next_held_slot);
    [
        (press, "no move before", None, east, 1_000),
        (press, "queued behind the last", step, east, 1_010),
        (press, "a step within the allowance", step, east, 1_230),
        (
            press,
            "another direction within the allowance",
            step,
            north,
            1_230,
        ),
        (press, "a late press", step, east, 1_320),
        (press, "too early", far_step, east, 1_010),
        (held, "no move before", None, east, 1_000),
        (held, "queued behind the last", step, east, 1_010),
        (held, "behind a turn", turn, east, 1_010),
        (held, "a late held step", step, east, 1_320),
        (
            held,
            "a late held step in another direction",
            step,
            north,
            1_320,
        ),
        (held, "too early", far_step, east, 1_010),
    ]
    .into_iter()
    .map(|((export, rule), case, prev, kind, now)| {
        let now = CLOCK + now;
        let args = format!(
            "{},{},{now}",
            text_or("null", prev, slot_json),
            kind_json(kind)
        );
        let out = rule(prev, kind, now).map_or_else(|e| e.to_string(), |start| start.to_string());
        export_json(export, case, &args, &out)
    })
    .collect()
}

/// The cases of `predicted_stop`, `stop_owed` and `stop_bound`.
fn stop_cases(content: &EncounterContent<'_>) -> Vec<String> {
    let step = MoveInput::Step(Direction::East);
    let steps = [step, step];
    let turn_then_step = [MoveInput::Face(Direction::North), step];
    let mut predicted = vec![
        ("on the first input", at(1, 1, 0), steps),
        ("on a later input", at(1, 100, 2), steps),
        ("after a turn", at(1, 1, 0), turn_then_step),
        ("none", at(1, 1_000_000, 0), steps),
    ];
    predicted.extend(without_battle(at(1, 1, 0)).map(|(name, case)| (name, case, steps)));
    let mut owed = vec![
        ("owed", at(2, 0, 0)),
        ("budget left", at(2, 1, 0)),
        ("grace left", at(2, 0, 1)),
        ("not on grass", at(1, 0, 0)),
    ];
    owed.extend(without_battle(at(2, 0, 0)));
    let mut bound = vec![
        ("on the row's own tile", at(2, 0, 0)),
        ("on the next tile", at(2, 1, 0)),
        ("grace left", at(2, 0, 2)),
        ("none", at(2, 1_000_000, 0)),
    ];
    bound.extend(without_battle(at(2, 1, 0)));

    let mut items: Vec<String> = predicted
        .into_iter()
        .map(|(name, c, pending)| {
            let stop = predicted_stop(
                &c.row,
                c.zone_id,
                c.hint,
                &pending,
                content,
                c.lead_level,
                CostState {},
            );
            let out = text_or("none", stop, |stop| {
                let TilePos { x, y } = stop.tile;
                format!("{}@{}:{x},{y}", stop.input_index, stop.zone_id)
            });
            let pending = pending.map(input_json).join(",");
            let args = format!("{},[{pending}],{}", row_args(&c), c.lead_level);
            export_json("predicted_stop", name, &args, &out)
        })
        .collect();
    for (name, c) in owed {
        let answer = stop_owed(
            &c.row,
            c.zone_id,
            c.hint,
            content,
            c.lead_level,
            CostState {},
        );
        let args = format!("{},{}", row_args(&c), c.lead_level);
        items.push(export_json("stop_owed", name, &args, &answer.to_string()));
    }
    for (name, c) in bound {
        let tile = stop_bound(
            &c.row,
            c.zone_id,
            c.hint,
            content,
            c.lead_level,
            CostState {},
        );
        let out = text_or("none", tile, |tile| format!("{},{}", tile.x, tile.y));
        let args = format!("{},{}", row_args(&c), c.lead_level);
        items.push(export_json("stop_bound", name, &args, &out));
    }
    items
}

fn exports() {
    let maps = ZoneTileMaps::build(&load_zone_maps().expect("the embedded zone maps parse"));
    let tables = load_encounters().expect("the embedded encounter tables parse");
    let content = EncounterContent {
        maps: &maps,
        tables: &tables,
    };
    let mut items = slot_cases();
    items.extend(stop_cases(&content));
    let horizon = ENCOUNTER_HORIZON.to_string();
    items.push(export_json("encounter_horizon", "", "", &horizon));
    println!("[{}]", items.join(","));
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some("dated") => return dated(),
        Some("exports") => return exports(),
        _ => {}
    }
    let vectors: [(u64, u64, u64); 6] = [
        (0, 0, 0),
        (1, 2, 3),
        (42, 7, 99),
        (u64::MAX, 1, 1),
        (123, 456, 789),
        (9_999_999, 12_345, 678),
    ];
    let items: Vec<String> = vectors
        .iter()
        .map(|(s, i, seed)| {
            format!(
                "{{\"s\":\"{s}\",\"i\":\"{i}\",\"seed\":\"{seed}\",\"out\":\"{}\"}}",
                tick_seed(*s, *i, *seed)
            )
        })
        .collect();
    println!("[{}]", items.join(","));
}
