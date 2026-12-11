//! Which accepted inputs are published as a `move_event`, and what publishing costs.
//!
//! A character's walk reaches watchers on its `character` row, which the zone tick writes. An
//! input that changes the walk is also published at once, as one event: the first move after
//! rest, a move whose kind or direction differs from the one before it, a turn, a jump, the
//! first bump against a wall, and a stop. A steady step and a steady bump publish nothing.
//!
//! Events are paid for from a bucket per character: [`EVENT_REFILL_PER_MS`] a millisecond up to
//! [`EVENT_BURST`], one event costing [`EVENT_TOKEN`]. An event the bucket cannot pay for is
//! skipped; the input it reports is applied all the same. Two kinds of event are exempt: they
//! are always published and still charged, so the events after them are the ones skipped. They
//! are a stop, and the one change that ends a held run.
//!
//! The rule is the server's alone: no client predicts an event, so nothing here is exported
//! through `client-wasm`.

use crate::types::{Direction, MoveEventKind, MoveInput};
use crate::world::MoveKind;

/// What one published event costs its character's bucket.
pub const EVENT_TOKEN: u16 = 1_000;
/// What the bucket earns back each millisecond: three events a second.
pub const EVENT_REFILL_PER_MS: u16 = 3;
/// The most the bucket holds: a burst of four events.
pub const EVENT_BURST: u16 = 4 * EVENT_TOKEN;

/// A character's private publication state.
///
/// `debt` is what its published events have cost and the bucket has not yet earned back, as of
/// `debt_at_ms`; 0 is a full bucket, [`EVENT_BURST`] an empty one. `run_open` is whether a held
/// run is open: a step onto a new tile was accepted while a direction was already held, and no
/// exempt event has ended the run since. `stepped_since_press` is whether a step onto a new tile
/// was accepted since the last press, with no stop and no run-ending change since.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EventLedger {
    pub run_open: bool,
    pub stepped_since_press: bool,
    pub debt: u16,
    pub debt_at_ms: i64,
}

/// What accepting one input publishes, and the ledger after it.
///
/// `held` is whether a held direction was in force before this input; `prev` is the kind of the
/// move accepted before it (`None`: none since the walk state was seeded) and `facing` the facing
/// that move left; `input` is what the client sent and `kind` the move it resolved as.
#[must_use]
pub fn input_event(
    ledger: EventLedger,
    held: bool,
    prev: Option<MoveKind>,
    facing: Direction,
    input: MoveInput,
    kind: MoveKind,
    now_ms: i64,
) -> (EventLedger, Option<MoveEventKind>) {
    let _ = (held, prev, facing, input, kind, now_ms);
    (ledger, None)
}

/// Whether the end of a hold publishes a stop, and the ledger after it. `held` is whether a
/// direction was held when the hold ended (a release, a battle start, a warp).
#[must_use]
pub fn stop_event(ledger: EventLedger, held: bool, now_ms: i64) -> (EventLedger, bool) {
    let _ = (held, now_ms);
    (ledger, false)
}

#[cfg(test)]
#[path = "move_event_tests.rs"]
mod move_event_tests;
