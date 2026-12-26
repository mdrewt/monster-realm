//! Enemy AI skill picker — pure, deterministic, no randomness.
//!
//! The AI evaluates each skill the active monster knows and picks the one that
//! would deal the most damage against the defender. STAB and type-effectiveness
//! are both considered; power is the tiebreaker.
//!
//! If the attacker's `known_skill_ids` is empty or none of its ids resolve to a
//! `SkillDef` in the `skills` slice, the function panics (content integrity).

use crate::content::SkillDef;

use super::type_chart::TypeChart;
use super::types::BattleMonster;

/// Pick the skill id that maximises damage output against `defender`.
///
/// Evaluates each skill in the attacker's `known_skill_ids` that exists in
/// `skills`, then returns the `id` of the skill with the best damage score:
///   score = power * effectiveness * stab_factor
///
/// where:
/// - `stab_factor` is 3/2 if `skill.affinity == attacker.affinity`, else 1
/// - `effectiveness` is the raw value from `TypeChart`
///
/// # Panics
/// Panics if `attacker.known_skill_ids` is empty or none of the ids appear in
/// `skills` — this is a content-integrity failure.
pub fn pick_best_skill(
    attacker: &BattleMonster,
    defender: &BattleMonster,
    skills: &[SkillDef],
    type_chart: &TypeChart,
) -> u32 {
    let mut best_id: Option<u32> = None;
    let mut best_score: u32 = 0;

    for &skill_id in &attacker.known_skill_ids {
        if let Some(skill) = skills.iter().find(|s| s.id == skill_id) {
            let eff = u32::from(type_chart.effectiveness(skill.affinity, defender.affinity));
            let power = u32::from(skill.power);
            // Multiply by 3 for STAB, 2 for non-STAB (avoids fractions)
            let stab = if skill.affinity == attacker.affinity {
                3
            } else {
                2
            };
            let score = power * eff * stab;
            if best_id.is_none() || score > best_score {
                best_score = score;
                best_id = Some(skill_id);
            }
        }
    }

    best_id.expect("attacker must have at least one known skill in the skill registry")
}
