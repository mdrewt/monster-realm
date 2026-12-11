//! Tests of `move_event`: the change rule, the bucket and the exemptions.

use super::*;
use proptest::prelude::*;

const E: Direction = Direction::East;
const N: Direction = Direction::North;
const S: Direction = Direction::South;
const W: Direction = Direction::West;

fn led(run_open: bool, stepped_since_press: bool, debt: u16, debt_at_ms: i64) -> EventLedger {
    EventLedger {
        run_open,
        stepped_since_press,
        debt,
        debt_at_ms,
    }
}

// ---------------------------------------------------------------- the literals

/// One event costs 1000.
#[test]
fn event_token_is_one_thousand() {
    assert_eq!(EVENT_TOKEN, 1_000u16);
}

/// The bucket earns back 3 a millisecond: three events a second.
#[test]
fn event_refill_is_three_per_ms() {
    assert_eq!(EVENT_REFILL_PER_MS, 3u16);
}

/// The bucket holds 4000: a burst of four events.
#[test]
fn event_burst_is_four_thousand() {
    assert_eq!(EVENT_BURST, 4_000u16);
}

/// From a full bucket with time frozen, exactly 4 non-exempt events publish; the 5th is skipped.
#[test]
fn a_full_bucket_pays_a_burst_of_four_with_time_frozen() {
    let mut ledger = led(false, false, 0, 0);
    let mut got = Vec::new();
    for _ in 0..5 {
        let (next, ev) = input_event(
            ledger,
            false,
            None,
            N,
            MoveInput::Face(E),
            MoveKind::Turn(E),
            0,
        );
        got.push((next, ev));
        ledger = next;
    }
    let turn = Some(MoveEventKind::Turn);
    assert_eq!(
        got,
        vec![
            (led(false, false, 1_000, 0), turn),
            (led(false, false, 2_000, 0), turn),
            (led(false, false, 3_000, 0), turn),
            (led(false, false, 4_000, 0), turn),
            (led(false, false, 4_000, 0), None),
        ]
    );
}

/// From an empty bucket, one candidate each 100 ms over 1000 ms publishes exactly 3.
// Debt 4000 at t=0; each 100 ms earns 300; a candidate publishes iff settled + 1000 <= 4000.
// t=100: 3700 skip | 200: 3400 skip | 300: 3100 skip | 400: 2800 -> publish, 3800
// t=500: 3500 skip | 600: 3200 skip | 700: 2900 -> publish, 3900
// t=800: 3600 skip | 900: 3300 skip | 1000: 3000 -> publish, 4000. Published: 3.
#[test]
fn an_empty_bucket_pays_three_events_a_second() {
    let mut ledger = led(false, false, 4_000, 0);
    let mut got = Vec::new();
    for t in (100..=1_000).step_by(100) {
        let (next, ev) = input_event(
            ledger,
            false,
            None,
            N,
            MoveInput::Face(E),
            MoveKind::Turn(E),
            t,
        );
        got.push((next, ev));
        ledger = next;
    }
    let turn = Some(MoveEventKind::Turn);
    assert_eq!(
        got,
        vec![
            (led(false, false, 3_700, 100), None),
            (led(false, false, 3_400, 200), None),
            (led(false, false, 3_100, 300), None),
            (led(false, false, 3_800, 400), turn),
            (led(false, false, 3_500, 500), None),
            (led(false, false, 3_200, 600), None),
            (led(false, false, 3_900, 700), turn),
            (led(false, false, 3_600, 800), None),
            (led(false, false, 3_300, 900), None),
            (led(false, false, 4_000, 1_000), turn),
        ]
    );
    assert_eq!(got.iter().filter(|(_, ev)| ev.is_some()).count(), 3);
}

// ---------------------------------------------------------------- input_event: the change rule

