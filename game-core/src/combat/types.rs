//! Combat value types — the cross-boundary contract for a single battle.
//!
//! All types are pure data (no I/O, no clock, no RNG).
//! Serde derives keep server↔client serialisation in sync.

use serde::{Deserialize, Serialize};

use crate::monster::types::{Affinity, StatBlock};
// WeatherEffect is defined in weather.rs (sibling module); used in BattleState.weather
// and BattleEvent::WeatherSet. No circular type dependency: BattleState → WeatherEffect
// is one-way; WeatherEffect does not contain BattleState.
use super::weather::WeatherEffect;

// ===========================================================================
// Status effects (moved here from status.rs to avoid circular import with
// BattleMonster.status — status.rs re-exports this for backward-compat)
// ===========================================================================

/// A per-monster status condition. Exhaustive `match` required at every
/// resolution site — a new variant forces a compile error.
///
/// `SpacetimeType` is cfg-gated: the type is wired into `BattleMonster` which
/// is nested inside `BattleState` stored in the `battle` table.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub enum StatusEffect {
    Poison,
    Burn,
    Paralysis,
    Sleep { turns_remaining: u8 },
    Freeze,
}

// ===========================================================================
// Core combat types
// ===========================================================================

/// A monster projected into battle — only the fields the combat engine needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct BattleMonster {
    pub species_id: u32,
    pub affinity: Affinity,
    pub level: u8,
    pub current_hp: u16,
    pub max_hp: u16,
    pub stats: StatBlock,
    pub known_skill_ids: Vec<u32>,
    /// Per-monster status condition persisted across turns.
    /// `#[serde(default)]` ensures additive schema compat: old `battle.state`
    /// rows deserialize `status = None`.
    #[serde(default)]
    pub status: Option<StatusEffect>,
}

impl BattleMonster {
    /// Returns `true` when HP has reached 0 (the monster is out of battle).
    #[must_use]
    pub fn is_fainted(&self) -> bool {
        self.current_hp == 0
    }
}

/// Why a checked swap was rejected (game-core-internal; never stored/sent — no serde/SpacetimeType).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SwapError {
    /// `idx` is past the end of `team` (also covers an empty team).
    OutOfBounds,
    /// The target slot's monster has fainted (`current_hp == 0`).
    Fainted,
}

/// One side of the battle: the active slot index and the full team roster.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct BattleSide {
    /// Index into `team` for the currently-active monster (u32 for SpacetimeType).
    /// Established by [`BattleSide::with_lead`] at construction and mutated ONLY
    /// by [`BattleSide::set_active`] thereafter — those two are the whole
    /// sanctioned surface.
    pub active: u32,
    pub team: Vec<BattleMonster>,
}

impl BattleSide {
    /// Build a side from `team`, seating the FIRST non-fainted member as the
    /// active lead. This is the second sanctioned way to establish
    /// `active`, alongside [`BattleSide::set_active`]: `set_active` is
    /// the mid-battle swap mutator, `with_lead` is the construction-time selector.
    ///
    /// Returns `None` when `team` is empty or every member has fainted. That
    /// `None` IS the "this side has a conscious member" precondition — callers
    /// fold their own check into it rather than testing separately.
    ///
    /// `team` is returned UNMODIFIED: never sorted, rotated, filtered or
    /// truncated. `team[i]` is positionally coupled to the caller's monster-id
    /// list (post-battle HP write-back and the XP award loop), and that coupling
    /// is only ever checked by length — a permutation here would be silent
    /// corruption. This constructor computes `active` and nothing else.
    #[must_use]
    pub fn with_lead(team: Vec<BattleMonster>) -> Option<BattleSide> {
        let active = team.iter().position(|m| !m.is_fainted())? as u32;
        Some(BattleSide { active, team })
    }

    /// Borrow the currently-active monster.
    #[must_use]
    pub fn active_monster(&self) -> &BattleMonster {
        &self.team[self.active as usize]
    }

    /// Mutably borrow the currently-active monster.
    pub fn active_monster_mut(&mut self) -> &mut BattleMonster {
        &mut self.team[self.active as usize]
    }

    /// The index of the first non-fainted member that is NOT the current active.
    #[must_use]
    pub fn next_conscious_index(&self) -> Option<u32> {
        self.team
            .iter()
            .enumerate()
            .find(|(i, m)| *i as u32 != self.active && !m.is_fainted())
            .map(|(i, _)| i as u32)
    }

