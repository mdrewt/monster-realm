// The link-trace capture client: round trips to one endpoint at a set rate, timed on the
// monotonic clock, written as a round-trip trace (scripts/net-profiles.mjs) that never names the
// endpoint. Runbook: docs/net-capture.md. Plain Node 24, no dependencies.
//
// HTTP (the default) keeps a pool of kept-open connections, warms each before timing starts and
// sends one request per period on a fixed schedule, at most one in flight per connection; a send
// that finds no free connection is counted as skipped, never delayed. WebSocket mode sends small
// text messages to an echo endpoint. Either mode stops on a refusal (403, 429 or 503; any other
// non-2xx status; a 1008 or 1013 close) or on three connection failures in a row.
//
//   node scripts/net-capture.mjs --url <endpoint> [--out <file>] --label <l> --network <n>
//       --side <s> --time <t> --route <r> --load <l> [--mode http|ws] [--rate 10]
//       [--duration-s 300] [--pool 4] [--speed-idle N --speed-jitter N --speed-loaded N]
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { cpus } from 'node:os';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { FORMAT_VERSION, serializeTrace, traceProblems } from './net-profiles.mjs';

export const TOOL_VERSION = 1;

const FAILURES_TO_STOP = 3;
const round3 = (x) => Math.round(x * 1000) / 1000 + 0;

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

function busyPct(before, after) {
  const total = after.total - before.total;
  if (!(total > 0)) return 0;
  const pct = 100 * (1 - (after.idle - before.idle) / total);
  return Math.min(100, Math.max(0, Math.round(pct * 10) / 10));
}

/**
 * Captures round trips for `durationMs` at `rateHz`. Never rejects for network reasons: a stop
 * is reported in `stopped`, with the rows recorded until then.
 */
export async function capture({
  mode = 'http',
  url,
  rateHz = 10,
  durationMs,
  pool = 4,
  timeoutMs = 10_000,
  now = () => performance.now(),
}) {
  if (!(rateHz > 0 && rateHz <= 1000)) throw new Error('rateHz must be in (0, 1000]');
  if (!(durationMs > 0)) throw new Error('durationMs must be > 0');
  if (!Number.isInteger(pool) || pool < 1) throw new Error('pool must be a positive integer');
  if (!(timeoutMs > 0 && timeoutMs <= 600_000)) throw new Error('timeoutMs must be in (0, 600000]');
  const target = new URL(url);
  const want = mode === 'ws' ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (mode !== 'http' && mode !== 'ws') throw new Error('mode must be http or ws');
  if (!want.includes(target.protocol))
    throw new Error(`${mode} mode needs a ${want.join(' or ')} URL`);
  const cpu0 = cpuTimes();
  const session =
    mode === 'ws' ? wsSession(target, timeoutMs, now) : httpSession(target, pool, timeoutMs, now);
  const result = {
    rows: [],
    skipped: 0,
    reconnects: 0,
    stopped: null,
    startedAtMs: 0,
    cpuBusyPct: 0,
  };
  await session.warm(result);
  if (result.stopped === null) await run(session, result, rateHz, durationMs, now);
  await session.close();
  result.rows.sort((a, b) => a[0] - b[0]);
  result.cpuBusyPct = busyPct(cpu0, cpuTimes());
  return result;
}

/**
 * The fixed schedule: tick k at startedAtMs + k·period while it leaves half a period before the
 * end, so a send late by less than that still falls inside the trace.
 */
function run(session, result, rateHz, durationMs, now) {
  const period = 1000 / rateHz;
  result.startedAtMs = now();
  return new Promise((done) => {
    let k = 0;
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      session.onStop = null;
      session.drain().then(done);
    };
    session.onStop = finish;
    const tick = () => {
      if (result.stopped !== null) return;
      if (!session.send(result, durationMs)) result.skipped += 1;
      k += 1;
      if (k * period + period / 2 <= durationMs) {
        timer = setTimeout(tick, Math.max(0, result.startedAtMs + k * period - now()));
      } else finish();
    };
    tick();
  });
}

/** Records a timed round trip, or counts a send that left after the trace's end as skipped. */
function record(result, durationMs, sentAt, rttMs) {
  const t = round3(sentAt - result.startedAtMs);
  if (t >= durationMs) result.skipped += 1;
  else result.rows.push([t, round3(rttMs)]);
}

