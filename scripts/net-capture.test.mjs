// The link-trace capture client against the local echo server: HTTP sends on a fixed grid over a
// pre-warmed pool of kept-open connections, skips when none is free, times to the first byte and
// stops on a refusal; WebSocket mode times echoes at the rate; the CLI writes a canonical trace
// that names no endpoint, address or wall-clock time.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { buildTrace, capture, TOOL_VERSION } from './net-capture.mjs';
import { startEcho } from './net-echo.mjs';
import { parseTrace, serializeTrace, traceProblems } from './net-profiles.mjs';

const SCRIPT = join(import.meta.dirname, 'net-capture.mjs');
const PERIOD_MS = 100;
const GRID_TOLERANCE_MS = 25;
const OPTS = { timeout: 15000 };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Asserts every row was sent within the tolerance of its own tick, one row per tick. */
function assertOnGrid(rows, ticks) {
  const seen = new Set();
  for (const [sendMs] of rows) {
    const k = Math.round(sendMs / PERIOD_MS);
    assert.ok(k >= 0 && k < ticks, `send at ${sendMs} ms is outside ticks 0..${ticks - 1}`);
    assert.ok(
      Math.abs(sendMs - k * PERIOD_MS) <= GRID_TOLERANCE_MS,
      `send at ${sendMs} ms is off the ${PERIOD_MS} ms grid`,
    );
    assert.ok(!seen.has(k), `tick ${k} sent twice`);
    seen.add(k);
  }
}

/** Polls until the predicate holds or the deadline passes. */
async function waitFor(pred, deadlineMs = 5000) {
  const until = performance.now() + deadlineMs;
  while (!pred()) {
    if (performance.now() > until) throw new Error('waitFor: condition never held');
    await sleep(10);
  }
}

/** Runs the CLI asynchronously (the echo server shares this process's event loop). */
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args]);
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
    });
    child.stderr.on('data', (d) => {
      out += d;
    });
    child.on('close', (status) => resolve({ status, out }));
  });
}

test(
  'wr261204-y1.1: a pool of 4 at 10 Hz with a 150 ms hold sends every tick on the grid',
  OPTS,
  async (t) => {
    const echo = await startEcho({ holdMs: 150 });
    t.after(() => echo.close());
    const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 1000, pool: 4 });
    assert.equal(r.stopped, null);
    assert.equal(r.skipped, 0);
    assert.equal(r.rows.length + r.reconnects, 10);
    assertOnGrid(r.rows, 10);
  },
);

test('wr261204-y1.1: round trips are timed through the hold', OPTS, async (t) => {
  const echo = await startEcho({ holdMs: 150 });
  t.after(() => echo.close());
  const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 500, pool: 4 });
  assert.ok(r.rows.length > 0);
  for (const [, rttMs] of r.rows) {
    assert.ok(rttMs >= 145 && rttMs < 400, `rtt ${rttMs} ms does not reflect a 150 ms hold`);
  }
});

test('wr261204-y1.1: never more than one request in flight on a connection', OPTS, async (t) => {
  const echo = await startEcho({ holdMs: 150 });
  t.after(() => echo.close());
  await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 1000, pool: 4 });
  assert.equal(echo.stats.maxInFlightPerConnection, 1);
});

test('wr261204-y1.1: the pool keeps its 4 connections open across the run', OPTS, async (t) => {
  const echo = await startEcho({ holdMs: 150 });
  t.after(() => echo.close());
  const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 1000, pool: 4 });
  assert.ok(r.rows.length >= 8);
  assert.equal(echo.stats.connections, 4);
});

test('wr261204-y1.1: every pool connection is warmed before timing starts', OPTS, async (t) => {
  const echo = await startEcho({ holdMs: 150 });
  t.after(() => echo.close());
  const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 500, pool: 4 });
  const firstByConn = new Map();
  for (const { conn, atMs } of echo.stats.log) {
    if (!firstByConn.has(conn) || atMs < firstByConn.get(conn)) firstByConn.set(conn, atMs);
  }
  assert.equal(firstByConn.size, 4);
  for (const [conn, atMs] of firstByConn) {
    assert.ok(atMs < r.startedAtMs, `connection ${conn} first served at ${atMs}, after start`);
  }
});

