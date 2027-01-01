//! Taming value types — encounter tables and entries, and the values the
//! encounter countdown's rules pass around. All types are pure data; no I/O, no
//! clock, no RNG.

use serde::{Deserialize, Serialize};

use crate::monster::types::Level;
use crate::tactics::encounter::PackWeights;
use crate::types::{EncounterKind, TilePos};
use crate::world::ZoneTileMaps;

/// A single entry in an encounter table — one spawnable species with weight
/// and level range.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct EncounterEntry {
    pub species_id: u32,
    pub weight: u16,
    pub min_level: Level,
    pub max_level: Level,
}

impl EncounterEntry {
    /// Whether `level` is in this entry's band, both ends included.
    #[must_use]
    pub fn holds(&self, level: u8) -> bool {
        (self.min_level.as_u8()..=self.max_level.as_u8()).contains(&level)
    }
}

/// One encounter kind's rate in a zone's table, per mille. Content validation
/// (`validate_encounters`) holds it to `0..=999`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KindRate {
    pub kind: EncounterKind,
    pub rate: u16,
}

/// A per-zone encounter table: one per-mille rate per encounter kind, the
/// weighted species pool every kind of the zone draws from, and the pack
/// weights and battle maps of a wild battle started in the zone. RON spells
/// every field, and a key the struct does not have is a load error.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EncounterTable {
    pub zone_id: u32,
    /// A kind the list does not name has rate 0.
    pub rates: Vec<KindRate>,
    pub entries: Vec<EncounterEntry>,
    /// The pack-size weights of a wild battle started in the zone, per mille
    /// (they sum to 1000).
    pub pack_weights: PackWeights,
    /// The PvE battle maps a wild battle of the zone is fought on: ids into
    /// `battle_maps/`; the map is `pool[encounter_seed % len]`.
    pub battle_map_pool: Vec<u32>,
}

impl EncounterTable {
    /// The per-mille rate of `kind` in this zone: the rate listed for it
    /// (validated content lists a kind at most once), 0 when none is.
    #[must_use]
    pub fn rate_of(&self, kind: EncounterKind) -> u16 {
        rate_of(&self.rates, kind)
    }
}

/// The per-mille rate `rates` lists for `kind`, 0 when it lists none.
#[must_use]
pub fn rate_of(rates: &[KindRate], kind: EncounterKind) -> u16 {
    rates.iter().find(|r| r.kind == kind).map_or(0, |r| r.rate)
}

/// Who took a step. Only a player's step can cost encounter budget.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mover {
    Player,
    Npc,
}

/// The player statuses that change a step's encounter cost. None exists; the
/// cost rule and the fold take the value so that adding one changes neither
/// signature.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CostState {}

/// What a character's row says of its encounter countdown: the budget `left`, in
/// cost units, and the `grace`. Each applied input takes 1 from `grace`, and a
/// wild battle may start on the input that leaves it at 0: the `grace`-th one,
/// or the first when `grace` is 0.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct EncounterHint {
    pub left: u32,
    pub grace: u8,
}

/// Where `predicted_stop` says a wild battle starts: on the tile the pending input
/// at `input_index` ends on, in `zone_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PredictedStop {
    pub input_index: usize,
    pub zone_id: u32,
    pub tile: TilePos,
}

/// The content `predicted_stop` replays through: every zone's tile map and every
/// zone's encounter table (a replay can cross a warp into another zone).
#[derive(Debug, Clone, Copy)]
pub struct EncounterContent<'a> {
    pub maps: &'a ZoneTileMaps,
    pub tables: &'a [EncounterTable],
}

impl<'a> EncounterContent<'a> {
    /// The rates and the entries of `zone_id`'s encounter table, both empty for a zone
    /// with no table.
    #[must_use]
    pub fn rates_and_entries(&self, zone_id: u32) -> (&'a [KindRate], &'a [EncounterEntry]) {
        self.tables
            .iter()
            .find(|t| t.zone_id == zone_id)
            .map_or((&[], &[]), |t| (&t.rates, &t.entries))
    }
}

/// The species and level of the wild `resolve_spawn` gives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WildSpawn {
    pub species_id: u32,
    pub level: Level,
}
