// net/store.ts — the AuthoritativeStore.
//
// A READ-ONLY mirror of SpacetimeDB subscription truth. Written ONLY by the
// connection adapter's reducer/row callbacks (which convert SDK rows to these
// normalized shapes first); never by the renderer or the predictor (one-way data
// flow — `server -> store -> render`). Keyed Maps make a reconnect re-insert
// idempotent (overwrite, never the v1 array-store duplication). Each character
// records `receivedAt` + up to INTERP_MAX_DEPTH=4 authoritative snapshots
// so the M4b remote interpolation buffer can render between them. A per-transaction
// **batch-applied** signal (`flushBatch`) lets the loop reconcile once on a coherent
// snapshot rather than mid-update (the rubberband race) — the live SDK exposes only
// per-row callbacks, so the adapter coalesces them within a microtask and calls
// `flushBatch` once per transaction burst.
import type { WasmAction, WasmDirection, WasmMoveInput } from '../convert/convert';
import type { EventPayload, MoveEventKind as SdkMoveEventKind } from '../module_bindings/types';
import {
  BURST_EPSILON_MS,
  INTERP_JITTER_ALPHA,
  INTERP_MAX_DEPTH,
  JITTER_IDLE_GAP_STEPS,
} from '../shared/interpConfig';
import type { QueuedActionRule, RuleSide, UnitRow } from '../tactics/wasm';
// Type-only, therefore erased: no runtime import edge, no cycle. `AffinityName` is
// derived from the SDK-boundary registry (contract A7); `TrustTierName` comes from the
// eligibility port, which owns the hard-coded ascending TRUST_TIER_ORDER (A7/A8).
import type { TrustTierName } from '../ui/evolutionModel';
import type { AffinityName, TacticalKindName, TacticalPhaseName } from './rowConvert';

export type { AffinityName };

/** A monster's essence pool, one entry per affinity (contract §B). Keyed by affinity —
 *  never positional, never partial. */
export type EssenceByAffinity = Readonly<Record<AffinityName, number>>;

/** A character row's encounter hint (game-core `EncounterHint`): the encounter budget left, in
 *  cost units, and how many more accepted inputs start no wild battle. */
export interface StoreEncounterHint {
  readonly left: number;
  readonly grace: number;
}

/** A character row, normalized at the SDK boundary (ids `bigint`, enums as strings). */
export interface StoreCharacter {
  readonly entityId: bigint;
  readonly zoneId: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly facing: WasmDirection;
  readonly action: WasmAction;
  readonly moveStartedAtMs: bigint;
  readonly moveQueue: readonly WasmMoveInput[];
  /** The owner's reconciliation ack: the highest input seq the server has accepted for this
   *  character. Only the owner reads it. */
  readonly ackedSeq: bigint;
  /** The time of the row's latest write (ms since the Unix epoch, the writing transaction's
   *  timestamp): the row's place on the server timeline. */
  readonly writtenAtMs: bigint;
  /** Whether the player holds a movement direction (the server's published hold; false for an
   *  NPC). A watcher continues this remote's walk past its newest tile only while it is true. */
  readonly held: boolean;
  /** The countdown to the player's next wild battle, published only when it is close and the
   *  player can battle; absent otherwise (and for an NPC). */
  readonly encounterHint?: StoreEncounterHint;
}

/** The kinds of `move_event`, by name: the variants of game-core's `MoveEventKind`, read from
 *  the generated bindings. */
export type MoveEventKind = SdkMoveEventKind['tag'];

/** A `move_event` row, normalized at the SDK boundary: one change in a character's input, as the
 *  server published it when it accepted the input, or (`Leave`) the character's leaving the zone
 *  other than through a door, as the transaction that took it out published it. */
export interface StoreMoveEvent {
  readonly entityId: bigint;
  readonly zoneId: number;
  /** The character's accepted input seq at the change: comparable with a row's `ackedSeq`. */
  readonly seq: bigint;
  readonly kind: MoveEventKind;
  /** The facing after the change. */
  readonly dir: WasmDirection;
  /** The tile the change begins at; for a stop, the stop tile. */
  readonly fromX: number;
  readonly fromY: number;
  /** When the change begins on the server timeline (ms since the Unix epoch): the changed move's
   *  slot start; for a stop, the end of the last slot; for a leave, the server's time of it. */
  readonly fromSlotMs: bigint;
  /** The facing before the change. */
  readonly prevDir: WasmDirection;
  /** When the server accepted the input, or took the character out of the zone (ms since the
   *  Unix epoch). */
  readonly acceptedAtMs: bigint;
}

/** A kept move event and when it arrived, in ms on the clock `upsertCharacter` is given. */
export type StoredMoveEvent = StoreMoveEvent & { readonly arrivalMs: number };

/** How many move events the store keeps per character, newest last. */
export const MOVE_EVENTS_KEPT = 8;

/** One item of a character's feed: a row or a move event, numbered in arrival order. */
export type FeedItem =
  | { readonly n: number; readonly kind: 'row'; readonly row: StoreCharacter }
  | { readonly n: number; readonly kind: 'event'; readonly event: StoredMoveEvent };

/** How many feed items the store keeps per character, newest last. */
export const FEED_KEPT = 32;

/** How many feeds the store keeps of characters it no longer holds, the earliest departure
 *  dropped first. */
export const DEPARTED_FEEDS_KEPT = 64;

/** A player row, normalized (identity as its hex key string). */
export interface StorePlayer {
  readonly identity: string;
  readonly entityId: bigint;
  readonly name: string;
  readonly online: boolean;
  /** The minted number behind the player's tag (the row's `u32`); 0 when the row carries none. */
  readonly discriminator: number;
  /** The level of the player's lead monster (the row's `u8`); 0 with no party. */
  readonly leadLevel: number;
}

// NOTE: StoreMonsterPub is a `type` alias (not `interface`) — store.test.ts and
// rowConvert.test.ts probe fields via `as Record<string, unknown>`, which TS only
// permits for object-literal types (an interface lacks the implicit index-signature
// overlap). Same pattern as StoreInventory/StoreItemRow (M9c comment below).
/** A monster public projection row, normalized (no hidden IVs/EVs/nature). */
export type StoreMonsterPub = {
  readonly monsterId: bigint;
  readonly ownerIdentity: string;
  readonly speciesId: number;
  readonly nickname: string;
  readonly level: number;
  readonly xp: number;
  readonly currentHp: number;
  readonly statHp: number;
  readonly statAttack: number;
  readonly statDefense: number;
  readonly statSpeed: number;
  readonly statSpAttack: number;
  readonly statSpDefense: number;
  readonly partySlot: number;
  // --- EG4 (Migration A): the essence-graph projection. `bond` and
  // `evolvesTo` are RETIRED — evolution eligibility is now derived client-side from
  // these fields against the `evolution_path` rows (ui/evolutionModel.ts).
  readonly tier: number;
  readonly essence: EssenceByAffinity;
  /** Server-derived Bayesian-smoothed trust tier — copied VERBATIM, never re-derived. */
  readonly trustTier: TrustTierName;
  readonly qualityTimeTier: number;
  readonly nutritionPct: number;
  /** qf-3: the care cooldown anchor — server-epoch ms of the last successful care, copied verbatim
   *  from the private row (0n = never cared, or not yet rewritten since qf-3). An i64, so a bigint;
   *  compared with the wall clock ONLY through the client-wasm `care_remaining_ms` export, never
   *  by TypeScript arithmetic (the cooldown length lives in game-core). */
  readonly lastCareAtMs: bigint;
};

/** One entry of an evolution path's ORDERED essence requirement list (contract §B). */
export type StoreEssenceRequirement = {
  readonly affinity: AffinityName;
  readonly amount: number;
};

// NOTE: StoreEvolutionPath is a `type` alias (not `interface`) for consistency with the
// other store row types (StoreMonsterPub, StoreInventory, StoreItemRow).
/** One authored edge of the essence graph (public content — EG3). */
export type StoreEvolutionPath = {
  /** DB-internal key ONLY — the store map key (contract A1). NEVER read by a model or a
   *  view-model: `sync_content` RE-MINTS it on every content republish. */
  readonly pathId: bigint;
  readonly edgeId: number;
  readonly fromSpecies: number;
  readonly toSpecies: number;
  readonly minLevel: number;
  /** ORDERED (contract A10) — duplicate affinities are legal, never collapsed. */
  readonly essence: readonly StoreEssenceRequirement[];
  /** null = PERMISSIVE (the gate is ABSENT), never "requires the lowest tier". */
  readonly minTrustTier: TrustTierName | null;
  readonly minQualityTimeTier: number | null;
  readonly minNutritionPct: number | null;
};

/** A skill definition row, normalized (affinity as bare string). */
export interface StoreSkillRow {
  readonly id: number;
  readonly name: string;
  readonly affinity: string;
  readonly power: number;
  readonly accuracy: number;
  readonly pp: number;
}

/** Status condition display shape: tag is the variant name (e.g. "Poison"),
 *  turnsRemaining is only present for Sleep. */
export interface StoreStatusEffect {
  readonly tag: string;
  readonly turnsRemaining?: number;
}

/** Active weather effect shape: tag is the WeatherEffect variant name (e.g. "Rain"),
 *  turnsRemaining is the remaining turn count. */
export interface StoreWeather {
  readonly tag: string;
  readonly turnsRemaining: number;
}

/** A monster projected into battle — flat stats, normalized affinity. */
export interface StoreBattleMonster {
  readonly speciesId: number;
  readonly affinity: string;
  readonly level: number;
  readonly currentHp: number;
  readonly maxHp: number;
  readonly statHp: number;
  readonly statAttack: number;
  readonly statDefense: number;
  readonly statSpeed: number;
  readonly statSpAttack: number;
  readonly statSpDefense: number;
  readonly knownSkillIds: readonly number[];
  readonly status: StoreStatusEffect | null;
}

/** One side of the battle: the active slot index and the team roster. */
export interface StoreBattleSide {
  readonly active: number;
  readonly team: readonly StoreBattleMonster[];
}