test('wr261204-y1.1: a 600 ms hold skips ticks and never delays a send', OPTS, async (t) => {
  const echo = await startEcho({ holdMs: 600 });
  t.after(() => echo.close());
  const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 1500, pool: 4 });
  assert.equal(r.stopped, null);
  assert.ok(r.skipped > 0, 'no tick was skipped although every connection was busy');
  assert.ok(r.rows.length > 0);
  assert.equal(r.rows.length + r.skipped + r.reconnects, 15);
  assertOnGrid(r.rows, 15);
  assert.equal(echo.stats.maxInFlightPerConnection, 1);
});

test(
  'wr261204-y1.1: a round trip is timed to the first byte, not the whole body',
  OPTS,
  async (t) => {
    const echo = await startEcho({ holdMs: 0, bodyDelayMs: 200 });
    t.after(() => echo.close());
    const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 500, pool: 4 });
    assert.equal(r.stopped, null);
    assert.ok(r.rows.length > 0);
    for (const [, rttMs] of r.rows) {
      assert.ok(rttMs >= 0 && rttMs < 100, `rtt ${rttMs} ms includes the 200 ms body delay`);
    }
  },
);

for (const code of [403, 429, 503]) {
  test(`wr261204-y1.1: a ${code} mid-run stops the capture and its requests`, OPTS, async (t) => {
    const echo = await startEcho({ holdMs: 0 });
    t.after(() => echo.close());
    const t0 = performance.now();
    const running = capture({ url: echo.httpUrl, rateHz: 10, durationMs: 20000, pool: 4 });
    // 4 warm-ups plus 3 timed requests answered 200 before the refusal starts.
    await waitFor(() => echo.stats.requests >= 7);
    echo.setStatus(code);
    const r = await running;
    const elapsed = performance.now() - t0;
    assert.equal(r.stopped, `refused ${code}`);
    assert.ok(r.rows.length >= 1, 'the 200 answers before the refusal were not recorded');
    assert.ok(elapsed < 5000, `took ${elapsed} ms to stop on a ${code}`);
    await sleep(20);
    const after = echo.stats.requests;
    await sleep(300);
    assert.equal(echo.stats.requests, after, 'requests kept arriving after the stop');
  });
}

test('wr261204-y1.1: a closed port stops on connection failures with no rows', OPTS, async () => {
  const gone = await startEcho();
  const url = gone.httpUrl;
  await gone.close();
  const t0 = performance.now();
  const r = await capture({ url, rateHz: 10, durationMs: 10000, pool: 4, timeoutMs: 2000 });
  const elapsed = performance.now() - t0;
  assert.equal(r.stopped, 'connection failures');
  assert.deepEqual(r.rows, []);
  assert.ok(elapsed < 3000, `took ${elapsed} ms to give up on a closed port`);
});

test('wr261204-y1.2: WebSocket mode times an echo per tick at the rate', OPTS, async (t) => {
  const echo = await startEcho();
  t.after(() => echo.close());
  const r = await capture({ mode: 'ws', url: echo.wsUrl, rateHz: 10, durationMs: 1500 });
  assert.equal(r.stopped, null);
  assert.ok(r.rows.length >= 13 && r.rows.length <= 15, `${r.rows.length} rows for 15 ticks`);
  assertOnGrid(r.rows, 15);
  for (const [, rttMs] of r.rows) {
    assert.ok(rttMs >= 0 && rttMs < 100, `loopback echo rtt ${rttMs} ms`);
  }
  assert.ok(echo.stats.wsMessages >= r.rows.length);
});

