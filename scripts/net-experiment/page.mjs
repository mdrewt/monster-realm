// What runs inside a rig page (docs/net-experiment.md, "The walk-pattern mix"). Each function
// here is serialised into the page by Playwright, so it reads nothing from this module's scope.
// The page reads the client only through its DEV hook, `window.__game()`.

/**
 * Installed before the page's own scripts. Replaces `requestAnimationFrame` with a queue pumped
 * by the native one, so the page can draw every `everyN`-th display frame (2 gives 30 Hz), and
 * runs the rig's own work after the game's callbacks of a frame: the walker's key plan and the
 * two recorders. A key change whose trigger a frame meets fires its `phase` of a frame interval
 * after that frame, or after the cell's answer for one the cell is told of first (a stall's
 * start), so key changes fall at a uniform point between two drawn frames.
 */
export function installRig({ everyN }) {
  const w = window;
  const native = w.requestAnimationFrame.bind(w);
  const KEY = { North: 'ArrowUp', South: 'ArrowDown', East: 'ArrowRight', West: 'ArrowLeft' };
  const rig = { everyN, recA: null, recB: null, walk: null };
  w.__rig = rig;
  const epoch = () => performance.timeOrigin + performance.now();
  const press = (type, dir) =>
    w.dispatchEvent(new KeyboardEvent(type, { code: KEY[dir], key: KEY[dir], bubbles: true }));

  const finish = (walk, aborted) => {
    for (const dir of walk.held) press('keyup', dir);
    walk.held.clear();
    walk.aborted = aborted;
    walk.done = true;
    walk.resolve();
  };

  const frameMs = (1000 / 60) * everyN;
  const change = (walk, action, now, plannedAt = null) => {
    for (const dir of action.down) {
      press('keydown', dir);
      walk.held.add(dir);
    }
    for (const dir of action.up) {
      press('keyup', dir);
      walk.held.delete(dir);
    }
    walk.fired.push({
      t: epoch(),
      down: action.down,
      up: action.up,
      phase: action.phase ?? null,
      errMs: plannedAt === null ? null : Math.abs(now - plannedAt),
    });
    walk.lastFired = now;
    walk.seenAt = null;
    walk.next += 1;
  };

  // Fires `action` its phase of a frame after `from`, holding the plan until it has; a plan's
  // last action ends the walk.
  const fireAt = (walk, action, from) => {
    const fire = () => {
      if (walk.done) return;
      const now = performance.now();
      change(
        walk,
        action,
        now,
        typeof action.phase === 'number' ? from + action.phase * frameMs : null,
      );
      walk.waiting = false;
      if (walk.next === walk.plan.length) finish(walk, null);
    };
    walk.waiting = true;
    if (typeof action.phase === 'number') setTimeout(fire, action.phase * frameMs);
    else fire();
  };

  // The walker's key plan: actions fire strictly in order, each from the frame its trigger is met.
  const runPlan = (g, walk) => {
    const now = performance.now();
    const pred = g.ownPredictedTile;
    if (now < walk.t0) return;
    if (pred !== null) {
      const last = walk.tiles[walk.tiles.length - 1];
      if (last === undefined || last[0] !== pred.x || last[1] !== pred.y)
        walk.tiles.push([pred.x, pred.y]);
      for (const signal of walk.signals) {
        if (!signal.sent && pred.x === signal.x && pred.y === signal.y) {
          signal.sent = true;
          w.__rigSignal(signal.name);
        }
      }
    }
    // An encounter walk ends at its battle (a wild battle deploys with the world on screen);
    // any other walk is aborted by a context.
    if (walk.endOnBattle && g.ongoingBattle !== null) return finish(walk, null);
    if (g.stack.length > 1) return finish(walk, 'a context opened over the world');
    if (pred !== null && !walk.allowed.has(`${pred.x},${pred.y}`)) {
      return finish(walk, `predicted tile (${pred.x}, ${pred.y}) is off the planned path`);
    }
    if (now > walk.t0 + walk.timeoutMs) return finish(walk, 'the key plan timed out');
    if (walk.waiting) return;
    while (walk.next < walk.plan.length) {
      const action = walk.plan[walk.next];
      let fire = false;
      if (action.on.type === 'start') fire = true;
      else if (action.on.type === 'after') fire = now >= walk.lastFired + action.on.afterMs;
      else {
        if (
          walk.seenAt === null &&
          pred !== null &&
          pred.x === action.on.x &&
          pred.y === action.on.y
        ) {
          walk.seenAt = now;
        }
        fire = walk.seenAt !== null && now >= walk.seenAt + action.on.afterMs;
      }
      if (!fire) return;
      if (action.signal !== undefined) {
        // The cell is told first and answers before the keys change, so what it does to the
        // link is in place for the first message these keys send.
        walk.waiting = true;
        w.__rigSignal(action.signal).then(() => {
          if (!walk.done) fireAt(walk, action, performance.now());
        });
        return;
      }
      fireAt(walk, action, now);
      return;
    }
    finish(walk, null);
  };

  const afterFrame = () => {
    if (typeof w.__game !== 'function' || (rig.recA === null && rig.recB === null)) return;
    const g = w.__game();
    const t = epoch();
    if (rig.recA !== null) {
      const drawn = g.rendered.find((e) => e.entityId === g.ownEntityId);
      const pred = g.ownPredictedTile;
      if (drawn !== undefined)
        rig.recA.frames.push([
          t,
          drawn.x,
          drawn.y,
          pred?.x ?? null,
          pred?.y ?? null,
          g.map.zone_id,
        ]);
      if (rig.walk !== null && !rig.walk.done) runPlan(g, rig.walk);
    }
    if (rig.recB !== null) {
      const clock = g.clock();
      for (const id of rig.recB.ids) {
        const drawn = g.rendered.find((e) => e.entityId === id);
        if (drawn === undefined) rig.recB.missing[id] += 1;
        else {
          const why = g.why(id);
          rig.recB.frames[id].push([
            t,
            drawn.x,
            drawn.y,
            why?.branch ?? null,
            why?.delayMs ?? null,
            why?.watcher?.deltaMs ?? clock.deltaMs,
            clock.offsetMs - (Date.now() - performance.now()),
          ]);
        }
      }
    }
  };

  let queue = new Map();
  let nextId = 1;
  let vsync = 0;
  let pumping = false;
  const pump = (t) => {
    vsync += 1;
    if (vsync % rig.everyN === 0) {
      const due = queue;
      queue = new Map();
      for (const cb of due.values()) {
        try {
          cb(t);
        } catch (e) {
          queueMicrotask(() => {
            throw e;
          });
        }
      }
      afterFrame();
    }
    if (queue.size > 0 || rig.recA !== null || rig.recB !== null) native(pump);
    else pumping = false;
  };
  rig.kick = () => {
    if (!pumping) {
      pumping = true;
      native(pump);
    }
  };
  w.requestAnimationFrame = (cb) => {
    const id = nextId;
    nextId += 1;
    queue.set(id, cb);
    rig.kick();
    return id;
  };
  w.cancelAnimationFrame = (id) => {
    queue.delete(id);
  };
}

