//! Weather / field-state types and the weather attack modifier — game-core layer.
//!
//! No I/O, no clock, no RNG. The attack modifier is integer-only (3/2 or 1/2 scale).
//! No rule in this crate sets the weather, counts it down or deals weather damage:
//! the values those rules produce are recorded in
//! `docs/refactors/combat-carried-rules.md` ("Values the removed weather and ability
//! rules produce").

use serde::{Deserialize, Serialize};

use crate::monster::types::Affinity;

// ===========================================================================
// WeatherKind — payload-free discriminant for content
// ===========================================================================

/// Payload-free weather discriminant, used in `SkillDef.sets_weather` content.
///
/// Exhaustive — a new variant forces a compile-time update at every match site
/// (OCP gate). Does NOT need `SpacetimeType` (content-only; the
/// runtime type is `WeatherEffect`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WeatherKind {
    Rain,
    Sun,
    Sandstorm,
    Hail,
}

// ===========================================================================
// WeatherEffect — runtime battle-field state
// ===========================================================================

/// The active field weather — stored in `BattleState.weather`.
///
/// Each variant carries `turns_remaining: u8`, the turns the weather has left.
///
/// `SpacetimeType` is cfg-gated: `WeatherEffect` is nested inside `BattleState`
/// which is stored in the `battle` table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub enum WeatherEffect {
    Rain { turns_remaining: u8 },
    Sun { turns_remaining: u8 },
    Sandstorm { turns_remaining: u8 },
    Hail { turns_remaining: u8 },
}

// ===========================================================================
// Weather damage modifier for attack resolution
// ===========================================================================

/// Returns an integer `(numerator, denominator)` scale factor for an attack
/// under the current weather.
///
/// Applied to damage AFTER the type-effectiveness and variance steps:
/// `final_dmg = base_dmg * numer / denom`.
///
/// Rules:
/// - Rain: Water attacks × 3/2, Fire attacks × 1/2, others × 1
/// - Sun:  Fire attacks × 3/2, Water attacks × 1/2, others × 1
/// - Sandstorm, Hail, None: no attack modifier (× 1)
///
/// Integer-only: the multiplier is applied by callers on a `u64` intermediate
/// (already upcast from u16), so `variance_mod * 3` cannot overflow u64 in
/// practice — max game damage values are far below `u64::MAX / 3`.
#[must_use]
pub fn weather_attack_modifier(
    weather: Option<&WeatherEffect>,
    skill_affinity: Affinity,
) -> (u64, u64) {
    match weather {
        Some(WeatherEffect::Rain { .. }) => match skill_affinity {
            Affinity::Water => (3, 2),
            Affinity::Fire => (1, 2),
            _ => (1, 1),
        },
        Some(WeatherEffect::Sun { .. }) => match skill_affinity {
            Affinity::Fire => (3, 2),
            Affinity::Water => (1, 2),
            _ => (1, 1),
        },
        Some(WeatherEffect::Sandstorm { .. }) | Some(WeatherEffect::Hail { .. }) | None => (1, 1),
    }
}
