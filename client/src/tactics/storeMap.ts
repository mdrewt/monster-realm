// tactics/storeMap.ts — the store → shell view-model mappers (bt-12, BT12.1): pure functions that turn
// store and binding rows into the shapes the battle shell and board read (`shell/battleFrame.ts`
// assembles the VM). The rules port they map for, and the rules types they read, are `tactics/wasm.ts`.
import type { BattleUnit } from '../module_bindings/types';
import type { StoreTurnState } from '../net/store';
import type { IntentKind, OverlaySets, StatusTag, Tile } from './boardModel';
import {
  type Cell,
  type Entry,
  isBlocked,
  type OverlaysOut,
  type QueuedActionRule,
  type RuleBattleKind,
  type RuleStatusEffect,
  type UnitRow,
} from './wasm';

/** The shell's battle kind: Wild → `wild`; Pvp AND Practice → `pvp` (Practice uses the PvP ruleset and
 *  both sides are the player's — R-bt-11-PRACTICEKIND). Exhaustive. */
export function shellKind(kind: RuleBattleKind): 'wild' | 'pvp' {
  switch (kind) {
    case 'Wild':
      return 'wild';
    case 'Pvp':
    case 'Practice':
      return 'pvp';
    default:
      return kind satisfies never;
  }
}

/** The current initiative unit of either side: `Waiting(U)` → U; `Advancing` → the initiative entry at
 *  `turnIdx` (the unit executing or about to), else null; `NotActive` → null. */
export function activeUnitOf(
  turnState: StoreTurnState,
  initiative: readonly number[],
  turnIdx: number,
): number | null {
  switch (turnState.kind) {
    case 'Waiting':
      return turnState.unitId;
    case 'Advancing':
      return initiative[turnIdx] ?? null;
    case 'NotActive':
      return null;
    default:
      return turnState satisfies never;
  }
}

/** The board view's status tag of a rules status (`{ Sleep: … }` → `'Sleep'`); null stays null. */
export function statusTagOf(status: RuleStatusEffect | null): StatusTag | null {
  if (status === null) return null;
  if (typeof status === 'string') return status;
  if ('Sleep' in status) return 'Sleep';
  return status satisfies never;
}

const has = (action: QueuedActionRule, tag: 'Skill' | 'Move'): boolean =>
  typeof action === 'object' && tag in action;

/** The chip kind of a wild's plan: a blocked turn is a hold; else any Skill is an attack, else any Move a move. */
export function intentKind(plan: readonly QueuedActionRule[], blockPct: number): IntentKind {
  if (isBlocked(blockPct)) return 'hold';
  if (plan.some((a) => has(a, 'Skill'))) return 'attack';
  if (plan.some((a) => has(a, 'Move'))) return 'move';
  return 'hold';
}

const copyTiles = (tiles: readonly Cell[]): Tile[] => tiles.map((t) => ({ x: t.x, y: t.y }));

/** The computed overlays as bt-10's `OverlaySets` port (tiles copied, intents classified). */
export function overlaySets(out: OverlaysOut): OverlaySets {
  return {
    reach1: copyTiles(out.reach1),
    reach2: copyTiles(out.reach2),
    range: copyTiles(out.range),
    aoe: copyTiles(out.aoe),
    danger: out.danger.map(copyTiles),
    shield: copyTiles(out.shield),
    intents: out.intents.map((i) => ({ unitId: i.unit, kind: intentKind(i.plan, i.block_pct) })),
  };
}

function statusOf(status: BattleUnit['status']): RuleStatusEffect | null {
  if (status === undefined) return null;
  switch (status.tag) {
    case 'Sleep':
      return { Sleep: { turns_remaining: status.value } };
    case 'Poison':
    case 'Burn':
    case 'Paralysis':
    case 'Freeze':
      return status.tag;
    default:
      return status satisfies never;
  }
}

function lastOf(last: BattleUnit['budgetLast']): Entry | null {
  if (last === undefined) return null;
  switch (last.tag) {
    case 'Move':
      return { Move: { strides: last.value.strides, taxed: last.value.taxed } };
    case 'AttackLight':
      return { Attack: 'Light' };
    case 'AttackHeavy':
      return { Attack: 'Heavy' };
    case 'Item':
    case 'Recruit':
    case 'Flee':
    case 'EndTurn':
      return last.tag;
    default:
      return last satisfies never;
  }
}

/** A `my_battle_units` binding row as the port's `UnitRow` (tags → serde forms, stats renamed). */
export function unitRowOf(row: BattleUnit): UnitRow {
  return {
    id: row.unitId,
    side: row.side.tag,
    slot: row.slot,
    species_id: row.speciesId,
    level: row.level,
    stats: {
      hp: row.stats.hp,
      attack: row.stats.attack,
      defense: row.stats.defense,
      speed: row.stats.speed,
      sp_attack: row.stats.spAttack,
      sp_defense: row.stats.spDefense,
    },
    pos: { x: row.x, y: row.y },
    cur_hp: row.curHp,
    status: statusOf(row.status),
    budget: {
      ap: row.ap,
      strides_used: row.stridesUsed,
      attacks: row.attacks,
      last: lastOf(row.budgetLast),
    },
    guard: row.guard,
    first_stand: row.firstStand,
    state: row.state.tag,
    stance: row.stance?.tag ?? null,
    wild_index: row.wildIndex ?? null,
  };
}
