// walker.mjs and ts-resolve.mjs: the scripted walker's burst times, its send kinds, the socket it
// hands the SDK (fake socket, fake lanes run by hand), the bindings loader and the start refusals.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolve } from './ts-resolve.mjs';
import * as walkerModule from './walker.mjs';
import {
  burstSchedule,
  linkedSocket,
  loadBindings,
  sendKind,
  startScriptedWalker,
} from './walker.mjs';

const CLIENT_DIR = fileURLToPath(new URL('../../client', import.meta.url));

/** A lane that queues each sent function for the test to run. */
function fakeLane() {
  const queue = [];
  return {
    queue,
    send: (fn) => {
      queue.push(fn);
    },
    /** Runs every queued delivery, oldest first. */
    deliverAll: () => {
      while (queue.length > 0) queue.shift()();
    },
  };
}

/** A WebSocket stand-in that records what it is sent and how often it is closed. */
function fakeSocket() {
  return {
    protocol: 'v2.bsatn.spacetimedb',
    readyState: 0,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    sent: [],
    closed: 0,
    send(data) {
      this.sent.push(data);
    },
    close() {
      this.closed += 1;
    },
  };
}

/** Lets pending promise callbacks and immediates run. */
const flush = () => new Promise((done) => setImmediate(done));

/** A linked socket over a fake socket and fake lanes, with a hand-set clock. */
function rig() {
  const socket = fakeSocket();
  const up = fakeLane();
  const down = fakeLane();
  const clock = { t: 0 };
  const sends = [];
  const sendData = [];
  const linked = linkedSocket({
    socket,
    up,
    down,
    now: () => clock.t,
    onSend: (t, data) => {
      sends.push(t);
      sendData.push(data);
    },
  });
  const received = [];
  linked.onmessage = (event) => {
    received.push(event);
  };
  return { socket, up, down, clock, sends, sendData, linked, received };
}

/** A server message as the socket delivers it: an ArrayBuffer of the given bytes. */
const frame = (bytes) => ({ data: new Uint8Array(bytes).buffer });

// burstSchedule

test('a burst is 8 sends 20 ms apart, the last at t0 + 140 [wr261204-z1c.3]', () => {
  assert.deepEqual(burstSchedule({ t0: 1000 }), [1000, 1020, 1040, 1060, 1080, 1100, 1120, 1140]);
});

test('a burst takes its count and gap from the caller [wr261204-z1c.3]', () => {
  assert.deepEqual(burstSchedule({ t0: 5, count: 3, gapMs: 50 }), [5, 55, 105]);
  assert.deepEqual(burstSchedule({ t0: 7, count: 1 }), [7]);
  assert.deepEqual(burstSchedule({ t0: 0, count: 2, gapMs: 1 }), [0, 1]);
});

test('a burst of count 0 is empty [wr261204-z1c.3]', () => {
  assert.deepEqual(burstSchedule({ t0: 1000, count: 0 }), []);
});

test('a burst refuses a negative or non-integer count [wr261204-z1c.3]', () => {
  assert.throws(() => burstSchedule({ t0: 0, count: -1 }));
  assert.throws(() => burstSchedule({ t0: 0, count: 1.5 }));
  assert.throws(() => burstSchedule({ t0: 0, count: Number.NaN }));
});

test('a burst refuses a gap of 0 or less [wr261204-z1c.3]', () => {
  assert.throws(() => burstSchedule({ t0: 0, count: 2, gapMs: 0 }));
  assert.throws(() => burstSchedule({ t0: 0, count: 2, gapMs: -20 }));
});

// sendKind

test('an enqueue_move Step is a step and a Face is a turn [wr261204-z1c.3]', () => {
  assert.equal(sendKind({ reducer: 'enqueue_move', input: { tag: 'Step' } }), 'step');
  assert.equal(sendKind({ reducer: 'enqueue_move', input: { tag: 'Face' } }), 'turn');
});

test('a release_move call is a release [wr261204-z1c.3]', () => {
  assert.equal(sendKind({ reducer: 'release_move' }), 'release');
});

test('any other call has no send kind [wr261204-z1c.3]', () => {
  assert.equal(sendKind({ reducer: 'join_game' }), null);
  assert.equal(sendKind({ reducer: 'enqueue_move', input: { tag: 'Wait' } }), null);
  assert.equal(sendKind({ reducer: 'enqueue_move' }), null);
  assert.equal(sendKind({ reducer: 'face', input: { tag: 'Face' } }), null);
});

// linkedSocket

test('the linked socket reads protocol and readyState from the socket as they are now [wr261204-z1c.3]', () => {
  const { socket, linked } = rig();
  assert.equal(linked.protocol, 'v2.bsatn.spacetimedb');
  assert.equal(linked.readyState, 0);
  socket.readyState = 1;
  assert.equal(linked.readyState, 1);
  socket.readyState = 3;
  assert.equal(linked.readyState, 3);
});

test('the linked socket hands onopen, onclose and onerror to the socket [wr261204-z1c.3]', () => {
  const { socket, linked } = rig();
  const onOpen = () => {};
  const onClose = () => {};
  const onError = () => {};
  linked.onopen = onOpen;
  linked.onclose = onClose;
  linked.onerror = onError;
  assert.equal(socket.onopen, onOpen);
  assert.equal(socket.onclose, onClose);
  assert.equal(socket.onerror, onError);
});

test('a send is timed as it enters the up lane and reaches the socket when the lane delivers it [wr261204-z1c.3]', () => {
  const { socket, up, clock, sends, linked } = rig();
  const data = new Uint8Array([4, 5, 6]);
  clock.t = 100;
  linked.send(data);
  assert.deepEqual(sends, [100]);
  assert.equal(socket.sent.length, 0);
  assert.equal(up.queue.length, 1);
  clock.t = 180;
  up.deliverAll();
  assert.equal(socket.sent.length, 1);
  assert.deepEqual([...socket.sent[0]], [4, 5, 6]);
  assert.deepEqual(sends, [100]);
});

test('sends reach the socket in the order they were sent [wr261204-z1c.3]', () => {
  const { socket, up, clock, sends, linked } = rig();
  const first = new Uint8Array([1]);
  const second = new Uint8Array([2]);
  clock.t = 100;
  linked.send(first);
  clock.t = 120;
  linked.send(second);
  assert.deepEqual(sends, [100, 120]);
  up.deliverAll();
  assert.deepEqual(
    socket.sent.map((bytes) => [...bytes]),
    [[1], [2]],
  );
});

test('a send reaches the socket with the bytes it had when sent, though the caller overwrites its buffer before the lane delivers [wr261204-z1c.3]', () => {
  const { socket, up, linked } = rig();
  const buf = new Uint8Array([1, 2, 3]);
  linked.send(buf);
  buf[0] = 9;
  buf[1] = 9;
  buf[2] = 9;
  up.deliverAll();
  assert.equal(socket.sent.length, 1);
  assert.ok(socket.sent[0] instanceof Uint8Array);
  assert.deepEqual([...socket.sent[0]], [1, 2, 3]);
});

test('an ArrayBuffer send reaches the socket as a Uint8Array of the bytes it had when sent [wr261204-z1c.3]', () => {
  const { socket, up, linked } = rig();
  const buffer = new Uint8Array([1, 2, 3]).buffer;
  linked.send(buffer);
  new Uint8Array(buffer).fill(9);
  up.deliverAll();
  assert.equal(socket.sent.length, 1);
  assert.ok(socket.sent[0] instanceof Uint8Array);
  assert.deepEqual([...socket.sent[0]], [1, 2, 3]);
});

test('two sends from one reused buffer reach the socket as each was when sent [wr261204-z1c.3]', () => {
  const { socket, up, linked } = rig();
  const buf = new Uint8Array(1);
  buf[0] = 1;
  linked.send(buf);
  buf[0] = 2;
  linked.send(buf);
  up.deliverAll();
  assert.deepEqual(
    socket.sent.map((bytes) => [...bytes]),
    [[1], [2]],
  );
});

test('onSend records the bytes as they were when sent, though the caller overwrites its buffer after [wr261204-z1c.3]', () => {
  const { up, sendData, linked } = rig();
  const buf = new Uint8Array([1, 2, 3]);
  linked.send(buf);
  buf.fill(9);
  assert.equal(sendData.length, 1);
  assert.deepEqual([...sendData[0]], [1, 2, 3]);
  up.deliverAll();
  assert.deepEqual([...sendData[0]], [1, 2, 3]);
});

test('a server message passes the down lane and arrives without its compression byte [wr261204-z1c.3]', async () => {
  const { socket, down, received } = rig();
  socket.onmessage(frame([0, 7, 8, 9]));
  await flush();
  assert.equal(received.length, 0);
  assert.equal(down.queue.length, 1);
  down.deliverAll();
  await flush();
  assert.equal(received.length, 1);
  assert.ok(received[0].data instanceof Uint8Array);
  assert.deepEqual(Array.from(received[0].data), [7, 8, 9]);
  assert.equal(socket.closed, 0);
});

