//! Turn resolution — converts (BattleState, choices, skills, variance) into
//! a list of `BattleEvent`s and mutates the state in place.
//!
//! Resolution rules (in order):
//! 1. If both sides chose `TurnChoice::Attack`, resolve attacks by speed order.
//!    - Faster side attacks first.
//!    - On a speed tie, `variance.speed_tie_breaker` determines who goes first.
//! 2. If the faster side's attack KOs the defender, the slower side does not act.
//! 3. After each faint, the fainted side auto-switches to its `next_conscious_index`.
//!    If no conscious members remain, the battle ends.
//! 4. A `TurnChoice::Swap` happens before the enemy's attack on that turn.
//! 5. `turn_number` increments by 1 each call to `resolve_turn`.

use crate::content::SkillDef;

use super::type_chart::TypeChart;
use super::types::{
    BattleEvent, BattleOutcome, BattleState, Effectiveness, SideId, TurnChoice, TurnVariance,
};

fn opposite(side: SideId) -> SideId {
    match side {
        SideId::SideA => SideId::SideB,
        SideId::SideB => SideId::SideA,
    }
}

/// Resolve a single attack by `acting_side`, applying damage and faint/switch logic.
fn resolve_one_attack(
    state: &mut BattleState,
    acting_side: SideId,
    skill_id: u32,
    skills: &[SkillDef],
    type_chart: &TypeChart,
    variance: &TurnVariance,
    events: &mut Vec<BattleEvent>,
) {
    // Panic on a missing skill id is a deliberate content-integrity invariant:
    // `validate_content` (game-core/src/content.rs) cross-checks at
    // content-load that every species.learnable_skill_ids resolves, and both
    // battler constructors (server `battle_monster_from_row` and `wild_battle_monster`)
    // populate known_skill_ids only from that validated set — so in steady state
    // this panic is unreachable.
    let skill = skills
        .iter()
        .find(|s| s.id == skill_id)
        .unwrap_or_else(|| panic!("skill id {skill_id} not found in skills registry"));

    let (damage_roll, accuracy_roll) = match acting_side {
        SideId::SideA => (variance.damage_roll_a, variance.accuracy_roll_a),
        SideId::SideB => (variance.damage_roll_b, variance.accuracy_roll_b),
    };

    if !super::damage::accuracy_check(skill.accuracy, accuracy_roll) {
        events.push(BattleEvent::Miss { side: acting_side });
        return;
    }

    let defender_side = opposite(acting_side);

    let (attacker, defender) = match acting_side {
        SideId::SideA => (
            state.side_a.active_monster().clone(),
            state.side_b.active_monster().clone(),
        ),
        SideId::SideB => (
            state.side_b.active_monster().clone(),
            state.side_a.active_monster().clone(),
        ),
    };

    let (dmg, eff) = super::damage::calc_damage(
        &attacker,
        &defender,
        skill,
        type_chart,
        damage_roll,
        state.weather.as_ref(),
    );

    // Apply damage
    let target = match defender_side {
        SideId::SideA => state.side_a.active_monster_mut(),
        SideId::SideB => state.side_b.active_monster_mut(),
    };
    target.current_hp = target.current_hp.saturating_sub(dmg);

    events.push(BattleEvent::Damage {
        side: defender_side,
        amount: dmg,
        effectiveness: eff,
    });

    // Immune hits (0 damage) never faint
    if eff == Effectiveness::Immune {
        return;
    }

    let fainted = match defender_side {
        SideId::SideA => state.side_a.active_monster().is_fainted(),
        SideId::SideB => state.side_b.active_monster().is_fainted(),
    };

    if fainted {
        events.push(BattleEvent::Faint {
            side: defender_side,
        });

        let next = match defender_side {
            SideId::SideA => state.side_a.next_conscious_index(),
            SideId::SideB => state.side_b.next_conscious_index(),
        };

        if let Some(idx) = next {
            let set = match defender_side {
                SideId::SideA => state.side_a.set_active(idx),
                SideId::SideB => state.side_b.set_active(idx),
            };
            // idx from next_conscious_index() is always in-bounds, conscious, and != active → infallible.
            debug_assert!(
                set.is_ok(),
                "auto-switch index from next_conscious_index must be settable: {set:?}"
            );
            let _ = set; // consumed in release (debug_assert! strips), keeps clippy -D warnings clean
            events.push(BattleEvent::Switch {
                side: defender_side,
                new_active: idx,
            });
            // Adjacency invariant: the last two events are always Faint{defender_side}
            // then Switch{defender_side} with nothing in between. apply_ko_switch_entry_abilities
            // in the outer resolver depends on this to detect KO auto-switches via
            // windows(2) scanning. If this assert fires, a new event was inserted
            // between Faint and Switch — update apply_ko_switch_entry_abilities accordingly.
            debug_assert!(
                matches!(events.get(events.len().wrapping_sub(2)), Some(BattleEvent::Faint { side }) if *side == defender_side),
                "Faint→Switch adjacency invariant: expected Faint{{side:{defender_side:?}}} at events[n-2] before Switch"
            );
            // D6 wiring: apply_entry_ability is called by apply_ko_switch_entry_abilities
            // in the outer resolver (resolve_full_turn) after this function returns, by
            // scanning the returned event stream for Faint→Switch pairs.
        } else {
            let winner = acting_side;
            state.outcome = match winner {
                SideId::SideA => BattleOutcome::SideAWins,
                SideId::SideB => BattleOutcome::SideBWins,
            };
            events.push(BattleEvent::BattleEnd { winner });
        }
    }

    // Set weather AFTER damage + faint resolve — weather-setting move does not boost
    // its own hit. Fires even if the move KOs (the weather still changes).
    if let Some(kind) = skill.sets_weather {
        use super::weather::{WeatherEffect, WEATHER_DEFAULT_TURNS};
        state.weather = Some(WeatherEffect::from_kind(kind, WEATHER_DEFAULT_TURNS));
        events.push(BattleEvent::WeatherSet {
            weather: *state.weather.as_ref().expect("just set above"),
        });
    }

    // Apply status condition from the skill. Only when ALL hold:
    //   1. Not immune (Immune hits return above; eff checked there).
    //   2. Target did NOT faint from this attack (status on a fainted monster is
    //      pointless; a switch-in is a new battle state for the next turn).
    //   3. Defender had NO status before this attack (no stacking; `defender` is
    //      the pre-attack clone so this reflects the state entering the attack).
    //
    // We emit StatusApplied here (event only — no direct store write). `resolve_full_turn`
    // applies the event to BattleStatusStore AFTER DoT so newly-applied status
    // takes effect the FOLLOWING turn (correct game semantics).
    if let Some(kind) = skill.applies_status {
        use super::ability::StatusKind;
        use super::types::StatusEffect;
        if !fainted && defender.status.is_none() {
            let new_status = match kind {
                StatusKind::Poison => StatusEffect::Poison,
                StatusKind::Burn => StatusEffect::Burn,
                StatusKind::Paralysis => StatusEffect::Paralysis,
                StatusKind::Sleep => StatusEffect::Sleep { turns_remaining: 3 },
                StatusKind::Freeze => StatusEffect::Freeze,
            };
            events.push(BattleEvent::StatusApplied {
                side: defender_side,
                // Capture slot at emission time. The defender did not faint from this
                // attack (!fainted guard above), so active has not changed for the
                // defender side yet.
                slot: match defender_side {
                    SideId::SideA => state.side_a.active,
                    SideId::SideB => state.side_b.active,
                },
                status: new_status,
            });
        }
    }
}

