// The scripted walker (docs/net-experiment.md, "The door, encounter and tap rows"): a player with no page,
// in node, that connects with a build's own generated bindings and SDK, reaches a route's
// start, and sends the hostile burst over the cell's link. Its sends, the server's answers and
// its move events are kept from the frames it sends and is sent.
import { register } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { primeDone } from './effects.mjs';
import {
  decodeClientFrames,
  decodeServerFrame,
  moveCall,
  moveEvents,
  reducerResults,
  refusalCounts,
} from './wslog.mjs';
import { firstStep, loadZone, RIG } from './zone-map.mjs';

const ARM_NAMES = ['O', 'W1', 'W2'];
const BURST_STEPS = 8;
const CONNECT_MS = 15_000;
const SETTLE_MS = 5_000;
const DOOR = Object.freeze({ x: 1, y: 5 });
// Zone 0 as the walker routes it: the door walk's watcher stands on (3, 3).
const ZONE0_RIG = Object.freeze({ watcher: { x: 3, y: 3 }, anchor: { x: 1, y: 4 } });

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

function refusal({ arm, mode, path }) {
  if (mode !== 'burst') return `the scripted walker sends a burst, not ${String(mode)}`;
  if (!ARM_NAMES.includes(arm?.name)) return `an arm named ${String(arm?.name)}`;
  if (typeof arm.clientDir !== 'string') return 'an arm with no client directory';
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
 * settled step at a time; `prime({ grass, quiet, cost, inputsBeforeEffect })` steps on and off
 * a grass tile until the next grass step starts a battle; `burst()` sends the route's 8 steps
 * 20 ms apart; `stop()` disconnects and resolves to the burst's sends (each timed as it entered
 * the up lane), its refusals by the error the server named, the walker's move events from the burst
 * on, and how many of its frames did not decode (`decode_errors`), which it skips.
 */
export async function startScriptedWalker({ arm, uri, db, link, mode, path, walker }) {
  const refused = refusal({ arm, mode, path });
  if (refused !== null) throw new Error(refused);
  const { DbConnection } = await loadBindings(arm.clientDir);
  const lanes = link.lanes(walker);
  const sent = [];
  const received = [];
  let burstFrom = Number.POSITIVE_INFINITY;
  let heardFrom = Number.POSITIVE_INFINITY;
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

  const until = async (test, what) => {
    const deadline = performance.now() + SETTLE_MS;
    while (!test()) {
      if (performance.now() > deadline) throw new Error(`the walker waited for ${what}`);
      await sleep(10);
    }
  };
  const step = async (dir) => {
    seq += 1n;
    const mine = seq;
    conn.reducers
      .enqueueMove({ input: { tag: 'Step', value: { tag: dir } }, seq: mine })
      .catch(() => {});
    await until(() => (own()?.ackedSeq ?? 0n) >= mine && own()?.action.tag === 'Idle', 'a step');
  };
  const at = () => {
    const c = own();
    return { zoneId: c.zoneId, x: c.tileX, y: c.tileY };
  };

  return {
    entityId: entityId.toString(),
    at,
    async goTo(zoneId, tile) {
      for (let n = 0; n < 200; n += 1) {
        const here = at();
        let dir;
        if (here.zoneId !== zoneId) {
          // Through the door; on it, the walker has just arrived and steps off it first.
          const onDoor = here.x === DOOR.x && here.y === DOOR.y;
          dir = onDoor
            ? here.zoneId === 0
              ? 'North'
              : 'South'
            : firstStep(zones[here.zoneId], here, DOOR);
        } else dir = firstStep(zones[zoneId], here, tile);
        if (dir === null) return n;
        await step(dir);
      }
      throw new Error(`the walker did not reach (${tile.x}, ${tile.y}) in zone ${zoneId}`);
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
      burstFrom = sent.length;
      heardFrom = received.length;
      const sends = burstSchedule({ t0: performance.now() + 50 }).map(async (t) => {
        await sleep(Math.max(0, t - performance.now()));
        seq += 1n;
        conn.reducers
          .enqueueMove({ input: { tag: 'Step', value: { tag: dir } }, seq })
          .catch(() => {});
      });
      await Promise.all(sends);
      await sleep(SETTLE_MS / 2);
    },
    async stop() {
      conn.disconnect();
      // A frame that does not decode is skipped and counted.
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
        .slice(burstFrom)
        .flatMap(({ t, bytes }) =>
          decoded(decodeClientFrames, bytes).map((m) => ({ ...m, at_ms: t })),
        )
        .filter((m) => m.kind === 'CallReducer');
      const messages = received
        .slice(heardFrom)
        .map(({ t, bytes }) => ({ t, messages: decoded(decodeServerFrame, bytes) }));
      const results = messages.flatMap((m) => reducerResults(m.messages));
      return {
        sends: calls
          .map((c) => ({ at_ms: c.at_ms, kind: sendKind({ reducer: c.reducer, ...moveCall(c) }) }))
          .filter((s) => s.kind !== null),
        refusals: refusalCounts({ calls, results }),
        events: messages
          .flatMap((m) => moveEvents(m.messages, m.t))
          .filter((e) => e.entity_id === entityId.toString()),
        decode_errors: decodeErrors,
      };
    },
  };
}
