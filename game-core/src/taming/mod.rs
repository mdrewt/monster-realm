//! Taming module — weighted species selection, the encounter countdown
//! and recruit-chance arithmetic (M8a). All pure and deterministic.

pub mod rules;
pub mod types;

#[cfg(test)]
mod rules_countdown_tests;
#[cfg(test)]
pub mod rules_tests;

pub use rules::{
    attempt_recruit, draw_budget, encounter_cost, encounter_step_cost, predicted_stop,
    recruit_chance, resolve_spawn, roll_encounter, MISSING_HP_FACTOR, RECRUIT_BASE_RATE,
};
pub use types::{
    CostState, EncounterContent, EncounterEntry, EncounterHint, EncounterTable, KindRate, Mover,
    PredictedStop, WildSpawn,
};
