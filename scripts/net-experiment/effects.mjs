// The door and encounter rows (docs/net-experiment.md, "The door, encounter and tap rows"): each
// kind's walk on zone 1, its effect step and its stall, the burst's effect step, and the
// watcher of the door walk's destination zone. Pure: no clock, no files.
import { ownPauseBefore, slideBeforeSwap } from './measures.mjs';
import { protocolWalk } from './patterns.mjs';
import { DOOR_KINDS, ENCOUNTER_KINDS } from './plan.mjs';
import { mulberry32, seedOf } from './rng.mjs';
import { characterChanges } from './wslog.mjs';
import { pathTiles } from './zone-map.mjs';

const STEP_MS = 200;
export const DOOR_TILE = Object.freeze({ x: 1, y: 5 });
// The burst's effect steps, in turn over a cell's bursts.
const BURST_EFFECT_STEPS = Object.freeze([2, 3, 4]);

/** The burst's effect step for burst walk i: steps 2, 3 and 4 in turn. */
export function burstEffectStep(i) {
  if (!(Number.isInteger(i) && i >= 0))
    throw new Error(`a burst walk's index is 0 or more, not ${i}`);
  return BURST_EFFECT_STEPS[i % BURST_EFFECT_STEPS.length];
}

/** Where the door walk's second page watches from: zone 0, off the walk's path. */
export const DOOR_WALK_WATCHER = Object.freeze({ zoneId: 0, tile: Object.freeze({ x: 3, y: 3 }) });

/** Zone 0 as the rig routes it (`loadZone`): the door walk's watcher and the anchor tile. */
export const ZONE0_RIG = Object.freeze({
  watcher: DOOR_WALK_WATCHER.tile,
  anchor: Object.freeze({ x: 1, y: 4 }),
});

const stall = (ms, signalIndex) => ({ ms, signalIndex });
const afterN = (kind) => /^after([1-9])$/.exec(kind)?.[1];

/**
 * The routes on zone 1, by family and kind. The door is (1, 5), reached North up column 1 (the
 * turn kind along row 1 and down column 1, the door the 4th step after the turn); the grass is
 * (4, 9), reached West along row 9 (the turn kind West along row 7 and onto the grass at (9, 6)).
 * A stall signals on the path tile at `signalIndex`; the effect is the step at `effectIndex`.
 */
function route(family, kind, i) {
  const n = Number(afterN(kind));
  if (family === 'door') {
    if (n)
      return {
        start: { x: 1, y: 9 + n },
        legs: [{ dir: 'North', steps: 4 + n }],
        stall: stall(1000, 4),
        effectIndex: 4 + n,
      };
    if (kind === 'turn') {
      return {
        start: { x: 6, y: 1 },
        legs: [
          { dir: 'West', steps: 5 },
          { dir: 'South', steps: 4 },
        ],
        stall: stall(1000, 3),
        effectIndex: 9,
      };
    }
    if (kind === 'stall25')
      return {
        start: { x: 1, y: 10 },
        legs: [{ dir: 'North', steps: 5 }],
        stall: stall(2500, 4),
        effectIndex: 5,
      };
    if (kind === 'ends')
      return {
        start: { x: 1, y: 12 },
        legs: [{ dir: 'North', steps: 7 }],
        stall: null,
        effectIndex: 7,
      };
    if (kind === 'burst') {
      const e = burstEffectStep(i);
      return {
        start: { x: 1, y: 5 + e },
        legs: [{ dir: 'North', steps: 8 }],
        stall: null,
        effectIndex: e,
      };
    }
  }
  if (family === 'encounter') {
    if (n)
      return {
        start: { x: 8 + n, y: 9 },
        legs: [{ dir: 'West', steps: 4 + n }],
        stall: stall(1000, 4),
        effectIndex: 4 + n,
      };
    if (kind === 'turn') {
      return {
        start: { x: 15, y: 7 },
        legs: [
          { dir: 'West', steps: 6 },
          { dir: 'North', steps: 1 },
        ],
        stall: stall(1000, 4),
        effectIndex: 7,
      };
    }
    if (kind === 'stall25')
      return {
        start: { x: 9, y: 9 },
        legs: [{ dir: 'West', steps: 5 }],
        stall: stall(2500, 4),
        effectIndex: 5,
      };
    if (kind === 'burst') {
      const e = burstEffectStep(i);
      return {
        start: { x: 4 + e, y: 9 },
        legs: [{ dir: 'West', steps: 8 }],
        stall: null,
        effectIndex: e,
      };
    }
  }
  return null;
}

