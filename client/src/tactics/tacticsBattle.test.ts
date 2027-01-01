// @vitest-environment happy-dom
// tactics/tacticsBattle.test.ts — bt-10 RED tests for the tactical battle SHELL: the frame layout
// (BT10.1), event ingest / B-skip / reduced motion / the turn banner (BT10.5), the per-unit cursor
// memory, unit cycling and D-pad reachability (BT10.6), the never-recentring turn bar at the shell
// (BT10.3) and the danger toggle (BT10.4).
//
// SOURCE OF TRUTH: spec `### bt-10`; the plan's API freeze (tacticsBattle.ts stub + DOM block) and
// REV 2 A1 (cycleUnit/toggleDanger are public methods, applyBattleOp handles only move / activate /
// back), A8 (banner), A9 (precedence and edges), A10 (ingest pushes ticker lines immediately, the
// reduceMotion boolean is read live), A13.
//
// DOM CONTRACT PINNED HERE BEYOND THE FREEZE TEXT: the banner is "shown" when `.tactics-banner`
// exists, is not `hidden`, has no inline `display:none` and has text; any of those is "hidden". The
// banner's `{unit}` is `deps.names.unit(id)` or the unit's speciesName (either is accepted). The four
// region labels (`tactics.board/dock/ticker/turnbar.label`) are an aria-label, a title or text
// inside their region. `.tactics-unit--active`, `.tactics-hp--<band>` and the chip state classes are
// pinned in boardRender.test.ts / turnBar.test.ts.
//
// NOT OBSERVABLE WITHOUT A HOOK: whether a B tap really drains the Playback queue. The shell exposes
// no `playing` signal, so the B tests pin what IS observable (no cursor/danger/ticker change, no throw,
// DOM stable across a later tick) and the report asks for a hook if a stronger proof is wanted.
//
// RED REASON (bt-10): the TacticsBattle constructor threw `bt-10: not implemented`.
//
// bt-11 ROUND 3 (increment B: the command menu, the live draft, the controller map, the pre-queue
// Submit / Clear plan; spec BT11.1 / BT11.2 / BT11.3 / BT11.6; plan REV 4 §R4.2 / §R4.7 / §R4.9 as
// amended by REV 5 A24 / A28 / A29 / A30 / A34 / A35 / A36 / A42 / A43). NAMED INTENTIONAL CHANGES to
// the bt-10 part: `vmOf()` builds the new VM (`board` = the raw rows, derived from `units` so the
// two always agree; `readyPlans` replaces `readyUnitIds`; `baits`, `partyFull`) and `make()` the new
// deps (`rules` = a recording FAKE port, `onSubmitQueue` / `onCancelQueue` recorders); the bt-10
// overlay tests (BT10-4-SHELL-DANGER, BT10-6-SHELL-NEW-BATTLE) feed their danger sets through the
// fake's `overlays()` answer (the shell computes the overlays now); A on the selected own unit opens
// the command menu (BT10-4's "activate changes nothing" is now "activate neither toggles danger nor
// moves the cursor"); BT10-6-CYCLE-RULES' "KO'd selection" fixture renders with no active unit, since
// an own Waiting unit is now SELECTED by the render (A28, pinned by BT11-6-SELECT-FOLLOWS-TURN).
//
// DOM CONTRACT PINNED HERE (A43 + the plan's text; the implementer reads it from this file): the
// menu is `.tactics-menu[role=listbox][tabindex=0]` labelled `tactics.menu.label`, absent when
// closed, holding `button.tactics-menu-row[role=option][data-row]` rows (`move`, `skills`, `item`,
// `recruit`, `flee`, `end`, `submit`, `clear`; `skill:<id>`; `bait:none` / `bait:<itemId>`;
// `clearYes` / `clearNo`) with ids, `aria-activedescendant` on the listbox, `aria-selected="true"`
// on the cursor row, `aria-disabled="true"` + a `span.tactics-reason` on a greyed row (never the
// `disabled` attribute); the strip's chips are `.tactics-strip .tactics-chip[data-action]`; the ghost
// is `.tactics-ghost[data-unit-id]` inside `.tactics-grid` at grid-column x+1 / grid-row y+1; the dock
// buttons are `.tactics-dock-danger` (aria-pressed), `.tactics-dock-prev`, `.tactics-dock-next`. A
// is pressed on a unit at its LIVE tile (units are drawn there, R4.7); in `aimMove` the D-pad moves
// a free tile cursor that starts on the unit's tile; entering a skill / bait aim seats the FIRST legal
// aim (A29), so A confirms it at once.
//
// THE FAKE RULES: every `TacticsRules` method records its arguments and answers from a mutable
// script (a band of reach1 (2,1) / reach2 (3,1), a danger list, a Guard flag, a set of refused plans,
// the recruit targets, an overlays throw). Its fresh budget has ap 7 and the live unit's row budget
// ap 5 (pre-queue units ap 0), so the budget a query carries is identifiable; every number read back
// is a distinct prime.
//
// RED REASON (round 3): the shell's bt-11 paths throw or do nothing on the API-freeze stub (the
// `danger` / `cycle` / `start` ops and `hint()` throw `bt-11: not implemented`; `activate` opens no
// menu; the overlays are never asked of the rules), and the new catalog keys are absent.
// Strings are asserted through CATALOG_EN / CATALOG_FR. Do NOT edit these tests to match a buggy
// implementation; correct them from the spec only.
//
// bt-11 ROUND 4 (increment C: the strip's AP pips / badges / `only N held` note, the forecast panel,
// the provisional board's Projected style; spec BT11.3 / BT11.4 / BT11.5; plan REV 6 R6.5 / R6.6 as
// amended by REV 6.1 C1–C16 and REV 6.2 C17–C20). DOM CONTRACT PINNED HERE (R6.6 + C5 + C7): a
// strip chip `span.tactics-chip[data-action]` holds, in order, `span.tactics-chip-label` (the
// label), `span.tactics-pips[role=group][aria-label = tactics.chip.cost {ap}]` with exactly `cost`
// `span.tactics-pip.tactics-pip--full` (ABSENT for a null or 0 cost), `span.tactics-badge
// .tactics-badge--firm|provisional|stale[role=img]` whose title AND aria-label are the badge word
// and which holds no text, and, for an over-planned bait, `span.tactics-chip-note` (`only N held`).
// The forecast panel is `div.tactics-forecast[role=group][aria-label = tactics.forecast.label]`,
// present only while aiming, AFTER `.tactics-strip` in the dock, holding
// `span.tactics-forecast-line[data-line]` lines (vs / miss / hit / damage / type / stab / flank /
// guard / skull / firstStand / status; vs / recruit / recruitLines / bait); a pre-queued aim wraps
// it in `div.tactics-projected` > [`.tactics-projected-label`, `.tactics-forecast`,
// `.tactics-projected-assumes`, PvP: `.tactics-projected-enemies`] and leads each NUMERIC line with
// its own `span.tactics-tilde[aria-hidden=true]` (U+007E); a PvP enemy that acts before the unit
// prints `[vs, hit, damage = U+2014]`. NAMED INTENTIONAL CHANGES to the shared fake: the plan's
// per-entry charges are 5 / 11 / 0 (was 5 / 11 / 13: a real EndTurn costs 0, so the pips-absent rule
// is exercised); the `targets` stand-in refuses a caster that is not Active (C10's self-KO case);
// the script grows `aiPlan`, `forecastFor` (by TARGET id), `recruitOddsFor`, `flank`, `pathRefused`,
// `intents` (a list or a function of the board asked) and the C17 throw switches — their defaults
// answer exactly as before, so every bt-10 / round-3 test reads the same answers. RED REASON (round
// 4): no pips / badge / note / panel / wrapper element exists, the panel never asks `forecast` /
// `recruitOdds`, the shell never projects, the in-flight key never re-arms on a READY row, and the 26
// new catalog keys are absent.
//
// bt-15 INCREMENT B (spec §bt-15 BT15.2 / BT15.3 / BT15.5; plan memory/projects/monster-realm-bt-15-
// plan.md REV 3 §1 + §8 REV 3.1; the tester brief's API freeze). DOM CONTRACT PINNED HERE: the root's
// bands are h2.tactics-title, .tactics-turnbar, div.tactics-players, .tactics-field, .tactics-ticker,
// .tactics-dock (dock last); `setClock(vm)` paints the ring (`.tactics-clock-ring`) on the CURRENT
// chip of the bar and the players strip, a later render re-applies the ring only while its unit is
// still the current chip, `hide()` and a new battleId clear both, an equal view writes nothing. The
// menu's LAST root row in a pvp shell is `button.tactics-menu-row[data-row=forfeit][data-sub=true]`
// (never greyed); A on it opens the confirm level `[data-row=forfeitYes]`, `[data-row=forfeitNo]`
// with the cursor on No; A on No closes the menu, Up + A on Yes calls `deps.onForfeit(battleId)` once
// and closes, B at the confirm returns to the root at index 0. NAMED INTENTIONAL CHANGE: `depsOf()`
// adds the REQUIRED `onForfeit` dep (a recorder into `forfeits`) and `make()` exposes it on the kit.
// RED REASON: `setClock` / `onForfeit` / the `forfeit` row and level do not exist, the clock DOM is
// not painted, and the `tactics.menu.forfeit*` / `tactics.players.label` / `tactics.clock.*` keys are
// absent.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { VBUTTONS, type VButton } from '../input/buttons';
import type { EventPayload, QueuedAction } from '../module_bindings/types';
import { CATALOG_EN } from '../ui/i18n/catalog.en';
import { CATALOG_FR } from '../ui/i18n/catalog.fr';
import { setLocale } from '../ui/i18n/resolver';
import type { BattleOp } from '../ui/screens/battleScreen';
import type { Side, TacticalUnit } from './boardModel';
import type { ClockVM } from './clock';
import { announceTurn } from './strings';
import {
  type BaitOption,
  TacticsBattle,
  type TacticsBattleDeps,
  type TacticsBattleVM,
} from './tacticsBattle';
import type { TickerNames } from './ticker';
import type {
  Cell,
  EconomyError,
  Entry,
  ForecastOut,
  GeometryError,
  Intent,
  OverlayQuery,
  OverlaysOut,
  PipelineTrace,
  PlanOut,
  QueuedActionRule,
  RecruitOdds,
  RuleEffectiveness,
  RuleResult,
  RuleStatusKind,
  RulesBoard,
  RulesUnit,
  SkillTactics,
  TacticsRules,
  TurnBudget,
  UnitRow,
} from './wasm';

const EN = CATALOG_EN as unknown as Record<string, unknown>;

function en(key: string, params: Record<string, unknown> = {}): string {
  const value = EN[key];
  if (typeof value === 'function') return (value as (p: Record<string, unknown>) => string)(params);
  if (typeof value !== 'string') throw new Error(`catalog key missing: ${key}`);
  return value;
}

function unit(o: Partial<TacticalUnit> & { readonly unitId: number }): TacticalUnit {
  return {
    side: 'A',
    mine: true,
    ai: false,
    speciesId: 1,
    speciesName: 'Sprigg',
    level: 5,
    affinity: 'Plant',
    x: 0,
    y: 0,
    curHp: 10,
    maxHp: 10,
    status: null,
    ap: 6,
    guard: false,
    firstStand: false,
    role: null,
    stance: null,
    state: 'Active',
    ...o,
  };
}

const foe = (o: Partial<TacticalUnit> & { readonly unitId: number }): TacticalUnit =>
  unit({ side: 'B', mine: false, ai: true, ...o });

/** 1 own (1,1), 2 own (3,2), 3 wild (5,1), 4 wild (5,3), 5 own KO'd (0,4). */
const UNITS: readonly TacticalUnit[] = [
  unit({ unitId: 1, x: 1, y: 1, speciesName: 'Sprigg' }),
  unit({ unitId: 2, x: 3, y: 2, speciesName: 'Cindertail' }),
  foe({ unitId: 3, x: 5, y: 1, speciesName: 'Mossback' }),
  foe({ unitId: 4, x: 5, y: 3, speciesName: 'Flameling' }),
  unit({ unitId: 5, x: 0, y: 4, speciesName: 'Kip', state: 'Fainted', curHp: 0 }),
];

// --- the fake rules port (bt-11) ---------------------------------------------------------------

const c = (x: number, y: number): Cell => ({ x, y });

/** Compact JSON with object keys sorted recursively (field order is the implementer's). */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const body = Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`);
    return `{${body.join(',')}}`;
  }
  return JSON.stringify(v);
}

/** The fake's freshBudget(): ap 7, a value no unit row in these fixtures carries. */
const FRESH: TurnBudget = { ap: 7, strides_used: 0, attacks: 0, last: null };
/** The fake plan's `remaining` after any draft it does not refuse. */
const REMAINING: TurnBudget = {
  ap: 3,
  strides_used: 1,
  attacks: 0,
  last: { Move: { strides: 1, taxed: false } },
};
/** The fake plan's per-entry charges: distinct primes, then 0 (bt-11 round 4, named intentional
 *  change, REV 6.2 C20: a real EndTurn costs 0, so a third chip — the READY row's End — exercises
 *  the "no pips for a 0 cost" rule; was 13). */
const COSTS: readonly number[] = [5, 11, 0];

/** Skill 11: Light, a Caster-origin Burst (SelfTarget). Skill 12: Heavy, a TargetUnit Single. */
const S11: SkillTactics = {
  skill_id: 11,
  tier: 'Light',
  affinity: 'Plant',
  power: 31,
  accuracy: 89,
  applies_status: null,
  geometry: {
    range_min: 0,
    range_max: 0,
    origin: 'Caster',
    shape: 'Burst',
    radius: 1,
    ff_filter: 'Enemies',
  },
};
const S12: SkillTactics = {
  skill_id: 12,
  tier: 'Heavy',
  affinity: 'Plant',
  power: 53,
  accuracy: 79,
  applies_status: null,
  geometry: {
    range_min: 1,
    range_max: 2,
    origin: 'TargetUnit',
    shape: 'Single',
    radius: 0,
    ff_filter: 'Enemies',
  },
};

/** The fake join: the row's fields, the fixture kit [11, 12] for every species. */
function joinRow(row: UnitRow): RulesUnit {
  return {
    id: row.id,
    side: row.side,
    slot: row.slot,
    kit: {
      species_id: row.species_id,
      affinity: 'Plant',
      level: row.level,
      stats: row.stats,
      base_speed: 43,
      class: 'Walk',
      skills: [S11, S12],
    },
    pos: row.pos,
    cur_hp: row.cur_hp,
    status: row.status,
    budget: row.budget,
    guard: row.guard,
    first_stand: row.first_stand,
    state: row.state,
  };
}

function hitTrace(hpAfter: number): PipelineTrace {
  return {
    hit: true,
    d0: 61,
    d1: 67,
    d2: 71,
    d3: 73,
    effectiveness: 'Neutral',
    applied: 79,
    hp_after: hpAfter,
    stood_ground: false,
  };
}
const FORECAST: ForecastOut = {
  hit_pct: 83,
  stab: false,
  flank: false,
  guard: false,
  effectiveness: 'Neutral',
  min: hitTrace(23),
  max: hitTrace(2),
  kills_min: false,
  kills_max: false,
  first_stand_saves: false,
  status: null,
  status_blocked: false,
  flank_factor: [5, 4],
  guard_factor: [3, 4],
  type_factor: [1, 1],
};

/** A geometry-free stand-in for the rules' target sets: skill 11 at the caster's own tile hits every
 *  conscious unit of the other side; skill 12 hits the conscious enemy standing on the aim. bt-11
 *  round 4 (named intentional change, REV 6.1 C10): a caster that is not Active on the board asked
 *  aims at nothing (no bt-10 / round-3 test aims with a KO'd caster). */
function shellTargets(
  board: RulesBoard,
  caster: number,
  skillId: number,
  aim: Cell,
): RuleResult<number[], GeometryError> {
  const me = board.units.find((u) => u.id === caster);
  if (me === undefined || me.state !== 'Active') return { Err: { UnknownCaster: caster } };
  const foes = board.units.filter((u) => u.side !== me.side && u.state === 'Active');
  if (skillId === 11) {
    return aim.x === me.pos.x && aim.y === me.pos.y
      ? { Ok: foes.map((u) => u.id) }
      : { Err: 'AimNotCaster' };
  }
  const on = foes.find((u) => u.pos.x === aim.x && u.pos.y === aim.y);
  return on === undefined ? { Err: 'NoTargetUnit' } : { Ok: [on.id] };
}

interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
}

/** What the fake answers; a test changes it between renders. */
interface ShellScript {
  /** The Move band of a query with a selection (reach1 (2,1), reach2 (3,1) by default). */
  reach1: readonly Cell[];
  reach2: readonly Cell[];
  /** The danger lists of every query. */
  danger: readonly (readonly Cell[])[];
  /** `plan(_, ['EndTurn']).Ok.guard_on_end`. */
  guard: boolean;
  /** Canonical entry lists the plan refuses. */
  refused: Set<string>;
  recruitTargets: readonly number[];
  /** When set, every overlays() call throws it. */
  overlaysThrow: Error | null;
  /** bt-11 round 4: each wild's `aiPlan` answer by unit id (default ['EndTurn']). */
  aiPlan: ReadonlyMap<number, readonly QueuedActionRule[]>;
  /** The `forecast` answer by TARGET id (default FORECAST). */
  forecastFor: ReadonlyMap<number, ForecastOut>;
  /** The `recruitOdds` answer by `oddsKey(maxHp, hp, baitBonus)` (default the round-3 answer). */
  recruitOddsFor: ReadonlyMap<string, RecruitOdds>;
  /** What `flank()` answers (default false). */
  flank: boolean;
  /** Canonical destinations `path()` refuses with DestOccupied. */
  pathRefused: Set<string>;
  /** The intents of every `overlays` answer: a list, or a function of the board asked. */
  intents: readonly Intent[] | ((board: RulesBoard) => readonly Intent[]);
  /** When set, every forecast() / recruitOdds() call throws it (REV 6.2 C17). */
  forecastThrow: Error | null;
  recruitOddsThrow: Error | null;
}

/** The `recruitOddsFor` key of one recruitOdds question. */
const oddsKey = (maxHp: number, hp: number, baitBonus: number): string =>
  `${maxHp}/${hp}/${baitBonus}`;
/** The round-3 recruitOdds answer (any unscripted question). */
const B_ODDS: RecruitOdds = { pct: 41, base: 8, bait: 0, weakened: 33 };
/** A wild's default plan: hold. */
const END_ONLY: readonly QueuedActionRule[] = ['EndTurn'];

interface Fake {
  readonly rules: TacticsRules;
  readonly calls: Call[];
  readonly script: ShellScript;
}

const REFUSED_PLAN: EconomyError = { NeedsFullBudget: { ap: 3, required: 7 } };

function planAnswer(
  script: ShellScript,
  start: TurnBudget,
  entries: readonly Entry[],
): RuleResult<PlanOut, EconomyError> {
  if (script.refused.has(canon(entries))) return { Err: REFUSED_PLAN };
  return {
    Ok: {
      costs: entries.map((_, i) => COSTS[i] ?? 17),
      total: entries.length === 0 ? 0 : 19,
      // An empty plan spends nothing (as the real rules answer); any other leaves REMAINING.
      remaining: entries.length === 0 ? start : REMAINING,
      guard_on_end: entries.length === 1 && entries[0] === 'EndTurn' && script.guard,
    },
  };
}

function overlaysAnswer(script: ShellScript, board: RulesBoard, q: OverlayQuery): OverlaysOut {
  const selected = q.selected !== null;
  const intents = typeof script.intents === 'function' ? script.intents(board) : script.intents;
  return {
    reach1: selected ? script.reach1 : [],
    reach2: selected ? script.reach2 : [],
    range: [],
    aoe: [],
    danger: script.danger,
    shield: [],
    intents,
  };
}

/** A recording fake `TacticsRules`: every call is logged with its arguments, every answer scripted. */
function fakeRules(): Fake {
  const calls: Call[] = [];
  const script: ShellScript = {
    reach1: [c(2, 1)],
    reach2: [c(3, 1)],
    danger: [],
    guard: false,
    refused: new Set<string>(),
    recruitTargets: [],
    overlaysThrow: null,
    aiPlan: new Map<number, readonly QueuedActionRule[]>(),
    forecastFor: new Map<number, ForecastOut>(),
    recruitOddsFor: new Map<string, RecruitOdds>(),
    flank: false,
    pathRefused: new Set<string>(),
    intents: [],
    forecastThrow: null,
    recruitOddsThrow: null,
  };
  const rec = (name: string, args: readonly unknown[]): void => {
    calls.push({ name, args });
  };
  const rules: TacticsRules = {
    map: (mapId) => {
      rec('map', [mapId]);
      return { width: 7, height: 5, tiles: [], spawn_a: [], spawn_b: [] };
    },
    freshBudget: () => {
      rec('freshBudget', []);
      return FRESH;
    },
    unit: (row) => {
      rec('unit', [row]);
      return joinRow(row);
    },
    targets: (board, caster, skillId, aim) => {
      rec('targets', [board, caster, skillId, aim]);
      return shellTargets(board, caster, skillId, aim);
    },
    path: (board, mover, dest) => {
      rec('path', [board, mover, dest]);
      if (script.pathRefused.has(canon(dest))) return { Err: 'DestOccupied' };
      return { Ok: { steps: [dest], cost: 3 } };
    },
    disengage: (board, mover, start) => {
      rec('disengage', [board, mover, start]);
      return { Ok: false };
    },
    flank: (board, attacker, target) => {
      rec('flank', [board, attacker, target]);
      return script.flank;
    },
    forecast: (attacker, target, skillId, flank) => {
      rec('forecast', [attacker, target, skillId, flank]);
      if (script.forecastThrow !== null) throw script.forecastThrow;
      return script.forecastFor.get(target.id) ?? FORECAST;
    },
    recruitOdds: (maxHp, hp, baitBonus) => {
      rec('recruitOdds', [maxHp, hp, baitBonus]);
      if (script.recruitOddsThrow !== null) throw script.recruitOddsThrow;
      return { Ok: script.recruitOddsFor.get(oddsKey(maxHp, hp, baitBonus)) ?? B_ODDS };
    },
    aiPlan: (board, unit) => {
      rec('aiPlan', [board, unit]);
      return [...(script.aiPlan.get(unit) ?? END_ONLY)];
    },
    recruitTargets: (board, unit, budget) => {
      rec('recruitTargets', [board, unit, budget]);
      return [...script.recruitTargets];
    },
    isExhausted: (curHp, maxHp) => {
      rec('isExhausted', [curHp, maxHp]);
      return false;
    },
    plan: (start, entries) => {
      rec('plan', [start, entries]);
      return planAnswer(script, start, entries);
    },
    overlays: (board, q) => {
      rec('overlays', [board, q]);
      if (script.overlaysThrow !== null) throw script.overlaysThrow;
      return overlaysAnswer(script, board, q);
    },
  };
  return { rules, calls, script };
}

// --- the VM (the board rows derived from the units, so the two always agree) ------------------

function statusRule(u: TacticalUnit): UnitRow['status'] {
  if (u.status === null) return null;
  return u.status === 'Sleep' ? { Sleep: { turns_remaining: 1 } } : u.status;
}

function rowOfUnit(u: TacticalUnit, slot: number, wildIndex: number | null): UnitRow {
  return {
    id: u.unitId,
    side: u.side,
    slot,
    species_id: u.speciesId,
    level: u.level,
    stats: { hp: u.maxHp, attack: 10, defense: 10, speed: 10, sp_attack: 10, sp_defense: 10 },
    pos: { x: u.x, y: u.y },
    cur_hp: u.curHp,
    status: statusRule(u),
    budget: { ap: u.ap, strides_used: 0, attacks: 0, last: null },
    guard: u.guard,
    first_stand: u.firstStand,
    state: u.state,
    stance: u.stance,
    wild_index: wildIndex,
  };
}

/** The raw rows of `units`: slots counted per side in list order, wild indices for the AI units. */
function boardOf(units: readonly TacticalUnit[], kind: 'wild' | 'pvp'): RulesBoard {
  const slots: Record<Side, number> = { A: 0, B: 0 };
  let wilds = 0;
  return {
    kind: kind === 'wild' ? 'Wild' : 'Pvp',
    map_id: 1,
    units: units.map((u) => {
      const slot = slots[u.side];
      slots[u.side] = slot + 1;
      let wildIndex: number | null = null;
      if (u.ai) {
        wildIndex = wilds;
        wilds += 1;
      }
      return rowOfUnit(u, slot, wildIndex);
    }),
  };
}

function vmOf(o: Partial<TacticsBattleVM> = {}): TacticsBattleVM {
  const units = o.units ?? UNITS;
  const kind = o.kind ?? 'wild';
  return {
    battleId: 1n,
    kind,
    width: 7,
    height: 5,
    units,
    activeUnitId: 1,
    round: 1,
    initiative: [1, 3, 2, 4],
    turnIdx: 0,
    nextInitiative: [1, 3, 2, 4],
    surgeStartRound: 9,
    wildRoundCap: 31,
    targetUnitId: null,
    board: boardOf(units, kind),
    readyPlans: new Map<number, readonly QueuedActionRule[]>(),
    baits: [],
    partyFull: false,
    ...o,
  };
}

/** A `readyPlans` map (this player's READY rows by unit id). */
function readyOf(
  rows: readonly (readonly [number, readonly QueuedActionRule[]])[],
): ReadonlyMap<number, readonly QueuedActionRule[]> {
  return new Map(rows);
}

function makeNames(mySide: Side = 'A'): TickerNames {
  return {
    mySide,
    unit: (id) => `unit#${id}`,
    skill: (id) => `skill#${id}`,
    item: (id) => `item#${id}`,
  };
}

interface Sent {
  readonly battleId: bigint;
  readonly unitId: number;
  readonly entries: readonly QueuedAction[];
}
interface Cancel {
  readonly battleId: bigint;
  readonly unitId: number;
}

interface DepsOpts {
  readonly now?: () => number;
  readonly reduceMotion?: () => boolean;
  readonly names?: TickerNames;
  readonly fake?: Fake;
  readonly sent?: Sent[];
  readonly cancels?: Cancel[];
  readonly failSubmit?: { on: boolean };
  /** bt-15 increment B: the battle ids `onForfeit` was called with, oldest first. */
  readonly forfeits?: bigint[];
  /** ts-6b-7: every utterance `deps.announce` was handed, oldest first. */
  readonly announced?: string[];
  /** rb-141.5: the live keycap per button `deps.keycap` answers, read at each call. */
  readonly keycaps?: Record<VButton, string>;
}

/** rb-141.5: a keycap table answering a distinct cap per button (`<Up>`, `<A>` ...) with Y as 'T',
 *  so a hard-coded 'Y' or a wrong button's cap shows in a line. */
function distinctKeycaps(): Record<VButton, string> {
  const caps = Object.fromEntries(VBUTTONS.map((b) => [b, `<${b}>`])) as Record<VButton, string>;
  caps.Y = 'T';
  return caps;
}

/** The shell's deps: the fake rules (lazily handed out, as main.ts will), recording submit / cancel
 *  sinks (a submit records first, then throws while `failSubmit.on`). bt-15 increment B (named
 *  intentional change, BT15.3): `onForfeit` is a REQUIRED dep of the freeze, so every shell gets a
 *  recorder pushing the battle id into `forfeits`. ts-6b-7 (named intentional change of the deps
 *  freeze, ts-6b-7.1): `announce` is a REQUIRED dep too, so every shell gets a recorder pushing each
 *  utterance into `announced`. */
function depsOf(o: DepsOpts = {}): TacticsBattleDeps {
  const fake = o.fake ?? fakeRules();
  const sent = o.sent ?? [];
  const cancels = o.cancels ?? [];
  const fail = o.failSubmit ?? { on: false };
  const forfeits = o.forfeits ?? [];
  const announced = o.announced ?? [];
  const keycaps = o.keycaps ?? distinctKeycaps();
  return {
    announce: (text) => {
      announced.push(text);
    },
    keycap: (button) => keycaps[button],
    now: o.now ?? (() => 0),
    reduceMotion: o.reduceMotion ?? (() => false),
    names: o.names ?? makeNames(),
    rules: () => fake.rules,
    onSubmitQueue: (battleId, unitId, entries) => {
      sent.push({ battleId, unitId, entries: [...entries] });
      if (fail.on) throw new Error('submit_queue: the reducer handle failed');
    },
    onCancelQueue: (battleId, unitId) => {
      cancels.push({ battleId, unitId });
    },
    onForfeit: (battleId) => {
      forfeits.push(battleId);
    },
  };
}

interface Kit {
  readonly parent: HTMLElement;
  readonly shell: TacticsBattle;
  readonly root: HTMLElement;
  readonly clock: { t: number };
  readonly motion: { reduce: boolean };
  readonly fake: Fake;
  readonly sent: Sent[];
  readonly cancels: Cancel[];
  readonly failSubmit: { on: boolean };
  /** bt-15 increment B: every `onForfeit(battleId)` the shell made. */
  readonly forfeits: bigint[];
  /** ts-6b-7: every utterance the shell announced, oldest first. */
  readonly announced: string[];
  /** rb-141.5: the live keycap table `deps.keycap` reads; a test mutates it between taps. */
  readonly keycaps: Record<VButton, string>;
}

/** A constructed, shown shell on a fresh parent. */
function make(reduce = false, mySide: Side = 'A', fake: Fake = fakeRules()): Kit {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const clock = { t: 0 };
  const motion = { reduce };
  const sent: Sent[] = [];
  const cancels: Cancel[] = [];
  const failSubmit = { on: false };
  const forfeits: bigint[] = [];
  const announced: string[] = [];
  const keycaps = distinctKeycaps();
  const shell = new TacticsBattle(
    parent,
    depsOf({
      now: () => clock.t,
      reduceMotion: () => motion.reduce,
      names: makeNames(mySide),
      fake,
      sent,
      cancels,
      failSubmit,
      forfeits,
      announced,
      keycaps,
    }),
  );
  shell.show();
  const root = parent.querySelector<HTMLElement>('.tactics-battle');
  if (root === null) throw new Error('the shell painted no .tactics-battle root');
  return {
    parent,
    shell,
    root,
    clock,
    motion,
    fake,
    sent,
    cancels,
    failSubmit,
    forfeits,
    announced,
    keycaps,
  };
}

function q<E extends Element = HTMLElement>(root: ParentNode, selector: string): E {
  const found = root.querySelector<E>(selector);
  if (found === null) throw new Error(`no element matches ${selector}`);
  return found;
}

const click = (el: Element): void => {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
};

const tickerTexts = (root: HTMLElement): (string | null)[] =>
  [...q(root, '.tactics-ticker').children].map((c) => c.textContent);

const cursorTiles = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('.tactics-tile--cursor')].map(
    (t) => `${t.getAttribute('data-x')},${t.getAttribute('data-y')}`,
  );

const expandedIds = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('.tactics-info-row--expanded')].map(
    (r) => r.getAttribute('data-unit-id') ?? '',
  );

