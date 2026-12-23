// replay.mjs: a night's recorded walks replayed offline through the checkout's own watcher at
// chosen values. Pure: no file, no clock; the client's classes are passed in (replay-client.mjs).
//
// A run directory holds B's `character` changes (ws/<cell>.jsonl) and, for each walk, the keys A
// fired, A's and B's frames and the seq and kind of the move events B received. It does not hold
// those events' other columns, nor a row's facing. `walkFeed` rebuilds both for the rows in
// REPLAY_ROWS from what the server does with an input (game-core/src/move_event.rs) and what the
// client sends (client/src/shell/input.ts):
//
// - a press is sent at once; from rest its step's slot is the time the server accepted it;
// - a held step is sent when A's prediction starts it (A's predicted tile changes in its frames);
// - a release is sent at once and published as a stop carrying the seq of the last accepted input;
// - an event's tile is counted back from the walk's last stop along the tiles A predicted.
//
// A walk's list holds the walker's events alone. Another character that leaves the zone during
// the walk is in B's changes as its own rows and delete, which the walker's feed does not read,
// so the walk replays as it would without it. A list that holds a `Leave` is of a walker that
// left the zone itself, and is not rebuilt.
//
// When an event reached B is not recorded either. `walkFeed` gives each event a window the link
// allows and a model time inside it; `rebuildWalk` then places each event at the frame in its
// window where the watcher, at the values the night ran, draws nearest to what B recorded. The
// placing reads B's recorded positions, so a replay at the night's values is fitted to the night;
// a replay at other values reuses those arrival times.

import { rescoreRow } from './against.mjs';
import { toWalkRecords } from './records.mjs';
import { POOLS } from './verdict.mjs';
import { WALKABLE_GLYPHS } from './zone-map.mjs';

/** The row keys the replay rebuilds. Every other row is reported as not replayed. */
export const REPLAY_ROWS = Object.freeze(['press', 'turn', 'switch', 'x2.3']);
/** The watcher's values the nights `20261220T032515-c3986e99` and `20261221T172813-adf269f2` ran;
 *  a night on another buffer states its own (`--night` on the command line). */
export const NIGHT_VALUES = Object.freeze({ bufferMs: 20, compress: 0.9 });
/** How near a replay at the night's values comes to a cell's recorded mean to count as
 *  reproducing it; `first_px_ms` is held to one frame interval (`frameIntervalMs`). */
export const TOLERANCES = Object.freeze({
  excess_stand: 0.01,
  recoils_3px: 1,
  overshoot_share: 0.01,
  compressed_share: 0.01,
});

/** The server's step and turn durations (game-core's STEP_MS and TURN_MS). */
const STEP_MS = 200;
const TURN_MS = 150;
/** The move events a frames line lists at most (the client store's MOVE_EVENTS_KEPT). */
const EVENTS_KEPT = 8;
/** Time a message spends outside the link's delay, each way. */
const OVERHEAD_MS = 3;
/** Kept off each end of a constant link's window: its width, taken between two times of
 *  epoch-millisecond size, then never rounds above two frame intervals. */
const WINDOW_INSET_MS = 0.001;
/** A rebuilt walk drawn this many tiles or more from B's recorded frames is unfaithful. */
export const UNFAITHFUL_TILES = 0.25;

const MEASURES = [
  'excess_stand',
  'recoils_3px',
  'overshoot_share',
  'compressed_share',
  'first_px_ms',
];
/** Ruling M11's order: walk-backs and excess stand-stills, then compressed moves, then the start. */
const TIERS = [
  ['recoils_3px', 'overshoot_share', 'excess_stand'],
  ['compressed_share'],
  ['first_px_ms'],
];
const RATES = [60, 30];
const ROUNDING = 1e-9;

const LINK_RANGES = Object.freeze({
  local: [0, 0],
  c100: [100, 100],
  c150: [150, 150],
  c250: [250, 250],
  'u40-120': [40, 120],
  'u20-140': [20, 140],
});

const DIR_STEP = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };
const dirOf = (a, b) =>
  Object.keys(DIR_STEP).find(
    (d) => DIR_STEP[d][0] === b[0] - a[0] && DIR_STEP[d][1] === b[1] - a[1],
  );