test('server messages arrive in the order the socket gave them [wr261204-z1c.3]', async () => {
  const { socket, down, received } = rig();
  socket.onmessage(frame([0, 1, 1]));
  socket.onmessage(frame([0, 2]));
  socket.onmessage(frame([0, 3, 3, 3]));
  down.deliverAll();
  await flush();
  assert.deepEqual(
    received.map((event) => Array.from(event.data)),
    [[1, 1], [2], [3, 3, 3]],
  );
});

test('a server message with a compression byte of 1 or 2 is not passed on and closes the socket [wr261204-z1c.3]', async () => {
  for (const tag of [1, 2]) {
    const { socket, down, received } = rig();
    socket.onmessage(frame([tag, 7, 8, 9]));
    down.deliverAll();
    await flush();
    down.deliverAll();
    await flush();
    assert.equal(received.length, 0, `tag ${tag}`);
    assert.equal(socket.closed, 1, `tag ${tag}`);
  }
});

test('close closes the socket [wr261204-z1c.3]', () => {
  const { socket, linked } = rig();
  linked.close();
  assert.equal(socket.closed, 1);
});

// ts-resolve

/** A resolver stand-in: records each call and throws for the listed specifiers. */
function fakeNext(throwFor = []) {
  const calls = [];
  const next = (specifier, context) => {
    calls.push({ specifier, context });
    if (throwFor.includes(specifier)) throw new Error(`cannot find ${specifier}`);
    return { url: `resolved:${specifier}` };
  };
  return { calls, next };
}

const FROM_TS = { parentURL: 'file:///work/client/src/module_bindings/index.ts' };

test('an extensionless relative import from a .ts file resolves to its .ts file first [wr261204-z1c.3]', async () => {
  for (const specifier of ['./move_reducer', '../types/reducers', './types.gen']) {
    const { calls, next } = fakeNext();
    const result = await resolve(specifier, FROM_TS, next);
    assert.deepEqual(result, { url: `resolved:${specifier}.ts` });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].specifier, `${specifier}.ts`);
    assert.equal(calls[0].context, FROM_TS);
  }
});

test('when the .ts file is not found the import resolves as written [wr261204-z1c.3]', async () => {
  const { calls, next } = fakeNext(['./types.ts']);
  const result = await resolve('./types', FROM_TS, next);
  assert.deepEqual(result, { url: 'resolved:./types' });
  assert.deepEqual(
    calls.map((call) => call.specifier),
    ['./types.ts', './types'],
  );
  assert.equal(calls[1].context, FROM_TS);
});

test('a relative import that names its extension resolves as written [wr261204-z1c.3]', async () => {
  for (const ext of ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']) {
    const { calls, next } = fakeNext();
    const result = await resolve(`./mod${ext}`, FROM_TS, next);
    assert.deepEqual(result, { url: `resolved:./mod${ext}` }, ext);
    assert.deepEqual(
      calls.map((call) => call.specifier),
      [`./mod${ext}`],
      ext,
    );
  }
});

test('a bare import from a .ts file resolves as written [wr261204-z1c.3]', async () => {
  const { calls, next } = fakeNext();
  const result = await resolve('spacetimedb', FROM_TS, next);
  assert.deepEqual(result, { url: 'resolved:spacetimedb' });
  assert.deepEqual(
    calls.map((call) => call.specifier),
    ['spacetimedb'],
  );
});

test('a relative import from a file that is not .ts resolves as written [wr261204-z1c.3]', async () => {
  for (const parentURL of [
    'file:///work/a.js',
    'file:///work/a.mjs',
    'file:///work/a.mts',
    undefined,
  ]) {
    const { calls, next } = fakeNext();
    const context = { parentURL };
    const result = await resolve('./mod', context, next);
    assert.deepEqual(result, { url: 'resolved:./mod' }, String(parentURL));
    assert.deepEqual(
      calls.map((call) => call.specifier),
      ['./mod'],
      String(parentURL),
    );
  }
});

// loadBindings

test('loadBindings loads the client module bindings once and returns the same module again [wr261204-z1c.3]', async () => {
  const first = await loadBindings(CLIENT_DIR);
  assert.equal(typeof first.DbConnection, 'function');
  assert.equal(typeof first.DbConnection.builder, 'function');
  const second = await loadBindings(CLIENT_DIR);
  assert.equal(second, first);
});

// startScriptedWalker

/** A TCP server that counts connections and drops each at once. */
async function countingServer() {
  const server = net.createServer((sock) => {
    server.connections += 1;
    sock.destroy();
  });
  server.connections = 0;
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return server;
}

/** Settles `fn()` (a throw counts as a rejection) or reports it still pending after `ms`. */
async function settleWithin(fn, ms) {
  let timer;
  const pending = new Promise((done) => {
    timer = setTimeout(() => done({ status: 'pending' }), ms);
  });
  const run = (async () => fn())().then(
    (value) => ({ status: 'resolved', value }),
    (error) => ({ status: 'rejected', error }),
  );
  const outcome = await Promise.race([run, pending]);
  clearTimeout(timer);
  return outcome;
}

/** A link whose lanes deliver at once. */
function directLink() {
  const lane = () => ({
    send: (fn) => {
      fn();
      return performance.now();
    },
  });
  return {
    lanes: () => ({ up: lane(), down: lane() }),
    startWalk: (k) => ({ k, carriedMs: 0 }),
    holdUplink: () => {},
    switchOn: () => {},
    walkStats: () => ({ lateness: [], msgs: [] }),
    close: () => {},
  };
}

/** Walker options that pass every check, aimed at `port`. */
function validOptions(port) {
  return {
    arm: { name: 'O', clientDir: CLIENT_DIR },
    uri: `ws://127.0.0.1:${port}`,
    db: 'monster-realm',
    link: directLink(),
    rate_hz: 60,
    mode: 'burst',
    path: { start: { x: 3, y: 3 }, legs: [{ dir: 'East', steps: 8 }] },
    walker: 'w0',
  };
}

const REFUSED = [
  ['mode honest', (o) => ({ ...o, mode: 'honest' })],
  ['mode hostile', (o) => ({ ...o, mode: 'hostile' })],
  ['mode walk', (o) => ({ ...o, mode: 'walk' })],
  ['no mode', (o) => ({ ...o, mode: undefined })],
  ['a leg of 7 steps', (o) => ({ ...o, path: { ...o.path, legs: [{ dir: 'East', steps: 7 }] } })],
  ['a leg of 9 steps', (o) => ({ ...o, path: { ...o.path, legs: [{ dir: 'East', steps: 9 }] } })],
  [
    'two legs of 8 steps',
    (o) => ({
      ...o,
      path: {
        ...o.path,
        legs: [
          { dir: 'East', steps: 8 },
          { dir: 'South', steps: 8 },
        ],
      },
    }),
  ],
  ['no legs', (o) => ({ ...o, path: { ...o.path, legs: [] } })],
  ['no path', (o) => ({ ...o, path: undefined })],
  ['arm X', (o) => ({ ...o, arm: { ...o.arm, name: 'X' } })],
  ['arm w1', (o) => ({ ...o, arm: { ...o.arm, name: 'w1' } })],
  ['an arm with no name', (o) => ({ ...o, arm: { clientDir: o.arm.clientDir } })],
  ['an arm with no clientDir', (o) => ({ ...o, arm: { name: 'O' } })],
];

test('startScriptedWalker refuses a mode, path or arm it does not take before it connects [wr261204-z1c.3]', async () => {
  const server = await countingServer();
  try {
    const { port } = server.address();
    for (const [label, change] of REFUSED) {
      const outcome = await settleWithin(
        () => startScriptedWalker(change(validOptions(port))),
        15_000,
      );
      assert.equal(outcome.status, 'rejected', label);
      await flush();
      assert.equal(server.connections, 0, label);
    }
  } finally {
    server.close();
  }
});