/** True when `a` comes before `b` in document order (and neither contains the other). */
function precedes(a: Element, b: Element): boolean {
  return (
    !a.contains(b) &&
    !b.contains(a) &&
    (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
  );
}

afterEach(() => {
  document.body.replaceChildren();
  // BT11-1-SHELL-TEXT-FROM-CATALOG paints in French; nothing else may inherit it.
  setLocale('en');
});

// ---------------------------------------------------------------------------------------------
// BT10.1 — layout
// ---------------------------------------------------------------------------------------------

describe('TacticsBattle: the frame (BT10.1)', () => {
  it('BT10-1-SHELL-LAYOUT: the root wears the battle frame classes plus tactics-battle with the battle-title anchor; the turn bar is on top, the field holds the one shared background and the grid, the ticker sits above a last-placed dock, and the region labels come from the catalog', () => {
    // WRONG IMPL KILLED: a root that lacks mr-frame/mr-shell/mr-shell--top/mr-shell--battle (it
    // would not sit in the battle frame's z-order); no battle-title anchor (the overlay's initial
    // focus target); the dock above the ticker or above the field; the turn bar below the board;
    // the ticker or the info boxes missing; the grid outside the field; a hard-coded region
    // label.
    const k = make();
    k.shell.render(vmOf());
    const { root } = k;
    for (const cls of [
      'mr-frame',
      'mr-shell',
      'mr-shell--top',
      'mr-shell--battle',
      'tactics-battle',
    ]) {
      expect(root.classList.contains(cls), `root has class ${cls}`).toBe(true);
    }
    expect(root.classList.contains('tactics--reduced'), 'not reduced by default').toBe(false);
    expect(k.parent.querySelectorAll('.tactics-battle'), 'one root').toHaveLength(1);
    expect(
      root.querySelectorAll('[data-testid="battle-title"]'),
      'one battle-title anchor',
    ).toHaveLength(1);

    const turnbar = q(root, '.tactics-turnbar');
    const field = q(root, '.tactics-field');
    const ticker = q(root, '.tactics-ticker');
    const dock = q(root, '.tactics-dock');
    expect(precedes(turnbar, field), 'turn bar above the field').toBe(true);
    expect(precedes(field, ticker), 'field above the ticker').toBe(true);
    expect(precedes(ticker, dock), 'ticker above the dock').toBe(true);
    expect(root.lastElementChild, 'the dock is the last band of the frame').toBe(dock);
    expect(field.querySelectorAll('.tactics-bg'), 'one background inside the field').toHaveLength(
      1,
    );
    expect(field.querySelectorAll('.tactics-grid'), 'the grid inside the field').toHaveLength(1);
    expect(field.querySelectorAll('.tactics-tile'), '7x5 tiles inside the field').toHaveLength(35);
    expect(root.querySelectorAll('.tactics-info--own'), 'own info box').toHaveLength(1);
    expect(root.querySelectorAll('.tactics-info--foe'), 'foe info box').toHaveLength(1);
    expect(root.querySelectorAll('.tactics-banner'), 'the turn banner element').toHaveLength(1);
    expect(
      root.querySelectorAll('.tactics-turnbar .tactics-chip').length,
      'the bar is painted',
    ).toBeGreaterThan(0);

    const labelled = (region: Element, text: string): boolean =>
      [region, ...region.querySelectorAll('*')].some(
        (e) => e.getAttribute('aria-label') === text || e.getAttribute('title') === text,
      ) || (region.textContent ?? '').includes(text);
    expect(labelled(field, en('tactics.board.label')), 'board label (tactics.board.label)').toBe(
      true,
    );
    expect(labelled(dock, en('tactics.dock.label')), 'dock label (tactics.dock.label)').toBe(true);
    expect(
      labelled(ticker, en('tactics.ticker.label')),
      'ticker label (tactics.ticker.label)',
    ).toBe(true);
    expect(
      labelled(turnbar, en('tactics.turnbar.label')),
      'turn bar label (tactics.turnbar.label)',
    ).toBe(true);
  });

  it("BT10-1-SHELL-IDEMPOTENT: rendering again repaints in place — one of every region, the same tile and unit counts — and a KO'd unit leaves the board but keeps its tile", () => {
    // WRONG IMPL KILLED: a render that appends a second frame (two backgrounds, two docks, 70
    // tiles); only Active units drawn on the first render but all on later ones; the grid
    // shrinking when a unit faints; the info boxes or turn bar duplicated.
    const k = make();
    const regions = [
      '.tactics-bg',
      '.tactics-field',
      '.tactics-grid',
      '.tactics-turnbar',
      '.tactics-ticker',
      '.tactics-dock',
      '.tactics-info--own',
      '.tactics-info--foe',
      '[data-testid="battle-title"]',
    ];
    const count = (sel: string): number => k.root.querySelectorAll(sel).length;
    k.shell.render(vmOf());
    k.shell.render(vmOf());
    k.shell.render(vmOf({ round: 2, turnIdx: 1 }));
    for (const sel of regions) expect(count(sel), `exactly one ${sel}`).toBe(1);
    expect(
      count('.tactics-banner'),
      'at most one banner (hidden on a wild turn)',
    ).toBeLessThanOrEqual(1);
    expect(count('.tactics-tile'), '35 tiles').toBe(35);
    expect(count('.tactics-unit'), "four Active units (the KO'd one is not drawn)").toBe(4);
    expect(k.parent.querySelectorAll('.tactics-battle'), 'one root').toHaveLength(1);

    const ko = UNITS.map((u) =>
      u.unitId === 3 ? { ...u, state: 'Fainted' as const, curHp: 0 } : u,
    );
    k.shell.render(vmOf({ units: ko }));
    expect(count('.tactics-unit'), 'three Active units after a KO').toBe(3);
    expect(count('.tactics-tile'), 'the grid keeps all tiles').toBe(35);
    expect(
      k.root.querySelectorAll('.tactics-tile[data-x="5"][data-y="1"]'),
      "the KO'd unit's tile is still there",
    ).toHaveLength(1);
    for (const sel of regions) expect(count(sel), `still exactly one ${sel}`).toBe(1);
  });

  it('BT10-1-SHELL-SHOWHIDE: the shell starts hidden, show() and hide() flip visible and the root display, and both are idempotent', () => {
    // WRONG IMPL KILLED: a constructor that shows itself (it would cover the world before the
    // store says a tactical row exists); hide() leaving the root displayed; visible not following
    // the calls; a second show()/hide() throwing.
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const shell = new TacticsBattle(parent, depsOf());
    const root = q(parent, '.tactics-battle');
    expect(shell.visible, 'hidden after construction').toBe(false);
    shell.show();
    shell.show();
    expect(shell.visible, 'visible after show').toBe(true);
    expect(root.style.display === 'none', 'the root is displayed after show').toBe(false);
    shell.hide();
    shell.hide();
    expect(shell.visible, 'hidden after hide').toBe(false);
    expect(root.style.display, 'the root is not displayed after hide').toBe('none');
    shell.show();
    expect(shell.visible, 'show works again').toBe(true);
  });

  it('BT10-1-SHELL-POINTER: clicking a tile, or the sprite of a unit standing on a tile, moves the shell cursor there and leaves exactly one cursor tile', () => {
    // WRONG IMPL KILLED: a click handler only on tiles (the unit element above it swallows the
    // click); the cursor moved by a click but not painted; two cursor tiles after a click; the
    // click coordinates transposed.
    const k = make();
    k.shell.render(vmOf());
    click(q(k.root, '.tactics-tile[data-x="4"][data-y="4"]'));
    expect(k.shell.cursor, 'tile click moves the cursor').toEqual({ x: 4, y: 4 });
    expect(cursorTiles(k.root), 'one cursor tile, painted').toEqual(['4,4']);

    click(q(k.root, '.tactics-unit[data-unit-id="3"] .tactics-sprite'));
    expect(k.shell.cursor, 'a sprite click targets its unit tile').toEqual({ x: 5, y: 1 });
    expect(cursorTiles(k.root), 'still exactly one cursor tile').toEqual(['5,1']);

    click(q(k.root, '.tactics-tile[data-x="1"][data-y="3"]'));
    expect(k.shell.cursor, 'x=1,y=3 is not x=3,y=1').toEqual({ x: 1, y: 3 });
    expect(cursorTiles(k.root)).toEqual(['1,3']);
  });
});

// ---------------------------------------------------------------------------------------------
// BT10.6 — cursor memory, cycling, reachability, hover
// ---------------------------------------------------------------------------------------------

const move = (k: Kit, dir: 'Up' | 'Down' | 'Left' | 'Right'): void => {
  k.shell.applyBattleOp({ kind: 'move', dir });
};

describe('TacticsBattle: the cursor (BT10.6)', () => {
  it("BT10-6-CURSOR-MEMORY: the first own Active unit is selected on the first render with the cursor on its tile; D-pad moves are remembered PER unit and cycling restores each unit's own tile", () => {
    // WRONG IMPL KILLED: one shared cursor for every unit (cycling keeps the old position); the
    // cursor snapping back to the unit's tile on every cycle (the memory is lost); memory keyed by
    // slot instead of unitId; the first render not selecting anybody; a move op ignored until the
    // next render; the memory lost on a re-render.
    const k = make();
    k.shell.render(vmOf());
    expect(k.shell.selectedUnitId, 'the first own Active unit is selected').toBe(1);
    expect(k.shell.cursor, 'the cursor starts on that unit').toEqual({ x: 1, y: 1 });

    move(k, 'Right');
    move(k, 'Down');
    expect(k.shell.cursor, 'unit 1 moved to (2,2)').toEqual({ x: 2, y: 2 });
    expect(cursorTiles(k.root), 'the cursor is painted without a render call').toEqual(['2,2']);

    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'cycled to unit 2').toBe(2);
    expect(k.shell.cursor, 'unit 2 has no memory: its own tile').toEqual({ x: 3, y: 2 });
    move(k, 'Right');
    expect(k.shell.cursor, 'unit 2 moved to (4,2)').toEqual({ x: 4, y: 2 });

    k.shell.cycleUnit(-1);
    expect(k.shell.selectedUnitId, 'back to unit 1').toBe(1);
    expect(k.shell.cursor, 'unit 1 remembered (2,2)').toEqual({ x: 2, y: 2 });
    k.shell.cycleUnit(1);
    expect(k.shell.cursor, 'unit 2 remembered (4,2)').toEqual({ x: 4, y: 2 });

    k.shell.render(vmOf());
    expect(k.shell.cursor, 'a re-render keeps the memory').toEqual({ x: 4, y: 2 });
    expect(k.shell.selectedUnitId, 'and the selection').toBe(2);
    expect(cursorTiles(k.root)).toEqual(['4,2']);
  });

  it("BT10-6-CYCLE-RULES: cycling visits OWN Active units in input order, wraps both ways, skips foes and the KO'd, falls back to first/last when the selection is gone, and is a harmless no-op without an own Active unit", () => {
    // WRONG IMPL KILLED: a cycle that lands on a foe, a wild unit or a Fainted unit; no wrap (the
    // last unit is a dead end); the wrong direction on -1; a lost selection resolving to the
    // neighbour of the old index instead of the first (+1) / last (-1) own Active unit; a throw
    // or a selection change when nobody is eligible; the selection drifting on a plain
    // re-render.
    const three = [
      unit({ unitId: 1, x: 1, y: 1 }),
      foe({ unitId: 3, x: 5, y: 1 }),
      unit({ unitId: 5, x: 0, y: 4, state: 'Fainted', curHp: 0 }),
      unit({ unitId: 2, x: 3, y: 2 }),
      foe({ unitId: 4, x: 5, y: 3 }),
      unit({ unitId: 6, x: 6, y: 4 }),
    ];
    const k = make();
    k.shell.render(vmOf({ units: three, initiative: [1, 3, 2, 4, 6], nextInitiative: [] }));
    expect(k.shell.selectedUnitId, 'first own Active').toBe(1);
    const walk = (dir: 1 | -1, n: number): (number | null)[] => {
      const out: (number | null)[] = [];
      for (let i = 0; i < n; i++) {
        k.shell.cycleUnit(dir);
        out.push(k.shell.selectedUnitId);
      }
      return out;
    };
    expect(walk(1, 4), "+1 visits 2, 6, wraps to 1, then 2 — never a foe or the KO'd unit").toEqual(
      [2, 6, 1, 2],
    );
    expect(walk(-1, 4), '-1 goes back 1, wraps to 6, 2, 1').toEqual([1, 6, 2, 1]);

    k.shell.cycleUnit(1);
    k.shell.render(vmOf({ units: three, initiative: [1, 3, 2, 4, 6], nextInitiative: [] }));
    expect(k.shell.selectedUnitId, 'selection is stable across a render while alive').toBe(2);
    const reordered = [three[3], three[0], ...three.slice(1, 3), ...three.slice(4)];
    k.shell.render(vmOf({ units: reordered, initiative: [2, 1], nextInitiative: [] }));
    expect(k.shell.selectedUnitId, 'and across a reordered unit list').toBe(2);

    // The selected unit is KO'd (ROUND 2, R7: the render RESELECTS the first own Active unit, the
    // same rule as the first render), so the next cycle steps from that unit and wraps normally.
    // bt-11 (named intentional change, A28): these renders name NO active unit — an own Waiting
    // unit is now selected by the render itself (BT11-6-SELECT-FOLLOWS-TURN), which would mask
    // the first-own-Active rule this fixture is about.
    const order = [
      unit({ unitId: 6, x: 6, y: 4 }),
      unit({ unitId: 1, x: 1, y: 1 }),
      unit({ unitId: 2, x: 3, y: 2 }),
    ];
    const gone = (dir: 1 | -1): { afterRender: number | null; afterCycle: number | null } => {
      const g = make();
      g.shell.render(
        vmOf({ units: order, initiative: [6, 1, 2], nextInitiative: [], activeUnitId: null }),
      );
      expect(g.shell.selectedUnitId, 'fixture: the first own Active is 6').toBe(6);
      g.shell.cycleUnit(1);
      expect(g.shell.selectedUnitId, 'fixture: cycled to unit 1').toBe(1);
      const ko = order.map((u) =>
        u.unitId === 1 ? { ...u, state: 'Fainted' as const, curHp: 0 } : u,
      );
      g.shell.render(
        vmOf({ units: ko, initiative: [6, 1, 2], nextInitiative: [], activeUnitId: null }),
      );
      const afterRender = g.shell.selectedUnitId;
      g.shell.cycleUnit(dir);
      return { afterRender, afterCycle: g.shell.selectedUnitId };
    };
    const plus = gone(1);
    expect(plus.afterRender, "selection KO'd: the render reselects the FIRST own Active (6)").toBe(
      6,
    );
    expect(plus.afterCycle, "then +1 steps from 6 to 2 (the KO'd unit 1 is skipped)").toBe(2);
    const minus = gone(-1);
    expect(minus.afterRender, 'same reselection whatever the later direction').toBe(6);
    expect(minus.afterCycle, 'then -1 wraps from 6 to the last own Active (2)').toBe(2);

    // Nobody to select.
    const none = make();
    const allDown = UNITS.map((u) => (u.mine ? { ...u, state: 'Fainted' as const, curHp: 0 } : u));
    none.shell.render(
      vmOf({ units: allDown, activeUnitId: null, initiative: [3, 4], nextInitiative: [] }),
    );
    expect(none.shell.selectedUnitId, 'no own Active unit: nothing selected').toBeNull();
    const cursorBefore = none.shell.cursor;
    expect(() => none.shell.cycleUnit(1), 'cycle +1 with nobody does not throw').not.toThrow();
    expect(() => none.shell.cycleUnit(-1), 'cycle -1 with nobody does not throw').not.toThrow();
    expect(none.shell.selectedUnitId, 'still nothing selected').toBeNull();
    expect(none.shell.cursor, 'the cursor did not move').toEqual(cursorBefore);
  });

  it('BT10-6-REACH-DPAD: D-pad move presses alone reach every tile of a 7x5 board (and never leave it), each step is reversible, and the unit under the cursor gets the expanded info row', () => {
    // WRONG IMPL KILLED: a cursor that clamps at the wrong width/height (a column or a row
    // unreachable by keyboard); a cursor stuck on units; a clamp that is not symmetrical; the
    // hover reachable by the mouse only (the expanded row must follow the D-pad cursor); more
    // than one expanded row; an expansion left behind on a tile with nobody.
    const k = make();
    k.shell.render(vmOf());
    const seen = new Set<string>();
    const key = (t: { x: number; y: number }): string => `${t.x},${t.y}`;
    const here = (): { x: number; y: number } => {
      const c = k.shell.cursor;
      if (c === null) throw new Error('the cursor is null');
      return c;
    };
    const DIRS = [
      ['Right', 'Left'],
      ['Left', 'Right'],
      ['Down', 'Up'],
      ['Up', 'Down'],
    ] as const;
    const walk = (): void => {
      const origin = here();
      seen.add(key(origin));
      for (const [dir, back] of DIRS) {
        move(k, dir);
        const there = here();
        if (there.x === origin.x && there.y === origin.y) continue;
        expect(
          there.x >= 0 && there.x < 7 && there.y >= 0 && there.y < 5,
          `${key(there)} is on the board`,
        ).toBe(true);
        if (!seen.has(key(there))) walk();
        move(k, back);
        expect(here(), `${dir} then ${back} returns to ${key(origin)}`).toEqual(origin);
      }
    };
    walk();
    expect(seen.size, 'all 35 tiles reached by D-pad moves alone').toBe(35);
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 7; x++) {
        expect(seen.has(`${x},${y}`), `tile (${x},${y}) is reachable`).toBe(true);
      }
    }

    // Hover by D-pad: start (1,1) holds unit 1.
    const h = make();
    h.shell.render(vmOf());
    expect(expandedIds(h.root), 'the unit under the starting cursor is expanded').toEqual(['1']);
    for (let i = 0; i < 4; i++) move(h, 'Right');
    expect(h.shell.cursor, 'the cursor reached the wild at (5,1)').toEqual({ x: 5, y: 1 });
    expect(expandedIds(h.root), 'a foe is expanded by cursor hover alone').toEqual(['3']);
    move(h, 'Left');
    expect(expandedIds(h.root), '(4,1) holds nobody: nothing expanded').toEqual([]);
    move(h, 'Down');
    move(h, 'Left');
    expect(h.shell.cursor).toEqual({ x: 3, y: 2 });
    expect(expandedIds(h.root), 'an own unit is expanded too').toEqual(['2']);
  });

  it('BT10-6-HOVER-TARGET: an Active targetUnitId takes precedence over the unit under the cursor; a Fainted or unknown target falls back to the cursor unit', () => {
    // WRONG IMPL KILLED: the cursor unit winning over the target (aiming at a foe must show the
    // foe's box); the target honoured even when it names a Fainted or unknown unit (an empty
    // expansion, or a throw); both units expanded.
    const k = make();
    k.shell.render(vmOf());
    for (let i = 0; i < 4; i++) move(k, 'Right');
    expect(expandedIds(k.root), 'fixture: cursor on the wild 3').toEqual(['3']);
    k.shell.render(vmOf({ targetUnitId: 4 }));
    expect(expandedIds(k.root), 'target 4 beats the cursor unit 3').toEqual(['4']);
    k.shell.render(vmOf({ targetUnitId: 2 }));
    expect(expandedIds(k.root), 'an own target works too').toEqual(['2']);
    k.shell.render(vmOf({ targetUnitId: 5 }));
    expect(expandedIds(k.root), 'a Fainted target falls back to the cursor unit').toEqual(['3']);
    expect(
      () => k.shell.render(vmOf({ targetUnitId: 999 })),
      'an unknown target does not throw',
    ).not.toThrow();
    expect(expandedIds(k.root), 'an unknown target falls back to the cursor unit').toEqual(['3']);
    k.shell.render(vmOf({ targetUnitId: null }));
    expect(expandedIds(k.root), 'no target: the cursor unit').toEqual(['3']);
  });
});

// ---------------------------------------------------------------------------------------------
// BT10.3 — never recentre, at the shell
// ---------------------------------------------------------------------------------------------

interface RecentreProbe {
  readonly calls: string[];
  restore(): void;
}

/** Records every scrollIntoView / scrollTo / scrollBy / focus call and every scrollLeft /
 *  scrollTop write on ANY element, whichever prototype (Element, HTMLElement) defines it; a name
 *  the environment lacks is defined on Element.prototype so a write there is still seen. */
function probeRecentring(): RecentreProbe {
  const calls: string[] = [];
  const undo: (() => void)[] = [];
  const protos: object[] = [Element.prototype, HTMLElement.prototype];
  for (const name of ['scrollIntoView', 'scrollTo', 'scrollBy', 'focus']) {
    let seen = false;
    for (const proto of protos) {
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (desc === undefined || typeof desc.value !== 'function') continue;
      seen = true;
      const original = desc.value as (...a: unknown[]) => unknown;
      Object.defineProperty(proto, name, {
        ...desc,
        value: function (this: unknown, ...args: unknown[]) {
          calls.push(name);
          return original.apply(this, args);
        },
      });
      undo.push(() => Object.defineProperty(proto, name, desc));
    }
    if (!seen) {
      Object.defineProperty(Element.prototype, name, {
        configurable: true,
        writable: true,
        value: () => {
          calls.push(name);
        },
      });
      undo.push(() => Reflect.deleteProperty(Element.prototype, name));
    }
  }
  for (const name of ['scrollLeft', 'scrollTop']) {
    let seen = false;
    for (const proto of protos) {
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (desc === undefined || desc.set === undefined) continue;
      seen = true;
      const set = desc.set;
      Object.defineProperty(proto, name, {
        ...desc,
        set(this: unknown, value: unknown) {
          calls.push(`${name}=`);
          set.call(this, value);
        },
      });
      undo.push(() => Object.defineProperty(proto, name, desc));
    }
    if (!seen) {
      const store = new WeakMap<object, number>();
      Object.defineProperty(Element.prototype, name, {
        configurable: true,
        get(this: object) {
          return store.get(this) ?? 0;
        },
        set(this: object, value: number) {
          calls.push(`${name}=`);
          store.set(this, value);
        },
      });
      undo.push(() => Reflect.deleteProperty(Element.prototype, name));
    }
  }
  return {
    calls,
    restore: () => {
      for (const fn of undo.reverse()) fn();
    },
  };
}

describe('TacticsBattle: the turn bar never recentres (BT10.3)', () => {
  it('BT10-3-SHELL-NO-RECENTRE: advancing the turn, cycling the selection and moving the cursor make no scroll/focus/scrollLeft/scrollTop call, and the turn bar chip host is the same node throughout', () => {
    // WRONG IMPL KILLED: the shell scrolling the new current chip into view on a turn change, or
    // the selected unit's chip on cycleUnit (selection must NOT recentre the bar); focus() pulled
    // onto the bar or the board on a repaint (the D-pad's place is lost); the bar rebuilt on every
    // render (its scroll position resets).
    const k = make();
    k.shell.render(vmOf({ turnIdx: 0 }));
    const host = q(k.root, '.tactics-turnbar .tactics-chip').parentElement;
    expect(host, 'the turn bar has a chip host').not.toBeNull();
    const currentOf = (): string[] =>
      [...k.root.querySelectorAll('.tactics-turnbar .tactics-chip--current')].map(
        (c) => c.getAttribute('data-unit-id') ?? '',
      );
    expect(currentOf(), 'fixture: unit 1 is current').toEqual(['1']);

    const probe = probeRecentring();
    try {
      k.shell.render(vmOf({ turnIdx: 1 }));
      k.shell.cycleUnit(1);
      move(k, 'Right');
      k.shell.render(vmOf({ turnIdx: 2, round: 2 }));
      k.shell.cycleUnit(-1);
      k.shell.toggleDanger();
      k.shell.render(vmOf({ turnIdx: 3 }));
      expect(probe.calls, 'no recentring activity at all').toEqual([]);
    } finally {
      probe.restore();
    }
    expect(
      q(k.root, '.tactics-turnbar .tactics-chip').parentElement,
      'the chip host is the same node after all of that',
    ).toBe(host);
    expect(currentOf(), 'the highlight did follow the turn (unit 4 at turnIdx 3)').toEqual(['4']);
  });
});

// ---------------------------------------------------------------------------------------------
// BT10.4 — the danger toggle
// ---------------------------------------------------------------------------------------------