const median = (values) => {
  const s = [...values].sort((a, b) => a - b);
  return s.length === 0 ? 0 : s[Math.floor(s.length / 2)];
};

/** The time between two frames at a frame rate. */
export function frameIntervalMs(rateHz) {
  return (1000 / 60) * (60 / rateHz);
}

/** A link's one-way delay range in ms (the links of links.mjs, which loads the browser's link
 *  code and is not imported here). */
export function linkRange(link) {
  const range = LINK_RANGES[link];
  if (range === undefined) throw new Error(`no link ${link}`);
  return [...range];
}

/** `name=value` pairs applied over `base`. */
export function parseSets(pairs, base = NIGHT_VALUES) {
  const values = { ...base };
  for (const pair of pairs) {
    const at = pair.indexOf('=');
    const name = pair.slice(0, at);
    const value = Number(pair.slice(at + 1));
    if (at < 1) throw new Error(`${pair}: not name=value`);
    if (!Object.hasOwn(NIGHT_VALUES, name)) {
      throw new Error(`${pair}: no value ${name} (${Object.keys(NIGHT_VALUES).join(', ')})`);
    }
    if (pair.slice(at + 1).trim() === '' || !Number.isFinite(value)) {
      throw new Error(`${pair}: not a finite number`);
    }
    if (name === 'bufferMs' && value < 0) throw new Error(`${pair}: bufferMs is 0 or more`);
    if (name === 'compress' && !(value > 0 && value <= 1)) {
      throw new Error(`${pair}: compress is above 0 and at most 1`);
    }
    values[name] = value;
  }
  return Object.freeze(values);
}

/** Why a walk is not replayed; null when it is. */
export function notReplayed(row, line) {
  if (!REPLAY_ROWS.includes(row.row_key)) return `row ${row.row_key}`;
  if (row.warmup) return 'warm-up';
  if (row.off_plan) return 'off plan';
  if (line === undefined) return 'no frames line';
  if (line.framesB.length === 0) return 'no B frames';
  return null;
}

/** Two ws lines' changes as objects, `before` (may be null) first. */
export function walkChanges(before, own) {
  return [...(before?.changes ?? []), ...own.changes].map(
    ([recv, kind, from, id, zone, x, y, action, slot, written, held]) => ({
      recv,
      kind,
      from,
      id,
      zone,
      x,
      y,
      action,
      slot,
      written,
      held,
    }),
  );
}

/** A zone map as the grid the client's `walkableIn` and `warpIn` read. */
export function zoneGrid(zoneMap) {
  return {
    width: zoneMap.rows[0].length,
    height: zoneMap.rows.length,
    walkable: zoneMap.rows.flatMap((r) => [...r].map((g) => WALKABLE_GLYPHS.includes(g))),
    warps: zoneMap.warps.map((w) => ({ from: { x: w.x, y: w.y } })),
  };
}

/**
 * Where each listed event stands on the path: a Move's index is the tile it reaches, a Turn's and a
 * stop's the tile it happens on. Counted back from the last stop, which stands on the last tile and
 * carries the seq of the last accepted input; every input is a step except a Turn.
 */
function eventTiles(events, tiles) {
  const last = events[events.length - 1].seq;
  return events.map((e) => {
    const turnsAfter = events.filter((o) => o.kind === 'Turn' && o.seq > e.seq).length;
    return tiles.length - 1 - (last - e.seq - turnsAfter);
  });
}

/** Why a frames line's event list cannot be rebuilt; empty when it can. */
function listProblems(line) {
  const events = line.events ?? [];
  const problems = [];
  if (events.length === 0) problems.push('no move events listed');
  if (events.length >= EVENTS_KEPT) {
    problems.push(
      `${events.length} move events listed: the list keeps ${EVENTS_KEPT} and may be cut`,
    );
  }
  const other = events.find((e) => !['Move', 'Turn', 'StopReleased'].includes(e.kind));
  if (other !== undefined) problems.push(`a ${other.kind} event`);
  if (events.length > 0 && !events[events.length - 1].kind.startsWith('Stop')) {
    problems.push('the last event is not a stop');
  }
  return problems;
}

