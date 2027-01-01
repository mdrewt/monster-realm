//! Content rows for tests.
//!
//! Compiled for game-core's own unit tests and for a crate that enables the `fixtures` feature in
//! its dev-dependencies. No production code calls it.

use crate::content::{ItemDef, SkillDef, Species};
use crate::monster::types::{Affinity, StatBlock};
use crate::tactics::{
    FfFilter, MoveClass, Origin, PackWeights, Role, Shape, Stance, TacticsSkillDef,
    TacticsSpeciesDef, Tier,
};
use crate::taming::types::{EncounterEntry, EncounterTable, KindRate};

/// A skill row with the given id, affinity, power and accuracy.
///
/// The other fields are `name: "Skill{id}"`, `pp: 20`, `sets_weather: None`,
/// `applies_status: None` and `tactics`: a melee Light (`tier: Light`, `range_min: 1`,
/// `range_max: 1`, `origin: TargetUnit`, `shape: Single`, `radius: 0`, `ff_filter: Enemies`). A test
/// that needs another value writes it over the fixture with struct-update syntax:
/// `SkillDef { pp: 5, ..skill(1, Affinity::Fire, 40, 100) }`. A test whose result depends on a tier
/// or a geometry writes `tactics`.
///
/// The checks of a skill's own row accept those five values. The caller chooses the id, power and
/// accuracy, so it can also build a row the checks refuse.
#[must_use]
pub fn skill(id: u32, affinity: Affinity, power: u16, accuracy: u8) -> SkillDef {
    SkillDef {
        id,
        name: format!("Skill{id}"),
        affinity,
        power,
        accuracy,
        pp: 20,
        sets_weather: None,
        applies_status: None,
        tactics: TacticsSkillDef {
            tier: Tier::Light,
            range_min: 1,
            range_max: 1,
            origin: Origin::TargetUnit,
            shape: Shape::Single,
            radius: 0,
            ff_filter: FfFilter::Enemies,
        },
    }
}

/// A species row with the given id, affinity and base stats.
///
/// The other fields are `name: "Species{id}"`, `learnable_skill_ids: vec![1]`, `ability: None`,
/// `tier: 0` and `tactics`: a walking Striker (`movement: Walk`, `role: Striker`,
/// `stance: Aggressive`, `kit: [1, 2]`, `signature: None`, `footprint: 1`). A test that needs
/// another value writes it over the fixture with struct-update syntax:
/// `Species { tier: 1, ..species(1, Affinity::Fire, base_stats) }`.
///
/// The checks of a species' own row accept those five values. A test that joins the species to a
/// skill registry sets the skill ids itself, the two of `tactics.kit` among them.
#[must_use]
pub fn species(id: u32, affinity: Affinity, base_stats: StatBlock) -> Species {
    Species {
        id,
        name: format!("Species{id}"),
        base_stats,
        affinity,
        learnable_skill_ids: vec![1],
        ability: None,
        tier: 0,
        tactics: TacticsSpeciesDef {
            movement: MoveClass::Walk,
            role: Role::Striker,
            stance: Stance::Aggressive,
            kit: [1, 2],
            signature: None,
            footprint: 1,
        },
    }
}

/// An item row with the given id and no role.
///
/// The other fields are `name: "Item{id}"`, `description: "A test item."`, `recruit_bonus: 0`,
/// `train_stat: None`, `train_amount: 0`, `sell_price: 0`, `cure_status: None`,
/// `essence_affinity: None`, `essence_amount: 0` and `battle_use: None`. A test that needs another
/// value writes it over the fixture with struct-update syntax:
/// `ItemDef { sell_price: 50, ..item(1) }`.
///
/// The checks of an item's own row accept those ten values.
#[must_use]
pub fn item(id: u32) -> ItemDef {
    ItemDef {
        id,
        name: format!("Item{id}"),
        description: "A test item.".to_string(),
        recruit_bonus: 0,
        train_stat: None,
        train_amount: 0,
        sell_price: 0,
        cure_status: None,
        essence_affinity: None,
        essence_amount: 0,
        battle_use: None,
    }
}

/// An encounter table with the given zone id, rates and entries.
///
/// The caller names those three, so a table with no rates or no entries is one whose test wrote
/// the empty list. The other two fields hold values their own checks accept: `pack_weights` is
/// `PackWeights::DEFAULT` (600/300/100, which sum to 1000) and `battle_map_pool` is `[1]` (not
/// empty). Map 1 is a map only where the test loads one: a test that joins the pool to battle maps
/// sets the pool.
#[must_use]
pub fn encounter_table(
    zone_id: u32,
    rates: Vec<KindRate>,
    entries: Vec<EncounterEntry>,
) -> EncounterTable {
    EncounterTable {
        zone_id,
        rates,
        entries,
        pack_weights: PackWeights::DEFAULT,
        battle_map_pool: vec![1],
    }
}