describe('TacticsBattle: the danger toggle (BT10.4)', () => {
  it('BT10-4-SHELL-DANGER: toggleDanger flips dangerOn and repaints the de-duplicated danger union the rules compute only while on; the toggle survives a re-render; activate neither toggles danger nor moves the cursor', () => {
    // WRONG IMPL KILLED: a toggle that flips the flag but never repaints (or repaints only on the
    // next render); danger painted while off; one danger tile per enemy overlap; the flag reset
    // by render(); activate (A) toggling danger or moving the cursor (bt-11: it opens the command
    // menu). bt-11 (named intentional change): the danger lists come from the rules port's
    // overlays() answer (the shell asks it on every paint), no longer from the VM.
    const k = make();
    k.fake.script.danger = [
      [
        { x: 4, y: 0 },
        { x: 5, y: 0 },
      ],
      [
        { x: 5, y: 0 },
        { x: 6, y: 0 },
      ],
    ];
    k.shell.render(vmOf());
    const dangerTiles = (): string[] =>
      [...k.root.querySelectorAll('.tactics-tile--danger')].map(
        (t) => `${t.getAttribute('data-x')},${t.getAttribute('data-y')}`,
      );
    expect(k.shell.dangerOn, 'off by default').toBe(false);
    expect(dangerTiles(), 'nothing painted while off').toEqual([]);

    k.shell.toggleDanger();
    expect(k.shell.dangerOn, 'on after one toggle').toBe(true);
    expect(dangerTiles().sort(), 'the union of both enemy sets, once each').toEqual([
      '4,0',
      '5,0',
      '6,0',
    ]);

    k.shell.render(vmOf({ round: 2 }));
    expect(k.shell.dangerOn, 'a render keeps the toggle').toBe(true);
    expect(dangerTiles().sort(), 'and keeps the paint').toEqual(['4,0', '5,0', '6,0']);

    const cursorBefore = k.shell.cursor;
    k.shell.applyBattleOp({ kind: 'activate' });
    expect(k.shell.dangerOn, 'activate does not toggle danger').toBe(true);
    expect(k.shell.cursor, 'activate does not move the cursor').toEqual(cursorBefore);

    k.shell.toggleDanger();
    expect(k.shell.dangerOn, 'off after a second toggle').toBe(false);
    expect(dangerTiles(), 'cleared again').toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// BT10.5 — ingest, skip, reduced motion, banner
// ---------------------------------------------------------------------------------------------

const roundEnded = (round: number): EventPayload => ({ tag: 'RoundEnded', value: { round } });

describe('TacticsBattle: events, skip and motion (BT10.5)', () => {
  it("BT10-5-SHELL-INGEST: every ingested event is a ticker line IMMEDIATELY — before any playback tick, in both motion modes — built through the names dependency and the viewer's side; the list keeps the newest 50", () => {
    // WRONG IMPL KILLED: ticker lines released beat by beat with the playback (a player on
    // reduced motion, or one who skips, would see none); lines pushed only when motion is
    // reduced; the cap not applied (60 children); ids shown raw instead of through names; the
    // viewer's side ignored (a B player would read "won" on a loss); events dropped or reordered
    // across two ingests.
    for (const reduce of [false, true]) {
      const k = make(reduce);
      k.shell.render(vmOf());
      k.shell.ingest(Array.from({ length: 60 }, (_, i) => roundEnded(i + 1)));
      const texts = tickerTexts(k.root);
      expect(texts, `reduce=${reduce}: fifty lines right after ingest`).toHaveLength(50);
      expect(texts[0], `reduce=${reduce}: the oldest kept is round 11`).toBe(
        en('tactics.ticker.roundEnded', { round: 11 }),
      );
      expect(texts[49], `reduce=${reduce}: the newest is last`).toBe(
        en('tactics.ticker.roundEnded', { round: 60 }),
      );
    }

    const k = make(false);
    k.shell.render(vmOf());
    const executed: EventPayload = {
      tag: 'Executed',
      value: {
        attacker: 1,
        skillId: 7,
        results: [
          {
            unit: 3,
            hit: true,
            damage: 12,
            effectiveness: undefined,
            flank: false,
            guard: false,
            ko: true,
          },
          {
            unit: 4,
            hit: false,
            damage: 0,
            effectiveness: undefined,
            flank: false,
            guard: false,
            ko: false,
          },
        ],
      },
    };
    // ROUND 2 (R1): the miss and the ko have their own events, so this line shows the hit only.
    k.shell.ingest([executed]);
    k.shell.ingest([]);
    k.shell.ingest([{ tag: 'StoodGround', value: { unit: 3 } }]);
    const EM = String.fromCharCode(0x2014);
    expect(
      tickerTexts(k.root),
      'names resolve ids; two ingests keep their order; an empty ingest adds nothing',
    ).toEqual([
      [
        en('tactics.ticker.executed', { unit: 'unit#1', skill: 'skill#7' }),
        en('tactics.ticker.hit', { target: 'unit#3', damage: 12 }),
      ].join(` ${EM} `),
      en('tactics.ticker.stoodGround', { unit: 'unit#3' }),
    ]);

    const end = (side: Side): string | null => {
      const s = make(false, side);
      s.shell.render(vmOf());
      s.shell.ingest([
        {
          tag: 'BattleEnd',
          value: { outcome: { tag: 'SideBWins' }, how: { tag: 'SideEmpty' } },
        } as unknown as EventPayload,
      ]);
      return tickerTexts(s.root)[0];
    };
    expect(end('B'), 'side B player: B wins is a win').toBe(en('tactics.ticker.won'));
    expect(end('A'), 'side A player: B wins is a loss').toBe(en('tactics.ticker.lost'));
  });

  it('BT10-5-SHELL-SKIP: B while playback runs changes nothing observable (cursor, danger, ticker) and drains it (a later tick leaves the frame untouched); B while idle is a no-op; hide() drains too and the ticker persists', () => {
    // WRONG IMPL KILLED: B moving the cursor, toggling danger or clearing the ticker (it is the
    // SKIP key, not back-out in bt-10); B throwing when nothing plays; a tick after a skip
    // replaying beats into the frame; hide() wiping the ticker log; an ingest after a hide
    // being lost.
    const events: EventPayload[] = [
      { tag: 'BattleStarted', value: { round: 1 } },
      { tag: 'Executed', value: { attacker: 1, skillId: 7, results: [] } },
      roundEnded(1),
    ];
    const k = make(false);
    k.shell.render(vmOf());
    move(k, 'Right');
    k.shell.toggleDanger();
    k.shell.ingest(events);
    const textsBefore = tickerTexts(k.root);
    const cursorBefore = k.shell.cursor;
    expect(textsBefore, 'fixture: three lines').toHaveLength(3);

    k.shell.applyBattleOp({ kind: 'back' });
    expect(tickerTexts(k.root), 'B during playback: the ticker is untouched').toEqual(textsBefore);
    expect(k.shell.cursor, 'B during playback: the cursor is untouched').toEqual(cursorBefore);
    expect(k.shell.dangerOn, 'B during playback: danger is untouched').toBe(true);
    const frozen = k.root.innerHTML;
    k.clock.t = 1_000_000;
    expect(() => k.shell.tick(), 'a tick after a skip does not throw').not.toThrow();
    expect(k.root.innerHTML, 'a tick after a skip leaves the frame as it was').toBe(frozen);

    // Idle: everything has played; B is a no-op.
    const idleSnap = {
      cursor: k.shell.cursor,
      danger: k.shell.dangerOn,
      texts: tickerTexts(k.root),
      html: k.root.innerHTML,
    };
    expect(
      () => k.shell.applyBattleOp({ kind: 'back' }),
      'B while idle does not throw',
    ).not.toThrow();
    expect(k.shell.cursor, 'idle B: cursor').toEqual(idleSnap.cursor);
    expect(k.shell.dangerOn, 'idle B: danger').toBe(idleSnap.danger);
    expect(tickerTexts(k.root), 'idle B: ticker').toEqual(idleSnap.texts);
    expect(k.root.innerHTML, 'idle B: the frame').toBe(idleSnap.html);

    const fresh = make(false);
    fresh.shell.render(vmOf());
    const freshHtml = fresh.root.innerHTML;
    const freshCursor = fresh.shell.cursor;
    fresh.shell.applyBattleOp({ kind: 'back' });
    expect(fresh.shell.cursor, 'B on a fresh shell: cursor').toEqual(freshCursor);
    expect(fresh.shell.dangerOn, 'B on a fresh shell: danger').toBe(false);
    expect(fresh.root.innerHTML, 'B on a fresh shell: the frame').toBe(freshHtml);
    expect(() => fresh.shell.tick(), 'tick with nothing queued').not.toThrow();

    // hide() drains the queue and keeps the log.
    const h = make(false);
    h.shell.render(vmOf());
    h.shell.ingest(events);
    h.shell.hide();
    expect(h.shell.visible, 'hidden').toBe(false);
    expect(tickerTexts(h.root), 'the ticker persists through hide()').toHaveLength(3);
    h.clock.t = 1_000_000;
    expect(() => h.shell.tick(), 'tick after hide does not throw').not.toThrow();
    h.shell.show();
    expect(tickerTexts(h.root), 'and through show()').toHaveLength(3);
    h.shell.ingest([roundEnded(2)]);
    expect(tickerTexts(h.root), 'a later ingest appends').toHaveLength(4);
  });

  it('BT10-5-SHELL-REDUCED: the root wears tactics--reduced exactly when reduceMotion() is true at render time (read live, never cached), and ingest still fills the ticker in both states', () => {
    // WRONG IMPL KILLED: the flag read once in the constructor (a player who turns reduced motion
    // on mid-battle keeps the slides); the class left on after the preference is cleared; the
    // class on a shell whose reduceMotion() is false; ingest skipping the ticker when reduced.
    const k = make(false);
    k.shell.render(vmOf());
    expect(k.root.classList.contains('tactics--reduced'), 'off while the preference is off').toBe(
      false,
    );
    k.motion.reduce = true;
    k.shell.render(vmOf());
    expect(
      k.root.classList.contains('tactics--reduced'),
      'on after the preference flips and a render',
    ).toBe(true);
    k.shell.ingest([roundEnded(1)]);
    expect(tickerTexts(k.root), 'reduced ingest: the ticker line is there at once').toEqual([
      en('tactics.ticker.roundEnded', { round: 1 }),
    ]);
    k.motion.reduce = false;
    k.shell.render(vmOf());
    expect(
      k.root.classList.contains('tactics--reduced'),
      'off again after the preference clears',
    ).toBe(false);
    k.shell.ingest([roundEnded(2)]);
    expect(tickerTexts(k.root), 'non-reduced ingest: the next line too').toEqual([
      en('tactics.ticker.roundEnded', { round: 1 }),
      en('tactics.ticker.roundEnded', { round: 2 }),
    ]);

    const born = make(true);
    born.shell.render(vmOf());
    expect(
      born.root.classList.contains('tactics--reduced'),
      'a shell built under reduced motion',
    ).toBe(true);
  });

  it("BT10-5-SHELL-BANNER: the turn banner is shown (with the catalog text) for the current unit only when it is not READY and not AI — an own live turn or a human opponent's — and hidden for a READY unit, a wild AI unit, a KO'd unit or no current unit", () => {
    // WRONG IMPL KILLED: a banner on a READY turn or on a wild turn (the spec forbids both); a
    // banner reserved for own units (the human opponent's turn also gets one); the banner never
    // shown; a stale banner left after the turn moves on; the text hard-coded instead of
    // tactics.banner.turn; a banner for a turn index that names nobody.
    const bannerShown = (root: HTMLElement): boolean => {
      const el = root.querySelector<HTMLElement>('.tactics-banner');
      return (
        el !== null &&
        !el.hidden &&
        !el.hasAttribute('hidden') &&
        el.style.display !== 'none' &&
        (el.textContent ?? '') !== ''
      );
    };
    const bannerText = (root: HTMLElement): string => q(root, '.tactics-banner').textContent ?? '';
    const acceptable = (id: number, speciesName: string): string[] => [
      en('tactics.banner.turn', { unit: `unit#${id}` }),
      en('tactics.banner.turn', { unit: speciesName }),
    ];

    const k = make();
    k.shell.render(vmOf({ turnIdx: 0, activeUnitId: 1 }));
    expect(bannerShown(k.root), 'own, not READY: shown').toBe(true);
    expect(acceptable(1, 'Sprigg'), `banner text "${bannerText(k.root)}"`).toContain(
      bannerText(k.root),
    );

    // bt-11 (named intentional change): a READY row is a `readyPlans` entry (was `readyUnitIds`).
    k.shell.render(vmOf({ turnIdx: 0, readyPlans: readyOf([[1, ['EndTurn']]]) }));
    expect(bannerShown(k.root), 'own, READY: hidden').toBe(false);

    k.shell.render(vmOf({ turnIdx: 1, activeUnitId: 3 }));
    expect(bannerShown(k.root), 'wild AI unit (unit 3): hidden').toBe(false);

    k.shell.render(vmOf({ turnIdx: 2, activeUnitId: 2 }));
    expect(bannerShown(k.root), 'the next own unit, not READY: shown again (no stale hide)').toBe(
      true,
    );
    expect(acceptable(2, 'Cindertail'), `banner text "${bannerText(k.root)}"`).toContain(
      bannerText(k.root),
    );

    const humanFoe = UNITS.map((u) => (u.unitId === 3 ? { ...u, ai: false } : u));
    k.shell.render(vmOf({ units: humanFoe, turnIdx: 1, activeUnitId: 3 }));
    expect(bannerShown(k.root), 'a human opponent, not READY: shown').toBe(true);
    k.shell.render(
      vmOf({
        units: humanFoe,
        turnIdx: 1,
        activeUnitId: 3,
        readyPlans: readyOf([[3, ['EndTurn']]]),
      }),
    );
    expect(bannerShown(k.root), 'a human opponent, READY: hidden').toBe(false);

    k.shell.render(vmOf({ turnIdx: -1 }));
    expect(bannerShown(k.root), 'no current unit (turnIdx -1): hidden').toBe(false);
    k.shell.render(vmOf({ turnIdx: 9 }));
    expect(bannerShown(k.root), 'turnIdx past the order: hidden').toBe(false);
    k.shell.render(vmOf({ initiative: [5, 1, 2], turnIdx: 0 }));
    expect(bannerShown(k.root), "the current unit is KO'd: hidden").toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// ROUND 2 — playback wiring, per-battle state, reselection, atomic ingest, pointer memory
// ---------------------------------------------------------------------------------------------

const PLAYING = 'tactics-battle--playing';
const isPlaying = (root: HTMLElement): boolean => root.classList.contains(PLAYING);
const executed = (): EventPayload => ({
  tag: 'Executed',
  value: { attacker: 1, skillId: 7, results: [] },
});

describe('TacticsBattle: playback wiring (BT10.5, round 2)', () => {
  it('BT10-5-SHELL-PLAYING: the root wears tactics-battle--playing exactly while a beat is in flight — set by ingest, cleared by the tick that ends it, by B and by hide() — and reduced motion plays instantly (read on every ingest)', () => {
    // WRONG IMPL KILLED (ROUND 2, R5): a Playback that nothing observable follows (the class never
    // set, so a B skip or a hide() could not be told from a no-op); a class that outlives its beat
    // (399 ms is still playing, 400 is not); B that leaves the queue running; hide() that leaves
    // it running; reduced motion that still plays a 400 ms beat; the reduceMotion flag cached at
    // construction (the flip below must change the next ingest).
    const k = make(false);
    k.shell.render(vmOf());
    expect(isPlaying(k.root), 'idle before any event').toBe(false);

    k.shell.ingest([executed()]);
    expect(isPlaying(k.root), 'a 400 ms action beat is playing right after ingest').toBe(true);
    k.clock.t = 399;
    k.shell.tick();
    expect(isPlaying(k.root), 'still playing at +399').toBe(true);
    k.clock.t = 400;
    k.shell.tick();
    expect(isPlaying(k.root), 'done at +400').toBe(false);

    k.clock.t = 1000;
    k.shell.ingest([executed()]);
    expect(isPlaying(k.root), 'a second beat plays').toBe(true);
    k.shell.applyBattleOp({ kind: 'back' });
    expect(isPlaying(k.root), 'B mid-beat clears it at once').toBe(false);
    k.clock.t = 100_000;
    k.shell.tick();
    expect(isPlaying(k.root), 'and a following tick leaves it clear').toBe(false);

    k.shell.ingest([executed()]);
    expect(isPlaying(k.root), 'a third beat plays').toBe(true);
    k.shell.hide();
    expect(isPlaying(k.root), 'hide() mid-beat clears it').toBe(false);
    k.shell.show();
    expect(isPlaying(k.root), 'and show() does not resurrect it').toBe(false);
    k.clock.t = 200_000;
    k.shell.tick();
    expect(isPlaying(k.root), 'nor does a later tick').toBe(false);

    // Reduced motion: every beat is 0 ms, so ONE tick at the same `now` finishes it.
    const r = make(true);
    r.shell.render(vmOf());
    r.shell.ingest([executed()]);
    r.shell.tick();
    expect(isPlaying(r.root), 'reduced: one tick at the same now ends the beat').toBe(false);
    r.motion.reduce = false;
    r.shell.ingest([executed()]);
    expect(
      isPlaying(r.root),
      'reduceMotion() flipped off is read on the next ingest: it plays',
    ).toBe(true);
    r.shell.tick();
    expect(isPlaying(r.root), 'at the same now a 400 ms beat is not done').toBe(true);
    r.clock.t = 400;
    r.shell.tick();
    expect(isPlaying(r.root), 'done at +400').toBe(false);
    r.motion.reduce = true;
    r.shell.ingest([executed()]);
    r.shell.tick();
    expect(isPlaying(r.root), 'flipped back on: instant again').toBe(false);
  });

  it('BT10-5-SHELL-HIDDEN-INGEST: an ingest while the view is hidden (never shown, or after hide) still fills the ticker but starts no playback', () => {
    // WRONG IMPL KILLED (ROUND 2, R5): a hidden view queueing beats nobody sees, then dumping the
    // backlog as a playing state the moment it is shown; ticker lines dropped while hidden (the
    // log must be complete when the player returns).
    const parent = document.createElement('div');
    document.body.appendChild(parent);
    const shell = new TacticsBattle(parent, depsOf());
    const root = q(parent, '.tactics-battle');
    shell.ingest([executed(), roundEnded(1)]);
    expect(tickerTexts(root), 'never shown: the lines are there').toEqual([
      en('tactics.ticker.executed', { unit: 'unit#1', skill: 'skill#7' }),
      en('tactics.ticker.roundEnded', { round: 1 }),
    ]);
    expect(isPlaying(root), 'never shown: no playback').toBe(false);
    shell.show();
    expect(isPlaying(root), 'showing does not start the backlog').toBe(false);

    const k = make(false);
    k.shell.render(vmOf());
    k.shell.hide();
    k.shell.ingest([executed()]);
    expect(tickerTexts(k.root), 'after hide: the line is there').toHaveLength(1);
    expect(isPlaying(k.root), 'after hide: no playback').toBe(false);
    k.shell.show();
    expect(isPlaying(k.root), 'after show: still none').toBe(false);
    k.shell.ingest([executed()]);
    expect(isPlaying(k.root), 'a visible ingest plays again').toBe(true);
  });

  it('BT10-5-SHELL-INGEST-ATOMIC: an ingest holding an event the client cannot render throws and commits NOTHING — no ticker line, no playback — whichever position the bad event holds', () => {
    // WRONG IMPL KILLED (ROUND 2, R8): lines pushed one by one until the forged event throws (the
    // log keeps the first half of a batch and the playback never hears of it); the beats queued
    // before the throw; a failed ingest that poisons the next valid one.
    const forged = { tag: 'FutureThing', value: {} } as unknown as EventPayload;
    const fresh = make(false);
    fresh.shell.render(vmOf());
    expect(() => fresh.shell.ingest([executed(), forged]), 'bad event last').toThrow();
    expect(tickerTexts(fresh.root), 'nothing committed to the ticker').toEqual([]);
    expect(isPlaying(fresh.root), 'nothing queued for playback').toBe(false);

    const k = make(false);
    k.shell.render(vmOf());
    k.shell.ingest([roundEnded(1)]);
    k.clock.t = 100_000;
    k.shell.tick();
    const base = tickerTexts(k.root);
    expect(base, 'fixture: one committed line').toHaveLength(1);
    expect(isPlaying(k.root), 'fixture: idle').toBe(false);

    expect(() => k.shell.ingest([forged, executed()]), 'bad event first').toThrow();
    expect(tickerTexts(k.root), 'bad first: ticker untouched').toEqual(base);
    expect(isPlaying(k.root), 'bad first: no playback').toBe(false);
    expect(
      () => k.shell.ingest([executed(), roundEnded(2), forged, executed()]),
      'bad in the middle',
    ).toThrow();
    expect(tickerTexts(k.root), 'bad in the middle: ticker untouched').toEqual(base);
    expect(isPlaying(k.root), 'bad in the middle: no playback').toBe(false);

    k.shell.ingest([roundEnded(3)]);
    expect(tickerTexts(k.root), 'a valid ingest afterwards still works').toEqual([
      ...base,
      en('tactics.ticker.roundEnded', { round: 3 }),
    ]);
  });
});

describe('TacticsBattle: per-battle state and selection (BT10.6, round 2)', () => {
  it('BT10-6-SHELL-NEW-BATTLE: rendering a different battleId resets the cursor memory, the selection, the ticker, the danger toggle and the playback, so a reused unit id starts on its NEW tile', () => {
    // WRONG IMPL KILLED (ROUND 2, R6): the shell outliving a battle with its old state — unit 1's
    // remembered (3,1) from battle 1 applied to a different unit 1 in battle 2 (the cursor lands
    // on another monster's tile or off the new board); the stale selection (unit 2) kept; last
    // battle's log still in the ticker; danger left on; a playback still running.
    const k = make(false);
    k.shell.render(vmOf({ battleId: 1n }));
    move(k, 'Right');
    move(k, 'Right');
    expect(k.shell.cursor, 'fixture: unit 1 remembered (3,1)').toEqual({ x: 3, y: 1 });
    k.shell.cycleUnit(1);
    move(k, 'Right');
    expect(k.shell.selectedUnitId, 'fixture: unit 2 selected').toBe(2);
    expect(k.shell.cursor, 'fixture: unit 2 remembered (4,2)').toEqual({ x: 4, y: 2 });
    k.shell.toggleDanger();
    k.shell.ingest([executed(), roundEnded(1)]);
    expect(tickerTexts(k.root), 'fixture: two lines').toHaveLength(2);
    expect(isPlaying(k.root), 'fixture: playing').toBe(true);

    const second: readonly TacticalUnit[] = [
      unit({ unitId: 1, x: 0, y: 3, speciesName: 'Newleaf' }),
      unit({ unitId: 2, x: 5, y: 4 }),
      unit({ unitId: 7, x: 6, y: 0 }),
      foe({ unitId: 8, x: 4, y: 4 }),
    ];
    // bt-11 (named intentional change): battle 2's danger list comes from the rules port.
    k.fake.script.danger = [[{ x: 2, y: 2 }]];
    k.shell.render(
      vmOf({
        battleId: 2n,
        units: second,
        initiative: [1, 8, 7, 2],
        nextInitiative: [],
        activeUnitId: 1,
      }),
    );
    expect(k.shell.selectedUnitId, 'the first own Active of the NEW battle (not the stale 2)').toBe(
      1,
    );
    expect(k.shell.cursor, "unit 1's tile in battle 2, not the remembered (3,1)").toEqual({
      x: 0,
      y: 3,
    });
    expect(cursorTiles(k.root), 'painted there').toEqual(['0,3']);
    expect(tickerTexts(k.root), 'the ticker is cleared').toEqual([]);
    expect(k.shell.dangerOn, 'danger is off').toBe(false);
    expect(k.root.querySelectorAll('.tactics-tile--danger'), 'and not painted').toHaveLength(0);
    expect(isPlaying(k.root), 'the playback is drained').toBe(false);

    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'cycle -> unit 2').toBe(2);
    expect(k.shell.cursor, "unit 2's NEW tile, not its battle-1 memory (4,2)").toEqual({
      x: 5,
      y: 4,
    });
    k.shell.cycleUnit(1);
    expect(k.shell.cursor, 'unit 7').toEqual({ x: 6, y: 0 });
    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'wrapped to unit 1').toBe(1);
    expect(k.shell.cursor, 'unit 1 still on its battle-2 tile').toEqual({ x: 0, y: 3 });

    // The new battle's own log and memory work from there.
    k.shell.ingest([roundEnded(5)]);
    expect(tickerTexts(k.root), 'battle 2 logs from zero').toEqual([
      en('tactics.ticker.roundEnded', { round: 5 }),
    ]);
    k.shell.render(
      vmOf({ battleId: 2n, units: second, initiative: [1, 8, 7, 2], nextInitiative: [] }),
    );
    expect(tickerTexts(k.root), 'the SAME battleId again keeps the log').toHaveLength(1);
  });

  it("BT10-6-SHELL-RESELECT-KO: when the selected unit is KO'd the next render reselects the first own Active unit with its remembered (else current) tile, and with no own Active unit left the selection is null without a throw", () => {
    // WRONG IMPL KILLED (ROUND 2, R7): a selection that dies silently (selectedUnitId null and the
    // cursor parked on a corpse while a live own unit waits); the reselected unit's cursor not
    // restored from memory; a throw when the last own unit falls.
    const trio: readonly TacticalUnit[] = [
      unit({ unitId: 1, x: 1, y: 1 }),
      unit({ unitId: 2, x: 3, y: 2 }),
      foe({ unitId: 3, x: 5, y: 1 }),
    ];
    const withKo = (ids: readonly number[]): TacticalUnit[] =>
      trio.map((u) => (ids.includes(u.unitId) ? { ...u, state: 'Fainted' as const, curHp: 0 } : u));
    const base = { initiative: [1, 3, 2], nextInitiative: [] };

    const a = make();
    a.shell.render(vmOf({ ...base, units: trio }));
    expect(a.shell.selectedUnitId, 'fixture: unit 1 selected').toBe(1);
    a.shell.render(vmOf({ ...base, units: withKo([1]) }));
    expect(a.shell.selectedUnitId, "unit 1 KO'd: unit 2 is selected").toBe(2);
    expect(a.shell.cursor, "no memory: unit 2's current tile").toEqual({ x: 3, y: 2 });
    expect(cursorTiles(a.root), 'painted on unit 2').toEqual(['3,2']);
    a.shell.render(vmOf({ ...base, units: withKo([1]) }));
    expect(a.shell.selectedUnitId, 'and it stays selected on later renders').toBe(2);

    const b = make();
    b.shell.render(vmOf({ ...base, units: trio }));
    b.shell.cycleUnit(1);
    move(b, 'Right');
    expect(b.shell.cursor, 'fixture: unit 2 remembered (4,2)').toEqual({ x: 4, y: 2 });
    b.shell.cycleUnit(-1);
    expect(b.shell.selectedUnitId, 'fixture: back on unit 1').toBe(1);
    b.shell.render(vmOf({ ...base, units: withKo([1]) }));
    expect(b.shell.selectedUnitId, "unit 1 KO'd: unit 2").toBe(2);
    expect(b.shell.cursor, "unit 2's REMEMBERED tile").toEqual({ x: 4, y: 2 });

    const c = make();
    c.shell.render(vmOf({ ...base, units: trio }));
    expect(
      () => c.shell.render(vmOf({ ...base, units: withKo([1, 2]) })),
      'last own unit falls',
    ).not.toThrow();
    expect(c.shell.selectedUnitId, 'no own Active unit left: nothing selected').toBeNull();
    expect(() => c.shell.cycleUnit(1), 'cycling with nobody does not throw').not.toThrow();
    expect(() => move(c, 'Right'), 'moving the cursor with nobody does not throw').not.toThrow();
    expect(c.shell.selectedUnitId, 'still nothing selected').toBeNull();
  });

  it("BT10-6-POINTER-MEMORY: a pointer click writes the selected unit's cursor memory, so cycling away and back returns to the clicked tile", () => {
    // WRONG IMPL KILLED (ROUND 2, R9): a click that moves the cursor but not the memory (cycling
    // to another unit and back snaps to the old D-pad tile): mouse and D-pad must be one path.
    const k = make();
    k.shell.render(vmOf());
    expect(k.shell.selectedUnitId, 'fixture: unit 1 selected').toBe(1);
    click(q(k.root, '.tactics-tile[data-x="4"][data-y="2"]'));
    expect(k.shell.cursor, 'the click moved the cursor').toEqual({ x: 4, y: 2 });
    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'cycled to unit 2').toBe(2);
    expect(k.shell.cursor, 'unit 2 has no memory: its own tile (3,2)').toEqual({ x: 3, y: 2 });
    k.shell.cycleUnit(-1);
    expect(k.shell.selectedUnitId, 'back on unit 1').toBe(1);
    expect(k.shell.cursor, 'unit 1 remembered the CLICKED tile').toEqual({ x: 4, y: 2 });
    expect(cursorTiles(k.root)).toEqual(['4,2']);
  });
});

// =============================================================================================
// bt-11 round 3 — the command menu, the live draft, the pre-queue, the controller map
// =============================================================================================

const KINDS = ['wild', 'pvp'] as const;
type Kind = (typeof KINDS)[number];

/** A held bait (`vm.baits`, bt-12 builds it): item 43, two held. */
const BAIT: BaitOption = { itemId: 43, name: 'Lure Berry', count: 2, bonus: 150 };
/** The live unit's row budget (ap 5: back live after a halt) — never the fake's fresh one (ap 7). */
const LIVE_BUDGET: TurnBudget = { ap: 5, strides_used: 0, attacks: 0, last: null };
/** An off-turn own unit's row budget. */
const IDLE_BUDGET: TurnBudget = { ap: 0, strides_used: 0, attacks: 0, last: null };

/** 1 own (1,1) live (ap 5), 2 own (3,2) off-turn (ap 0), 3 foe (5,1), 4 foe (5,3): wild AI units in
 *  PvE, the opponent's units in PvP. */
function tacUnits(kind: Kind): TacticalUnit[] {
  const ai = kind === 'wild';
  return [
    unit({ unitId: 1, x: 1, y: 1, ap: 5, speciesName: 'Sprigg' }),
    unit({ unitId: 2, x: 3, y: 2, ap: 0, speciesName: 'Cindertail' }),
    foe({ unitId: 3, x: 5, y: 1, ai, speciesName: 'Mossback' }),
    foe({ unitId: 4, x: 5, y: 3, ai, speciesName: 'Flameling' }),
  ];
}

/** Unit 1's live turn (activeUnitId 1, turnIdx 0) unless overridden; the board rows derived. */
function tacVm(kind: Kind, o: Partial<TacticsBattleVM> = {}): TacticsBattleVM {
  return vmOf({
    kind,
    units: o.units ?? tacUnits(kind),
    initiative: [1, 3, 2, 4],
    nextInitiative: [1, 3, 2, 4],
    activeUnitId: 1,
    baits: [BAIT],
    ...o,
  });
}

const W_MOVE_2_1: QueuedAction = { tag: 'Move', value: { x: 2, y: 1, strides: 1 } };
const W_MOVE_3_1: QueuedAction = { tag: 'Move', value: { x: 3, y: 1, strides: 2 } };
const W_SKILL_12_ON_3: QueuedAction = {
  tag: 'Skill',
  value: { skillId: 12, target: { tag: 'Unit', value: 3 } },
};
const W_END: QueuedAction = { tag: 'EndTurn' };

// Ops: a NEW token object per press (the adapter's contract).
const press = (k: Kit, op: BattleOp): void => {
  k.shell.applyBattleOp(op);
};
const pressA = (k: Kit): void => press(k, { kind: 'activate' });
const pressB = (k: Kit): void => press(k, { kind: 'back' });
const pressStart = (k: Kit): void => press(k, { kind: 'start' });
const pressX = (k: Kit): void => press(k, { kind: 'danger' });
const pressCycle = (k: Kit, dir: -1 | 1): void => press(k, { kind: 'cycle', dir });

const menuOf = (root: HTMLElement): HTMLElement | null =>
  root.querySelector<HTMLElement>('.tactics-menu');
const menuRowEls = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('.tactics-menu .tactics-menu-row'),
];
const rowIds = (root: HTMLElement): string[] =>
  menuRowEls(root).map((r) => r.getAttribute('data-row') ?? '');
const menuRow = (root: HTMLElement, id: string): HTMLElement =>
  q(root, `.tactics-menu .tactics-menu-row[data-row="${id}"]`);
const selectedRowId = (root: HTMLElement): string | null =>
  root
    .querySelector('.tactics-menu .tactics-menu-row[aria-selected="true"]')
    ?.getAttribute('data-row') ?? null;
/** A row's label: its text without the reason span. */
function rowLabel(row: HTMLElement): string {
  const copy = row.cloneNode(true) as HTMLElement;
  for (const r of copy.querySelectorAll('.tactics-reason')) r.remove();
  return (copy.textContent ?? '').trim();
}
const rowReason = (row: HTMLElement): string | null =>
  row.querySelector('.tactics-reason')?.textContent?.trim() ?? null;
const stripChips = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('.tactics-strip .tactics-chip'),
];
const stripActions = (root: HTMLElement): string[] =>
  stripChips(root).map((ch) => ch.getAttribute('data-action') ?? '');
const ghosts = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('.tactics-ghost'),
];
const tileAt = (root: HTMLElement, t: Cell): HTMLElement =>
  q(root, `.tactics-tile[data-x="${t.x}"][data-y="${t.y}"]`);
const tileHas = (root: HTMLElement, t: Cell, cls: string): boolean =>
  tileAt(root, t).classList.contains(cls);
/** An inline style value read either way (a typed accessor or the kebab-case property). */
function css(el: HTMLElement, camel: string, kebab: string): string {
  const direct = (el.style as unknown as Record<string, unknown>)[camel];
  if (typeof direct === 'string' && direct !== '') return direct;
  return el.style.getPropertyValue(kebab);
}
const gridCell = (el: HTMLElement): [string, string] => [
  css(el, 'gridColumn', 'grid-column'),
  css(el, 'gridRow', 'grid-row'),
];
/** True when `el` carries `text` as its aria-label, its title or its whole text. */
const named = (el: Element, text: string): boolean =>
  el.getAttribute('aria-label') === text ||
  el.getAttribute('title') === text ||
  (el.textContent ?? '').trim() === text;

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** D-pad the (tile or aim) cursor onto `to`, one step at a time. */
function cursorTo(k: Kit, to: Cell): void {
  for (let i = 0; i < 24; i += 1) {
    const at = k.shell.cursor;
    if (at === null) throw new Error('cursorTo: the cursor is null');
    if (at.x === to.x && at.y === to.y) return;
    let dir: 'Up' | 'Down' | 'Left' | 'Right' = 'Up';
    if (at.x < to.x) dir = 'Right';
    else if (at.x > to.x) dir = 'Left';
    else if (at.y < to.y) dir = 'Down';
    move(k, dir);
  }
  throw new Error(`cursorTo: never reached ${to.x},${to.y} (at ${JSON.stringify(k.shell.cursor)})`);
}

/** Cursor onto the unit's (live) tile and A: the command menu must open. */
function openMenuAt(k: Kit, tile: Cell, label: string): void {
  cursorTo(k, tile);
  pressA(k);
  expect(
    menuOf(k.root),
    `${label}: A on the own unit at (${tile.x},${tile.y}) opens the menu`,
  ).not.toBeNull();
}

/** Walk the open menu down to the row `id` (wrapping). */
function menuTo(k: Kit, id: string): void {
  for (let i = 0; i < 12; i += 1) {
    if (selectedRowId(k.root) === id) return;
    move(k, 'Down');
  }
  throw new Error(`menuTo: no row ${id} reached (rows: ${rowIds(k.root).join(', ')})`);
}
/** Walk to the row `id` and press A on it. */
function choose(k: Kit, id: string): void {
  menuTo(k, id);
  pressA(k);
}
/** Open unit 1's menu, Move, confirm the tile `to`: a Move chip. */
function draftMove(k: Kit, from: Cell, to: Cell, label: string): void {
  openMenuAt(k, from, label);
  menuTo(k, 'move');
  pressA(k);
  cursorTo(k, to);
  pressA(k);
}

const callsSince = (k: Kit, mark: number, name: string): Call[] =>
  k.fake.calls.slice(mark).filter((x) => x.name === name);

// --- bt-11 round 4: the strip's chips, the forecast panel, the Projected wrapper ---------------

/** U+007E TILDE (the Projected prefix) and U+2014 EM DASH (a hidden number), by code point. */
const TILDE = String.fromCharCode(0x7e);
const EM_DASH = String.fromCharCode(0x2014);

/** Every recorded call of `name` (the whole kit, not since a mark). */
const callsOf = (calls: readonly Call[], name: string): Call[] =>
  calls.filter((x) => x.name === name);

/** A row of a rules board by id. */
function boardRow(b: RulesBoard, id: number): UnitRow {
  const r = b.units.find((u) => u.id === id);
  if (r === undefined) throw new Error(`no unit ${id} on the board`);
  return r;
}
const tileOf = (b: unknown, id: number): string => canon(boardRow(b as RulesBoard, id).pos);

/** One forecast, every printed number a role-distinct prime; d0..d2, applied and the HPs are other
 *  primes the panel must never print. */
interface FcSpec {
  readonly hit: number;
  readonly min: number;
  readonly max: number;
  readonly minAfter: number;
  readonly maxAfter: number;
  readonly eff?: RuleEffectiveness;
  readonly type?: readonly [number, number];
  readonly stab?: boolean;
  readonly flank?: boolean;
  readonly guard?: boolean;
  readonly killsMin?: boolean;
  readonly killsMax?: boolean;
  readonly firstStand?: boolean;
  readonly status?: RuleStatusKind | null;
  readonly miss?: boolean;
}
function fcTrace(
  hit: boolean,
  d3: number,
  hpAfter: number,
  eff: RuleEffectiveness | null,
): PipelineTrace {
  return {
    hit,
    d0: hit ? 151 : 0,
    d1: hit ? 157 : 0,
    d2: hit ? 163 : 0,
    d3: hit ? d3 : 0,
    effectiveness: eff,
    applied: hit ? 167 : 0,
    hp_after: hpAfter,
    stood_ground: false,
  };
}
function fc(s: FcSpec): ForecastOut {
  const hit = s.miss !== true;
  const eff: RuleEffectiveness | null = hit ? (s.eff ?? 'Neutral') : null;
  return {
    hit_pct: s.hit,
    stab: s.stab ?? false,
    flank: s.flank ?? false,
    guard: s.guard ?? false,
    effectiveness: eff,
    min: fcTrace(hit, s.min, s.minAfter, eff),
    max: fcTrace(hit, s.max, s.maxAfter, eff),
    kills_min: s.killsMin ?? false,
    kills_max: s.killsMax ?? false,
    first_stand_saves: s.firstStand ?? false,
    status: s.status ?? null,
    status_blocked: false,
    flank_factor: [7, 5],
    guard_factor: [11, 13],
    type_factor: s.type ?? [1, 1],
  };
}
/** Target 3: hit 59, d3 37..41, an unusual type factor 3/2, STAB, flank 7/5, Guard 11/13, Poison. */
const SPEC_T3: FcSpec = {
  hit: 59,
  min: 37,
  max: 41,
  minAfter: 29,
  maxAfter: 17,
  eff: 'SuperEffective',
  type: [3, 2],
  stab: true,
  flank: true,
  guard: true,
  status: 'Poison',
};
const T3 = fc(SPEC_T3);
/** Target 4: hit 47, d3 101..103, Neutral, only the max roll kills (a hollow skull). */
const T4 = fc({ hit: 47, min: 101, max: 103, minAfter: 107, maxAfter: 109, killsMax: true });
/** Target 1 (a wild's attack in a projection): its min roll leaves unit 1 at 2 HP. */
const T1 = fc({ hit: 131, min: 137, max: 139, minAfter: 2, maxAfter: 1 });
/** The hidden / unprinted numbers of T3 (they must never reach a hidden line or any line). */
const T3_UNPRINTED = ['29', '17', '151', '157', '163', '167'];

/** recruitOdds answers whose line items do NOT sum to the percent (the panel prints the rules'
 *  fields, never a TypeScript sum): unit 3 with no bait / with the bonus-150 bait, unit 4 with it.
 *  The base is 13 (not the design's 8), so a base literal is caught. */
const R3_0: RecruitOdds = { pct: 37, base: 13, bait: 0, weakened: 23 };
const R3_150: RecruitOdds = { pct: 67, base: 13, bait: 19, weakened: 29 };
const R4_150: RecruitOdds = { pct: 31, base: 13, bait: 19, weakened: 11 };

/** T3's panel lines on unit 3: [data-line, text without the tilde]. */
const t3Lines = (): string[][] => [
  ['vs', en('tactics.forecast.vs', { unit: 'unit#3' })],
  ['hit', en('tactics.forecast.hit', { pct: 59 })],
  ['damage', en('tactics.forecast.damage', { min: 37, max: 41 })],
  ['type', en('tactics.forecast.typeOver', { num: 3, den: 2 })],
  ['stab', en('tactics.forecast.stab')],
  ['flank', en('tactics.forecast.flank', { num: 7, den: 5 })],
  ['guard', en('tactics.forecast.guard', { num: 11, den: 13 })],
  ['status', en('tactics.forecast.status', { status: en('tactics.status.poison') })],
];
/** T4's panel lines on unit 4 (the skull line holds no text). */
const t4Lines = (): string[][] => [
  ['vs', en('tactics.forecast.vs', { unit: 'unit#4' })],
  ['hit', en('tactics.forecast.hit', { pct: 47 })],
  ['damage', en('tactics.forecast.damage', { min: 101, max: 103 })],
  ['skull', ''],
];

const panelOf = (root: HTMLElement): HTMLElement | null =>
  root.querySelector<HTMLElement>('.tactics-dock .tactics-forecast');
const thePanel = (root: HTMLElement): HTMLElement => q(root, '.tactics-dock .tactics-forecast');
const linesOf = (panel: Element): HTMLElement[] => [
  ...panel.querySelectorAll<HTMLElement>('.tactics-forecast-line'),
];
const lineIds = (panel: Element): string[] =>
  linesOf(panel).map((l) => l.getAttribute('data-line') ?? '');
/** A line's text with its tilde node removed. */
function lineText(line: Element): string {
  const copy = line.cloneNode(true) as Element;
  for (const t of copy.querySelectorAll('.tactics-tilde')) t.remove();
  return (copy.textContent ?? '').trim();
}
const lineEntries = (panel: Element): string[][] =>
  linesOf(panel).map((l) => [l.getAttribute('data-line') ?? '', lineText(l)]);
const lineOf = (panel: Element, id: string): HTMLElement =>
  q(panel, `.tactics-forecast-line[data-line="${id}"]`);

/** The Projected wrapper's children, by role, in order. */
const WRAP_PARTS = [
  'tactics-projected-label',
  'tactics-forecast',
  'tactics-projected-assumes',
  'tactics-projected-enemies',
];
const wrapParts = (wrap: Element): string[] =>
  [...wrap.children].map((ch) => WRAP_PARTS.find((p) => ch.classList.contains(p)) ?? ch.className);
const textOf = (root: ParentNode, selector: string): string | null =>
  root.querySelector(selector)?.textContent?.trim() ?? null;

/** A strip chip's children, by role, in order. */
const CHIP_PARTS = ['tactics-chip-label', 'tactics-pips', 'tactics-badge', 'tactics-chip-note'];
const chipParts = (chip: Element): string[] =>
  [...chip.children].map((ch) => CHIP_PARTS.find((p) => ch.classList.contains(p)) ?? ch.className);
const BADGES = ['firm', 'provisional', 'stale'] as const;
type BadgeWord = (typeof BADGES)[number];
/** The badge states a chip's badge element wears. */
const badgeStates = (chip: Element): string[] => {
  const badge = chip.querySelector('.tactics-badge');
  return badge === null
    ? []
    : BADGES.filter((b) => badge.classList.contains(`tactics-badge--${b}`));
};

/** Pins one strip chip (R6.6 + C5): label, pips (absent for a null / 0 cost), badge, note. */
function expectChip(
  chip: HTMLElement | undefined,
  want: {
    readonly label: string;
    readonly cost: number | null;
    readonly badge: BadgeWord;
    readonly note?: string;
  },
  label: string,
): void {
  expect(chip, `${label}: the chip is painted`).toBeDefined();
  const el = chip as HTMLElement;
  const costed = want.cost !== null && want.cost > 0;
  expect(
    chipParts(el),
    `${label}: label, ${costed ? 'pips, ' : 'no pips (a null / 0 cost), '}badge${want.note === undefined ? '' : ', note'}`,
  ).toEqual([
    'tactics-chip-label',
    ...(costed ? ['tactics-pips'] : []),
    'tactics-badge',
    ...(want.note === undefined ? [] : ['tactics-chip-note']),
  ]);
  expect(textOf(el, '.tactics-chip-label'), `${label}: the label`).toBe(want.label);
  if (costed) {
    const pips = q(el, '.tactics-pips');
    expect(pips.getAttribute('role'), `${label}: the pips are a group`).toBe('group');
    expect(pips.getAttribute('aria-label'), `${label}: labelled chip.cost over the cost`).toBe(
      en('tactics.chip.cost', { ap: want.cost }),
    );
    expect(pips.children.length, `${label}: exactly ${want.cost} pips`).toBe(want.cost);
    expect(
      pips.querySelectorAll('.tactics-pip.tactics-pip--full').length,
      `${label}: every pip full`,
    ).toBe(want.cost);
  }
  expect(badgeStates(el), `${label}: the badge is ${want.badge} (and nothing else)`).toEqual([
    want.badge,
  ]);
  const badge = q(el, '.tactics-badge');
  const word = en(`tactics.badge.${want.badge}`);
  expect(badge.getAttribute('role'), `${label}: the badge is an img`).toBe('img');
  expect(
    [badge.getAttribute('title'), badge.getAttribute('aria-label')],
    `${label}: title AND aria-label are badge.${want.badge}`,
  ).toEqual([word, word]);
  expect((badge.textContent ?? '').trim(), `${label}: the badge holds no text`).toBe('');
  if (want.note === undefined) {
    expect((el.textContent ?? '').trim(), `${label}: the chip reads its label alone`).toBe(
      want.label,
    );
  } else {
    expect(textOf(el, '.tactics-chip-note'), `${label}: the note`).toBe(want.note);
  }
}

/** Names the panel prints that carry digits of their own (unit#3, ...), removed before a digit scan. */
const NAMES_WITH_DIGITS = ['unit#1', 'unit#2', 'unit#3', 'unit#4'];
/** Every digit run of every text node under `el`, the names removed first. */
function digitRuns(el: Element): string[] {
  const out: string[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === Node.TEXT_NODE) {
      let t = n.textContent ?? '';
      for (const name of NAMES_WITH_DIGITS) t = t.split(name).join(' ');
      out.push(...(t.match(/\d+/g) ?? []));
      return;
    }
    for (const ch of n.childNodes) walk(ch);
  };
  walk(el);
  return out;
}

/** Open unit `at`'s menu, then Skills, then skill `id`: the skill aim. */
function aimSkill(k: Kit, at: Cell, id: number, label: string): void {
  openMenuAt(k, at, label);
  choose(k, 'skills');
  choose(k, `skill:${id}`);
}

describe('TacticsBattle: the command menu (BT11.1)', () => {
  it('BT11-1-SHELL-MENU: A on the selected own unit opens a labelled, focused listbox of the catalog`s rows — the greyed ones aria-disabled with their reason, the cursor row aria-selected and active — that Down / Up walk (wrapping) and B closes; A on an empty tile or a foe opens nothing; the End row reads Guard exactly when the rules grant it', () => {
    // WRONG IMPL KILLED: a menu with a hard-coded or English label (the catalog's menu.label /
    // menu.* keys); rows painted as divs (no keyboard / AT button semantics) or greyed with the
    // `disabled` attribute (A34: aria-disabled, so a reason stays reachable); a greyed row with no
    // reason text, or the reason {ap} baked to 6 instead of the rules' fresh budget (ap 7 here);
    // aria-activedescendant / aria-selected not following the cursor; no wrap at either end; the
    // D-pad walking the tile cursor while the menu is open; focus left behind (A36: the listbox on
    // open, the title anchor on close); a menu for an empty tile or a foe; Guard hard-coded.
    const k = make();
    k.fake.script.refused.add(canon(['Flee']));
    k.shell.render(tacVm('wild'));
    expect(menuOf(k.root), 'no menu before A').toBeNull();
    openMenuAt(k, c(1, 1), 'unit 1');
    const m = menuOf(k.root) as HTMLElement;
    expect(m.getAttribute('role'), 'a listbox').toBe('listbox');
    expect(m.getAttribute('tabindex'), 'focusable').toBe('0');
    expect(m.getAttribute('aria-label'), 'labelled tactics.menu.label').toBe(
      en('tactics.menu.label'),
    );
    expect(document.activeElement, 'the opened listbox has the focus (A36)').toBe(m);
    expect(rowIds(k.root), 'the live PvE rows, in order').toEqual([
      'move',
      'skills',
      'item',
      'recruit',
      'flee',
      'end',
    ]);
    const rows = menuRowEls(k.root);
    const ids = rows.map((r) => r.id);
    expect(
      ids.every((id) => id !== ''),
      'every row has an id',
    ).toBe(true);
    expect(new Set(ids).size, 'the ids are distinct').toBe(rows.length);
    for (const r of rows) {
      const id = r.getAttribute('data-row');
      expect(r.tagName, `${id}: a button`).toBe('BUTTON');
      expect(r.getAttribute('role'), `${id}: an option`).toBe('option');
      expect(r.hasAttribute('disabled'), `${id}: never the disabled attribute`).toBe(false);
    }
    expect(m.getAttribute('aria-activedescendant'), 'the cursor row is the active one').toBe(
      rows[0]?.id,
    );
    expect(selectedRowId(k.root), 'the cursor starts on Move').toBe('move');
    expect(
      rows.filter((r) => r.getAttribute('aria-selected') === 'true'),
      'exactly one selected row',
    ).toHaveLength(1);
    const LABELS: Readonly<Record<string, string>> = {
      move: 'tactics.menu.move',
      skills: 'tactics.menu.skills',
      item: 'tactics.menu.item',
      recruit: 'tactics.menu.recruit',
      flee: 'tactics.menu.flee',
      end: 'tactics.menu.endTurn',
    };
    for (const [id, key] of Object.entries(LABELS)) {
      expect(rowLabel(menuRow(k.root, id)), `${id}: the catalog label`).toBe(en(key));
    }
    const GREYED: Readonly<Record<string, string>> = {
      item: en('tactics.reason.notAvailable'),
      recruit: en('tactics.reason.recruitFullAp', { ap: FRESH.ap }),
      flee: en('tactics.reason.fleeFullAp', { ap: FRESH.ap }),
    };
    for (const [id, reason] of Object.entries(GREYED)) {
      const r = menuRow(k.root, id);
      expect(r.getAttribute('aria-disabled'), `${id}: greyed`).toBe('true');
      expect(rowReason(r), `${id}: the reason, {ap} from freshBudget()`).toBe(reason);
    }
    for (const id of ['move', 'skills', 'end']) {
      const r = menuRow(k.root, id);
      expect(r.getAttribute('aria-disabled') === 'true', `${id}: enabled`).toBe(false);
      expect(rowReason(r), `${id}: no reason`).toBeNull();
    }
    expect(menuRow(k.root, 'skills').getAttribute('data-sub'), 'Skills opens a sub-list').toBe(
      'true',
    );
    expect(menuRow(k.root, 'end').getAttribute('data-sub') === 'true', 'End acts').toBe(false);

    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down: Skills').toBe('skills');
    expect(menuOf(k.root)?.getAttribute('aria-activedescendant'), 'the active row follows').toBe(
      menuRow(k.root, 'skills').id,
    );
    move(k, 'Up');
    move(k, 'Up');
    expect(selectedRowId(k.root), 'Up past the top wraps to End').toBe('end');
    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down past the bottom wraps to Move').toBe('move');
    expect(k.shell.cursor, 'the tile cursor stayed on the unit').toEqual(c(1, 1));

    pressB(k);
    expect(menuOf(k.root), 'B closes the menu').toBeNull();
    expect(document.activeElement, 'and the focus returns to the title anchor').toBe(
      q(k.root, '[data-testid="battle-title"]'),
    );

    cursorTo(k, c(2, 3));
    pressA(k);
    expect(menuOf(k.root), 'A on an empty tile opens nothing').toBeNull();
    cursorTo(k, c(5, 1));
    pressA(k);
    expect(menuOf(k.root), 'A on a foe opens nothing').toBeNull();

    k.fake.script.guard = true;
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'guard granted');
    expect(rowLabel(menuRow(k.root, 'end')), 'the rules grant Guard: the End row reads Guard').toBe(
      en('tactics.menu.guard'),
    );
    pressB(k);
    k.fake.script.guard = false;
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'no guard');
    expect(rowLabel(menuRow(k.root, 'end')), 'no Guard: End Turn').toBe(en('tactics.menu.endTurn'));
  });

  it('BT11-1-SHELL-TEXT-FROM-CATALOG: painted in French, every text node, aria-label and title in the dock — the menu rows and their reasons, the Skills sub-list, the strip and its chip with its AP pips and its badge, the dock buttons — is a French catalog value, a name from the names dependency, a digit string or a glyph, and none is an English catalog word', () => {
    // WRONG IMPL KILLED: a literal word in the dock (`el('button', 'c', 'Move')`, a hard-coded
    // "Skills" or "Danger") that the strings.test.ts source scan cannot see (built by concatenation
    // or in a helper); a label resolved once at construction (the French boot would read English);
    // a reason or a chip label read from the English catalog. Round 4: the pips' group label or the
    // badge word read from the English catalog, or a literal "AP" / "Firm" written beside them.
    setLocale('fr');
    const FRC = CATALOG_FR as unknown as Record<string, unknown>;
    const k = make();
    k.fake.script.refused.add(canon(['Flee']));
    k.shell.render(tacVm('wild'));
    draftMove(k, c(1, 1), c(2, 1), 'fr');
    expect(stripActions(k.root), 'fixture: a Move chip in the strip').toEqual(['Move']);
    openMenuAt(k, c(1, 1), 'fr');
    const rootTexts = dockTexts(k.root);
    choose(k, 'skills');
    expect(rowIds(k.root), 'fixture: the Skills sub-list').toEqual(['skill:11', 'skill:12']);
    const skillTexts = dockTexts(k.root);

    const allowed = new Set<string>();
    for (const v of Object.values(FRC)) if (typeof v === 'string') allowed.add(v);
    for (const key of ['tactics.reason.recruitFullAp', 'tactics.reason.fleeFullAp']) {
      const fn = FRC[key];
      if (typeof fn === 'function') {
        allowed.add((fn as (p: Record<string, unknown>) => string)({ ap: FRESH.ap }));
      }
    }
    // Round 4: the live Move chip's pips are labelled chip.cost over its prefix cost (5 AP).
    const chipCost = FRC['tactics.chip.cost'];
    const frCost =
      typeof chipCost === 'function'
        ? (chipCost as (p: Record<string, unknown>) => string)({ ap: COSTS[0] })
        : 'tactics.chip.cost is missing from the French catalog';
    allowed.add(frCost);
    for (const id of [1, 2, 3, 4]) allowed.add(`unit#${id}`);
    for (const id of [11, 12]) allowed.add(`skill#${id}`);
    allowed.add(`item#${BAIT.itemId}`);
    allowed.add(BAIT.name);
    const GLYPHS = [0x2713, 0x7e, 0x2717, 0x2014, 0xd7].map((cp) => String.fromCharCode(cp));
    const english = Object.entries(EN)
      .filter(([key, v]) => typeof v === 'string' && v !== FRC[key])
      .map(([, v]) => v as string);

    const texts = [...rootTexts, ...skillTexts];
    expect(texts.length, 'ANTI-VACUITY: the dock painted texts').toBeGreaterThanOrEqual(10);
    for (const t of texts) {
      expect(
        allowed.has(t) || /^\d+$/.test(t) || GLYPHS.includes(t),
        `"${t}" is a French catalog value, a name, digits or a glyph`,
      ).toBe(true);
      expect(english.includes(t), `"${t}" is not an English catalog value`).toBe(false);
    }
    for (const key of [
      'tactics.menu.skills',
      'tactics.reason.notAvailable',
      'tactics.dock.danger',
      'tactics.menu.move',
      // Round 4: the live Move chip is firm (its badge's title / aria-label).
      'tactics.badge.firm',
    ]) {
      expect(rootTexts, `ANTI-VACUITY: the root frame shows fr ${key}`).toContain(FRC[key]);
    }
    expect(rootTexts, 'ANTI-VACUITY: the Move chip`s pips read fr chip.cost {ap: 5}').toContain(
      frCost,
    );
    expect(skillTexts, 'ANTI-VACUITY: the sub-list names skill 12').toContain('skill#12');
  });

  it('BT11-1-SHELL-ROW-THROWS: a render whose rules call throws propagates the error and leaves the previous frame byte for byte (cursor and danger too), the next healthy render paints; a VM whose units disagree with its board rows — an id missing or extra, x, y, HP or state different — throws naming the unit and paints nothing', () => {
    // WRONG IMPL KILLED (REV 5 A30): a paint that writes the DOM as it goes (the turn bar or a unit
    // moved before the overlays throw: a half-painted frame); an error swallowed (a blank or stale
    // frame with no report); a throw that poisons the shell (the next render dead); the units and
    // the rows trusted to agree (a sprite drawn where the rules think nobody stands).
    const k = make();
    k.shell.render(tacVm('wild'));
    move(k, 'Right');
    k.shell.toggleDanger();
    const html = k.root.outerHTML;
    const cursor = k.shell.cursor;
    const moved = tacUnits('wild').map((u) => (u.unitId === 3 ? { ...u, x: 6 } : u));
    const next = tacVm('wild', { units: moved, round: 2, turnIdx: 1 });
    const boom = new Error('fake overlays: refused');
    k.fake.script.overlaysThrow = boom;
    expect(
      thrown(() => k.shell.render(next)),
      'the rules error propagates out of render',
    ).toBe(boom);
    expect(k.root.outerHTML, 'the previous frame, byte for byte').toBe(html);
    expect(k.shell.cursor, 'the cursor is unchanged').toEqual(cursor);
    expect(k.shell.dangerOn, 'the danger toggle is unchanged').toBe(true);
    k.fake.script.overlaysThrow = null;
    k.shell.render(next);
    expect(
      gridCell(q(k.root, '.tactics-unit[data-unit-id="3"]'))[0],
      'the next healthy render paints (unit 3 at x 6)',
    ).toBe('7');
    expect(k.root.outerHTML, 'a new frame').not.toBe(html);

    const P = [
      unit({ unitId: 61, x: 1, y: 1 }),
      unit({ unitId: 67, x: 3, y: 2 }),
      foe({ unitId: 71, x: 5, y: 1 }),
    ];
    const good = vmOf({ units: P, initiative: [61, 71, 67], nextInitiative: [], activeUnitId: 61 });
    const p = make();
    p.shell.render(good);
    const before = p.root.outerHTML;
    const rows = good.board.units;
    const r67 = rows[1] as UnitRow;
    const variants: readonly (readonly [string, readonly UnitRow[], string])[] = [
      ['unit 67 missing from the rows', rows.filter((r) => r.id !== 67), '67'],
      ['an extra row 73', [...rows, { ...r67, id: 73, slot: 5 }], '73'],
      ['unit 67`s x differs', rows.map((r) => (r.id === 67 ? { ...r, pos: c(4, 2) } : r)), '67'],
      ['unit 67`s y differs', rows.map((r) => (r.id === 67 ? { ...r, pos: c(3, 3) } : r)), '67'],
      ['unit 67`s HP differs', rows.map((r) => (r.id === 67 ? { ...r, cur_hp: 7 } : r)), '67'],
      [
        'unit 67`s state differs',
        rows.map((r) => (r.id === 67 ? { ...r, state: 'Fainted' as const } : r)),
        '67',
      ],
    ];
    for (const [label, units, id] of variants) {
      const err = thrown(() =>
        p.shell.render({ ...good, round: 2, board: { ...good.board, units } }),
      );
      expect(err instanceof Error, `${label}: render throws`).toBe(true);
      expect(
        err instanceof Error ? err.message : '',
        `${label}: the error names unit ${id}`,
      ).toContain(id);
      expect(p.root.outerHTML, `${label}: nothing is painted`).toBe(before);
    }
    p.shell.render({ ...good, round: 2 });
    expect(p.root.outerHTML, 'control: the agreeing VM paints round 2').not.toBe(before);
  });
});

// uif-11 (UIF11.3, UIF11.4): the command menu on the kit. The DOM and aria of the rows are UNCHANGED
// (the treatment is CSS, selector-listed with `.mr-nav-item`); only the inventory row's copy moves.
describe('TacticsBattle: the command menu on the kit (uif-11)', () => {
  /** The root menu of the own unit at (1,1), with Flee refused as BT11-1-SHELL-MENU does, so item,
   *  recruit and flee are all greyed. */
  function rootMenu(): Kit {
    const k = make();
    k.fake.script.refused.add(canon(['Flee']));
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'uif-11');
    return k;
  }
  const labelOf = (row: HTMLElement): string =>
    q(row, '.tactics-menu-label').textContent?.trim() ?? '';

  it('UIF11.4 the item row reads Items in English and Objets in French, and no row of the open menu says Bag or Sac', () => {
    // WRONG IMPL KILLED: the row still reading the old "Item" (catalog value unchanged) or "Bag";
    // English changed and French left on "Sac" (a French boot keeps the old name); the new word typed
    // only into an aria-label or title while the visible label span keeps the old copy (the label
    // span's own text is read); "Bag" surviving in another row's text (the whole menu is scanned).
    const k = rootMenu();
    expect(labelOf(menuRow(k.root, 'item')), 'en: the item row label').toBe('Items');
    const enMenu = q(k.root, '.tactics-menu').textContent ?? '';
    expect(/\bbag\b/i.test(enMenu), `no "Bag" in the English menu: ${enMenu}`).toBe(false);
    expect(rowIds(k.root), 'fixture: the root rows are all there').toContain('item');

    setLocale('fr');
    const f = rootMenu();
    expect(labelOf(menuRow(f.root, 'item')), 'fr: the item row label').toBe('Objets');
    const frMenu = q(f.root, '.tactics-menu').textContent ?? '';
    expect(/\bsac\b/i.test(frMenu), `no "Sac" in the French menu: ${frMenu}`).toBe(false);
  });

  it('UIF11.3 GUARD the menu DOM is unchanged: the cursor row is aria-selected, every greyed row is aria-disabled (never the disabled attribute) and keeps a non-empty one-line reason span', () => {
    // WRONG IMPL KILLED: the kit treatment implemented by changing the DOM (rows rebuilt as divs or
    // given a kit `is-active` class instead of aria-selected, so the shared selectors never match);
    // greyed rows switched to the `disabled` attribute (the reason would become unreachable); a
    // reason span dropped or emptied while the row stays grey (the player is not told why).
    const k = rootMenu();
    const rows = menuRowEls(k.root);
    expect(rows.length, 'fixture: six root rows').toBe(6);
    expect(selectedRowId(k.root), 'the cursor row is aria-selected').toBe('move');
    expect(
      rows.filter((r) => r.getAttribute('aria-selected') === 'true'),
      'exactly one selected row',
    ).toHaveLength(1);
    const greyed = rows.filter((r) => r.getAttribute('aria-disabled') === 'true');
    expect(
      greyed.map((r) => r.getAttribute('data-row')),
      'the greyed rows are exactly item, recruit, flee',
    ).toEqual(['item', 'recruit', 'flee']);
    for (const r of rows) {
      expect(
        r.hasAttribute('disabled'),
        `${r.getAttribute('data-row')}: no disabled attribute`,
      ).toBe(false);
    }
    for (const r of greyed) {
      const reason = r.querySelector('span.tactics-reason');
      expect(reason, `${r.getAttribute('data-row')}: a reason span`).not.toBeNull();
      expect(
        (reason?.textContent ?? '').trim().length,
        `${r.getAttribute('data-row')}: a non-empty reason`,
      ).toBeGreaterThan(0);
    }
  });
});

