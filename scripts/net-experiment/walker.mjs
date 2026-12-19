// The scripted walker (docs/net-experiment.md, "The door, encounter and tap rows" and "The crowd"): a
// player with no page, in node, that connects with a build's own generated bindings and SDK,
// reaches a route's start, and sends the hostile burst, an honest walk from a key trace by its
// arm's own client's held-step rule, or the hostile flood, over the cell's link. Its sends, the
// server's answers and its move events are kept from the frames it sends and is sent.
import { register } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DOOR_TILE, primeDone, ZONE0_RIG } from './effects.mjs';
import { ARMS } from './plan.mjs';
import {
  decodeClientFrames,
  decodeServerFrame,
  internalCount,
  moveCall,
  moveEvents,
  reducerResults,
  refusalCounts,
} from './wslog.mjs';
import { DIRS, firstStep, loadZone, RIG } from './zone-map.mjs';

const ARM_NAMES = ARMS.map((a) => a.arm);
const BURST_STEPS = 8;
const CONNECT_MS = 15_000;
const SETTLE_MS = 5_000;

/** The send times of a burst: `count` sends `gapMs` apart from `t0`. */
export function burstSchedule({ t0, count = BURST_STEPS, gapMs = 20 }) {
  if (!(Number.isInteger(count) && count >= 0)) throw new Error(`a burst of ${count} sends`);
  if (!(gapMs > 0)) throw new Error(`a burst gap of ${gapMs} ms`);
  return Array.from({ length: count }, (_, i) => t0 + i * gapMs);
}

/** What a movement call sends: a step, a turn (a press of a direction) or a release. */
export function sendKind(call) {
  if (call.reducer === 'release_move') return 'release';
  if (call.reducer !== 'enqueue_move') return null;
  if (call.input?.tag === 'Step') return 'step';
  if (call.input?.tag === 'Face') return 'turn';
  return null;
}

/**
 * The game's and the browser client's constants the honest sender restates, the same in every
 * arm's build. game-core/src/world.rs: a step's and a turn's duration, how late a step that
 * continues a step is still dated at the previous end, and the span over which a held step's
 * back-dating tapers. client/src/prediction/heldKeys.ts and client/src/shell/movement.ts: how
 * long a direction is held before the frame loop continues it, the caps on unsettled calls, and
 * how long a press that could not go is kept.
 */
export const HONEST_SENDER_CONSTANTS = Object.freeze({
  STEP_MS: 200,
  TURN_MS: 150,
  ALLOW_MS: 50,
  LATE_STEP_SPAN_MS: 200,
  HOLD_COMMIT_MS: 150,
  UNSETTLED_STEP_CAP: 2,
  UNSETTLED_INPUT_CAP: 3,
  KEPT_PRESS_TTL_MS: 2_000,
});
const {
  STEP_MS,
  TURN_MS,
  ALLOW_MS,
  LATE_STEP_SPAN_MS,
  HOLD_COMMIT_MS,
  UNSETTLED_STEP_CAP,
  UNSETTLED_INPUT_CAP,
  KEPT_PRESS_TTL_MS,
} = HONEST_SENDER_CONSTANTS;
/**
 * A page's own work in a frame before a key change that falls on the frame is handled: at least
 * 1 ms, so the change's whole-millisecond date is after the frame's start, as in a browser.
 */
const FRAME_WORK_MS = 1;
/** The frame rates an honest walker runs at. */
const HONEST_RATES = [60, 30];

/**
 * The start, in ms, of the slot the server gives a move of kind `kind` ({ tag, dir }) sent as
 * input `input` ('Step' or 'Face') at `nowMs` after slot `prev` ({ start_ms, dur_ms, kind }, or
 * null): game-core's `next_held_slot` for a held step on head (O and W2), its `next_slot` for
 * every other input and for every input on W1's build, which dates no held step apart.
 */