const EFFECT_KINDS = { door: DOOR_KINDS, encounter: ENCOUNTER_KINDS };

/**
 * Walk k of a door or encounter kind (burst walk `i` for the burst): the route as the runner
 * walks it, with its effect step and tile, its stall, and the zone A is in after the effect.
 * An honest walk releases at a phase of its last step drawn from `seedParts`; the burst is a
 * scripted sender's and has no release.
 */
export function effectWalk({ family, kind, k, seedParts, i }) {
  if (!Object.hasOwn(EFFECT_KINDS, family))
    throw new Error(`unknown effect family ${String(family)}`);
  if (!EFFECT_KINDS[family].includes(kind))
    throw new Error(`unknown ${family} kind ${String(kind)}`);
  const burst = kind === 'burst';
  if (burst && i === undefined) throw new Error('a burst walk needs its index i');
  const r = route(family, kind, i);
  const walk = protocolWalk(
    { start: r.start, legs: r.legs, ...(burst ? {} : { releasePhase: 0 }) },
    { k, seedParts },
  );
  return {
    ...walk,
    family,
    kind,
    effectIndex: r.effectIndex,
    effectTile: pathTiles(walk)[r.effectIndex],
    stall: r.stall,
    burst,
    zoneAfter: family === 'door' ? 0 : 1,
  };
}

/**
 * The stall of an effect walk, as the runner's stall signal takes it: the signal on the path
 * tile at the stall's index, the stall's length, and its start within the signal's step, drawn
 * from the row, frame rate and walk.
 */
export function effectStall(walk, { row_key, rateHz }) {
  if (walk.stall === null) return null;
  const tile = pathTiles(walk)[walk.stall.signalIndex];
  return {
    signals: [{ x: tile.x, y: tile.y, name: 'stall' }],
    startIn: mulberry32(seedOf('stall', row_key, rateHz, walk.k))() * STEP_MS,
    ms: walk.stall.ms,
  };
}

/**
 * The effect lead of a door's or a battle's stop: its step's slot start (the stop's
 * `from_slot_ms` is the end of that slot) less the time the effect acted; null with no stop.
 */
export function effectLead(event, { stepMs = STEP_MS } = {}) {
  if (event === null) return null;
  if (event?.kind !== 'StopWarp' && event?.kind !== 'StopEncounter') {
    throw new Error(`an effect lead is a warp's or a battle's, not a ${String(event?.kind)}`);
  }
  return event.from_slot_ms - stepMs - event.accepted_at_ms;
}

/** 1 when an effect lead is outside −60 to 150 ms, 0 inside, null with no lead. */
export function leadOutside(leadMs) {
  if (leadMs === null) return null;
  return leadMs < -60 || leadMs > 150 ? 1 : 0;
}

/** The path index of A's predicted tile at the stall: its last frame at or before `stallAtMs`. */
export function stepsAfterStall({ framesA, stallAtMs, walk }) {
  if (stallAtMs === null) return null;
  let last = null;
  for (const row of framesA) if (row[0] <= stallAtMs) last = row;
  if (last === null) return null;
  const at = pathTiles(walk).findIndex((t) => t.x === last[3] && t.y === last[4]);
  return at < 0 ? null : at;
}

/** The label of an encounter walk's battle by the step it fired on, read after the walk. */
export function encounterLabel({ walk, fireIdx, stallIdx }) {
  if (fireIdx === null) return 'none';
  if (walk.burst) return BURST_EFFECT_STEPS.includes(fireIdx) ? 'burst' : 'other';
  if (stallIdx === null) return 'other';
  const n = fireIdx - stallIdx;
  if (walk.stall?.ms === 2500) return n === 1 ? 'stall25' : 'other';
  if (walk.legs.length === 2 && fireIdx === walk.legs[0].steps + 1) return 'turn';
  if (n >= 1 && n <= 3) return `after${n}`;
  return n === 6 ? 'after6' : 'other';
}