    /// Set the active slot to `idx`, rejecting illegal swaps (reject-not-clamp).
    /// The checked way to change `active`: it never leaves `active` on an out-of-range
    /// or fainted slot. Bounds is checked BEFORE the fainted index, so an
    /// out-of-range index can never panic-index `team[idx]`.
    /// Returns `Err(SwapError::OutOfBounds)` if `idx as usize >= team.len()`,
    /// `Err(SwapError::Fainted)` if the target is fainted, else sets `active` and returns `Ok(())`.
    /// On any `Err`, `active` is left unchanged.
    pub fn set_active(&mut self, idx: u32) -> Result<(), SwapError> {
        if idx as usize >= self.team.len() {
            return Err(SwapError::OutOfBounds);
        }
        if self.team[idx as usize].is_fainted() {
            return Err(SwapError::Fainted);
        }
        self.active = idx;
        Ok(())
    }
}

/// High-level outcome of the battle; `Ongoing` until a terminal condition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub enum BattleOutcome {
    Ongoing,
    SideAWins,
    SideBWins,
    Fled,
}

/// The full mutable state of a battle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "spacetimedb", derive(spacetimedb::SpacetimeType))]
pub struct BattleState {
    pub side_a: BattleSide,
    pub side_b: BattleSide,
    pub outcome: BattleOutcome,
    pub turn_number: u16,
    /// Active field weather — ticks down each turn and clears on expiry.
    /// `#[serde(default)]` ensures additive schema compat:
    /// old `battle.state` rows deserialise `weather = None`.
    #[serde(default)]
    pub weather: Option<WeatherEffect>,
}

/// A discriminant for which side of the battle we refer to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SideId {
    SideA,
    SideB,
}

/// Type-effectiveness bucket, derived from the raw effectiveness value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Effectiveness {
    Immune,
    NotVeryEffective,
    Neutral,
    SuperEffective,
}

/// Atomic event of the 1v1 rules. `tick_status` emits `StatusCured`; the weather rules
/// of `combat` emit `Faint`, `Switch`, `BattleEnd`, `WeatherDamage` and `WeatherExpired`.
/// Nothing emits `Damage`, `Miss`, `StatusApplied`, `StatusDamage`, `ActionBlocked` or
/// `WeatherSet`.
///
/// DO NOT add `SpacetimeType` here — `BattleEvent` is transient (a return value
/// only, never stored in a table). Adding it would make new variants a
/// breaking wire-format change for old clients.
#[non_exhaustive]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum BattleEvent {
    Damage {
        side: SideId,
        amount: u16,
        effectiveness: Effectiveness,
    },
    Faint {
        side: SideId,
    },
    Switch {
        side: SideId,
        new_active: u32,
    },
    BattleEnd {
        winner: SideId,
    },
    Miss {
        side: SideId,
    },
    /// A status condition applied to the monster at `slot` on the given side by a
    /// skill with `applies_status`. The tactical engine reports an applied status as
    /// `TacticalEvent::StatusApplied`.
    StatusApplied {
        side: SideId,
        /// Team slot index of the targeted monster.
        slot: u32,
        status: StatusEffect,
    },
    /// Damage applied at end of turn by Poison (`max_hp/8`) or Burn (`max_hp/16`).
    StatusDamage {
        side: SideId,
        amount: u16,
    },
    /// A side's action was skipped due to Paralysis, Sleep, or Freeze.
    ActionBlocked {
        side: SideId,
    },
    /// A status condition expired naturally (Sleep reached 0 turns, Freeze thawed).
    /// `slot` is the team-index of the monster whose status was cured (RT-S14-01 fix).
    StatusCured {
        side: SideId,
        /// Team slot index that was cured — distinguishes bench cures from active-slot cures.
        slot: u32,
    },
    /// Weather was set by a skill or ability. Carries the new weather state
    /// (including `turns_remaining`) so the client can display the weather banner.
    WeatherSet {
        weather: WeatherEffect,
    },
    /// End-of-turn chip damage dealt by Sandstorm or Hail to a non-immune active monster.
    WeatherDamage {
        side: SideId,
        amount: u16,
    },
    /// The active weather expired (turns_remaining reached 0 after tick).
    WeatherExpired,
}

