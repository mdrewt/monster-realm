#!/usr/bin/env node
// The CLI config a local run publishes with: an identity a loopback SpacetimeDB host issued
// itself, never the operator's cloud login. One config per host (keyed by host and port) under
// `${XDG_STATE_HOME:-$HOME/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml`, so every
// worktree publishing to one host owns its databases as one identity.
//
//   node scripts/local-host-login.mjs <server>
//     A loopback server: log in to it (keep a token it accepts, else mint one) and print the
//     config home, the value for XDG_CONFIG_HOME. Any other server: print nothing, exit 0, so the
//     caller stays on the operator's login. A failure: exit 1 with the reason on stderr.
//   node scripts/local-host-login.mjs --owner-refusal <db> <server> < publish-output
//     Print the "has another owner" message and exit 0 when the output holds the CLI's refusal of
//     a publish to a database another identity owns; else exit 1.
//
// Imports no sibling module: recipes run it from a copy of this file alone.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
// The CLI's `local` nickname: the server it names in a fresh config.
const LOCAL_ORIGIN = 'http://127.0.0.1:3000';
const LOCK_POLL_MS = 100;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 60_000;
const HTTP_TIMEOUT_MS = 10_000;
const TOKEN_LINE = /^spacetimedb_token\s*=\s*"([^"]*)"\s*$/m;
// The CLI's refusal of a publish (plain or `--delete-data`) by an identity that does not own the
// database.
const OWNER_REFUSAL = /is not authorized to perform action on database/;

function loopbackUrl(server) {
  if (server === 'local') return new URL(LOCAL_ORIGIN);
  if (!/^https?:\/\//i.test(server)) return null;
  let url;
  try {
    url = new URL(server);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  return LOOPBACK_HOSTS.has(url.hostname) ? url : null;
}

/** True for `local` and for an http(s) URL on 127.0.0.1, localhost or [::1] with no userinfo. */
export function isLoopbackServer(server) {
  return typeof server === 'string' && loopbackUrl(server) !== null;
}

function loopbackOrThrow(server) {
  const url = typeof server === 'string' ? loopbackUrl(server) : null;
  if (url === null) {
    throw new Error(
      `local-host-login: '${server}' is not a loopback server (local, or an http(s) URL on 127.0.0.1, localhost or [::1])`,
    );
  }
  return url;
}

/**
 * The per-host config home (a value for XDG_CONFIG_HOME). Every IPv4 loopback spelling of one
 * port shares the key `127.0.0.1_<port>`: one host has one identity.
 */
export function hostConfigHome(server, env = process.env) {
  const url = loopbackOrThrow(server);
  const port = url.port !== '' ? url.port : url.protocol === 'https:' ? '443' : '80';
  const host = url.hostname === '[::1]' ? '::1' : '127.0.0.1';
  const xdgState = env.XDG_STATE_HOME;
  const state =
    typeof xdgState === 'string' && isAbsolute(xdgState)
      ? xdgState
      : join(env.HOME || homedir(), '.local', 'state');
  return join(state, 'monster-realm', `${host}_${port}`);
}

/** The per-host CLI config file: `spacetime/cli.toml` under {@link hostConfigHome}. */
export function hostConfigPath(server, env = process.env) {
  return join(hostConfigHome(server, env), 'spacetime', 'cli.toml');
}

function heldToken(configPath) {
  if (!existsSync(configPath)) return null;
  const m = TOKEN_LINE.exec(readFileSync(configPath, 'utf8'));
  return m && m[1] !== '' ? m[1] : null;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH';
  }
}

// A lock file created exclusively, holding its owner's pid. One left by a dead process, or older
// than a minute, is removed.
async function acquireLock(lock) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let stale = false;
    try {
      const pid = Number.parseInt(readFileSync(lock, 'utf8'), 10);
      stale =
        (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) ||
        Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
    } catch {
      // Released meanwhile, or still being written: try again.
    }
    if (stale) {
      rmSync(lock, { force: true });
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error(`local-host-login: gave up after 60 s waiting for the lock ${lock}`);
    }
    await sleep(LOCK_POLL_MS);
  }
}

