// A local echo endpoint for the link-trace capture client (scripts/net-capture.mjs) and its
// tests: HTTP answers every request with `ok` after an optional hold (and an optional delay
// between the headers and the body), and WebSocket echoes small unfragmented text frames. Node
// has no WebSocket server built in, so the upgrade and the frames are hand-written to RFC 6455,
// for that subset only; anything else closes with 1003.
//
//   node scripts/net-echo.mjs [--host 127.0.0.1] [--port 8080] [--hold-ms 0]
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 65535;
const IDLE_MS = 60_000;
const LOG_CAP = 100_000;

/** Starts the echo server; resolves once it listens. */
export function startEcho({
  host = '127.0.0.1',
  port = 0,
  holdMs = 0,
  status = 200,
  bodyDelayMs = 0,
} = {}) {
  const stats = {
    connections: 0,
    requests: 0,
    maxInFlightPerConnection: 0,
    log: [],
    wsMessages: 0,
  };
  const state = { holdMs, status };
  const sockets = new Set();
  const timers = new Set();
  let nextConn = 0;

  const server = createServer((req, res) => {
    const sock = req.socket;
    stats.requests += 1;
    if (stats.log.length < LOG_CAP) stats.log.push({ conn: sock.echoId, atMs: performance.now() });
    sock.echoInFlight += 1;
    stats.maxInFlightPerConnection = Math.max(stats.maxInFlightPerConnection, sock.echoInFlight);
    req.resume();
    const later = (fn, ms) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
    };
    later(() => {
      if (res.destroyed) {
        sock.echoInFlight -= 1;
        return;
      }
      res.writeHead(state.status, {
        'content-type': 'text/plain',
        'content-length': '2',
        'cache-control': 'no-store',
      });
      res.flushHeaders();
      later(() => {
        sock.echoInFlight -= 1;
        if (!res.destroyed) res.end('ok');
      }, bodyDelayMs);
    }, state.holdMs);
  });
  server.keepAliveTimeout = 60_000;
  server.on('connection', (sock) => {
    stats.connections += 1;
    nextConn += 1;
    sock.echoId = nextConn;
    sock.echoInFlight = 0;
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  server.on('upgrade', (req, sock, head) => upgrade(req, sock, head, stats));

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const bound = server.address().port;
      const origin = `${host.includes(':') ? `[${host}]` : host}:${bound}`;
      resolve({
        port: bound,
        httpUrl: `http://${origin}/`,
        wsUrl: `ws://${origin}/`,
        stats,
        setStatus: (code) => {
          state.status = code;
        },
        setHoldMs: (ms) => {
          state.holdMs = ms;
        },
        close: () =>
          new Promise((done) => {
            for (const t of timers) clearTimeout(t);
            timers.clear();
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

function upgrade(req, sock, head, stats) {
  sock.on('error', () => sock.destroy());
  const key = req.headers['sec-websocket-key'];
  if (req.headers.upgrade?.toLowerCase() !== 'websocket' || typeof key !== 'string') {
    sock.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
    return;
  }
  const accept = createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n' +
      `sec-websocket-accept: ${accept}\r\n\r\n`,
  );
  sock.setNoDelay(true);
  let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let closed = false;
  const close = (code) => {
    if (closed) return;
    closed = true;
    const body = Buffer.alloc(2);
    body.writeUInt16BE(code);
    sock.end(frame(0x8, body));
  };
  const drain = () => {
    for (;;) {
      if (closed) return;
      const f = readFrame(buf);
      if (f === null) return;
      if (f === 'bad') {
        close(1003);
        return;
      }
      buf = buf.subarray(f.used);
      if (f.opcode === 0x1) {
        stats.wsMessages += 1;
        sock.write(frame(0x1, f.payload));
      } else if (f.opcode === 0x8) {
        close(1000);
        return;
      } else {
        close(1003);
        return;
      }
    }
  };
  sock.setTimeout(IDLE_MS, () => sock.destroy());
  sock.on('data', (chunk) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    drain();
    // What is left after the whole frames is one partial frame, never more than the largest.
    if (buf.length > MAX_FRAME + 8) close(1009);
  });
  drain();
}

/** One client frame from the front of `buf`: null when incomplete, 'bad' outside the subset. */
function readFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let at = 2;
  if (!fin || (buf[0] & 0x70) !== 0 || !masked || len === 127) return 'bad';
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    at = 4;
  }
  if (len > MAX_FRAME || (opcode >= 0x8 && len > 125)) return 'bad';
  if (buf.length < at + 4 + len) return null;
  const mask = buf.subarray(at, at + 4);
  const payload = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) payload[i] = buf[at + 4 + i] ^ mask[i % 4];
  return { opcode, payload, used: at + 4 + len };
}

/** An unmasked server frame. */
function frame(opcode, payload) {
  const head =
    payload.length < 126
      ? Buffer.from([0x80 | opcode, payload.length])
      : Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([head, payload]);
}

function main(argv) {
  const opt = { host: '127.0.0.1', port: 8080, holdMs: 0 };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === '--host') opt.host = value;
    else if (flag === '--port') opt.port = Number(value);
    else if (flag === '--hold-ms') opt.holdMs = Number(value);
    else throw new Error(`unknown flag ${flag}`);
  }
  if (!Number.isInteger(opt.port) || opt.port < 0 || opt.port > 65535) {
    throw new Error('--port must be an integer 0..65535');
  }
  if (!Number.isFinite(opt.holdMs) || opt.holdMs < 0) throw new Error('--hold-ms must be ≥ 0');
  return startEcho(opt).then((echo) => {
    console.log(`listening ${echo.port}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`net-echo: ${err.message}`);
    process.exit(1);
  });
}