export function heldSlotStart({ arm, prev, input, kind, nowMs }) {
  if (prev === null || prev === undefined) return nowMs;
  const end = prev.start_ms + prev.dur_ms;
  const continues = prev.kind.tag === 'Step' && kind.tag === 'Step' && prev.kind.dir === kind.dir;
  if (input === 'Step' && arm !== 'W1') {
    const late = nowMs - end;
    const back = continues
      ? Math.max(0, Math.min(late, ALLOW_MS, LATE_STEP_SPAN_MS + ALLOW_MS - late))
      : 0;
    return Math.max(end, nowMs - back);
  }
  if (continues && nowMs <= end + ALLOW_MS) return end;
  return Math.max(end, nowMs);
}

/**
 * The browser client's cadence sender for one walker of arm `arm` at `rate_hz`, as a model fed
 * key changes and frames (client/src/shell/input.ts and movement.ts): a keydown sends a Face at
 * once; a direction held for 150 ms sends one Step on the first frame at or after the end of the
 * latest predicted slot; at most 2 steps and 3 inputs are unsettled at once, and a press the caps
 * hold is kept and sent from a later frame; letting go of the last direction sends the release.
 * The walker faces `facing` at `t0`, on open floor: a Face it faces steps it, any other turns it.
 * `key(at, key, down)` and `frame(now)` answer the sends they make, `{ at_ms, kind, dir, seq,
 * slide_end_ms }`, where `slide_end_ms` is the predicted end of the last slide (a step's slot)
 * before the send, null with none; `settled(seq)` is a call's answer, either way. Not modelled:
 * the waits on the estimated lead, a warp or a zone switch, and the encounter countdown, none of
 * which a crowd walk on open floor meets.
 */
export function createHonestSender({ arm, rate_hz, t0, facing, turnMs = TURN_MS }) {
  if (!ARM_NAMES.includes(arm)) throw new Error(`an arm named ${String(arm)}`);
  if (!HONEST_RATES.includes(rate_hz)) throw new Error(`an honest walker at ${rate_hz} Hz`);
  if (!DIRS.includes(facing)) throw new Error(`a walker facing ${String(facing)}`);
  let head = facing;
  let slot = null;
  let slideEnd = null;
  let seq = 0;
  let kept = null;
  let releaseOwed = false;
  let lastAt = t0;
  // The held directions, most recent last, each with its press time.
  let held = [];
  const unsettled = new Map();
  const steps = () => [...unsettled.values()].filter((isStep) => isStep).length;

  const sendDated = (input, dir, now, replay) => {
    const isStep = input === 'Step';
    const press = !replay && !isStep;
    const capped =
      unsettled.size >= UNSETTLED_INPUT_CAP || (isStep && steps() >= UNSETTLED_STEP_CAP);
    if (press) kept = capped ? { dir, at: now } : null;
    if (capped) return null;
    const kind = { tag: isStep || head === dir ? 'Step' : 'Turn', dir };
    const start = heldSlotStart({ arm, prev: slot, input, kind, nowMs: Math.floor(now) });
    const send = {
      at_ms: now,
      kind: isStep ? 'step' : 'turn',
      dir,
      seq: seq + 1,
      slide_end_ms: slideEnd,
    };
    seq += 1;
    slot = { start_ms: start, dur_ms: kind.tag === 'Step' ? STEP_MS : turnMs, kind };
    if (kind.tag === 'Step') slideEnd = start + STEP_MS;
    head = dir;
    releaseOwed = true;
    unsettled.set(send.seq, isStep);
    return send;
  };
  const releaseIfLetGo = (now) => {
    if (!releaseOwed || held.length > 0) return [];
    releaseOwed = false;
    return [{ at_ms: now, kind: 'release', dir: null, seq: null, slide_end_ms: slideEnd }];
  };
  const advance = (now) => {
    if (now < lastAt) throw new Error(`the sender's clock went back from ${lastAt} to ${now}`);
    lastAt = now;
  };
  return {
    key(at, key, down) {
      if (!DIRS.includes(key)) throw new Error(`a key ${String(key)}`);
      advance(at);
      if (down) {
        if (held.some((h) => h.dir === key)) return [];
        const sent = sendDated('Face', key, at, false);
        held.push({ dir: key, at });
        return sent === null ? [] : [sent];
      }
      held = held.filter((h) => h.dir !== key);
      return releaseIfLetGo(at);
    },
    frame(now) {
      advance(now);
      const out = releaseIfLetGo(now);
      if (kept !== null) {
        if (now - kept.at > KEPT_PRESS_TTL_MS) kept = null;
        else {
          const sent = sendDated('Face', kept.dir, now, true);
          if (sent !== null) {
            kept = null;
            out.push(sent);
          }
        }
        return out;
      }
      const top = held.at(-1);
      const chainEnd = slot === null ? Number.NEGATIVE_INFINITY : slot.start_ms + slot.dur_ms;
      if (top !== undefined && now - top.at >= HOLD_COMMIT_MS && now >= chainEnd) {
        const sent = sendDated('Step', top.dir, now, false);
        if (sent !== null) out.push(sent);
      }
      return out;
    },
    settled(n) {
      unsettled.delete(n);
    },
  };
}