/** Every text node, aria-label and title inside `el`, trimmed, non-empty. */
function nodeTexts(el: Element): string[] {
  const out: string[] = [];
  const walk = (n: Node): void => {
    if (n.nodeType === Node.TEXT_NODE) {
      const t = (n.textContent ?? '').trim();
      if (t !== '') out.push(t);
      return;
    }
    if (n instanceof Element) {
      for (const attr of ['aria-label', 'title']) {
        const v = n.getAttribute(attr);
        if (v !== null && v.trim() !== '') out.push(v.trim());
      }
    }
    for (const child of n.childNodes) walk(child);
  };
  walk(el);
  return out;
}

/** Every text node, aria-label and title inside the dock, trimmed, non-empty. */
function dockTexts(root: HTMLElement): string[] {
  return nodeTexts(q(root, '.tactics-dock'));
}

describe('TacticsBattle: the live draft (BT11.2)', () => {
  it('BT11-2-SHELL-GHOST: in PvE and PvP, Move on the live unit shows the rules` band on the cost board from the unit`s own budget with the aim on its tile; A on a band tile drafts a Move of that band`s strides — a ghost at the destination, the sprite on its live tile, one chip, nothing sent — A off the band drafts nothing; and B pops the chip for free', () => {
    // WRONG IMPL KILLED: the band computed in TS, or asked with freshBudget() on a live turn (ap 7
    // instead of the unit's 5) or of a board other than the cost board; the aim starting elsewhere;
    // a tile outside the band accepted as a Move (or the aim dropped); reach2 drafted as one stride
    // (the rules are then asked to cost the wrong Move); a Move that SUBMITS (BT11.2: a draft);
    // the sprite moved instead of a ghost, two ghosts, or a ghost off the destination cell; the
    // strip empty; B that sends, keeps the ghost, or only works in PvE ("in PvE and PvP alike").
    for (const kind of KINDS) {
      const k = make();
      k.shell.render(tacVm(kind));
      openMenuAt(k, c(1, 1), kind);
      expect(selectedRowId(k.root), `${kind}: the cursor row starts on Move`).toBe('move');
      const mark = k.fake.calls.length;
      pressA(k);
      expect(k.shell.cursor, `${kind}: the aim starts on the unit's tile`).toEqual(c(1, 1));
      expect(tileHas(k.root, c(2, 1), 'tactics-tile--reach1'), `${kind}: (2,1) is reach1`).toBe(
        true,
      );
      expect(tileHas(k.root, c(3, 1), 'tactics-tile--reach2'), `${kind}: (3,1) is reach2`).toBe(
        true,
      );
      const band = callsSince(k, mark, 'overlays').filter(
        (x) => (x.args[1] as OverlayQuery).selected === 1,
      );
      expect(band.length > 0, `${kind}: the band is asked of the rules for unit 1`).toBe(true);
      for (const x of band) {
        expect(
          (x.args[1] as OverlayQuery).budget,
          `${kind}: a live turn is costed from the unit's row budget (ap 5), not freshBudget()`,
        ).toEqual(LIVE_BUDGET);
        expect(
          (x.args[0] as RulesBoard).units,
          `${kind}: on the cost board (no draft yet: the live rows)`,
        ).toEqual(tacVm(kind).board.units);
      }

      pressA(k);
      expect(stripActions(k.root), `${kind}: A off the band drafts nothing`).toEqual([]);
      expect(tileHas(k.root, c(3, 1), 'tactics-tile--reach2'), `${kind}: and the aim stays`).toBe(
        true,
      );
      cursorTo(k, c(3, 1));
      const push = k.fake.calls.length;
      pressA(k);
      expect(menuOf(k.root), `${kind}: the confirmed Move closes to idle`).toBeNull();
      const g = ghosts(k.root);
      expect(g, `${kind}: one ghost`).toHaveLength(1);
      const ghost = g[0] as HTMLElement;
      expect(ghost.getAttribute('data-unit-id'), `${kind}: the ghost is unit 1's`).toBe('1');
      expect(ghost.closest('.tactics-grid'), `${kind}: inside the grid`).not.toBeNull();
      expect(gridCell(ghost), `${kind}: at (3,1): column 4, row 2`).toEqual(['4', '2']);
      expect(ghost.querySelector('.tactics-sprite'), `${kind}: a sprite`).not.toBeNull();
      expect(ghost.getAttribute('aria-label'), `${kind}: labelled ghost.label`).toBe(
        en('tactics.ghost.label'),
      );
      expect(
        gridCell(q(k.root, '.tactics-unit[data-unit-id="1"]')),
        `${kind}: the unit stays on its live tile (1,1)`,
      ).toEqual(['2', '2']);
      expect(stripActions(k.root), `${kind}: one Move chip`).toEqual(['Move']);
      expect(stripChips(k.root)[0]?.textContent?.trim(), `${kind}: labelled menu.move`).toBe(
        en('tactics.menu.move'),
      );
      expect(k.sent, `${kind}: a Move sends nothing`).toEqual([]);
      expect(
        callsSince(k, push, 'plan').map((x) => canon(x.args[1])),
        `${kind}: the rules cost the draft as ONE 2-stride Move (reach2)`,
      ).toContain(canon([{ Move: { strides: 2, taxed: false } }]));

      pressB(k);
      expect(ghosts(k.root), `${kind}: B: the ghost is gone`).toEqual([]);
      expect(stripActions(k.root), `${kind}: B: the strip is empty`).toEqual([]);
      expect(k.sent, `${kind}: B sends nothing`).toEqual([]);

      openMenuAt(k, c(1, 1), kind);
      pressA(k);
      cursorTo(k, c(2, 1));
      const push1 = k.fake.calls.length;
      pressA(k);
      expect(stripActions(k.root), `${kind}: a reach1 Move chip`).toEqual(['Move']);
      expect(
        callsSince(k, push1, 'plan').map((x) => canon(x.args[1])),
        `${kind}: a reach1 tile is ONE stride`,
      ).toContain(canon([{ Move: { strides: 1, taxed: false } }]));
      expect(gridCell(ghosts(k.root)[0] as HTMLElement), `${kind}: the ghost at (2,1)`).toEqual([
        '3',
        '2',
      ]);
      pressB(k);
      expect([ghosts(k.root), stripActions(k.root), k.sent], `${kind}: popped again`).toEqual([
        [],
        [],
        [],
      ]);
    }
  });

  it('WAP3.2 the planned Move ghost paints the registered sprite url of its species (Flameling -> emberkit), and an unregistered species paints tactics-sprite--none with no background image', () => {
    // WRONG IMPL KILLED: the ghost still rebuilding assets/monster-<slug>.png from the species
    // name (Flameling would request monster-flameling.png, which does not exist); a ghost that
    // ignores the registry and paints one fixed sprite; an unregistered species that still
    // requests a file (a 404) instead of the none placeholder.
    const asUnit1 = (speciesName: string): TacticalUnit[] =>
      tacUnits('wild').map((u) => (u.unitId === 1 ? { ...u, speciesName } : u));
    const ghostSprite = (speciesName: string): HTMLElement => {
      const k = make();
      k.shell.render(tacVm('wild', { units: asUnit1(speciesName) }));
      draftMove(k, c(1, 1), c(2, 1), speciesName);
      expect(ghosts(k.root), `${speciesName}: one ghost`).toHaveLength(1);
      return q(ghosts(k.root)[0] as HTMLElement, '.tactics-sprite');
    };
    const probe = document.createElement('div');
    const forms = new Set<string>();
    for (const raw of [
      'url("assets/monster-emberkit.png")',
      'url(assets/monster-emberkit.png)',
      "url('assets/monster-emberkit.png')",
    ]) {
      forms.add(raw);
      probe.style.backgroundImage = raw;
      if (probe.style.backgroundImage !== '') forms.add(probe.style.backgroundImage);
    }

    const fire = ghostSprite('Flameling');
    expect(
      forms.has(fire.style.backgroundImage),
      `Flameling ghost background ${JSON.stringify(fire.style.backgroundImage)}`,
    ).toBe(true);
    expect(fire.classList.contains('tactics-sprite--none'), 'Flameling has a sprite').toBe(false);

    const none = ghostSprite('Mossback');
    expect(none.classList.contains('tactics-sprite--none'), 'unregistered -> none class').toBe(
      true,
    );
    expect(none.style.backgroundImage, 'unregistered -> no background image').toBe('');
  });

  it('BT11-2-SHELL-COMMIT: in PvE and PvP an irreversible action submits the whole draft once — a Move then skill 12 on its first legal target; Start on an empty live draft ends the turn once a new turn re-arms the unit; Recruit with its bait and Flee (PvE); the End row after a Move — and a submit that throws keeps the draft', () => {
    // WRONG IMPL KILLED: a Skill sent without the Move before it (BT11.2: "submit the draft") or
    // the Move sent alone; the wire not the binding shape; two submits for one press; the draft
    // kept after a commit (the next press re-sends it) or cleared BEFORE the call (A28: a throwing
    // submit must keep it); Start sending while the last commit is in flight; Start on a live turn
    // that sends nothing or forgets EndTurn; a Recruit without its bait or target; Flee or End not
    // committing at once on a live turn; End dropping the drafted Move.
    for (const kind of KINDS) {
      const k = make();
      k.fake.script.recruitTargets = [3];
      k.shell.render(tacVm(kind));
      draftMove(k, c(1, 1), c(2, 1), kind);
      expect(stripActions(k.root), `${kind}: fixture: a Move chip`).toEqual(['Move']);
      openMenuAt(k, c(1, 1), kind);
      choose(k, 'skills');
      expect(rowIds(k.root), `${kind}: the Skills sub-list, kit order`).toEqual([
        'skill:11',
        'skill:12',
      ]);
      expect(rowLabel(menuRow(k.root, 'skill:12')), `${kind}: named by names.skill`).toBe(
        'skill#12',
      );
      choose(k, 'skill:12');
      expect(k.sent, `${kind}: aiming sends nothing`).toEqual([]);
      pressA(k);
      expect(k.sent, `${kind}: the Skill submits the draft and itself, once`).toEqual([
        { battleId: 1n, unitId: 1, entries: [W_MOVE_2_1, W_SKILL_12_ON_3] },
      ]);
      expect(stripActions(k.root), `${kind}: the draft is cleared`).toEqual([]);
      expect(ghosts(k.root), `${kind}: and its ghost`).toEqual([]);
      expect(menuOf(k.root), `${kind}: closed to idle`).toBeNull();

      pressStart(k);
      expect(k.sent, `${kind}: Start while the commit is in flight is swallowed`).toHaveLength(1);
      let round = 2;
      const rearm = (): void => {
        k.shell.render(tacVm(kind, { round }));
        round += 1;
      };
      rearm();
      pressStart(k);
      expect(k.sent.at(-1), `${kind}: Start on an empty live draft ends the turn`).toEqual({
        battleId: 1n,
        unitId: 1,
        entries: [W_END],
      });

      if (kind === 'wild') {
        rearm();
        openMenuAt(k, c(1, 1), kind);
        choose(k, 'recruit');
        expect(rowIds(k.root), 'the bait sub-list: no bait, then each held bait').toEqual([
          'bait:none',
          'bait:43',
        ]);
        expect(rowLabel(menuRow(k.root, 'bait:none')), 'menu.noBait').toBe(
          en('tactics.menu.noBait'),
        );
        expect(rowLabel(menuRow(k.root, 'bait:43')), 'the bait`s name').toContain(BAIT.name);
        choose(k, 'bait:43');
        pressA(k);
        expect(k.sent.at(-1), 'Recruit sends its target and bait').toEqual({
          battleId: 1n,
          unitId: 1,
          entries: [{ tag: 'Recruit', value: { target: 3, bait: 43 } }],
        });
        rearm();
        openMenuAt(k, c(1, 1), kind);
        choose(k, 'flee');
        expect(k.sent.at(-1), 'Flee commits at once').toEqual({
          battleId: 1n,
          unitId: 1,
          entries: [{ tag: 'Flee' }],
        });
      }

      rearm();
      draftMove(k, c(1, 1), c(2, 1), kind);
      openMenuAt(k, c(1, 1), kind);
      choose(k, 'end');
      expect(k.sent.at(-1), `${kind}: the End row sends the draft and EndTurn`).toEqual({
        battleId: 1n,
        unitId: 1,
        entries: [W_MOVE_2_1, W_END],
      });

      rearm();
      draftMove(k, c(1, 1), c(2, 1), kind);
      k.failSubmit.on = true;
      const tries = k.sent.length;
      thrown(() => pressStart(k));
      expect(k.sent, `${kind}: the failing submit was attempted`).toHaveLength(tries + 1);
      expect(stripActions(k.root), `${kind}: a submit that throws keeps the draft`).toEqual([
        'Move',
      ]);
      expect(ghosts(k.root), `${kind}: and its ghost`).toHaveLength(1);
    }
  });

  it('BT11-2-SHELL-UNDO-XOR-CANCEL: over PvE / PvP x the unit on its turn or not x a READY row or not x a draft or not, the hint`s undo is exactly "a chip is drafted", the Clear plan row exactly "pre-queue, READY and no draft", never both, the strip locks exactly on a READY row with no draft, and Start reads Submit for a pre-queue and Guard / End Turn per the rules on a live turn', () => {
    // WRONG IMPL KILLED: undo keyed to the READY row (B would claim to undo a submitted plan);
    // Clear offered beside a draft or on a live turn (BT11.2: "UNDO and CANCEL SHALL never be offered
    // together"); a READY row treated as live; the strip locked over a draft (A28: the draft
    // replaces the READY row) or never locked; Start's verb fixed, or Submit on a live turn.
    let combos = 0;
    for (const kind of KINDS) {
      for (const active of [true, false]) {
        for (const hasReady of [false, true]) {
          for (const drafted of [false, true]) {
            const label = `${kind} ${active ? 'on its turn' : 'off-turn'} ready=${hasReady} draft=${drafted}`;
            const k = make();
            k.fake.script.guard = !drafted;
            const readyPlans = hasReady
              ? readyOf([[2, [{ Move: { x: 3, y: 1, strides: 2 } }, 'EndTurn']]])
              : readyOf([]);
            k.shell.render(
              tacVm(kind, {
                activeUnitId: active ? 2 : 3,
                turnIdx: active ? 2 : 1,
                readyPlans,
              }),
            );
            for (let i = 0; i < 3 && k.shell.selectedUnitId !== 2; i += 1) k.shell.cycleUnit(1);
            expect(k.shell.selectedUnitId, `${label}: fixture: unit 2 selected`).toBe(2);
            const live = active && !hasReady;
            if (drafted) {
              draftMove(k, c(3, 2), c(3, 1), label);
              expect(stripActions(k.root), `${label}: fixture: a Move chip`).toEqual(['Move']);
            }
            const hint = k.shell.hint();
            expect(hint.undo, `${label}: B undoes exactly a drafted chip`).toBe(drafted);
            let start = 'submit';
            if (live) start = drafted ? 'endTurn' : 'guard';
            expect(hint.start, `${label}: Start`).toBe(start);
            expect(
              k.root.querySelector('.tactics-strip--locked') !== null,
              `${label}: the strip locks on a READY row with no draft`,
            ).toBe(hasReady && !drafted);
            openMenuAt(k, c(3, 2), label);
            const clear = rowIds(k.root).includes('clear');
            expect(clear, `${label}: the Clear plan row`).toBe(!live && hasReady && !drafted);
            expect(hint.undo && clear, `${label}: never Undo and Clear together`).toBe(false);
            pressB(k);
            combos += 1;
          }
        }
      }
    }
    expect(combos, 'ANTI-VACUITY: the 2 x 2 x 2 x 2 table').toBe(16);
  });

  it('BT11-2-SHELL-INFLIGHT: in PvE and PvP a second commit or Start for the same unit before any render is swallowed — one submit — and so is one after a render with the same (battle, unit, round, turn index); a render that advances the turn index re-arms it for exactly one more', () => {
    // WRONG IMPL KILLED (REV 5 A28): a double press that submits twice (the server would reject the
    // second as a duplicate and the player read an error); an in-flight key that ignores the turn
    // (re-armed by any re-render, e.g. a subscription batch for another table); one never re-armed
    // (the unit's next turn is dead); a key per press instead of per unit.
    for (const kind of KINDS) {
      const k = make();
      k.shell.render(tacVm(kind));
      openMenuAt(k, c(1, 1), kind);
      choose(k, 'end');
      expect(k.sent, `${kind}: the End row commits`).toEqual([
        { battleId: 1n, unitId: 1, entries: [W_END] },
      ]);
      cursorTo(k, c(1, 1));
      pressA(k);
      if (menuOf(k.root) !== null) choose(k, 'end');
      pressStart(k);
      expect(
        k.sent,
        `${kind}: a second commit and a Start before any render: swallowed`,
      ).toHaveLength(1);
      k.shell.render(tacVm(kind));
      pressStart(k);
      expect(k.sent, `${kind}: the same turn key keeps it swallowed`).toHaveLength(1);
      k.shell.render(tacVm(kind, { turnIdx: 1 }));
      pressStart(k);
      expect(k.sent, `${kind}: turnIdx + 1 re-arms`).toHaveLength(2);
      expect(k.sent[1], `${kind}: the re-armed Start ends the turn`).toEqual({
        battleId: 1n,
        unitId: 1,
        entries: [W_END],
      });
      pressStart(k);
      expect(k.sent, `${kind}: and is in flight again`).toHaveLength(2);
    }
  });
});

describe('TacticsBattle: the pre-queue (BT11.3)', () => {
  it('BT11-3-SHELL-PREQUEUE: RB to the second own unit during a foe`s turn plans a pre-queue with the same menu, costed from the rules` fresh budget; a Move and a Skill only append chips, each with the rules` AP pips and a provisional badge; Start submits exactly the draft (no EndTurn added) and a later READY row locks the strip with its chips (the End firm, no pips for its 0 AP) and no undo, its badges re-evaluated on every render; the READY-only unit is still costed from the fresh budget, a replacing draft submits again, and an over-planned bait reads only N held', () => {
    // WRONG IMPL KILLED: a pre-queue costed from the unit's (spent) row budget instead of
    // rules.freshBudget(); a pre-queue Skill that submits at once (live semantics); EndTurn appended
    // by the client (the server appends it); Start that sends nothing, or sends twice; the READY row
    // not shown, not locked, or undoable by B. Round 4 (R6.6 / C2 / C5 / C9 / C18 / C20): pips
    // counted in TypeScript or from one whole-plan call (the Skill chip must show 11, the rules'
    // prefix charge); an empty pips group for a 0-cost End; a badge with text, or a title without
    // the matching aria-label; a pre-queued chip shown firm; a sticky badge (target 3 KO'd and
    // back must go stale and recover); the READY row's remaining fed back into the menu budget or
    // the HUD's drafted pips; an in-flight key that only a new turn re-arms (the replacing draft's
    // Start swallowed); `only N held` counting only this unit's plan, not the READY row or the DRAFT
    // of another unit.
    const k = make();
    k.shell.render(tacVm('wild', { activeUnitId: 3, turnIdx: 1 }));
    expect(k.shell.selectedUnitId, 'a foe`s turn leaves the first own unit selected').toBe(1);
    pressCycle(k, 1);
    expect(k.shell.selectedUnitId, 'RB selects unit 2').toBe(2);
    expect(k.shell.cursor, 'on its tile').toEqual(c(3, 2));
    expect(k.shell.hint().start, 'Start submits a pre-queue').toBe('submit');
    const mark = k.fake.calls.length;
    openMenuAt(k, c(3, 2), 'pre-queue');
    expect(rowIds(k.root), 'the same menu, plus Submit').toEqual([
      'move',
      'skills',
      'item',
      'recruit',
      'flee',
      'end',
      'submit',
    ]);
    const plans = callsSince(k, mark, 'plan');
    expect(
      plans.some((x) => canon(x.args[0]) === canon(FRESH)),
      'the rows are costed from freshBudget()',
    ).toBe(true);
    expect(
      plans.some((x) => canon(x.args[0]) === canon(IDLE_BUDGET)),
      'never from unit 2`s spent row budget',
    ).toBe(false);
    pressA(k);
    const band = callsSince(k, mark, 'overlays')
      .map((x) => x.args[1] as OverlayQuery)
      .filter((x) => x.selected === 2);
    expect(band.length > 0, 'the band is asked for unit 2').toBe(true);
    for (const x of band) expect(x.budget, 'with the fresh budget').toEqual(FRESH);
    cursorTo(k, c(3, 1));
    pressA(k);
    expect(stripActions(k.root), 'a Move chip').toEqual(['Move']);
    expect(k.sent, 'nothing sent').toEqual([]);
    const MOVE_LABEL = en('tactics.menu.move');
    expectChip(
      stripChips(k.root)[0],
      { label: MOVE_LABEL, cost: 5, badge: 'provisional' },
      'the pre-queued Move: 5 pips (the rules` charge), provisional',
    );

    openMenuAt(k, c(3, 2), 'pre-queue');
    choose(k, 'skills');
    choose(k, 'skill:12');
    pressA(k);
    expect(stripActions(k.root), 'the Skill is APPENDED').toEqual(['Move', 'Skill']);
    expect(k.sent, 'nothing sent before Start').toEqual([]);
    expect(menuOf(k.root), 'closed to idle').toBeNull();
    expectChip(
      stripChips(k.root)[0],
      { label: MOVE_LABEL, cost: 5, badge: 'provisional' },
      'the Move chip, after the Skill',
    );
    expectChip(
      stripChips(k.root)[1],
      { label: 'skill#12', cost: 11, badge: 'provisional' },
      'the Skill chip: 11 pips (its prefix charge), provisional',
    );

    pressStart(k);
    expect(k.sent, 'Start submits exactly the draft').toEqual([
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1, W_SKILL_12_ON_3] },
    ]);
    const readyRow: readonly QueuedActionRule[] = [
      { Move: { x: 3, y: 1, strides: 2 } },
      { Skill: { skill_id: 12, target: { Unit: 3 } } },
      'EndTurn',
    ];
    const readyVm = (units: readonly TacticalUnit[] = tacUnits('wild')): TacticsBattleVM =>
      tacVm('wild', { units, activeUnitId: 3, turnIdx: 1, readyPlans: readyOf([[2, readyRow]]) });
    k.shell.render(readyVm());
    expect(k.shell.selectedUnitId, 'still unit 2').toBe(2);
    expect(k.root.querySelector('.tactics-strip--locked'), 'the strip locks').not.toBeNull();
    expect(stripActions(k.root), 'showing the READY row').toEqual(['Move', 'Skill', 'EndTurn']);
    expect(k.shell.hint().undo, 'a READY row is not B-undoable').toBe(false);
    const locked = stripChips(k.root);
    expectChip(locked[0], { label: MOVE_LABEL, cost: 5, badge: 'provisional' }, 'READY: the Move');
    expectChip(
      locked[1],
      { label: 'skill#12', cost: 11, badge: 'provisional' },
      'READY: the Skill',
    );
    expectChip(
      locked[2],
      { label: en('tactics.menu.endTurn'), cost: 0, badge: 'firm' },
      'READY: the End is firm and, costing 0 AP, has no pips group',
    );

    // Re-evaluated on every subscription update (C20): wild 3 KO'd, then back.
    const ko3 = tacUnits('wild').map((u) =>
      u.unitId === 3 ? { ...u, state: 'Fainted' as const, curHp: 0 } : u,
    );
    k.shell.render(readyVm(ko3));
    expect(
      stripChips(k.root).map(badgeStates),
      'wild 3 KO`d: the Skill on it and the End after it go stale, the Move does not',
    ).toEqual([['provisional'], ['stale'], ['stale']]);
    k.shell.render(readyVm());
    expect(
      stripChips(k.root).map(badgeStates),
      'wild 3 back: the badges recover (no sticky state)',
    ).toEqual([['provisional'], ['provisional'], ['firm']]);

    // C2: a READY-only unit's menu is costed from the fresh budget, never the READY row's remaining.
    const markReady = k.fake.calls.length;
    openMenuAt(k, c(3, 2), 'READY menu');
    menuTo(k, 'move');
    pressA(k);
    const readyPlansAsked = callsSince(k, markReady, 'plan');
    expect(
      readyPlansAsked.some((x) => canon(x.args[0]) === canon(REMAINING)),
      'no plan question is costed from the READY row`s remaining budget',
    ).toBe(false);
    const readyBand = callsSince(k, markReady, 'overlays')
      .map((x) => x.args[1] as OverlayQuery)
      .filter((x) => x.selected === 2);
    expect(readyBand.length > 0, 'fixture: the Move band is asked for unit 2').toBe(true);
    expect(
      readyBand.every((x) => canon(x.budget) === canon(FRESH)),
      'and the band is asked with the fresh budget',
    ).toBe(true);
    pressB(k);
    pressB(k);
    expect(menuOf(k.root), 'fixture: back to idle').toBeNull();

    // C18: a replacing draft over the READY row submits again in the same turn.
    draftMove(k, c(3, 2), c(2, 1), 'replacing draft');
    expect(stripActions(k.root), 'the replacing draft shows').toEqual(['Move']);
    expect(k.root.querySelector('.tactics-strip--locked'), 'unlocked').toBeNull();
    pressStart(k);
    expect(
      k.sent,
      'Start sends the replacing draft: a SECOND submit (the READY row re-armed it)',
    ).toEqual([
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1, W_SKILL_12_ON_3] },
      { battleId: 1n, unitId: 2, entries: [W_MOVE_2_1] },
    ]);

    // C2: the HUD of a READY-only unit on its own turn shows no drafted spend.
    const h = make();
    const ap6 = tacUnits('wild').map((u) => (u.unitId === 2 ? { ...u, ap: 6 } : u));
    h.shell.render(
      tacVm('wild', {
        units: ap6,
        activeUnitId: 2,
        turnIdx: 2,
        readyPlans: readyOf([[2, readyRow]]),
      }),
    );
    expect(h.shell.selectedUnitId, 'fixture: the READY unit 2 is the active one').toBe(2);
    const hudPips = '.tactics-info-row[data-unit-id="2"] .tactics-pips .tactics-pip';
    expect(
      h.root.querySelectorAll(hudPips),
      'fixture: its HUD shows the AP pips (the fake freshBudget ap 7)',
    ).toHaveLength(7);
    expect(
      h.root.querySelectorAll('.tactics-info-row[data-unit-id="2"] .tactics-pip--drafted'),
      'a READY-only unit shows no drafted pip (its strip total is not a draft)',
    ).toHaveLength(0);

    // The over-planned bait (C9): unit 2 plans bait 43 (READY row, then a DRAFT), unit 1 plans it
    // again; the bag holds one, then two.
    const R_BAIT_43: QueuedActionRule = { Recruit: { target: 3, bait: 43 } };
    const RECRUIT_LABEL = en('tactics.menu.recruit');
    const recruitWithBait = (kit: Kit, at: Cell, label: string): void => {
      openMenuAt(kit, at, label);
      choose(kit, 'recruit');
      choose(kit, 'bait:43');
      pressA(kit);
    };
    for (const held of [1, 2]) {
      const n = make();
      n.fake.script.recruitTargets = [3];
      n.shell.render(
        tacVm('wild', {
          activeUnitId: 3,
          turnIdx: 1,
          baits: [{ ...BAIT, count: held }],
          readyPlans: readyOf([[2, [R_BAIT_43]]]),
        }),
      );
      expect(n.shell.selectedUnitId, `held ${held}: fixture: unit 1 pre-queues`).toBe(1);
      recruitWithBait(n, c(1, 1), `held ${held}`);
      expect(stripActions(n.root), `held ${held}: fixture: unit 1's Recruit chip`).toEqual([
        'Recruit',
      ]);
      expectChip(
        stripChips(n.root)[0],
        held === 1
          ? {
              label: RECRUIT_LABEL,
              cost: 5,
              badge: 'provisional',
              note: en('tactics.badge.onlyHeld', { n: 1 }),
            }
          : { label: RECRUIT_LABEL, cost: 5, badge: 'provisional' },
        held === 1
          ? 'bait 43 planned twice (unit 2`s READY row and this chip), held once: only 1 held'
          : 'held twice: no note',
      );
    }
    const dv = make();
    dv.fake.script.recruitTargets = [3];
    dv.shell.render(tacVm('wild', { activeUnitId: 3, turnIdx: 1, baits: [{ ...BAIT, count: 1 }] }));
    pressCycle(dv, 1);
    recruitWithBait(dv, c(3, 2), 'unit 2 drafts bait 43');
    expect(stripActions(dv.root), 'fixture: unit 2`s DRAFT holds the Recruit').toEqual(['Recruit']);
    pressCycle(dv, -1);
    expect(dv.shell.selectedUnitId, 'fixture: back on unit 1').toBe(1);
    recruitWithBait(dv, c(1, 1), 'unit 1 plans bait 43 too');
    expectChip(
      stripChips(dv.root)[0],
      {
        label: RECRUIT_LABEL,
        cost: 5,
        badge: 'provisional',
        note: en('tactics.badge.onlyHeld', { n: 1 }),
      },
      'another unit`s DRAFT counts toward the bait plan too: only 1 held',
    );
  });

  it('BT11-3-SHELL-CLEAR: a pre-queue unit with a READY row and no draft offers Clear plan, which opens a Yes / No confirm; Yes calls cancel_queue once and closes, No closes and sends nothing, B at the confirm returns to the root menu; and after a submitted plan is cleared, a re-plan`s Start sends again in the same turn', () => {
    // WRONG IMPL KILLED: Clear that cancels without a confirm (no hold edge exists, so the confirm
    // IS the safety); Yes sending twice or to the wrong unit; No that cancels; B that closes the
    // whole menu instead of stepping back; a Clear that submits. Round 4 (REV 6.2 C18): an
    // in-flight key that only a new turn re-arms (the shipped round-3 behaviour: the re-plan after a
    // Clear could never be sent this turn).
    const k = make();
    k.shell.render(
      tacVm('wild', {
        activeUnitId: 3,
        turnIdx: 1,
        readyPlans: readyOf([[2, [{ Move: { x: 3, y: 1, strides: 2 } }, 'EndTurn']]]),
      }),
    );
    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'fixture: unit 2').toBe(2);
    openMenuAt(k, c(3, 2), 'clear');
    expect(rowIds(k.root).at(-1), 'Clear plan is the last row').toBe('clear');
    expect(rowLabel(menuRow(k.root, 'clear')), 'labelled menu.clearPlan').toBe(
      en('tactics.menu.clearPlan'),
    );
    choose(k, 'clear');
    expect([...rowIds(k.root)].sort(), 'the confirm').toEqual(['clearNo', 'clearYes']);
    expect(rowLabel(menuRow(k.root, 'clearYes')), 'menu.clearYes').toBe(
      en('tactics.menu.clearYes'),
    );
    expect(rowLabel(menuRow(k.root, 'clearNo')), 'menu.clearNo').toBe(en('tactics.menu.clearNo'));
    expect(k.cancels, 'nothing sent at the confirm').toEqual([]);
    choose(k, 'clearYes');
    expect(k.cancels, 'Yes: cancel_queue once, for unit 2').toEqual([{ battleId: 1n, unitId: 2 }]);
    expect(menuOf(k.root), 'and the menu closes').toBeNull();

    openMenuAt(k, c(3, 2), 'clear');
    choose(k, 'clear');
    choose(k, 'clearNo');
    expect(menuOf(k.root), 'No: the menu closes').toBeNull();
    expect(k.cancels, 'and nothing is sent').toHaveLength(1);

    openMenuAt(k, c(3, 2), 'clear');
    choose(k, 'clear');
    pressB(k);
    expect(rowIds(k.root), 'B at the confirm: the root menu again').toContain('move');
    expect(rowIds(k.root), 'with its Clear row').toContain('clear');
    expect(k.cancels, 'still one cancel').toHaveLength(1);
    expect(k.sent, 'Clear never submits').toEqual([]);

    // C18: submit, the READY row arrives, Clear -> Yes, the row is gone, re-plan, Start sends again.
    const r = make();
    const turn = { activeUnitId: 3, turnIdx: 1 } as const;
    r.shell.render(tacVm('wild', turn));
    r.shell.cycleUnit(1);
    draftMove(r, c(3, 2), c(3, 1), 'the first plan');
    pressStart(r);
    const first = { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1] };
    expect(r.sent, 'fixture: the first plan is submitted').toEqual([first]);
    r.shell.render(
      tacVm('wild', {
        ...turn,
        readyPlans: readyOf([[2, [{ Move: { x: 3, y: 1, strides: 2 } }]]]),
      }),
    );
    openMenuAt(r, c(3, 2), 'clear the READY row');
    choose(r, 'clear');
    choose(r, 'clearYes');
    expect(r.cancels, 'fixture: cancel_queue for unit 2').toEqual([{ battleId: 1n, unitId: 2 }]);
    r.shell.render(tacVm('wild', turn));
    draftMove(r, c(3, 2), c(2, 1), 're-plan');
    expect(stripActions(r.root), 'fixture: the re-planned Move').toEqual(['Move']);
    pressStart(r);
    expect(r.sent, 'the re-plan`s Start is a SECOND submit in the same turn').toEqual([
      first,
      { battleId: 1n, unitId: 2, entries: [W_MOVE_2_1] },
    ]);
  });
});

