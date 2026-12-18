// walker.mjs and ts-resolve.mjs: the scripted walker's burst times, its send kinds, the socket it
// hands the SDK (fake socket, fake lanes run by hand), the bindings loader and the start refusals.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolve } from './ts-resolve.mjs';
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
 * fake WebSocket under it. Restored when the test ends.
 */
function fakeWorld(t, subscribe) {
  const world = { disconnects: 0, linked: null, socket: null };
  const conn = {
    identity: { toHexString: () => 'aa' },
    db: {
      player: { iter: () => [{ identity: { toHexString: () => 'aa' }, entityId: ENTITY }] },
      character: { iter: () => [] },
    },
    reducers: { joinGame: async () => {}, enqueueMove: async () => {} },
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
    events: [ownMoveEvent(1, 1_120)],
    decode_errors: 0,
  });
});