/**
 * Runs key trace `keys` ({ at_ms, key, down } from the first keydown) through `sender` on frames
 * at `rate_hz` from `t0`, on the clock `now` with the timer `sleep(ms)`, and hands each list of
 * sends the sender answers to `dispatch`. Frame n is due at t0 + n·1000/rate_hz and is dated at
 * that time (or at the key change before it, when that was handled later), as a page's frame
 * reads the clock once at its start. Key change i is due a frame's work after its
 * time from the first keydown, and never within a frame's work of the frame it falls on, as a
 * page handles a key change after the frame's work; it is dated when it is handled. A timer that
 * wakes early is waited on again: nothing runs before it is due. Ends after the last event due a
 * step after the last key change. Answers when each key change was handled (`keys_at`) and how
 * late each frame ran (`frame_late_ms`).
 */
export async function runKeyFrames({ keys, t0, rate_hz, sender, dispatch, now, sleep: wait }) {
  const period = 1000 / rate_hz;
  const endAt = t0 + FRAME_WORK_MS + keys[keys.length - 1].at_ms + STEP_MS;
  const keyDue = (atMs) => {
    const at = t0 + FRAME_WORK_MS + atMs;
    const frame = t0 + Math.floor((at - t0) / period + 1e-9) * period;
    return Math.max(at, frame + FRAME_WORK_MS);
  };
  const frame_late_ms = [];
  const keys_at = [];
  let lastKeyAt = Number.NEGATIVE_INFINITY;
  let i = 0;
  for (let n = 0; ; ) {
    const frameAt = t0 + n * period;
    const keyAt = i < keys.length ? keyDue(keys[i].at_ms) : Number.POSITIVE_INFINITY;
    const due = Math.min(frameAt, keyAt);
    if (due > endAt) break;
    for (let left = due - now(); left > 0; left = due - now()) await wait(left);
    const t = now();
    if (keyAt < frameAt) {
      const at = Math.max(t, keyAt);
      lastKeyAt = at;
      keys_at.push({ at, key: keys[i].key, down: keys[i].down });
      dispatch(sender.key(at, keys[i].key, keys[i].down));
      i += 1;
    } else {
      frame_late_ms.push(t - frameAt);
      dispatch(sender.frame(Math.max(frameAt, lastKeyAt)));
      n += 1;
    }
  }
  return { keys_at, frame_late_ms };
}

/**
 * The hostile flood from `t0` for `durationMs`: a Step every `gapMs`, its seq one above the last
 * (the seq guard refuses no higher seq), alternating East and West so every step the server takes
 * changes direction; the server's bucket and its too-early check refuse the rest.
 */