describe('TacticsBattle: the forecast panel (BT11.4)', () => {
  it('BT11-4-PANEL-ATTACK: aiming a skill on a live turn shows ONE labelled forecast panel after the strip — vs, hit, damage, the type / STAB / flank / Guard items, the skull, First Stand and the status, each the catalog line over the rules` forecast for the aimed target from the attacker`s (drafted) tile — re-asked when the aim moves, gone on B, only vs and miss on a miss, solid (no tilde, no Projected wrapper); a Burst forecasts its first hit; a sprite click re-aims and confirms; and an aim whose forecast throws leaves the frame and the menu untouched', () => {
    // WRONG IMPL KILLED: a panel painted from the cost board's LIVE row after a drafted Move (the
    // attacker must be at (2,1)); numbers from the rows or from a stale previous answer (the panel
    // must follow the aim to unit 4's own numbers); the flank defaulted instead of the rules'
    // answer; a panel left up after B or painted while the menu is open; a type line from the
    // effectiveness word instead of type_factor (3/2, 2, 1/2, Immune); STAB / flank / Guard on an
    // Immune hit; a status line on a miss or on a min-roll KO; the skulls swapped; the Burst's
    // forecast on another unit than its first hit; a sprite click that only moves the cursor;
    // a non-atomic op (C17): the mode advanced to the aim although its paint threw.
    const k = make();
    k.fake.script.flank = true;
    k.fake.script.forecastFor = new Map([
      [3, T3],
      [4, T4],
    ]);
    const vm = tacVm('wild');
    k.shell.render(vm);
    expect(panelOf(k.root), 'idle: no forecast panel').toBeNull();
    openMenuAt(k, c(1, 1), 'attack');
    expect(panelOf(k.root), 'the menu open: no panel').toBeNull();
    choose(k, 'skills');
    expect(panelOf(k.root), 'the Skills sub-list: no panel').toBeNull();
    const mark = k.fake.calls.length;
    choose(k, 'skill:12');
    expect(k.shell.cursor, 'fixture: the aim is seated on wild 3').toEqual(c(5, 1));
    const panels = k.root.querySelectorAll<HTMLElement>('.tactics-forecast');
    expect(panels, 'aiming: ONE forecast panel').toHaveLength(1);
    const panel = panels[0] as HTMLElement;
    expect(panel.closest('.tactics-dock'), 'in the dock').not.toBeNull();
    expect(panel.getAttribute('role'), 'a group').toBe('group');
    expect(panel.getAttribute('aria-label'), 'labelled forecast.label').toBe(
      en('tactics.forecast.label'),
    );
    expect(precedes(q(k.root, '.tactics-strip'), panel), 'placed after the strip').toBe(true);
    expect(lineIds(panel), 'the lines in order for T3').toEqual([
      'vs',
      'hit',
      'damage',
      'type',
      'stab',
      'flank',
      'guard',
      'status',
    ]);
    expect(lineEntries(panel), 'each line the catalog closure over the rules` answer').toEqual(
      t3Lines(),
    );
    expect(
      k.root.querySelector('.tactics-projected'),
      'a live turn: no Projected wrapper',
    ).toBeNull();
    expect(k.root.querySelectorAll('.tactics-tilde'), 'a live turn: no tilde').toHaveLength(0);
    const asked = callsSince(k, mark, 'forecast');
    expect(asked.length > 0, 'the panel asks the rules').toBe(true);
    expect(
      asked.every((x) => (x.args[1] as RulesUnit).id === 3),
      'every forecast while aiming at 3 is about 3',
    ).toBe(true);
    expect(
      asked.at(-1)?.args,
      'forecast(rules.unit(1`s row), rules.unit(3`s row), 12, the rules` flank)',
    ).toEqual([joinRow(boardRow(vm.board, 1)), joinRow(boardRow(vm.board, 3)), 12, true]);

    const mark4 = k.fake.calls.length;
    move(k, 'Down');
    expect(k.shell.cursor, 'fixture: Down moves the aim to wild 4').toEqual(c(5, 3));
    const panel4 = thePanel(k.root);
    expect(lineEntries(panel4), 'the panel is re-asked for 4: its own numbers').toEqual(t4Lines());
    const skull = q(lineOf(panel4, 'skull'), '.tactics-skull');
    expect(
      [
        skull.classList.contains('tactics-skull--hollow'),
        skull.classList.contains('tactics-skull--full'),
      ],
      'only the max roll kills: the hollow skull',
    ).toEqual([true, false]);
    expect(
      [skull.getAttribute('role'), skull.getAttribute('aria-label')],
      'an img labelled forecast.lethalMax',
    ).toEqual(['img', en('tactics.forecast.lethalMax')]);
    const asked4 = callsSince(k, mark4, 'forecast');
    expect(
      asked4.length > 0 && asked4.every((x) => (x.args[1] as RulesUnit).id === 4),
      'and every forecast since is about 4',
    ).toBe(true);

    pressB(k);
    expect(panelOf(k.root), 'B: the panel is gone').toBeNull();
    expect(rowIds(k.root), 'back on the Skills sub-list').toEqual(['skill:11', 'skill:12']);
    const mark11 = k.fake.calls.length;
    choose(k, 'skill:11');
    expect(
      lineEntries(thePanel(k.root))[0],
      'the Caster Burst forecasts its first hit, wild 3',
    ).toEqual(['vs', en('tactics.forecast.vs', { unit: 'unit#3' })]);
    expect(
      callsSince(k, mark11, 'forecast').at(-1)?.args.slice(1, 3),
      'forecast(attacker, rules.unit(3`s row), 11, flank)',
    ).toEqual([joinRow(boardRow(vm.board, 3)), 11]);
    pressB(k);
    choose(k, 'skill:12');

    // The same aim, a re-scripted answer, a re-render: the panel follows the rules every paint.
    const variant = (f: ForecastOut, label: string): HTMLElement => {
      k.fake.script.forecastFor = new Map([[3, f]]);
      k.shell.render(tacVm('wild'));
      expect(k.shell.cursor, `${label}: fixture: still aiming at wild 3`).toEqual(c(5, 1));
      return thePanel(k.root);
    };
    const miss = variant(
      fc({ hit: 0, min: 0, max: 0, minAfter: 10, maxAfter: 10, miss: true, status: 'Poison' }),
      'miss',
    );
    expect(lineEntries(miss), 'a miss: exactly vs and miss, no status line').toEqual([
      ['vs', en('tactics.forecast.vs', { unit: 'unit#3' })],
      ['miss', en('tactics.forecast.miss')],
    ]);
    const lethal = variant(
      fc({ ...SPEC_T3, killsMin: true, killsMax: true, minAfter: 0, maxAfter: 0 }),
      'lethal',
    );
    expect(lineIds(lethal), 'kills_min: the skull, and no status (a KO never lands one)').toEqual([
      'vs',
      'hit',
      'damage',
      'type',
      'stab',
      'flank',
      'guard',
      'skull',
    ]);
    const full = q(lineOf(lethal, 'skull'), '.tactics-skull');
    expect(
      [
        full.classList.contains('tactics-skull--full'),
        full.classList.contains('tactics-skull--hollow'),
        full.getAttribute('role'),
        full.getAttribute('aria-label'),
      ],
      'the full skull, an img labelled forecast.lethal',
    ).toEqual([true, false, 'img', en('tactics.forecast.lethal')]);
    const stand = variant(
      fc({ hit: 59, min: 37, max: 41, minAfter: 29, maxAfter: 17, firstStand: true }),
      'first stand',
    );
    expect(
      lineEntries(stand).slice(3),
      'Neutral, no flags: then the First-Stand line only',
    ).toEqual([['firstStand', en('tactics.forecast.firstStand')]]);
    const neither = variant(fc({ hit: 59, min: 37, max: 41, minAfter: 29, maxAfter: 17 }), 'none');
    expect(lineIds(neither), 'no kill, no status: no skull, no status line').toEqual([
      'vs',
      'hit',
      'damage',
    ]);
    const TYPES: readonly (readonly [RuleEffectiveness, readonly [number, number], string])[] = [
      ['SuperEffective', [2, 1], en('tactics.forecast.typeTimes', { num: 2 })],
      ['NotVeryEffective', [1, 2], en('tactics.forecast.typeOver', { num: 1, den: 2 })],
    ];
    for (const [eff, type, text] of TYPES) {
      const typed = variant(
        fc({ hit: 59, min: 37, max: 41, minAfter: 29, maxAfter: 17, eff, type }),
        `${eff} [${type.join(',')}]`,
      );
      expect(lineEntries(typed).slice(3), `${eff}: the type line from type_factor`).toEqual([
        ['type', text],
      ]);
    }
    const immune = variant(
      fc({
        hit: 59,
        min: 0,
        max: 0,
        minAfter: 10,
        maxAfter: 10,
        eff: 'Immune',
        type: [0, 1],
        stab: true,
        flank: true,
        guard: true,
      }),
      'Immune',
    );
    expect(lineEntries(immune).slice(3), 'Immune: No effect, and no STAB / flank / Guard').toEqual([
      ['type', en('tactics.forecast.typeImmune')],
    ]);

    // A click on wild 4's sprite (its live tile) while aiming at 3: re-aim at 4 and confirm.
    variant(T3, 'restored');
    click(q(k.root, '.tactics-unit[data-unit-id="4"] .tactics-sprite'));
    expect(k.sent, 'the click re-aims at 4 and confirms: ONE submit of skill 12 on 4').toEqual([
      {
        battleId: 1n,
        unitId: 1,
        entries: [{ tag: 'Skill', value: { skillId: 12, target: { tag: 'Unit', value: 4 } } }],
      },
    ]);

    // After a drafted Move the attacker is forecast from its DRAFTED tile.
    const d = make();
    d.fake.script.forecastFor = new Map([[3, T3]]);
    d.shell.render(tacVm('wild'));
    draftMove(d, c(1, 1), c(2, 1), 'drafted');
    const markD = d.fake.calls.length;
    aimSkill(d, c(1, 1), 12, 'drafted');
    expect(
      callsSince(d, markD, 'forecast').at(-1)?.args[0],
      'the attacker is rules.unit(unit 1`s row at its drafted (2,1)), never its live tile',
    ).toEqual(joinRow({ ...boardRow(vm.board, 1), pos: c(2, 1) }));

    // REV 6.2 C17: entering an aim whose forecast throws changes nothing.
    const a = make();
    a.shell.render(tacVm('wild'));
    openMenuAt(a, c(1, 1), 'atomic');
    choose(a, 'skills');
    menuTo(a, 'skill:12');
    const before = a.root.outerHTML;
    const boom = new Error('fake forecast: refused');
    a.fake.script.forecastThrow = boom;
    expect(
      thrown(() => pressA(a)),
      'choosing skill:12 throws the rules error',
    ).toBe(boom);
    expect(a.root.outerHTML, 'the frame is byte-identical').toBe(before);
    a.fake.script.forecastThrow = null;
    move(a, 'Down');
    expect(selectedRowId(a.root), 'still the Skills sub-list: Down walks (wraps) its rows').toBe(
      'skill:11',
    );
    expect(panelOf(a.root), 'and no panel exists').toBeNull();

    const r = make();
    r.fake.script.recruitTargets = [3];
    r.shell.render(tacVm('wild'));
    openMenuAt(r, c(1, 1), 'atomic recruit');
    choose(r, 'recruit');
    menuTo(r, 'bait:none');
    const beforeR = r.root.outerHTML;
    const boomR = new Error('fake recruitOdds: refused');
    r.fake.script.recruitOddsThrow = boomR;
    expect(
      thrown(() => pressA(r)),
      'choosing bait:none throws the rules error',
    ).toBe(boomR);
    expect(r.root.outerHTML, 'the frame is byte-identical').toBe(beforeR);
    r.fake.script.recruitOddsThrow = null;
    move(r, 'Down');
    expect(selectedRowId(r.root), 'still the bait sub-list: Down walks its rows').toBe('bait:43');
    expect(panelOf(r.root), 'and no panel exists').toBeNull();
  });

  it('BT11-4-PANEL-RECRUIT: aiming a Recruit shows vs, the rules` recruit percent, its line items as the rules give them and the bait — re-asked of recruitOdds with the target`s max HP and HP and the bait`s bonus whenever the bait (Left / Right) or the target (Up / Down) changes', () => {
    // WRONG IMPL KILLED: odds computed in TypeScript (a pct from the permille bonus, a base-8
    // literal, a sum of the line items: 13 + 0 + 23 is 36, the rules say 37); the bait bonus not
    // passed (bonus 150 for Lure Berry); the panel not re-asked on a bait or target change (unit 4
    // has its own HP 101 / 113 and its own answer); the bait line hard-coded or naming the item id.
    const units = tacUnits('wild').map((u) => {
      if (u.unitId === 3) return { ...u, maxHp: 97, curHp: 59 };
      if (u.unitId === 4) return { ...u, maxHp: 113, curHp: 101 };
      return u;
    });
    const k = make();
    k.fake.script.recruitTargets = [3, 4];
    k.fake.script.recruitOddsFor = new Map([
      [oddsKey(97, 59, 0), R3_0],
      [oddsKey(97, 59, BAIT.bonus), R3_150],
      [oddsKey(113, 101, BAIT.bonus), R4_150],
    ]);
    k.shell.render(tacVm('wild', { units }));
    openMenuAt(k, c(1, 1), 'recruit');
    choose(k, 'recruit');
    expect(panelOf(k.root), 'the bait sub-list: no panel').toBeNull();
    const mark = k.fake.calls.length;
    choose(k, 'bait:none');
    expect(k.shell.cursor, 'fixture: the recruit aim on wild 3').toEqual(c(5, 1));
    const panel = thePanel(k.root);
    expect([panel.getAttribute('role'), panel.getAttribute('aria-label')], 'the panel').toEqual([
      'group',
      en('tactics.forecast.label'),
    ]);
    expect(lineIds(panel), 'vs, recruit, recruitLines, bait').toEqual([
      'vs',
      'recruit',
      'recruitLines',
      'bait',
    ]);
    expect(lineEntries(panel), 'no bait: the rules` answer for (97, 59, 0)').toEqual([
      ['vs', en('tactics.forecast.vs', { unit: 'unit#3' })],
      ['recruit', en('tactics.forecast.recruit', { pct: 37 })],
      [
        'recruitLines',
        en('tactics.forecast.recruitLines', { base: 13, bait: 0, weakened: 23, pct: 37 }),
      ],
      ['bait', en('tactics.forecast.bait', { item: en('tactics.menu.noBait') })],
    ]);
    const odds = callsSince(k, mark, 'recruitOdds');
    expect(
      odds.length > 0 && odds.every((x) => canon(x.args) === canon([97, 59, 0])),
      'recruitOdds(3`s max HP 97, its HP 59, bonus 0)',
    ).toBe(true);
    expect(k.root.querySelectorAll('.tactics-tilde'), 'a live turn: no tilde').toHaveLength(0);
    expect(k.root.querySelector('.tactics-projected'), 'and no Projected wrapper').toBeNull();

    const markBait = k.fake.calls.length;
    move(k, 'Right');
    expect(
      lineEntries(thePanel(k.root)),
      'Right: bait 43 (Lure Berry), the bonus-150 answer',
    ).toEqual([
      ['vs', en('tactics.forecast.vs', { unit: 'unit#3' })],
      ['recruit', en('tactics.forecast.recruit', { pct: 67 })],
      [
        'recruitLines',
        en('tactics.forecast.recruitLines', { base: 13, bait: 19, weakened: 29, pct: 67 }),
      ],
      ['bait', en('tactics.forecast.bait', { item: BAIT.name })],
    ]);
    const oddsBait = callsSince(k, markBait, 'recruitOdds');
    expect(
      oddsBait.length > 0 && oddsBait.every((x) => canon(x.args) === canon([97, 59, BAIT.bonus])),
      're-asked with the bait`s bonus 150',
    ).toBe(true);

    const markTarget = k.fake.calls.length;
    move(k, 'Down');
    expect(k.shell.cursor, 'fixture: Down moves the recruit aim to wild 4').toEqual(c(5, 3));
    expect(lineEntries(thePanel(k.root)), 'unit 4: its own answer, the bait kept').toEqual([
      ['vs', en('tactics.forecast.vs', { unit: 'unit#4' })],
      ['recruit', en('tactics.forecast.recruit', { pct: 31 })],
      [
        'recruitLines',
        en('tactics.forecast.recruitLines', { base: 13, bait: 19, weakened: 11, pct: 31 }),
      ],
      ['bait', en('tactics.forecast.bait', { item: BAIT.name })],
    ]);
    const oddsTarget = callsSince(k, markTarget, 'recruitOdds');
    expect(
      oddsTarget.length > 0 &&
        oddsTarget.every((x) => canon(x.args) === canon([113, 101, BAIT.bonus])),
      're-asked with unit 4`s max HP 113 and HP 101',
    ).toBe(true);
  });

  it('BT11-4-PANEL-FROM-RULES: every number printed in the forecast panel — of an attack aim and of a recruit aim — is one the rules answered for that aim (the hit percent, the d3 pair, the factors; the four odds fields), never a difference, a sum, a design constant, the skill`s accuracy or an HP read off the rows', () => {
    // WRONG IMPL KILLED: any TypeScript arithmetic or literal in the panel — the damage spread
    // 41 - 37 = 4, the design flank 5/4 or Guard 3/4, skill 12's accuracy 79 as the hit percent, a
    // row HP (10), an unprinted trace field (29, 17, 151..167), the summed odds 36 or a base-8 literal.
    const k = make();
    k.fake.script.flank = true;
    k.fake.script.forecastFor = new Map([[3, T3]]);
    k.fake.script.recruitTargets = [3];
    k.fake.script.recruitOddsFor = new Map([[oddsKey(10, 10, 0), R3_0]]);
    k.shell.render(tacVm('wild'));
    aimSkill(k, c(1, 1), 12, 'from rules');
    const attack = digitRuns(thePanel(k.root));
    const ATTACK_NUMBERS = new Set(['59', '37', '41', '3', '2', '7', '5', '11', '13']);
    expect(
      attack.length,
      'ANTI-VACUITY: the attack panel prints its numbers',
    ).toBeGreaterThanOrEqual(9);
    for (const run of attack) {
      expect(
        ATTACK_NUMBERS.has(run),
        `"${run}" is one of the rules' numbers for this forecast`,
      ).toBe(true);
    }
    for (const banned of ['4', '79', '10', ...T3_UNPRINTED]) {
      expect(attack.includes(banned), `never ${banned}`).toBe(false);
    }
    expect(
      callsOf(k.fake.calls, 'forecast').length > 0,
      'the forecast was asked of the rules',
    ).toBe(true);

    pressB(k);
    pressB(k);
    choose(k, 'recruit');
    choose(k, 'bait:none');
    const recruit = digitRuns(thePanel(k.root));
    const RECRUIT_NUMBERS = new Set(['37', '13', '0', '23']);
    expect(
      recruit.length,
      'ANTI-VACUITY: the recruit panel prints its numbers',
    ).toBeGreaterThanOrEqual(5);
    for (const run of recruit) {
      expect(RECRUIT_NUMBERS.has(run), `"${run}" is one of the rules' odds fields`).toBe(true);
    }
    for (const banned of ['36', '8', '10']) {
      expect(recruit.includes(banned), `never ${banned}`).toBe(false);
    }
    expect(
      callsOf(k.fake.calls, 'recruitOdds').length > 0,
      'the odds were asked of the rules',
    ).toBe(true);
  });
});

describe('TacticsBattle: the Projected style (BT11.5)', () => {
  it('BT11-5-SHELL-PROJECTED: a pre-queued unit aims and is forecast on the projection up to its turn — a wild that acts first stands where its plan takes it (unless asleep, read from the live board) with its attack applied — while the danger read holds every enemy at its live tile with own READY or, instead, DRAFT plans applied, and the sprites stay live; the panel sits in a Projected wrapper with the label, the A1 assumption line and, in PvP, the enemies-hold line, each numeric line led by its own tilde node; a PvP enemy that acts first prints hit and a dash; a live aim is solid; a sprite click confirms at the projected tile; and the planning unit keeps its live row', () => {
    // WRONG IMPL KILLED: the forecast and the aims on the cost board (wild 3 at its live (5,1)
    // although its plan moves it before unit 2's turn); the projection's wild attack not applied
    // (unit 1 at 10 HP instead of 2); danger / intents on the projection (C6: wild 3 at (4,1) in the
    // danger query) or without own READY / DRAFT moves; the READY row applied beside the same
    // unit's draft (wild 3's HP drops to the READY Skill's 23 although the draft replaced it); the
    // wrapper keyed on anything but the pre-queue mode (a live aim wrapped, or a pre-queued one
    // solid); the tilde concatenated into the catalog text or set on a non-numeric line; the A1
    // tile computed off by one; a hidden PvP target still printing its damage, type or status, or
    // its numbers left in the markup; aiPlan asked in PvP; `blocked` read from the cost or danger
    // board (a wild the draft KOs would lose its asleep mark and be planned); a click on the live
    // sprite ignored because the aim sits on the projected tile (C11); the planning unit KO'd by
    // the projection greying its own menu (C10).
    const W3_PLAN: readonly QueuedActionRule[] = [
      { Move: { x: 4, y: 1, strides: 1 } },
      { Skill: { skill_id: 12, target: { Unit: 1 } } },
    ];
    const prequeue = { activeUnitId: 3, turnIdx: 1 } as const;
    const scriptA = (kit: Kit): void => {
      kit.fake.script.aiPlan = new Map<number, readonly QueuedActionRule[]>([[3, W3_PLAN]]);
      kit.fake.script.forecastFor = new Map([
        [1, T1],
        [3, T3],
        [4, T4],
      ]);
    };
    /** RB to unit 2 and aim skill 12 (the first aim: unit 3). */
    const aimFrom2 = (kit: Kit, label: string): void => {
      pressCycle(kit, 1);
      expect(kit.shell.selectedUnitId, `${label}: fixture: RB to unit 2 (pre-queue)`).toBe(2);
      aimSkill(kit, c(3, 2), 12, label);
    };
    const NUMERIC = new Set(['hit', 'damage', 'type', 'flank', 'guard', 'recruit', 'recruitLines']);
    /** Each numeric line leads with ONE aria-hidden tilde node; every other line (and a dash) none. */
    const expectTildes = (panel: Element, label: string): void => {
      for (const line of linesOf(panel)) {
        const id = line.getAttribute('data-line') ?? '';
        const tildes = line.querySelectorAll('.tactics-tilde');
        const numeric = NUMERIC.has(id) && lineText(line) !== EM_DASH;
        expect(
          tildes.length,
          `${label} ${id}: ${numeric ? 'ONE tilde node' : 'no tilde on a non-numeric or dashed line'}`,
        ).toBe(numeric ? 1 : 0);
        if (!numeric) continue;
        const first = line.firstChild;
        expect(
          first instanceof HTMLElement && first.classList.contains('tactics-tilde'),
          `${label} ${id}: its FIRST child is the tilde node`,
        ).toBe(true);
        const tilde = tildes[0] as HTMLElement;
        expect(
          [tilde.getAttribute('aria-hidden'), tilde.textContent],
          `${label} ${id}: aria-hidden, text U+007E`,
        ).toEqual(['true', TILDE]);
      }
    };
    const nullQueries = (kit: Kit, mark: number): Call[] =>
      callsSince(kit, mark, 'overlays').filter(
        (x) => (x.args[1] as OverlayQuery).selected === null,
      );

    // (A) PvE, wild 3's turn: its plan moves it to (4,1) and strikes unit 1 before unit 2 plans.
    const a = make();
    scriptA(a);
    const vmA = tacVm('wild', prequeue);
    a.shell.render(vmA);
    const markA = a.fake.calls.length;
    aimFrom2(a, '(A)');
    expect(a.shell.cursor, '(A) the aim is seated on wild 3 where its plan takes it').toEqual(
      c(4, 1),
    );
    const aims2 = callsSince(a, markA, 'targets').filter((x) => x.args[1] === 2);
    expect(aims2.length > 0, '(A) fixture: unit 2`s aims are asked of the rules').toBe(true);
    expect(
      aims2.every((x) => tileOf(x.args[0], 3) === canon(c(4, 1))),
      '(A) every aim question for caster 2 is asked of the AIM board: wild 3 at (4,1)',
    ).toBe(true);
    expect(
      aims2.every((x) => boardRow(x.args[0] as RulesBoard, 1).cur_hp === 2),
      '(A) with the wild`s attack applied: unit 1 at its min.hp_after 2',
    ).toBe(true);
    const fc2 = callsSince(a, markA, 'forecast').filter((x) => (x.args[0] as RulesUnit).id === 2);
    expect(
      fc2.length > 0 &&
        fc2.every(
          (x) =>
            (x.args[1] as RulesUnit).id === 3 &&
            canon((x.args[1] as RulesUnit).pos) === canon(c(4, 1)),
        ),
      '(A) unit 2`s forecast is on wild 3 at its projected (4,1)',
    ).toBe(true);
    const dangerA = nullQueries(a, markA);
    expect(dangerA.length > 0, '(A) fixture: the danger / intents query runs').toBe(true);
    expect(
      dangerA.every((x) => tileOf(x.args[0], 3) === canon(c(5, 1))),
      '(A) every danger / intents query holds wild 3 at its LIVE (5,1), never the projection',
    ).toBe(true);
    expect(
      gridCell(q(a.root, '.tactics-unit[data-unit-id="3"]')),
      '(A) wild 3`s sprite stays on its live tile',
    ).toEqual(['6', '2']);
    const wrap = q(a.root, '.tactics-dock .tactics-projected');
    expect(
      wrapParts(wrap),
      '(A) the wrapper: label, panel, assumption (PvE: no enemies line)',
    ).toEqual(['tactics-projected-label', 'tactics-forecast', 'tactics-projected-assumes']);
    expect(textOf(wrap, '.tactics-projected-label'), '(A) projected.label').toBe(
      en('tactics.projected.label'),
    );
    expect(
      textOf(wrap, '.tactics-projected-assumes'),
      '(A) projected.assumes: wild 3 at E2, (4,1) in A1 notation',
    ).toBe(en('tactics.projected.assumes', { unit: 'unit#3', tile: 'E2' }));
    const panelA = q(wrap, '.tactics-forecast');
    expect(lineIds(panelA), '(A) the T3 lines').toEqual([
      'vs',
      'hit',
      'damage',
      'type',
      'stab',
      'flank',
      'guard',
      'status',
    ]);
    expect(
      lineEntries(panelA),
      '(A) each line, its tilde node removed, is exactly the catalog string',
    ).toEqual(t3Lines());
    expectTildes(panelA, '(A)');
    const dockA = dockTexts(a.root);
    expect(dockA, '(A) the tilde is a text of its own').toContain(TILDE);
    expect(dockA, '(A) and the catalog hit line is another').toContain(
      en('tactics.forecast.hit', { pct: 59 }),
    );
    expect(
      dockA.some((t) => t.includes(TILDE) && t !== TILDE),
      '(A) the tilde is never concatenated into a text',
    ).toBe(false);
    move(a, 'Down');
    expect(a.shell.cursor, '(A) fixture: Down aims at wild 4').toEqual(c(5, 3));
    click(q(a.root, '.tactics-unit[data-unit-id="3"] .tactics-sprite'));
    expect(
      stripActions(a.root),
      '(A) a click on wild 3`s sprite (its live tile) re-aims at 3 and confirms: appended',
    ).toEqual(['Skill']);
    expect(a.sent, '(A) pre-queued: nothing sent yet').toEqual([]);
    pressStart(a);
    expect(a.sent, '(A) the appended Skill is bound to wild 3').toEqual([
      { battleId: 1n, unitId: 2, entries: [W_SKILL_12_ON_3] },
    ]);

    // (A, fr) The wrapper's texts in French (C16).
    setLocale('fr');
    const FRC = CATALOG_FR as unknown as Record<string, unknown>;
    const fr = make();
    scriptA(fr);
    fr.shell.render(vmA);
    aimFrom2(fr, '(A, fr)');
    const frTexts = nodeTexts(q(fr.root, '.tactics-dock .tactics-projected'));
    setLocale('en');
    const closure = (
      cat: Record<string, unknown>,
      key: string,
      params: Record<string, unknown>,
    ): string => {
      const fn = cat[key];
      return typeof fn === 'function'
        ? (fn as (p: Record<string, unknown>) => string)(params)
        : `${key} is missing`;
    };
    const PARAMS: readonly (readonly [string, Record<string, unknown>])[] = [
      ['tactics.forecast.vs', { unit: 'unit#3' }],
      ['tactics.forecast.hit', { pct: 59 }],
      ['tactics.forecast.damage', { min: 37, max: 41 }],
      ['tactics.forecast.typeOver', { num: 3, den: 2 }],
      ['tactics.forecast.flank', { num: 7, den: 5 }],
      ['tactics.forecast.guard', { num: 11, den: 13 }],
      ['tactics.projected.assumes', { unit: 'unit#3', tile: 'E2' }],
    ];
    const frAllowed = new Set<string>([TILDE]);
    for (const v of Object.values(FRC)) if (typeof v === 'string') frAllowed.add(v);
    for (const [key, params] of PARAMS) frAllowed.add(closure(FRC, key, params));
    frAllowed.add(
      closure(FRC, 'tactics.forecast.status', { status: FRC['tactics.status.poison'] }),
    );
    const english = [
      ...Object.entries(EN)
        .filter(([key, v]) => typeof v === 'string' && v !== FRC[key])
        .map(([, v]) => v as string),
      ...PARAMS.map(([key, params]) => closure(EN, key, params)),
    ];
    expect(
      frTexts.length,
      '(A, fr) ANTI-VACUITY: the wrapper painted its texts',
    ).toBeGreaterThanOrEqual(10);
    for (const t of frTexts) {
      expect(
        frAllowed.has(t),
        `(A, fr) "${t}" is a French catalog value or closure, or the tilde`,
      ).toBe(true);
      expect(english.includes(t), `(A, fr) "${t}" is not English`).toBe(false);
    }

    // (A, asleep) The same, wild 3 blocked (block_pct 100 on the live board): it never acts.
    const b = make();
    scriptA(b);
    b.fake.script.intents = [{ unit: 3, plan: W3_PLAN, exhausted: false, block_pct: 100 }];
    b.shell.render(vmA);
    aimFrom2(b, '(A, asleep)');
    expect(b.shell.cursor, '(A, asleep) wild 3 holds: the aim on its live (5,1)').toEqual(c(5, 1));
    expect(
      textOf(b.root, '.tactics-dock .tactics-projected-assumes'),
      '(A, asleep) the assumption names F2',
    ).toBe(en('tactics.projected.assumes', { unit: 'unit#3', tile: 'F2' }));
    expect(
      callsOf(b.fake.calls, 'targets')
        .filter((x) => x.args[1] === 2)
        .every((x) => tileOf(x.args[0], 3) === canon(c(5, 1))),
      '(A, asleep) every aim question for caster 2 holds wild 3 at (5,1)',
    ).toBe(true);
    expect(
      callsOf(b.fake.calls, 'aiPlan').filter((x) => x.args[1] === 3),
      '(A, asleep) the blocked wild is never asked for a plan',
    ).toEqual([]);

    // (B) PvP: units 3 / 4 are the opponent's; 3 acts before 2 with a secret plan, 4 after.
    const p = make();
    scriptA(p);
    p.shell.render(tacVm('pvp', prequeue));
    aimFrom2(p, '(B)');
    expect(p.shell.cursor, '(B) fixture: the aim on unit 3, frozen at (5,1)').toEqual(c(5, 1));
    expect(callsOf(p.fake.calls, 'aiPlan'), '(B) PvP: aiPlan is never asked').toEqual([]);
    const wrapP = q(p.root, '.tactics-dock .tactics-projected');
    expect(wrapParts(wrapP), '(B) the wrapper ends with the enemies-hold line').toEqual([
      'tactics-projected-label',
      'tactics-forecast',
      'tactics-projected-assumes',
      'tactics-projected-enemies',
    ]);
    expect(textOf(wrapP, '.tactics-projected-enemies'), '(B) projected.enemiesHold').toBe(
      en('tactics.projected.enemiesHold'),
    );
    expect(textOf(wrapP, '.tactics-projected-assumes'), '(B) unit 3 assumed at F2').toBe(
      en('tactics.projected.assumes', { unit: 'unit#3', tile: 'F2' }),
    );
    const panelP = q(wrapP, '.tactics-forecast');
    expect(
      lineEntries(panelP),
      '(B) a hidden target: exactly vs, hit and a damage line that is only U+2014',
    ).toEqual([
      ['vs', en('tactics.forecast.vs', { unit: 'unit#3' })],
      ['hit', en('tactics.forecast.hit', { pct: 59 })],
      ['damage', EM_DASH],
    ]);
    expectTildes(panelP, '(B)');
    const markup: readonly string[] = wrapP.outerHTML.match(/\d+/g) ?? [];
    for (const hidden of ['37', '41', ...T3_UNPRINTED]) {
      expect(
        markup.includes(hidden),
        `(B) the hidden ${hidden} appears nowhere in the wrapper`,
      ).toBe(false);
    }
    move(p, 'Down');
    expect(p.shell.cursor, '(B) fixture: Down aims at unit 4').toEqual(c(5, 3));
    const panelP4 = thePanel(p.root);
    expect(lineEntries(panelP4), '(B) unit 4 acts after 2: its forecast in full').toEqual(
      t4Lines(),
    );
    expectTildes(panelP4, '(B, unit 4)');

    // (C) A live aim renders solid: no wrapper, no tilde, no assumption.
    const l = make();
    l.fake.script.forecastFor = new Map([[3, T3]]);
    l.shell.render(tacVm('wild'));
    aimSkill(l, c(1, 1), 12, '(C)');
    expect(thePanel(l.root).closest('.tactics-projected'), '(C) a live aim: no wrapper').toBeNull();
    expect(
      [
        l.root.querySelectorAll('.tactics-tilde').length,
        l.root.querySelectorAll('.tactics-projected-assumes').length,
      ],
      '(C) no tilde and no assumption line',
    ).toEqual([0, 0]);

    // (D) Unit 1's READY row, then a DRAFT over it, on the danger board.
    const dd = make();
    dd.shell.render(
      tacVm('wild', {
        ...prequeue,
        readyPlans: readyOf([
          [
            1,
            [
              { Move: { x: 2, y: 1, strides: 1 } },
              { Skill: { skill_id: 12, target: { Unit: 3 } } },
              'EndTurn',
            ],
          ],
        ]),
      }),
    );
    const markD = dd.fake.calls.length;
    aimFrom2(dd, '(D)');
    const dangerD = nullQueries(dd, markD);
    expect(
      dangerD.some(
        (x) =>
          tileOf(x.args[0], 1) === canon(c(2, 1)) &&
          boardRow(x.args[0] as RulesBoard, 3).cur_hp === FORECAST.min.hp_after,
      ),
      '(D) the danger board carries unit 1`s READY row: at (2,1), its Skill on 3 applied',
    ).toBe(true);
    pressCycle(dd, -1);
    expect(dd.shell.selectedUnitId, '(D) fixture: back on unit 1').toBe(1);
    draftMove(dd, c(1, 1), c(3, 1), '(D) unit 1 drafts over its READY row');
    expect(stripActions(dd.root), '(D) fixture: unit 1`s draft').toEqual(['Move']);
    const markD2 = dd.fake.calls.length;
    aimFrom2(dd, '(D, drafted)');
    const dangerD2 = nullQueries(dd, markD2);
    expect(
      dangerD2.some((x) => tileOf(x.args[0], 1) === canon(c(3, 1))),
      '(D) with a draft the danger board uses the DRAFT: unit 1 at (3,1)',
    ).toBe(true);
    expect(
      dangerD2.some(
        (x) =>
          tileOf(x.args[0], 1) === canon(c(2, 1)) ||
          boardRow(x.args[0] as RulesBoard, 3).cur_hp !== 10,
      ),
      '(D) never the READY row beside it: no (2,1), no READY Skill on wild 3',
    ).toBe(false);

    // (D, asleep) Unit 2 drafts a KO of wild 3; wild 3 is asleep on the LIVE board.
    const z = make();
    const BLOCK = new Map([[3, 100]]);
    z.fake.script.intents = (board) =>
      board.units
        .filter((u) => u.wild_index !== null && u.state === 'Active')
        .map(
          (u): Intent => ({
            unit: u.id,
            plan: END_ONLY,
            exhausted: false,
            block_pct: BLOCK.get(u.id) ?? 0,
          }),
        );
    z.fake.script.aiPlan = new Map<number, readonly QueuedActionRule[]>([[3, W3_PLAN]]);
    z.fake.script.forecastFor = new Map([
      [3, fc({ ...SPEC_T3, killsMin: true, killsMax: true, minAfter: 0, maxAfter: 0 })],
    ]);
    z.shell.render(tacVm('wild', prequeue));
    aimFrom2(z, '(D, asleep)');
    pressA(z);
    expect(
      stripActions(z.root),
      '(D, asleep) fixture: unit 2 drafts Skill 12 on wild 3 (KO`d on its cost board)',
    ).toEqual(['Skill']);
    openMenuAt(z, c(3, 2), '(D, asleep) another frame');
    pressB(z);
    expect(
      callsOf(z.fake.calls, 'aiPlan').filter((x) => x.args[1] === 3),
      '(D, asleep) wild 3 is read asleep from the LIVE board and never planned',
    ).toEqual([]);

    // (E) Wild 3's plan KOs unit 2 before its turn: unit 2 keeps its live row on the aim board.
    const e = make();
    e.fake.script.aiPlan = new Map<number, readonly QueuedActionRule[]>([
      [3, [{ Skill: { skill_id: 12, target: { Unit: 2 } } }]],
    ]);
    e.fake.script.forecastFor = new Map([
      [
        2,
        fc({
          hit: 131,
          min: 137,
          max: 139,
          minAfter: 0,
          maxAfter: 0,
          killsMin: true,
          killsMax: true,
        }),
      ],
    ]);
    e.shell.render(tacVm('wild', prequeue));
    pressCycle(e, 1);
    openMenuAt(e, c(3, 2), '(E)');
    expect(
      menuRow(e.root, 'skills').getAttribute('aria-disabled'),
      '(E) its Skills row stays enabled',
    ).not.toBe('true');
    choose(e, 'skills');
    expect(
      menuRow(e.root, 'skill:12').getAttribute('aria-disabled'),
      '(E) and skill 12 is offered enabled',
    ).not.toBe('true');

    // (F) C7: a Caster-origin aim that hits nobody (every enemy KO'd) — PvP, pre-queued: the
    // wrapper holds the label, the panel with its label and NO line, no assumption, the enemies line.
    const ko34 = tacUnits('pvp').map((u) =>
      u.unitId === 3 || u.unitId === 4 ? { ...u, state: 'Fainted' as const, curHp: 0 } : u,
    );
    const g = make();
    g.shell.render(tacVm('pvp', { units: ko34, activeUnitId: null, turnIdx: 1 }));
    pressCycle(g, 1);
    expect(g.shell.selectedUnitId, '(F) fixture: unit 2 pre-queues').toBe(2);
    aimSkill(g, c(3, 2), 11, '(F)');
    const wrapF = q(g.root, '.tactics-dock .tactics-projected');
    expect(wrapParts(wrapF), '(F) label, panel, enemies-hold — no assumption line').toEqual([
      'tactics-projected-label',
      'tactics-forecast',
      'tactics-projected-enemies',
    ]);
    const panelF = q(wrapF, '.tactics-forecast');
    expect(panelF.getAttribute('aria-label'), '(F) the panel keeps its label').toBe(
      en('tactics.forecast.label'),
    );
    expect(lineIds(panelF), '(F) and holds no line').toEqual([]);
  });
});