/** The encounter rows' battles counted by label, per scheduled kind, as found. */
export function kindCounts(rows) {
  const out = {};
  for (const row of rows) {
    if (row.warmup || row.off_plan || !row.row_key.startsWith('encounter:')) continue;
    out[row.row_key] ??= {};
    const kinds = out[row.row_key];
    kinds[row.encounter_kind] = (kinds[row.encounter_kind] ?? 0) + 1;
  }
  return out;
}

/** game-core's `taming::encounter_cost` of a per-mille rate: what one grass step costs. */
export function encounterCost(rate) {
  if (rate <= 0) return 0;
  if (rate >= 1000) return 4294967295;
  return Math.round(-Math.log1p(-rate / 1000) * 65536);
}

/** Whether a countdown's hint says the next grass step, after the walk's inputs, starts a battle. */
export function primeDone({ hint, cost, inputsBeforeEffect }) {
  return hint !== null && hint.left <= cost && hint.grace <= inputsBeforeEffect + 1;
}

const ALONG = (from, to) => {
  if (to.x > from.x) return 'East';
  if (to.x < from.x) return 'West';
  if (to.y > from.y) return 'South';
  return 'North';
};

/**
 * A's next single step toward `target` in `targetZoneId` over the rig's open routes, through
 * the door between zones 1 and 0 (both at (1, 5)); null on the target. Just through the door,
 * A steps off it and back onto it to warp.
 */
export function doorRoute({ at, zoneId, target, targetZoneId }) {
  if (zoneId === targetZoneId) {
    return at.x === target.x && at.y === target.y ? null : ALONG(at, target);
  }
  if (at.x === DOOR_TILE.x && at.y === DOOR_TILE.y) return zoneId === 0 ? 'North' : 'South';
  return ALONG(at, DOOR_TILE);
}

/** The first event of an entity of the given kind ('StopWarp' or 'StopEncounter'), or null. */
export function effectAt({ events, entityId, kind }) {
  return events.find((e) => String(e.entity_id) === String(entityId) && e.kind === kind) ?? null;
}

/**
 * Whether the effect acted after the transaction that accepted its step. The step is the
 * `fireIdx`-th of A's accepted calls that moved it: a `Step`, or a `Face` toward the way A faced
 * (game-core moves it; a `Face` another way turns A in place), from the walk's `startFacing`.
 * An effect acts in that transaction, in a tick (its stop keeps the step's seq), or at the first
 * input accepted after it is due (its stop carries that input's seq); a release that came first
 * gives the release's seq. Null without an event, a fire index of 1 or more, or that many steps.
 */
export function effectDeferred({ event, calls, results, fireIdx, startFacing }) {
  if (event === null || fireIdx == null || fireIdx < 1) return null;
  const ok = new Map(
    results.filter((r) => r.outcome === 'ok').map((r) => [r.request_id, r.timestamp_ms]),
  );
  let facing = startFacing;
  const moves = [];
  for (const c of calls) {
    if (!ok.has(c.request_id)) continue;
    if (c.input === 'Step' || (c.input === 'Face' && c.dir === facing)) moves.push(c);
    if (c.input === 'Step' || c.input === 'Face') facing = c.dir;
  }
  const step = moves[fireIdx - 1];
  if (step === undefined) return null;
  return step.seq !== event.seq || event.accepted_at_ms - ok.get(step.request_id) > 0.5;
}

/** The path index of an effect's tile: its first place on the walk's path, or null. */
function fireIndex(walk, event) {
  if (event === null) return null;
  const at = pathTiles(walk).findIndex((t) => t.x === event.from_x && t.y === event.from_y);
  return at === -1 ? null : at;
}

const STOP_OF = { door: 'StopWarp', encounter: 'StopEncounter' };

/** The entity's own rows of a decoded server frame, inserts and updates, in order. */
function ownRows(messages, atMs, entityId) {
  return characterChanges(messages, atMs)
    .filter((c) => c.kind !== 'delete' && String(c.row.entity_id) === String(entityId))
    .map((c) => c.row);
}

/**
 * The server time a walk's warp or battle acted, read from A's own frames (`{ atMs, messages }`,
 * decoded, in arrival order): for a door, the write of A's first row outside `zoneId`; for an
 * encounter, the write of A's own row in the first frame that inserts a `my_battle` row. Null
 * when A's frames show neither.
 */