/// Advance the battle's turn counter by one, honoring the turn-limit terminal.
///
/// This is the SINGLE owner of the `turn_number` advance and its
/// `u16::MAX -> Fled` terminal. `resolve_turn`, the one path that advances a
/// turn, routes its increment through here.
///
/// Returns `true` when the turn advanced — the caller should resolve the turn.
/// Returns `false` *without advancing* in two cases, so the caller must NOT
/// resolve a turn:
/// - the battle is already decided (`outcome != Ongoing`): a no-op that preserves
///   the existing outcome (total-safety — a stray call can never overwrite a win);
/// - the turn-limit terminal fires (`turn_number == u16::MAX`): `outcome` is set
///   to `BattleOutcome::Fled` (a no-winner terminal — no XP, no win credit) and
///   `turn_number` is left unchanged (no wrap, no panic).
///
/// A `u16` turn counter cannot reach `u16::MAX` in valid play; the terminal is a
/// fail-safe so an unbounded battle terminates deterministically instead of
/// overflowing.
#[must_use]
pub fn advance_turn(state: &mut BattleState) -> bool {
    // Total-safety: never advance or overwrite a battle that is already decided.
    if state.outcome != BattleOutcome::Ongoing {
        return false;
    }
    if state.turn_number == u16::MAX {
        state.outcome = BattleOutcome::Fled;
        return false;
    }
    state.turn_number += 1;
    true
}