describe('TacticsBattle: the controller map (BT11.6)', () => {
  it('BT11-6-SHELL-MAP: the danger op toggles the overlay and its dock button`s aria-pressed; the cycle op is cycleUnit and closes an open menu or aim; the D-pad walks the menu while it is open and the tile cursor otherwise, never off the board; B during playback skips first and leaves the draft, the next B pops', () => {
    // WRONG IMPL KILLED: X / LB / RB unwired (BT11.6); the dock button's pressed state stale; a
    // cycle that differs from cycleUnit (own Active units, input order, wrapping) or leaves the
    // previous unit's menu / aim open (A on the next unit would confirm the old aim); the D-pad
    // moving the tile cursor under an open menu; a cursor that leaves the board; B during playback
    // that also pops the chip (the player loses a step to a skip).
    const k = make();
    k.shell.render(tacVm('wild'));
    const dangerBtn = (): HTMLElement => q(k.root, '.tactics-dock-danger');
    expect(dangerBtn().getAttribute('aria-pressed'), 'off at first').toBe('false');
    pressX(k);
    expect(k.shell.dangerOn, 'X: on').toBe(true);
    expect(dangerBtn().getAttribute('aria-pressed'), 'the button is pressed').toBe('true');
    pressX(k);
    expect(k.shell.dangerOn, 'X again: off').toBe(false);
    expect(dangerBtn().getAttribute('aria-pressed')).toBe('false');

    const units = [...tacUnits('wild'), unit({ unitId: 6, x: 0, y: 4 })];
    const a = make();
    const twin = make();
    a.shell.render(tacVm('wild', { units }));
    twin.shell.render(tacVm('wild', { units }));
    for (const dir of [1, 1, 1, -1, -1, 1] as const) {
      pressCycle(a, dir);
      twin.shell.cycleUnit(dir);
      expect([a.shell.selectedUnitId, a.shell.cursor], `cycle ${dir} is cycleUnit(${dir})`).toEqual(
        [twin.shell.selectedUnitId, twin.shell.cursor],
      );
    }

    const m = make();
    m.shell.render(tacVm('wild'));
    openMenuAt(m, c(1, 1), 'map');
    pressCycle(m, 1);
    expect(menuOf(m.root), 'RB closes the open menu').toBeNull();
    expect(m.shell.selectedUnitId, 'and selects unit 2').toBe(2);
    pressCycle(m, -1);
    openMenuAt(m, c(1, 1), 'map');
    menuTo(m, 'move');
    pressA(m);
    pressCycle(m, 1);
    expect(m.shell.selectedUnitId, 'RB out of the Move aim').toBe(2);
    expect(m.shell.cursor, 'seated on unit 2').toEqual(c(3, 2));
    pressA(m);
    expect(menuOf(m.root), 'A now opens unit 2`s menu: the aim is gone').not.toBeNull();
    expect(stripActions(m.root), 'and no Move was confirmed').toEqual([]);
    const at = m.shell.cursor;
    move(m, 'Down');
    expect(selectedRowId(m.root), 'Down walks the open menu').toBe('skills');
    expect(m.shell.cursor, 'not the tile cursor').toEqual(at);
    pressB(m);
    expect(menuOf(m.root), 'fixture: closed').toBeNull();
    move(m, 'Down');
    expect(m.shell.cursor, 'closed: Down moves the tile cursor').toEqual(c(3, 3));
    for (let i = 0; i < 10; i += 1) move(m, 'Right');
    for (let i = 0; i < 10; i += 1) move(m, 'Down');
    expect(m.shell.cursor, 'the far corner, never past it').toEqual(c(6, 4));
    for (let i = 0; i < 10; i += 1) move(m, 'Left');
    for (let i = 0; i < 10; i += 1) move(m, 'Up');
    expect(m.shell.cursor, 'the near corner, never past it').toEqual(c(0, 0));

    const p = make();
    p.shell.render(tacVm('wild'));
    draftMove(p, c(1, 1), c(2, 1), 'playback');
    expect(stripActions(p.root), 'fixture: a Move chip').toEqual(['Move']);
    p.shell.ingest([executed()]);
    expect(isPlaying(p.root), 'fixture: a beat is playing').toBe(true);
    pressB(p);
    expect(isPlaying(p.root), 'the first B skips the playback').toBe(false);
    expect(stripActions(p.root), 'and leaves the draft').toEqual(['Move']);
    pressB(p);
    expect(stripActions(p.root), 'the next B pops the chip').toEqual([]);
    expect(p.sent, 'none of it sends').toEqual([]);
  });

  it('BT11-6-POINTER-MIRROR: a click on a menu row is A on it, a click on an own unit selects it and opens its menu, a click on a band tile in the Move aim confirms it (elsewhere it only moves the cursor), and three labelled dock buttons toggle danger and cycle to the previous / next unit', () => {
    // WRONG IMPL KILLED (REV 5 A35): rows that only the keyboard can press (BT11.6: "keyboard and
    // pointer mirror it"); a unit click that only moves the cursor; a band click that does nothing,
    // or an off-band click that drafts; danger / cycling reachable only by X / LB / RB (the router
    // swallows X today, A22: the dock button is its only working path); unlabelled dock buttons; a
    // tile click that toggles danger.
    const k = make();
    k.shell.render(tacVm('wild'));
    click(q(k.root, '.tactics-unit[data-unit-id="1"] .tactics-sprite'));
    expect(menuOf(k.root), 'a click on the own unit opens its menu').not.toBeNull();
    click(menuRow(k.root, 'end'));
    expect(k.sent, 'a click on the End row is A on it').toEqual([
      { battleId: 1n, unitId: 1, entries: [W_END] },
    ]);
    expect(menuOf(k.root), 'and the menu closes').toBeNull();
    click(q(k.root, '.tactics-unit[data-unit-id="2"] .tactics-sprite'));
    expect(k.shell.selectedUnitId, 'a click on another own unit selects it').toBe(2);
    expect(rowIds(k.root), 'and opens ITS (pre-queue) menu').toContain('submit');

    const a = make();
    a.shell.render(tacVm('wild'));
    click(q(a.root, '.tactics-unit[data-unit-id="1"] .tactics-sprite'));
    click(menuRow(a.root, 'move'));
    expect(tileHas(a.root, c(2, 1), 'tactics-tile--reach1'), 'the row click entered the aim').toBe(
      true,
    );
    click(tileAt(a.root, c(1, 3)));
    expect(a.shell.cursor, 'a click off the band moves the cursor').toEqual(c(1, 3));
    expect(stripActions(a.root), 'and drafts nothing').toEqual([]);
    click(tileAt(a.root, c(2, 1)));
    expect(stripActions(a.root), 'a click on a band tile confirms the Move').toEqual(['Move']);
    expect(ghosts(a.root), 'with its ghost').toHaveLength(1);
    expect(a.sent, 'and sends nothing').toEqual([]);

    const d = make();
    d.shell.render(tacVm('wild'));
    const btn = (cls: string): HTMLElement => q(d.root, `.tactics-dock-buttons .${cls}`);
    const DOCK: Readonly<Record<string, string>> = {
      'tactics-dock-danger': en('tactics.dock.danger'),
      'tactics-dock-prev': en('tactics.dock.prevUnit'),
      'tactics-dock-next': en('tactics.dock.nextUnit'),
    };
    for (const [cls, label] of Object.entries(DOCK)) {
      expect(btn(cls).tagName, `${cls}: a button`).toBe('BUTTON');
      expect(named(btn(cls), label), `${cls}: labelled ${label}`).toBe(true);
    }
    click(btn('tactics-dock-danger'));
    expect(d.shell.dangerOn, 'the danger button toggles it on').toBe(true);
    expect(btn('tactics-dock-danger').getAttribute('aria-pressed'), 'pressed').toBe('true');
    click(btn('tactics-dock-next'));
    expect(d.shell.selectedUnitId, 'next unit').toBe(2);
    click(btn('tactics-dock-prev'));
    expect(d.shell.selectedUnitId, 'previous unit').toBe(1);
    click(tileAt(d.root, c(4, 4)));
    expect(d.shell.dangerOn, 'a tile click never toggles danger').toBe(true);
    expect(d.shell.selectedUnitId, 'nor cycles').toBe(1);
  });

  it('BT11-6-SELECT-FOLLOWS-TURN: when the active unit becomes an own unit the render selects it with the cursor on its tile and closes another unit`s open menu; a foe`s turn leaves the selection alone, and a re-render naming the same active unit keeps a selection the player cycled', () => {
    // WRONG IMPL KILLED (REV 5 A28): the first own unit selected on a turn that is the second's
    // (the player plans the wrong monster); the old unit's menu left open over the new turn; a foe's
    // turn grabbing or clearing the selection; a level-triggered follow that yanks the selection
    // back on every subscription batch while the player pre-queues another unit.
    const units = [
      unit({ unitId: 1, x: 1, y: 1 }),
      unit({ unitId: 2, x: 3, y: 2 }),
      foe({ unitId: 3, x: 5, y: 1 }),
    ];
    const at = (activeUnitId: number, turnIdx: number): TacticsBattleVM =>
      vmOf({ units, initiative: [2, 1, 3], nextInitiative: [], activeUnitId, turnIdx });
    const k = make();
    k.shell.render(at(2, 0));
    expect(k.shell.selectedUnitId, 'unit 2 is waiting: selected').toBe(2);
    expect(k.shell.cursor, 'the cursor on its tile').toEqual(c(3, 2));
    openMenuAt(k, c(3, 2), 'unit 2');
    k.shell.render(at(1, 1));
    expect(k.shell.selectedUnitId, 'unit 1`s turn: selected').toBe(1);
    expect(k.shell.cursor, 'the cursor on its tile').toEqual(c(1, 1));
    expect(menuOf(k.root), 'unit 2`s menu is closed').toBeNull();
    k.shell.cycleUnit(1);
    expect(k.shell.selectedUnitId, 'fixture: the player cycles to unit 2').toBe(2);
    k.shell.render(at(1, 1));
    expect(k.shell.selectedUnitId, 'the same active unit again: the player`s choice stands').toBe(
      2,
    );
    k.shell.render(at(3, 2));
    expect(k.shell.selectedUnitId, 'a foe`s turn leaves it alone').toBe(2);
  });

  it('an input whose paint throws leaves hint() as it was, and the same input pressed again changes it [rb-184 C2.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'hint');
    choose(k, 'move');
    cursorTo(k, c(2, 1));
    const before = { ...k.shell.hint() };
    expect(before.undo, 'fixture: nothing drafted yet').toBe(false);

    // The dock's children are swapped last in a paint, after every rules call.
    const boom = new Error('the dock paint failed');
    const swap = vi.spyOn(q(k.root, '.tactics-dock'), 'replaceChildren');
    swap.mockImplementationOnce(() => {
      throw boom;
    });
    const err = thrown(() => pressA(k));
    swap.mockRestore();
    expect(err, 'the paint`s error propagates').toBe(boom);
    expect(k.shell.hint(), 'the hint of before the input').toEqual(before);

    pressA(k);
    expect(stripActions(k.root), 'the same A drafts the Move').toEqual(['Move']);
    expect(k.shell.hint().undo, 'and B now undoes it').toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// bt-12 B (BT12.1 / BT12.2): reset, release and the "Still there?" countdown on the shell
// ---------------------------------------------------------------------------------------------
//
// SOURCE OF TRUTH: plan memory/projects/monster-realm-bt-12-plan-b.md §2.8 (setCountdown, reset) and
// REV B2.3 (release). RED REASON: the three methods are API-freeze no-ops.

/** The drafted / READY chips the strip shows, by their `data-action`. */
const bt12Chips = (root: HTMLElement): string[] =>
  [...root.querySelectorAll('.tactics-strip .tactics-chip[data-action]')].map(
    (el) => el.getAttribute('data-action') ?? '',
  );
const bt12Countdowns = (root: HTMLElement): HTMLElement[] => [
  ...root.querySelectorAll<HTMLElement>('.tactics-countdown'),
];
const bt12Tags = (k: Kit): string[][] => k.sent.map((s) => s.entries.map((e) => e.tag));

describe('TacticsBattle: reset, release and the countdown (bt-12 B)', () => {
  it('reset() forgets the battle: a render of the SAME battle afterwards re-selects the active own unit on its tile with no cursor memory, no danger, no open menu, no draft, an empty ticker and no playback, and the next commit for that unit is sent again [BT12-1-SHELL-RESET]', () => {
    // WRONG IMPL KILLED: the API-freeze no-op (a reconnect keeps the in-flight key of a submit the
    // dropped link lost: the unit's turn is locked until the round changes — plan §2.8); a reset
    // that only clears `#battleId` lazily but keeps the in-flight map (the startBattle path must
    // run on the next render); a reset that clears the ticker but not the playback (the root stays
    // `--playing` and B keeps skipping) or the reverse; the cursor memory, the danger toggle, the
    // menu mode, the drafts or the cycled selection carried over (the re-seeded battle opens on
    // stale planning state); a reset that hides or shows the view (the frame owner is main.ts's).
    const k = make();
    k.shell.render(vmOf());
    expect(k.shell.selectedUnitId, 'fixture: unit 1 waits and is selected').toBe(1);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(bt12Tags(k), 'fixture: Start ends unit 1`s live turn').toEqual([['EndTurn']]);
    k.shell.render(vmOf());
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'control: the same turn key is held across a plain render').toHaveLength(1);

    // Planning state worth forgetting: a drafted Move, a remembered cursor, danger on, a cycled
    // selection with its menu open, and a ticker line still playing.
    k.shell.applyBattleOp({ kind: 'activate' });
    click(q(k.root, '.tactics-menu-row[data-row="move"]'));
    k.shell.applyBattleOp({ kind: 'move', dir: 'Right' });
    k.shell.applyBattleOp({ kind: 'activate' });
    expect(bt12Chips(k.root), 'fixture: a Move is drafted for unit 1').toEqual(['Move']);
    k.shell.applyBattleOp({ kind: 'move', dir: 'Down' });
    expect(k.shell.cursor, 'fixture: unit 1`s cursor is remembered at (2,2)').toEqual(c(2, 2));
    k.shell.toggleDanger();
    k.shell.cycleUnit(1);
    k.shell.applyBattleOp({ kind: 'activate' });
    expect(k.shell.selectedUnitId, 'fixture: unit 2 is selected').toBe(2);
    expect(k.root.querySelector('.tactics-menu'), 'fixture: unit 2`s menu is open').not.toBeNull();
    k.shell.ingest([roundEnded(2)]);
    expect(tickerTexts(k.root), 'fixture: one ticker line').toHaveLength(1);
    expect(k.root.classList.contains('tactics-battle--playing'), 'fixture: playing').toBe(true);

    k.shell.reset();
    expect(k.shell.visible, 'reset neither hides nor shows').toBe(true);
    k.shell.render(vmOf());
    expect(k.shell.selectedUnitId, 'the waiting own unit is selected afresh').toBe(1);
    expect(k.shell.cursor, 'on its own tile').toEqual(c(1, 1));
    expect(k.shell.dangerOn, 'danger is off').toBe(false);
    expect(k.root.querySelector('.tactics-menu'), 'no menu is open').toBeNull();
    expect(bt12Chips(k.root), 'unit 1`s draft is gone').toEqual([]);
    expect(tickerTexts(k.root), 'the ticker is empty').toEqual([]);
    expect(k.root.classList.contains('tactics-battle--playing'), 'nothing plays').toBe(false);
    k.shell.cycleUnit(1);
    k.shell.cycleUnit(-1);
    expect(k.shell.cursor, 'the cursor memory is gone: unit 1 returns to its tile').toEqual(
      c(1, 1),
    );
    k.shell.applyBattleOp({ kind: 'start' });
    expect(bt12Tags(k), 'the in-flight key is gone: Start sends again').toEqual([
      ['EndTurn'],
      ['EndTurn'],
    ]);
    expect(k.sent[1]?.unitId, 'for unit 1').toBe(1);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'and the new send holds the key again').toHaveLength(2);
  });

  it('release(unitId) lets the next commit for that unit go out on the SAME turn key; a release of another unit, or before any render, changes nothing [BT12-1-SHELL-RELEASE]', () => {
    // WRONG IMPL KILLED: the API-freeze no-op (a REJECTED submit_queue — a stale turn, a race —
    // locks the unit's turn until the turn key changes: REV B2.3); a release that clears EVERY
    // unit's key (another unit's refusal would let unit 1 double-send); a release that also
    // re-sends by itself (the player must press again); a release that throws before a render.
    const early = make();
    expect(() => early.shell.release(1), 'a release before any render is harmless').not.toThrow();

    const k = make();
    k.shell.render(vmOf());
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'fixture: the first commit').toHaveLength(1);
    k.shell.release(2);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'releasing ANOTHER unit leaves unit 1 held').toHaveLength(1);
    k.shell.release(1);
    expect(k.sent, 'a release sends nothing by itself').toHaveLength(1);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(bt12Tags(k), 'after release(1) the same turn key commits again').toEqual([
      ['EndTurn'],
      ['EndTurn'],
    ]);
    expect(
      k.sent.map((s) => s.unitId),
      'both for unit 1',
    ).toEqual([1, 1]);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'the resend holds the key again').toHaveLength(2);
    k.shell.release(1);
    k.shell.release(1);
    k.shell.applyBattleOp({ kind: 'start' });
    expect(k.sent, 'a double release still allows one send per press').toHaveLength(3);
  });

  it('setCountdown(n) paints ONE .tactics-countdown in the field after the banner with the catalog`s "Still there?" line; the same value writes nothing, a render and a cursor move keep the node, null, hide() and a new battle remove it, and after hide() the same value paints again; French reads French [BT12-1-SHELL-COUNTDOWN]', () => {
    // WRONG IMPL KILLED: the API-freeze no-op; a node appended per call (two lines after two
    // frames); a same-value call that rewrites the text (the pump runs every frame); `#commit`
    // rebuilding the field and dropping the node (it would vanish on every subscription batch and
    // reappear only on the next whole second — R5); the line placed outside the field or before the
    // banner, or as the root's last child (the dock must stay last); a literal English line; null
    // that blanks but keeps the node; hide() or a new battle leaving a stale countdown; a memo that
    // survives hide() (the same seconds on the next show paint nothing).
    const k = make();
    k.shell.render(vmOf());
    expect(bt12Countdowns(k.root), 'none before setCountdown').toHaveLength(0);
    k.shell.setCountdown(42);
    expect(bt12Countdowns(k.root), 'one countdown').toHaveLength(1);
    const node = bt12Countdowns(k.root)[0] as HTMLElement;
    expect(node.textContent, 'the catalog line for 42').toBe(
      en('tactics.clock.stillThere', { s: 42 }),
    );
    expect(q(k.root, '.tactics-field').contains(node), 'inside the field').toBe(true);
    expect(precedes(q(k.root, '.tactics-banner'), node), 'after the banner').toBe(true);
    expect(k.root.lastElementChild, 'the dock stays the last band').toBe(
      q(k.root, '.tactics-dock'),
    );

    node.textContent = 'sentinel';
    k.shell.setCountdown(42);
    expect(bt12Countdowns(k.root), 'still one').toHaveLength(1);
    expect(bt12Countdowns(k.root)[0], 'the same node').toBe(node);
    expect(node.textContent, 'the same value wrote nothing').toBe('sentinel');
    k.shell.setCountdown(41);
    expect(bt12Countdowns(k.root)[0], 'a new value reuses the node').toBe(node);
    expect(node.textContent, 'and rewrites it').toBe(en('tactics.clock.stillThere', { s: 41 }));

    k.shell.render(vmOf({ round: 2, turnIdx: 1 }));
    expect(bt12Countdowns(k.root), 'a render keeps one line').toHaveLength(1);
    expect(bt12Countdowns(k.root)[0], 'the same node (#commit never touches it)').toBe(node);
    expect(node.textContent, 'with its text').toBe(en('tactics.clock.stillThere', { s: 41 }));
    k.shell.applyBattleOp({ kind: 'move', dir: 'Right' });
    k.shell.toggleDanger();
    expect(bt12Countdowns(k.root), 'a cursor move and a repaint keep one line').toHaveLength(1);
    expect(bt12Countdowns(k.root)[0], 'the same node').toBe(node);

    k.shell.setCountdown(null);
    expect(bt12Countdowns(k.root), 'null removes it').toHaveLength(0);
    k.shell.setCountdown(7);
    expect(
      bt12Countdowns(k.root).map((n) => n.textContent),
      'back at 7',
    ).toEqual([en('tactics.clock.stillThere', { s: 7 })]);
    k.shell.hide();
    expect(bt12Countdowns(k.root), 'hide() removes it').toHaveLength(0);
    k.shell.show();
    expect(bt12Countdowns(k.root), 'a fresh show paints none by itself').toHaveLength(0);
    k.shell.setCountdown(7);
    expect(
      bt12Countdowns(k.root).map((n) => n.textContent),
      'the same 7 after hide() paints again (the memo was reset)',
    ).toEqual([en('tactics.clock.stillThere', { s: 7 })]);

    k.shell.render(vmOf({ battleId: 2n }));
    expect(bt12Countdowns(k.root), 'a new battle clears it').toHaveLength(0);

    setLocale('fr');
    k.shell.setCountdown(8);
    const FR = CATALOG_FR as unknown as Record<string, unknown>;
    const frLine = (FR['tactics.clock.stillThere'] as (p: Record<string, unknown>) => string)({
      s: 8,
    });
    expect(
      bt12Countdowns(k.root).map((n) => n.textContent),
      'French reads French',
    ).toEqual([frLine]);
    expect(frLine, 'fixture: the French line differs').not.toBe(
      en('tactics.clock.stillThere', { s: 8 }),
    );
  });
});

// ---------------------------------------------------------------------------------------------
// bt-12 B (BT12.5): a live commit that leaves the turn open re-arms when its execution lands
// ---------------------------------------------------------------------------------------------
//
// SOURCE OF TRUTH: spec BT12.5 (move + attack with the forecast, weaken over several turns, then
// recruit) and the bt-12 increment B round-3 contract, measured live 2026-11-05: on a LIVE turn
// game-core executes the plan at once and writes no plan row (queue.rs `submit_queue`); a plan that
// does not end the turn leaves the unit `Waiting` with the rest of its budget. A live send re-arms
// when the unit's OWN row budget in `vm.board.units` (ap / strides_used / attacks) differs from the
// budget the shell sent it under; a render with the same key and the same budget keeps it held. The
// READY-row re-arm (C18), a new turn key, `release` and `reset` are unchanged. RED REASON: only a
// READY row or a new turn key re-arms the in-flight key, so the Start after the landed attack is
// swallowed ((c) and (f) read one send, not two).