/** The page has joined: the hook answers and the own character has a row. */
export function isReady() {
  if (typeof window.__game !== 'function') return false;
  const g = window.__game();
  return g.identity !== '' && g.ownAuthTile !== null && g.ownEntityId !== null;
}

/** Where the own character is, for navigation between walks. */
export function readState() {
  const g = window.__game();
  const me = g.characters.find((c) => c.entityId === g.ownEntityId);
  const facing =
    me === undefined ? null : typeof me.facing === 'string' ? me.facing : (me.facing?.tag ?? null);
  const clock = g.clock();
  return {
    zone: g.map.zone_id,
    auth: g.ownAuthTile,
    pred: g.ownPredictedTile,
    facing,
    stack: g.stack.length,
    battle: g.ongoingBattle !== null,
    ownId: g.ownEntityId,
    watcher: clock.watcher,
    players: g.presenceCount,
  };
}

/** The page's wasm map, for the check against the content rows. */
export function readMap() {
  const m = window.__game().map;
  return {
    zone_id: m.zone_id,
    width: m.width,
    height: m.height,
    walkable: Array.from(m.walkable),
    grass: Array.from(m.grass),
    terrain: m.terrain === undefined ? undefined : Array.from(m.terrain),
  };
}

/** The page's own server tile is its predicted tile. */
export function ownTileConfirmed() {
  const g = window.__game();
  const a = g.ownAuthTile;
  const q = g.ownPredictedTile;
  return a !== null && q !== null && a.x === q.x && a.y === q.y;
}

/** At rest: predicted and authoritative tiles equal, drawn on the tile, Idle, nothing queued. */
export function ownAtRest() {
  const g = window.__game();
  const me = g.characters.find((c) => c.entityId === g.ownEntityId);
  const drawn = g.rendered.find((c) => c.entityId === g.ownEntityId);
  const a = g.ownAuthTile;
  const q = g.ownPredictedTile;
  const action =
    me === undefined ? null : typeof me.action === 'string' ? me.action : me.action?.tag;
  return (
    me !== undefined &&
    drawn !== undefined &&
    a !== null &&
    q !== null &&
    a.x === q.x &&
    a.y === q.y &&
    Math.abs(drawn.x - a.x) < 1e-9 &&
    Math.abs(drawn.y - a.y) < 1e-9 &&
    action === 'Idle' &&
    g.ownSync.moveQueue.length === 0
  );
}