/**
 * The walker's rows with their facing, and the walk's move events rebuilt with the window the link
 * could have delivered each in: `{ walker, rows, events, problems }`. An event's `t` is its `model`
 * time. With `problems` the walk is not rebuilt and `events` may be short.
 */
export function walkFeed({ line, changes, link, frameMs }) {
  const [lo, hi] = linkRange(link);
  const drawn = lo !== hi;
  const path = line.tiles;
  if (line.fired.length === 0) {
    return { walker: undefined, rows: [], events: [], problems: ['no key fired'] };
  }
  const key0 = line.fired[0].t;
  const counts = new Map();
  for (const c of changes) if (c.recv >= key0) counts.set(c.id, (counts.get(c.id) ?? 0) + 1);
  const walker = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  const mine = changes.filter((c) => c.id === walker);
  const problems = listProblems(line);
  if (walker === undefined) problems.push('no change of a character from the first key on');

  // The rows: each one's place on the path, the slot of each step and of each turn, the facing.
  let facing = line.walk.startFacing;
  let idx = 0;
  let lastSlot = Number.NEGATIVE_INFINITY;
  let idxSlot = null;
  const slotOf = [];
  const turnSlot = new Map();
  const rows = [];
  const walkRows = [];
  for (const c of mine) {
    if (c.recv >= key0 && c.kind !== 'delete') {
      let i = -1;
      for (let j = idx; j < path.length; j += 1) {
        if (path[j][0] === c.x && path[j][1] === c.y) {
          i = j;
          break;
        }
      }
      if (i === -1) {
        problems.push(`a row off the path, on (${c.x},${c.y})`);
        i = idx;
      }
      const k = i - idx;
      const nextDir = path[i + 1] ? dirOf(path[i], path[i + 1]) : undefined;
      if (k > 0) {
        const along = dirOf(path[i - 1], path[i]);
        const base = idxSlot ?? c.slot - k * STEP_MS;
        // A row written on a corner after the turn there was accepted is Idle with the turn's slot.
        const turned =
          c.action === 'Idle' &&
          nextDir !== undefined &&
          nextDir !== along &&
          c.slot >= base + (k + 1) * STEP_MS - 60;
        if (turned) {
          for (let j = 0; j < k; j += 1) slotOf[i - j] ??= c.slot - (j + 1) * STEP_MS;
          turnSlot.set(i, c.slot);
          facing = nextDir;
          idxSlot = c.slot - STEP_MS;
        } else {
          for (let j = 0; j < k; j += 1) slotOf[i - j] ??= c.slot - j * STEP_MS;
          facing = along;
          idxSlot = c.slot;
        }
        idx = i;
      } else if (c.slot > lastSlot && nextDir !== undefined && nextDir !== facing) {
        turnSlot.set(idx, c.slot);
        facing = nextDir;
      }
      lastSlot = Math.max(lastSlot, c.slot);
      walkRows.push(c);
    }
    rows.push({ t: c.recv, change: c, facing });
  }
  if (problems.length > 0) return { walker, rows, events: [], problems };

  const listed = line.events.map((e) => ({ seq: Number(e.seq), kind: e.kind, text: e.seq }));
  const tileIndex = eventTiles(listed, path);
  const down = median(walkRows.map((c) => c.recv - c.written));
  /** The first of A's frames from `from` on whose predicted tile is path tile `i`. */
  const predictedAt = (i, from) =>
    line.framesA.find((a) => a[0] >= from && a[3] === path[i][0] && a[4] === path[i][1])?.[0];
  /** The write stamps an accept lies between: the last row before a state and the first with it. */
  const between = (has) => {
    let before = Number.NEGATIVE_INFINITY;
    for (const c of walkRows) {
      if (has(c)) return [before, c.written];
      before = c.written;
    }
    return [before, Number.POSITIVE_INFINITY];
  };
  let firstUp = null;
  let cur = line.walk.startFacing;
  let next = 0;
  const events = [];
  /** One event: accepted between `accLo` and `accHi`, best estimate `accept`. */
  const push = (kind, dir, prevDir, from, fromSlot, accept, accLo, accHi) => {
    let model;
    let wlo;
    let whi;
    if (drawn) {
      // The link's delay after the accept, and B's lane in order: after every row written before
      // the accept, before the first row written after it.
      wlo = accLo + lo;
      whi = accHi + hi + 2 * OVERHEAD_MS + frameMs;
      for (const c of mine) {
        if (c.written <= accLo) wlo = Math.max(wlo, c.recv);
        else if (c.written > accHi) {
          whi = Math.min(whi, c.recv);
          break;
        }
      }
      if (whi < wlo) whi = wlo;
      model = (wlo + whi) / 2;
    } else {
      model = accept + down;
    }
    const prev = events[events.length - 1];
    if (prev !== undefined && model < prev.model) model = prev.model;
    if (drawn) whi = Math.max(whi, model);
    else {
      wlo = model - frameMs + WINDOW_INSET_MS;
      whi = model + frameMs - WINDOW_INSET_MS;
    }
    events.push({
      t: model,
      model,
      lo: wlo,
      hi: whi,
      event: {
        entityId: BigInt(walker),
        zoneId: mine[0].zone,
        seq: BigInt(listed[next].text),
        kind,
        dir,
        prevDir,
        fromX: from[0],
        fromY: from[1],
        fromSlotMs: BigInt(Math.round(fromSlot)),
        acceptedAtMs: BigInt(Math.round(accept)),
      },
    });
    next += 1;
  };
  /** An accept of an input sent at `sent`, the rows bounding it to (`w0`, `w1`]. */
  const accepted = (sent, w0, w1) => {
    if (!drawn) {
      const at = sent + (firstUp ?? lo + OVERHEAD_MS);
      return [at, at, at];
    }
    const a = Math.max(sent + lo, w0);
    const b = Math.max(a, Math.min(sent + hi + 2 * OVERHEAD_MS, w1));
    return [(a + b) / 2, a, b];
  };
  const offPath = (i, min) => {
    if (i >= min && i < path.length) return false;
    problems.push(`event ${listed[next].text} (${listed[next].kind}) is off the path`);
    next += 1;
    return true;
  };

  // A walk that starts facing its first key's direction and still lists a Turn first: the walker
  // was turned to its start facing before the first key, and that Turn reached B inside the walk.
  if (listed[0].kind === 'Turn' && line.fired[0].down[0] === cur && tileIndex[0] === 0) {
    const before = mine.filter((c) => c.recv < key0 && c.kind !== 'delete');
    const moved = before.findLast((c) => c.x !== path[0][0] || c.y !== path[0][1]);
    const from = moved === undefined ? undefined : dirOf([moved.x, moved.y], path[0]);
    const slot = before.reduce((m, c) => Math.max(m, c.slot), Number.NEGATIVE_INFINITY);
    const accept = Number.isFinite(slot) ? slot : key0 - TURN_MS;
    push('Turn', cur, from ?? cur, path[0], accept, accept, accept, accept);
    for (const r of rows) if (r.t < events[0].model) r.facing = from ?? cur;
  }

  for (const [fi, f] of line.fired.entries()) {
    const nextKey = line.fired[fi + 1]?.t ?? Number.POSITIVE_INFINITY;
    const e = listed[next];
    if (e === undefined) break;
    if (f.down.length > 0) {
      const dir = f.down[0];
      if (e.kind === 'Turn') {
        const at = tileIndex[next];
        if (offPath(at, 0)) continue;
        const slot = turnSlot.get(at);
        const [w0, w1] =
          slot === undefined
            ? [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]
            : between((c) => c.slot >= slot && c.x === path[at][0] && c.y === path[at][1]);
        if (fi === 0 && slot !== undefined && !drawn) firstUp = slot - f.t;
        const [accept, a, b] = accepted(f.t, w0, w1);
        const fromSlot = slot ?? (slotOf[at] !== undefined ? slotOf[at] + STEP_MS : accept);
        push('Turn', dir, cur, path[at], fromSlot, accept, a, b);
        cur = dir;
        // The step after the turn is sent when A's prediction starts it.
        const after = listed[next];
        if (after?.kind === 'Move') {
          const i = tileIndex[next];
          if (i < 1 || i >= path.length) continue;
          const sent = predictedAt(i, f.t);
          if (sent !== undefined && sent < nextKey) {
            const [w0m, w1m] = between((c) => c.x === path[i][0] && c.y === path[i][1]);
            const [acc, am, bm] = accepted(
              sent,
              w0m,
              Math.min(w1m, slotOf[i] ?? Number.POSITIVE_INFINITY),
            );
            push('Move', dir, cur, path[i - 1], slotOf[i] ?? acc, acc, am, bm);
          }
        }
      } else if (e.kind === 'Move') {
        const i = tileIndex[next];
        if (offPath(i, 1)) continue;
        const sent = predictedAt(i, f.t - 40);
        // A press whose step A never predicted before the next key published nothing.
        if (sent === undefined || sent >= nextKey + 40) continue;
        const slot = slotOf[i];
        if (fi === 0 && slot !== undefined && !drawn) firstUp = slot - f.t;
        const [w0, w1] = between((c) => c.x === path[i][0] && c.y === path[i][1]);
        let [accept, a, b] = accepted(f.t, w0, Math.min(w1, slot ?? Number.POSITIVE_INFINITY));
        if (slot !== undefined && accept > slot) accept = slot;
        // From rest the step's slot is its accept.
        if (slot !== undefined && fi === 0) [accept, a, b] = [slot, slot, slot];
        push('Move', dir, cur, path[i - 1], slot ?? accept, accept, a, b);
        cur = dir;
      }
    } else if (e.kind.startsWith('Stop')) {
      const at = tileIndex[next];
      if (offPath(at, 0)) continue;
      const [w0, w1] = between((c) => c.held === false && c.written > f.t);
      const [accept, a, b] = accepted(f.t, w0, w1);
      const turnedLast =
        turnSlot.has(at) && (slotOf[at] === undefined || turnSlot.get(at) > slotOf[at]);
      const endSlot = turnedLast
        ? turnSlot.get(at) + TURN_MS
        : (slotOf[at] ?? accept - STEP_MS) + STEP_MS;
      push(e.kind, cur, cur, path[at], endSlot, accept, a, b);
    }
  }
  if (next !== listed.length && problems.length === 0) {
    problems.push(`${next} of ${listed.length} listed events matched to a key`);
  }
  return { walker, rows, events, problems };
}