/// Resolve a full turn: both sides act according to their choices.
///
/// Mutates `state` in place. Returns the ordered list of events that occurred.
///
/// # Panics
/// Panics if a skill id referenced by `TurnChoice::Attack` is not found in
/// `skills` — this is a content-integrity failure, not a player error.
#[must_use = "the returned events are the authoritative turn record; dropping them loses it"]
pub fn resolve_turn(
    state: &mut BattleState,
    choice_a: TurnChoice,
    choice_b: TurnChoice,
    skills: &[SkillDef],
    type_chart: &TypeChart,
    variance: &TurnVariance,
) -> Vec<BattleEvent> {
    let mut events = Vec::new();

    // Guard: reject calls on a terminal battle (server reducer should also
    // check, but defence-in-depth prevents silent corruption).
    if state.outcome != BattleOutcome::Ongoing {
        return events;
    }

    // Advance the turn through the single SSOT owner of the turn-limit terminal.
    // `advance_turn` increments `turn_number` and terminates at
    // `u16::MAX -> Fled` BEFORE any swap/attack resolution, so no partial turn is
    // applied when the terminal fires.
    if !advance_turn(state) {
        return events;
    }

    // Swaps always happen before attacks. An illegal swap (OOB/fainted) is a
    // no-op: no `active` mutation, no Switch event; the rest of the turn proceeds.
    if let TurnChoice::Swap { team_index } = &choice_a {
        if state.side_a.set_active(*team_index).is_ok() {
            events.push(BattleEvent::Switch {
                side: SideId::SideA,
                new_active: *team_index,
            });
        }
    }
    if let TurnChoice::Swap { team_index } = &choice_b {
        if state.side_b.set_active(*team_index).is_ok() {
            events.push(BattleEvent::Switch {
                side: SideId::SideB,
                new_active: *team_index,
            });
        }
    }

    let a_attacks = matches!(choice_a, TurnChoice::Attack { .. });
    let b_attacks = matches!(choice_b, TurnChoice::Attack { .. });

    if a_attacks && b_attacks {
        let speed_a = state.side_a.active_monster().stats.speed;
        let speed_b = state.side_b.active_monster().stats.speed;

        let a_goes_first = if speed_a > speed_b {
            true
        } else if speed_b > speed_a {
            false
        } else {
            variance.speed_tie_breaker
        };

        let (first, second) = if a_goes_first {
            (SideId::SideA, SideId::SideB)
        } else {
            (SideId::SideB, SideId::SideA)
        };
        let (first_skill, second_skill) = if a_goes_first {
            (skill_id_from(&choice_a), skill_id_from(&choice_b))
        } else {
            (skill_id_from(&choice_b), skill_id_from(&choice_a))
        };

        resolve_one_attack(
            state,
            first,
            first_skill,
            skills,
            type_chart,
            variance,
            &mut events,
        );

        if state.outcome != BattleOutcome::Ongoing {
            return events;
        }

        // KO by the faster side prevents the slower side from acting
        let second_had_faint = events
            .iter()
            .any(|e| matches!(e, BattleEvent::Faint { side } if *side == second));
        if !second_had_faint {
            resolve_one_attack(
                state,
                second,
                second_skill,
                skills,
                type_chart,
                variance,
                &mut events,
            );
        }
    } else if a_attacks {
        resolve_one_attack(
            state,
            SideId::SideA,
            skill_id_from(&choice_a),
            skills,
            type_chart,
            variance,
            &mut events,
        );
    } else if b_attacks {
        resolve_one_attack(
            state,
            SideId::SideB,
            skill_id_from(&choice_b),
            skills,
            type_chart,
            variance,
            &mut events,
        );
    }

    events
}

fn skill_id_from(choice: &TurnChoice) -> u32 {
    match choice {
        TurnChoice::Attack { skill_id } => *skill_id,
        TurnChoice::Swap { .. } => unreachable!("expected Attack, got Swap"),
        TurnChoice::Pass => unreachable!("expected Attack, got Pass"),
    }
}