/** The watcher holds and draws character `id` on (x, y). */
export function remoteAtRest({ id, x, y }) {
  const g = window.__game();
  const c = g.characters.find((d) => d.entityId === id);
  const drawn = g.rendered.find((d) => d.entityId === id);
  return (
    c !== undefined &&
    drawn !== undefined &&
    c.tileX === x &&
    c.tileY === y &&
    Math.abs(drawn.x - x) < 1e-9 &&
    Math.abs(drawn.y - y) < 1e-9
  );
}

/** One hook step of the own character (a turn and a move in one input). */
export function hookStep(dir) {
  window.__game().step(dir);
}

/** Date.now() less the page's performance clock: puts two pages' frame times on one wall clock. */
export function clockSkew() {
  return Date.now() - (performance.timeOrigin + performance.now());
}

/**
 * Starts the watcher's recorder for character `id`, or for each of `ids` (the crowd's walkers);
 * answers the newest move-event seq it holds of `id`.
 */
export function startWatcher({ id, ids }) {
  const rig = window.__rig;
  const list = ids ?? [id];
  rig.recB = {
    ids: list,
    frames: Object.fromEntries(list.map((x) => [x, []])),
    missing: Object.fromEntries(list.map((x) => [x, 0])),
  };
  rig.kick();
  if (id === undefined) return '0';
  const events = window.__game().moveEvents(id);
  return events.length === 0 ? '0' : events[events.length - 1].seq;
}

/** Stops the watcher's recorder: B's frames of `id` and its move events after `sinceSeq`. */
export function stopWatcher({ sinceSeq }) {
  const rig = window.__rig;
  const rec = rig.recB;
  rig.recB = null;
  const id = rec.ids[0];
  const events = window
    .__game()
    .moveEvents(id)
    .filter((e) => BigInt(e.seq) > BigInt(sinceSeq))
    .map((e) => ({ seq: e.seq, kind: typeof e.kind === 'string' ? e.kind : e.kind?.tag }));
  return { frames: rec.frames[id], missing: rec.missing[id], events };
}

/** Stops the watcher's recorder of several characters: B's frames and missed frames of each. */
export function stopCrowdWatcher() {
  const rig = window.__rig;
  const rec = rig.recB;
  rig.recB = null;
  return { frames: rec.frames, missing: rec.missing };
}

/** The characters of `list` ({ id, x, y }) the watcher does not hold and draw on their tile. */
export function remotesNotAtRest(list) {
  const g = window.__game();
  return list
    .filter(({ id, x, y }) => {
      const c = g.characters.find((d) => d.entityId === id);
      const drawn = g.rendered.find((d) => d.entityId === id);
      return !(
        c !== undefined &&
        drawn !== undefined &&
        c.tileX === x &&
        c.tileY === y &&
        Math.abs(drawn.x - x) < 1e-9 &&
        Math.abs(drawn.y - y) < 1e-9
      );
    })
    .map(({ id }) => id);
}

/**
 * Arms the walker: its recorder starts now and its first key goes down `leadMs` from now. The
 * promise settles when the plan has run, or the page has let go of every key (off the planned
 * path, a context over the world, or the timeout).
 */
export function armWalker({ plan, leadMs, allowed, signals, timeoutMs, endOnBattle = false }) {
  const rig = window.__rig;
  rig.recA = { frames: [] };
  const walk = {
    plan,
    endOnBattle,
    t0: performance.now() + leadMs,
    timeoutMs,
    allowed: new Set(allowed),
    signals: signals.map((s) => ({ ...s, sent: false })),
    next: 0,
    waiting: false,
    lastFired: 0,
    seenAt: null,
    held: new Set(),
    fired: [],
    tiles: [],
    aborted: null,
    done: false,
  };
  walk.promise = new Promise((resolve) => {
    walk.resolve = resolve;
  });
  rig.walk = walk;
  rig.kick();
  return performance.timeOrigin + walk.t0;
}

export function walkerDone() {
  return window.__rig.walk.promise;
}

export function stopWalker() {
  const rig = window.__rig;
  const out = {
    frames: rig.recA.frames,
    fired: rig.walk.fired,
    tiles: rig.walk.tiles,
    aborted: rig.walk.aborted,
  };
  rig.recA = null;
  rig.walk = null;
  return out;
}