describe('TacticsBattle: a live turn goes on after a commit (bt-12 B, BT12.5)', () => {
  it('on a live turn a commit that leaves the turn open re-arms the unit once its execution lands (its OWN row budget moved, same turn key), and only then: before any render, after a render with the same budget, when only the target`s HP or another unit`s budget moved, a Start is swallowed [BT12-5-SHELL-LIVE-REARM]', () => {
    // WRONG IMPL KILLED: the current guard (only a READY row or a new turn key re-arms; a live turn
    // writes no row, so a live attack locks the rest of the turn, End Turn, a second commit and
    // Flee, until the window expires: measured live, the unit sat Waiting at ap 2): (c) and (f); a
    // re-arm on ANY render, or on a fresh but equal VM / budget object (the double press sends
    // twice): (b); a re-arm keyed on the target's HP instead of the actor's budget: (b2) moves the
    // HP alone and must hold, (c) then moves the budget alone and must send; a re-arm on another
    // unit's budget: (e); the active unit's row read for every held unit: (g); a snapshot taken at
    // the first render after the send instead of at the send (the landed budget is normally the
    // FIRST render after a commit): (f); a comparison against the turn's opening budget instead of
    // the last send's (the re-armed End Turn would go out twice): (d).
    /** Unit 1's row budget as vmOf() opens its live turn: nothing spent. */
    const OPEN: TurnBudget = { ap: 6, strides_used: 0, attacks: 0, last: null };
    /** The same row once the server executed the attack: ap 2 (as measured live), one attack, the
     *  turn still open; every other field identical. */
    const STRUCK: TurnBudget = { ap: 2, strides_used: 0, attacks: 1, last: null };
    /** `vm` with unit `id`'s row budget replaced and its view-model ap kept in step; nothing else. */
    const withBudget = (vm: TacticsBattleVM, id: number, budget: TurnBudget): TacticsBattleVM => ({
      ...vm,
      units: vm.units.map((u) => (u.unitId === id ? { ...u, ap: budget.ap } : u)),
      board: {
        ...vm.board,
        units: vm.board.units.map((r) => (r.id === id ? { ...r, budget } : r)),
      },
    });
    /** Unit 3 (the skill's target) hit down to 4 HP; its board row is derived, so the two agree. */
    const hit = UNITS.map((u) => (u.unitId === 3 ? { ...u, curHp: 4 } : u));
    /** The attack has landed: the target hit AND unit 1's budget spent; same round and turn index. */
    const landed = (): TacticsBattleVM => withBudget(vmOf({ units: hit }), 1, STRUCK);
    const END_1 = { battleId: 1n, unitId: 1, entries: [W_END] };
    const commitSkill = (kit: Kit, label: string): void => {
      aimSkill(kit, c(1, 1), 12, label);
      expect(kit.sent, `${label}: aiming sends nothing`).toEqual([]);
      pressA(kit);
      expect(kit.sent, `${label}: A on the aim commits skill 12 on unit 3 alone, once`).toEqual([
        { battleId: 1n, unitId: 1, entries: [W_SKILL_12_ON_3] },
      ]);
    };

    expect(boardRow(vmOf().board, 1).budget, 'fixture: unit 1 opens its turn unspent').toEqual(
      OPEN,
    );
    expect(
      { ...boardRow(landed().board, 1), budget: OPEN },
      'fixture: the landed row of unit 1 differs from the open one in its budget alone',
    ).toEqual(boardRow(vmOf().board, 1));
    expect(
      [landed().battleId, landed().round, landed().turnIdx, landed().activeUnitId],
      'fixture: the landed VM is the same battle, round, turn index and active unit',
    ).toEqual([1n, 1, 0, 1]);
    expect(boardRow(vmOf({ units: hit }).board, 3).cur_hp, 'fixture: the target`s row').toBe(4);

    const k = make();
    k.shell.render(vmOf());
    expect(k.shell.selectedUnitId, 'fixture: unit 1 waits live and is selected').toBe(1);
    commitSkill(k, 'live');

    pressStart(k);
    expect(k.sent, '(a) Start before any render: swallowed').toHaveLength(1);
    k.shell.render(vmOf());
    pressStart(k);
    expect(
      k.sent,
      '(b) a render with the same turn key and the same budget: still swallowed',
    ).toHaveLength(1);
    k.shell.render(vmOf({ units: hit }));
    pressStart(k);
    expect(
      k.sent,
      '(b2) only the target`s HP moved, not unit 1`s budget: still swallowed',
    ).toHaveLength(1);

    k.shell.render(landed());
    pressStart(k);
    expect(
      k.sent,
      '(c) unit 1`s own row budget moved on the same turn key: Start goes out',
    ).toHaveLength(2);
    expect(k.sent[1], '(c) and ends unit 1`s turn').toEqual(END_1);
    pressStart(k);
    expect(k.sent, '(d) the re-armed send is in flight again').toHaveLength(2);
    k.shell.render(landed());
    pressStart(k);
    expect(
      k.sent,
      '(d) a render with the budget the last send went under keeps it held',
    ).toHaveLength(2);
    k.shell.render(withBudget(landed(), 2, { ap: 2, strides_used: 1, attacks: 1, last: null }));
    pressStart(k);
    expect(k.sent, '(e) unit 2`s budget moved, not unit 1`s: unit 1 stays held').toHaveLength(2);

    // (f) The production path: the landed budget arrives in the FIRST render after the commit.
    const f = make();
    f.shell.render(vmOf());
    commitSkill(f, '(f)');
    f.shell.render(landed());
    pressStart(f);
    expect(
      f.sent.at(-1),
      '(f) the first render after the send carries the landed budget: Start goes out',
    ).toEqual(END_1);
    expect(f.sent, '(f) the skill, then the End Turn').toHaveLength(2);

    // (g) The HELD unit's own row: unit 2's pre-queue stays held when unit 1's budget moves.
    const g = make();
    g.shell.render(vmOf());
    g.shell.cycleUnit(1);
    expect(g.shell.selectedUnitId, '(g) fixture: unit 2 pre-queues').toBe(2);
    draftMove(g, c(3, 2), c(3, 1), '(g)');
    pressStart(g);
    expect(g.sent, '(g) fixture: unit 2`s pre-queue goes out').toEqual([
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1] },
    ]);
    g.shell.render(withBudget(vmOf(), 1, STRUCK));
    expect(g.shell.selectedUnitId, '(g) fixture: unit 2 is still selected').toBe(2);
    draftMove(g, c(3, 2), c(3, 1), '(g) again');
    pressStart(g);
    expect(
      g.sent,
      '(g) the active unit`s budget moved, not unit 2`s: unit 2 stays held',
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// bt-15 increment B (BT15.2): the PvP clock ring and the players strip on the shell
// ---------------------------------------------------------------------------------------------
//
// The clock view is a LITERAL `ClockVM` (the pure `clockVM` is proven in clock.test.ts): the shell's
// job is where it paints it and how long it keeps it. The current chip is unit 2 at turnIdx 2 (never
// initiative[0]); the next-round ghosts carry unit 2 too.

/** The ring the pump would hand the shell for unit `unitId` (side A unless given). */
const clockOn = (unitId: number, side: Side = 'A'): ClockVM => ({
  ring: { unitId, side, secondsLeft: 23, fraction: 0.77, band: 'ok' },
  players: [
    { side: 'A', mine: true, name: 'Quill', strikes: 1, strikesMax: 4 },
    { side: 'B', mine: false, name: 'Marrow', strikes: 3, strikesMax: 4 },
  ],
});
/** Where each `.tactics-clock-ring` in the root sits: its chip's unit id, `ghost:<id>`, or `loose`. */
const ringHomes = (root: HTMLElement): string[] =>
  [...root.querySelectorAll<HTMLElement>('.tactics-clock-ring')].map((r) => {
    const chip = r.parentElement;
    if (chip === null || !chip.classList.contains('tactics-chip')) return 'loose';
    const id = chip.getAttribute('data-unit-id') ?? '?';
    return chip.classList.contains('tactics-chip--ghost') ? `ghost:${id}` : id;
  });
const playersOf = (root: HTMLElement): HTMLElement => q(root, '.tactics-players');
/** The strip's entries as `side:name:hits`. */
const stripEntries = (root: HTMLElement): string[] =>
  [...playersOf(root).querySelectorAll<HTMLElement>('.tactics-player')].map(
    (p) =>
      `${p.getAttribute('data-side')}:${p.querySelector('.tactics-player-name')?.textContent ?? ''}:${p.querySelectorAll('.tactics-strike--hit').length}`,
  );
/** The strip is cleared: no children and hidden. */
const stripCleared = (root: HTMLElement): boolean => {
  const strip = playersOf(root);
  return strip.children.length === 0 && strip.hidden === true;
};

describe('TacticsBattle: the PvP clock ring and the players strip (bt-15 B, BT15.2)', () => {
  it('setClock paints the ring on the current unit`s chip and a players strip between the turn bar and the field (the dock still last); a render with the same current unit keeps the ring, one whose current chip moved drops it until the next setClock; an equal view writes nothing; hide() and a new battle clear both [BT15-2]', () => {
    // WRONG IMPL KILLED: a ring painted once and wiped by the next `#commit` (renderTurnBar rebuilds
    // the chips: the ring must be re-applied); a ring re-applied onto a chip that is no longer the
    // current one (a stale ring on the unit that just acted: plan REV 3.1 M (b)); the strip inside
    // the turn bar (the e2e byte-identity oracle strips only the ring), after the field or as the
    // last band (BT10-1: the dock stays last); an equal view rewriting the ring every frame (the
    // pump calls setClock per frame); hide() or a new battleId leaving the old battle's ring or
    // players up (a reused unit id would wear it).
    const k = make();
    const vm = tacVm('pvp', { activeUnitId: 2, turnIdx: 2 });
    k.shell.render(vm);
    expect(ringHomes(k.root), 'no ring before setClock').toEqual([]);
    k.shell.setClock(clockOn(2));
    expect(ringHomes(k.root), 'one ring, on unit 2`s chip (not its ghost, not chip 1)').toEqual([
      '2',
    ]);
    const ring = q(k.root, '.tactics-clock-ring');
    expect(ring.closest('.tactics-turnbar'), 'inside the turn bar').not.toBeNull();
    expect(
      [ring.getAttribute('data-band'), ring.getAttribute('data-fraction')],
      'painted from the view',
    ).toEqual(['ok', '77']);
    expect(k.root.querySelectorAll('.tactics-players'), 'one players strip').toHaveLength(1);
    const strip = playersOf(k.root);
    const turnbar = q(k.root, '.tactics-turnbar');
    expect(strip.tagName, 'a div').toBe('DIV');
    expect(turnbar.contains(strip), 'the strip is not inside the turn bar').toBe(false);
    expect(precedes(turnbar, strip), 'below the turn bar').toBe(true);
    expect(precedes(strip, q(k.root, '.tactics-field')), 'above the field').toBe(true);
    expect(k.root.lastElementChild, 'the dock is still the last band').toBe(
      q(k.root, '.tactics-dock'),
    );
    expect(stripEntries(k.root), 'both players, names and hits').toEqual([
      'A:Quill:1',
      'B:Marrow:3',
    ]);

    k.shell.render(tacVm('pvp', { activeUnitId: 2, turnIdx: 2, round: 2 }));
    expect(ringHomes(k.root), 'a render with the same current unit keeps the ring').toEqual(['2']);
    k.shell.render(tacVm('pvp', { activeUnitId: 4, turnIdx: 3, round: 2 }));
    expect(ringHomes(k.root), 'the current chip moved to 4: the stale ring is dropped').toEqual([]);
    expect(stripEntries(k.root), 'the strip stays').toEqual(['A:Quill:1', 'B:Marrow:3']);
    k.shell.setClock(clockOn(4, 'B'));
    expect(ringHomes(k.root), 'the next setClock paints it on 4').toEqual(['4']);

    const painted = q(k.root, '.tactics-clock-ring');
    painted.setAttribute('aria-label', 'sentinel');
    const firstPlayer = playersOf(k.root).children[0];
    k.shell.setClock(structuredClone(clockOn(4, 'B')));
    expect(q(k.root, '.tactics-clock-ring'), 'an equal view: the same ring node').toBe(painted);
    expect(painted.getAttribute('aria-label'), 'and nothing rewritten on it').toBe('sentinel');
    expect(playersOf(k.root).children[0], 'nor on the strip').toBe(firstPlayer);

    k.shell.hide();
    expect(ringHomes(k.root), 'hide(): no ring').toEqual([]);
    expect(stripCleared(k.root), 'hide(): the strip is emptied and hidden').toBe(true);
    k.shell.show();
    k.shell.render(tacVm('pvp', { activeUnitId: 4, turnIdx: 3, round: 3 }));
    expect(ringHomes(k.root), 'a render after hide() paints no remembered ring').toEqual([]);
    k.shell.setClock(clockOn(4, 'B'));
    expect(ringHomes(k.root), 'the same view after hide() paints again').toEqual(['4']);

    k.shell.render(tacVm('pvp', { battleId: 2n, activeUnitId: 4, turnIdx: 3 }));
    expect(ringHomes(k.root), 'a new battle: no ring').toEqual([]);
    expect(stripCleared(k.root), 'a new battle: the strip is cleared').toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// bt-15 increment B (BT15.3, BT15.5): the Forfeit row and its confirm; the Surge badge wiring
// ---------------------------------------------------------------------------------------------

describe('TacticsBattle: Forfeit and the Surge badge (bt-15 B, BT15.3 / BT15.5)', () => {
  it('in a player battle the command menu ends with a Forfeit row that opens a Yes / Keep fighting confirm with the cursor on Keep fighting; A on it closes the menu and forfeits nothing (a render meanwhile keeps the cursor there), Up then A forfeits THIS battle once and closes, and B at the confirm returns to the root; a wild battle has no Forfeit row [BT15-3]', () => {
    // WRONG IMPL KILLED: no forfeit row (BT15.3 "a confirm row SHALL precede the forfeit call");
    // the forfeit sent from the root row with no confirm; a confirm that opens on Yes (a mashed A
    // forfeits: plan §5 "the confirm opens on NO"); A on No forfeiting, or Yes forfeiting twice or
    // a hard-coded battle id; the confirm sending a submit or a cancel; B closing the whole menu
    // instead of stepping back to the root; a render that resets the confirm's cursor to Yes; a
    // Forfeit row in a wild battle (the reducer refuses a non-PvP battle).
    const k = make();
    const vm = tacVm('pvp', { battleId: 7n });
    k.shell.render(vm);
    openMenuAt(k, c(1, 1), 'pvp live');
    expect(rowIds(k.root), 'the live PvP rows, Forfeit last').toEqual([
      'move',
      'skills',
      'item',
      'end',
      'forfeit',
    ]);
    const forfeit = menuRow(k.root, 'forfeit');
    expect(rowLabel(forfeit), 'labelled menu.forfeit').toBe(en('tactics.menu.forfeit'));
    expect(forfeit.getAttribute('aria-disabled') === 'true', 'enabled').toBe(false);
    expect(rowReason(forfeit), 'no reason').toBeNull();
    expect(forfeit.getAttribute('data-sub'), 'it opens a confirm').toBe('true');

    menuTo(k, 'forfeit');
    pressA(k);
    expect(rowIds(k.root), 'the confirm: Yes, then Keep fighting').toEqual([
      'forfeitYes',
      'forfeitNo',
    ]);
    expect(rowLabel(menuRow(k.root, 'forfeitYes')), 'menu.forfeitYes').toBe(
      en('tactics.menu.forfeitYes'),
    );
    expect(rowLabel(menuRow(k.root, 'forfeitNo')), 'menu.forfeitNo').toBe(
      en('tactics.menu.forfeitNo'),
    );
    expect(selectedRowId(k.root), 'the cursor opens on Keep fighting').toBe('forfeitNo');
    expect(
      menuOf(k.root)?.getAttribute('aria-activedescendant'),
      'and the listbox names it active',
    ).toBe(menuRow(k.root, 'forfeitNo').id);
    expect(k.forfeits, 'nothing forfeited at the confirm').toEqual([]);
    k.shell.render(vm);
    expect(selectedRowId(k.root), 'a render while the confirm is open keeps it on No').toBe(
      'forfeitNo',
    );
    pressA(k);
    expect(menuOf(k.root), 'A on Keep fighting closes the menu').toBeNull();
    expect(k.forfeits, 'and forfeits nothing').toEqual([]);

    openMenuAt(k, c(1, 1), 'pvp live again');
    choose(k, 'forfeit');
    move(k, 'Up');
    expect(selectedRowId(k.root), 'Up: Yes').toBe('forfeitYes');
    pressA(k);
    expect(k.forfeits, 'Yes forfeits battle 7, once').toEqual([7n]);
    expect(menuOf(k.root), 'and closes the menu').toBeNull();
    expect([k.sent, k.cancels], 'no submit and no cancel').toEqual([[], []]);

    openMenuAt(k, c(1, 1), 'pvp live, B at the confirm');
    choose(k, 'forfeit');
    pressB(k);
    expect(rowIds(k.root), 'B at the confirm: the root menu again').toContain('forfeit');
    expect(selectedRowId(k.root), 'at its first row').toBe('move');
    expect(k.forfeits, 'still one forfeit').toEqual([7n]);

    for (const [label, wildVm] of [
      ['wild live', tacVm('wild')],
      ['wild pre-queue', tacVm('wild', { activeUnitId: 3, turnIdx: 1 })],
    ] as const) {
      const w = make();
      w.shell.render(wildVm);
      openMenuAt(w, c(1, 1), label);
      expect(rowIds(w.root).includes('forfeit'), `${label}: no Forfeit row`).toBe(false);
    }
  });

  it('the Forfeit row is the last root row of a player battle`s pre-queue menu too — after Submit, after Clear plan beside a READY row — and stays enabled once a drafted End Turn closes the plan and greys every action row [BT15-3]', () => {
    // WRONG IMPL KILLED: the row offered on a live turn only (BT15.3: an own unit's menu opens in
    // pre-queue mode while the opponent acts: plan REV 3.1 M "forfeit reachability"); the row
    // inserted before Submit or Clear; the row greyed by the closed plan (the `row()` rule greys
    // every action row once the plan is closed; Forfeit follows the literal submit / clear rows).
    const p = make();
    p.shell.render(tacVm('pvp', { activeUnitId: 3, turnIdx: 1 }));
    expect(p.shell.selectedUnitId, 'fixture: unit 1 plans a pre-queue').toBe(1);
    openMenuAt(p, c(1, 1), 'pvp pre-queue');
    expect(rowIds(p.root), 'Submit, then Forfeit last').toEqual([
      'move',
      'skills',
      'item',
      'end',
      'submit',
      'forfeit',
    ]);
    choose(p, 'end');
    expect(stripActions(p.root), 'fixture: a drafted End Turn closes the plan').toEqual([
      'EndTurn',
    ]);
    openMenuAt(p, c(1, 1), 'pvp pre-queue, plan closed');
    expect(rowIds(p.root).at(-1), 'Forfeit is still last').toBe('forfeit');
    expect(
      [menuRow(p.root, 'move').getAttribute('aria-disabled'), rowReason(menuRow(p.root, 'move'))],
      'fixture: the action rows are greyed Plan complete',
    ).toEqual(['true', en('tactics.reason.planComplete')]);
    const forfeit = menuRow(p.root, 'forfeit');
    expect(forfeit.getAttribute('aria-disabled') === 'true', 'Forfeit stays enabled').toBe(false);
    expect([rowReason(forfeit), forfeit.getAttribute('data-sub')], 'no reason, a confirm').toEqual([
      null,
      'true',
    ]);

    const r = make();
    r.shell.render(
      tacVm('pvp', { activeUnitId: 3, turnIdx: 1, readyPlans: readyOf([[1, ['EndTurn']]]) }),
    );
    openMenuAt(r, c(1, 1), 'pvp pre-queue with a READY row');
    expect(rowIds(r.root), 'Submit, Clear plan, then Forfeit').toEqual([
      'move',
      'skills',
      'item',
      'end',
      'submit',
      'clear',
      'forfeit',
    ]);
  });

  it('the Forfeit row and both confirm rows are button options of the menu listbox that the D-pad alone reaches: Down from End (live) or Submit (pre-queue) lands on Forfeit, Down again wraps to Move, Up from Move lands on Forfeit, and Up / Down walk the two confirm rows [BT15-5]', () => {
    // WRONG IMPL KILLED: a Forfeit control outside the listbox (a dock button reachable by pointer
    // only); the row skipped by the D-pad walk or the wrap; confirm rows painted as divs, with the
    // `disabled` attribute, without ids, or not reachable by Up / Down.
    const k = make();
    k.shell.render(tacVm('pvp'));
    openMenuAt(k, c(1, 1), 'live');
    expect(menuOf(k.root)?.getAttribute('role'), 'the menu listbox').toBe('listbox');
    menuTo(k, 'end');
    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down from End: Forfeit').toBe('forfeit');
    // The dock (and its listbox node) is rebuilt on every paint: re-query after the moves.
    const listbox = menuOf(k.root) as HTMLElement;
    expect(listbox.getAttribute('role'), 'still the menu listbox').toBe('listbox');
    const row = menuRow(k.root, 'forfeit');
    expect(
      [row.tagName, row.getAttribute('role'), row.hasAttribute('disabled'), listbox.contains(row)],
      'a button option inside the listbox, never disabled',
    ).toEqual(['BUTTON', 'option', false, true]);
    expect(row.id !== '' && listbox.getAttribute('aria-activedescendant') === row.id).toBe(true);
    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down from Forfeit wraps to Move').toBe('move');
    move(k, 'Up');
    expect(selectedRowId(k.root), 'Up from Move: Forfeit').toBe('forfeit');
    pressA(k);
    const confirm = menuOf(k.root) as HTMLElement;
    const rows = menuRowEls(k.root);
    expect(
      rows.map((r) => [
        r.tagName,
        r.getAttribute('role'),
        r.hasAttribute('disabled'),
        confirm.contains(r),
      ]),
      'both confirm rows are button options of the listbox',
    ).toEqual([
      ['BUTTON', 'option', false, true],
      ['BUTTON', 'option', false, true],
    ]);
    expect(new Set(rows.map((r) => r.id)).size, 'two distinct ids').toBe(2);
    expect(
      rows.every((r) => r.id !== ''),
      'no empty id',
    ).toBe(true);
    move(k, 'Up');
    expect(selectedRowId(k.root), 'Up: Yes').toBe('forfeitYes');
    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down: Keep fighting').toBe('forfeitNo');
    expect(k.forfeits, 'walking forfeits nothing').toEqual([]);

    const p = make();
    p.shell.render(tacVm('pvp', { activeUnitId: 3, turnIdx: 1 }));
    openMenuAt(p, c(1, 1), 'pre-queue');
    menuTo(p, 'submit');
    move(p, 'Down');
    expect(selectedRowId(p.root), 'Down from Submit: Forfeit').toBe('forfeit');
  });

  it('the shell wires the turn bar`s Surge badge for a player battle: "Surge in N" from two rounds before the VM`s Surge round (round 7 of the default 9) counted to that round, "Surge!" from it, nothing before and nothing for a wild battle at round 7 [BT15-3]', () => {
    // WRONG IMPL KILLED: the shell passing kind 'wild' (or no kind) to the bar for a PvP battle (no
    // badge); the Surge round hard-coded to the design's 9 instead of the VM's (11 below); the
    // badge shown from round 1. (Practice runs the PvP ruleset and reaches the shell as kind 'pvp':
    // the BOOT case BT12-1-BOOT-ACTIVE-SHELL pins that mapping; this case pins the shell's wiring.)
    // NOTE: turnBar.ts ships the rule (BT10-3-BAR-BADGE: the lead-in shows from the VM's Surge
    // round minus the surge lead); this is the BT15.3 shell-level wiring case.
    // wr261127-b (named intentional change): the custom-start row renders round 9 of Surge round 11
    // (two before it), the lead-in counting 2.
    const badge = (vm: TacticsBattleVM): string => {
      const k = make();
      k.shell.render(vm);
      return q(k.root, '.tactics-turnbar-badge').textContent ?? '';
    };
    expect(badge(tacVm('pvp', { round: 7 })), 'round 7 of 9: Surge in 2').toBe(
      en('tactics.turnbar.surgeIn', { n: 2 }),
    );
    expect(badge(tacVm('pvp', { round: 8 })), 'round 8: Surge in 1').toBe(
      en('tactics.turnbar.surgeIn', { n: 1 }),
    );
    expect(badge(tacVm('pvp', { round: 9 })), 'round 9: Surge!').toBe(
      en('tactics.turnbar.surgeActive'),
    );
    expect(
      badge(tacVm('pvp', { round: 9, surgeStartRound: 11 })),
      'the VM`s Surge round 11 at round 9: Surge in 2',
    ).toBe(en('tactics.turnbar.surgeIn', { n: 2 }));
    expect(badge(tacVm('pvp', { round: 6 })), 'round 6: no badge yet').toBe('');
    expect(badge(tacVm('wild', { round: 7 })), 'a wild battle at round 7: no badge').toBe('');
  });
});

// ---------------------------------------------------------------------------------------------
// The active unit's AP pips are the rules port's fresh-budget AP
// ---------------------------------------------------------------------------------------------

describe('TacticsBattle: the HUD AP pips', () => {
  it('the active unit`s info row shows as many AP pips as the rules port`s fresh budget has AP — seven for the fake (five live, two spent for a unit at 5 AP), nine for a port that answers nine — never the unit`s own AP and never six [ts-6b-4.4]', () => {
    // WRONG IMPL KILLED: the unit's current AP passed as apMax (5 pips); a literal 6 (AP_PIPS); a
    // fresh budget read once and cached across rules ports; the pips on a row other than the
    // active unit's.
    const pipStatesOf = (root: HTMLElement, unitId: number): string[] =>
      [
        ...root.querySelectorAll<HTMLElement>(
          `.tactics-info-row[data-unit-id="${unitId}"] .tactics-pips .tactics-pip`,
        ),
      ].map(
        (p) =>
          (['full', 'drafted', 'spent'] as const).find((s) =>
            p.classList.contains(`tactics-pip--${s}`),
          ) ?? '?',
      );
    const live = tacUnits('wild');
    expect(
      live.find((u) => u.unitId === 1)?.ap,
      'fixture: the active unit 1 holds 5 AP (not the fake`s fresh 7)',
    ).toBe(5);
    expect(FRESH.ap, 'fixture: the fake port`s fresh budget').toBe(7);

    const k = make();
    k.shell.render(tacVm('wild'));
    expect(k.shell.selectedUnitId, 'fixture: unit 1 is the active one').toBe(1);
    expect(pipStatesOf(k.root, 1), 'seven pips: five live, two spent').toEqual([
      'full',
      'full',
      'full',
      'full',
      'full',
      'spent',
      'spent',
    ]);
    expect(
      k.root.querySelectorAll('.tactics-info-row .tactics-pips .tactics-pip'),
      'no other row has pips',
    ).toHaveLength(7);

    const base = fakeRules();
    const nine: Fake = {
      ...base,
      rules: { ...base.rules, freshBudget: () => ({ ...FRESH, ap: 9 }) },
    };
    const k9 = make(false, 'A', nine);
    k9.shell.render(tacVm('wild'));
    expect(pipStatesOf(k9.root, 1), 'a port answering 9: nine pips, five live').toEqual([
      'full',
      'full',
      'full',
      'full',
      'full',
      'spent',
      'spent',
      'spent',
      'spent',
    ]);
  });
});

// =============================================================================================
// ts-6b-7 — the shell speaks the own turn, a KO and the finish through deps.announce (ts-6b-7.1)
// =============================================================================================

const EM_DASH_ANNOUNCE = String.fromCharCode(0x2014);
/** The own-turn utterance: the round chip text, an em dash, the banner text (catalog-built). */
const turnLine = (round: number, name: string): string =>
  `${en('tactics.turnbar.round', { round })} ${EM_DASH_ANNOUNCE} ${en('tactics.banner.turn', { unit: name })}`;
const koEvent = (unitId: number): EventPayload => ({ tag: 'Ko', value: { unit: unitId } });
const battleEndEvent = (): EventPayload =>
  ({
    tag: 'BattleEnd',
    value: { outcome: { tag: 'SideAWins' }, how: { tag: 'SideEmpty' } },
  }) as unknown as EventPayload;
const damageEvent = (): EventPayload => ({
  tag: 'Executed',
  value: {
    attacker: 1,
    skillId: 7,
    results: [
      {
        unit: 3,
        hit: true,
        damage: 12,
        effectiveness: undefined,
        flank: false,
        guard: false,
        ko: false,
      },
    ],
  },
});
const haltedEvent = (unitId: number): EventPayload =>
  ({
    tag: 'PlanHalted',
    value: { unit: unitId, idx: 0, reasonKind: { tag: 'TargetGone' } },
  }) as unknown as EventPayload;
const koLine = (name: string): string => en('tactics.ticker.ko', { unit: name });

describe('ts-6b-7: the tactical shell announces through deps.announce', () => {
  it('announces own turn start, a KO and the finish through the announce dep but not damage lines or replayed history', () => {
    // WRONG IMPL KILLED: no announce call at all; speaking at render/ingest time instead of at tick();
    // one call per line instead of one joined utterance; speaking every ticker line (damage, moves,
    // round ends); speaking an opponent's / AI / READY turn; repeating the same turn key on every
    // re-render; recording the key for a READY turn (so the turn after its plan lands is silent);
    // speaking on a HIDDEN render and forgetting to decide on show() (turn 1 after Deploying silent);
    // speaking hidden-ingested history on show(); speaking a foe's halted plan; event lines after
    // the turn line.
    const k = make();
    const said = k.announced;

    // A visible own-turn start: nothing before tick(), then once.
    k.shell.render(vmOf());
    expect(said, 'nothing is spoken before tick()').toEqual([]);
    k.shell.tick();
    expect(said, 'the own turn is spoken once at the tick').toEqual([turnLine(1, 'unit#1')]);
    k.shell.tick();
    expect(said, 'a second tick with nothing queued speaks nothing').toHaveLength(1);

    // The same turn key re-rendered (even with other numbers moved) speaks nothing.
    k.shell.render(vmOf());
    k.shell.render(
      vmOf({
        units: UNITS.map((u) => (u.unitId === 3 ? { ...u, curHp: 4 } : u)),
      }),
    );
    k.shell.tick();
    expect(said, 'the same turn key again: silent').toHaveLength(1);

    // An opponent's turn, a READY own turn and a fainted own unit's slot speak nothing.
    k.shell.render(vmOf({ round: 2, turnIdx: 1, activeUnitId: 3 }));
    k.shell.tick();
    expect(said, "a wild's turn: silent").toHaveLength(1);
    const ready = readyOf([[2, ['EndTurn']]]);
    k.shell.render(vmOf({ round: 2, turnIdx: 2, activeUnitId: 2, readyPlans: ready }));
    k.shell.tick();
    expect(said, 'an own turn with a READY plan: silent').toHaveLength(1);
    k.shell.render(vmOf({ round: 2, turnIdx: 4, activeUnitId: 5, initiative: [1, 3, 2, 4, 5] }));
    k.shell.tick();
    expect(said, 'a fainted unit holding the turn: silent').toHaveLength(1);
    // The READY plan landing: the same turn without the plan IS the unit's turn (the key was not
    // recorded while it was READY).
    k.shell.render(vmOf({ round: 2, turnIdx: 2, activeUnitId: 2 }));
    k.shell.tick();
    expect(said, 'the READY turn becomes live: spoken once').toEqual([
      turnLine(1, 'unit#1'),
      turnLine(2, 'unit#2'),
    ]);
    // A new round for the same unit is a new key.
    k.shell.render(vmOf({ round: 3 }));
    k.shell.tick();
    expect(said[2], 'round 3 turn 0: spoken').toBe(turnLine(3, 'unit#1'));
    expect(said, 'three utterances so far').toHaveLength(3);

    // Damage is never spoken (and nothing else of the ticker is).
    const quiet: EventPayload[] = [
      damageEvent(),
      { tag: 'Missed', value: { attacker: 1, target: 3 } } as unknown as EventPayload,
      { tag: 'Moved', value: { unit: 1, tiles: 2 } } as unknown as EventPayload,
      { tag: 'TurnEnded', value: { unit: 1, guard: false } } as unknown as EventPayload,
      roundEnded(3),
    ];
    k.shell.ingest(quiet);
    k.shell.tick();
    expect(said, 'damage, a miss, a move, a turn end and a round end: silent').toHaveLength(3);

    // A KO and the finish, ingested visible: ONE joined utterance, in event order.
    k.shell.ingest([damageEvent(), koEvent(3), battleEndEvent()]);
    expect(said, 'a KO is not spoken before tick()').toHaveLength(3);
    k.shell.tick();
    expect(said, 'the KO and the finish are one call, damage excluded').toHaveLength(4);
    expect(said[3]).toBe(`${koLine('unit#3')} ${en('tactics.ticker.won')}`);
    k.shell.tick();
    expect(said, 'a spoken queue is cleared').toHaveLength(4);

    // PlanHalted: an own unit's is spoken, a foe's is not.
    k.shell.ingest([haltedEvent(3)]);
    k.shell.tick();
    expect(said, "a foe's halted plan: silent").toHaveLength(4);
    k.shell.ingest([haltedEvent(2)]);
    k.shell.tick();
    expect(said, "an own unit's halted plan: spoken").toHaveLength(5);
    expect(said[4]).toBe(tickerTexts(k.root).at(-1));

    // Event lines come first, then the turn line, whatever the call order.
    k.shell.ingest([koEvent(4)]);
    k.shell.render(vmOf({ round: 4 }));
    k.shell.tick();
    expect(said[5], 'ingest then render: the KO, then the turn').toBe(
      `${koLine('unit#4')} ${turnLine(4, 'unit#1')}`,
    );
    k.shell.render(vmOf({ round: 5 }));
    k.shell.ingest([koEvent(4)]);
    k.shell.tick();
    expect(said[6], 'render then ingest: the KO still comes first').toBe(
      `${koLine('unit#4')} ${turnLine(5, 'unit#1')}`,
    );
    expect(said, 'seven utterances in all').toHaveLength(7);
  });

  it('a battle rendered hidden then shown speaks its current own turn once on show, and replayed history never', () => {
    // WRONG IMPL KILLED: a hidden render that speaks or records the key (turn 1 right after
    // Deploying silent on show); show() that never decides the turn; show() repeating the turn on
    // every re-show; a hidden ingest that queues lines (history replay spoken on show()); hide()
    // keeping a queued line alive for the next show().
    const k = make();
    k.shell.hide();
    k.shell.render(vmOf({ round: 7 }));
    k.shell.ingest([koEvent(3), battleEndEvent(), haltedEvent(1)]);
    k.shell.tick();
    expect(k.announced, 'hidden render and ingest speak nothing').toEqual([]);

    k.shell.show();
    expect(k.announced, 'show() itself does not speak before tick()').toEqual([]);
    k.shell.tick();
    expect(k.announced, 'show() speaks the current own turn once, and no history').toEqual([
      turnLine(7, 'unit#1'),
    ]);

    k.shell.show();
    k.shell.tick();
    expect(k.announced, 'a second show() of the same turn repeats nothing').toHaveLength(1);
    k.shell.hide();
    k.shell.show();
    k.shell.tick();
    expect(k.announced, 're-showing after a hide repeats nothing').toHaveLength(1);

    // hide() drops anything queued but not yet spoken.
    k.shell.ingest([koEvent(3)]);
    k.shell.hide();
    k.shell.show();
    k.shell.tick();
    expect(k.announced, 'a line queued before hide() is dropped').toHaveLength(1);
  });

  it('a new battle id and reset() forget the heard own turn', () => {
    // WRONG IMPL KILLED: a heard key that survives a new battle with the same round/turn/unit (the
    // next battle opens in silence); reset() (a reconnect) leaving the key heard.
    const k = make();
    k.shell.render(vmOf());
    k.shell.tick();
    expect(k.announced).toHaveLength(1);
    k.shell.render(vmOf({ battleId: 2n }));
    k.shell.tick();
    expect(k.announced, 'a new battle id: the same key speaks again').toHaveLength(2);
    k.shell.reset();
    k.shell.render(vmOf({ battleId: 2n }));
    k.shell.tick();
    expect(k.announced, 'after reset(): the same key speaks again').toHaveLength(3);
    expect(k.announced[2]).toBe(turnLine(1, 'unit#1'));
  });

  it('playing is true while beats are queued and skip drains them at once', () => {
    // WRONG IMPL KILLED: `playing` constant false/true; `playing` out of step with the root class;
    // skip() that leaves the queue (the frame never frees); skip() throwing when nothing plays.
    const k = make();
    k.shell.render(vmOf());
    expect(k.shell.playing, 'nothing queued').toBe(false);
    k.shell.ingest([damageEvent()]);
    expect(k.shell.playing, 'a beat is queued').toBe(true);
    expect(isPlaying(k.root), 'the root class shows the same state').toBe(true);
    k.shell.skip();
    expect(k.shell.playing, 'skip() drains at once').toBe(false);
    expect(isPlaying(k.root)).toBe(false);
    expect(() => k.shell.skip(), 'skip() while idle').not.toThrow();
    k.shell.ingest([damageEvent()]);
    k.clock.t = 1_000_000;
    k.shell.tick();
    expect(k.shell.playing, 'a late tick ends the beat').toBe(false);
  });

  it('announceTurn composes the round chip text, an em dash and the banner text', () => {
    // WRONG IMPL KILLED: a hyphen or en dash for the em dash; the unit before the round; a missing
    // separator space; the round omitted.
    expect(announceTurn(3, 'Mira')).toBe(`Round 3 ${EM_DASH_ANNOUNCE} Mira's turn`);
  });
});

// =============================================================================================
// Hold Y: the shell answers the battle adapter's two Y ops. `clearPlanHoldable` is true exactly
// while the shell shows, the selected unit is in pre-queue with a READY plan and no draft (its root
// menu lists Clear plan) and the shell is idle or at that root menu. `holdHint` (a Y tap) appends
// the hold-to-clear ticker line, said at the next tick; `clearPlan` (a Y hold) sends
// cancel_queue for the selected unit with no confirm row, drops its in-flight key and closes to
// idle. Otherwise both ops change nothing.
// =============================================================================================

/** Unit 2's READY plan. */
const READY_2: readonly QueuedActionRule[] = [{ Move: { x: 3, y: 1, strides: 2 } }, 'EndTurn'];
/** A foe's turn (unit 3 acts), so every own unit is in pre-queue. */
const FOE_TURN = { activeUnitId: 3, turnIdx: 1 } as const;
/** A foe's turn of `kind` with unit 2's READY plan. */
const readyTurn = (kind: Kind = 'wild', o: Partial<TacticsBattleVM> = {}): TacticsBattleVM =>
  tacVm(kind, { ...FOE_TURN, readyPlans: readyOf([[2, READY_2]]), ...o });

const pressHoldHint = (k: Kit): void => press(k, { kind: 'holdHint' });
const pressClearPlan = (k: Kit): void => press(k, { kind: 'clearPlan' });

/** The English hint line naming `key`, as a literal (not read from the catalog, so the old plain
 *  'Hold Y ...' catalog value cannot satisfy it). Named intentional change (rb-141.5):
 *  the line names the live keycap of Y (the kit answers 'T' for Y), not a literal Y. */
const holdHintLine = (key = 'T'): string => `Hold ${key} to clear the plan`;

/** The French hint line naming `key`, read from the French catalog. */
const frHoldHintLine = (key: string): string => {
  const line = (CATALOG_FR as unknown as Record<string, unknown>)['tactics.ticker.holdToClear'];
  if (typeof line !== 'function') throw new Error('the French hint is not parameterised');
  return (line as (p: { key: string }) => string)({ key });
};

/** A shell rendered with `vm`, unit 2 selected (RB) holding its READY plan with no draft, idle. */
function holdableKit(label: string, vm: TacticsBattleVM = readyTurn()): Kit {
  const k = make();
  k.shell.render(vm);
  for (let i = 0; i < 3 && k.shell.selectedUnitId !== 2; i += 1) k.shell.cycleUnit(1);
  expect(k.shell.selectedUnitId, `${label}: fixture: unit 2 selected`).toBe(2);
  expect(
    k.root.querySelector('.tactics-strip--locked'),
    `${label}: fixture: its READY plan shows locked`,
  ).not.toBeNull();
  expect(menuOf(k.root), `${label}: fixture: idle`).toBeNull();
  return k;
}

/** Everything but the ticker a Y op could change: the menu and its row, the selection, the cursor,
 *  the strip, the hint and every sink. */
function stateOf(k: Kit): unknown {
  return {
    menu: menuOf(k.root) === null ? null : rowIds(k.root),
    row: selectedRowId(k.root),
    selected: k.shell.selectedUnitId,
    cursor: k.shell.cursor,
    strip: stripActions(k.root),
    locked: k.root.querySelector('.tactics-strip--locked') !== null,
    hint: k.shell.hint(),
    sent: [...k.sent],
    cancels: [...k.cancels],
    forfeits: [...k.forfeits],
  };
}

/** Counts every Clear plan confirm row painted under `root` from now on: an added element that is
 *  or holds one, or a row whose `data-row` turns into one. Read synchronously. */
function watchConfirmRows(root: HTMLElement): () => number {
  const sel = '[data-row="clearYes"], [data-row="clearNo"]';
  let seen = 0;
  const count = (records: readonly MutationRecord[]): void => {
    for (const r of records) {
      r.addedNodes.forEach((n) => {
        if (n instanceof Element && (n.matches(sel) || n.querySelector(sel) !== null)) seen += 1;
      });
      if (r.type === 'attributes' && r.target instanceof Element && r.target.matches(sel)) {
        seen += 1;
      }
    }
  };
  const observer = new MutationObserver(count);
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-row'],
  });
  return () => {
    count(observer.takeRecords());
    return seen;
  };
}

describe('TacticsBattle: Hold Y (the holdHint and clearPlan ops)', () => {
  it('while the shell offers Clear plan, a holdHint op appends ONE hold-to-clear ticker line, said at the next tick, and leaves the plan, the menu, the selection and every sink as they were, at idle and at the root menu; repeated taps keep one line until a battle line lands between them; the line is the locale`s and names the live keycap of Y [gp-6.6] [rb-141.5]', () => {
    // Named intentional change (rb-141.5): the expected line names the kit's Y keycap 'T', where it
    // was the literal "Hold Y to clear the plan".
    // WRONG IMPL KILLED: a tap that clears or submits the plan; no hint line, or the Clear plan
    // row's label instead of the hint; a line pushed on every tap (a mashed Y floods the 50-line
    // log); a dedupe against ANY earlier hint line instead of the newest (after a battle line the
    // next tap would hint nothing); a hint never said (a screen-reader player never hears it) or
    // said before the tick; a tap that closes the open menu or moves its cursor; a literal English
    // line (a French boot reads English).
    const k = holdableKit('hint at idle');
    expect(k.shell.clearPlanHoldable, 'fixture: holdable at idle').toBe(true);
    k.shell.tick();
    const saidBefore = [...k.announced];
    const state = stateOf(k);
    const lines = tickerTexts(k.root);
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'one hint line, newest last').toEqual([...lines, holdHintLine()]);
    expect(stateOf(k), 'the plan, the selection, the mode and the sinks as they were').toEqual(
      state,
    );
    expect(k.shell.clearPlanHoldable, 'Clear plan is still holdable').toBe(true);
    expect(k.announced, 'nothing said before the tick').toEqual(saidBefore);
    k.shell.tick();
    expect(k.announced, 'the hint is said at the next tick').toEqual([
      ...saidBefore,
      holdHintLine(),
    ]);

    pressHoldHint(k);
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'repeated taps keep the one hint line').toEqual([
      ...lines,
      holdHintLine(),
    ]);
    k.shell.ingest([roundEnded(1)]);
    const withEvent = tickerTexts(k.root);
    expect(withEvent, 'fixture: a battle line after the hint').toHaveLength(lines.length + 2);
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'after a battle line, a tap hints again').toEqual([
      ...withEvent,
      holdHintLine(),
    ]);
    expect([k.sent, k.cancels], 'no submit and no cancel').toEqual([[], []]);

    // At the root menu (the level that lists Clear plan) a tap hints too, the menu kept on its row.
    const m = holdableKit('hint at the root menu');
    openMenuAt(m, c(3, 2), 'hint at the root menu');
    menuTo(m, 'clear');
    expect(m.shell.clearPlanHoldable, 'fixture: holdable at the root menu').toBe(true);
    const menuState = stateOf(m);
    const menuLines = tickerTexts(m.root);
    pressHoldHint(m);
    expect(tickerTexts(m.root), 'the hint line').toEqual([...menuLines, holdHintLine()]);
    expect(stateOf(m), 'the root menu stays open on the Clear plan row').toEqual(menuState);

    // The line is the locale's, resolved at the tap.
    setLocale('fr');
    const f = holdableKit('hint in French');
    const frLines = tickerTexts(f.root);
    pressHoldHint(f);
    expect(tickerTexts(f.root), 'the French hint line').toEqual([...frLines, frHoldHintLine('T')]);
  });

  it('while the shell offers Clear plan, a clearPlan op sends cancel_queue ONCE for the selected unit, never painting the confirm row, and closes to idle — at idle, from the root menu, beside another own unit`s live turn — and a plan submitted for that unit afterwards goes out on the same turn [gp-6.7]', () => {
    // WRONG IMPL KILLED: a hold that opens the Clear plan confirm (painted, even if chosen at once)
    // instead of clearing; a cancel for the live or the first own unit instead of the selected one;
    // two cancels for one hold; a hold that submits; a menu left open after the clear; a clear that
    // keeps the unit's in-flight key (the plan re-submitted after the clear is swallowed until the
    // next turn, so the server never gets it).
    const k = holdableKit('clear at idle');
    expect(k.shell.clearPlanHoldable, 'fixture: holdable at idle').toBe(true);
    const idleRows = watchConfirmRows(k.root);
    pressClearPlan(k);
    expect(k.cancels, 'cancel_queue once, for unit 2').toEqual([{ battleId: 1n, unitId: 2 }]);
    expect(k.sent, 'nothing submitted').toEqual([]);
    expect(menuOf(k.root), 'idle after the clear').toBeNull();
    expect(idleRows(), 'no confirm row was ever painted').toBe(0);

    const m = holdableKit('clear from the root menu');
    openMenuAt(m, c(3, 2), 'clear from the root menu');
    expect(rowIds(m.root), 'fixture: the root menu lists Clear plan').toContain('clear');
    expect(m.shell.clearPlanHoldable, 'fixture: holdable at the root menu').toBe(true);
    const menuRows = watchConfirmRows(m.root);
    pressClearPlan(m);
    expect(m.cancels, 'cancel_queue once, for unit 2').toEqual([{ battleId: 1n, unitId: 2 }]);
    expect(menuOf(m.root), 'the menu closes').toBeNull();
    expect(menuRows(), 'no confirm row was ever painted').toBe(0);

    // Unit 1's live turn: the selected unit 2's plan is cleared, unit 1 is sent nothing.
    const live = holdableKit(
      'clear beside a live turn',
      tacVm('wild', { readyPlans: readyOf([[2, READY_2]]) }),
    );
    pressClearPlan(live);
    expect(live.cancels, 'cancel_queue for the selected unit 2').toEqual([
      { battleId: 1n, unitId: 2 },
    ]);
    expect(live.sent, 'the live unit 1 is sent nothing').toEqual([]);

    // ANTI-VACUITY: the watcher sees the confirm the menu's Clear plan row paints.
    const control = holdableKit('watcher control');
    const controlRows = watchConfirmRows(control.root);
    openMenuAt(control, c(3, 2), 'watcher control');
    choose(control, 'clear');
    expect(controlRows(), 'the confirm row through the menu is seen').toBeGreaterThan(0);

    // A plan submitted after the clear goes out on the same turn: a first submit, its READY row, a
    // replacing submit, then the hold before the replacing plan's row lands.
    const r = make();
    r.shell.render(tacVm('wild', FOE_TURN));
    r.shell.cycleUnit(1);
    expect(r.shell.selectedUnitId, 'fixture: unit 2').toBe(2);
    draftMove(r, c(3, 2), c(3, 1), 'the first plan');
    pressStart(r);
    r.shell.render(
      tacVm('wild', {
        ...FOE_TURN,
        readyPlans: readyOf([[2, [{ Move: { x: 3, y: 1, strides: 2 } }]]]),
      }),
    );
    draftMove(r, c(3, 2), c(2, 1), 'the replacing plan');
    pressStart(r);
    expect(r.sent, 'fixture: the first and the replacing plan went out').toEqual([
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1] },
      { battleId: 1n, unitId: 2, entries: [W_MOVE_2_1] },
    ]);
    expect(r.shell.clearPlanHoldable, 'fixture: a READY row and no draft').toBe(true);
    pressClearPlan(r);
    expect(r.cancels, 'cancel_queue for unit 2').toEqual([{ battleId: 1n, unitId: 2 }]);
    r.shell.render(tacVm('wild', FOE_TURN));
    draftMove(r, c(3, 2), c(3, 1), 'the re-plan');
    pressStart(r);
    expect(r.sent, 'the re-plan after the hold is a THIRD submit on the same turn').toEqual([
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1] },
      { battleId: 1n, unitId: 2, entries: [W_MOVE_2_1] },
      { battleId: 1n, unitId: 2, entries: [W_MOVE_3_1] },
    ]);
  });

  it('while an aim or a sub-list is open — the Move aim, the skills list, a skill aim, the bait list, the recruit aim, the Clear plan confirm, the Forfeit confirm — Clear plan is not holdable: a clearPlan op cancels nothing, a holdHint op adds no line, and the open level stays (B steps back from it as before) [gp-6.8]', () => {
    // WRONG IMPL KILLED: holdable read from the READY plan alone (a hold inside an aim clears the
    // plan behind it); holdable at every menu level (a hold in the skills list or at a confirm
    // clears); a hint or a clear that closes the aim or the list; a hold at the Forfeit confirm
    // that forfeits or clears.
    type Open = readonly [string, Kind, (k: Kit) => void, string];
    const opens: readonly Open[] = [
      [
        'the Move aim',
        'wild',
        (k) => {
          openMenuAt(k, c(3, 2), 'the Move aim');
          choose(k, 'move');
          expect(menuOf(k.root), 'fixture: the aim replaces the menu').toBeNull();
        },
        'clear',
      ],
      [
        'the skills list',
        'wild',
        (k) => {
          openMenuAt(k, c(3, 2), 'the skills list');
          choose(k, 'skills');
          expect(rowIds(k.root), 'fixture: the skills list').toContain('skill:12');
        },
        'clear',
      ],
      [
        'a skill aim',
        'wild',
        (k) => {
          aimSkill(k, c(3, 2), 12, 'a skill aim');
          expect(menuOf(k.root), 'fixture: the aim replaces the list').toBeNull();
        },
        'skill:12',
      ],
      [
        'the bait list',
        'wild',
        (k) => {
          k.fake.script.recruitTargets = [3];
          openMenuAt(k, c(3, 2), 'the bait list');
          choose(k, 'recruit');
          expect(rowIds(k.root), 'fixture: the bait list').toContain('bait:none');
        },
        'clear',
      ],
      [
        'the recruit aim',
        'wild',
        (k) => {
          k.fake.script.recruitTargets = [3];
          openMenuAt(k, c(3, 2), 'the recruit aim');
          choose(k, 'recruit');
          choose(k, 'bait:none');
          expect(menuOf(k.root), 'fixture: the aim replaces the list').toBeNull();
        },
        'bait:none',
      ],
      [
        'the Clear plan confirm',
        'wild',
        (k) => {
          openMenuAt(k, c(3, 2), 'the Clear plan confirm');
          choose(k, 'clear');
          expect(rowIds(k.root), 'fixture: the confirm').toContain('clearYes');
        },
        'clear',
      ],
      [
        'the Forfeit confirm',
        'pvp',
        (k) => {
          openMenuAt(k, c(3, 2), 'the Forfeit confirm');
          choose(k, 'forfeit');
          expect(rowIds(k.root), 'fixture: the confirm').toContain('forfeitYes');
        },
        'forfeit',
      ],
    ];
    for (const [label, kind, open, backTo] of opens) {
      const k = holdableKit(label, readyTurn(kind));
      expect(k.shell.clearPlanHoldable, `${label}: fixture: holdable before it opens`).toBe(true);
      open(k);
      const state = stateOf(k);
      const lines = tickerTexts(k.root);
      expect(k.shell.clearPlanHoldable, `${label}: not holdable`).toBe(false);
      pressClearPlan(k);
      pressHoldHint(k);
      expect(k.cancels, `${label}: no cancel_queue`).toEqual([]);
      expect(k.forfeits, `${label}: no forfeit`).toEqual([]);
      expect(tickerTexts(k.root), `${label}: no hint line`).toEqual(lines);
      expect(stateOf(k), `${label}: the open level as it was`).toEqual(state);
      pressB(k);
      expect(rowIds(k.root), `${label}: B steps back from the still-open level`).toContain(backTo);
    }
  });

  it('while the shell does not offer Clear plan — a live turn (idle or its menu open), a draft over the READY plan, no READY plan, no selection, a hidden shell, after reset(), before any render — Clear plan is not holdable and a holdHint or clearPlan op adds no line, says nothing, sends nothing and changes nothing [gp-6.10]', () => {
    // WRONG IMPL KILLED: a hint on a live turn (nothing to clear: the line misleads); a clear on a
    // live turn or beside a draft (Undo and Clear plan are never offered together); a clear with
    // no READY plan (a cancel_queue the server refuses); holdable read without a selection, while
    // hidden or after a reset (a stale cached flag: a hold after a reconnect clears a plan the
    // player cannot see).
    const cases: ReadonlyArray<readonly [string, () => Kit]> = [
      [
        'a live turn, idle',
        () => {
          const k = make();
          k.shell.render(tacVm('wild'));
          expect(k.shell.selectedUnitId, 'fixture: the live unit 1').toBe(1);
          return k;
        },
      ],
      [
        'a live turn, its menu open',
        () => {
          const k = make();
          k.shell.render(tacVm('wild'));
          openMenuAt(k, c(1, 1), 'a live turn, its menu open');
          return k;
        },
      ],
      [
        'a draft over the READY plan',
        () => {
          const k = holdableKit('a draft over the READY plan');
          draftMove(k, c(3, 2), c(2, 1), 'a draft over the READY plan');
          expect(stripActions(k.root), 'fixture: the drafted Move').toEqual(['Move']);
          return k;
        },
      ],
      [
        'no READY plan',
        () => {
          const k = make();
          k.shell.render(tacVm('wild', FOE_TURN));
          k.shell.cycleUnit(1);
          expect(k.shell.selectedUnitId, 'fixture: unit 2, in pre-queue').toBe(2);
          return k;
        },
      ],
      [
        'no selection',
        () => {
          const k = make();
          const fainted = tacUnits('wild').map((u) =>
            u.mine ? { ...u, state: 'Fainted' as const, curHp: 0 } : u,
          );
          k.shell.render(tacVm('wild', { ...FOE_TURN, units: fainted }));
          expect(k.shell.selectedUnitId, 'fixture: no own unit to select').toBeNull();
          return k;
        },
      ],
      [
        'a hidden shell',
        () => {
          const k = holdableKit('a hidden shell');
          k.shell.hide();
          return k;
        },
      ],
      [
        'after reset()',
        () => {
          const k = holdableKit('after reset()');
          k.shell.reset();
          return k;
        },
      ],
      ['before any render', () => make()],
    ];
    for (const [label, build] of cases) {
      const k = build();
      k.shell.tick();
      const said = [...k.announced];
      const state = stateOf(k);
      const lines = tickerTexts(k.root);
      expect(k.shell.clearPlanHoldable, `${label}: not holdable`).toBe(false);
      pressHoldHint(k);
      pressClearPlan(k);
      expect(tickerTexts(k.root), `${label}: no hint line`).toEqual(lines);
      expect(stateOf(k), `${label}: nothing changed: no cancel, no submit, the mode kept`).toEqual(
        state,
      );
      k.shell.tick();
      expect(k.announced, `${label}: nothing said`).toEqual(said);
    }
  });

  it('a holdHint op at the root menu keeps the shell in that menu, not only its painted rows: B after the hint closes the root menu to idle [gp-6.6]', () => {
    // WRONG IMPL KILLED: a hint that sets the mode to idle without repainting (the rows stay
    // painted, so a DOM-only check passes, but the shell has left the menu: B then does nothing and
    // the menu stays on screen, dead to every input).
    const m = holdableKit('hint, then B');
    openMenuAt(m, c(3, 2), 'hint, then B');
    expect(rowIds(m.root), 'fixture: the root menu lists Clear plan').toContain('clear');
    pressHoldHint(m);
    expect(tickerTexts(m.root).at(-1), 'fixture: the hint line').toBe(holdHintLine());
    expect(menuOf(m.root), 'the root menu still shows after the hint').not.toBeNull();
    pressB(m);
    expect(menuOf(m.root), 'B closes the root menu: the shell was still in it').toBeNull();
    expect(m.shell.clearPlanHoldable, 'idle with the READY plan: still holdable').toBe(true);
  });

  it('a Y tap repeated while its hint is still the ticker`s newest line adds no line but is said again at the next tick, and any number of taps within one tick is said once [gp-6.6]', () => {
    // WRONG IMPL KILLED: the announcement deduped with the ticker line (a screen-reader player who
    // missed the first hint never hears it again); one utterance per tap (three taps say the hint
    // three times); the hint said at the tap instead of at the tick; a hint queued again with no
    // tap.
    const k = holdableKit('repeated taps');
    k.shell.tick();
    const said = [...k.announced];
    const lines = tickerTexts(k.root);
    pressHoldHint(k);
    pressHoldHint(k);
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'three taps: one hint line').toEqual([...lines, holdHintLine()]);
    expect(k.announced, 'nothing said before the tick').toEqual(said);
    k.shell.tick();
    expect(k.announced, 'three taps in one tick: said once').toEqual([...said, holdHintLine()]);
    k.shell.tick();
    expect(k.announced, 'a tick with no tap says nothing').toEqual([...said, holdHintLine()]);

    pressHoldHint(k);
    expect(tickerTexts(k.root), 'the hint is still the newest line: none added').toEqual([
      ...lines,
      holdHintLine(),
    ]);
    k.shell.tick();
    expect(k.announced, 'the repeated tap is said again').toEqual([
      ...said,
      holdHintLine(),
      holdHintLine(),
    ]);
  });

  it('a Y tap names the keycap `deps.keycap("Y")` answers AT THE TAP: never a literal Y, never another button`s cap, "Y" only when the cap is empty, in English and French [rb-141.5]', () => {
    // WRONG IMPL KILLED: a hard-coded "Y" (the old line); the cap of another button (the kit
    // answers <A>, <B> ... for those); the cap read once at construction or at render (the table
    // changes after the shell is shown); an empty cap printed as "Hold  to clear the plan" instead
    // of falling back to Y; the key named in English only.
    const k = holdableKit('keycap read at the tap');
    k.keycaps.Y = 'Q';
    pressHoldHint(k);
    expect(tickerTexts(k.root).at(-1), 'the cap at the tap, not the one at render').toBe(
      holdHintLine('Q'),
    );
    k.shell.tick();
    expect(k.announced.at(-1), 'the spoken line names the same cap').toBe(holdHintLine('Q'));

    const blank = holdableKit('empty cap');
    blank.keycaps.Y = '';
    pressHoldHint(blank);
    expect(tickerTexts(blank.root).at(-1), 'an empty cap names Y').toBe(holdHintLine('Y'));
    blank.shell.tick();
    expect(blank.announced.at(-1), 'and speaks Y').toBe(holdHintLine('Y'));

    setLocale('fr');
    const f = holdableKit('French cap');
    f.keycaps.Y = 'Enter';
    pressHoldHint(f);
    expect(tickerTexts(f.root).at(-1), 'the French line names the cap').toBe(
      frHoldHintLine('Enter'),
    );
    f.shell.tick();
    expect(f.announced.at(-1), 'and speaks it').toBe(frHoldHintLine('Enter'));
    const fBlank = holdableKit('French empty cap');
    fBlank.keycaps.Y = '';
    pressHoldHint(fBlank);
    expect(tickerTexts(fBlank.root).at(-1), 'an empty cap names Y in French').toBe(
      frHoldHintLine('Y'),
    );
  });

  it('when the keycap changes between two taps and the hint is still the newest ticker line, that line is REWRITTEN IN PLACE (the count unchanged) and the tick speaks it once, naming the last tap`s cap [rb-141.5]', () => {
    // WRONG IMPL KILLED: a second hint line appended for the new cap (the log grows by one per
    // remap); the old cap left on screen (a stale key shown while the live one is another); the
    // old line spoken as well as the new one in one tick (two utterances, one of them wrong); the
    // FIRST tap's cap spoken; a rewrite that touches an older line; a rewrite on an unchanged cap
    // that appends.
    const k = holdableKit('rewrite in place');
    k.shell.tick();
    const said = [...k.announced];
    const lines = tickerTexts(k.root);
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'fixture: the first tap names T').toEqual([
      ...lines,
      holdHintLine('T'),
    ]);
    k.keycaps.Y = 'G';
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'the one hint line now names G, the count unchanged').toEqual([
      ...lines,
      holdHintLine('G'),
    ]);
    const watcher = new MutationObserver(() => {});
    watcher.observe(q(k.root, '.tactics-ticker'), {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    pressHoldHint(k);
    const touched = watcher.takeRecords();
    watcher.disconnect();
    expect(touched, 'an unchanged cap writes nothing to the ticker DOM').toEqual([]);
    expect(tickerTexts(k.root), 'an unchanged cap leaves it as it is').toEqual([
      ...lines,
      holdHintLine('G'),
    ]);
    expect(k.announced, 'nothing said before the tick').toEqual(said);
    k.shell.tick();
    expect(k.announced, 'one utterance, naming the last tap`s cap').toEqual([
      ...said,
      holdHintLine('G'),
    ]);

    // Two taps with different caps inside one tick: spoken once, with the last.
    const j = holdableKit('two caps in one tick');
    j.shell.tick();
    const jSaid = [...j.announced];
    pressHoldHint(j);
    j.keycaps.Y = 'H';
    pressHoldHint(j);
    j.shell.tick();
    expect(j.announced, 'one utterance for the tick, the last cap').toEqual([
      ...jSaid,
      holdHintLine('H'),
    ]);
  });

  it('a tap after a tick that spoke the hint speaks again with the new cap, and the newest hint line is rewritten in place; after a battle line a changed cap writes a NEW hint line [rb-141.5]', () => {
    // WRONG IMPL KILLED: the new cap swallowed because the old hint was already spoken (a
    // screen-reader player never hears the remapped key); the spoken-dedupe keyed on the old text;
    // the hint rewritten over a BATTLE line (the newest line is not the hint, so a new line is
    // written and the battle line survives); a new hint line written after a battle line that names
    // the old cap.
    const k = holdableKit('later tick, new cap');
    k.shell.tick();
    const said = [...k.announced];
    const lines = tickerTexts(k.root);
    pressHoldHint(k);
    k.shell.tick();
    k.keycaps.Y = 'G';
    pressHoldHint(k);
    expect(tickerTexts(k.root), 'rewritten in place').toEqual([...lines, holdHintLine('G')]);
    k.shell.tick();
    expect(k.announced, 'each tick speaks its own tap`s cap').toEqual([
      ...said,
      holdHintLine('T'),
      holdHintLine('G'),
    ]);

    const j = holdableKit('battle line between');
    pressHoldHint(j);
    j.shell.ingest([roundEnded(1)]);
    const withEvent = tickerTexts(j.root);
    j.keycaps.Y = 'G';
    pressHoldHint(j);
    expect(tickerTexts(j.root), 'the battle line stays; a new hint names G').toEqual([
      ...withEvent,
      holdHintLine('G'),
    ]);
    expect(tickerTexts(j.root).includes(holdHintLine('T')), 'the T hint is still above').toBe(true);
  });

  it('a clearPlan op for the pre-queued unit 2 leaves the other own unit`s in-flight key alone: unit 1`s End Turn, sent before the hold, keeps a second Start for unit 1 swallowed on the same turn [gp-6.7]', () => {
    // WRONG IMPL KILLED: a clear that empties every unit's in-flight key instead of the cleared
    // unit's (the live unit's second Start would go out twice on one turn, and the server rejects
    // the duplicate); a clear sent for the live unit instead of the selected one.
    const k = make();
    k.shell.render(tacVm('wild', { readyPlans: readyOf([[2, READY_2]]) }));
    expect(k.shell.selectedUnitId, 'fixture: the live unit 1').toBe(1);
    pressStart(k);
    expect(k.sent, 'fixture: unit 1`s End Turn went out').toEqual([
      { battleId: 1n, unitId: 1, entries: [W_END] },
    ]);
    pressCycle(k, 1);
    expect(k.shell.selectedUnitId, 'fixture: RB to unit 2').toBe(2);
    expect(k.shell.clearPlanHoldable, 'fixture: unit 2 is holdable').toBe(true);
    pressClearPlan(k);
    expect(k.cancels, 'cancel_queue for unit 2 alone').toEqual([{ battleId: 1n, unitId: 2 }]);
    pressCycle(k, -1);
    expect(k.shell.selectedUnitId, 'fixture: LB back to unit 1').toBe(1);
    pressStart(k);
    expect(k.sent, 'unit 1 is still in flight: the second Start is swallowed').toHaveLength(1);
    expect(k.cancels, 'and nothing more is cancelled').toEqual([{ battleId: 1n, unitId: 2 }]);
  });

  it('an op whose commit throws part-way restores clearPlanHoldable with the rest of the shell state: A on the Clear plan row at the root menu, its paint failing after the new state is assigned, leaves Clear plan holdable and the shell at the root menu [gp-6.10]', () => {
    // WRONG IMPL KILLED: the holdable flag left out of the op rollback (the failed paint had
    // assigned the confirm level's "not holdable": a Y hold would then do nothing at the root menu
    // the player sees, until something repaints); the mode left out of the rollback (B would then
    // step back from a confirm that was never painted).
    const k = holdableKit('a failing commit');
    openMenuAt(k, c(3, 2), 'a failing commit');
    menuTo(k, 'clear');
    expect(k.shell.clearPlanHoldable, 'fixture: holdable at the root menu').toBe(true);
    const list = k.root.classList;
    const realToggle = list.toggle.bind(list);
    let calls = 0;
    // The commit's first DOM write after it assigns the new state is the root's class toggle.
    list.toggle = (token: string, force?: boolean): boolean => {
      calls += 1;
      if (calls === 1) throw new Error('the commit failed part-way');
      return force === undefined ? realToggle(token) : realToggle(token, force);
    };
    try {
      expect(() => pressA(k), 'A on Clear plan: its paint throws').toThrow(
        'the commit failed part-way',
      );
    } finally {
      list.toggle = realToggle;
    }
    expect(calls, 'fixture: the stub was reached').toBeGreaterThan(0);
    expect(k.cancels, 'nothing cancelled').toEqual([]);
    expect(rowIds(k.root), 'the root menu is what shows').toContain('clear');
    expect(k.shell.clearPlanHoldable, 'restored: Clear plan is holdable again').toBe(true);
    pressB(k);
    expect(menuOf(k.root), 'B closes the root menu: the shell is back at it').toBeNull();
    expect(k.shell.clearPlanHoldable, 'idle with the READY plan: holdable').toBe(true);
  });
});