test('startScriptedWalker connects for each arm O, W1 and W2 on a burst over one leg of 8 steps [wr261204-z1c.3]', {
  timeout: 60_000,
}, async () => {
  for (const name of ['O', 'W1', 'W2']) {
    const server = await countingServer();
    try {
      const options = {
        ...validOptions(server.address().port),
        arm: { name, clientDir: CLIENT_DIR },
      };
      let started;
      try {
        started = Promise.resolve(startScriptedWalker(options));
      } catch (error) {
        assert.fail(`${name} refused: ${error.message}`);
      }
      started.then(
        (handle) => Promise.resolve(handle?.stop?.()).catch(() => {}),
        () => {},
      );
      const deadline = Date.now() + 15_000;
      while (server.connections === 0 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.ok(server.connections >= 1, `${name} connects`);
    } finally {
      server.close();
    }
  }
});

// startScriptedWalker over fake bindings: a fake DbConnection (loaded from a temporary client
// directory through loadBindings) and a fake WebSocket behind the walker's own socket factory.

/** walker.mjs's CONNECT_MS (not exported): the bound on its connect, its join and its subscription. */
const CONNECT_MS = 15_000;
const ENTITY = 42n;
// BSATN wire tags, as wslog.mjs reads them.
const CALL_REDUCER = 3;
const TRANSACTION_UPDATE = 4;
const REDUCER_RESULT = 6;
const OUTCOME_ERR = 2;
const EVENT_TABLE = 1;
const FIXED_SIZE = 0;
const INPUT_STEP = 0;
const INPUT_FACE = 2;
const EAST = 2;
const EVENT_MOVE = 0;
const NOT_A_MESSAGE = 99;

let fakeClientDir;
/** A client directory whose module bindings hand out `globalThis.__fakeWalkerDb`'s builder. */
function fakeBindingsDir() {
  if (fakeClientDir === undefined) {
    fakeClientDir = mkdtempSync(join(tmpdir(), 'walker-fake-client-'));
    const bindingsDir = join(fakeClientDir, 'src', 'module_bindings');
    mkdirSync(bindingsDir, { recursive: true });
    writeFileSync(join(fakeClientDir, 'package.json'), '{ "type": "module" }\n');
    writeFileSync(
      join(bindingsDir, 'index.ts'),
      'export const DbConnection = { builder: () => globalThis.__fakeWalkerDb.builder() };\n',
    );
  }
  return fakeClientDir;
}
after(() => {
  if (fakeClientDir !== undefined) rmSync(fakeClientDir, { recursive: true, force: true });
});

/**
 * A fake server world for one test: the connection the fake builder hands the walker (its
 * subscription settled by `subscribe({ applied, error })`), the walker's linked socket and the
 * fake WebSocket under it. Restored when the test ends. `characters` are the character rows it
 * holds; `reducers(world)` gives reducers that stand in for the default no-ops.
 */
function fakeWorld(t, subscribe, { characters = [], reducers = () => ({}) } = {}) {
  const world = { disconnects: 0, linked: null, socket: null, calls: [] };
  const conn = {
    identity: { toHexString: () => 'aa' },
    db: {
      player: { iter: () => [{ identity: { toHexString: () => 'aa' }, entityId: ENTITY }] },
      character: { iter: () => characters },
    },
    reducers: {
      joinGame: async () => {},
      enqueueMove: async () => {},
      releaseMove: async () => {},
      ...reducers(world),
    },
    subscriptionBuilder() {
      const handlers = {};
      const sub = {
        onApplied(cb) {
          handlers.applied = cb;
          return sub;
        },
        onError(cb) {
          handlers.error = cb;
          return sub;
        },
        subscribe() {
          subscribe({
            applied: () => handlers.applied?.({}),
            error: (error) => handlers.error?.({}, error),
          });
          return sub;
        },
      };
      return sub;
    },
    disconnect() {
      world.disconnects += 1;
    },
  };
  const builder = () => {
    const opts = {};
    const b = {
      withUri: (uri) => {
        opts.uri = uri;
        return b;
      },
      withDatabaseName: (db) => {
        opts.db = db;
        return b;
      },
      withCompression: () => b,
      withWSFn: (fn) => {
        opts.wsFn = fn;
        return b;
      },
      onConnect: (cb) => {
        opts.onConnect = cb;
        return b;
      },
      onConnectError: () => b,
      onDisconnect: () => b,
      build() {
        (async () => {
          world.linked = await opts.wsFn({
            url: new URL(opts.uri),
            nameOrAddress: opts.db,
            wsProtocol: 'v2.bsatn.spacetimedb',
          });
          world.linked.onmessage = () => {};
          opts.onConnect(conn);
        })();
        return conn;
      },
    };
    return b;
  };
  class FakeWebSocket {
    constructor(url, protocol) {
      Object.assign(this, fakeSocket(), { url, protocol, binaryType: 'blob' });
      world.socket = this;
    }
  }
  const savedSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', {
    value: FakeWebSocket,
    configurable: true,
    writable: true,
  });
  globalThis.__fakeWalkerDb = { builder };
  t.after(() => {
    if (savedSocket) Object.defineProperty(globalThis, 'WebSocket', savedSocket);
    else delete globalThis.WebSocket;
    delete globalThis.__fakeWalkerDb;
  });
  return world;
}

/** Walker options that pass every check, on the fake bindings. */
function fakeOptions() {
  return { ...validOptions(1), arm: { name: 'O', clientDir: fakeBindingsDir() } };
}

const u16 = (n) => {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return [...b];
};
const u32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return [...b];
};
const i32 = (n) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, n, true);
  return [...b];
};
const u64 = (n) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return [...b];
};
const i64 = (n) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigInt64(0, BigInt(n), true);
  return [...b];
};
const byteArray = (bytes) => [...u32(bytes.length), ...bytes];
const bsatnString = (s) => byteArray([...new TextEncoder().encode(s)]);

/** A client frame of one enqueue_move call: request id, input tag (Step/Face), East, seq. */
const moveCallFrame = (requestId, inputTag, seq) =>
  new Uint8Array([
    CALL_REDUCER,
    ...u32(requestId),
    0,
    ...bsatnString('enqueue_move'),
    ...byteArray([inputTag, EAST, ...u64(seq)]),
  ]);

/** A server frame (no compression) of one reducer result refusing `requestId` with `error`. */
const refusalFrame = (requestId, error) =>
  new Uint8Array([
    0,
    REDUCER_RESULT,
    ...u32(requestId),
    ...i64(1_000_000),
    OUTCOME_ERR,
    ...byteArray(bsatnString(error)),
  ]);

/** wslog.mjs's REDUCER_OUTCOMES order: Ok, OkEmpty, Err, InternalError. */
const OUTCOME_INTERNAL = 3;
/** A server frame (no compression) of one reducer result failing `requestId` with an InternalError. */
const internalErrorFrame = (requestId, error) =>
  new Uint8Array([
    0,
    REDUCER_RESULT,
    ...u32(requestId),
    ...i64(1_000_000),
    OUTCOME_INTERNAL,
    ...bsatnString(error),
  ]);

/** A server frame (no compression) of one transaction inserting a Move East event of `entity`. */
function moveEventFrame({ entity, seq }) {
  const row = [
    ...u64(entity),
    ...u32(0),
    ...u64(seq),
    EVENT_MOVE,
    EAST,
    ...i32(3),
    ...i32(3),
    ...i64(5_000),
    EAST,
    ...i64(5_000),
  ];
  return new Uint8Array([
    0,
    TRANSACTION_UPDATE,
    ...u32(1),
    ...u32(0),
    ...u32(1),
    ...bsatnString('move_event'),
    ...u32(1),
    EVENT_TABLE,
    FIXED_SIZE,
    ...u16(row.length),
    ...byteArray(row),
  ]);
}

/** The event moveEventFrame({ entity: ENTITY, seq }) decodes to, heard at `recvMs`. */
const ownMoveEvent = (seq, recvMs) => ({
  entity_id: ENTITY.toString(),
  zone_id: 0,
  seq: String(seq),
  kind: 'Move',
  dir: 'East',
  from_x: 3,
  from_y: 3,
  from_slot_ms: 5_000,
  prev_dir: 'East',
  accepted_at_ms: 5_000,
  recv_ms: recvMs,
});

const badClientFrame = () => new Uint8Array([NOT_A_MESSAGE]);
const badServerFrame = () => new Uint8Array([0, NOT_A_MESSAGE]);

/**
 * A walker on the fake bindings that has sent its burst, with a hand-set clock: `send(at, bytes)`
 * sends a frame through its socket at `at`, `hear(at, bytes)` hands it a server frame at `at`.
 */
async function burstWalker(t) {
  const clock = { t: 1_000 };
  t.mock.method(performance, 'now', () => clock.t);
  const world = fakeWorld(t, ({ applied }) => applied());
  const handle = await startScriptedWalker(fakeOptions());
  await handle.burst();
  return {
    handle,
    send: (at, bytes) => {
      clock.t = at;
      world.linked.send(bytes);
    },
    hear: (at, bytes) => {
      clock.t = at;
      world.socket.onmessage({ data: bytes.buffer });
    },
  };
}

test('a subscription that never applies rejects the walker with "the walker waited for its subscription" after CONNECT_MS and disconnects [wr261204-z1c.3]', {
  timeout: CONNECT_MS + 15_000,
}, async (t) => {
  const world = fakeWorld(t, () => {});
  const started = Date.now();
  const outcome = await settleWithin(() => startScriptedWalker(fakeOptions()), CONNECT_MS + 5_000);
  const elapsed = Date.now() - started;
  assert.equal(outcome.status, 'rejected');
  assert.ok(outcome.error instanceof Error);
  assert.equal(outcome.error.message, 'the walker waited for its subscription');
  assert.ok(elapsed >= CONNECT_MS - 5, `rejected after ${elapsed} ms`);
  assert.equal(world.disconnects, 1);
});

