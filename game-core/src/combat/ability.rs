//! Passive ability data: the status kinds and the effects a species' ability names.
//!
//! Abilities are data-driven: content defines which species has which ability
//! (`crate::content::AbilityDef`, checked by `crate::content::validate_abilities`).
//! No rule in this crate applies an [`AbilityEffect`] to a battle. The values the
//! entry-heal and status-immunity rules produce, and the moments they apply at, are
//! recorded in `docs/refactors/combat-carried-rules.md` ("Values the removed weather
//! and ability rules produce").

use serde::{Deserialize, Serialize};

// ===========================================================================
// StatusKind — payload-free discriminant for immunity checks. A test in
// `crate::content` reads this file as text to ban `serde(skip)`, so it stays here.
// ===========================================================================

/// Payload-free discriminant for status immunity.
///
/// Mirrors [`StatusEffect`](super::types::StatusEffect) variants without the
/// `turns_remaining` payload so `StatusImmunity` content is unambiguous:
/// `StatusImmunity(immune_to: Sleep)` is valid and means "immune to Sleep regardless
/// of remaining turns".
///
/// Exhaustive: every `match` on a `StatusKind` names each variant, so a new variant
/// is a compile error at each of them. A test in `crate::content` holds that
/// `StatusKind` and `StatusEffect` declare the same variant names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub enum StatusKind {
    Poison,
    Burn,
    Paralysis,
    Sleep,
    Freeze,
}

// ===========================================================================
// AbilityEffect — exhaustive passive ability effect enum (OCP gate)
// ===========================================================================

/// A passive ability's game effect. Exhaustive — do NOT add `#[non_exhaustive]`.
///
/// A new variant forces a compile-time exhaustive-`match` update at every
/// resolution site (OCP gate). Every site must handle every variant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AbilityEffect {
    /// Complete immunity to a specific status condition.
    ///
    /// Matching is by kind (see [`StatusKind`]): a Sleep-immune monster is immune
    /// to Sleep regardless of `turns_remaining`.
    StatusImmunity { immune_to: StatusKind },

    /// Heal `max_hp / denom` HP (minimum 1) when this monster enters the active slot.
    ///
    /// `denom` must be ≥ 2 (validated by [`crate::content::validate_abilities`]).
    /// A `denom` of 0 or 1 would grant a free full-heal on every entry, which
    /// is rejected as invalid content.
    EntryHeal { denom: u16 },
}