for (const mode of ['http', 'ws']) {
  test(
    `wr261204-y1.2: the CLI in ${mode} mode writes a canonical trace of the flags`,
    OPTS,
    async (t) => {
      const echo = await startEcho();
      const dir = mkdtempSync(join(tmpdir(), 'net-capture-'));
      t.after(async () => {
        await echo.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const out = join(dir, 'trace.json');
      const url = mode === 'ws' ? echo.wsUrl : echo.httpUrl;
      const label = `loopback-${mode}`;
      const res = await runCli([
        '--url',
        url,
        '--out',
        out,
        '--label',
        label,
        '--network',
        'loopback',
        '--side',
        'wsl',
        '--time',
        'night',
        '--route',
        'local',
        '--load',
        'idle',
        '--mode',
        mode,
        '--rate',
        '10',
        '--duration-s',
        '1',
      ]);
      assert.equal(res.status, 0, res.out);
      const text = readFileSync(out, 'utf8');
      const trace = parseTrace(text);
      assert.deepEqual(traceProblems(trace), []);
      assert.equal(serializeTrace(trace), text);
      const h = trace.header;
      assert.equal(h.format, 1);
      assert.equal(h.direction, 'rtt');
      assert.equal(h.toolVersion, TOOL_VERSION);
      assert.equal(h.label, label);
      assert.equal(h.network, 'loopback');
      assert.equal(h.side, 'wsl');
      assert.equal(h.timeOfDay, 'night');
      assert.equal(h.route, 'local');
      assert.equal(h.linkLoad, 'idle');
      assert.equal(h.mode, mode);
      assert.equal(h.rateHz, 10);
      assert.equal(h.durationMs, 1000);
      assert.ok(trace.rows.length > 0);
    },
  );

  test(
    `wr261204-y1.2: the CLI's ${mode} trace names no endpoint, address or date`,
    OPTS,
    async (t) => {
      const echo = await startEcho();
      const dir = mkdtempSync(join(tmpdir(), 'net-capture-'));
      t.after(async () => {
        await echo.close();
        rmSync(dir, { recursive: true, force: true });
      });
      const out = join(dir, 'trace.json');
      const url = mode === 'ws' ? echo.wsUrl : echo.httpUrl;
      const res = await runCli([
        '--url',
        url,
        '--out',
        out,
        '--label',
        'privacy-check',
        '--network',
        'loopback',
        '--side',
        'wsl',
        '--time',
        'night',
        '--route',
        'local',
        '--load',
        'idle',
        '--mode',
        mode,
        '--rate',
        '10',
        '--duration-s',
        '1',
      ]);
      assert.equal(res.status, 0, res.out);
      const text = readFileSync(out, 'utf8');
      for (const needle of [url, '127.0.0.1', 'localhost', `:${echo.port}`, '://']) {
        assert.ok(!text.includes(needle), `trace contains ${needle}`);
      }
      assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/);
    },
  );
}

test('wr261204-y1.2: buildTrace makes a valid rtt trace with no url-like value', OPTS, () => {
  const result = {
    rows: [
      [0, 12.5],
      [100, 13.25],
    ],
    skipped: 1,
    reconnects: 0,
    stopped: null,
    startedAtMs: 4321.5,
    cpuBusyPct: 3,
  };
  const labels = {
    label: 'fake-run',
    network: 'loopback',
    side: 'wsl',
    timeOfDay: 'night',
    route: 'local',
    linkLoad: 'idle',
    mode: 'http',
    rateHz: 10,
    durationMs: 300,
  };
  const trace = buildTrace(result, labels);
  assert.deepEqual(traceProblems(trace), []);
  assert.equal(trace.header.direction, 'rtt');
  assert.deepEqual(trace.rows, result.rows);
  const json = JSON.stringify(trace);
  assert.ok(!json.includes('://'));
  assert.ok(!json.includes('127.0.0.1'));
});

// ---------- regressions ----------

test(
  'wr261204-y1.1: timed sends rotate over every pool connection, not only the first',
  OPTS,
  async (t) => {
    const echo = await startEcho({ holdMs: 0 });
    t.after(() => echo.close());
    const r = await capture({ url: echo.httpUrl, rateHz: 10, durationMs: 1000, pool: 4 });
    assert.equal(r.stopped, null);
    const timed = new Set(
      echo.stats.log.filter(({ atMs }) => atMs >= r.startedAtMs).map(({ conn }) => conn),
    );
    assert.equal(timed.size, 4, `timed requests used connections ${[...timed]}`);
  },
);

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * A raw TCP server: `upgrade` true answers the WebSocket handshake with a 101 and then destroys
 * the socket; false destroys every connection before any handshake. Counts connections.
 */
async function startBrokenWs(t, upgrade) {
  const sockets = new Set();
  const state = { connections: 0 };
  const server = createServer((sock) => {
    state.connections += 1;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    if (!upgrade) {
      sock.destroy();
      return;
    }
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      if (!buf.includes('\r\n\r\n')) return;
      const key = /sec-websocket-key:\s*(\S+)/i.exec(buf)?.[1] ?? '';
      const accept = createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');
      const head =
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`;
      sock.write(head, () => sock.destroy());
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(
    () =>
      new Promise((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
  );
  return { state, wsUrl: `ws://127.0.0.1:${server.address().port}/` };
}

test(
  'wr261204-y1.2: a WebSocket that drops after every handshake stops on connection failures',
  OPTS,
  async (t) => {
    const srv = await startBrokenWs(t, true);
    const r = await capture({ mode: 'ws', url: srv.wsUrl, rateHz: 10, durationMs: 5000 });
    assert.equal(r.stopped, 'connection failures');
    const atStop = srv.state.connections;
    assert.ok(atStop <= 4, `${atStop} connections before the stop`);
    await sleep(1500);
    assert.equal(srv.state.connections, atStop, 'connections kept opening after the stop');
  },
);

test(
  'wr261204-y1.2: a WebSocket refused before the handshake stops with no rows',
  OPTS,
  async (t) => {
    const srv = await startBrokenWs(t, false);
    const r = await capture({ mode: 'ws', url: srv.wsUrl, rateHz: 10, durationMs: 5000 });
    assert.equal(r.stopped, 'connection failures');
    assert.deepEqual(r.rows, []);
    const atStop = srv.state.connections;
    await sleep(1500);
    assert.equal(srv.state.connections, atStop, 'connections kept opening after the stop');
  },
);

/** The CLI flags of a valid loopback HTTP run, with `over` replacing or adding flags. */
function cliArgs(url, over = {}) {
  const flags = {
    url,
    label: 'loopback-http',
    network: 'loopback',
    side: 'wsl',
    time: 'night',
    route: 'local',
    load: 'idle',
    mode: 'http',
    rate: '10',
    'duration-s': '1',
    ...over,
  };
  return Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]);
}

test('wr261204-y1.2: the CLI refuses bad flags before any connection', OPTS, async (t) => {
  const echo = await startEcho();
  t.after(() => echo.close());
  const bad = [
    ['synthetic network', { network: 'synthetic' }],
    ['ws mode with an http URL', { mode: 'ws' }],
    ['a host name in the label', { label: 'api.example.com' }],
    ['an empty pool', { pool: '0' }],
  ];
  for (const [why, over] of bad) {
    const res = await runCli(cliArgs(echo.httpUrl, over));
    assert.equal(res.status, 2, `${why}: ${res.out}`);
  }
  assert.equal(echo.stats.connections, 0);
  const ok = await runCli(cliArgs(echo.httpUrl));
  assert.equal(ok.status, 0, ok.out);
  assert.ok(echo.stats.connections > 0);
});

test('wr261204-y1.2: the CLI exits 3 on a 429 and writes no trace', OPTS, async (t) => {
  const echo = await startEcho();
  const dir = mkdtempSync(join(tmpdir(), 'net-capture-'));
  t.after(async () => {
    await echo.close();
    rmSync(dir, { recursive: true, force: true });
  });
  echo.setStatus(429);
  const out = join(dir, 'trace.json');
  const res = await runCli([...cliArgs(echo.httpUrl), '--out', out]);
  assert.equal(res.status, 3, res.out);
  assert.equal(existsSync(out), false);
  assert.ok(echo.stats.requests > 0);
});