test('a subscription that applies within CONNECT_MS resolves the walker without a disconnect [wr261204-z1c.3]', {
  timeout: CONNECT_MS,
}, async (t) => {
  const world = fakeWorld(t, ({ applied }) => {
    setTimeout(applied, 200);
  });
  const outcome = await settleWithin(() => startScriptedWalker(fakeOptions()), 5_000);
  assert.equal(outcome.status, 'resolved');
  assert.equal(outcome.value.entityId, ENTITY.toString());
  assert.equal(world.disconnects, 0);
});

test('a subscription onError rejects the walker with that error [wr261204-z1c.3]', {
  timeout: CONNECT_MS,
}, async (t) => {
  const failure = new Error('a fake subscription error');
  fakeWorld(t, ({ error }) => error(failure));
  const outcome = await settleWithin(() => startScriptedWalker(fakeOptions()), 5_000);
  assert.equal(outcome.status, 'rejected');
  assert.equal(outcome.error, failure);
});

test('stop() skips an undecodable received frame and counts it in decode_errors [wr261204-z1c.3]', {
  timeout: 20_000,
}, async (t) => {
  const { handle, send, hear } = await burstWalker(t);
  send(1_000, moveCallFrame(7, INPUT_STEP, 1));
  send(1_020, moveCallFrame(8, INPUT_STEP, 2));
  hear(1_100, refusalFrame(7, 'a step is queued'));
  hear(1_110, badServerFrame());
  hear(1_120, moveEventFrame({ entity: ENTITY, seq: 2 }));
  const result = await handle.stop();
  assert.deepEqual(result.events, [ownMoveEvent(2, 1_120)]);
  assert.deepEqual(result.refusals, { 'a step is queued': 1 });
  assert.equal(result.decode_errors, 1);
});

test('stop() skips an undecodable sent frame and counts it in decode_errors [wr261204-z1c.3]', {
  timeout: 20_000,
}, async (t) => {
  const { handle, send, hear } = await burstWalker(t);
  send(1_000, moveCallFrame(7, INPUT_STEP, 1));
  send(1_010, badClientFrame());
  send(1_020, moveCallFrame(8, INPUT_FACE, 2));
  hear(1_100, refusalFrame(8, 'a turn is refused'));
  const result = await handle.stop();
  assert.deepEqual(result.sends, [
    { at_ms: 1_000, kind: 'step' },
    { at_ms: 1_020, kind: 'turn' },
  ]);
  assert.deepEqual(result.refusals, { 'a turn is refused': 1 });
  assert.equal(result.decode_errors, 1);
});

test('stop() counts an undecodable sent frame and an undecodable received frame as decode_errors 2 [wr261204-z1c.3]', {
  timeout: 20_000,
}, async (t) => {
  const { handle, send, hear } = await burstWalker(t);
  send(1_000, moveCallFrame(7, INPUT_STEP, 1));
  send(1_010, badClientFrame());
  hear(1_100, badServerFrame());
  hear(1_110, refusalFrame(7, 'a step is queued'));
  hear(1_120, moveEventFrame({ entity: ENTITY, seq: 1 }));
  const result = await handle.stop();
  assert.deepEqual(result, {
    sends: [{ at_ms: 1_000, kind: 'step' }],
    refusals: { 'a step is queued': 1 },
    internal_n: 0,
    events: [ownMoveEvent(1, 1_120)],
    decode_errors: 2,
  });
});

test('stop() with every frame decodable reports its sends, refusals and events and decode_errors 0 [wr261204-z1c.3]', {
  timeout: 20_000,
}, async (t) => {
  const { handle, send, hear } = await burstWalker(t);
  send(1_000, moveCallFrame(7, INPUT_STEP, 1));
  send(1_020, moveCallFrame(8, INPUT_STEP, 2));
  hear(1_100, refusalFrame(8, 'a step is queued'));
  hear(1_120, moveEventFrame({ entity: ENTITY, seq: 1 }));
  const result = await handle.stop();
  assert.deepEqual(result, {
    sends: [
      { at_ms: 1_000, kind: 'step' },
      { at_ms: 1_020, kind: 'step' },
    ],
    refusals: { 'a step is queued': 1 },
    internal_n: 0,
    events: [ownMoveEvent(1, 1_120)],
    decode_errors: 0,
  });
});

test('stop() after a burst counts an InternalError result in internal_n, not as a refusal [wr261204-z1.1]', {
  timeout: 20_000,
}, async (t) => {
  const { handle, send, hear } = await burstWalker(t);
  send(1_000, moveCallFrame(7, INPUT_STEP, 1));
  send(1_020, moveCallFrame(8, INPUT_STEP, 2));
  hear(1_100, refusalFrame(7, 'a step is queued'));
  hear(1_110, internalErrorFrame(8, 'a step is queued'));
  const result = await handle.stop();
  assert.equal(result.internal_n, 1);
  assert.deepEqual(result.refusals, { 'a step is queued': 1 });
});

// ---------- the crowd's honest and hostile walkers ----------

// heldSlotStart, dated from game-core/src/world.rs: STEP_MS = 200 (:14), TURN_MS = 150 (:260),
// ALLOW_MS = 50 (:265), LATE_STEP_SPAN_MS = STEP_MS (:270). next_slot (:474-483): a step that
// continues a step (same direction, :513-515) and arrives at most ALLOW_MS after the previous
// end starts at that end, any other move at max(end, now). next_held_slot (:496-510): back =
// max(0, min(late, ALLOW_MS, LATE_STEP_SPAN_MS + ALLOW_MS - late)) for a continuing step, else 0;
// start = max(end, now - back).
const PREV_STEP_EAST = { start_ms: 1000, dur_ms: 200, kind: { tag: 'Step', dir: 'East' } };
const PREV_END = 1200;
const STEP_EAST = { tag: 'Step', dir: 'East' };
/** [lateness L, next_slot's start, next_held_slot's start] of a Step East after PREV_STEP_EAST. */
const DATING = [
  [-100, 1200, 1200],
  [0, 1200, 1200],
  [50, 1200, 1200],
  [51, 1251, 1201],
  [120, 1320, 1270],
  [199, 1399, 1349],
  [200, 1400, 1350],
  [201, 1401, 1352],
  [225, 1425, 1400],
  [249, 1449, 1448],
  [250, 1450, 1450],
  [251, 1451, 1451],
];
const ARM_LIST = ['O', 'W1', 'W2'];

test('W1 dates a held Step by next_slot at every lateness [wr261204-z1d.1]', () => {
  for (const [late, nextSlot] of DATING) {
    const got = walkerModule.heldSlotStart({
      arm: 'W1',
      prev: PREV_STEP_EAST,
      input: 'Step',
      kind: STEP_EAST,
      nowMs: PREV_END + late,
    });
    assert.equal(got, nextSlot, `L = ${late}`);
  }
});

test('O and W2 date a held Step by next_held_slot, its taper after 200 ms late included [wr261204-z1d.1]', () => {
  for (const arm of ['O', 'W2']) {
    for (const [late, , held] of DATING) {
      const got = walkerModule.heldSlotStart({
        arm,
        prev: PREV_STEP_EAST,
        input: 'Step',
        kind: STEP_EAST,
        nowMs: PREV_END + late,
      });
      assert.equal(got, held, `${arm} L = ${late}`);
    }
  }
});

test('every arm dates a Face that steps the walker by next_slot [wr261204-z1d.1]', () => {
  for (const arm of ARM_LIST) {
    for (const [late, nextSlot] of DATING) {
      const got = walkerModule.heldSlotStart({
        arm,
        prev: PREV_STEP_EAST,
        input: 'Face',
        kind: STEP_EAST,
        nowMs: PREV_END + late,
      });
      assert.equal(got, nextSlot, `${arm} L = ${late}`);
    }
  }
});

test('a move after a Turn, a Bump or a step the other way starts at the later of its end and now [wr261204-z1d.1]', () => {
  const prevs = [
    { start_ms: 1000, dur_ms: 150, kind: { tag: 'Turn', dir: 'East' } },
    { start_ms: 1000, dur_ms: 200, kind: { tag: 'Bump', dir: 'East' } },
    { start_ms: 1000, dur_ms: 200, kind: { tag: 'Step', dir: 'West' } },
  ];
  for (const arm of ARM_LIST) {
    for (const prev of prevs) {
      const end = prev.start_ms + prev.dur_ms;
      for (const input of ['Step', 'Face']) {
        for (const late of [-100, 30, 120]) {
          const got = walkerModule.heldSlotStart({
            arm,
            prev,
            input,
            kind: STEP_EAST,
            nowMs: end + late,
          });
          assert.equal(
            got,
            Math.max(end, end + late),
            `${arm} ${prev.kind.tag} ${input} L = ${late}`,
          );
        }
      }
    }
  }
});