/** A battle row, normalized (identities as hex strings, outcome as bare string). */
export interface StoreBattle {
  readonly battleId: bigint;
  readonly playerIdentity: string;
  readonly opponentIdentity: string;
  readonly outcome: string;
  readonly turnNumber: number;
  readonly sideA: StoreBattleSide;
  readonly sideB: StoreBattleSide;
  readonly partyMonsterIds: readonly bigint[];
  readonly opponentMonsterIds: readonly bigint[];
  readonly createdAtMs: bigint;
  /** Active weather effect. null = no active weather. */
  readonly weather: StoreWeather | null;
}

// NOTE: these two are `type` aliases (not `interface`s) on purpose — store.test.ts
// S8 single-casts a StoreInventory to `Record<string, unknown>` to probe snapshot
// isolation, which TS only permits for an object-literal type (an interface lacks
// the implicit index-signature overlap). Same fields, drop-in for a consumer.
/** An inventory row, normalized (identity as its hex key string; M9c). */
export type StoreInventory = {
  readonly invId: bigint;
  readonly ownerIdentity: string;
  readonly itemId: number;
  readonly count: number;
};

/** An item definition row, normalized (trainStat as bare string or null; M9c/M13d). */
export type StoreItemRow = {
  readonly id: number;
  readonly name: string;
  readonly description: string;
  readonly recruitBonus: number;
  readonly trainStat: string | null;
  readonly trainAmount: number;
  /** Server-set sell price in currency units (M13b). 0 = not sellable. */
  readonly sellPrice: bigint;
  /** StatusKind variant name cured by this item in battle, or null. */
  readonly cureStatus: string | null;
};

/** A shop definition row (public content; M13b/M13d). */
export type StoreShopRow = {
  readonly shopId: number;
  readonly name: string;
};

/** A shop stock entry row (public content; M13b/M13d). */
export type StoreShopItemRow = {
  readonly shopItemId: bigint;
  readonly shopId: number;
  readonly itemId: number;
  readonly buyPrice: bigint;
};

/** A player conversation row, normalized (ownerIdentity as hex string; M12d). */
export type StorePlayerConversation = {
  readonly ownerIdentity: string;
  readonly npcEntityId: bigint;
  readonly currentNodeId: string;
};

/** The caller's own wallet row, normalized (ownerIdentity as hex string).
 *  Sourced from the owner-scoped `my_wallet` view — never a whole-table subscription. */
export type StoreWallet = {
  readonly ownerIdentity: string;
  readonly balance: bigint;
};

/** The caller's own account row, normalized (identities as hex strings).
 *  Sourced from the owner-scoped `my_account` VIEW — never a whole-table subscription.
 *  `status` carries the AccountStatus tag bare; the FOUR Option columns pass through as
 *  `undefined` when absent (never fabricated to `0n`/`''` — the broke-vs-dark rule).
 *  `terminalAtMs` is the PRV1-4
 *  permanent-deletion marker: `0n` is a real marker value, so it must never be normalised
 *  away. */
export type StoreAccount = {
  readonly identity: string;
  readonly authIssuer: string;
  readonly createdAtMs: bigint;
  readonly lastLoginAtMs: bigint;
  readonly status: string;
  readonly deletionRequestedAtMs: bigint | undefined;
  readonly claimedFrom: string | undefined;
  readonly claimedAtMs: bigint | undefined;
  readonly terminalAtMs: bigint | undefined;
};

/** One `my_export_bundle` view row, normalised at the boundary.
 *
 *  Field-for-field the shape `ui/exportAssembly.ts`'s `ExportChunkInput` reads, so the store's
 *  rows feed `assembleExportBundle` with no adapter in between — but declared HERE rather than
 *  imported from `ui/`, because `net/` must not depend on the view layer.
 *
 *  Every value is the SERVER'S, verbatim: no coercion, no defaulting, no clamping. `payloadJson`
 *  in particular is spliced into the player's download byte-for-byte and is never parsed. */
export type StoreExportChunk = {
  readonly chunkId: bigint;
  readonly ownerIdentity: string;
  readonly requestId: bigint;
  readonly tableName: string;
  readonly chunkIndex: number;
  readonly totalChunks: number;
  readonly payloadJson: string;
  readonly createdAtMs: bigint;
};

/** One queued post-evolve reveal. The server's nested
 *  `EvolutionRevealRow`, normalised only in NAME: `monsterId` (u64) and `evolvedAtMs`
 *  (i64) stay `bigint`, the two species columns (u32) stay `number`. `evolvedAtMs` is
 *  display metadata — the transaction clock, identical across one evolution chain — and
 *  is never an ordering or a dedupe key: Vec order IS display order. */
export type StoreEvolutionReveal = {
  readonly monsterId: bigint;
  readonly fromSpecies: number;
  readonly toSpecies: number;
  readonly evolvedAtMs: bigint;
};

/** The caller's own `my_pending_evolution_notices` row. The view
 *  is an `Option` projection of a PK-keyed private table, so at most ONE row exists — the
 *  caller's — which is why the store holds it in a SLOT and not a keyed map. `entries` is
 *  authoritative and may legitimately be EMPTY: the ack drains a prefix and never deletes
 *  the row (the `player_wallet` rule), so "row present, no entries" is the normal
 *  post-dismissal state. */
export type StorePendingEvolutionNotice = {
  readonly ownerIdentity: string;
  readonly entries: readonly StoreEvolutionReveal[];
};

/** A player quest row, normalized (ownerIdentity as hex string; M12d). */
export type StorePlayerQuest = {
  readonly pqId: bigint;
  readonly ownerIdentity: string;
  readonly questId: string;
  readonly stepIndex: number;
};

/** A heal location row (public content; M12d). */
export type StoreHealLocationRow = {
  readonly locationId: number;
  readonly zoneId: number;
  readonly tileX: number;
  readonly tileY: number;
  readonly costItemId?: number;
  readonly costQty: number;
  readonly cooldownMs: number;
  // u64 server-side — bigint end-to-end, REQUIRED (
  // same no-Number() doctrine as StoreWallet.balance).
  readonly costCurrency: bigint;
};

/** An NPC row, normalized (entityId as bigint; M12d). */
export type StoreNpcRow = {
  readonly entityId: bigint;
  readonly npcId: string;
  readonly zoneId: number;
  readonly homeX: number;
  readonly homeY: number;
  readonly wanderRadius: number;
  readonly dialogueTreeId: string;
  /** The normalized NpcInteraction discriminated union.
   *  Total at the boundary (rowConvert AC-16): unknown/malformed SDK payloads
   *  arrive here already degraded to `{ kind: 'dialogue' }`. */
  readonly interaction:
    | { readonly kind: 'dialogue' }
    | { readonly kind: 'shop'; readonly shopId: number }
    | { readonly kind: 'heal'; readonly locationId: number };
};

/** A monster card snapshot (public display fields only — no genes). */
export type StoreMonsterCard = {
  readonly monsterId: bigint;
  readonly speciesId: number;
  readonly nickname: string;
  readonly level: number;
  readonly currentHp: number;
  readonly statHp: number;
};

/** A trade item line (item_id + quantity to trade). */
export type StoreTradeItem = {
  readonly itemId: number;
  readonly qty: number;
};

/** A battle challenge row, normalized (identities as hex strings). */
export type StoreBattleChallenge = {
  readonly challengeId: bigint;
  readonly challenger: string;
  readonly target: string;
  readonly challengerPartyIds: readonly bigint[];
  /** 'Pending' | 'Accepted' | 'Declined' | 'Cancelled' */
  readonly status: string;
  readonly createdAtMs: bigint;
};

/** One side of a trade session: what its owner put in, and the server's cards of the monsters. */
export type StoreTradeSessionOffer = {
  readonly monsterIds: readonly bigint[];
  readonly items: readonly StoreTradeItem[];
  readonly currency: bigint;
  readonly cards: readonly StoreMonsterCard[];
};

/** A trade session row from the participant-scoped `my_trade_session` view, normalized
 *  (identities as hex strings). A live row is an open session; a closed one is deleted. */
export type StoreTradeSession = {
  readonly sessionId: bigint;
  readonly opener: string;
  readonly partner: string;
  readonly openerOffer: StoreTradeSessionOffer;
  readonly partnerOffer: StoreTradeSessionOffer;
  readonly openerConfirmed: boolean;
  readonly partnerConfirmed: boolean;
  readonly revision: bigint;
  readonly createdAtMs: bigint;
};

// NOTE: StoreProfile is a `type` alias (not `interface`) — the tests probe
// fields via `as Record<string, unknown>`, which TS only permits for object-literal
// types (same pattern as StoreMonsterPub/StoreInventory above).
/** A ranked profile row, normalized (identity as its hex key string). */
export type StoreProfile = {
  readonly identity: string;
  readonly name: string;
  readonly rating: number;
  readonly wins: number;
  readonly losses: number;
};

/** A species row, normalized (affinity as bare string). */
export interface StoreSpeciesRow {
  readonly id: number;
  readonly name: string;
  readonly baseHp: number;
  readonly baseAttack: number;
  readonly baseDefense: number;
  readonly baseSpeed: number;
  readonly baseSpAttack: number;
  readonly baseSpDefense: number;
  readonly affinity: string;
  readonly learnableSkillIds: readonly number[];
}

/** A positional snapshot stamped with local receive time (remote interpolation). */

// --- bt-12 (BT12.1): the seven tactical views, normalized -------------------------------------
// API FREEZE (plan §3.2 + REV 2 A13): identities as hex strings, u64/i64 as bigint, unit-variant
// enums as their names, the unit's rules-facing fields as the ONE bt-11 `UnitRow` join
// (`unitRowOf`), queue entries in the wasm serde form, event payloads as the binding `EventPayload`
// (the ticker, the presentation and the results panel all consume it). Type-only imports, erased.
export type StoreTurnState =
  | { readonly kind: 'NotActive' }
  | { readonly kind: 'Waiting'; readonly unitId: number }
  | { readonly kind: 'Advancing' };