/// Resolve a full turn with status-effect and weather phases layered additively on
/// [`resolve_turn`]'s existing event pipeline.
///
/// Pipeline order:
/// 1. Pre-turn: action-block checks (Paralysis/Sleep/Freeze) via [`apply_pre_turn_effects`].
///    A blocked side's choice is replaced with [`TurnChoice::Pass`].
/// 2. Speed-ordered attacks via [`resolve_turn`] (unmodified plain-attack path).
///    Weather is read from `state.weather` inside `resolve_one_attack`; `sets_weather`
///    fires after each attack's damage resolves.
/// 3. Post-turn: DoT (Poison/Burn) via [`apply_post_turn_effects`].
/// 4. Status tick: Sleep decrement, Freeze thaw via [`tick_status`].
/// 5. Weather tick: turn decrement + expiry via [`tick_weather`].
///
/// Phase 3.5 (weather chip damage via [`apply_weather_damage`]) runs between phases 3 and 4.
///
/// With an empty [`BattleStatusStore`], no blocking variance, `state.weather = None`,
/// and an empty [`AbilityStore`], this is byte-identical to calling [`resolve_turn`]
/// directly.
#[allow(clippy::too_many_arguments)]
pub fn resolve_full_turn(
    state: &mut BattleState,
    choice_a: TurnChoice,
    choice_b: TurnChoice,
    skills: &[SkillDef],
    type_chart: &TypeChart,
    variance: &TurnVariance,
    status: &mut super::status::BattleStatusStore,
    sv: &super::status::StatusVariance,
    abilities: &super::ability::AbilityStore,
) -> Vec<BattleEvent> {
    use super::ability::apply_ability_modifiers;
    use super::status::apply_pre_turn_effects;

    let mut events = Vec::new();

    // Phase 0: apply per-turn passive modifiers (status immunity, etc.) before
    // any blocking checks. Clears any status the active monster's ability immunises
    // against so immunity acts before Paralysis/Sleep/Freeze blocking.
    apply_ability_modifiers(state, status, abilities);

    // Phase 1: pre-turn action-block.
    let (a_can_act, b_can_act, pre_events) = apply_pre_turn_effects(status, state, sv);
    events.extend(pre_events);

    let effective_a = if a_can_act {
        choice_a
    } else {
        TurnChoice::Pass
    };
    let effective_b = if b_can_act {
        choice_b
    } else {
        TurnChoice::Pass
    };

    // Phase 1.5: sync BattleMonster.status FROM BattleStatusStore.
    sync_status_to_monsters(state, status);

    // Phase 2: resolve the turn (turn-number advance + speed-ordered attacks).
    // Weather modifier is read from state.weather inside resolve_one_attack;
    // sets_weather fires after each hit (does not boost own damage).
    let turn_events = resolve_turn(
        state,
        effective_a,
        effective_b,
        skills,
        type_chart,
        variance,
    );
    events.extend(turn_events.iter().cloned());

    // Phase 2.5: apply entry abilities for KO auto-switches.
    apply_ko_switch_entry_abilities(state, &turn_events, abilities, status);
    sync_status_to_monsters(state, status);

    // Phases 3–5: post-turn pipeline.
    run_post_turn_phases(state, status, sv, &turn_events, &mut events);

    events
}

/// Apply entry abilities for every KO auto-switch encoded in `events`.
///
/// `resolve_one_attack` emits adjacent `Faint { side } + Switch { side, .. }` pairs
/// when a defender is KO'd and the game auto-advances to the next conscious team
/// member. This function post-processes that event slice and fires
/// [`super::ability::apply_entry_ability`] for each such pair
/// without threading `AbilityStore`/`BattleStatusStore` through the
/// inner `resolve_one_attack` / `resolve_turn` stack.
///
/// Called by `resolve_full_turn` after the combat action returns and before
/// `sync_status_to_monsters`.
fn apply_ko_switch_entry_abilities(
    state: &mut BattleState,
    events: &[BattleEvent],
    abilities: &super::ability::AbilityStore,
    status: &mut super::status::BattleStatusStore,
) {
    use super::ability::apply_entry_ability;
    for pair in events.windows(2) {
        if let [BattleEvent::Faint { side: faint_side }, BattleEvent::Switch {
            side: switch_side, ..
        }] = pair
        {
            if faint_side == switch_side {
                apply_entry_ability(state, *switch_side, abilities, status);
            }
        }
    }
}