/** B's frames of one walk as the watcher at `values` draws the walker from `feed`. */
function draw({ line, feed, values, client, zone }) {
  const store = new client.AuthoritativeStore(STEP_MS);
  const resolver = new client.RenderResolver(STEP_MS, {
    turnMs: TURN_MS,
    feed: (id) => store.feed(id),
    values,
  });
  const walkable = client.walkableIn(zone);
  const isWarp = client.warpIn(zone);
  const zoneId = feed.rows[0]?.change.zone;
  // At one time a row is fed before an event, and both before the frame.
  const items = [
    ...feed.rows.map((r) => ({ t: r.t, order: 0, row: r })),
    ...feed.events.map((e) => ({ t: e.t, order: 1, event: e })),
    ...line.framesB.map((f) => ({ t: f[0], order: 2, frame: f })),
  ].sort((a, b) => a.t - b.t || a.order - b.order);
  const frames = [];
  let undrawn = 0;
  for (const item of items) {
    if (item.row !== undefined) {
      const c = item.row.change;
      if (c.kind === 'delete') store.removeCharacter(BigInt(c.id));
      else {
        store.upsertCharacter(
          {
            entityId: BigInt(c.id),
            zoneId: c.zone,
            tileX: c.x,
            tileY: c.y,
            facing: item.row.facing,
            action: c.action,
            moveStartedAtMs: BigInt(c.slot),
            moveQueue: [],
            ackedSeq: 0n,
            writtenAtMs: BigInt(c.written),
            held: c.held,
          },
          c.recv,
        );
      }
    } else if (item.event !== undefined) {
      store.addMoveEvent(item.event.event, item.t);
    } else {
      const [t, x, y, , , deltaMs, clockOffsetMs] = item.frame;
      const entities = resolver.resolve({
        characters: store.characters(),
        ownEntityId: undefined,
        predicted: undefined,
        snapped: false,
        now: t,
        currentZoneId: zoneId,
        reduceMotion: false,
        walkable,
        isWarp,
        timeline: { serverNowMs: t + clockOffsetMs, deltaMs },
      });
      const entity = entities.find((e) => String(e.entityId) === feed.walker);
      const why = entity === undefined ? undefined : client.whyRemote(entity);
      // B records a frame only when it draws the walker: a frame the replay does not draw it at
      // keeps B's position and is counted.
      if (entity === undefined) undrawn += 1;
      frames.push([
        t,
        entity?.x ?? x,
        entity?.y ?? y,
        why?.branch ?? null,
        why?.delayMs ?? null,
        deltaMs,
        clockOffsetMs,
      ]);
    }
  }
  return { frames, undrawn };
}

