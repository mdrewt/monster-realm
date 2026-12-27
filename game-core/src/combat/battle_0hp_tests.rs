//! A 0 HP monster in the first team slot: `BattleSide::with_lead` seats the first
//! conscious member, and the entry ability fires for that member.

use crate::combat::ability::{apply_entry_ability, AbilityEffect, AbilityStore};
use crate::combat::status::BattleStatusStore;
use crate::combat::types::{BattleMonster, BattleOutcome, BattleSide, BattleState, SideId};
use crate::monster::types::{Affinity, StatBlock};

// ===========================================================================
// Fixture helpers (idiom borrowed from `ability_tests::entry_on_ko_switch`)
// ===========================================================================

fn make_stat_block(speed: u16) -> StatBlock {
    StatBlock {
        hp: 500,
        attack: 40,
        defense: 40,
        speed,
        sp_attack: 50,
        sp_defense: 50,
    }
}

/// A level-10 battler. `current_hp == 0` makes it a corpse; `max_hp` is always
/// 500 so a 0 HP monster is a *fainted* monster, not a 0-max-HP oddity.
fn make_monster(species_id: u32, affinity: Affinity, current_hp: u16, speed: u16) -> BattleMonster {
    BattleMonster {
        species_id,
        affinity,
        level: 10,
        current_hp,
        max_hp: 500,
        stats: make_stat_block(speed),
        known_skill_ids: vec![1],
        status: None,
    }
}

/// The wild opponent: one conscious Fire monster.
fn lone_opponent() -> Vec<BattleMonster> {
    vec![make_monster(20, Affinity::Fire, 500, 40)]
}

// ===========================================================================

/// the battle-start entry ability must fire for the monster that is actually sent
/// out.
///
/// `EntryHeal` is chosen because its effect is directly observable in state:
/// slot 1 sits at 50/500 and `denom: 4` heals `500 / 4 = 125` → 175 HP.
///
/// Kills: the pre-fix hardcoded `active: 0` (slot 1 would remain at 50 HP because
/// `apply_entry_ability` reads `abilities.side_a[0] == None` and returns early);
/// a `with_lead` that rotates the conscious monster to slot 0 (the ability store
/// is indexed by *team slot*, so a rotation reads the wrong ability entry and the
/// assertion on `team[1]` fails).
#[test]
fn entry_ability_fires_on_the_real_lead_not_on_the_corpse() {
    let corpse = make_monster(10, Affinity::Plant, 0, 30);
    // 50 / 500 HP — deliberately below max so the EntryHeal branch is taken
    // (`apply_entry_ability` skips the heal at full HP).
    let real_lead = make_monster(11, Affinity::Water, 50, 30);

    let side_a = BattleSide::with_lead(vec![corpse, real_lead])
        .expect("a party with a conscious slot 1 must produce a side");
    let side_b = BattleSide::with_lead(lone_opponent()).expect("the opponent is conscious");

    let mut state = BattleState {
        side_a,
        side_b,
        outcome: BattleOutcome::Ongoing,
        turn_number: 0,
        weather: None,
    };

    assert_eq!(
        state.side_a.active, 1,
        "precondition: the real lead is slot 1, not the corpse in slot 0"
    );

    // Only slot 1 carries an ability. Slot 0 (the corpse) deliberately has none,
    // so a heal on slot 1 can only come from reading the CORRECT slot.
    let mut abilities = AbilityStore::new(2, 1);
    abilities.side_a[1] = Some(AbilityEffect::EntryHeal { denom: 4 });
    let mut status = BattleStatusStore::new(2, 1);

    apply_entry_ability(&mut state, SideId::SideA, &abilities, &mut status);

    // heal = (max_hp / denom).max(1) = (500 / 4).max(1) = 125 → 50 + 125 = 175.
    assert_eq!(
        state.side_a.team[1].current_hp, 175,
        "TEETH (ADR-0156 Consequences): the real lead (slot 1) must be healed \
         50 -> 175 by its own EntryHeal. Pre-fix `active` is 0, the ability store \
         lookup hits the corpse's empty slot, and slot 1 stays at 50."
    );
    assert_eq!(
        state.side_a.team[0].current_hp, 0,
        "TEETH: the 0 HP slot-0 monster must NOT be revived or healed by an \
         entry ability that does not belong to it"
    );
}