/// Sync `BattleMonster.status` from `BattleStatusStore` for all team slots.
///
/// The store is authoritative; `BattleMonster.status` is the persisted-to-DB field.
/// `resolve_one_attack` reads the field for the "no stacking" guard, so the field
/// must mirror the store before any attack resolves. In normal server flow the two
/// are already in sync (the server builds the store from the field before calling any
/// resolver), so this is a no-op in steady state.
fn sync_status_to_monsters(state: &mut BattleState, status: &super::status::BattleStatusStore) {
    for (i, s) in status.side_a.iter().enumerate() {
        if let Some(m) = state.side_a.team.get_mut(i) {
            m.status = *s;
        }
    }
    for (i, s) in status.side_b.iter().enumerate() {
        if let Some(m) = state.side_b.team.get_mut(i) {
            m.status = *s;
        }
    }
}

/// Run post-turn phases 3–5 after the combat action for a turn.
///
/// `action_events`: the events from the combat action; `StatusApplied` events are
///   extracted for phase 4.5 write-back.
/// `out_events`: the Vec to append post-turn events into.
fn run_post_turn_phases(
    state: &mut BattleState,
    status: &mut super::status::BattleStatusStore,
    sv: &super::status::StatusVariance,
    action_events: &[BattleEvent],
    out_events: &mut Vec<BattleEvent>,
) {
    use super::status::{apply_post_turn_effects, tick_status};
    use super::weather::{apply_weather_damage, tick_weather};

    // Collect StatusApplied triples (side, slot, status) from the combat action for
    // phase 4.5. The slot is encoded in the event at emission time,
    // so no active-slot capture is needed here — the event carries the correct target
    // even if DoT/weather-chip auto-switches fire in phases 3/3.5.
    let status_applied: Vec<(SideId, u32, super::types::StatusEffect)> = action_events
        .iter()
        .filter_map(|e| {
            if let BattleEvent::StatusApplied {
                side,
                slot,
                status: new_status,
            } = e
            {
                Some((*side, *slot, *new_status))
            } else {
                None
            }
        })
        .collect();

    // Phase 3: post-turn DoT.
    if state.outcome == BattleOutcome::Ongoing {
        let post_events = apply_post_turn_effects(state, status);
        out_events.extend(post_events);
    }

    // Phase 3.5: weather chip damage (Sandstorm/Hail end-of-turn DoT).
    if state.outcome == BattleOutcome::Ongoing {
        apply_weather_damage(state, out_events);
    }

    // Phase 4: status tick (Sleep/Freeze expire).
    if state.outcome == BattleOutcome::Ongoing {
        let tick_events = tick_status(status, sv);
        out_events.extend(tick_events);
    }

    // Phase 4.5: write StatusApplied effects into BattleStatusStore.
    // MUST be after phases 3/4 so newly-inflicted status does NOT cause same-turn
    // DoT or Sleep/Freeze tick — it takes effect the FOLLOWING turn.
    //
    // Slot comes from the event, not from state.side_X.active — so a
    // weather-chip KO + auto-switch in phase 3.5 cannot redirect the write.
    // Drop the write if the targeted monster fainted in phase 3/3.5.
    if state.outcome == BattleOutcome::Ongoing {
        for (side, slot, new_status) in status_applied {
            let idx = slot as usize;
            // slot was captured from state.side_X.active at emission — must be in-bounds.
            debug_assert!(
                idx < match side {
                    SideId::SideA => state.side_a.team.len(),
                    SideId::SideB => state.side_b.team.len(),
                },
                "StatusApplied slot {idx} out of bounds for {side:?} team"
            );
            let is_conscious = match side {
                SideId::SideA => state.side_a.team.get(idx).map(|m| !m.is_fainted()),
                SideId::SideB => state.side_b.team.get(idx).map(|m| !m.is_fainted()),
            }
            .unwrap_or(false);
            if !is_conscious {
                // Drop: monster fainted between emission and Phase 4.5.
                continue;
            }
            let store_vec = match side {
                SideId::SideA => &mut status.side_a,
                SideId::SideB => &mut status.side_b,
            };
            if let Some(cell) = store_vec.get_mut(idx) {
                *cell = Some(new_status);
            }
        }
    }

    // Phase 5: weather tick (decrement turns_remaining; emit WeatherExpired at 0).
    if state.outcome == BattleOutcome::Ongoing {
        tick_weather(state, out_events);
    }
}