export function effectActedAt({ family, frames, entityId, zoneId }) {
  if (family !== 'door' && family !== 'encounter') {
    throw new Error(`an effect is a door's or an encounter's, not a ${String(family)}`);
  }
  for (const { atMs, messages } of frames) {
    if (family === 'door') {
      const away = ownRows(messages, atMs, entityId).find((row) => row.zone_id !== zoneId);
      if (away !== undefined) return away.written_at_ms;
      continue;
    }
    const battle = messages.some((m) =>
      m.tables.some((t) => t.table === 'my_battle' && t.inserts.length > 0),
    );
    if (battle) return ownRows(messages, atMs, entityId)[0]?.written_at_ms ?? null;
  }
  return null;
}

/**
 * The stop of a walk's warp or battle: its own `StopWarp` or `StopEncounter` when published;
 * otherwise, when the effect acted at `actedAtMs` after A's release had ended the walk (the
 * server publishes no second stop), A's last `StopReleased` by then, as the effect's stop at
 * that time (`released_first`). Null when there is neither. A `Leave` (the walker returned to the
 * healer after a lost battle, or signed out) is never the stop, wherever it stands in the list.
 */
export function effectEvent({ family, events, entityId, actedAtMs }) {
  const own = effectAt({ events, entityId, kind: STOP_OF[family] });
  if (own !== null || actedAtMs === null) return own;
  const release = events.findLast(
    (e) =>
      String(e.entity_id) === String(entityId) &&
      e.kind === 'StopReleased' &&
      e.accepted_at_ms <= actedAtMs,
  );
  if (release === undefined) return null;
  return { ...release, kind: STOP_OF[family], accepted_at_ms: actedAtMs, released_first: true };
}

/**
 * The effect columns of a walk A's page drove (docs/net-experiment.md, "The door and encounter
 * rows"): A's door warp or battle, where on the path and how far into its step it acted, how
 * many steps after the stall, whether it acted after its step's transaction, and A's own pause
 * and slide before it. `actedAtMs` is `effectActedAt`'s, for a walk whose release came first.
 */
export function effectColumns({
  family,
  walk,
  entityId,
  events,
  calls,
  results,
  framesA,
  stallAtMs,
  actedAtMs = null,
}) {
  const event = effectEvent({ family, events, entityId, actedAtMs });
  const fireIdx = fireIndex(walk, event);
  const stallIdx = stepsAfterStall({ framesA, stallAtMs, walk });
  const before = fireIdx !== null && fireIdx >= 1;
  return {
    event,
    effect_kind: event === null ? null : family === 'door' ? 'warp' : 'encounter',
    effect_lead_ms: effectLead(event),
    fire_idx: fireIdx,
    effect_after_stall: fireIdx !== null && stallIdx !== null ? fireIdx - stallIdx : null,
    effect_deferred: effectDeferred({
      event,
      calls,
      results,
      fireIdx,
      startFacing: walk.startFacing,
    }),
    own_pause_ms: before ? ownPauseBefore({ framesA, walk, effectIdx: fireIdx }) : null,
    slide_before_swap:
      before && family === 'door' ? slideBeforeSwap({ framesA, walk, effectIdx: fireIdx }) : null,
    encounter_kind: family === 'encounter' ? encounterLabel({ walk, fireIdx, stallIdx }) : null,
  };
}

/** The effect columns of a burst the scripted walker sent: its effect, step sends and refusals. */
export function burstColumns({ family, walk, entityId, events, sends, refusals }) {
  const event = effectAt({ events, entityId, kind: STOP_OF[family] });
  const fireIdx = fireIndex(walk, event);
  return {
    effect_kind: event === null ? null : family === 'door' ? 'warp' : 'encounter',
    effect_lead_ms: effectLead(event),
    fire_idx: fireIdx,
    burst_step: fireIdx,
    sends_n: sends.filter((s) => s.kind === 'step').length,
    refusals: { ...refusals },
    encounter_kind:
      family === 'encounter' ? encounterLabel({ walk, fireIdx, stallIdx: null }) : null,
  };
}

/** The source of a walk's effect, for its frames line: its own stop, a release, or A's rows. */
export function effectSource({ effect, actedAtMs }) {
  if (effect === null) return null;
  if (effect.event?.released_first) return 'release';
  if (effect.event != null) return 'event';
  return actedAtMs != null ? 'rows only' : null;
}
