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

impl EventLedger {
    /// The debt left at `now_ms`: what the bucket earned back since `debt_at_ms` is paid off. A
    /// clock that stepped back earns nothing.
    fn settled(self, now_ms: i64) -> u16 {
        let elapsed = now_ms.saturating_sub(self.debt_at_ms).max(0);
        let earned = elapsed.saturating_mul(i64::from(EVENT_REFILL_PER_MS));
        self.debt
            .saturating_sub(u16::try_from(earned).unwrap_or(u16::MAX))
    }

    /// Charge one event at `now_ms`. An exempt event is always published and can only fill the
    /// debt to [`EVENT_BURST`]; any other is published only when the bucket can pay for it, and
    /// a skipped one costs nothing. Returns whether the event is published. `debt_at_ms` never
    /// moves back, so a clock that steps back and forward again earns nothing for the gap.
    fn charge(&mut self, exempt: bool, now_ms: i64) -> bool {
        let settled = self.settled(now_ms);
        let owed = settled.saturating_add(EVENT_TOKEN);
        let published = exempt || owed <= EVENT_BURST;
        self.debt = if published {
            owed.min(EVENT_BURST)
        } else {
            settled
        };
        self.debt_at_ms = self.debt_at_ms.max(now_ms);
        published
    }
}

/// What accepting one input publishes, and the ledger after it.
///
/// `held` is whether a held direction was in force before this input; `prev` is the kind of the
/// move accepted before it (`None`: none since the walk state was seeded) and `facing` the facing
/// that move left; `input` is what the client sent and `kind` the move it resolved as.
///
/// A step is steady when it repeats the move before it under a hold; a bump is steady when it
/// does so and was sent as a `Step`, so a press into the wall is published. A steady move
/// publishes nothing and costs nothing. Any other move is a change. The change is exempt when
/// a run is open and its direction differs from `facing`; it then ends the run, and what
/// follows it needs no stop, so `stepped_since_press` is cleared with it. A jump has no
/// direction of its own and never ends a run.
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
    let mut ledger = ledger;
    if !held {
        ledger.run_open = false;
    }
    if matches!(input, MoveInput::Face(_)) {
        ledger.stepped_since_press = false;
    }
    let repeats = held && prev == Some(kind);
    let (event, dir, steady) = match kind {
        MoveKind::Step(dir) => (MoveEventKind::Move, Some(dir), repeats),
        MoveKind::Bump(dir) => (
            MoveEventKind::Bump,
            Some(dir),
            repeats && matches!(input, MoveInput::Step(_)),
        ),
        MoveKind::Turn(dir) => (MoveEventKind::Turn, Some(dir), false),
        MoveKind::Jump => (MoveEventKind::Jump, None, false),
    };
    let exempt = !steady && ledger.run_open && dir.is_some_and(|dir| dir != facing);
    if exempt {
        ledger.run_open = false;
        ledger.stepped_since_press = false;
    }
    if matches!(kind, MoveKind::Step(_)) {
        ledger.stepped_since_press = true;
        ledger.run_open = ledger.run_open || held;
    }
    if steady {
        return (ledger, None);
    }
    let published = ledger.charge(exempt, now_ms);
    (ledger, published.then_some(event))
}

/// Whether the end of a hold publishes a stop, and the ledger after it. `held` is whether a
/// held direction was in force when the hold ended (a release, a battle start, a warp); with
/// none in force the ledger is closed and nothing is published or charged. A stop is
/// published only after a step onto a new tile since the last press: watchers continue a walk
/// only past a step, so nothing else needs taking back. A published stop is exempt.
#[must_use]
pub fn stop_event(ledger: EventLedger, held: bool, now_ms: i64) -> (EventLedger, bool) {
    let mut ledger = ledger;
    let published = held && ledger.stepped_since_press;
    ledger.run_open = false;
    ledger.stepped_since_press = false;
    if published {
        ledger.charge(true, now_ms);
    }
    (ledger, published)
}

#[cfg(test)]
#[path = "move_event_tests.rs"]
mod move_event_tests;