export function hostileSchedule({ t0, durationMs, gapMs = 20 }) {
  if (!(Number.isFinite(durationMs) && durationMs >= 0))
    throw new Error(`a flood of ${durationMs} ms`);
  if (!(gapMs > 0)) throw new Error(`a flood gap of ${gapMs} ms`);
  const out = [];
  for (let i = 0; i * gapMs <= durationMs; i += 1) {
    out.push({
      at_ms: t0 + i * gapMs,
      seq: i + 1,
      input: 'Step',
      dir: i % 2 === 0 ? 'East' : 'West',
    });
  }
  return out;
}

/**
 * The most a message waits on `link`, up and down: a drawn link's top delay each way, 0 for a
 * link with no drawn range.
 */
function linkMaxDelayMs(link) {
  const range = link.described?.kind === 'uniform' ? link.described.range : null;
  return range === null ? 0 : 2 * range[1];
}

/**
 * The socket the SDK is handed: `socket` behind the link's lanes. A send is timed (`onSend`) as
 * it enters the up lane; a server message passes the down lane and reaches the SDK without its
 * compression byte, which must be 0 (none): any other closes the socket. `onFrame`, when given,
 * sees each server message as it leaves the down lane, compression byte included.
 */
export function linkedSocket({ socket, up, down, now, onSend, onFrame }) {
  return {
    get protocol() {
      return socket.protocol;
    },
    get readyState() {
      return socket.readyState;
    },
    set onopen(h) {
      socket.onopen = h;
    },
    set onclose(h) {
      socket.onclose = h;
    },
    set onerror(h) {
      socket.onerror = h;
    },
    set onmessage(h) {
      socket.onmessage = (event) => {
        const bytes = new Uint8Array(event.data);
        down.send(() => {
          onFrame?.(bytes, now());
          if (bytes[0] !== 0) {
            socket.close();
            return;
          }
          h({ data: bytes.subarray(1) });
        });
      };
    },
    send(data) {
      // The SDK hands over a view of a buffer it writes its next message into: the lane sends
      // a copy, taken now.
      const bytes = new Uint8Array(ArrayBuffer.isView(data) ? data : new Uint8Array(data)).slice();
      onSend(now(), bytes);
      up.send(() => socket.send(bytes));
    },
    close() {
      socket.close();
    },
  };
}

const bindings = new Map();
let hooked = false;

/** A build's generated bindings, loaded from its own `client` directory (once per directory). */
export async function loadBindings(clientDir) {
  if (!hooked) {
    register(new URL('./ts-resolve.mjs', import.meta.url));
    hooked = true;
  }
  if (!bindings.has(clientDir)) {
    bindings.set(
      clientDir,
      import(pathToFileURL(`${clientDir}/src/module_bindings/index.ts`).href),
    );
  }
  return bindings.get(clientDir);
}

/** Why a key trace ({ at_ms, key, down } in time order, the first a keydown at 0) is refused. */
function keysRefusal(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return 'an honest walker needs key changes';
  if (keys[0].at_ms !== 0 || keys[0].down !== true) return 'a key trace starts with a keydown at 0';
  for (const [i, k] of keys.entries()) {
    if (!DIRS.includes(k.key)) return `key change ${i}: a key ${String(k.key)}`;
    if (typeof k.down !== 'boolean') return `key change ${i}: down is not a boolean`;
    if (!(Number.isFinite(k.at_ms) && k.at_ms >= 0)) return `key change ${i}: at ${k.at_ms} ms`;
    if (i > 0 && k.at_ms < keys[i - 1].at_ms) return `key change ${i}: out of time order`;
  }
  return null;
}