export type StoreTacticalBattle = {
  readonly battleId: bigint;
  readonly kind: TacticalKindName;
  readonly format: number;
  readonly mapId: number;
  readonly contentVersion: number;
  readonly phase: TacticalPhaseName;
  readonly round: number;
  readonly initiative: readonly number[];
  readonly turnIdx: number;
  readonly turnState: StoreTurnState;
  readonly tiePrioritySide: RuleSide;
  readonly pendingPadMs: number;
  readonly attackDamageDealtA: number;
  readonly attackDamageDealtB: number;
};
export type StoreBattleUnit = {
  readonly unitId: number;
  readonly battleId: bigint;
  /** The owning player's hex identity; null for a wild. */
  readonly owner: string | null;
  readonly monsterId: bigint | null;
  readonly affinity: AffinityName;
  /** The rules port's row (side, slot, pos, hp, status, budget, guard, state, stance, wild_index). */
  readonly row: UnitRow;
};
export type StoreBattleQueue = {
  readonly unitId: number;
  readonly battleId: bigint;
  readonly owner: string;
  readonly entries: readonly QueuedActionRule[];
  readonly submittedAtMs: bigint;
};
export type StoreBattleDeploy = {
  readonly deployId: bigint;
  readonly battleId: bigint;
  readonly owner: string;
  readonly side: RuleSide;
  readonly picks: readonly { readonly monsterId: bigint; readonly slot: number }[];
  readonly locked: boolean;
};
export type StoreBattleClock = {
  readonly clockId: bigint;
  readonly battleId: bigint;
  readonly side: RuleSide;
  readonly player: string;
  readonly windowSeq: number;
  readonly windowOpenMs: bigint | null;
  readonly deadlineMs: bigint | null;
  readonly windowsThisUnitTurn: number;
  readonly idleMsTotal: bigint;
  readonly autopassCount: number;
};
export type StoreBattleEvent = {
  readonly eventId: bigint;
  readonly battleId: bigint;
  readonly seq: number;
  readonly round: number;
  readonly payload: EventPayload;
};
export type StoreFormation = {
  readonly ownerIdentity: string;
  readonly monsterIds: readonly bigint[];
};

export interface Snapshot {
  readonly tileX: number;
  readonly tileY: number;
  readonly receivedAt: number; // performance.now()
  /** The row's `writtenAtMs`, as a number: where the row sits on the server timeline. */
  readonly writtenAtMs: number;
}

/** One authoritative position change of a character, as it arrived. */
export interface PositionChange {
  /** Tile delta from the tile before it; a walked step is 1 on exactly one axis. */
  readonly dx: number;
  readonly dy: number;
  /** Wall-clock arrival (ms). */
  readonly arrivedAt: number;
}

export interface StoredCharacter {
  /** The newest row. A same-tile update replaces it, sets `rowReceivedAt` and may set
   *  `turnedInPlace`, and changes nothing else here. */
  readonly row: StoreCharacter;
  /** Wall-clock arrival (ms) of the newest row, `row`. Every row sets it, a same-tile row too.
   *  Absent on a hand-built character. */
  readonly rowReceivedAt?: number;
  /** Wall-clock arrival of the newest snapshot: the base the next jitter sample is measured
   *  from. */
  readonly receivedAt: number;
  /** Newest authoritative snapshot. Alias for snapshots[last]. */
  readonly latest: Snapshot;
  /** Second-newest snapshot; undefined on first sight. Alias for snapshots[last-1].
   *  Kept for backward compat with RenderResolver (which falls back to interpolate
   *  when snapshots is absent) and existing test fixtures. */
  readonly prev: Snapshot | undefined;
  /** Ordered oldest-first; newest = latest; length ≤ INTERP_MAX_DEPTH.
   *  Deeper than the former 2-snapshot cap to keep the pre-burst snapshot alive
   *  for interpolateHistory to bracket against during burst delivery. */
  readonly snapshots: readonly Snapshot[];
  /** EWMA of inter-arrival deviation from STEP_MS (ms); 0 = smooth/no history.
   *  Fed to adaptiveInterpDelayMs in RenderResolver. */
  readonly jitterEwma: number;
  /** The last two position changes, older first; empty after first sight and after a snap,
   *  which are not steps. RenderResolver reads a remote's walk from it. Absent on a
   *  hand-built character, which reads as no position change. */
  readonly positionChanges?: readonly PositionChange[];
  /** True once the character has turned since its last step: a same-tile row faced another
   *  way than the row before it, or the row that stepped does not face along its step (the
   *  server published a step and the turn after it as one row). False again at the next
   *  position change that faces along its step. A character that turned is not walking on,
   *  even if it turns back. */
  readonly turnedInPlace?: boolean;
}

/** The tile a step in each direction moves by. */
export const FACING_STEP: Readonly<Record<WasmDirection, readonly [number, number]>> = {
  North: [0, -1],
  South: [0, 1],
  East: [1, 0],
  West: [-1, 0],
};

/** Whether `row` faces along the move that brought it from `before`'s tile. A facing this page
 *  does not know (rows are not checked against the four) faces along no step. */
function facesAlongStep(row: StoreCharacter, before: StoreCharacter): boolean {
  const step = Object.hasOwn(FACING_STEP, row.facing) ? FACING_STEP[row.facing] : undefined;
  return (
    step !== undefined &&
    Math.sign(row.tileX - before.tileX) === step[0] &&
    Math.sign(row.tileY - before.tileY) === step[1]
  );
}

/** The last profiles version handed out, by any store: versions are unique across instances, so a
 *  memo keyed on one can never mistake one store's profiles for another's. */
let lastProfilesVersion = 0;

export class AuthoritativeStore {
  readonly #chars = new Map<bigint, StoredCharacter>();
  /** The newest `MOVE_EVENTS_KEPT` move events of each held character, oldest first. */
  readonly #moveEvents = new Map<bigint, readonly StoredMoveEvent[]>();
  /** The newest `FEED_KEPT` rows and move events of each held character, in arrival order, and
   *  of each character in `#departed`. */
  readonly #feeds = new Map<bigint, readonly FeedItem[]>();
  /** The characters removed whose feed is still kept, earliest departure first: a watcher draws a
   *  remote that left to the end of its known moves, and the events of the transaction that
   *  removed it can arrive after the removal. */
  readonly #departed = new Set<bigint>();
  /** The `n` of each character's last feed item. Never cleared: a character that leaves and
   *  comes back numbers on, so a reader holding an old `n` sees that it missed items. */
  readonly #feedCount = new Map<bigint, number>();
  readonly #players = new Map<string, StorePlayer>();
  readonly #monsters = new Map<bigint, StoreMonsterPub>();
  readonly #species = new Map<number, StoreSpeciesRow>();
  readonly #battles = new Map<bigint, StoreBattle>();
  readonly #skills = new Map<number, StoreSkillRow>();
  readonly #inventory = new Map<bigint, StoreInventory>();
  readonly #itemDefs = new Map<number, StoreItemRow>();
  // EG4 (contract A1): keyed by `pathId`, NOT by `edgeId`. `sync_content` republishes
  // this table as N deletes + N inserts in ONE unordered transaction, re-minting
  // path_ids while KEEPING edge_ids — an edgeId-keyed map lets the stale delete wipe
  // the row the insert half just wrote, silently emptying the client's path map.
  readonly #evolutionPaths = new Map<bigint, StoreEvolutionPath>();
  // dialogue / quest / heal / npc maps
  readonly #conversations = new Map<string, StorePlayerConversation>();
  readonly #quests = new Map<bigint, StorePlayerQuest>();
  readonly #healLocations = new Map<number, StoreHealLocationRow>();
  /** Zone display names from `zone_def` (public content), keyed by zone id — the client's only
   *  zone-name source (qf-15). Content: cleared by `reset()`. */
  readonly #zoneNames = new Map<number, string>();
  readonly #npcs = new Map<bigint, StoreNpcRow>();
  readonly #npcsByNpcId = new Map<string, StoreNpcRow>();
  // shop content tables
  readonly #shops = new Map<number, StoreShopRow>();
  readonly #shopItems = new Map<bigint, StoreShopItemRow>();
  // battle_challenge rows (public table — challenger + target subscribe)
  readonly #challenges = new Map<bigint, StoreBattleChallenge>();
  // my_trade_session rows (the sessions this identity is in), by sessionId
  readonly #tradeSessions = new Map<bigint, StoreTradeSession>();
  // Profile rows keyed by identity hex: the leaderboard members' rows plus the caller's own
  // (the two `profile` queries in connection.ts). A member that leaves the top 100 arrives as a
  // delete (`removeProfile`), and so does a row the server deleted or re-keyed.
  readonly #profiles = new Map<string, StoreProfile>();
  /** Changes on every `upsertProfile`, every `removeProfile` that drops a row and `reset()`, and on
   *  nothing else (`profilesVersion()`). */
  #profilesVersion = ++lastProfilesVersion;
  // The caller's own wallet row. A SLOT, not a Map: the
  // `my_wallet` view returns exactly one row — the caller's — so a keyed map
  // would make another player's balance representable in the client cache.
  // Deliberately NO removeWallet: wallet rows are never deleted server-side, so
  // a view onDelete can only ever be the old half of an update pair.
  #ownWallet: StoreWallet | undefined;
  // `my_account` view returns exactly one row — the caller's — so a single slot (not a
  // keyed map) makes another player's account row structurally unrepresentable. Deliberately
  // NO removeAccount: account rows are never truly deleted server-side (delete_account flips
  // `status`), so a view onDelete can only be the old half of an update pair.
  #ownAccount: StoreAccount | undefined;
  // `my_export_bundle` is a PK-less Vec-VIEW, so it takes the `my_monster_pub` /
  // `my_battle` route — the whole map is rebuilt from the post-burst SDK cache
  // by `reconcileExportChunksFromView`, never written per row. Keyed by `chunk_id`, the row's
  // synthetic `#[auto_inc]` primary key: it is the only field unique per row (the view strips
  // the key, so it has to come out of the payload), and keying by `requestId` instead would
  // collapse a whole export to one chunk and leave it permanently `incomplete`.
  readonly #exportChunks = new Map<bigint, StoreExportChunk>();
  // The post-evolve reveal queue. A SLOT, not a Map, for the
  // `#ownWallet` / `#ownAccount` reason: `my_pending_evolution_notices` is an Option view
  // returning exactly ONE row — the caller's — so a keyed map would make another player's
  // evolution history representable in the client cache for free. Written ONLY by
  // `reconcileEvolutionNoticesFromView` (authoritative whole-set), never per row.
  #ownEvolutionNotices: StorePendingEvolutionNotice | undefined;
  readonly #batchListeners = new Set<() => void>();
  #dirty = false;
  /** Nominal server step interval (ms), used for burst detection + jitter EWMA.
   *  0 = disabled (tests that don't need adaptive behavior; backward compat). */
  readonly #stepMs: number;

