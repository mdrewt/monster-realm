// client/e2e/netProfiles.ts: routeThroughLink's optional downlink hook, driven with a fake page,
// fake socket sides and fake lanes whose sends the test delivers by hand.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routeThroughLink } from '../../client/e2e/netProfiles.ts';
import { createCellLink } from './links.mjs';

/** A lane that queues each sent function for the test to run. */
function fakeLane() {
  const queue = [];
  return {
    queue,
    send: (fn) => {
      queue.push(fn);
    },
    /** Runs the oldest queued delivery. */
    deliverNext: () => {
      const fn = queue.shift();
      assert.ok(fn, 'a queued delivery');
      fn();
    },
  };
}

/** A link with one fake lane pair. */
function fakeLink() {
  const up = fakeLane();
  const down = fakeLane();
  return { up, down, lanes: () => ({ up, down }) };
}

/** A fake Playwright page that records each routeWebSocket call. */
function fakeRoutePage() {
  const routes = [];
  return {
    routes,
    routeWebSocket: async (url, handler) => {
      routes.push({ url, handler });
    },
  };
}

/** A fake routed socket side: records sends and closes, and replays message and close events. */
function fakeSocketSide() {
  const messageFns = [];
  const closeFns = [];
  const side = {
    sent: [],
    closed: [],
    onMessage: (fn) => {
      messageFns.push(fn);
    },
    onClose: (fn) => {
      closeFns.push(fn);
    },
    send: (m) => {
      side.sent.push(m);
    },
    close: (opts) => {
      side.closed.push(opts);
    },
    emit: (m) => {
      for (const fn of messageFns) fn(m);
    },
    emitClose: (code, reason) => {
      for (const fn of closeFns) fn(code, reason);
    },
  };
  return side;
}

/** Opens one routed socket on `page`: the page side `ws` and the server side it connects to. */
async function openRouted(page) {
  const server = fakeSocketSide();
  const ws = fakeSocketSide();
  ws.connectToServer = () => server;
  await page.routes[0].handler(ws);
  return { ws, server };
}

const epochNow = () => performance.timeOrigin + performance.now();

test('onDownlink sees each server message as the down lane delivers it, before the page [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  const calls = [];
  const opened = {};
  await routeThroughLink(page, link, /.*/, {
    onDownlink: (message, atMs) => {
      calls.push({ message, atMs, pageHad: opened.ws.sent.length });
    },
  });
  Object.assign(opened, await openRouted(page));
  const { ws, server } = opened;
  const payload = Buffer.from([0, 4, 1, 2]);
  server.emit(payload);
  assert.equal(calls.length, 0);
  assert.equal(link.down.queue.length, 1);
  const before = epochNow();
  link.down.deliverNext();
  const after = epochNow();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, payload);
  assert.equal(calls[0].pageHad, 0);
  assert.ok(
    calls[0].atMs >= before && calls[0].atMs <= after,
    `${before} <= ${calls[0].atMs} <= ${after}`,
  );
  assert.deepEqual(ws.sent, [payload]);
});

test('onDownlink is called once per message, in delivery order [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, link, /.*/, { onDownlink: (m) => seen.push(m) });
  const { ws, server } = await openRouted(page);
  server.emit('a');
  server.emit('b');
  link.down.deliverNext();
  assert.deepEqual(seen, ['a']);
  link.down.deliverNext();
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual(ws.sent, ['a', 'b']);
});

test('onDownlink is not called for page-to-server messages [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, link, /.*/, { onDownlink: (m) => seen.push(m) });
  const { ws, server } = await openRouted(page);
  ws.emit('up-msg');
  link.up.deliverNext();
  assert.deepEqual(server.sent, ['up-msg']);
  assert.deepEqual(seen, []);
});

test('onDownlink is not called for a message delivered after the page closed [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, link, /.*/, { onDownlink: (m) => seen.push(m) });
  const { ws, server } = await openRouted(page);
  server.emit('kept');
  link.down.deliverNext();
  server.emit('dropped');
  ws.emitClose(1000, 'bye');
  link.down.deliverNext();
  assert.deepEqual(seen, ['kept']);
  assert.deepEqual(ws.sent, ['kept']);
});

test('onDownlink is not called for a message delivered after the server closed [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  const seen = [];
  await routeThroughLink(page, link, /.*/, { onDownlink: (m) => seen.push(m) });
  const { ws, server } = await openRouted(page);
  server.emit('dropped');
  server.emitClose(4000, 'gone');
  link.down.deliverNext();
  assert.deepEqual(seen, []);
  assert.deepEqual(ws.sent, []);
  assert.deepEqual(ws.closed, [{ code: 4000, reason: 'gone' }]);
});