function stop(session, result, reason) {
  if (result.stopped !== null) return;
  result.stopped = reason;
  session.abort();
  session.onStop?.();
}

function httpSession(target, pool, timeoutMs, now) {
  const mod = target.protocol === 'https:' ? https : http;
  const members = Array.from({ length: pool }, () => ({
    agent: new mod.Agent({ keepAlive: true, maxSockets: 1 }),
    busy: false,
    socket: null,
  }));
  const inFlight = new Set();
  let failures = 0;
  let warmed = false;
  const session = {
    onStop: null,
    /** One GET on member `m`; resolves when its response has ended or it failed. */
    request(m, result, durationMs) {
      m.busy = true;
      let t0 = 0;
      let timed = false;
      const req = mod.request(target, {
        agent: m.agent,
        method: 'GET',
        headers: { 'cache-control': 'no-cache' },
      });
      const done = new Promise((resolve) => {
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          inFlight.delete(entry);
          m.busy = false;
          resolve();
        };
        const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
        req.on('socket', (s) => {
          const fresh = m.socket !== s;
          if (fresh && warmed) result.reconnects += 1;
          m.socket = s;
          timed = warmed && !fresh;
          t0 = now();
          req.end();
        });
        req.on('response', (res) => {
          const t1 = now();
          failures = 0;
          const code = res.statusCode;
          if (code === 403 || code === 429 || code === 503)
            stop(session, result, `refused ${code}`);
          else if (code < 200 || code > 299) stop(session, result, `status ${code}`);
          else if (timed) record(result, durationMs, t0, t1 - t0);
          res.on('end', settle);
          res.on('close', settle);
          res.on('error', settle);
          res.resume();
        });
        req.on('error', () => {
          m.socket = null;
          if (result.stopped === null) {
            failures += 1;
            if (failures >= FAILURES_TO_STOP) stop(session, result, 'connection failures');
          }
          settle();
        });
      });
      const entry = { req, done };
      inFlight.add(entry);
      return done;
    },
    async warm(result) {
      await Promise.all(members.map((m) => session.request(m, result, Number.POSITIVE_INFINITY)));
      warmed = true;
    },
    send(result, durationMs) {
      const m = members.find((x) => !x.busy);
      if (m === undefined) return false;
      session.request(m, result, durationMs);
      return true;
    },
    drain: () => Promise.all([...inFlight].map((e) => e.done)),
    abort() {
      for (const e of inFlight) e.req.destroy();
    },
    async close() {
      await session.drain();
      for (const m of members) m.agent.destroy();
    },
  };
  return session;
}

function wsSession(target, timeoutMs, now) {
  let ws = null;
  let open = false;
  let failures = 0;
  let closing = false;
  let seq = 0;
  let result = null;
  let durationMs = Number.POSITIVE_INFINITY;
  const pending = new Map();
  let emptied = null;
  const settleIfEmpty = () => {
    if (pending.size === 0 && emptied !== null) emptied();
  };
  const session = {
    onStop: null,
    connect() {
      return new Promise((resolve) => {
        const sock = new WebSocket(target);
        ws = sock;
        let wasOpen = false;
        sock.addEventListener('open', () => {
          wasOpen = true;
          open = true;
          failures = 0;
          resolve();
        });
        sock.addEventListener('message', (ev) => {
          const t1 = now();
          const sent = pending.get(String(ev.data));
          if (sent === undefined) return;
          pending.delete(String(ev.data));
          record(result, durationMs, sent, t1 - sent);
          settleIfEmpty();
        });
        sock.addEventListener('close', (ev) => {
          open = false;
          pending.clear();
          settleIfEmpty();
          resolve();
          if (closing || result.stopped !== null) return;
          if (ev.code === 1008 || ev.code === 1013) {
            stop(session, result, `refused ${ev.code}`);
            return;
          }
          if (wasOpen) result.reconnects += 1;
          else failures += 1;
          if (failures >= FAILURES_TO_STOP) stop(session, result, 'connection failures');
          else setTimeout(() => session.connect(), wasOpen ? 0 : 500);
        });
      });
    },
    async warm(r) {
      result = r;
      while (!open && result.stopped === null) await session.connect();
    },
    send(_result, d) {
      durationMs = d;
      if (!open) return false;
      seq += 1;
      pending.set(String(seq), now());
      ws.send(String(seq));
      return true;
    },
    drain() {
      if (pending.size === 0) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        emptied = () => {
          clearTimeout(timer);
          emptied = null;
          resolve();
        };
      });
    },
    abort() {
      closing = true;
      pending.clear();
      ws?.close();
    },
    close() {
      closing = true;
      if (ws === null || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        ws.addEventListener('close', () => {
          clearTimeout(timer);
          resolve();
        });
        ws.close(1000);
      });
    },
  };
  return session;
}