// ===========================================================================
// Tests
// ===========================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    // -----------------------------------------------------------------------
    // Fixture builders
    // -----------------------------------------------------------------------

    pub fn make_stat_block(atk: u16, def: u16, spd: u16) -> StatBlock {
        StatBlock {
            hp: 100,
            attack: atk,
            defense: def,
            speed: spd,
            sp_attack: 50,
            sp_defense: 50,
        }
    }

    pub fn make_battle_monster(affinity: Affinity, hp: u16, speed: u16) -> BattleMonster {
        BattleMonster {
            species_id: 1,
            affinity,
            level: 5,
            current_hp: hp,
            max_hp: hp,
            stats: make_stat_block(40, 40, speed),
            known_skill_ids: vec![1],
            status: None,
        }
    }

    pub fn make_battle_side(monster: BattleMonster) -> BattleSide {
        BattleSide {
            active: 0,
            team: vec![monster],
        }
    }

    // -----------------------------------------------------------------------
    // BattleMonster tests
    // -----------------------------------------------------------------------

    /// Kills: an impl that uses `current_hp < 0` or some other off-by-one condition.
    #[test]
    fn is_fainted_returns_true_when_hp_is_zero() {
        let m = make_battle_monster(Affinity::Fire, 0, 50);
        assert!(m.is_fainted(), "monster with 0 HP must be fainted");
    }

    /// Kills: an impl that returns `true` for any positive HP.
    #[test]
    fn is_fainted_returns_false_when_hp_is_positive() {
        let m = make_battle_monster(Affinity::Fire, 1, 50);
        assert!(!m.is_fainted(), "monster with 1 HP must not be fainted");
    }

    // -----------------------------------------------------------------------
    // BattleSide tests
    // -----------------------------------------------------------------------

    /// Kills: an impl where `active_monster` returns the wrong team member.
    #[test]
    fn active_monster_returns_correct_member() {
        let m = make_battle_monster(Affinity::Water, 50, 30);
        let side = make_battle_side(m.clone());
        assert_eq!(side.active_monster().species_id, m.species_id);
        assert_eq!(side.active_monster().affinity, Affinity::Water);
    }

    /// With `active` at 1, `active_monster` returns the whole second member.
    ///
    /// Kills: an impl that returns the first member for every slot in range
    /// (`&self.team[0]`).
    #[test]
    fn active_monster_returns_the_second_member_when_active_is_one() {
        let first = make_battle_monster(Affinity::Fire, 10, 30);
        let mut second = make_battle_monster(Affinity::Water, 20, 30);
        second.species_id = 2;
        let side = BattleSide {
            active: 1,
            team: vec![first, second.clone()],
        };
        assert_eq!(
            side.active_monster(),
            &second,
            "active 1 must read the second member, not the first"
        );
    }

    // -----------------------------------------------------------------------
    // BattleSide::with_lead — lead selection at battle construction
    // (EARS E1)
    //
    // Contract:
    //   - `active` = the FIRST index with `current_hp > 0` (lowest index wins)
    //   - `None` when the team is empty OR every member is fainted
    //   - `team` is returned UNMODIFIED — never sorted, rotated or filtered
    //
    // `with_lead` chooses `active` when a side is built from a team.
    // Vacuity ban: every test below asserts the EXACT index —
    // `assert!(!side.active_monster().is_fainted())` is true for ANY impl that
    // picks ANY conscious slot and is therefore banned as a sole assertion.
    // -----------------------------------------------------------------------

    /// EARS E1: a conscious slot-0 monster stays the lead.
    ///
    /// Kills: an impl that unconditionally scans for a *later* conscious slot
    /// (e.g. a search that starts after slot 0, which would return 1 here), and
    /// any impl that returns `None` for a healthy team.
    #[test]
    fn with_lead_selects_slot_zero_when_lead_is_conscious() {
        let m0 = make_battle_monster(Affinity::Fire, 10, 30);
        let m1 = make_battle_monster(Affinity::Water, 10, 30);
        let side = BattleSide::with_lead(vec![m0, m1])
            .expect("a team with a conscious slot 0 must yield Some(BattleSide)");
        assert_eq!(
            side.active, 0,
            "TEETH (E1): with a conscious slot 0 the lead must be index 0; \
             an impl whose search starts after slot 0 would return 1"
        );
    }

    /// EARS E1: a 0 HP lead is skipped and the FIRST conscious
    /// slot is chosen — this is Drew's r2 defect in its smallest form.
    ///
    /// The fixture deliberately carries TWO conscious slots (1 and 2). With only
    /// one conscious slot a `rposition`/`rfind` (last-conscious) implementation
    /// would be indistinguishable from the correct first-conscious rule; here it
    /// yields 2 and this assertion kills it.
    ///
    /// Kills: `rposition`/`rfind`/`.rev().find()` (last-conscious) impls; an impl
    /// that hardcodes `active: 0` (the pre-fix shape) and seats the corpse.
    #[test]
    fn with_lead_skips_leading_fainted_and_picks_the_first_conscious_not_the_last() {
        let fainted = make_battle_monster(Affinity::Fire, 0, 30);
        let first_conscious = make_battle_monster(Affinity::Water, 10, 30);
        let second_conscious = make_battle_monster(Affinity::Plant, 10, 30);
        let side = BattleSide::with_lead(vec![fainted, first_conscious, second_conscious])
            .expect("a team with two conscious members must yield Some(BattleSide)");
        assert_eq!(
            side.active, 1,
            "TEETH (E1): the lead must be the FIRST conscious slot (1), not the \
             last (2) and not the 0 HP slot 0; a last-conscious impl returns 2 \
             and the pre-fix hardcoded literal returns 0"
        );
    }

    /// EARS E1: a run of leading corpses is skipped entirely.
    ///
    /// Kills: an impl that only checks slot 0 and falls back to slot 1 (an
    /// off-by-one "skip one corpse" shortcut) — it would return 1 here.
    #[test]
    fn with_lead_skips_multiple_leading_fainted() {
        let f0 = make_battle_monster(Affinity::Fire, 0, 30);
        let f1 = make_battle_monster(Affinity::Water, 0, 30);
        let conscious = make_battle_monster(Affinity::Plant, 10, 30);
        let side = BattleSide::with_lead(vec![f0, f1, conscious])
            .expect("a team with one conscious member must yield Some(BattleSide)");
        assert_eq!(
            side.active, 2,
            "TEETH (E1): two leading corpses must both be skipped; a \
             'skip exactly one' impl returns 1"
        );
    }

    /// EARS E1: `with_lead` computes `active` and NOTHING else —
    /// the team is returned in its original order.
    ///
    /// Why full-`Vec` equality and not `.len()`: `side_a.team[i]` is positionally
    /// coupled to `party_monster_ids[i]` for HP write-back (`write_back_party_hp`)
    /// and for the XP award loop, and `check_team_coupling` compares LENGTHS ONLY
    /// — it cannot detect a permutation. A constructor that "helpfully" rotates
    /// the first conscious monster into slot 0 would satisfy a naive
    /// `!active_monster().is_fainted()` assertion while writing one monster's
    /// post-battle HP onto another monster's row and awarding its XP to the wrong
    /// monster. Distinct `species_id`s make any permutation observable.
    ///
    /// Kills: any sort/rotate/`swap(0, i)`/`retain(|m| !m.is_fainted())` impl.
    #[test]
    fn with_lead_preserves_team_order() {
        let mut fainted = make_battle_monster(Affinity::Fire, 0, 30);
        fainted.species_id = 10;
        let mut mid = make_battle_monster(Affinity::Water, 10, 30);
        mid.species_id = 11;
        let mut tail = make_battle_monster(Affinity::Plant, 20, 30);
        tail.species_id = 12;

        let original = vec![fainted, mid, tail];
        let side = BattleSide::with_lead(original.clone())
            .expect("a team with conscious members must yield Some(BattleSide)");

        assert_eq!(
            side.team, original,
            "TEETH (E1/D1): with_lead must return `team` UNMODIFIED — same \
             members, same order. A rotate/sort/filter breaks the positional \
             coupling with party_monster_ids (HP write-back + XP award), which \
             check_team_coupling cannot detect because it compares lengths only."
        );
        assert_eq!(
            side.active, 1,
            "TEETH (E1): order preservation must be achieved by computing `active`, \
             NOT by moving the conscious monster into slot 0"
        );
    }

    /// EARS E1: an all-fainted team has no legal lead.
    ///
    /// `None` IS the "has a conscious member" precondition — the shells
    /// (today `tactics::wild_preflight`; the retired 1v1 starts before it) fold
    /// their separate `any(conscious)` check into this return value.
    ///
    /// Kills: an impl that returns `Some(BattleSide { active: 0, .. })` for an
    /// all-fainted team, which would seat a corpse and re-open the defect.
    #[test]
    fn with_lead_is_none_when_every_member_is_fainted() {
        let f0 = make_battle_monster(Affinity::Fire, 0, 30);
        let f1 = make_battle_monster(Affinity::Water, 0, 30);
        assert_eq!(
            BattleSide::with_lead(vec![f0, f1]),
            None,
            "TEETH (E1): an entirely-fainted team must yield None — there is no \
             legal lead, and Some(active: 0) would seat a corpse"
        );
    }

    /// EARS E1: an empty team has no legal lead.
    ///
    /// `active_monster()` indexes `team[active]` unconditionally, so any
    /// `Some(_)` here is a panic landmine on the first resolver call.
    ///
    /// Kills: an impl using `unwrap_or(0)` / `position(..).unwrap_or_default()`
    /// which returns `Some(BattleSide { active: 0, team: vec![] })`.
    #[test]
    fn with_lead_is_none_on_an_empty_team() {
        assert_eq!(
            BattleSide::with_lead(Vec::new()),
            None,
            "TEETH (E1): an empty team must yield None; Some(active: 0) on an \
             empty team panics the first time active_monster() is called"
        );
    }

    // -----------------------------------------------------------------------
    // Serde round-trips
    // -----------------------------------------------------------------------

    /// Kills: a serde impl that drops fields or changes the variant encoding.
    #[test]
    fn battle_event_damage_serde_round_trip() {
        let ev = BattleEvent::Damage {
            side: SideId::SideA,
            amount: 42,
            effectiveness: Effectiveness::SuperEffective,
        };
        let s = ron::to_string(&ev).unwrap();
        let back: BattleEvent = ron::from_str(&s).unwrap();
        assert_eq!(ev, back);
    }

    /// Kills: a serde impl that forgets the `non_exhaustive` pattern or drops variants.
    #[test]
    fn battle_event_miss_serde_round_trip() {
        let ev = BattleEvent::Miss {
            side: SideId::SideB,
        };
        let s = ron::to_string(&ev).unwrap();
        let back: BattleEvent = ron::from_str(&s).unwrap();
        assert_eq!(ev, back);
    }

    // -----------------------------------------------------------------------
    // Property tests
    // -----------------------------------------------------------------------

    fn arb_affinity() -> impl Strategy<Value = Affinity> {
        prop_oneof![
            Just(Affinity::Fire),
            Just(Affinity::Water),
            Just(Affinity::Plant),
            Just(Affinity::Electric),
            Just(Affinity::Earth),
            Just(Affinity::Wind),
            Just(Affinity::Light),
            Just(Affinity::Dark),
        ]
    }

    proptest! {
        /// Kills: any BattleMonster serde impl that is not a lossless round-trip.
        #[test]
        fn battle_monster_serde_round_trip(
            species_id in 0u32..1000,
            affinity in arb_affinity(),
            level in 1u8..=100,
            hp in 1u16..=500,
        ) {
            let m = BattleMonster {
                species_id,
                affinity,
                level,
                current_hp: hp,
                max_hp: hp,
                stats: make_stat_block(50, 50, 50),
                known_skill_ids: vec![1, 2],
                status: None,
            };
            let s = ron::to_string(&m).unwrap();
            let back: BattleMonster = ron::from_str(&s).unwrap();
            prop_assert_eq!(m, back);
        }

        /// Kills: any BattleState serde impl that drops nested fields.
        #[test]
        fn battle_state_serde_round_trip(
            hp_a in 1u16..=200,
            hp_b in 1u16..=200,
            turn in 0u16..=1000,
        ) {
            let state = BattleState {
                side_a: BattleSide {
                    active: 0,
                    team: vec![make_battle_monster(Affinity::Fire, hp_a, 50)],
                },
                side_b: BattleSide {
                    active: 0,
                    team: vec![make_battle_monster(Affinity::Water, hp_b, 40)],
                },
                outcome: BattleOutcome::Ongoing,
                turn_number: turn,
                weather: None,
            };
            let s = ron::to_string(&state).unwrap();
            let back: BattleState = ron::from_str(&s).unwrap();
            prop_assert_eq!(state, back);
        }
    }
}
