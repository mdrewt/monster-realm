//! The end-of-turn status tick, [`tick_status`]: Sleep counts down, Freeze thaws on a roll.
//!
//! No I/O, no clock, no RNG. All variance is caller-supplied via [`StatusVariance`].
//! The Poison and Burn damage and the turn-skip rule are stated in `crate::tactics`
//! (`upkeep::status_tick_damage`, `queue::status_blocks_turn`).

use super::types::{BattleEvent, SideId};
// StatusEffect is defined in types.rs (to avoid circular import with BattleMonster.status).
// Re-exported here so callers that import `crate::combat::status::StatusEffect` still resolve.
pub use super::types::StatusEffect;

/// Tracks the per-slot status for both sides of a battle.
pub struct BattleStatusStore {
    pub side_a: Vec<Option<StatusEffect>>,
    pub side_b: Vec<Option<StatusEffect>>,
}

impl BattleStatusStore {
    pub fn new(a_size: usize, b_size: usize) -> Self {
        BattleStatusStore {
            side_a: vec![None; a_size],
            side_b: vec![None; b_size],
        }
    }
}

/// Injected variance for status checks — caller-supplied so the rules stay pure.
pub struct StatusVariance {
    /// 0–99: a Paralysis turn-skip roll for side A. No rule reads it: `tick_status` skips no
    /// turn, and `tactics::queue::status_blocks_turn` takes its roll as an argument.
    pub action_skip_roll_a: u8,
    /// See `action_skip_roll_a`.
    pub action_skip_roll_b: u8,
    /// 0–99: Freeze thaws when this value is >= 80 for side A.
    pub freeze_thaw_roll_a: u8,
    /// 0–99: Freeze thaws when this value is >= 80 for side B.
    pub freeze_thaw_roll_b: u8,
    /// Reserved for a probabilistic wake chance. No rule reads it: Sleep cures by
    /// turn count in `tick_status`.
    pub sleep_wake_roll_a: u8,
    /// See `sleep_wake_roll_a`.
    pub sleep_wake_roll_b: u8,
}

// ---------------------------------------------------------------------------
// Status tick (end-of-turn)
// ---------------------------------------------------------------------------

/// Advance time-based statuses by one turn and emit [`BattleEvent::StatusCured`]
/// for any that expire.
///
/// - `Sleep`: decrements `turns_remaining`; cures when it reaches 0.
/// - `Freeze`: thaws when `freeze_thaw_roll >= 80`.
/// - Other statuses: no tick action.
///
/// **Bench slots tick normally** (all `side_a` / `side_b` store slots are iterated,
/// not just `active`). A Sleeping bench monster's `turns_remaining` decrements each
/// turn, so it may wake before being swapped back in. This is intentional: status
/// expiry is time-based (turn-count), not participation-based. The consequence is
/// that a player can bench-cycle a Sleeping monster across N turns to cure it without
/// spending an Antidote-tier item — a design-accepted trade-off.
pub fn tick_status(status: &mut BattleStatusStore, variance: &StatusVariance) -> Vec<BattleEvent> {
    let mut events = Vec::new();

    for (slot_idx, slot) in status.side_a.iter_mut().enumerate() {
        if let Some(ev) = tick_one_slot(
            slot,
            SideId::SideA,
            slot_idx as u32,
            variance.freeze_thaw_roll_a,
        ) {
            events.push(ev);
        }
    }
    for (slot_idx, slot) in status.side_b.iter_mut().enumerate() {
        if let Some(ev) = tick_one_slot(
            slot,
            SideId::SideB,
            slot_idx as u32,
            variance.freeze_thaw_roll_b,
        ) {
            events.push(ev);
        }
    }

    events
}

fn tick_one_slot(
    slot: &mut Option<StatusEffect>,
    side: SideId,
    slot_idx: u32,
    freeze_thaw_roll: u8,
) -> Option<BattleEvent> {
    match slot {
        Some(StatusEffect::Sleep { turns_remaining }) => {
            if *turns_remaining <= 1 {
                *slot = None;
                Some(BattleEvent::StatusCured {
                    side,
                    slot: slot_idx,
                })
            } else {
                *turns_remaining -= 1;
                None
            }
        }
        Some(StatusEffect::Freeze) => {
            if freeze_thaw_roll >= 80 {
                *slot = None;
                Some(BattleEvent::StatusCured {
                    side,
                    slot: slot_idx,
                })
            } else {
                None
            }
        }
        None
        | Some(StatusEffect::Poison)
        | Some(StatusEffect::Burn)
        | Some(StatusEffect::Paralysis) => None,
    }
}