test('with no previous slot a move starts now [wr261204-z1d.1]', () => {
  for (const arm of ARM_LIST) {
    for (const input of ['Step', 'Face']) {
      const got = walkerModule.heldSlotStart({
        arm,
        prev: null,
        input,
        kind: STEP_EAST,
        nowMs: 4321,
      });
      assert.equal(got, 4321, `${arm} ${input}`);
    }
  }
});

// createHonestSender, driven by hand: key changes at their times, frames on the rate's grid.

/** The key the crowd's key traces press for East (the trace's own key name). */
async function eastKey() {
  const { keyTrace } = await import('./crowd.mjs');
  const { protocolWalk } = await import('./patterns.mjs');
  const walk = protocolWalk({ start: { x: 3, y: 7 }, legs: [{ dir: 'East', steps: 2 }] }, { k: 0 });
  return keyTrace(walk)[0].key;
}

/**
 * Runs `sender` from `t0` to `until`: `keys` ({ at_ms, key, down }) and `settles` ({ at, seq })
 * at their times, before a frame at the same time; a frame at t0 + n·1000/rate_hz unless
 * `skip(t)`. With `settleAll` every turn and step is settled as it is sent.
 */
function drive(
  sender,
  { t0 = 0, rate_hz, keys = [], settles = [], until, skip = () => false, settleAll = true },
) {
  const sends = [];
  const take = (list) => {
    assert.ok(Array.isArray(list), 'a sender call returns a list of sends');
    for (const s of list) {
      sends.push(s);
      if (settleAll && s.kind !== 'release') sender.settled(s.seq);
    }
  };
  const events = [
    ...keys.map((k) => ({ at: k.at_ms, run: () => take(sender.key(k.at_ms, k.key, k.down)) })),
    ...settles.map((s) => ({ at: s.at, run: () => sender.settled(s.seq) })),
  ].sort((a, b) => a.at - b.at);
  let i = 0;
  for (let n = 0; ; n += 1) {
    const t = t0 + (n * 1000) / rate_hz;
    if (t > until) break;
    while (i < events.length && events[i].at <= t) {
      events[i].run();
      i += 1;
    }
    if (!skip(t)) take(sender.frame(t));
  }
  return sends;
}

const stepsOf = (sends) => sends.filter((s) => s.kind === 'step');
const nearMs = (actual, want, label) =>
  assert.ok(Math.abs(actual - want) < 1e-6, `${label}: ${actual}, want ${want}`);
const onGrid = (at, t0, rate_hz) => {
  const n = ((at - t0) * rate_hz) / 1000;
  return Math.abs(n - Math.round(n)) < 1e-6;
};

test('a key held 100 ms sends its press and a release, and no Step [wr261204-z1d.1]', async () => {
  const key = await eastKey();
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({ arm, rate_hz: 60, t0: 0, facing: 'East' });
    const sends = drive(sender, {
      rate_hz: 60,
      keys: [
        { at_ms: 0, key, down: true },
        { at_ms: 100, key, down: false },
      ],
      until: 1000,
    });
    assert.deepEqual(stepsOf(sends), [], arm);
    const turns = sends.filter((s) => s.kind === 'turn');
    assert.equal(turns.length, 1, arm);
    assert.equal(turns[0].at_ms, 0, arm);
    assert.equal(turns[0].dir, 'East', arm);
    const releases = sends.filter((s) => s.kind === 'release');
    assert.equal(releases.length, 1, arm);
    assert.equal(releases[0].at_ms, 100, arm);
  }
});

test('no Step goes before the key has been held 150 ms, though the turn ended at 50 ms [wr261204-z1d.1]', async () => {
  const key = await eastKey();
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({
      arm,
      rate_hz: 60,
      t0: 0,
      facing: 'West',
      turnMs: 50,
    });
    const sends = drive(sender, { rate_hz: 60, keys: [{ at_ms: 0, key, down: true }], until: 400 });
    const steps = stepsOf(sends);
    assert.ok(steps.length >= 1, `${arm}: a held key steps`);
    // Frame 9 is the first at or after 150 ms of hold (>= HOLD_COMMIT_MS, heldKeys.ts:109).
    nearMs(steps[0].at_ms, 150, `${arm} first step`);
    assert.equal(steps[0].dir, 'East', arm);
  }
});

test('held Steps go on the first 60 Hz frame at or after the chain end, on the frame grid [wr261204-z1d.1]', async () => {
  const key = await eastKey();
  const t0 = 1000;
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({ arm, rate_hz: 60, t0, facing: 'East' });
    // Pressed between frames: the press steps the walker from t0 + 5 to t0 + 205.
    const sends = drive(sender, {
      t0,
      rate_hz: 60,
      keys: [
        { at_ms: t0 + 5, key, down: true },
        { at_ms: t0 + 1300, key, down: false },
      ],
      until: t0 + 1500,
    });
    const steps = stepsOf(sends);
    assert.equal(steps.length, 6, `${arm}: ${steps.map((s) => s.at_ms)}`);
    for (const s of steps) assert.ok(onGrid(s.at_ms, t0, 60), `${arm}: ${s.at_ms} on the grid`);
    nearMs(steps[0].at_ms, t0 + 13 * (1000 / 60), `${arm} first step`);
  }
});

test('held Steps go on the first 30 Hz frame at or after the chain end, on the frame grid [wr261204-z1d.1]', async () => {
  const key = await eastKey();
  const t0 = 1000;
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({ arm, rate_hz: 30, t0, facing: 'East' });
    const sends = drive(sender, {
      t0,
      rate_hz: 30,
      keys: [
        { at_ms: t0 + 5, key, down: true },
        { at_ms: t0 + 1300, key, down: false },
      ],
      until: t0 + 1500,
    });
    const steps = stepsOf(sends);
    assert.equal(steps.length, 6, `${arm}: ${steps.map((s) => s.at_ms)}`);
    for (const s of steps) assert.ok(onGrid(s.at_ms, t0, 30), `${arm}: ${s.at_ms} on the grid`);
    nearMs(steps[0].at_ms, t0 + 7 * (1000 / 30), `${arm} first step`);
  }
});

test('the unanswered caps hold a third step until a step is settled, not the press alone [wr261204-z1d.1]', async () => {
  const key = await eastKey();
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({ arm, rate_hz: 60, t0: 0, facing: 'East' });
    const sends = drive(sender, {
      rate_hz: 60,
      keys: [{ at_ms: 0, key, down: true }],
      settles: [
        { at: 650, seq: 1 },
        { at: 710, seq: 2 },
      ],
      until: 1000,
      settleAll: false,
    });
    const times = stepsOf(sends).map((s) => s.at_ms);
    assert.equal(times.length, 3, `${arm}: ${times}`);
    nearMs(times[0], 200, `${arm} step 1`);
    nearMs(times[1], 400, `${arm} step 2`);
    // The first frame after the step of seq 2 settles at 710 ms: frame 43.
    nearMs(times[2], 43 * (1000 / 60), `${arm} step 3`);
  }
});

test("a sender's turn and step seqs increase strictly from 1 [wr261204-z1d.1]", async () => {
  const key = await eastKey();
  for (const arm of ARM_LIST) {
    const sender = walkerModule.createHonestSender({ arm, rate_hz: 60, t0: 0, facing: 'West' });
    const sends = drive(sender, {
      rate_hz: 60,
      keys: [
        { at_ms: 0, key, down: true },
        { at_ms: 1100, key, down: false },
      ],
      until: 1300,
    });
    const seqs = sends.filter((s) => s.kind !== 'release').map((s) => s.seq);
    assert.ok(seqs.length >= 4, `${arm}: ${seqs}`);
    assert.equal(seqs[0], 1, arm);
    for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], `${arm}: ${seqs}`);
  }
});

/** One held East walk at 60 Hz from facing East, frames from 190 to 310 ms skipped when `stall`. */
async function stallRun(arm, stall) {
  const key = await eastKey();
  const sender = walkerModule.createHonestSender({ arm, rate_hz: 60, t0: 0, facing: 'East' });
  return drive(sender, {
    rate_hz: 60,
    keys: [
      { at_ms: 0, key, down: true },
      { at_ms: 1500, key, down: false },
    ],
    until: 1700,
    skip: (t) => stall && t > 190 && t < 310,
  });
}

test('with no frame stall W1 and W2 send the same steps at the same times [wr261204-z1d.1]', async () => {
  const w1 = await stallRun('W1', false);
  const w2 = await stallRun('W2', false);
  assert.ok(stepsOf(w2).length >= 5);
  assert.deepEqual(w1, w2);
  assert.deepEqual(await stallRun('O', false), w2);
});