  /**
   * @param stepMs - Server tick interval from wasm `step_ms()` export. When 0
   *   (default), burst detection and jitter estimation are disabled — existing
   *   tests that construct `new AuthoritativeStore()` are unaffected. */
  // bt-12 (BT12.1): the seven tactical views (keys: battleId / unitId / unitId / deployId / clockId /
  // eventId; the formation is the own Option-view slot).
  #tacticalBattles = new Map<bigint, StoreTacticalBattle>();
  #battleUnits = new Map<number, StoreBattleUnit>();
  #battleQueues = new Map<number, StoreBattleQueue>();
  #battleDeploys = new Map<bigint, StoreBattleDeploy>();
  #battleClocks = new Map<bigint, StoreBattleClock>();
  #battleEvents = new Map<bigint, StoreBattleEvent>();
  #ownFormation: StoreFormation | undefined;

  constructor(stepMs = 0) {
    this.#stepMs = stepMs;
  }

  // --- ingest (adapter-only; truth in) ------------------------------------------

  upsertCharacter(row: StoreCharacter, now: number): void {
    const existing = this.#chars.get(row.entityId);
    this.#departed.delete(row.entityId);
    this.#feed(row.entityId, (n) => ({ n, kind: 'row', row }));

    // Snap (drop prev) on zone change or large tile delta: interpolating
    // across a zone transition or a >1-tile jump smears the sprite through walls.
    const shouldSnap =
      existing !== undefined &&
      (row.zoneId !== existing.row.zoneId ||
        Math.abs(row.tileX - existing.row.tileX) > 1 ||
        Math.abs(row.tileY - existing.row.tileY) > 1);

    // A same-tile update is no position sample. The server writes one whenever a tick finds
    // the queue empty (`action` Idle), between the steps of a walk as well as after it, so
    // appending it would fill the ring with repeats of a tile and read as delivery jitter.
    // The row is still replaced: `facing`, `action`, the published queue and the ack stay
    // current.
    if (
      existing !== undefined &&
      !shouldSnap &&
      row.tileX === existing.row.tileX &&
      row.tileY === existing.row.tileY
    ) {
      this.#chars.set(row.entityId, {
        ...existing,
        row,
        rowReceivedAt: now,
        turnedInPlace: existing.turnedInPlace === true || row.facing !== existing.row.facing,
      });
      this.#dirty = true;
      return;
    }

    // Burst detection: when two snapshots for the same entity arrive
    // within BURST_EPSILON_MS of each other (same WebSocket flush), attempt to
    // assign a synthetic receivedAt one nominal step after the existing latest.
    // WHY: burst co-arrivals can share the same receivedAt millisecond, collapsing
    // the interpolation span to zero → instant position pop. A synthetic timestamp
    // spreads them temporally so interpolateHistory can bracket between them.
    // NOTE: the B-2 guard below prevents synthetic when stepMs >> BURST_EPSILON_MS
    // (typical production tick rates). In that case both snapshots keep their real
    // wall-clock receivedAt values, which are close-but-distinct (differ by the true
    // burst gap, typically < BURST_EPSILON_MS=20ms). The ring buffer's depth-4 history
    // handles this via its oldest pre-burst snapshot; the span≤0 guard in
    // interpolateHistory covers the rare true-zero-span case.
    let receivedAt = now;
    if (
      this.#stepMs > 0 &&
      existing !== undefined &&
      !shouldSnap &&
      now - existing.latest.receivedAt < BURST_EPSILON_MS
    ) {
      const synthetic = existing.latest.receivedAt + this.#stepMs;
      // B-2 guard: synthetic must stay within BURST_EPSILON_MS of wall-clock now.
      // WHY: if existing.latest.receivedAt is itself a chained synthetic far in the
      // future, an uncapped synthetic would push further ahead, breaking the ring-buffer
      // ordering invariant — the next genuine arrival (at wall-clock now) would land
      // BEFORE the over-extended synthetic, producing an unsorted ring that confuses
      // interpolateHistory. Trade-off: for large stepMs this guard prevents synthetic
      // entirely, which is acceptable (see NOTE above).
      //
      // Reachability: this synthetic assignment fires ONLY when `stepMs <
      // 2*BURST_EPSILON_MS` (= 40 ms). Proof:
      // the outer guard forces `d = now - existing.latest.receivedAt < BURST_EPSILON_MS`,
      // and this inner guard is `existing.latest.receivedAt + stepMs <= now + BURST_EPSILON_MS`
      // ⟺ `stepMs <= BURST_EPSILON_MS + d < 2*BURST_EPSILON_MS`. At the production
      // STEP_MS=200 the branch is UNREACHABLE (burst smoothness is carried by the
      // depth-4 ring buffer). store.test.ts pins this + BITES below the bound.
      if (synthetic <= now + BURST_EPSILON_MS) {
        receivedAt = synthetic;
      }
    }

    const latest: Snapshot = {
      tileX: row.tileX,
      tileY: row.tileY,
      receivedAt,
      writtenAtMs: Number(row.writtenAtMs),
    };

    // Build the snapshot ring buffer (oldest-first, max INTERP_MAX_DEPTH).
    // WHY: keeping more than 2 snapshots preserves the genuine pre-burst snapshot
    // so interpolateHistory has a real anchor when the render window is widened.
    let newSnapshots: readonly Snapshot[];
    if (existing === undefined || shouldSnap) {
      newSnapshots = [latest];
    } else {
      const base =
        existing.snapshots.length >= INTERP_MAX_DEPTH
          ? existing.snapshots.slice(1) // evict oldest to make room
          : existing.snapshots;
      newSnapshots = [...base, latest];
    }

    // Update jitter EWMA.
    // WHY: the estimate informs adaptiveInterpDelayMs in RenderResolver, which widens
    // the render window during bursty delivery so the pre-burst snapshot is bracketed.
    let newJitter = existing?.jitterEwma ?? 0;
    if (this.#stepMs > 0 && existing !== undefined && !shouldSnap) {
      // Use wall-clock now (not synthetic receivedAt) for the true interval measure.
      const interval = now - existing.receivedAt;
      // Idle-gap gate; the estimate is carried across the gap UNCHANGED,
      // never reset — the pre-idle value is the best available prior (D-C).
      if (interval <= JITTER_IDLE_GAP_STEPS * this.#stepMs) {
        const deviation = Math.abs(interval - this.#stepMs);
        newJitter = INTERP_JITTER_ALPHA * deviation + (1 - INTERP_JITTER_ALPHA) * newJitter;
      }
    }

    const positionChanges: readonly PositionChange[] =
      existing === undefined || shouldSnap
        ? []
        : [
            ...(existing.positionChanges ?? []).slice(-1),
            {
              dx: row.tileX - existing.row.tileX,
              dy: row.tileY - existing.row.tileY,
              arrivedAt: now,
            },
          ];

    this.#chars.set(row.entityId, {
      row,
      rowReceivedAt: now,
      // Always real wall-clock time — the jitter base for the NEXT update, written
      // even when the gate skips: gating this baseline would freeze the
      // estimator forever after any idle (each next interval, measured from the stale
      // base, would exceed the gate again, all session).
      receivedAt: now,
      latest,
      prev: newSnapshots.length >= 2 ? newSnapshots[newSnapshots.length - 2] : undefined,
      snapshots: newSnapshots,
      jitterEwma: newJitter,
      positionChanges,
      turnedInPlace: existing !== undefined && !shouldSnap && !facesAlongStep(row, existing.row),
    });
    this.#dirty = true;
  }

  #feed(entityId: bigint, item: (n: number) => FeedItem): void {
    const n = (this.#feedCount.get(entityId) ?? 0) + 1;
    this.#feedCount.set(entityId, n);
    this.#feeds.set(entityId, [...(this.#feeds.get(entityId) ?? []), item(n)].slice(-FEED_KEPT));
  }

  /** Drop a character's row and move events. Its feed is kept as a departed feed, the newest
   *  `DEPARTED_FEEDS_KEPT` departures' only. */
  removeCharacter(entityId: bigint): void {
    this.#moveEvents.delete(entityId);
    if (!this.#chars.delete(entityId)) return;
    this.#dirty = true;
    this.#departed.add(entityId);
    if (this.#departed.size > DEPARTED_FEEDS_KEPT) {
      const [earliest] = this.#departed;
      if (earliest !== undefined) {
        this.#departed.delete(earliest);
        this.#feeds.delete(earliest);
      }
    }
  }

  /** Keep one move event. For a held character it joins the kept events and the feed. For a
   *  character that left and whose feed is kept, it joins the feed alone: the events of the
   *  transaction that removed a character can arrive after its removal. For any other character
   *  it is dropped: its zone's rows have not arrived. It changes no other state and raises no
   *  batch signal (the watcher, when its flag is on, reads the feed every frame). */
  addMoveEvent(event: StoreMoveEvent, arrivalMs: number): void {
    const held = this.#chars.has(event.entityId);
    if (!held && !this.#departed.has(event.entityId)) return;
    const stored: StoredMoveEvent = { ...event, arrivalMs };
    if (held) {
      const kept = this.#moveEvents.get(event.entityId) ?? [];
      this.#moveEvents.set(event.entityId, [...kept, stored].slice(-MOVE_EVENTS_KEPT));
    }
    this.#feed(event.entityId, (n) => ({ n, kind: 'event', event: stored }));
  }

  /** One character's rows and move events in arrival order, oldest first: the newest `FEED_KEPT`.
   *  `n` counts the character's items from 1 with no gaps for as long as this store lives, so a
   *  reader that remembers the last `n` it read knows whether it missed one. Empty for a
   *  character the store neither holds nor keeps a departed feed of. */
  feed(entityId: bigint): readonly FeedItem[] {
    return this.#feeds.get(entityId) ?? [];
  }

  /** The kept move events of one character, oldest first; empty for a character with none. */
  moveEvents(entityId: bigint): readonly StoredMoveEvent[] {
    return this.#moveEvents.get(entityId) ?? [];
  }

  upsertPlayer(p: StorePlayer): void {
    this.#players.set(p.identity, p);
    this.#dirty = true;
  }

  removePlayer(identity: string): void {
    if (this.#players.delete(identity)) this.#dirty = true;
  }

  upsertMonster(m: StoreMonsterPub): void {
    this.#monsters.set(m.monsterId, m);
    this.#dirty = true;
  }

  removeMonster(monsterId: bigint): void {
    if (this.#monsters.delete(monsterId)) this.#dirty = true;
  }

  /** Reconcile the monster map to EXACTLY `rows` — the
   *  SDK's post-burst row set for the `my_monster_pub` view. The view has no
   *  primary key in 1.12.0 bindings, so updates arrive as unordered
   *  insert+delete pairs; rebuilding membership from the cache is
   *  ordering-immune and immune to multi-transaction coalescing. Every given
   *  row is upserted (payloads are authoritative), every absent id removed.
   *  The connection adapter calls this on a batch where its view is dirty
   *  (viewReconcile.ts): its rows changed, or a snapshot, rebuild, store reset
   *  or row-handler throw marked every view. A dirty view is rebuilt whole, so
   *  most rows it hands over are unchanged, and an unchanged row must NOT mark
   *  the batch dirty — re-notifying every UI listener for rows that did not
   *  change would be a render storm.
   *  Change detection is a generic own-key shallow compare so a future
   *  appended MonsterPub column can never silently drop out of it. */
  reconcileMonstersFromView(rows: readonly StoreMonsterPub[]): void {
    this.#reconcileKeyed(this.#monsters, rows, (r) => r.monsterId, shallowRowEq);
  }

  upsertSpecies(s: StoreSpeciesRow): void {
    this.#species.set(s.id, s);
    this.#dirty = true;
  }

  removeSpecies(id: number): void {
    if (this.#species.delete(id)) this.#dirty = true;
  }

  upsertBattle(b: StoreBattle): void {
    this.#battles.set(b.battleId, b);
    this.#dirty = true;
  }

  removeBattle(battleId: bigint): void {
    if (this.#battles.delete(battleId)) this.#dirty = true;
  }

  /** reconcile the battle map to EXACTLY `rows` — the
   *  SDK's post-burst row set for the `my_battle` view. Like `my_monster_pub`
   *  above, the view binding carries no primary key even on the
   *  2.8.1 codegen, so every state change arrives as an unordered
   *  insert+delete pair and `onUpdate` never fires; rebuilding membership from
   *  the cache is ordering-immune. Payloads are authoritative: every given row
   *  is upserted, every absent id removed, and an empty `rows` empties the map
   *  (the player is in no battle). Duplicate ids in one delivery collapse via
   *  the map key — a practice battle is stored once however often the view
   *  emits it. Change detection must be `deepRowEq`, not `shallowRowEq`:
   *  `StoreBattle` nests sideA/sideB team ARRAYS of monster objects rebuilt
   *  fresh by every `battleRowToStore` call, and the one-level compare reports
   *  those as changed on every reconcile — the render storm the monster reconcile's
   *  docstring warns about. Rows are REPLACED, never mutated in
   *  place: `StoreBattle` is readonly field-by-field and consumers hold
   *  references to published rows. */
  reconcileBattlesFromView(rows: readonly StoreBattle[]): void {
    this.#reconcileKeyed(this.#battles, rows, (r) => r.battleId, deepRowEq);
  }

  upsertSkill(s: StoreSkillRow): void {
    this.#skills.set(s.id, s);
    this.#dirty = true;
  }

  removeSkill(id: number): void {
    if (this.#skills.delete(id)) this.#dirty = true;
  }

  upsertItemDef(d: StoreItemRow): void {
    this.#itemDefs.set(d.id, d);
    this.#dirty = true;
  }

  removeItemDef(id: number): void {
    if (this.#itemDefs.delete(id)) this.#dirty = true;
  }

  upsertEvolutionPath(p: StoreEvolutionPath): void {
    this.#evolutionPaths.set(p.pathId, p);
    this.#dirty = true;
  }

  removeEvolutionPath(pathId: bigint): void {
    if (this.#evolutionPaths.delete(pathId)) this.#dirty = true;
  }

  // --- M12d: conversation / quest / heal / npc ingest --------------------------

  upsertConversation(row: StorePlayerConversation): void {
    this.#conversations.set(row.ownerIdentity, row);
    this.#dirty = true;
  }

  removeConversation(ownerIdentity: string): void {
    if (this.#conversations.delete(ownerIdentity)) this.#dirty = true;
  }

  upsertHealLocation(row: StoreHealLocationRow): void {
    this.#healLocations.set(row.locationId, row);
    this.#dirty = true;
  }

  removeHealLocation(locationId: number): void {
    if (this.#healLocations.delete(locationId)) this.#dirty = true;
  }

  upsertZoneName(zoneId: number, name: string): void {
    this.#zoneNames.set(zoneId, name);
    this.#dirty = true;
  }

  removeZoneName(zoneId: number): void {
    if (this.#zoneNames.delete(zoneId)) this.#dirty = true;
  }

  zoneName(zoneId: number): string | undefined {
    return this.#zoneNames.get(zoneId);
  }

  /** Upsert an NPC row into both the primary map (keyed by entityId) and the secondary
   *  npcId index. CRITICAL: purge the OLD npcId from the secondary index first if the
   *  entityId already exists (handles re-upsert where npcId changes). */
  upsertNpc(row: StoreNpcRow): void {
    const existing = this.#npcs.get(row.entityId);
    if (existing !== undefined && existing.npcId !== row.npcId) {
      this.#npcsByNpcId.delete(existing.npcId);
    }
    this.#npcs.set(row.entityId, row);
    this.#npcsByNpcId.set(row.npcId, row);
    this.#dirty = true;
  }

  removeNpc(entityId: bigint): void {
    const existing = this.#npcs.get(entityId);
    if (existing !== undefined) {
      this.#npcsByNpcId.delete(existing.npcId);
      this.#npcs.delete(entityId);
      this.#dirty = true;
    }
  }

  /** Emit ONE batch-applied signal iff something changed since the last flush.
   *  Called once per coalesced transaction burst by the connection adapter. */
  flushBatch(): void {
    if (!this.#dirty) return;
    this.#dirty = false;
    // per-listener try/catch (closes M8.8e residual). A throwing listener
    // is caught+logged and the loop continues, so one bad listener cannot starve
    // siblings (e.g. a crashing dialogueView listener must not freeze the renderer).
    for (const cb of [...this.#batchListeners]) {
      try {
        cb();
      } catch (err) {
        console.error('AuthoritativeStore.flushBatch: batch listener threw (continuing)', err);
      }
    }
  }

  onBatchApplied(cb: () => void): () => void {
    this.#batchListeners.add(cb);
    return () => {
      this.#batchListeners.delete(cb);
    };
  }

  /** Reconnect clean re-init: drop all stale rows (never merge), keep listeners so
   *  the running loop survives the reconnect. The predictor is reset separately. */
  reset(): void {
    this.#chars.clear();
    this.#moveEvents.clear();
    this.#feeds.clear();
    this.#departed.clear();
    this.#players.clear();
    this.#monsters.clear();
    this.#species.clear();
    this.#battles.clear();
    this.#skills.clear();
    this.#inventory.clear();
    this.#itemDefs.clear();
    this.#evolutionPaths.clear();
    // clear the 5 new maps
    this.#conversations.clear();
    this.#quests.clear();
    this.#healLocations.clear();
    this.#zoneNames.clear();
    this.#npcs.clear();
    this.#npcsByNpcId.clear();
    // shop content maps — cleared on disconnect; repopulated from the
    // initial onInsert burst when the subscription re-applies on reconnect.
    this.#shops.clear();
    this.#shopItems.clear();
    // my_trade_session rows — cleared on disconnect. The server deletes a player's sessions when
    // the identity's LAST live connection ends; otherwise the snapshot re-delivers them.
    this.#tradeSessions.clear();
    // battle_challenge rows — cleared on disconnect; server cancels the player's
    // outgoing pending challenges via on_disconnect (pvp.rs cancel_challenges_on_disconnect)
    // when the identity's LAST live connection ends.
    this.#challenges.clear();
    // Profile rows — cleared on disconnect; repopulated from the initial
    // onInsert burst when the subscription re-applies on reconnect.
    this.#profiles.clear();
    this.#profilesVersion = ++lastProfilesVersion;
    // Own-wallet slot — cleared on disconnect so a previous identity's balance
    // can never be surfaced to the next one; repopulated from the `my_wallet` view's
    // initial onInsert when the subscription re-applies.
    this.#ownWallet = undefined;
    // own-account slot — cleared on disconnect so a previous identity's account row
    // can never surface to the next one (every anonymous rebuild can mint a new identity);
    // repopulated from the `my_account` view's initial onInsert on reconnect.
    this.#ownAccount = undefined;
    // Export chunks — cleared on disconnect so a previous identity's personal-data
    // export can never surface to the next one; repopulated from the `my_export_bundle` view's
    // initial snapshot when the subscription re-applies (the `#ownAccount` rule, for a table
    // whose rows ARE the player's exported data).
    this.#exportChunks.clear();
    // The post-evolve reveal slot — cleared on disconnect so a previous identity's
    // evolution history can never surface to the next one (every anonymous rebuild can mint a
    // new identity); repopulated from the `my_pending_evolution_notices` view's initial
    // snapshot when the subscription re-applies.
    this.#ownEvolutionNotices = undefined;
    // bt-12: the seven tactical views — cleared on disconnect so a previous identity's battle,
    // plans, clocks, transcript, staging and remembered formation never surface to the next one;
    // repopulated from the views' initial snapshot when the subscription re-applies.
    this.#tacticalBattles.clear();
    this.#battleUnits.clear();
    this.#battleQueues.clear();
    this.#battleDeploys.clear();
    this.#battleClocks.clear();
    this.#battleEvents.clear();
    this.#ownFormation = undefined;
    this.#dirty = false;
  }

  // --- read (render / loop / reconcile read truth here; never write) -------------

  character(entityId: bigint): StoredCharacter | undefined {
    return this.#chars.get(entityId);
  }

  characters(): IterableIterator<StoredCharacter> {
    return this.#chars.values();
  }

  player(identity: string): StorePlayer | undefined {
    return this.#players.get(identity);
  }

  /** The lead level of the player whose character `entityId` is; 0 when no player row has it
   *  (an NPC). */
  leadLevelOf(entityId: bigint): number {
    for (const p of this.#players.values()) if (p.entityId === entityId) return p.leadLevel;
    return 0;
  }

  /** Own-character identification: identity -> player row -> entity_id. */
  ownEntityId(identity: string): bigint | undefined {
    return this.#players.get(identity)?.entityId;
  }

  ownCharacter(identity: string): StoredCharacter | undefined {
    const eid = this.ownEntityId(identity);
    return eid === undefined ? undefined : this.#chars.get(eid);
  }

  get characterCount(): number {
    return this.#chars.size;
  }

  /** Human player count (excludes NPC characters seeded by M12b+). */
  get playerCount(): number {
    return this.#players.size;
  }

  // --- monster + species read (M6c box/party view reads truth here) ----------
  // the `monster(id)` / `monsters()` accessors were
  // DELETED — they had zero production callers, and their absence is what
  // mechanically enforces the engaged-view deferral: no client code can read
  // another player's monster row, because no API can surface one. (Post-flip
  // the map only ever holds the caller's own rows anyway, so `monsterCount`
  // now equals `ownMonsters(identity).length` — the e2e leans on that.)

  ownMonsters(identity: string): StoreMonsterPub[] {
    const out: StoreMonsterPub[] = [];
    for (const m of this.#monsters.values()) {
      if (m.ownerIdentity === identity) out.push(m);
    }
    return out;
  }

  species(id: number): StoreSpeciesRow | undefined {
    return this.#species.get(id);
  }

  /** A defensive snapshot copy — a caller mutating it cannot corrupt the store
   *  (upholds the one-way `server -> store -> render` flow). */
  speciesMap(): ReadonlyMap<number, StoreSpeciesRow> {
    return new Map(this.#species);
  }

  get monsterCount(): number {
    return this.#monsters.size;
  }

  /** Every inventory row the store holds, of ANY owner — the e2e leak witness (the
   *  `monsterCount` idiom). Fed only by the owner-scoped `my_inventory` view, so it must equal
   *  `ownInventory(identity).length`; a larger value is another player's stack delivered to
   *  this client. A COUNT, never a row accessor (there is deliberately no unfiltered
   *  `inventories()`). */
  get inventoryRowCount(): number {
    return this.#inventory.size;
  }

  /** Distinct battle rows currently held — the e2e leak witness (15r-sec-a):
   *  a non-participant client must read 0 here while a battle it is not in
   *  runs elsewhere. */
  get battleCount(): number {
    return this.#battles.size;
  }

  // --- battle + skill read (M7c battle view reads truth here) ----------------

  battle(battleId: bigint): StoreBattle | undefined {
    return this.#battles.get(battleId);
  }

  /** Is `identity` one of the battle's two PARTICIPANT columns? A PvP accepter is stored
   *  in `opponentIdentity` (server-module/src/pvp.rs:289-297), so a `playerIdentity`-only
   *  match left side B with no battle at all. ONE condition shared by
   *  both accessors below, deliberately — two hand-written copies can drift (a fix landed
   *  on one and forgotten on the other). Exact equality against participant columns only.
   *  The transport already scopes rows to participants via the
   *  `my_battle` view, so this filter is defense-in-depth, not the primary boundary. */
  #isParticipant(b: StoreBattle, identity: string): boolean {
    return b.playerIdentity === identity || b.opponentIdentity === identity;
  }

  /** The player's own ongoing battle — matched in EITHER PvP role, `playerIdentity` OR
   *  `opponentIdentity` (participant-scoped transport).
   *  Returns the RAW server row: the store stays a mirror of server truth, and the
   *  own-side-is-sideA view projection lives in `ownPerspective()` below. When more than
   *  one Ongoing row matches, the HIGHEST battleId wins — the same tiebreak
   *  `latestPlayerBattle()` uses (T-RA-6). */
  ongoingBattle(identity: string): StoreBattle | undefined {
    // Pre-join guard: matching two participant columns instead of one turns "no match"
    // into "possible false match" for an empty identity (AC-3).
    if (identity === '') return undefined;
    let best: StoreBattle | undefined;
    for (const b of this.#battles.values()) {
      if (!this.#isParticipant(b, identity) || b.outcome !== 'Ongoing') continue;
      // Scan-and-keep-highest, NOT return-on-first-match: while this accessor matched a
      // single identity column at most one row could ever match, so an early return was
      // safe. Either-role matching makes TWO simultaneous Ongoing matches possible (you can
      // be the challenger in one battle and the accepter in another), and first-match-wins
      // would then hand back whichever row `Map` iteration reached first — insertion-order
      // nondeterminism, and a disagreement with latestPlayerBattle() about which battle is
      // "the" one. Both accessors must agree: the __game() DEV hook, the F9 bug bundle and
      // e2e/pvp-side-b.spec.ts's AC-1 witness all read THIS one.
      // bigint `>` (never Number()/Math.max — ids exceed 2^53; T1d).
      if (best === undefined || b.battleId > best.battleId) best = b;
    }
    return best;
  }

  /** The player's most-recent battle of ANY outcome (highest battleId among rows where
   *  `identity` holds EITHER PvP role). Highest battleId = most recent
   *  (server auto-inc, monotonic; single current battle per player). Returns the RAW server
   *  row (see `ownPerspective()` for the view projection). Feeds the outcome-frame
   *  lifecycle; ongoingBattle() (Ongoing-only) matches the same either-role rule.
   * */
  latestPlayerBattle(identity: string): StoreBattle | undefined {
    // Pre-join guard — same reason as ongoingBattle() above (AC-3).
    if (identity === '') return undefined;
    let best: StoreBattle | undefined;
    for (const b of this.#battles.values()) {
      if (!this.#isParticipant(b, identity)) continue;
      // bigint `>` (never Number()/Math.max — ids exceed 2^53; T1d).
      if (best === undefined || b.battleId > best.battleId) best = b;
    }
    return best;
  }

  skill(id: number): StoreSkillRow | undefined {
    return this.#skills.get(id);
  }

  /** A defensive snapshot copy — a caller mutating it cannot corrupt the store
   *  (upholds the one-way `server -> store -> render` flow). */
  skillMap(): ReadonlyMap<number, StoreSkillRow> {
    return new Map(this.#skills);
  }

  // --- inventory + itemDef read (M9c raising/inventory view reads truth here) ----

  /** The player's own inventory (client-side owner filter, defense in depth behind the
   *  server-side owner-scoped `my_inventory` view). A FRESH array of FRESH row copies — a caller mutating the array OR a
   *  returned row's field cannot corrupt the store (one-way `server -> store ->
   *  render` flow; store.test.ts S8 deep-isolation). There is deliberately NO
   *  unfiltered `inventories()` accessor. */
  ownInventory(identity: string): StoreInventory[] {
    const out: StoreInventory[] = [];
    for (const i of this.#inventory.values()) {
      if (i.ownerIdentity === identity) out.push({ ...i });
    }
    return out;
  }

  itemDef(id: number): StoreItemRow | undefined {
    return this.#itemDefs.get(id);
  }

  /** A fresh Map of the item defs — adding/removing entries on the returned map
   *  cannot corrupt the store (same structure-copy contract as `speciesMap()` /
   *  `skillMap()`; upholds the one-way `server -> store -> render` flow). The row
   *  VALUES are shared by reference and `readonly`; consumers only read them. */
  itemDefs(): ReadonlyMap<number, StoreItemRow> {
    return new Map(this.#itemDefs);
  }

  // --- evolution-path read (the EG4 requirements panel reads truth here) -------

  evolutionPaths(): IterableIterator<StoreEvolutionPath> {
    return this.#evolutionPaths.values();
  }

  get evolutionPathCount(): number {
    return this.#evolutionPaths.size;
  }

  // --- M12d: conversation / quest / heal / npc read ----------------------------

  ownConversation(ownerIdentity: string): StorePlayerConversation | undefined {
    return this.#conversations.get(ownerIdentity);
  }

  ownQuests(ownerIdentity: string): StorePlayerQuest[] {
    const out: StorePlayerQuest[] = [];
    for (const q of this.#quests.values()) {
      if (q.ownerIdentity === ownerIdentity) out.push(q);
    }
    return out;
  }

  healLocations(): StoreHealLocationRow[] {
    return [...this.#healLocations.values()];
  }

  npc(entityId: bigint): StoreNpcRow | undefined {
    return this.#npcs.get(entityId);
  }

  npcByNpcId(npcId: string): StoreNpcRow | undefined {
    return this.#npcsByNpcId.get(npcId);
  }

  /** Returns all NPC rows as an array (for building the npcsMap in main.ts). */
  allNpcs(): StoreNpcRow[] {
    return [...this.#npcs.values()];
  }

  // --- M13d: shop row ingest (adapter-only) ------------------------------------

  upsertShop(row: StoreShopRow): void {
    this.#shops.set(row.shopId, row);
    this.#dirty = true;
  }

  removeShop(shopId: number): void {
    if (this.#shops.delete(shopId)) this.#dirty = true;
  }

  upsertShopItem(row: StoreShopItemRow): void {
    this.#shopItems.set(row.shopItemId, row);
    this.#dirty = true;
  }

  removeShopItem(shopItemId: bigint): void {
    if (this.#shopItems.delete(shopItemId)) this.#dirty = true;
  }

  // --- M13d: shop read ---------------------------------------------------------

  /** All shop definitions (public content — all players see all shops). */
  allShops(): StoreShopRow[] {
    return [...this.#shops.values()];
  }

  /** All shop stock entries filtered by shopId. */
  shopItemsByShopId(shopId: number): StoreShopItemRow[] {
    const out: StoreShopItemRow[] = [];
    for (const item of this.#shopItems.values()) {
      if (item.shopId === shopId) out.push(item);
    }
    return out;
  }

  /** All shop stock entries (for the model to filter by selected shop). */
  allShopItems(): StoreShopItemRow[] {
    return [...this.#shopItems.values()];
  }

  // --- battle_challenge ingest (adapter-only) ----------------------------

  upsertChallenge(challenge: StoreBattleChallenge): void {
    this.#challenges.set(challenge.challengeId, challenge);
    this.#dirty = true;
  }

  removeChallenge(challengeId: bigint): void {
    if (this.#challenges.delete(challengeId)) this.#dirty = true;
  }

  // --- battle_challenge read ---------------------------------------------

  /** All challenge rows (challenger + target subscribe to this public table). */
  allChallenges(): StoreBattleChallenge[] {
    return [...this.#challenges.values()];
  }

  /** All online players (for PvP challenge target selection). */
  allPlayers(): StorePlayer[] {
    return [...this.#players.values()];
  }

  // --- my_trade_session ingest/read ------------------------------------------

  /** Rebuild the session map from the `my_trade_session` view's post-burst cache (a PK-less Vec
   *  view: the `reconcileBattlesFromView` shape). AUTHORITATIVE: a `sessionId` absent from `rows`
   *  is deleted, which is how an executed, cancelled or auto-cancelled session leaves the client.
   *  `#dirty` is set only on a real change, so an unchanged burst wakes no listener. */
  reconcileTradeSessionsFromView(rows: readonly StoreTradeSession[]): void {
    this.#reconcileKeyed(this.#tradeSessions, rows, (r) => r.sessionId, deepRowEq);
  }

  /** Every trade session held, ascending by sessionId. */
  allTradeSessions(): StoreTradeSession[] {
    return [...this.#tradeSessions.values()].sort((a, b) =>
      a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0,
    );
  }

  // --- profile ingest/read (RL-13 leaderboard; adapter writes, view reads) --

  /** Upsert keyed by identity hex — reconnect re-inserts overwrite, never duplicate. */
  upsertProfile(row: StoreProfile): void {
    this.#profiles.set(row.identity, row);
    this.#profilesVersion = ++lastProfilesVersion;
    this.#dirty = true;
  }

  /** Drop a profile row that left the subscription: a member that fell out of the top 100 and is
   *  not the caller. An identity the store does not hold changes nothing. */
  removeProfile(identity: string): void {
    if (!this.#profiles.delete(identity)) return;
    this.#profilesVersion = ++lastProfilesVersion;
    this.#dirty = true;
  }

  /** An opaque stamp of the profile rows: a new value after every `upsertProfile` (an identical row
   *  included), every `removeProfile` that drops a row and every `reset()`, the same value
   *  otherwise, and never one another store has handed out. The leaderboard model memoises on it. */
  profilesVersion(): number {
    return this.#profilesVersion;
  }

  profile(identity: string): StoreProfile | undefined {
    return this.#profiles.get(identity);
  }

  /** All profile rows as a FRESH array each call — a caller mutating it cannot
   *  corrupt the store (one-way `server -> store -> render` flow). */
  allProfiles(): StoreProfile[] {
    return [...this.#profiles.values()];
  }

  // --- own-wallet slot ingest/read (`my_wallet` view) --------------

  /** Replace the own-wallet slot (insert-wins: the view re-emits the whole row on
   *  every balance change). Deliberately NO removeWallet counterpart — wallet rows
   *  are never deleted server-side, so an onDelete is only ever the old half of an
   *  update pair, and `reset()` is the sole clearing path. */
  upsertWallet(row: StoreWallet): void {
    this.#ownWallet = row;
    this.#dirty = true;
  }

  /** The own wallet ONLY when it belongs to `identity` — client-side owner filter,
   *  defense in depth behind the server-side owner-scoped view. */
  ownWallet(identity: string): StoreWallet | undefined {
    const slot = this.#ownWallet;
    return slot !== undefined && slot.ownerIdentity === identity ? slot : undefined;
  }

  /** Set the single own-account slot, replacing any prior row, and mark the batch dirty.
   *  `my_account` is wired with BOTH onInsert AND onUpdate (`status`/`claimedFrom` mutate
   *  post-provisioning), so every upsert must dirty the store. Deliberately NO
   *  removeAccount — `reset()` is the sole clearing path (mirror of `upsertWallet`). */
  upsertAccount(row: StoreAccount): void {
    this.#ownAccount = row;
    this.#dirty = true;
  }

  /** The own account ONLY when it belongs to `identity` — client-side owner filter (G29),
   *  defense in depth behind the server-side owner-scoped view. A reconnect that mints a new
   *  identity must never keep reading the previous identity's account row (AUTH-51). */
  ownAccount(identity: string): StoreAccount | undefined {
    const slot = this.#ownAccount;
    return slot !== undefined && slot.identity === identity ? slot : undefined;
  }

  /** Rebuild the whole inventory map from the post-burst `my_inventory` cache — the
   *  `reconcileMonstersFromView` / `reconcileExportChunksFromView` shape. `my_inventory` is a
   *  PK-less Vec view, so the SDK never fires onUpdate and a count change arrives as an unordered
   *  insert+delete pair; rebuilding from the cache is ordering-immune.
   *
   *  AUTHORITATIVE: an `invId` absent from `rows` is DELETED (a stack consumed to zero is
   *  deleted server-side). `#dirty` is set only on a REAL change. */
  reconcileInventoryFromView(rows: readonly StoreInventory[]): void {
    this.#reconcileKeyed(this.#inventory, rows, (r) => r.invId, shallowRowEq);
  }

  /** Rebuild the quest map from the post-burst `my_player_quest` cache — the
   *  `reconcileInventoryFromView` shape. The view is PK-less, so a step advance arrives as an
   *  unordered insert+delete pair under one `pqId`; rebuilding from the cache is ordering-immune.
   *
   *  AUTHORITATIVE: a `pqId` absent from `rows` is DELETED (a completed quest's row is deleted
   *  server-side). `#dirty` is set only on a REAL change. */
  reconcileQuestsFromView(rows: readonly StorePlayerQuest[]): void {
    this.#reconcileKeyed(this.#quests, rows, (r) => r.pqId, deepRowEq);
  }

  /** Rebuild the whole chunk map from the post-burst `my_export_bundle` cache —
   *  the `reconcileMonstersFromView` / `reconcileBattlesFromView` shape.
   *
   *  AUTHORITATIVE: a `chunkId` absent from `rows` is DELETED. That is what makes a server-side
   *  purge (the 7-day TTL reaper, the deletion cascade) withdraw the client's download offer
   *  instead of leaving erased data downloadable forever.
   *
   *  `#dirty` is set only on a REAL change, so an unchanged burst costs no listener wake. */
  reconcileExportChunksFromView(rows: readonly StoreExportChunk[]): void {
    this.#reconcileKeyed(this.#exportChunks, rows, (r) => r.chunkId, shallowRowEq);
  }

  /** This player's export chunks ONLY — client-side owner filter, defense in
   *  depth behind the server-side owner-scoped view, and the FIRST of the two independent
   *  filters that keep another player's bytes out of the downloaded file (the second is
   *  `assembleExportBundle`'s own filter-first rule).
   *
   *  EXACT comparison — no case folding, no trimming: the `ownWallet` / `ownAccount` rule. */
  ownExportChunks(identity: string): readonly StoreExportChunk[] {
    const out: StoreExportChunk[] = [];
    for (const c of this.#exportChunks.values()) {
      if (c.ownerIdentity === identity) out.push(c);
    }
    return out;
  }

  /** Replace the post-evolve reveal slot from the post-burst `my_pending_evolution_notices`
   *  cache — the `reconcileExportChunksFromView` shape, not the
   *  `upsertWallet` insert-only one.
   *
   *  AUTHORITATIVE: `rows[0]` wins and an EMPTY `rows` CLEARS the slot. That is what makes a
   *  server-side withdrawal (the account-deletion cascade, the guest-claim rekey) take the
   *  reveal off the screen instead of stranding a notice about erased data behind an OK
   *  button whose ack now rejects forever. The view is an `Option` projection, so
   *  `rows.length <= 1` by construction and a longer delivery simply keeps the head — this
   *  path must never throw (it runs inside the shared flush closure).
   *
   *  Change detection is `deepRowEq`, NOT `shallowRowEq`: `entries` is an ARRAY of objects
   *  rebuilt fresh by every `pendingEvolutionNoticeRowToStore` call, and the one-level
   *  compare reports every one of them as changed — the render storm already seen in
   *  the sibling battle reconcile. This reconcile runs on a batch where its view is dirty,
   *  and a row-handler throw re-delivers an unchanged row, so an unchanged re-delivery must
   *  cost no listener wake. */
  reconcileEvolutionNoticesFromView(rows: readonly StorePendingEvolutionNotice[]): void {
    const next = rows[0];
    const prev = this.#ownEvolutionNotices;
    if (next === undefined) {
      if (prev === undefined) return;
      this.#ownEvolutionNotices = undefined;
      this.#dirty = true;
      return;
    }
    if (prev !== undefined && deepRowEq(prev, next)) return;
    this.#ownEvolutionNotices = next;
    this.#dirty = true;
  }

  /** The queued reveals ONLY when the slot belongs to `identity` — the client-side owner
   *  filter, defense in depth behind the server-side owner-scoped view, and
   *  the AUTH-51 guard `ownWallet` / `ownAccount` already apply: a reconnect can mint a NEW
   *  identity and the slot survives until the next reconcile.
   *
   *  EXACT comparison — no case folding, no trimming. Returns `[]` (never `undefined`) when
   *  there is no row or the row belongs to somebody else: every caller reads `[0]` off the
   *  result inside a batch listener. */
  ownEvolutionNotices(identity: string): readonly StoreEvolutionReveal[] {
    const slot = this.#ownEvolutionNotices;
    return slot !== undefined && slot.ownerIdentity === identity ? slot.entries : [];
  }

  // --- bt-12 (BT12.1): the seven tactical views ----------------------------------------------
  // Plan §3.2 + REV 2 A13. Each reconcile is AUTHORITATIVE (keep-set; an absent key is deleted) and
  // sets #dirty only on a real `deepRowEq` change (every row nests fresh objects per rebuild); the
  // formation is an Option-view slot (`rows[0]` wins, an empty list clears). Rows are replaced,
  // never mutated: consumers hold references to published rows.

  /** The keyed owner-view reconcile, shared by every `reconcile…FromView` whose view holds many
   *  rows: `map` ends up holding EXACTLY the keys of `rows`. `eq(stored, delivered)` is the
   *  caller's change detection (`shallowRowEq` or `deepRowEq`): a delivered row is stored when
   *  its key is new or `eq` reports a difference, and a key absent from `rows` is deleted.
   *  `#dirty` is set only when a row is stored or deleted. */
  #reconcileKeyed<K, V>(
    map: Map<K, V>,
    rows: readonly V[],
    keyOf: (row: V) => K,
    eq: (stored: V, delivered: V) => boolean,
  ): void {
    const keep = new Set<K>();
    for (const row of rows) {
      const key = keyOf(row);
      keep.add(key);
      const prev = map.get(key);
      if (prev === undefined || !eq(prev, row)) {
        map.set(key, row);
        this.#dirty = true;
      }
    }
    for (const key of [...map.keys()]) {
      if (!keep.has(key)) {
        map.delete(key);
        this.#dirty = true;
      }
    }
  }
  reconcileTacticalBattlesFromView(rows: readonly StoreTacticalBattle[]): void {
    this.#reconcileKeyed(this.#tacticalBattles, rows, (r) => r.battleId, deepRowEq);
  }
  reconcileBattleUnitsFromView(rows: readonly StoreBattleUnit[]): void {
    this.#reconcileKeyed(this.#battleUnits, rows, (r) => r.unitId, deepRowEq);
  }
  reconcileBattleQueuesFromView(rows: readonly StoreBattleQueue[]): void {
    this.#reconcileKeyed(this.#battleQueues, rows, (r) => r.unitId, deepRowEq);
  }
  reconcileBattleDeploysFromView(rows: readonly StoreBattleDeploy[]): void {
    this.#reconcileKeyed(this.#battleDeploys, rows, (r) => r.deployId, deepRowEq);
  }
  reconcileBattleClocksFromView(rows: readonly StoreBattleClock[]): void {
    this.#reconcileKeyed(this.#battleClocks, rows, (r) => r.clockId, deepRowEq);
  }
  reconcileBattleEventsFromView(rows: readonly StoreBattleEvent[]): void {
    this.#reconcileKeyed(this.#battleEvents, rows, (r) => r.eventId, deepRowEq);
  }
  reconcileFormationFromView(rows: readonly StoreFormation[]): void {
    const next = rows[0];
    const prev = this.#ownFormation;
    if (next === undefined ? prev !== undefined : prev === undefined || !deepRowEq(prev, next)) {
      this.#ownFormation = next;
      this.#dirty = true;
    }
  }
  tacticalBattle(battleId: bigint): StoreTacticalBattle | undefined {
    return this.#tacticalBattles.get(battleId);
  }
  /** Ascending unitId. */
  battleUnits(battleId: bigint): readonly StoreBattleUnit[] {
    return [...this.#battleUnits.values()]
      .filter((u) => u.battleId === battleId)
      .sort((a, b) => a.unitId - b.unitId);
  }
  /** `owner === identity` only ('' → none); ascending unitId. */
  ownQueue(battleId: bigint, identity: string): readonly StoreBattleQueue[] {
    if (identity === '') return [];
    return [...this.#battleQueues.values()]
      .filter((q) => q.battleId === battleId && q.owner === identity)
      .sort((a, b) => a.unitId - b.unitId);
  }
  /** Ascending clockId. */
  battleClocks(battleId: bigint): readonly StoreBattleClock[] {
    return [...this.#battleClocks.values()]
      .filter((c) => c.battleId === battleId)
      .sort((a, b) => (a.clockId < b.clockId ? -1 : a.clockId > b.clockId ? 1 : 0));
  }
  /** bt-15 (BT15.1): the owner-only deploy staging rows of `battleId`, ascending deployId — the
   *  own `locked` flag the PvP deploy panel reflects (a Practice battle has two own rows). */
  battleDeploys(battleId: bigint): readonly StoreBattleDeploy[] {
    return [...this.#battleDeploys.values()]
      .filter((d) => d.battleId === battleId)
      .sort((a, b) => (a.deployId < b.deployId ? -1 : a.deployId > b.deployId ? 1 : 0));
  }
  /** Ascending seq, then eventId. */
  battleEvents(battleId: bigint): readonly StoreBattleEvent[] {
    return [...this.#battleEvents.values()]
      .filter((e) => e.battleId === battleId)
      .sort((a, b) =>
        a.seq !== b.seq
          ? a.seq - b.seq
          : a.eventId < b.eventId
            ? -1
            : a.eventId > b.eventId
              ? 1
              : 0,
      );
  }
  /** The own formation row, by exact owner match ('' → undefined). */
  ownFormation(identity: string): StoreFormation | undefined {
    const slot = this.#ownFormation;
    return identity !== '' && slot !== undefined && slot.ownerIdentity === identity
      ? slot
      : undefined;
  }
}

// --- the ONE view-perspective seam -------------------------
// Companion to ongoingBattle()/latestPlayerBattle() above, which return RAW server rows
// in EITHER PvP role. A free function, not a store method, on purpose: it keeps the
// accessors honestly "a mirror of server truth" and keeps the projection directly
// unit-testable (store.test.ts T-OWNP-*).

/** Re-express `battle` so the CALLER's own side is always sideA — the projection that lets
 *  a PvP accepter (stored in `opponentIdentity`, server-module/src/pvp.rs:289-297) use a
 *  view layer that hardcodes sideA = the local player (`buildBattleViewModel`
 *  ui/battleModel.ts:239-271, `battleView.#renderOutcome` ui/battleView.ts:430-435).
 *
 *  Returned BY REFERENCE — no swap — when `identity` is `playerIdentity`, when it is in
 *  NEITHER role (never fabricate a perspective), or when `battle` is undefined. The
 *  `playerIdentity` test comes FIRST and that ordering is load-bearing: it is also what
 *  makes a practice battle (`playerIdentity === opponentIdentity`) a no-op
 *  instead of seating the player on the wrong side of their own mirror.
 *
 *  Otherwise sideA/sideB, playerIdentity/opponentIdentity and
 *  partyMonsterIds/opponentMonsterIds are exchanged (all six are load-bearing — the id
 *  lists feed the deploy panel's own party) and `outcome` SideAWins<->SideBWins is
 *  permuted. `battleId`, `turnNumber`, `weather`, `createdAtMs`, 'Ongoing', 'Fled' and any
 *  UNRECOGNIZED outcome string pass through verbatim — the last of these deliberately, so
 *  `parseOutcomeTag`'s bindings-regen drift detector (ui/battleModel.ts:203-213) still
 *  fires on a new server variant. Do not normalize or coerce an unknown tag.
 *
 *  VIEW-PERSPECTIVE ONLY — never feed the result to logs, the event ring, the F9 bug
 *  bundle, or a DEV hook; those carry server truth, where sideA is always the challenger,
 *  so that two players' bug bundles and event rings agree on who won.
 *
 *  NEVER MUTATE a projected view in place: the fast path returns a store-owned object by
 *  reference and the slow path shallow-swaps store-owned nested side objects, so an
 *  in-place edit would corrupt the canonical row for BOTH players. */
export function ownPerspective(battle: StoreBattle, identity: string): StoreBattle;
export function ownPerspective(
  battle: StoreBattle | undefined,
  identity: string,
): StoreBattle | undefined;
export function ownPerspective(
  battle: StoreBattle | undefined,
  identity: string,
): StoreBattle | undefined {
  if (battle === undefined) return undefined;
  // Two sequential by-reference fast paths, in THIS order — playerIdentity first is
  // load-bearing (see the practice-battle note above; pinned by T-OWNP-PRACTICE).
  if (identity === battle.playerIdentity) return battle; // I am side A (also: a practice battle)
  if (identity !== battle.opponentIdentity) return battle; // not a participant — never fabricate
  return {
    ...battle,
    playerIdentity: battle.opponentIdentity,
    opponentIdentity: battle.playerIdentity,
    sideA: battle.sideB,
    sideB: battle.sideA,
    partyMonsterIds: battle.opponentMonsterIds,
    opponentMonsterIds: battle.partyMonsterIds,
    outcome: swapWinnerTag(battle.outcome),
  };
}

/** SideAWins <-> SideBWins; EVERY other tag (including 'Ongoing', 'Fled' and an
 *  unrecognized one) is a fixed point. An involution, by construction. */
function swapWinnerTag(outcome: string): string {
  if (outcome === 'SideAWins') return 'SideBWins';
  if (outcome === 'SideBWins') return 'SideAWins';
  return outcome;
}

/** Generic own-key equality over plain row objects (reconcile change
 *  detection). Key-set + `===` per field, with ONE level of recursion into
 *  plain-object values: `StoreMonsterPub.essence` is a nested
 *  `Record<AffinityName, number>` rebuilt as a FRESH literal by every
 *  `monsterPubRowToStore` call, so a reference compare on it reports every
 *  unchanged row as changed — re-arming the exact render storm this guard
 *  exists to prevent (tester-caught). An appended primitive column is covered
 *  automatically (a hand-listed field compare would silently rot). */
function shallowRowEq(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const av = a[k];
    const bv = b[k];
    if (av === bv) continue;
    if (!nestedRecordEq(av, bv)) return false;
  }
  return true;
}

/** Full structural equality over row values: `===` on primitives (bigint-safe —
 *  `JSON.stringify` throws on bigint, so serialization is not an option here),
 *  element-wise recursion into arrays, own-key recursion into plain objects.
 *  Exists for the battle reconcile: `StoreBattle` nests
 *  sideA/sideB `team` ARRAYS of monster objects, which `shallowRowEq`'s
 *  one-level compare reports as changed on every rebuild — under-suppression is
 *  the render storm, over-suppression (e.g. comparing `turnNumber` alone) is a
 *  frozen HP bar, because `flee` and a PvP forfeit mutate `state.outcome`
 *  without bumping the turn. Cost is bounded: the battle map holds 0-2 rows —
 *  a SERVER invariant (battle.rs keep-latest-per-player GC),
 *  not a client guarantee. PLAIN DATA
 *  ONLY: a non-plain object with no own enumerable keys (Date, Map, Set)
 *  compares equal always — never add such a field to a store row type. */
function deepRowEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepRowEq(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!deepRowEq(ra[k], rb[k])) return false;
  }
  return true;
}

/** One-level nested compare: both values must be plain non-null objects whose
 *  own values are `===`-equal primitives (the `essence` shape). Anything
 *  deeper or non-object reports unequal — the safe direction (a spurious
 *  re-set, never a missed update). */
function nestedRecordEq(av: unknown, bv: unknown): boolean {
  if (typeof av !== 'object' || av === null || typeof bv !== 'object' || bv === null) return false;
  const ra = av as Record<string, unknown>;
  const rb = bv as Record<string, unknown>;
  const ka = Object.keys(ra);
  const kb = Object.keys(rb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (ra[k] !== rb[k]) return false;
  }
  return true;
}