/// The first move after rest publishes a Move, settling the debt to now and charging 1000.
#[test]
fn first_move_after_rest_publishes_a_move() {
    // 2000 - 3 * 100 = 1700, + 1000 = 2700; not held closes the run, the step sets stepped_since_press.
    let got = input_event(
        led(true, false, 2_000, 0),
        false,
        Some(MoveKind::Step(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Step(E),
        100,
    );
    assert_eq!(
        got,
        (led(false, true, 2_700, 100), Some(MoveEventKind::Move))
    );
}

/// A held step whose direction differs from the move before it publishes a Move and opens the run.
#[test]
fn a_held_step_in_a_new_direction_publishes_a_move_and_opens_the_run() {
    let got = input_event(
        led(false, false, 500, 40),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Step(E),
        MoveKind::Step(E),
        40,
    );
    assert_eq!(got, (led(true, true, 1_500, 40), Some(MoveEventKind::Move)));
}

/// A steady step publishes nothing, leaves debt and its stamp unsettled, and opens the run.
#[test]
fn a_steady_step_publishes_nothing_and_leaves_the_debt_unsettled() {
    let got = input_event(
        led(false, false, 2_500, 10),
        true,
        Some(MoveKind::Step(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Step(E),
        5_000,
    );
    assert_eq!(got, (led(true, true, 2_500, 10), None));
}

/// A steady bump publishes nothing and changes nothing on the ledger.
#[test]
fn a_steady_bump_publishes_nothing_and_changes_nothing() {
    let before = led(true, false, 1_234, 7);
    let got = input_event(
        before,
        true,
        Some(MoveKind::Bump(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Bump(E),
        900,
    );
    assert_eq!(got, (before, None));
}

/// A Face that resolves as a step after a step the same way, held, is steady.
#[test]
fn a_held_face_resolving_the_same_step_is_steady() {
    let got = input_event(
        led(false, false, 1_500, 20),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Face(N),
        MoveKind::Step(N),
        900,
    );
    assert_eq!(got, (led(true, true, 1_500, 20), None));
}

/// A Face that bumps is a press, never steady: it publishes a Bump and clears stepped_since_press.
#[test]
fn a_face_that_bumps_is_never_steady() {
    // 3000 - 3 * 500 = 1500, + 1000 = 2500. Run open, bump in the facing direction: not exempt.
    let got = input_event(
        led(true, true, 3_000, 0),
        true,
        Some(MoveKind::Bump(E)),
        E,
        MoveInput::Face(E),
        MoveKind::Bump(E),
        500,
    );
    assert_eq!(
        got,
        (led(true, false, 2_500, 500), Some(MoveEventKind::Bump))
    );
}

/// A Face resolving as a step clears stepped_since_press first, then the step sets it again.
#[test]
fn a_face_resolving_a_step_ends_with_stepped_since_press_set() {
    let got = input_event(
        led(false, true, 0, 0),
        false,
        None,
        E,
        MoveInput::Face(E),
        MoveKind::Step(E),
        0,
    );
    assert_eq!(got, (led(false, true, 1_000, 0), Some(MoveEventKind::Move)));
}

/// A Face resolving as a turn clears stepped_since_press.
#[test]
fn a_face_resolving_a_turn_clears_stepped_since_press() {
    let got = input_event(
        led(false, true, 0, 0),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!(
        got,
        (led(false, false, 1_000, 0), Some(MoveEventKind::Turn))
    );
}

/// Step(E), Jump, Step(E): the second step is published, since the kind before it is a Jump.
#[test]
fn a_step_after_a_jump_publishes_a_move() {
    let got = input_event(
        led(true, true, 1_000, 100),
        true,
        Some(MoveKind::Jump),
        E,
        MoveInput::Step(E),
        MoveKind::Step(E),
        200,
    );
    // 1000 - 300 = 700, + 1000 = 1700.
    assert_eq!(
        got,
        (led(true, true, 1_700, 200), Some(MoveEventKind::Move))
    );
}

/// A turn is always a candidate, even held after the same turn.
#[test]
fn a_turn_is_always_a_candidate() {
    let got = input_event(
        led(false, false, 0, 0),
        true,
        Some(MoveKind::Turn(E)),
        W,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!(
        got,
        (led(false, false, 1_000, 0), Some(MoveEventKind::Turn))
    );
}

/// A jump is published, and a jump after a jump is not steady.
#[test]
fn a_jump_after_a_jump_publishes_a_jump() {
    let got = input_event(
        led(true, true, 0, 0),
        true,
        Some(MoveKind::Jump),
        E,
        MoveInput::Jump,
        MoveKind::Jump,
        10,
    );
    assert_eq!(got, (led(true, true, 1_000, 10), Some(MoveEventKind::Jump)));
}

/// A bump in the facing direction with a run open is not exempt and leaves the run open.
#[test]
fn a_bump_in_the_facing_direction_with_a_run_open_is_not_exempt() {
    let got = input_event(
        led(true, true, 3_000, 1_000),
        true,
        Some(MoveKind::Step(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Bump(E),
        1_000,
    );
    assert_eq!(
        got,
        (led(true, true, 4_000, 1_000), Some(MoveEventKind::Bump))
    );
}

// ---------------------------------------------------------------- input_event: exemptions

/// A turn away from the facing with a run open is exempt: charged 1000, run closed.
#[test]
fn an_exempt_turn_is_charged_and_closes_the_run() {
    let got = input_event(
        led(true, true, 1_000, 0),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!(
        got,
        (led(false, false, 2_000, 0), Some(MoveEventKind::Turn))
    );
}

/// An exempt event on an empty bucket is published and the debt saturates at 4000.
#[test]
fn an_exempt_turn_on_an_empty_bucket_publishes_and_saturates_the_debt() {
    let got = input_event(
        led(true, true, 4_000, 100),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        100,
    );
    assert_eq!(
        got,
        (led(false, false, 4_000, 100), Some(MoveEventKind::Turn))
    );
}

/// An exempt step on an empty bucket is published and reopens the run it ended.
#[test]
fn an_exempt_step_publishes_and_reopens_the_run() {
    let got = input_event(
        led(true, false, 4_000, 0),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Step(E),
        MoveKind::Step(E),
        0,
    );
    assert_eq!(got, (led(true, true, 4_000, 0), Some(MoveEventKind::Move)));
}

/// An exempt bump on an empty bucket is published and closes the run.
#[test]
fn an_exempt_bump_publishes_and_closes_the_run() {
    let got = input_event(
        led(true, true, 4_000, 0),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Step(E),
        MoveKind::Bump(E),
        0,
    );
    assert_eq!(
        got,
        (led(false, false, 4_000, 0), Some(MoveEventKind::Bump))
    );
}

/// A jump is never exempt: with a run open on an empty bucket it is skipped and the run stays open.
#[test]
fn a_jump_is_never_exempt() {
    // 4000 - 3 * 100 = 3700; 3700 + 1000 > 4000: skipped, debt settled to 3700.
    let got = input_event(
        led(true, true, 4_000, 100),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Jump,
        MoveKind::Jump,
        200,
    );
    assert_eq!(got, (led(true, true, 3_700, 200), None));
}

/// Not held closes an open run first, so a direction change is not exempt and is skipped; the step's
/// ledger changes still apply.
#[test]
fn not_held_closes_the_run_so_the_change_is_not_exempt() {
    let got = input_event(
        led(true, false, 3_500, 0),
        false,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Step(E),
        MoveKind::Step(E),
        0,
    );
    assert_eq!(got, (led(false, true, 3_500, 0), None));
}

// ---------------------------------------------------------------- input_event: the bucket boundary

/// Debt 3000 settles to 3000: 3000 + 1000 <= 4000 publishes.
#[test]
fn debt_three_thousand_publishes() {
    let got = input_event(
        led(false, false, 3_000, 50),
        true,
        Some(MoveKind::Turn(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Step(E),
        50,
    );
    assert_eq!(got, (led(true, true, 4_000, 50), Some(MoveEventKind::Move)));
}

/// Debt 3001 is skipped; the skip still applies the run and step changes and restamps the debt.
#[test]
fn debt_three_thousand_and_one_is_skipped() {
    let got = input_event(
        led(false, false, 3_001, 50),
        true,
        Some(MoveKind::Turn(E)),
        E,
        MoveInput::Step(E),
        MoveKind::Step(E),
        50,
    );
    assert_eq!(got, (led(true, true, 3_001, 50), None));
}

/// 334 ms from empty earns 1002: settled 2998, the event publishes.
#[test]
fn refill_of_334_ms_earns_back_one_token() {
    let got = input_event(
        led(false, false, 4_000, 0),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        334,
    );
    assert_eq!(
        got,
        (led(false, false, 3_998, 334), Some(MoveEventKind::Turn))
    );
}

/// 333 ms from empty earns 999: settled 3001, the event is skipped.
#[test]
fn refill_of_333_ms_does_not_earn_back_one_token() {
    let got = input_event(
        led(false, false, 4_000, 0),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        333,
    );
    assert_eq!(got, (led(false, false, 3_001, 333), None));
}

/// A clock that stepped back earns nothing, and the debt keeps its later stamp.
#[test]
fn a_clock_that_stepped_back_earns_nothing() {
    let got = input_event(
        led(false, false, 3_500, 1_000),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!(got, (led(false, false, 3_500, 1_000), None));
}

/// A clock stepped back across the whole i64 range earns nothing, does not overflow, and the
/// debt keeps its later stamp.
#[test]
fn a_clock_stepped_back_across_the_i64_range_earns_nothing() {
    let got = input_event(
        led(false, false, 3_500, i64::MAX),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        i64::MIN,
    );
    assert_eq!(got, (led(false, false, 3_500, i64::MAX), None));
}

/// A clock that steps back and then forward again earns nothing for the gap: only the time past
/// the debt's stamp is earned.
#[test]
fn a_clock_stepped_back_then_forward_earns_only_past_the_stamp() {
    // Empty at 100000. At 0: nothing earned, skipped, stamp kept at 100000.
    let (back, ev) = input_event(
        led(false, false, 4_000, 100_000),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!((back, ev), (led(false, false, 4_000, 100_000), None));
    // At 100001: 3 * 1 = 3 earned, 3997 + 1000 > 4000, skipped.
    let got = input_event(
        back,
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        100_001,
    );
    assert_eq!(got, (led(false, false, 3_997, 100_001), None));
}

/// A stored debt above the burst: a non-exempt event is skipped while settled + 1000 > 4000.
#[test]
fn a_debt_above_the_burst_skips_until_it_settles_to_three_thousand() {
    // 5000 - 3 * 666 = 3002; 3002 + 1000 > 4000: skipped, debt settled to 3002.
    let got = input_event(
        led(false, false, 5_000, 0),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        666,
    );
    assert_eq!(got, (led(false, false, 3_002, 666), None));
}

/// A stored debt above the burst: a non-exempt event publishes once settled + 1000 <= 4000.
#[test]
fn a_debt_above_the_burst_publishes_once_it_settles_below_three_thousand() {
    // 5000 - 3 * 667 = 2999; 2999 + 1000 = 3999 <= 4000: published.
    let got = input_event(
        led(false, false, 5_000, 0),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        667,
    );
    assert_eq!(
        got,
        (led(false, false, 3_999, 667), Some(MoveEventKind::Turn))
    );
}

/// An exempt event published at a debt above the burst leaves the debt at exactly 4000.
#[test]
fn an_exempt_event_on_a_debt_above_the_burst_leaves_exactly_four_thousand() {
    let got = input_event(
        led(true, true, 5_000, 0),
        true,
        Some(MoveKind::Step(N)),
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        0,
    );
    assert_eq!(
        got,
        (led(false, false, 4_000, 0), Some(MoveEventKind::Turn))
    );
}

/// A published stop at a debt above the burst leaves the debt at exactly 4000.
#[test]
fn a_published_stop_on_a_debt_above_the_burst_leaves_exactly_four_thousand() {
    let got = stop_event(led(false, true, 5_000, 0), true, 0);
    assert_eq!(got, (led(false, false, 4_000, 0), true));
}

/// An elapsed time past i64 (i64::MAX minus a negative stamp) does not overflow: the bucket is full.
#[test]
fn a_very_large_elapsed_time_does_not_overflow() {
    let got = input_event(
        led(false, false, 4_000, -1),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        i64::MAX,
    );
    assert_eq!(
        got,
        (
            led(false, false, 1_000, i64::MAX),
            Some(MoveEventKind::Turn)
        )
    );
}

/// Earnings past the u16 range (21846 ms earns 65538) still empty the debt to 0.
#[test]
fn earnings_past_the_u16_range_still_empty_the_debt() {
    let got = input_event(
        led(false, false, 4_000, 0),
        false,
        None,
        N,
        MoveInput::Face(E),
        MoveKind::Turn(E),
        21_846,
    );
    assert_eq!(
        got,
        (led(false, false, 1_000, 21_846), Some(MoveEventKind::Turn))
    );
}

// ---------------------------------------------------------------- stop_event

/// Held with a step since the press: the stop publishes, charged after settling, and closes all.
#[test]
fn a_stop_held_after_a_step_publishes() {
    // 2000 - 3 * 100 = 1700, + 1000 = 2700.
    let got = stop_event(led(true, true, 2_000, 0), true, 100);
    assert_eq!(got, (led(false, false, 2_700, 100), true));
}

/// Held with no step since the press: nothing publishes; debt and stamp are unchanged.
#[test]
fn a_stop_held_without_a_step_publishes_nothing() {
    let got = stop_event(led(true, false, 2_000, 0), true, 100);
    assert_eq!(got, (led(false, false, 2_000, 0), false));
}

/// Not held with a step since the press: nothing publishes; debt and stamp are unchanged.
#[test]
fn a_stop_not_held_after_a_step_publishes_nothing() {
    let got = stop_event(led(true, true, 2_000, 0), false, 100);
    assert_eq!(got, (led(false, false, 2_000, 0), false));
}

/// Not held with no step: nothing publishes; debt and stamp are unchanged.
#[test]
fn a_stop_not_held_without_a_step_publishes_nothing() {
    let got = stop_event(led(false, false, 2_000, 0), false, 100);
    assert_eq!(got, (led(false, false, 2_000, 0), false));
}

/// A published stop saturates the debt at 4000.
#[test]
fn a_published_stop_saturates_the_debt() {
    // 3500 - 3 * 100 = 3200, + 1000 = 4200, capped at 4000.
    let got = stop_event(led(false, true, 3_500, 0), true, 100);
    assert_eq!(got, (led(false, false, 4_000, 100), true));
}

/// A published stop on a clock that stepped back earns nothing before its charge, and the debt
/// keeps its later stamp.
#[test]
fn a_published_stop_on_a_clock_stepped_back_earns_nothing() {
    let got = stop_event(led(false, true, 2_000, 1_000), true, 0);
    assert_eq!(got, (led(false, false, 3_000, 1_000), true));
}

// ---------------------------------------------------------------- y.6: an empty frozen bucket

/// The caller's bookkeeping around the rule: held, the previous kind and the facing.
struct Walker {
    ledger: EventLedger,
    held: bool,
    prev: Option<MoveKind>,
    facing: Direction,
}

impl Walker {
    fn input(&mut self, input: MoveInput, kind: MoveKind, now: i64) -> Option<MoveEventKind> {
        let (next, ev) = input_event(
            self.ledger,
            self.held,
            self.prev,
            self.facing,
            input,
            kind,
            now,
        );
        self.ledger = next;
        self.prev = Some(kind);
        match kind {
            MoveKind::Step(d) | MoveKind::Turn(d) | MoveKind::Bump(d) => self.facing = d,
            MoveKind::Jump => {}
        }
        if matches!(input, MoveInput::Step(_) | MoveInput::Face(_)) {
            self.held = true;
        }
        ev
    }

    fn stop(&mut self, now: i64) -> bool {
        let (next, published) = stop_event(self.ledger, self.held, now);
        self.ledger = next;
        self.held = false;
        published
    }
}

/// The first window `(i, j)` of `(published, is_step)` entries whose published count exceeds
/// 1 + its step count.
fn first_window_over_bound(trace: &[(bool, bool)]) -> Option<(usize, usize)> {
    for i in 0..trace.len() {
        let (mut published, mut steps) = (0usize, 0usize);
        for (j, &(p, s)) in trace.iter().enumerate().skip(i) {
            published += usize::from(p);
            steps += usize::from(s);
            if published > 1 + steps {
                return Some((i, j));
            }
        }
    }
    None
}

fn dir_of(d: u8) -> Direction {
    match d % 4 {
        0 => N,
        1 => S,
        2 => E,
        _ => W,
    }
}

/// A rolling-key staircase from a held east walk on an empty frozen bucket: each Turn is published
/// as exempt, each leg's Move is skipped.
#[test]
fn rolling_key_staircase_publishes_each_turn_and_skips_each_move_wr261204_y6() {
    const T: i64 = 5_000;
    let mut w = Walker {
        ledger: led(true, true, 4_000, T),
        held: true,
        prev: Some(MoveKind::Step(E)),
        facing: E,
    };
    let mut trace = Vec::new();
    for d in [N, E, N, E, N, E, N, E] {
        let turn = w.input(MoveInput::Face(d), MoveKind::Turn(d), T);
        assert_eq!(
            (w.ledger, turn),
            (led(false, false, 4_000, T), Some(MoveEventKind::Turn)),
            "turn {d:?}"
        );
        trace.push((turn.is_some(), false));
        let step = w.input(MoveInput::Step(d), MoveKind::Step(d), T);
        assert_eq!(
            (w.ledger, step),
            (led(true, true, 4_000, T), None),
            "step {d:?}"
        );
        trace.push((step.is_some(), true));
    }
    assert_eq!(first_window_over_bound(&trace), None);
}

/// A facing-direction tap from rest on an empty frozen bucket: the Move is skipped, the stop published.
#[test]
fn facing_direction_tap_skips_the_move_and_publishes_the_stop_wr261204_y6() {
    const T: i64 = -77;
    let mut w = Walker {
        ledger: led(false, false, 4_000, T),
        held: false,
        prev: None,
        facing: E,
    };
    let tap = w.input(MoveInput::Face(E), MoveKind::Step(E), T);
    assert_eq!((w.ledger, tap), (led(false, true, 4_000, T), None));
    let stop = w.stop(T);
    assert_eq!((w.ledger, stop), (led(false, false, 4_000, T), true));
    assert_eq!(
        first_window_over_bound(&[(tap.is_some(), true), (stop, false)]),
        None
    );
}

proptest! {
    /// From an empty bucket with time frozen, in every contiguous window of operations the
    /// published events number at most 1 + the inputs that resolved as a step; the debt stays
    /// 4000 stamped at the frozen time.
    #[test]
    fn published_events_from_an_empty_frozen_bucket_are_bounded_by_steps_wr261204_y6(
        t in any::<i64>(),
        facing0 in 0u8..4,
        held0 in any::<bool>(),
        run0 in any::<bool>(),
        stepped0 in any::<bool>(),
        ops in proptest::collection::vec((0u8..6, 0u8..4), 0..48),
    ) {
        let mut w = Walker { ledger: led(run0, stepped0, 4_000, t), held: held0, prev: None, facing: dir_of(facing0) };
        let mut trace = Vec::new();
        for (op, d) in ops {
            let d = dir_of(d);
            let away = d != w.facing;
            let (published, is_step) = match op {
                0 => (w.input(MoveInput::Step(d), MoveKind::Step(d), t).is_some(), true),
                1 => (w.input(MoveInput::Step(d), MoveKind::Bump(d), t).is_some(), false),
                2 if away => (w.input(MoveInput::Face(d), MoveKind::Turn(d), t).is_some(), false),
                2 => (w.input(MoveInput::Face(d), MoveKind::Step(d), t).is_some(), true),
                3 if away => (w.input(MoveInput::Face(d), MoveKind::Turn(d), t).is_some(), false),
                3 => (w.input(MoveInput::Face(d), MoveKind::Bump(d), t).is_some(), false),
                4 => (w.input(MoveInput::Jump, MoveKind::Jump, t).is_some(), false),
                _ => (w.stop(t), false),
            };
            prop_assert_eq!((w.ledger.debt, w.ledger.debt_at_ms), (4_000u16, t));
            trace.push((published, is_step));
        }
        prop_assert_eq!(first_window_over_bound(&trace), None, "trace {:?}", trace);
    }
}