/** The squared distance, and the largest on either axis, between drawn frames and B's recorded. */
function distance(line, frames) {
  let sum = 0;
  let worst = 0;
  for (const [j, f] of line.framesB.entries()) {
    const dx = frames[j][1] - f[1];
    const dy = frames[j][2] - f[2];
    sum += dx * dx + dy * dy;
    worst = Math.max(worst, Math.abs(dx), Math.abs(dy));
  }
  return { sum, worst };
}

/**
 * `walkFeed`, with each event placed (`place`) inside its window and after the event before it, at
 * the frame where the draw at `nightValues` is nearest B's recorded frames; of equal draws the one
 * nearest the model time. `{ feed, problems, placed, errTiles }`.
 */
export function rebuildWalk({
  line,
  changes,
  link,
  frameMs,
  client,
  zone,
  nightValues = NIGHT_VALUES,
  place = true,
}) {
  const feed = walkFeed({ line, changes, link, frameMs });
  if (feed.problems.length > 0)
    return { feed, problems: feed.problems, placed: [], errTiles: null };
  const events = feed.events.map((e) => ({ ...e }));
  const placedFeed = { ...feed, events };
  const drawn = () => {
    const { frames, undrawn } = draw({ line, feed: placedFeed, values: nightValues, client, zone });
    return { ...distance(line, frames), undrawn };
  };
  let best = drawn();
  if (place) {
    for (let pass = 0; pass < 2; pass += 1) {
      for (const [k, e] of events.entries()) {
        const from = Math.max(e.lo, events[k - 1]?.t ?? Number.NEGATIVE_INFINITY);
        const to = Math.min(e.hi, events[k + 1]?.t ?? Number.POSITIVE_INFINITY);
        let bestT = e.t;
        for (const f of line.framesB) {
          if (f[0] < from || f[0] > to) continue;
          e.t = f[0];
          const d = drawn();
          const closer = Math.abs(f[0] - e.model) < Math.abs(bestT - e.model);
          if (d.sum < best.sum - ROUNDING || (Math.abs(d.sum - best.sum) <= ROUNDING && closer)) {
            best = d;
            bestT = f[0];
          }
        }
        e.t = bestT;
      }
    }
    best = drawn();
  }
  return {
    feed: placedFeed,
    problems:
      best.undrawn === 0 ? [] : [`the walker is not drawn at ${best.undrawn} of B's frames`],
    placed: events.map((e, k) => ({
      seq: line.events[k].seq,
      kind: e.event.kind,
      modelMs: e.model,
      placedMs: e.t,
    })),
    errTiles: best.worst,
  };
}