test('with the hook the url still reaches routeWebSocket [wr261204-z1b.3]', async () => {
  const page = fakeRoutePage();
  await routeThroughLink(page, fakeLink(), 'ws://127.0.0.1:3000/v1/**', { onDownlink: () => {} });
  assert.equal(page.routes.length, 1);
  assert.equal(page.routes[0].url, 'ws://127.0.0.1:3000/v1/**');
});

test('without the fourth argument messages route both ways as before [wr261204-z1b.3]', async () => {
  const link = fakeLink();
  const page = fakeRoutePage();
  await routeThroughLink(page, link, /.*/);
  const { ws, server } = await openRouted(page);
  server.emit('down-msg');
  ws.emit('up-msg');
  link.down.deliverNext();
  link.up.deliverNext();
  assert.deepEqual(ws.sent, ['down-msg']);
  assert.deepEqual(server.sent, ['up-msg']);
});

// ---------- createCellLink: the crowd's hostile link, uplink-only lanes and per-walker seeds ----------

/** A hand-set performance clock for the test. */
function useClock(t) {
  const clock = { t: 10_000 };
  t.mock.method(performance, 'now', () => clock.t);
  return clock;
}

/** A cell link closed when the test ends, at walk `k`, with page `page`'s lanes. */
function cellLanes(t, name, opts, { k = 0, page = 'w0' } = {}) {
  const link = createCellLink(name, 'tuning', opts);
  t.after(() => link.close());
  link.startWalk(k);
  return link.lanes(page);
}

/** The delays of `n` messages sent on `lane` a second apart, so none waits behind another. */
function delays(clock, lane, n) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    clock.t += 1000;
    out.push(lane.send(() => {}) - clock.t);
  }
  return out;
}

const HOSTILE_PARTS = ['crowd:1', 60, 'h'];

test('h20-400 delays each uplink message by 20 to 400 ms, across the range [wr261204-z1d.1]', (t) => {
  const clock = useClock(t);
  const lanes = cellLanes(t, 'h20-400', { seedParts: HOSTILE_PARTS });
  const got = delays(clock, lanes.up, 300);
  for (const d of got) assert.ok(d >= 20 - 1e-9 && d <= 400 + 1e-9, `delay ${d}`);
  assert.ok(Math.min(...got) < 60, `shortest ${Math.min(...got)}`);
  assert.ok(Math.max(...got) > 360, `longest ${Math.max(...got)}`);
});

test('with uplinkOnly the down lane delivers at once and the up lane still delays [wr261204-z1d.1]', (t) => {
  const clock = useClock(t);
  for (const name of ['h20-400', 'u40-120']) {
    const lanes = cellLanes(t, name, { uplinkOnly: true, seedParts: HOSTILE_PARTS });
    let down = 0;
    lanes.down.send(() => {
      down += 1;
    });
    assert.equal(down, 1, `${name}: down delivered at once`);
    let up = 0;
    clock.t += 1000;
    const due = lanes.up.send(() => {
      up += 1;
    });
    assert.equal(up, 0, `${name}: up not delivered at once`);
    assert.ok(due - clock.t >= 20, `${name}: up delayed ${due - clock.t} ms`);
  }
});

test('different seedParts draw different delays on the same link and walk [wr261204-z1d.1]', (t) => {
  const clock = useClock(t);
  for (const name of ['h20-400', 'u40-120']) {
    const a = delays(
      clock,
      cellLanes(t, name, { seedParts: ['crowd:3', 60, 'w13'] }, { k: 3 }).up,
      20,
    );
    const b = delays(
      clock,
      cellLanes(t, name, { seedParts: ['crowd:3', 60, 'w14'] }, { k: 3 }).up,
      20,
    );
    assert.notDeepEqual(a, b, name);
  }
});

test('the same seedParts and walk draw the same delays [wr261204-z1d.1]', (t) => {
  const clock = useClock(t);
  for (const name of ['h20-400', 'u40-120']) {
    const parts = ['crowd:3', 30, 'w12'];
    const a = delays(clock, cellLanes(t, name, { seedParts: parts }, { k: 5 }).up, 20);
    const b = delays(clock, cellLanes(t, name, { seedParts: parts }, { k: 5 }).up, 20);
    assert.deepEqual(a, b, name);
  }
});
