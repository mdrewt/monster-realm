# `game-core/src/combat/`: what stays of the 1v1 battle rules

The tactical engine (`game-core/src/tactics/`) is the only battle engine a player can reach, and
`game-core/src/combat/` holds what it took over from the 1v1 engine: the types stored in
`Battle.state` or used by content and by the carried rules, and the rules a production path
calls. The tactical engine calls a carried rule itself (`calc_damage`, `accuracy_check`, `tick_status`); a
rule whose 1v1 form took the active-slot `BattleState` is stated once in `tactics/`
(`status_tick_damage`, `status_blocks_turn`, `status_of`), where tests pin it to literal expected
values. `ARCHITECTURE.md` ("game-core: the rule layer") lists the module's contents, and the
decision and what it rules out are in `docs/DECISIONS.md` ("Battles run on one engine at a time;
the tactical cutover was a flip, not a toggle").

The extractions this file planned have all landed: every 1v1 item that only its own tests called
is removed, with those tests. One thing is left here. The entry-ability and weather rules took
the 1v1 active-slot state, which the grid has no equivalent of, so they were removed and not
carried, and the section below records the values they produced. The tactical depth waves build
their rules from it.

Two limits hold for what stays. A stored type (`BattleState`, `BattleSide`, `BattleMonster`,
`BattleOutcome`, `StatusEffect`, `WeatherEffect`, `StatusKind`) changes additively: no field or
variant is renamed, reordered or dropped (`docs/DECISIONS.md`, "Schema changes are additive").
And `StatusKind` and `StatusEffect` stay in `combat/ability.rs` and `combat/types.rs`, because a
test in `game-core/src/content.rs` reads those two files as text to ban `serde(skip)` in them; a
test that executes in its place lifts that limit. The comment above each type says so too.

## Values the removed weather and ability rules produce

The tactical depth waves (entry abilities on deploy; weather in upkeep slot 3) state these
rules on `TacticalState`. Their first tests assert the literals below, which come from
executing the 1v1 functions at `485e8bca`; the functions themselves are in that commit under
`game-core/src/combat/ability.rs`, `weather.rs` and `resolve.rs`. This section outlives the
extractions: it stays in this file until both waves have built their rule.

**Entry heal** (`AbilityEffect::EntryHeal { denom }`, `denom ≥ 2` by `validate_abilities`).
When a monster enters, if it has fainted or is at full HP nothing happens; otherwise it gains
`max(1, max_hp / denom)`, capped at `max_hp`.

| `denom` | HP gained from 1 HP, at `max_hp` 2, 3, 4, 7, 8, 9, 15, 16, 17, 100, 255, 256, 1000, 65,535 | Sum over `max_hp` 2..=65,535 |
|---|---|---|
| 2 | 1, 1, 2, 3, 4, 4, 7, 8, 8, 50, 127, 128, 500, 32,767 | 1,073,709,056 |
| 3 | 1, 1, 1, 2, 2, 3, 5, 5, 5, 33, 85, 85, 333, 21,845 | 715,795,116 |
| 4 | 1, 1, 1, 1, 2, 2, 3, 4, 4, 25, 63, 64, 250, 16,383 | 536,838,146 |
| 8 | 1, 1, 1, 1, 1, 1, 1, 2, 2, 12, 31, 32, 125, 8,191 | 268,402,694 |
| 16 | 1, 1, 1, 1, 1, 1, 1, 1, 1, 6, 15, 16, 62, 4,095 | 134,184,974 |

At `denom` 4 and `max_hp` 100: from 100 HP it stays 100; from 0 HP it stays 0; from 90 and
from 99 it becomes 100. At `max_hp` 3 from 1 HP it becomes 2. The shipped ability is
Regeneration, `denom` 4.

**Status immunity** (`AbilityEffect::StatusImmunity { immune_to }`). When the monster enters,
at the start of every full turn (before the turn-skip check) and at the start of every
failed-recruit turn, a status of the immune kind is cleared; every other status stays. The match is by kind: Sleep
immunity clears `Sleep { turns_remaining }` for any count. Nothing is healed and no event is
emitted. Immunity does not stop a hit from applying the status: the status is written at the
end of that turn and cleared when the next full or failed-recruit turn starts. A swap turn
(`resolve_player_swap`) does not run the clearing step. The shipped abilities are Flame Body
(Burn) and Vital Spirit (Sleep).

**When "enters" fires in the 1v1 engine.** `apply_entry_ability` documents two moments: battle
start and any switch-in. At `485e8bca` the engine calls it in two places. `resolve_player_swap` calls it after the swap and before the opposing attack. After an
attack that knocks a monster out and switches the next one in, `resolve_full_turn`,
`resolve_player_swap` and `resolve_recruit_failure` call it for the newcomer, before the
end-of-turn phases. It does not fire for a swap chosen inside `resolve_full_turn`
(`TurnChoice::Swap`), nor for the switch after a KO by status damage or weather chip, and no
production code makes the battle-start call.

**Weather attack modifier** (stays, in `calc_damage`). Rain: Water ×3/2, Fire ×1/2. Sun: Fire
×3/2, Water ×1/2. Sandstorm, Hail and no weather: ×1. Applied after the variance step and
before the floor of 1.

**Weather chip.** At the end of a turn, after the status damage and before the status
countdown, Sandstorm damages every active monster that is not Earth and Hail every one that is
not Water, by `max(1, max_hp / 16)`; Rain and Sun damage nothing. Side A is chipped first, and
if that ends the battle side B is not. The amount reported is the full chip even when less HP
is left.

| `max_hp` | 1 | 2 | 15 | 16 | 17 | 31 | 32 | 33 | 100 | 255 | 256 | 1000 | 65,535 | Sum over 1..=65,535 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Chip | 1 | 1 | 1 | 1 | 1 | 1 | 2 | 2 | 6 | 15 | 16 | 62 | 4,095 | 134,184,975 |

**Weather duration.** A hit by a skill with `sets_weather` sets the weather for 5 turns
(`WEATHER_DEFAULT_TURNS`), in place of any weather already active, after its own damage is
applied. It does not apply to its own hit, and it applies to every later attack, the other
side's attack on the same turn included. It sets the weather on a KO, and not on a miss or an
immune hit. The last end-of-turn phase counts the weather down: 5 becomes 4, 2 becomes 1, and
at 1 or 0 the weather clears. The countdown runs on the setting turn too, so the weather
chips at the end of five turns and applies to attacks for the rest of the setting turn and
the next four. The shipped setters are skills 7 to 10 (Rain Dance, Sunny Slam, Sandblast,
Hailstrike); `tactics/content.rs` refuses a kit that holds one.