// =============================================================================================
// What a tap and a button do, what a new row does to an open menu or aim, and what a throw leaves.
// =============================================================================================

/** A second held bait beside BAIT. */
const BAIT_2: BaitOption = { itemId: 47, name: 'Moon Nectar', count: 1, bonus: 50 };
const W_SKILL_12_ON_4: QueuedAction = {
  tag: 'Skill',
  value: { skillId: 12, target: { tag: 'Unit', value: 4 } },
};
const W_SKILL_11_SELF: QueuedAction = {
  tag: 'Skill',
  value: { skillId: 11, target: { tag: 'SelfTarget' } },
};
const wireRecruit = (target: number, bait: number | undefined): QueuedAction => ({
  tag: 'Recruit',
  value: { target, bait },
});
/** One plan of battle 1 as the submit sink records it. */
const sentBy = (unitId: number, ...entries: readonly QueuedAction[]): Sent => ({
  battleId: 1n,
  unitId,
  entries,
});

/** `units` with the units `ids` fainted. */
const withFainted = (units: readonly TacticalUnit[], ...ids: readonly number[]): TacticalUnit[] =>
  units.map((u) => (ids.includes(u.unitId) ? { ...u, state: 'Fainted' as const, curHp: 0 } : u));

/** The `vs` and `bait` texts of the open forecast panel. */
const vsLine = (name: string): string => en('tactics.forecast.vs', { unit: name });
const baitLine = (item: string): string => en('tactics.forecast.bait', { item });
const panelText = (k: Kit, id: string): string => lineText(lineOf(thePanel(k.root), id));

/** Unit 1's recruit aim with the bait row `row`. */
function aimRecruit(k: Kit, row: string, label: string): void {
  openMenuAt(k, c(1, 1), label);
  choose(k, 'recruit');
  choose(k, row);
  expect(panelOf(k.root), `${label}: fixture: the recruit aim is open`).not.toBeNull();
}

/** Runs `act` while the dock's next paint throws, and proves that it threw. The dock is painted
 *  last. A listener's error reaches the window or the dispatcher, by the DOM's settings. */
function withDockThrowing(k: Kit, act: () => void): void {
  const boom = new Error('the dock paint failed');
  const seen: unknown[] = [];
  const onError = (e: ErrorEvent): void => {
    e.preventDefault();
    seen.push(e.error);
  };
  const swap = vi.spyOn(q(k.root, '.tactics-dock'), 'replaceChildren');
  swap.mockImplementationOnce(() => {
    throw boom;
  });
  window.addEventListener('error', onError);
  try {
    act();
  } catch (err) {
    seen.push(err);
  } finally {
    window.removeEventListener('error', onError);
    swap.mockRestore();
  }
  expect(seen, 'fixture: one error').toHaveLength(1);
  expect(seen[0], 'fixture: the dock paint threw').toBe(boom);
}

/** Renders `vm` while the rules throw, and proves that the render threw. */
function renderThrowing(k: Kit, vm: TacticsBattleVM): void {
  const boom = new Error('the rules failed');
  k.fake.script.overlaysThrow = boom;
  const err = thrown(() => k.shell.render(vm));
  k.fake.script.overlaysThrow = null;
  expect(err, 'fixture: the render threw').toBe(boom);
}

describe('TacticsBattle: what a tap and a button do', () => {
  it('a tap on the tile a skill aims at commits the skill: the projected tile of a foe that moves first, and the caster`s own tile for a skill around itself [rb-186 C1.1]', () => {
    const k = make();
    k.fake.script.aiPlan = new Map<number, readonly QueuedActionRule[]>([
      [3, [{ Move: { x: 4, y: 1, strides: 1 } }]],
    ]);
    k.shell.render(tacVm('wild', FOE_TURN));
    pressCycle(k, 1);
    aimSkill(k, c(3, 2), 12, 'projected tile');
    expect(k.shell.cursor, 'fixture: the aim sits on the projected tile').toEqual(c(4, 1));
    expect(
      tacUnits('wild').some((u) => u.x === 4 && u.y === 1),
      'fixture: no unit stands on it',
    ).toBe(false);
    move(k, 'Down');
    expect(k.shell.cursor, 'fixture: the aim is on unit 4').toEqual(c(5, 3));
    click(tileAt(k.root, c(4, 1)));
    expect(stripActions(k.root), 'the skill is planned').toEqual(['Skill']);
    expect(panelOf(k.root), 'the aim is closed').toBeNull();
    pressStart(k);
    expect(k.sent, 'on unit 3').toEqual([sentBy(2, W_SKILL_12_ON_3)]);

    const own = make();
    own.shell.render(tacVm('wild'));
    aimSkill(own, c(1, 1), 11, 'own tile');
    expect(panelOf(own.root), 'fixture: the aim is open').not.toBeNull();
    click(tileAt(own.root, c(1, 1)));
    expect(own.sent, 'the live unit`s skill is sent at once').toEqual([sentBy(1, W_SKILL_11_SELF)]);
  });

  it('a tap on a recruit target sends one Recruit of that target with the aimed bait, whether the aim was on it or on another [rb-186 C1.1]', () => {
    for (const [target, tile] of [
      [4, c(5, 3)],
      [3, c(5, 1)],
    ] as const) {
      const k = make();
      k.fake.script.recruitTargets = [3, 4];
      k.shell.render(tacVm('wild'));
      aimRecruit(k, 'bait:43', `tap on ${target}`);
      expect(panelText(k, 'vs'), 'fixture: the aim is on unit 3').toBe(vsLine('unit#3'));
      click(tileAt(k.root, tile));
      expect(k.sent, `a tap on ${target}`).toEqual([sentBy(1, wireRecruit(target, 43))]);
      expect(panelOf(k.root), `a tap on ${target} closes the aim`).toBeNull();
    }
  });

  it('a tap on another own unit puts the cursor on the tapped tile, not where that unit`s cursor was, and opens its menu [rb-186 C1.1]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    pressCycle(k, 1);
    move(k, 'Down');
    expect(k.shell.cursor, 'fixture: unit 2`s cursor is off its tile').toEqual(c(3, 3));
    pressCycle(k, -1);
    expect(k.shell.selectedUnitId, 'fixture: unit 1 is selected').toBe(1);
    click(tileAt(k.root, c(3, 2)));
    expect(k.shell.selectedUnitId).toBe(2);
    expect(k.shell.cursor).toEqual(c(3, 2));
    expect(rowIds(k.root), 'unit 2`s pre-queue menu').toContain('submit');
  });

  it('a tap on another own unit while a menu is open selects that unit and opens its menu, and sends, cancels and forfeits nothing [rb-186 C1.1]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'unit 1');
    expect(k.shell.selectedUnitId, 'fixture: unit 1 is selected').toBe(1);
    expect(rowIds(k.root), 'fixture: its live menu').not.toContain('submit');
    click(tileAt(k.root, c(3, 2)));
    expect(k.shell.selectedUnitId).toBe(2);
    expect(rowIds(k.root), 'unit 2`s pre-queue menu').toContain('submit');
    expect([k.sent, k.cancels, k.forfeits]).toEqual([[], [], []]);
  });

  it('a click on a confirm row acts on the clicked row, not on the highlighted one [rb-186 C1.1]', () => {
    const forfeit = make();
    forfeit.shell.render(tacVm('pvp'));
    openMenuAt(forfeit, c(1, 1), 'forfeit');
    choose(forfeit, 'forfeit');
    expect(selectedRowId(forfeit.root), 'fixture: on Keep fighting').toBe('forfeitNo');
    click(menuRow(forfeit.root, 'forfeitYes'));
    expect(forfeit.forfeits, 'a click on Yes forfeits once').toEqual([1n]);
    expect(menuOf(forfeit.root), 'and closes the menu').toBeNull();

    const clear = holdableKit('clear');
    openMenuAt(clear, c(3, 2), 'clear');
    choose(clear, 'clear');
    expect(selectedRowId(clear.root), 'fixture: on Yes').toBe('clearYes');
    click(menuRow(clear.root, 'clearNo'));
    expect(clear.cancels, 'a click on No cancels nothing').toEqual([]);
    expect(menuOf(clear.root), 'and closes the menu').toBeNull();
  });

  it('a tap on an empty tile or a foe closes the open menu, at the root, in a sub-list and in a confirm, and sends, cancels and forfeits nothing [rb-186 C1.1]', () => {
    const live = tacVm('wild');
    const levels: readonly (readonly [string, string, Cell, TacticsBattleVM])[] = [
      ['root', 'skills', c(1, 1), live],
      ['skills', 'skill:12', c(1, 1), live],
      ['recruit', 'bait:43', c(1, 1), live],
      ['clear', 'clearYes', c(3, 2), readyTurn()],
      ['forfeit', 'forfeitYes', c(1, 1), tacVm('pvp')],
    ];
    for (const [level, row, own, vm] of levels) {
      for (const tile of [c(0, 4), c(5, 1)]) {
        const label = `${level}, a tap on (${tile.x},${tile.y})`;
        const k = make();
        k.fake.script.recruitTargets = [3];
        k.shell.render(vm);
        openMenuAt(k, own, label);
        if (level !== 'root') choose(k, level);
        expect(rowIds(k.root), `${label}: fixture: the level is open`).toContain(row);
        click(tileAt(k.root, tile));
        expect(menuOf(k.root), `${label}: closed`).toBeNull();
        expect(k.shell.cursor, `${label}: the cursor is on the tapped tile`).toEqual(tile);
        expect(k.sent, `${label}: nothing sent`).toEqual([]);
        expect(k.cancels, `${label}: nothing cancelled`).toEqual([]);
        expect(k.forfeits, `${label}: nothing forfeited`).toEqual([]);
        move(k, 'Up');
        expect(k.shell.cursor, `${label}: the D-pad moves the cursor again`).toEqual(
          c(tile.x, tile.y - 1),
        );
      }
    }
  });

  it('A on a greyed menu row changes nothing, whatever greys it [rb-186 C1.1]', () => {
    const k = make();
    const { script } = k.fake;
    const pressGreyed = (ids: readonly string[], label: string): void => {
      for (const id of ids) {
        menuTo(k, id);
        expect(
          menuRow(k.root, id).getAttribute('aria-disabled'),
          `${label} ${id}: fixture: greyed`,
        ).toBe('true');
        const before = stateOf(k);
        pressA(k);
        expect(stateOf(k), `${label} ${id}: as it was`).toEqual(before);
      }
    };
    // Nothing is in reach or affordable, no target stands near and nothing is drafted.
    script.reach1 = [];
    script.reach2 = [];
    script.refused = new Set([
      canon([{ Attack: 'Light' }]),
      canon([{ Attack: 'Heavy' }]),
      canon(['Flee']),
    ]);
    k.shell.render(tacVm('wild', FOE_TURN));
    pressCycle(k, 1);
    openMenuAt(k, c(3, 2), 'nothing possible');
    pressGreyed(['move', 'skills', 'item', 'recruit', 'flee', 'submit'], 'nothing possible');
    choose(k, 'end');
    expect(stripActions(k.root), 'control: A on the enabled End row acts').toEqual(['EndTurn']);

    // All of it is possible again, but the drafted End Turn closes the plan.
    script.reach1 = [c(2, 1)];
    script.refused = new Set();
    script.recruitTargets = [3];
    openMenuAt(k, c(3, 2), 'closed plan');
    pressGreyed(['move', 'skills', 'item', 'recruit', 'flee', 'end'], 'closed plan');
  });

  it('a click on a menu row that cannot act changes nothing, at the root and in a sub-list: the next Down and the next A start from the highlighted row [rb-186 C1.1]', () => {
    const clickDead = (k: Kit, id: string): void => {
      const before = stateOf(k);
      click(menuRow(k.root, id));
      expect(stateOf(k), `${id}: as it was`).toEqual(before);
    };
    const clicked = (id: string): Kit => {
      const k = make();
      k.shell.render(tacVm('wild', FOE_TURN));
      pressCycle(k, 1);
      openMenuAt(k, c(3, 2), id);
      menuTo(k, 'skills');
      const greyed = menuRow(k.root, id).getAttribute('aria-disabled');
      expect(greyed, `${id}: fixture: greyed`).toBe('true');
      clickDead(k, id);
      return k;
    };
    const down = clicked('submit');
    move(down, 'Down');
    expect(selectedRowId(down.root), 'Down goes to the row after Skills').toBe('item');

    const a = clicked('recruit');
    pressA(a);
    expect(rowIds(a.root), 'A opens the highlighted Skills').toEqual(['skill:11', 'skill:12']);

    const skills = make();
    skills.fake.script.refused = new Set([canon([{ Attack: 'Heavy' }])]);
    skills.shell.render(tacVm('wild'));
    openMenuAt(skills, c(1, 1), 'skills list');
    choose(skills, 'skills');
    expect(selectedRowId(skills.root), 'fixture: on the first skill').toBe('skill:11');
    const heavy = menuRow(skills.root, 'skill:12').getAttribute('aria-disabled');
    expect(heavy, 'fixture: the second is greyed').toBe('true');
    clickDead(skills, 'skill:12');
    move(skills, 'Down');
    expect(selectedRowId(skills.root), 'Down goes to the second skill').toBe('skill:12');

    // With no target left a bait row is not greyed, but it opens no aim.
    const bait = make();
    bait.fake.script.recruitTargets = [3];
    bait.shell.render(tacVm('wild'));
    openMenuAt(bait, c(1, 1), 'bait list');
    choose(bait, 'recruit');
    bait.fake.script.recruitTargets = [];
    bait.shell.render(tacVm('wild'));
    expect(rowIds(bait.root), 'fixture: still open').toEqual(['bait:none', 'bait:43']);
    expect(selectedRowId(bait.root), 'fixture: on its first row').toBe('bait:none');
    clickDead(bait, 'bait:43');
    move(bait, 'Down');
    expect(selectedRowId(bait.root), 'Down goes to the bait').toBe('bait:43');
  });

  it('A on the Submit row sends the drafted plan once, closes the menu and clears the draft [rb-186 C1.1]', () => {
    const k = make();
    k.shell.render(tacVm('wild', FOE_TURN));
    pressCycle(k, 1);
    draftMove(k, c(3, 2), c(3, 1), 'submit');
    expect(stripActions(k.root), 'fixture: a drafted Move').toEqual(['Move']);
    openMenuAt(k, c(3, 2), 'submit');
    choose(k, 'submit');
    expect(k.sent).toEqual([sentBy(2, W_MOVE_3_1)]);
    expect(menuOf(k.root), 'the menu is closed').toBeNull();
    expect(stripActions(k.root), 'the draft is gone').toEqual([]);
    expect(k.shell.hint().undo, 'nothing to undo').toBe(false);
  });

  it('A at rest opens the menu of an own unit alone: over a foe, a fainted unit or an empty tile nothing changes, over the other own unit that one is selected [rb-186 C1.1]', () => {
    const k = make();
    const fallen = unit({ unitId: 5, x: 0, y: 4, state: 'Fainted', curHp: 0 });
    k.shell.render(tacVm('wild', { units: [...tacUnits('wild'), fallen] }));
    pressCycle(k, 1);
    expect(k.shell.selectedUnitId, 'fixture: unit 2, not the first own unit').toBe(2);
    for (const [label, tile] of [
      ['a foe', c(5, 1)],
      ['an empty tile', c(4, 4)],
      ['a fainted unit', c(0, 4)],
    ] as const) {
      cursorTo(k, tile);
      const before = stateOf(k);
      pressA(k);
      expect(menuOf(k.root), `${label}: no menu`).toBeNull();
      expect(k.shell.selectedUnitId, `${label}: unit 2 is still selected`).toBe(2);
      expect(stateOf(k), `${label}: as it was`).toEqual(before);
    }

    const own = make();
    own.shell.render(tacVm('wild'));
    cursorTo(own, c(3, 2));
    expect(own.shell.selectedUnitId, 'fixture: unit 1 is selected').toBe(1);
    pressA(own);
    expect(own.shell.selectedUnitId, 'A over unit 2 selects it').toBe(2);
    expect(rowIds(own.root), 'and opens its pre-queue menu').toContain('submit');
  });

  it('a tile tap whose paint throws leaves the selection, the cursor and the remembered cursor as they were [rb-186 C1.1]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    move(k, 'Down');
    const before = stateOf(k);
    expect(k.shell.cursor, 'fixture: unit 1`s cursor is off its tile').toEqual(c(1, 2));
    withDockThrowing(k, () => click(tileAt(k.root, c(3, 2))));
    expect(stateOf(k), 'as before the tap').toEqual(before);
    pressCycle(k, 1);
    pressCycle(k, -1);
    expect(k.shell.cursor, 'unit 1 remembers its own cursor').toEqual(c(1, 2));
    click(tileAt(k.root, c(3, 2)));
    expect(k.shell.selectedUnitId, 'the same tap then selects unit 2').toBe(2);
  });

  it('a click on a menu row or a dock button whose paint throws leaves the menu, the toggle, the selection and the cursor as they were [rb-186 C1.1]', () => {
    const menu = make();
    menu.shell.render(tacVm('wild'));
    openMenuAt(menu, c(1, 1), 'menu row');
    expect(selectedRowId(menu.root), 'fixture: on the first row').toBe('move');
    withDockThrowing(menu, () => click(menuRow(menu.root, 'skills')));
    move(menu, 'Down');
    expect(selectedRowId(menu.root), 'Down walks the root list on').toBe('skills');

    const dock = make();
    dock.shell.render(tacVm('wild'));
    move(dock, 'Down');
    const before = stateOf(dock);
    expect(dock.shell.cursor, 'fixture: unit 1`s cursor is off its tile').toEqual(c(1, 2));
    withDockThrowing(dock, () => click(q(dock.root, '.tactics-dock-next')));
    expect(stateOf(dock), 'after Next').toEqual(before);
    expect(dock.shell.dangerOn, 'fixture: danger is off').toBe(false);
    withDockThrowing(dock, () => click(q(dock.root, '.tactics-dock-danger')));
    expect(dock.shell.dangerOn, 'after Danger').toBe(false);
    click(q(dock.root, '.tactics-dock-danger'));
    expect(dock.shell.dangerOn, 'control: Danger then turns it on').toBe(true);
    click(q(dock.root, '.tactics-dock-next'));
    expect(dock.shell.selectedUnitId, 'control: Next then selects unit 2').toBe(2);
  });
});

describe('TacticsBattle: what a new row and a throw leave', () => {
  it('when the last target of an aim goes, its list opens and the next button acts on that list [rb-186 C1.2]', () => {
    const skillGone = (): Kit => {
      const k = make();
      k.shell.render(tacVm('wild'));
      aimSkill(k, c(1, 1), 12, 'skill gone');
      expect(panelOf(k.root), 'fixture: the skill aim is open').not.toBeNull();
      k.shell.render(tacVm('wild', { units: withFainted(tacUnits('wild'), 3, 4) }));
      expect(rowIds(k.root), 'the skills list').toEqual(['skill:11', 'skill:12']);
      expect(selectedRowId(k.root), 'on its first row').toBe('skill:11');
      expect(panelOf(k.root), 'no forecast').toBeNull();
      return k;
    };
    const a = skillGone();
    pressA(a);
    expect(menuOf(a.root), 'A takes the first skill').toBeNull();
    pressA(a);
    expect(a.sent, 'and aims it').toEqual([sentBy(1, W_SKILL_11_SELF)]);
    const b = skillGone();
    pressB(b);
    expect(selectedRowId(b.root), 'B goes to the root menu').toBe('move');
    const down = skillGone();
    move(down, 'Down');
    expect(selectedRowId(down.root), 'Down goes to the next skill').toBe('skill:12');

    const recruitGone = (): Kit => {
      const k = make();
      k.fake.script.recruitTargets = [3];
      k.shell.render(tacVm('wild'));
      aimRecruit(k, 'bait:43', 'recruit gone');
      k.fake.script.recruitTargets = [];
      k.shell.render(tacVm('wild'));
      expect(rowIds(k.root), 'the bait list').toEqual(['bait:none', 'bait:43']);
      expect(selectedRowId(k.root), 'on its first row').toBe('bait:none');
      expect(panelOf(k.root), 'no forecast').toBeNull();
      return k;
    };
    const recruitB = recruitGone();
    pressB(recruitB);
    expect(selectedRowId(recruitB.root), 'B goes to the root menu').toBe('move');
    const recruitDown = recruitGone();
    move(recruitDown, 'Down');
    expect(selectedRowId(recruitDown.root), 'Down goes to the next bait').toBe('bait:43');
  });

  it('when the aimed target goes and others are left, the aim moves to the first of them and stays there when the one that went can be aimed at again [rb-186 C1.2]', () => {
    const units = [...tacUnits('wild'), foe({ unitId: 6, x: 6, y: 2 })];
    /** The aim is on unit 3, the first of three: Up wraps to unit 6, Down comes back. */
    const expectFirstOfThree = (k: Kit): void => {
      move(k, 'Up');
      expect(panelText(k, 'vs'), 'fixture: unit 6 is the last target').toBe(vsLine('unit#6'));
      move(k, 'Down');
      expect(panelText(k, 'vs'), 'fixture: on unit 3').toBe(vsLine('unit#3'));
    };
    const skill = make();
    skill.shell.render(tacVm('wild', { units }));
    aimSkill(skill, c(1, 1), 12, 'skill');
    expectFirstOfThree(skill);
    skill.shell.render(tacVm('wild', { units: withFainted(units, 3) }));
    expect(panelText(skill, 'vs'), 'the skill aim moves to unit 4').toBe(vsLine('unit#4'));
    // A render can be handed a unit that is back on the board; no game rule brings one back.
    skill.shell.render(tacVm('wild', { units }));
    expect(panelText(skill, 'vs'), 'and stays there').toBe(vsLine('unit#4'));
    expect(skill.shell.cursor).toEqual(c(5, 3));
    pressA(skill);
    expect(skill.sent).toEqual([sentBy(1, W_SKILL_12_ON_4)]);

    const recruit = make();
    recruit.fake.script.recruitTargets = [3, 4, 6];
    recruit.shell.render(tacVm('wild', { units }));
    aimRecruit(recruit, 'bait:43', 'recruit');
    expectFirstOfThree(recruit);
    recruit.fake.script.recruitTargets = [4, 6];
    recruit.shell.render(tacVm('wild', { units }));
    expect(panelText(recruit, 'vs'), 'the recruit aim moves to unit 4').toBe(vsLine('unit#4'));
    recruit.fake.script.recruitTargets = [3, 4, 6];
    recruit.shell.render(tacVm('wild', { units }));
    expect(panelText(recruit, 'vs'), 'and stays there').toBe(vsLine('unit#4'));
    expect(recruit.shell.cursor).toEqual(c(5, 3));
    pressA(recruit);
    expect(recruit.sent, 'with the bait it had').toEqual([sentBy(1, wireRecruit(4, 43))]);
  });

  it('a bait used up while it is in the aim leaves no bait in the panel and in the Recruit sent, even with another bait held, and is gone from the bait list [rb-186 C1.2]', () => {
    const noBait = baitLine(en('tactics.menu.noBait'));
    for (const [label, held, baits, rows] of [
      ['its row gone', [BAIT], [], ['bait:none']],
      ['its row at 0', [BAIT], [{ ...BAIT, count: 0 }], ['bait:none']],
      ['another bait held', [BAIT, BAIT_2], [BAIT_2], ['bait:none', 'bait:47']],
    ] as const) {
      const usedUp = (): Kit => {
        const k = make();
        k.fake.script.recruitTargets = [3];
        k.shell.render(tacVm('wild', { baits: held }));
        aimRecruit(k, 'bait:43', label);
        expect(panelText(k, 'bait'), `${label}: fixture: aimed`).toBe(baitLine(BAIT.name));
        k.shell.render(tacVm('wild', { baits }));
        return k;
      };
      const a = usedUp();
      expect(panelText(a, 'bait'), `${label}: the panel`).toBe(noBait);
      pressA(a);
      expect(a.sent, `${label}: the Recruit`).toEqual([sentBy(1, wireRecruit(3, undefined))]);
      const b = usedUp();
      pressB(b);
      expect(rowIds(b.root), `${label}: the bait list`).toEqual(rows);
    }
  });

  it('when the bait list loses the row under the cursor, the cursor is on the first row and A acts on it [rb-186 C1.2]', () => {
    const k = make();
    k.fake.script.recruitTargets = [3];
    k.shell.render(tacVm('wild', { baits: [BAIT, BAIT_2] }));
    openMenuAt(k, c(1, 1), 'bait list');
    choose(k, 'recruit');
    menuTo(k, 'bait:47');
    k.shell.render(tacVm('wild', { baits: [BAIT] }));
    expect(rowIds(k.root)).toEqual(['bait:none', 'bait:43']);
    expect(selectedRowId(k.root)).toBe('bait:none');
    pressA(k);
    expect(panelText(k, 'bait')).toBe(baitLine(en('tactics.menu.noBait')));
    pressA(k);
    expect(k.sent).toEqual([sentBy(1, wireRecruit(3, undefined))]);
  });

  it('when the root menu loses the row under the cursor, the cursor is on the first row and A acts on it [rb-186 C1.2]', () => {
    const k = holdableKit('root menu');
    openMenuAt(k, c(3, 2), 'root menu');
    menuTo(k, 'clear');
    const before = rowIds(k.root);
    expect(before.at(-1), 'fixture: Clear plan is the last row').toBe('clear');
    k.shell.render(tacVm('wild', FOE_TURN));
    expect(rowIds(k.root), 'fixture: only that row is gone').toEqual(before.slice(0, -1));
    expect(selectedRowId(k.root)).toBe('move');
    expect(stripActions(k.root), 'fixture: nothing is planned').toEqual([]);
    pressA(k);
    expect(menuOf(k.root), 'A leaves the menu for the Move aim').toBeNull();
    expect(tileHas(k.root, c(3, 1), 'tactics-tile--reach2'), 'fixture: in reach').toBe(true);
    cursorTo(k, c(3, 1));
    pressA(k);
    expect(stripActions(k.root), 'A on a tile in reach plans the Move').toEqual(['Move']);
  });

  it('when the selected unit faints on a foe`s turn, the first own unit is selected and the open menu or aim closes [rb-186 C1.2]', () => {
    const units = [...tacUnits('wild'), unit({ unitId: 6, x: 0, y: 4 })];
    for (const open of ['menu', 'aim'] as const) {
      const k = make();
      k.shell.render(tacVm('wild', { ...FOE_TURN, units }));
      pressCycle(k, 1);
      expect(k.shell.selectedUnitId, `${open}: fixture: unit 2`).toBe(2);
      if (open === 'menu') openMenuAt(k, c(3, 2), open);
      else aimSkill(k, c(3, 2), 12, open);
      expect(panelOf(k.root) !== null, `${open}: fixture: it is open`).toBe(open === 'aim');
      k.shell.render(tacVm('wild', { ...FOE_TURN, units: withFainted(units, 2) }));
      expect(k.shell.selectedUnitId, `${open}: the first own unit`).toBe(1);
      expect(k.shell.cursor, `${open}: on its tile`).toEqual(c(1, 1));
      expect(menuOf(k.root), `${open}: no menu`).toBeNull();
      expect(panelOf(k.root), `${open}: no aim`).toBeNull();
      move(k, 'Down');
      expect(k.shell.cursor, `${open}: the D-pad moves the cursor`).toEqual(c(1, 2));
    }
  });

  it('a unit that leaves the board loses its draft, and the other unit keeps its own [rb-186 C1.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild', FOE_TURN));
    draftMove(k, c(1, 1), c(2, 1), 'unit 1');
    pressCycle(k, 1);
    draftMove(k, c(3, 2), c(3, 1), 'unit 2');
    expect(k.shell.selectedUnitId, 'fixture: unit 2').toBe(2);
    expect(stripActions(k.root), 'fixture: unit 2 has a draft').toEqual(['Move']);
    k.shell.render(tacVm('wild', { ...FOE_TURN, units: withFainted(tacUnits('wild'), 2) }));
    // A render can be handed a unit that is back on the board; no game rule brings one back.
    k.shell.render(tacVm('wild', FOE_TURN));
    expect(k.shell.selectedUnitId, 'unit 1 is selected').toBe(1);
    expect(stripActions(k.root), 'unit 1`s draft is kept').toEqual(['Move']);
    pressCycle(k, 1);
    expect(k.shell.selectedUnitId, 'unit 2 again').toBe(2);
    expect(stripActions(k.root), 'without a draft').toEqual([]);
  });

  it('a cycle, a D-pad step and a danger toggle whose paint throws leave the selection, the cursor, the remembered cursor and the toggle as they were [rb-186 C1.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    move(k, 'Down');
    const before = stateOf(k);
    expect(k.shell.cursor, 'fixture: unit 1`s cursor is off its tile').toEqual(c(1, 2));

    withDockThrowing(k, () => pressCycle(k, 1));
    expect(stateOf(k), 'after the cycle').toEqual(before);

    withDockThrowing(k, () => move(k, 'Down'));
    expect(stateOf(k), 'after the step').toEqual(before);
    pressCycle(k, 1);
    expect(k.shell.selectedUnitId, 'fixture: cycled away').toBe(2);
    pressCycle(k, -1);
    expect(k.shell.cursor, 'unit 1 remembers the cursor of before the step').toEqual(c(1, 2));

    withDockThrowing(k, () => pressX(k));
    expect(k.shell.dangerOn, 'after the toggle').toBe(false);
    pressX(k);
    expect(k.shell.dangerOn, 'the same toggle again turns it on').toBe(true);
  });

  it('a Start whose submit sink throws keeps the draft and locks nothing: the next Start sends the plan [rb-186 C1.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    draftMove(k, c(1, 1), c(2, 1), 'draft');
    expect(stripActions(k.root), 'fixture: a drafted Move').toEqual(['Move']);
    k.failSubmit.on = true;
    expect(
      thrown(() => pressStart(k)),
      'fixture: the sink threw',
    ).toBeInstanceOf(Error);
    expect(k.sent, 'fixture: the sink was called once').toHaveLength(1);
    k.failSubmit.on = false;
    pressStart(k);
    expect(k.sent.slice(1), 'the whole plan').toEqual([sentBy(1, W_MOVE_2_1, W_END)]);
  });

  it('after a new battle whose render throws and an input whose paint throws, the next input still selects the active unit [rb-186 C1.2]', () => {
    const k = make();
    const vm = tacVm('wild', { activeUnitId: 2, turnIdx: 2 });
    k.shell.render(vm);
    expect(k.shell.selectedUnitId, 'fixture: unit 2 waits').toBe(2);
    renderThrowing(k, { ...vm, battleId: 2n });
    withDockThrowing(k, () => move(k, 'Down'));
    move(k, 'Down');
    expect(k.shell.selectedUnitId).toBe(2);
  });

  it('a row whose render throws changes nothing: the menu, the cursor and the board go on from the row before it, and the same row rendered again selects its active unit [rb-186 C1.2]', () => {
    const k = make();
    const wild3 = (): [string, string] => gridCell(q(k.root, '.tactics-unit[data-unit-id="3"]'));
    k.shell.render(tacVm('wild'));
    openMenuAt(k, c(1, 1), 'the row before');
    menuTo(k, 'skills');
    const before = stateOf(k);
    const next = tacVm('wild', {
      activeUnitId: 2,
      turnIdx: 2,
      units: tacUnits('wild').map((u) => (u.unitId === 3 ? { ...u, x: 4 } : u)),
    });
    renderThrowing(k, next);
    expect(stateOf(k), 'as before the row').toEqual(before);
    move(k, 'Down');
    expect(selectedRowId(k.root), 'Down walks the menu on').toBe('item');
    expect(k.shell.selectedUnitId, 'of unit 1').toBe(1);
    expect(wild3(), 'the repaint is of the old row').toEqual(['6', '2']);

    const again = make();
    again.shell.render(tacVm('wild'));
    renderThrowing(again, next);
    again.shell.render(next);
    expect(again.shell.selectedUnitId, 'the healthy render follows the turn').toBe(2);
    expect(again.shell.cursor).toEqual(c(3, 2));
  });

  it('a row whose render throws drops no draft, even when the drafting unit has fainted in it [rb-186 C1.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    draftMove(k, c(1, 1), c(2, 1), 'draft');
    expect(stripActions(k.root), 'fixture: a drafted Move').toEqual(['Move']);
    renderThrowing(k, tacVm('wild', { ...FOE_TURN, units: withFainted(tacUnits('wild'), 1) }));
    pressStart(k);
    expect(k.sent, 'Start sends the draft').toEqual([sentBy(1, W_MOVE_2_1, W_END)]);
  });

  it('a row that acknowledges a sent plan but whose render throws re-arms nothing: a second Start is swallowed until the row renders [rb-186 C1.2]', () => {
    const spent = tacUnits('wild').map((u) => (u.unitId === 1 ? { ...u, ap: 2 } : u));
    for (const [label, next] of [
      ['a READY row', tacVm('wild', { readyPlans: readyOf([[1, END_ONLY]]) })],
      ['a moved budget', tacVm('wild', { units: spent })],
    ] as const) {
      const k = make();
      k.shell.render(tacVm('wild'));
      pressStart(k);
      expect(k.sent, `${label}: fixture: the plan is sent`).toEqual([sentBy(1, W_END)]);
      renderThrowing(k, next);
      pressStart(k);
      expect(k.sent, `${label}: the second Start is swallowed`).toHaveLength(1);
      k.shell.render(next);
      k.shell.render(tacVm('wild'));
      pressStart(k);
      expect(k.sent, `${label}: control: the rendered row re-arms`).toHaveLength(2);
    }
  });

  it('a render whose paint fails keeps its new row: with an aim open, a tap on a tile that is no target repaints it whole [rb-186 C1.2]', () => {
    const k = make();
    k.shell.render(tacVm('wild'));
    aimSkill(k, c(1, 1), 12, 'new row');
    const next = tacVm('wild', { units: withFainted(tacUnits('wild'), 3) });
    withDockThrowing(k, () => k.shell.render(next));
    expect(panelText(k, 'vs'), 'fixture: the dock still shows the old row').toBe(vsLine('unit#3'));
    click(tileAt(k.root, c(0, 4)));
    expect(panelText(k, 'vs'), 'the tap repaints the dock').toBe(vsLine('unit#4'));
    expect(k.sent, 'and commits nothing').toEqual([]);
    expect(k.shell.cursor, 'the aim stays on its target').toEqual(c(5, 3));
  });
});