test('after a 120 ms frame stall W2 and O date the late step back 50 ms and W1 does not [wr261204-z1d.1]', async () => {
  const w1 = stepsOf(await stallRun('W1', true));
  const w2 = stepsOf(await stallRun('W2', true));
  const o = stepsOf(await stallRun('O', true));
  // The step that waited out the stall goes on frame 19 in every arm.
  for (const steps of [w1, w2, o]) nearMs(steps[0].at_ms, 19 * (1000 / 60), 'the late step');
  // Its slot ends at 516.7 ms in W1 (next_slot: now) and 466.7 ms in W2 (next_held_slot: now − 50).
  const gap = w1[1].at_ms - w2[1].at_ms;
  assert.ok(gap > 30 && gap < 70, `W1 ${w1[1].at_ms}, W2 ${w2[1].at_ms}`);
  assert.deepEqual(o, w2);
});

test("a late step's send carries the slide end it waited for, its own gap [wr261204-z1d.1]", async () => {
  const { ownSendGaps } = await import('./crowd.mjs');
  for (const arm of ARM_LIST) {
    const steps = stepsOf(await stallRun(arm, true));
    assert.equal(steps[0].slide_end_ms, 200, arm);
    const big = ownSendGaps(steps).filter((g) => g >= 50);
    assert.equal(big.length, 1, `${arm}: ${big}`);
    nearMs(big[0], 19 * (1000 / 60) - 200, arm);
  }
});

// hostileSchedule

test('the hostile schedule is a Step every 20 ms, seq 1, 2, 3, …, alternating East and West [wr261204-z1d.1]', () => {
  const got = walkerModule.hostileSchedule({ t0: 1000, durationMs: 110 });
  assert.deepEqual(
    got.map((s) => s.at_ms),
    [1000, 1020, 1040, 1060, 1080, 1100],
  );
  assert.deepEqual(
    got.map((s) => s.seq),
    [1, 2, 3, 4, 5, 6],
  );
  for (const s of got) assert.equal(s.input, 'Step');
  for (const s of got) assert.ok(['East', 'West'].includes(s.dir), s.dir);
  for (let i = 1; i < got.length; i += 1) assert.notEqual(got[i].dir, got[i - 1].dir);
});

test('the hostile schedule takes its gap from the caller [wr261204-z1d.1]', () => {
  const got = walkerModule.hostileSchedule({ t0: 0, durationMs: 130, gapMs: 50 });
  assert.deepEqual(
    got.map((s) => s.at_ms),
    [0, 50, 100],
  );
  assert.deepEqual(
    got.map((s) => s.seq),
    [1, 2, 3],
  );
});

// startScriptedWalker in honest and hostile mode

/** An honest walker's options: a two-step walk East and its own key trace. */
async function honestOptions(port) {
  const { keyTrace } = await import('./crowd.mjs');
  const { protocolWalk } = await import('./patterns.mjs');
  const path = protocolWalk({ start: { x: 3, y: 7 }, legs: [{ dir: 'East', steps: 2 }] }, { k: 0 });
  return { ...validOptions(port), mode: 'honest', path, keys: keyTrace(path) };
}

test('startScriptedWalker refuses an honest walker with no keys, bad keys or a rate other than 60 or 30, and a hostile one with no duration, before it connects [wr261204-z1d.1]', async () => {
  const server = await countingServer();
  try {
    const { port } = server.address();
    const honest = await honestOptions(port);
    const press = honest.keys[0];
    const release = { ...press, down: false };
    const refused = [
      ['honest with no keys', { ...honest, keys: undefined }],
      ['honest with no key changes', { ...honest, keys: [] }],
      ['honest at 50 Hz', { ...honest, rate_hz: 50 }],
      ['honest at 120 Hz', { ...honest, rate_hz: 120 }],
      ['honest with no rate', { ...honest, rate_hz: undefined }],
      [
        'keys out of time order',
        {
          ...honest,
          keys: [
            { ...press, at_ms: 0 },
            { ...release, at_ms: 400 },
            { ...press, at_ms: 200 },
            { ...release, at_ms: 500 },
          ],
        },
      ],
      [
        'keys starting with a keyup',
        {
          ...honest,
          keys: [
            { ...release, at_ms: 0 },
            { ...press, at_ms: 10 },
            { ...release, at_ms: 400 },
          ],
        },
      ],
      [
        'keys starting with a keydown at 5 ms',
        {
          ...honest,
          keys: [
            { ...press, at_ms: 5 },
            { ...release, at_ms: 400 },
          ],
        },
      ],
      ['hostile with no duration', { ...validOptions(port), mode: 'hostile' }],
    ];
    for (const [label, options] of refused) {
      const outcome = await settleWithin(() => startScriptedWalker(options), 15_000);
      assert.equal(outcome.status, 'rejected', label);
      await flush();
      assert.equal(server.connections, 0, label);
    }
  } finally {
    server.close();
  }
});

test('startScriptedWalker connects an honest walker at 60 and 30 Hz and a hostile one with a duration [wr261204-z1d.1]', {
  timeout: 90_000,
}, async () => {
  const cases = [
    ['honest 60 Hz', (_port, honest) => honest],
    ['honest 30 Hz', (_port, honest) => ({ ...honest, rate_hz: 30 })],
    ['hostile', (port) => ({ ...validOptions(port), mode: 'hostile', durationMs: 2_000 })],
  ];
  for (const [label, make] of cases) {
    const server = await countingServer();
    try {
      const port = server.address().port;
      const options = make(port, await honestOptions(port));
      let started;
      try {
        started = Promise.resolve(startScriptedWalker(options));
      } catch (error) {
        assert.fail(`${label} refused: ${error.message}`);
      }
      started.then(
        (handle) => Promise.resolve(handle?.stop?.()).catch(() => {}),
        () => {},
      );
      const deadline = Date.now() + 15_000;
      while (server.connections === 0 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 20));
      }
      assert.ok(server.connections >= 1, `${label} connects`);
    } finally {
      server.close();
    }
  }
});

// ---------- the crowd's walkers over fake bindings: flood(), stop() and the release ----------

const DIR_TAGS = { North: 0, South: 1, East: 2, West: 3 };
const INPUT_TAGS = { Step: INPUT_STEP, Face: INPUT_FACE };
const DELTA = { North: [0, -1], South: [0, 1], East: [1, 0], West: [-1, 0] };

/** A client frame of one enqueue_move call of input Step or Face. */
const enqueueFrame = (requestId, input, dir, seq) =>
  new Uint8Array([
    CALL_REDUCER,
    ...u32(requestId),
    0,
    ...bsatnString('enqueue_move'),
    ...byteArray([INPUT_TAGS[input], DIR_TAGS[dir], ...u64(seq)]),
  ]);
/** A client frame of one release_move call. */
const releaseFrame = (requestId) =>
  new Uint8Array([
    CALL_REDUCER,
    ...u32(requestId),
    0,
    ...bsatnString('release_move'),
    ...byteArray([]),
  ]);

/**
 * A fake world whose walker stands at rest on (3, 7) in zone 1 facing East. Each move call is
 * logged in `world.calls`, sent through the walker's socket as the SDK sends it and applied at
 * once (a Step moves it a tile, a Face turns it); its promise is `answer(call, world)`. With
 * `holdClearMs` the row has a `held` flag: true once a move is enqueued, false `holdClearMs` after
 * the release is sent, never when `holdClearMs` is null.
 */
function walkingWorld(t, { answer = () => Promise.resolve(), holdClearMs } = {}) {
  const me = {
    entityId: ENTITY,
    zoneId: 1,
    tileX: 3,
    tileY: 7,
    facing: 'East',
    action: { tag: 'Idle' },
    ackedSeq: 0n,
    encounterHint: null,
  };
  const holds = holdClearMs !== undefined;
  if (holds) me.held = false;
  let requestId = 0;
  const world = fakeWorld(t, ({ applied }) => applied(), {
    characters: [me],
    reducers: (w) => ({
      enqueueMove: ({ input, seq }) => {
        requestId += 1;
        const call = {
          reducer: 'enqueue_move',
          requestId,
          input: input.tag,
          dir: input.value.tag,
          seq,
        };
        w.calls.push(call);
        w.linked.send(enqueueFrame(requestId, call.input, call.dir, seq));
        if (call.input === 'Step') {
          me.tileX += DELTA[call.dir][0];
          me.tileY += DELTA[call.dir][1];
        }
        me.facing = call.dir;
        me.ackedSeq = seq;
        if (holds) me.held = true;
        return answer(call, w);
      },
      releaseMove: () => {
        requestId += 1;
        const call = { reducer: 'release_move', requestId };
        w.calls.push(call);
        w.linked.send(releaseFrame(requestId));
        if (holds && holdClearMs !== null) {
          setTimeout(() => {
            me.held = false;
          }, holdClearMs);
        }
        return answer(call, w);
      },
    }),
  });
  return { world, me };
}