function refusal({ arm, mode, path, keys, rate_hz, durationMs }) {
  if (!['burst', 'honest', 'hostile'].includes(mode))
    return `the scripted walker sends a burst, an honest walk or a hostile flood, not ${String(mode)}`;
  if (!ARM_NAMES.includes(arm?.name)) return `an arm named ${String(arm?.name)}`;
  if (typeof arm.clientDir !== 'string') return 'an arm with no client directory';
  if (mode === 'honest') {
    if (!HONEST_RATES.includes(rate_hz)) return `an honest walker at ${String(rate_hz)} Hz`;
    return keysRefusal(keys);
  }
  if (mode === 'hostile') {
    return Number.isFinite(durationMs) && durationMs > 0
      ? null
      : `a hostile walker floods for a duration, not ${String(durationMs)}`;
  }
  const legs = path?.legs;
  if (!Array.isArray(legs) || legs.length !== 1 || legs[0].steps !== BURST_STEPS) {
    return `a burst walks one leg of ${BURST_STEPS} steps`;
  }
  return null;
}

/** The open socket of a connection made through the walker's own factory. */
async function openSocket({ url, nameOrAddress, wsProtocol, authToken, connectionId, sessionId }) {
  let token;
  if (authToken) {
    const tokenUrl = new URL('v1/identity/websocket-token', url);
    tokenUrl.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    const response = await fetch(tokenUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!response.ok) throw new Error(`a websocket token: ${response.status}`);
    token = (await response.json()).token;
  }
  const databaseUrl = new URL(`v1/database/${nameOrAddress}/subscribe`, url);
  if (token) databaseUrl.searchParams.set('token', token);
  databaseUrl.searchParams.set('compression', 'None');
  if (connectionId) databaseUrl.searchParams.set('connection_id', connectionId);
  if (sessionId) databaseUrl.searchParams.set('session_id', sessionId);
  const ws = new WebSocket(databaseUrl.toString(), wsProtocol);
  ws.binaryType = 'arraybuffer';
  return ws;
}

/**
 * A scripted walker of arm `arm` ({ name, clientDir }) on the cell's `link`, as page `walker`.
 * Resolves once it has joined and holds its rows; `goTo(zoneId, tile)` walks it there one
 * settled step at a time and `face(dir)` turns it there, each then sending the release, as a
 * browser lets go of its key, and waiting until the server holds no direction for it;
 * `prime({ grass, quiet, cost, inputsBeforeEffect })` steps on and off a grass tile until the
 * next grass step starts a battle. In `burst` mode `burst()` sends the route's 8 steps 20 ms
 * apart. In `honest` mode `walk({ startAt })` runs the key trace `keys` from `startAt` (now when
 * not given) through its arm's client's sender (`createHonestSender`) on frames at `rate_hz` from
 * the trace's first keydown (`runKeyFrames`), and resolves, once the walker is at rest, to the
 * record of the walk (below) with each send's `dir`, `seq` and `slide_end_ms`, the first
 * keydown's time (`keydown_at`), each key change's (`keys_at`), how late each frame ran
 * (`frame_late_ms`) and where it stands (`end`); `keys` given to `walk` stand in for the walker's
 * own. In `hostile` mode `flood({ startAt })` sends `hostileSchedule` for `durationMs` (or the
 * duration given to `flood`) and resolves, once every send is answered or the link's longest
 * delay and half the settle bound have passed, to the flood's record with each send's `dir` and
 * `seq`. A record is the sends from the call on (each timed as it entered the up lane), their
 * refusals by the error the server named, how many failed with a server's internal error
 * (`internal_n`, not a refusal), the walker's move events, and how many of its frames
 * did not decode (`decode_errors`), which it skips. `stop()` disconnects and resolves to the
 * record from the last `burst()`, `walk()` or `flood()` on, each send's time and kind only.
 */
