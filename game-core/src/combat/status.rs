//! The end-of-round status tick, [`tick_status`]: Sleep counts down, Freeze thaws on a roll.
//!
//! No I/O, no clock, no RNG: the caller supplies the thaw roll.
//! The Poison and Burn damage and the turn-skip rule are stated in `crate::tactics`
//! (`upkeep::status_tick_damage`, `queue::status_blocks_turn`).

use super::types::StatusEffect;

/// The status after one end-of-round tick; `None` once it has expired.
///
/// - `Sleep` cures at 1 or 0 turns left, and otherwise has one turn fewer.
/// - `Freeze` thaws when `freeze_thaw_roll` (0–99) is 80 or more.
/// - `Poison`, `Burn` and `Paralysis` are returned as they are.
#[must_use]
pub fn tick_status(status: StatusEffect, freeze_thaw_roll: u8) -> Option<StatusEffect> {
    match status {
        StatusEffect::Sleep { turns_remaining } => {
            if turns_remaining <= 1 {
                None
            } else {
                Some(StatusEffect::Sleep {
                    turns_remaining: turns_remaining - 1,
                })
            }
        }
        StatusEffect::Freeze => {
            if freeze_thaw_roll >= 80 {
                None
            } else {
                Some(StatusEffect::Freeze)
            }
        }
        StatusEffect::Poison | StatusEffect::Burn | StatusEffect::Paralysis => Some(status),
    }
}
