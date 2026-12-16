//! Native test-vector generator for the prediction-parity eval: prints the
//! game-core rule output (the SERVER path) for a fixed set of inputs as JSON.
//! The eval feeds the same inputs through the wasm-pack build and asserts
//! identical output (no feature-flag/target divergence). u64 fields are strings
//! so JS reads them losslessly via BigInt.
//!
//! With the argument `dated` it prints the dated move rule instead: one walk over
//! `zone_0()`, each input applied and dated after the one before by
//! `game_core::apply_move_dated`, as the server does when it accepts a move.

use game_core::{
    apply_move_dated, tick_seed, zone_0, ActionState, CharacterState, DatedMove, Direction, Millis,
    MoveInput, Slot, TilePos,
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

fn main() {
    if std::env::args().nth(1).as_deref() == Some("dated") {
        dated();
        return;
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