/** One walk drawn from `feed` at `values`: B's frames, `row` re-scored from them, and how many of
 *  the frames the walker was not drawn at (they keep B's recorded position). */
export function replayWalk({ row, line, feed, values, client, zone }) {
  const { frames, undrawn } = draw({ line, feed, values, client, zone });
  return { row: rescoreRow(row, { ...line, framesB: frames }), frames, undrawn };
}

/** The five measures of a set of rows: the record's per-walk measures and the overshoot share. */
function figures(rows) {
  const records = toWalkRecords(rows);
  const mean = (name) => {
    const values = records
      .map((r) => r.measures[name])
      .filter((m) => m.applies && m.value !== null)
      .map((m) => m.value);
    return values.length === 0 ? null : values.reduce((s, v) => s + v, 0) / values.length;
  };
  const shots = rows.filter((r) => typeof r.overshoot_px === 'number');
  return {
    n: records.length,
    excess_stand: mean('excess_stand'),
    recoils_3px: mean('recoils_3px'),
    overshoot_share:
      shots.length === 0 ? null : shots.filter((r) => r.overshoot_px > 0).length / shots.length,
    compressed_share: mean('compressed_share'),
    first_px_ms: mean('first_px_ms'),
  };
}

const cellOf = (row) => ({ row_key: row.row_key, link: row.link, rate_hz: row.rate_hz });
const cellId = (c) => [c.row_key, c.link, c.rate_hz].join('|');