const FLOOD_MS = 40;
const floodSends = () => walkerModule.hostileSchedule({ t0: 0, durationMs: FLOOD_MS }).length;
const hostileFakeOptions = () => ({ ...fakeOptions(), mode: 'hostile', durationMs: FLOOD_MS });
const honestFakeOptions = async () => ({
  ...(await honestOptions(1)),
  arm: { name: 'O', clientDir: fakeBindingsDir() },
});
const sendTimes = (sends) => sends.map(({ at_ms, kind }) => ({ at_ms, kind }));

test("flood() resolves after its sends' answers, every late refusal counted [wr261204-z1d.1]", {
  timeout: 30_000,
}, async (t) => {
  // Each send is refused 300 ms after it goes, after the flood's last send.
  const late = (call, w) =>
    new Promise((_, reject) => {
      setTimeout(() => {
        w.socket.onmessage({ data: refusalFrame(call.requestId, 'refused late').buffer });
        reject(new Error('refused late'));
      }, 300);
    });
  walkingWorld(t, { answer: late });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const rec = await handle.flood();
    assert.equal(rec.sends.filter((s) => s.kind === 'step').length, floodSends());
    assert.deepEqual(rec.refusals, { 'refused late': floodSends() });
  } finally {
    await handle.stop();
  }
});

test("stop() after a flood resolves the flood's sends, not the ones before it [wr261204-z1d.1]", {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t);
  const handle = await startScriptedWalker(hostileFakeOptions());
  await handle.face('North');
  const rec = await handle.flood();
  const got = await handle.stop();
  assert.equal(rec.sends.length, floodSends());
  assert.deepEqual(got.sends, sendTimes(rec.sends));
});

test("stop() after an honest walk resolves the walk's sends, not the ones before it [wr261204-z1d.1]", {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t);
  const handle = await startScriptedWalker(await honestFakeOptions());
  await handle.face('North');
  const rec = await handle.walk();
  const got = await handle.stop();
  assert.ok(stepsOf(rec.sends).length >= 1, JSON.stringify(rec.sends));
  assert.deepEqual(got.sends, sendTimes(rec.sends));
});

/** Asserts the last call is a release sent after the last enqueue_move, which is `last`. */
function endsWithRelease(calls, last) {
  const names = calls.map((c) => c.reducer);
  assert.equal(names.at(-1), 'release_move', names.join(', '));
  const enqueued = names.lastIndexOf('enqueue_move');
  assert.ok(enqueued >= 0 && enqueued < names.length - 1, names.join(', '));
  assert.equal(calls[enqueued].input, last.input);
  assert.equal(calls[enqueued].dir, last.dir);
}

test('face() sends a release after the turn, so no hold is in force after it [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  const { world } = walkingWorld(t);
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    assert.equal(await handle.face('North'), 1);
    endsWithRelease(world.calls, { input: 'Face', dir: 'North' });
  } finally {
    await handle.stop();
  }
});

test('goTo() sends a release after its last step, so no hold is in force after it [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  const { world } = walkingWorld(t);
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    assert.ok((await handle.goTo(1, { x: 4, y: 7 })) >= 1);
    assert.deepEqual(handle.at(), { zoneId: 1, x: 4, y: 7 });
    endsWithRelease(world.calls, { input: 'Step', dir: 'East' });
  } finally {
    await handle.stop();
  }
});

/** walker.mjs's SETTLE_MS (not exported): the bound on a settle wait, the release's included. */
const SETTLE_MS = 5_000;
/** How long after the release the fake server stops holding a direction. */
const HOLD_CLEAR_MS = 300;

/** Times `fn()`: its outcome (settleWithin's) and the ms it took. */
async function timed(fn, ms) {
  const started = performance.now();
  const outcome = await settleWithin(fn, ms);
  return { outcome, elapsed: performance.now() - started };
}

test('goTo() resolves only once the server holds no direction after its release [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  const { me } = walkingWorld(t, { holdClearMs: HOLD_CLEAR_MS });
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    const { outcome, elapsed } = await timed(() => handle.goTo(1, { x: 4, y: 7 }), SETTLE_MS * 2);
    assert.equal(outcome.status, 'resolved', String(outcome.error));
    assert.equal(me.held, false);
    assert.ok(elapsed >= HOLD_CLEAR_MS - 5, `resolved after ${elapsed} ms`);
  } finally {
    await handle.stop();
  }
});

test('face() resolves only once the server holds no direction after its release [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  const { me } = walkingWorld(t, { holdClearMs: HOLD_CLEAR_MS });
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    const { outcome, elapsed } = await timed(() => handle.face('North'), SETTLE_MS * 2);
    assert.equal(outcome.status, 'resolved', String(outcome.error));
    assert.equal(outcome.value, 1);
    assert.equal(me.held, false);
    assert.ok(elapsed >= HOLD_CLEAR_MS - 5, `resolved after ${elapsed} ms`);
  } finally {
    await handle.stop();
  }
});

test('goTo() throws "the walker waited for a release" once SETTLE_MS passes with a direction still held [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t, { holdClearMs: null });
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    const { outcome, elapsed } = await timed(() => handle.goTo(1, { x: 4, y: 7 }), SETTLE_MS * 3);
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.error.message, 'the walker waited for a release');
    assert.ok(elapsed >= SETTLE_MS, `rejected after ${elapsed} ms`);
  } finally {
    await handle.stop();
  }
});

test('face() throws "the walker waited for a release" once SETTLE_MS passes with a direction still held [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t, { holdClearMs: null });
  const handle = await startScriptedWalker(await honestFakeOptions());
  try {
    const { outcome, elapsed } = await timed(() => handle.face('North'), SETTLE_MS * 3);
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.error.message, 'the walker waited for a release');
    assert.ok(elapsed >= SETTLE_MS, `rejected after ${elapsed} ms`);
  } finally {
    await handle.stop();
  }
});

/** How long after a flood send the fake server's refusal frame arrives. */
const REFUSE_AFTER_MS = 300;
/** An answer that never settles its promise; its refusal arrives as a frame, unless `skip(call)`. */
const heardOnly =
  (skip = () => false) =>
  (call, w) => {
    if (!skip(call)) {
      setTimeout(() => {
        w.socket.onmessage({ data: refusalFrame(call.requestId, 'refused unsettled').buffer });
      }, REFUSE_AFTER_MS);
    }
    return new Promise(() => {});
  };

test("flood() resolves soon after its last refusal frame though no call's promise settles, every refusal counted [wr261204-z1d.1]", {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t, { answer: heardOnly() });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const { outcome, elapsed } = await timed(() => handle.flood(), SETTLE_MS * 2);
    assert.equal(outcome.status, 'resolved', String(outcome.error));
    // The last send goes at FLOOD_MS and its refusal REFUSE_AFTER_MS later; the bound is
    // SETTLE_MS / 2 on a direct link.
    assert.ok(elapsed >= FLOOD_MS + REFUSE_AFTER_MS - 5, `resolved after ${elapsed} ms`);
    assert.ok(elapsed < FLOOD_MS + REFUSE_AFTER_MS + 1_000, `resolved after ${elapsed} ms`);
    assert.deepEqual(outcome.value.refusals, { 'refused unsettled': floodSends() });
  } finally {
    await handle.stop();
  }
});

test('a flood whose every send is answered in the frames records unanswered_n 0 [wr261204-z1d.1]', {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t, { answer: heardOnly() });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const rec = await handle.flood();
    assert.equal(rec.unanswered_n, 0);
  } finally {
    await handle.stop();
  }
});

test("a flood send with no result heard by the flood's end is counted in unanswered_n, not as a refusal [wr261204-z1d.1]", {
  timeout: 30_000,
}, async (t) => {
  // The flood's second send (seq 2) is never answered: flood() waits out its bound.
  walkingWorld(t, { answer: heardOnly((call) => call.seq === 2n) });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const rec = await handle.flood();
    assert.equal(rec.sends.filter((s) => s.kind === 'step').length, floodSends());
    assert.equal(rec.unanswered_n, 1);
    assert.deepEqual(rec.refusals, { 'refused unsettled': floodSends() - 1 });
  } finally {
    await handle.stop();
  }
});

/** An answer that never settles its promise; `frameOf(call)` arrives REFUSE_AFTER_MS later. */
const heardAs = (frameOf) => (call, w) => {
  setTimeout(() => {
    w.socket.onmessage({ data: frameOf(call).buffer });
  }, REFUSE_AFTER_MS);
  return new Promise(() => {});
};

