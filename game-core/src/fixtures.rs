//! Content rows for tests.
//!
//! Compiled for game-core's own unit tests and for a crate that enables the `fixtures` feature in
//! its dev-dependencies. No production code calls it.

use crate::content::SkillDef;
use crate::monster::types::Affinity;

/// A skill row with the given id, affinity, power and accuracy.
///
/// The other fields are `name: "Skill{id}"`, `pp: 20`, `sets_weather: None` and
/// `applies_status: None`. A test that needs another value writes it over the fixture with
/// struct-update syntax: `SkillDef { pp: 5, ..skill(1, Affinity::Fire, 40, 100) }`.
///
/// The checks of a skill's own row accept those four values. The caller chooses the id, power and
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
    }
}