async function post(url, headers = {}) {
  return fetch(url, { method: 'POST', headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
}

// Whether the host still accepts `token`: 2xx yes, 401 no; any other answer is refused, as a
// re-mint on an unclear answer would leave the databases this identity owns unreachable.
async function tokenAccepted(origin, token) {
  const url = `${origin}/v1/identity/websocket-token`;
  let res;
  try {
    res = await post(url, { Authorization: `Bearer ${token}` });
  } catch (e) {
    throw new Error(
      `local-host-login: could not ask ${url} whether the held token is accepted: ${e.message}`,
    );
  }
  await res.body?.cancel();
  if (res.ok) return true;
  if (res.status === 401) return false;
  throw new Error(
    `local-host-login: ${url} answered HTTP ${res.status} about the held token; nothing was minted or replaced`,
  );
}

async function mintToken(origin) {
  const url = `${origin}/v1/identity`;
  let res;
  try {
    res = await post(url);
  } catch (e) {
    throw new Error(`local-host-login: could not reach ${url}: ${e.message}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`local-host-login: ${url} refused an identity: HTTP ${res.status}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  const token = body?.token;
  if (typeof token !== 'string' || token === '') {
    throw new Error(`local-host-login: ${url} issued no token`);
  }
  return token;
}

// Written whole or not at all: the CLI writes a `.part` file, which is renamed into place once it
// holds the token. The token is on the CLI's argv while it runs and in no message.
function storeToken(configPath, token) {
  const part = `${configPath}.part`;
  rmSync(part, { force: true });
  try {
    try {
      execFileSync('spacetime', ['--config-path', part, 'login', '--token', token], {
        stdio: ['ignore', 'pipe', 'pipe'],
        encoding: 'utf8',
        timeout: 30_000,
      });
    } catch (e) {
      const stderr = String(e.stderr ?? '')
        .split(token)
        .join('<token>')
        .trim();
      throw new Error(`local-host-login: spacetime login failed: ${stderr || 'no output'}`);
    }
    if (heldToken(part) !== token) {
      throw new Error(`local-host-login: spacetime login wrote no token to ${part}`);
    }
    chmodSync(part, 0o600);
    renameSync(part, configPath);
  } finally {
    rmSync(part, { force: true });
  }
}

/**
 * Logs `configPath` (default: the server's per-host config) in to the loopback `server` as an
 * identity that host issued: a held token the host accepts is kept, else a new one is minted and
 * stored. Concurrent callers for one path share one identity. Refuses a non-loopback server before
 * any request. Resolves `{ configPath, minted }`.
 */
export async function localHostLogin({ server, configPath = hostConfigPath(server) }) {
  const origin = loopbackOrThrow(server).origin;
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const lock = `${configPath}.lock`;
  await acquireLock(lock);
  try {
    const held = heldToken(configPath);
    if (held !== null && (await tokenAccepted(origin, held))) {
      return { configPath, minted: false };
    }
    storeToken(configPath, await mintToken(origin));
    return { configPath, minted: true };
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * The message for a publish refused because another identity owns `db`, or null when `output`
 * holds no such refusal.
 */
export function ownerRefusal(output, db, server) {
  if (!OWNER_REFUSAL.test(String(output))) return null;
  let who = "this host's identity";
  if (isLoopbackServer(server)) who += ` (${hostConfigHome(server)})`;
  return (
    `the database '${db}' on ${server} has another owner: ${who} did not publish it. ` +
    'Nothing was retried or deleted. Delete it once as its owner, publish under another name, ' +
    'or start the host on a fresh data directory (a host on new keys can no longer verify the old owner).'
  );
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(argv) {
  if (argv[0] === '--owner-refusal' && argv.length === 3) {
    const msg = ownerRefusal(await readStdin(), argv[1], argv[2]);
    if (msg === null) return 1;
    process.stdout.write(`${msg}\n`);
    return 0;
  }
  if (argv.length !== 1 || argv[0].startsWith('-')) {
    process.stderr.write(
      'usage: local-host-login.mjs <server> | --owner-refusal <db> <server> < publish-output\n',
    );
    return 2;
  }
  const [server] = argv;
  if (!isLoopbackServer(server)) return 0;
  try {
    await localHostLogin({ server, configPath: hostConfigPath(server) });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  process.stdout.write(`${hostConfigHome(server)}\n`);
  return 0;
}

const self = fileURLToPath(import.meta.url);
const invoked = process.argv[1] && existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : '';
if (invoked === realpathSync(self)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