/** Each cell's five measures as recorded and as replayed, with the tolerance each is held to. */
export function fidelity(recorded, replayed) {
  const cells = new Map();
  for (const [side, rows] of [recorded, replayed].entries()) {
    for (const row of rows) {
      const cell = cellOf(row);
      const held = cells.get(cellId(cell)) ?? { cell, sides: [[], []] };
      held.sides[side].push(row);
      cells.set(cellId(cell), held);
    }
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...cells.values()]
    .sort(
      (a, b) =>
        order(a.cell.row_key, b.cell.row_key) ||
        order(a.cell.link, b.cell.link) ||
        a.cell.rate_hz - b.cell.rate_hz,
    )
    .map(({ cell, sides }) => {
      const [rec, rep] = sides.map(figures);
      const measures = {};
      for (const name of MEASURES) {
        const tolerance = name === 'first_px_ms' ? frameIntervalMs(cell.rate_hz) : TOLERANCES[name];
        const both = rec[name] !== null && rep[name] !== null;
        const diff = both ? rep[name] - rec[name] : null;
        measures[name] = {
          recorded: rec[name],
          replayed: rep[name],
          diff,
          tolerance,
          ok: both ? Math.abs(diff) <= tolerance + ROUNDING : rec[name] === rep[name],
        };
      }
      return { cell, n: rec.n, ok: MEASURES.every((m) => measures[m].ok), measures };
    });
}

/** The five measures of each pool of links and frame rate that has a row. */
export function poolScores(rows) {
  const scores = [];
  for (const [pool, links] of Object.entries(POOLS)) {
    for (const rate_hz of RATES) {
      const own = rows.filter((r) => r.rate_hz === rate_hz && links.includes(r.link));
      if (own.length > 0) scores.push({ pool, rate_hz, ...figures(own) });
    }
  }
  return scores;
}

/**
 * Candidates ranked against the night's values by ruling M11. A candidate with any tier-1 figure
 * above the night's, or with none where the night has one, is refused and ranks after the rest;
 * `noise` is what a figure must differ by to count as better or worse.
 */
export function rankCandidates(night, candidates, noise) {
  const at = (scores, s) => scores.find((o) => o.pool === s.pool && o.rate_hz === s.rate_hz);
  const entries = [{ name: 'night', scores: night }, ...candidates].map(
    ({ name, scores }, given) => {
      const refused = [];
      const better = [0, 0, 0];
      const worse = [0, 0, 0];
      for (const s of night) {
        const own = at(scores, s);
        for (const [tier, measures] of TIERS.entries()) {
          for (const measure of measures) {
            const base = s[measure];
            const value = own?.[measure] ?? null;
            if (base === null || base === undefined) continue;
            const known = Number.isFinite(value);
            if (tier === 0 && (!known || value > base + ROUNDING)) {
              refused.push({
                pool: s.pool,
                rate_hz: s.rate_hz,
                measure,
                night: base,
                candidate: value,
              });
            }
            if (!known) continue;
            const margin = at(noise, s)?.[measure] ?? 0;
            if (value < base - margin - ROUNDING) better[tier] += 1;
            else if (value > base + margin + ROUNDING) worse[tier] += 1;
          }
        }
      }
      return { name, refused: refused.length === 0 ? null : refused, better, worse, given };
    },
  );
  entries.sort(
    (a, b) =>
      (a.refused !== null) - (b.refused !== null) ||
      b.better[0] - a.better[0] ||
      b.better[1] - b.worse[1] - (a.better[1] - a.worse[1]) ||
      b.better[2] - b.worse[2] - (a.better[2] - a.worse[2]) ||
      a.given - b.given,
  );
  let rank = 0;
  return entries.map(({ given, ...e }) => {
    if (e.refused === null) rank += 1;
    return { ...e, rank: e.refused === null ? rank : null };
  });
}