export async function startScriptedWalker({
  arm,
  uri,
  db,
  link,
  rate_hz,
  mode,
  path,
  walker,
  keys,
  durationMs,
}) {
  const refused = refusal({ arm, mode, path, keys, rate_hz, durationMs });
  if (refused !== null) throw new Error(refused);
  const { DbConnection } = await loadBindings(arm.clientDir);
  const lanes = link.lanes(walker);
  const sent = [];
  const received = [];
  const factory = async (options) =>
    linkedSocket({
      socket: await openSocket(options),
      up: lanes.up,
      down: lanes.down,
      now: () => performance.now(),
      onSend: (t, data) => sent.push({ t, bytes: new Uint8Array(data) }),
      onFrame: (bytes, t) => received.push({ t, bytes }),
    });
  let failTimer;
  const conn = await new Promise((resolve, reject) => {
    failTimer = setTimeout(() => reject(new Error('the walker did not connect')), CONNECT_MS);
    DbConnection.builder()
      .withUri(uri)
      .withDatabaseName(db)
      .withCompression('none')
      .withWSFn(factory)
      .onConnect((c) => resolve(c))
      .onConnectError((_c, error) =>
        reject(error instanceof Error ? error : new Error(String(error))),
      )
      .onDisconnect(() => reject(new Error('the walker disconnected')))
      .build();
  }).finally(() => clearTimeout(failTimer));
  const fail = async (error) => {
    conn.disconnect();
    throw error;
  };
  // The SDK settles an accepted call's promise, but over a delayed link a refused call's may
  // never settle: a call is waited on for its effect on the rows (or bounded), never for its
  // answer, and the answers are read from the frames.
  const bounded = (promise, ms, what) => {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the walker waited for ${what}`)), ms);
    });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  };
  try {
    await bounded(conn.reducers.joinGame({ name: '' }), CONNECT_MS, 'its join');
    await bounded(
      new Promise((resolve, reject) => {
        conn
          .subscriptionBuilder()
          .onApplied(() => resolve())
          .onError((_c, error) => reject(error ?? new Error('a subscription failed')))
          .subscribe([
            'SELECT * FROM player',
            'SELECT * FROM character',
            'SELECT * FROM move_event WHERE zone_id = 0',
            'SELECT * FROM move_event WHERE zone_id = 1',
          ]);
      }),
      CONNECT_MS,
      'its subscription',
    );
  } catch (error) {
    await fail(error);
  }
  const me = conn.identity.toHexString();
  const entityId = [...conn.db.player.iter()].find(
    (p) => p.identity.toHexString() === me,
  )?.entityId;
  if (entityId === undefined) await fail(new Error('the walker has no player row'));
  const own = () => [...conn.db.character.iter()].find((c) => c.entityId === entityId);
  const zones = { 0: loadZone(0, ZONE0_RIG), 1: loadZone(1, RIG) };
  let seq = 0n;
  const facingOf = (c) => (typeof c?.facing === 'string' ? c.facing : (c?.facing?.tag ?? null));

  const until = async (test, what) => {
    const deadline = performance.now() + SETTLE_MS;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`the walker waited for ${what}`);
      await sleep(10);
    }
  };
  const enqueue = (tag, dir, n) =>
    conn.reducers.enqueueMove({ input: { tag, value: { tag: dir } }, seq: n });
  const step = async (dir) => {
    seq += 1n;
    const mine = seq;
    enqueue('Step', dir, mine).catch(() => {});
    await until(() => {
      const c = own();
      return (c?.ackedSeq ?? 0n) >= mine && c?.action.tag === 'Idle';
    }, 'a step');
  };
  // A browser lets go of its key after a move: the walker sends the release and waits until the
  // server holds no direction for it.
  const release = async () => {
    conn.reducers.releaseMove({}).catch(() => {});
    await until(() => own()?.held !== true, 'a release');
  };
  const at = () => {
    const c = own();
    return { zoneId: c.zoneId, x: c.tileX, y: c.tileY };
  };
  // The frames sent and received from a mark on, decoded; a frame that does not decode is skipped
  // and counted.
  const mark = () => ({ sent: sent.length, heard: received.length });
  const recordSince = (from, sendOf) => {
    let decodeErrors = 0;
    const decoded = (decode, bytes) => {
      try {
        return decode(bytes);
      } catch {
        decodeErrors += 1;
        return [];
      }
    };
    const calls = sent
      .slice(from.sent)
      .flatMap(({ t, bytes }) =>
        decoded(decodeClientFrames, bytes).map((m) => ({ ...m, at_ms: t })),
      )
      .filter((m) => m.kind === 'CallReducer');
    const messages = received
      .slice(from.heard)
      .map(({ t, bytes }) => ({ t, messages: decoded(decodeServerFrame, bytes) }));
    const results = messages.flatMap((m) => reducerResults(m.messages));
    return {
      sends: calls
        .map((c) => {
          const move = moveCall(c);
          return sendOf({ at_ms: c.at_ms, kind: sendKind({ reducer: c.reducer, ...move }), move });
        })
        .filter((x) => x.kind !== null),
      refusals: refusalCounts({ calls, results }),
      internal_n: internalCount({ calls, results }),
      events: messages
        .flatMap((m) => moveEvents(m.messages, m.t))
        .filter((e) => e.entity_id === entityId.toString()),
      decode_errors: decodeErrors,
    };
  };
  const withDir = ({ at_ms, kind, move }) => ({
    at_ms,
    kind,
    dir: move?.input?.dir ?? null,
    seq: move?.seq === undefined ? null : Number(move.seq),
  });
  // Where `stop()` records from: the last burst, walk or flood.
  let lastFrom = { sent: Number.POSITIVE_INFINITY, heard: Number.POSITIVE_INFINITY };
  // Resolves once every one of `calls` (the enqueue promises of the sends from `from` on) is
  // answered, its promise settled or its result heard, or after `ms`: the SDK may never settle a
  // refused call's promise over a delayed link, though its result arrives. Resolves to the number
  // of those sends whose result was not heard by then.
  const answered = async (calls, from, ms) => {
    let settled = 0;
    const settle = () => {
      settled += 1;
    };
    for (const call of calls) call.then(settle, settle);
    const ids = new Set();
    const heard = new Set();
    let sentAt = from.sent;
    let heardAt = from.heard;
    const resultsIn = () => {
      for (; sentAt < sent.length; sentAt += 1) {
        try {
          for (const m of decodeClientFrames(sent[sentAt].bytes))
            if (m.kind === 'CallReducer' && m.reducer === 'enqueue_move') ids.add(m.request_id);
        } catch {
          // Counted when the record is decoded.
        }
      }
      for (; heardAt < received.length; heardAt += 1) {
        try {
          for (const r of reducerResults(decodeServerFrame(received[heardAt].bytes)))
            heard.add(r.request_id);
        } catch {
          // Counted when the record is decoded.
        }
      }
      return ids.size >= calls.length && [...ids].every((id) => heard.has(id));
    };
    const deadline = performance.now() + ms;
    while (settled < calls.length && !resultsIn() && performance.now() < deadline) {
      await sleep(10);
    }
    resultsIn();
    return Math.max(0, calls.length - [...ids].filter((id) => heard.has(id)).length);
  };

  return {
    entityId: entityId.toString(),
    at,
    facing: () => facingOf(own()),
    async goTo(zoneId, tile) {
      for (let n = 0; n < 200; n += 1) {
        const here = at();
        let dir;
        if (here.zoneId !== zoneId) {
          // Through the door; on it, the walker has just arrived and steps off it first.
          const onDoor = here.x === DOOR_TILE.x && here.y === DOOR_TILE.y;
          dir = onDoor
            ? here.zoneId === 0
              ? 'North'
              : 'South'
            : firstStep(zones[here.zoneId], here, DOOR_TILE);
        } else dir = firstStep(zones[zoneId], here, tile);
        if (dir === null) {
          if (n > 0) await release();
          return n;
        }
        await step(dir);
      }
      throw new Error(`the walker did not reach (${tile.x}, ${tile.y}) in zone ${zoneId}`);
    },
    async face(dir) {
      if (facingOf(own()) === dir) return 0;
      seq += 1n;
      const mine = seq;
      enqueue('Face', dir, mine).catch(() => {});
      await until(() => {
        const c = own();
        return (c?.ackedSeq ?? 0n) >= mine && c?.action.tag === 'Idle' && facingOf(c) === dir;
      }, 'a turn');
      await release();
      return 1;
    },
    async prime({ grass, quiet, cost, inputsBeforeEffect }) {
      for (let n = 0; n < 400; n += 1) {
        await this.goTo(1, quiet);
        const hint = own().encounterHint ?? null;
        if (primeDone({ hint, cost, inputsBeforeEffect })) return n;
        await this.goTo(1, grass);
      }
      throw new Error('the walker did not prime its countdown');
    },
    async burst() {
      const dir = path.legs[0].dir;
      lastFrom = mark();
      const sends = burstSchedule({ t0: performance.now() + 50 }).map(async (t) => {
        await sleep(Math.max(0, t - performance.now()));
        seq += 1n;
        enqueue('Step', dir, seq).catch(() => {});
      });
      await Promise.all(sends);
      await sleep(SETTLE_MS / 2);
    },
    async walk({ startAt, keys: trace = keys } = {}) {
      const badKeys = keysRefusal(trace);
      if (badKeys !== null) throw new Error(badKeys);
      const from = mark();
      lastFrom = from;
      const t0 = startAt ?? performance.now();
      const sender = createHonestSender({ arm: arm.name, rate_hz, t0, facing: facingOf(own()) });
      const base = seq;
      const slideEnds = new Map();
      let lastSendAt = t0;
      const dispatch = (list) => {
        for (const s of list) {
          lastSendAt = s.at_ms;
          if (s.kind === 'release') {
            conn.reducers.releaseMove({}).catch(() => {});
            continue;
          }
          const wire = base + BigInt(s.seq);
          seq = wire;
          slideEnds.set(Number(wire), s.slide_end_ms);
          const settle = () => sender.settled(s.seq);
          enqueue(s.kind === 'step' ? 'Step' : 'Face', s.dir, wire).then(settle, settle);
        }
      };
      const { keys_at: keysAt, frame_late_ms: frameLate } = await runKeyFrames({
        keys: trace,
        t0,
        rate_hz,
        sender,
        dispatch,
        now: () => performance.now(),
        sleep,
      });
      // At rest: the last slot ended and the server holds the walker idle (bounded, not refused:
      // a walker that never rests is recorded where it stands).
      const restBy = performance.now() + SETTLE_MS;
      while (
        performance.now() < restBy &&
        (performance.now() < lastSendAt + 2 * STEP_MS || own()?.action.tag !== 'Idle')
      ) {
        await sleep(10);
      }
      const record = recordSince(from, (x) => {
        const s = withDir(x);
        return { ...s, slide_end_ms: s.seq === null ? null : (slideEnds.get(s.seq) ?? null) };
      });
      return {
        ...record,
        keydown_at: keysAt[0].at,
        keys_at: keysAt,
        frame_late_ms: frameLate,
        end: at(),
      };
    },
    async flood({ startAt, durationMs: ms = durationMs } = {}) {
      const from = mark();
      lastFrom = from;
      const base = seq;
      const calls = [];
      for (const s of hostileSchedule({ t0: startAt ?? performance.now(), durationMs: ms })) {
        await sleep(Math.max(0, s.at_ms - performance.now()));
        seq = base + BigInt(s.seq);
        const call = enqueue(s.input, s.dir, seq);
        call.catch(() => {});
        calls.push(call);
      }
      // The record waits for the answers, so its refusals count every send.
      const unanswered_n = await answered(calls, from, linkMaxDelayMs(link) + SETTLE_MS / 2);
      return { ...recordSince(from, withDir), unanswered_n };
    },
    async stop() {
      conn.disconnect();
      return recordSince(lastFrom, ({ at_ms, kind }) => ({ at_ms, kind }));
    },
  };
}