test('a flood whose every send is refused records internal_n 0 [wr261204-z1.1]', {
  timeout: 30_000,
}, async (t) => {
  walkingWorld(t, { answer: heardOnly() });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const rec = await handle.flood();
    assert.equal(rec.internal_n, 0);
  } finally {
    await handle.stop();
  }
});

test('a flood send answered with an InternalError counts in internal_n, neither refused nor unanswered [wr261204-z1.1]', {
  timeout: 30_000,
}, async (t) => {
  // The flood's second send (seq 2) fails with an InternalError; every other send is refused.
  walkingWorld(t, {
    answer: heardAs((call) =>
      call.seq === 2n
        ? internalErrorFrame(call.requestId, 'refused unsettled')
        : refusalFrame(call.requestId, 'refused unsettled'),
    ),
  });
  const handle = await startScriptedWalker(hostileFakeOptions());
  try {
    const rec = await handle.flood();
    assert.equal(rec.sends.filter((s) => s.kind === 'step').length, floodSends());
    assert.equal(rec.internal_n, 1);
    assert.equal(rec.unanswered_n, 0);
    assert.deepEqual(rec.refusals, { 'refused unsettled': floodSends() - 1 });
  } finally {
    await handle.stop();
  }
});

// ---------- walk()'s key and frame loop on a fake clock ----------

const LOOP_T0 = 1000;

/**
 * runKeyFrames over a fake clock, driving an honest sender of `arm` at `rate_hz` from LOOP_T0
 * facing East, each send settled as it goes: a sleep of over 1 ms wakes `earlyMs` early, as a
 * timer can. Every sender call is logged with the clock when it was made.
 */
async function keyFrameRun({ keys, rate_hz = 60, earlyMs = 0, arm = 'O' }) {
  const clock = { t: LOOP_T0 };
  const real = walkerModule.createHonestSender({ arm, rate_hz, t0: LOOP_T0, facing: 'East' });
  const keyCalls = [];
  const frameCalls = [];
  const sender = {
    key(at, key, down) {
      keyCalls.push({ at, now: clock.t, key, down });
      return real.key(at, key, down);
    },
    frame(at) {
      frameCalls.push({ at, now: clock.t });
      return real.frame(at);
    },
    settled: (n) => real.settled(n),
  };
  const sends = [];
  const dispatch = (list) => {
    for (const s of list) {
      sends.push(s);
      if (s.kind !== 'release') real.settled(s.seq);
    }
  };
  const out = await walkerModule.runKeyFrames({
    keys,
    t0: LOOP_T0,
    rate_hz,
    sender,
    dispatch,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms > 1 ? ms - earlyMs : Math.max(0, ms);
    },
  });
  return { out, sends, keyCalls, frameCalls };
}

/** The honest-check record's O@60 key trace: a press that steps, a turn, a release. */
const LOOP_KEYS = [
  { at_ms: 0, key: 'East', down: true },
  { at_ms: 699.3, key: 'North', down: true },
  { at_ms: 699.3, key: 'East', down: false },
  { at_ms: 1265.5, key: 'North', down: false },
];

test("a held step goes on the first frame at or after the end of the slot a press began a frame's work after frame 0 [wr261204-z1d.2]", async () => {
  const key = await eastKey();
  // The press steps the walker from t0 + 1 to t0 + 201: frame 13 at 60 Hz, 7 at 30 Hz.
  for (const [rate_hz, frame] of [
    [60, 13],
    [30, 7],
  ]) {
    const { sends } = await keyFrameRun({
      rate_hz,
      keys: [
        { at_ms: 0, key, down: true },
        { at_ms: 1000, key, down: false },
      ],
    });
    const steps = stepsOf(sends);
    assert.ok(steps.length >= 1, `${rate_hz} Hz`);
    nearMs(steps[0].at_ms, LOOP_T0 + frame * (1000 / rate_hz), `${rate_hz} Hz first step`);
  }
});

test('a key change is never handled before it is due, though the timer wakes early [wr261204-z1d.2]', async () => {
  const { out, keyCalls } = await keyFrameRun({ keys: LOOP_KEYS, earlyMs: 0.4 });
  assert.equal(keyCalls.length, LOOP_KEYS.length);
  // Due a frame's work (walker.mjs: at least 1 ms) after its time from the first keydown.
  for (const [i, k] of LOOP_KEYS.entries()) {
    assert.equal(keyCalls[i].key, k.key);
    assert.equal(keyCalls[i].down, k.down);
    assert.ok(
      keyCalls[i].at >= LOOP_T0 + 1 + k.at_ms - 1e-9,
      `key change ${i} at ${keyCalls[i].at}, due ${LOOP_T0 + 1 + k.at_ms}`,
    );
  }
  assert.deepEqual(
    out.keys_at.map((k) => k.at),
    keyCalls.map((c) => c.at),
  );
});

test('a frame runs no earlier than its time on the grid, though the timer wakes early [wr261204-z1d.2]', async () => {
  for (const rate_hz of [60, 30]) {
    const period = 1000 / rate_hz;
    const { out, frameCalls } = await keyFrameRun({ keys: LOOP_KEYS, rate_hz, earlyMs: 0.4 });
    assert.ok(frameCalls.length > 0, `${rate_hz} Hz`);
    for (const [n, f] of frameCalls.entries()) {
      const due = LOOP_T0 + n * period;
      assert.ok(f.now >= due - 1e-9, `${rate_hz} Hz frame ${n} ran at ${f.now}, due ${due}`);
      assert.ok(f.at >= due - 1e-9, `${rate_hz} Hz frame ${n} dated ${f.at}, due ${due}`);
    }
    assert.equal(out.frame_late_ms.length, frameCalls.length, `${rate_hz} Hz`);
    for (const late of out.frame_late_ms) assert.ok(late >= -1e-9, `${rate_hz} Hz: ${late}`);
  }
});

// ---------- the honest sender's constants against their sources ----------

const source = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

/** A Rust `pub const NAME: i64 = …;` of world.rs, a number or another such constant. */
function rustConst(src, name) {
  const m = new RegExp(`pub const ${name}: i64 = ([A-Za-z0-9_]+);`).exec(src);
  assert.ok(m, `${name} in world.rs`);
  return /^[0-9_]+$/.test(m[1]) ? Number(m[1].replaceAll('_', '')) : rustConst(src, m[1]);
}
/** A TypeScript `const NAME = n;`, exported or not. */
function tsConst(src, name) {
  const m = new RegExp(`(?:export )?const ${name} = ([0-9_]+);`).exec(src);
  assert.ok(m, name);
  return Number(m[1].replaceAll('_', ''));
}

test("the honest sender's constants are game-core's and the client's as they are [wr261204-z1d.1]", () => {
  const c = walkerModule.HONEST_SENDER_CONSTANTS;
  assert.ok(c, 'walker.mjs exports HONEST_SENDER_CONSTANTS');
  const world = source('../../game-core/src/world.rs');
  for (const name of ['STEP_MS', 'TURN_MS', 'ALLOW_MS', 'LATE_STEP_SPAN_MS'])
    assert.equal(c[name], rustConst(world, name), name);
  const heldKeys = source('../../client/src/prediction/heldKeys.ts');
  assert.equal(c.HOLD_COMMIT_MS, tsConst(heldKeys, 'HOLD_COMMIT_MS'), 'HOLD_COMMIT_MS');
  const movement = source('../../client/src/shell/movement.ts');
  for (const name of ['UNSETTLED_STEP_CAP', 'UNSETTLED_INPUT_CAP', 'KEPT_PRESS_TTL_MS'])
    assert.equal(c[name], tsConst(movement, name), name);
});

// W1's build, db32b1a7, read from its tree: game-core/src/world.rs STEP_MS 200 (:14), TURN_MS
// 150 (:260), ALLOW_MS 50 (:264), no LATE_STEP_SPAN_MS (it dates no held step apart);
// client/src/prediction/heldKeys.ts HOLD_COMMIT_MS 150 (:36); client/src/shell/movement.ts
// UNSETTLED_STEP_CAP 2, UNSETTLED_INPUT_CAP 3 (:295-296), KEPT_PRESS_TTL_MS 2_000 (:304).
const W1_DB32B1A7 = Object.freeze({
  STEP_MS: 200,
  TURN_MS: 150,
  ALLOW_MS: 50,
  HOLD_COMMIT_MS: 150,
  UNSETTLED_STEP_CAP: 2,
  UNSETTLED_INPUT_CAP: 3,
  KEPT_PRESS_TTL_MS: 2_000,
});

test("W1's honest sender runs on db32b1a7's client constants [wr261204-z1d.1]", () => {
  const c = walkerModule.HONEST_SENDER_CONSTANTS;
  assert.ok(c, 'walker.mjs exports HONEST_SENDER_CONSTANTS');
  for (const [name, value] of Object.entries(W1_DB32B1A7)) assert.equal(c[name], value, name);
});