const LABEL_FIELDS = ['label', 'network', 'side', 'timeOfDay', 'route', 'mode', 'linkLoad'];
const SPEED_FIELDS = ['speedIdleMs', 'speedJitterMs', 'speedLoadedMs'];

/** The round-trip trace of a capture. It takes the labels only: no endpoint reaches it. */
export function buildTrace(result, labels) {
  const header = { format: FORMAT_VERSION };
  for (const k of LABEL_FIELDS) header[k] = labels[k];
  Object.assign(header, {
    direction: 'rtt',
    rateHz: labels.rateHz,
    durationMs: labels.durationMs,
    toolVersion: TOOL_VERSION,
    cpuBusyPct: result.cpuBusyPct,
    skipped: result.skipped,
    reconnects: result.reconnects,
  });
  for (const k of SPEED_FIELDS) if (labels[k] !== undefined) header[k] = labels[k];
  return { header, rows: result.rows };
}

// ---- CLI ----

const FLAGS = {
  url: 'url',
  out: 'out',
  label: 'label',
  network: 'network',
  side: 'side',
  time: 'timeOfDay',
  route: 'route',
  load: 'linkLoad',
  mode: 'mode',
  rate: 'rateHz',
  'duration-s': 'durationS',
  pool: 'pool',
  'speed-idle': 'speedIdleMs',
  'speed-jitter': 'speedJitterMs',
  'speed-loaded': 'speedLoadedMs',
};
const NUMERIC = new Set([
  'rateHz',
  'durationS',
  'pool',
  'speedIdleMs',
  'speedJitterMs',
  'speedLoadedMs',
]);
const NUMBER_RE = /^\d+(?:\.\d+)?$/;

function usage(message) {
  const err = new Error(message);
  err.usage = true;
  return err;
}

function parseArgs(argv) {
  const o = { mode: 'http', rateHz: 10, durationS: 300, pool: 4 };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    const key = flag?.startsWith('--') ? FLAGS[flag.slice(2)] : undefined;
    if (key === undefined) throw usage(`unknown argument ${flag}`);
    if (value === undefined) throw usage(`${flag} needs a value`);
    if (seen.has(key)) throw usage(`${flag} given twice`);
    seen.add(key);
    if (NUMERIC.has(key)) {
      if (!NUMBER_RE.test(value)) throw usage(`${flag} must be a number`);
      o[key] = Number(value);
    } else o[key] = value;
  }
  for (const k of ['url', ...LABEL_FIELDS]) {
    if (o[k] === undefined)
      throw usage(`--${Object.keys(FLAGS).find((f) => FLAGS[f] === k)} is required`);
  }
  o.durationMs = round3(o.durationS * 1000);
  return o;
}

/** Nearest-rank percentile of sorted values. */
const pct = (sorted, p) => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];

async function main(argv) {
  const o = parseArgs(argv);
  const dry = buildTrace({ rows: [[0, 0]], skipped: 0, reconnects: 0, cpuBusyPct: 0 }, o);
  const problems = traceProblems(dry);
  if (problems.length > 0)
    throw usage(`the labels would not make a valid trace:\n  ${problems.join('\n  ')}`);
  const result = await capture({
    mode: o.mode,
    url: o.url,
    rateHz: o.rateHz,
    durationMs: o.durationMs,
    pool: o.pool,
  });
  const rtts = result.rows.map(([, d]) => d).sort((a, b) => a - b);
  console.log(
    `rows ${rtts.length} skipped ${result.skipped} reconnects ${result.reconnects}` +
      (rtts.length > 0 ? ` min ${rtts[0]} p50 ${pct(rtts, 50)} p95 ${pct(rtts, 95)}` : ''),
  );
  if (result.stopped !== null) {
    console.error(`stopped: ${result.stopped}; no trace written`);
    return 3;
  }
  if (o.out !== undefined) writeFileSync(o.out, serializeTrace(buildTrace(result, o)));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`net-capture: ${err.message}`);
      process.exitCode = err.usage ? 2 : 1;
    },
  );
}
