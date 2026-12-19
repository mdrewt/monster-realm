#!/usr/bin/env node
// The CLI config a local run publishes with: an identity a loopback SpacetimeDB host issued
// itself, never the operator's cloud login. One config per host (keyed by host and port) under
// `${XDG_STATE_HOME:-$HOME/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml`, so every
// worktree publishing to one host owns its databases as one identity.
//
//   node scripts/local-host-login.mjs <server>
//     A loopback server: log in to it (keep a token it accepts, else mint one) and print the
//     config home, the value for XDG_CONFIG_HOME. A bare loopback host (`127.0.0.1:3000`, no
//     scheme): exit 1, asking for `local` or an http:// URL. Any other server: print nothing,
//     exit 0, so the caller stays on the operator's login. A failure: exit 1 with the reason on
//     stderr.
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
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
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
// A loopback host named without a scheme, with any port and path: neither the CLI's nickname nor
// a URL.
const BARE_LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/.*)?$/i;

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

/**
 * The advice for a server that names a loopback host without a scheme (`127.0.0.1`,
 * `localhost:3000`, `[::1]/`, `127.0.0.1:3000/x`, any case), or null for any other server.
 */
export function bareLoopbackAdvice(server) {
  if (typeof server !== 'string' || !BARE_LOOPBACK.test(server)) return null;
  return (
    `the server '${server}' names a loopback host without a scheme; name it \`local\` or ` +
    'by URL, e.g. http://127.0.0.1:3000, so a local run publishes as the identity that host issued'
  );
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
  return join(stateHome(env), 'monster-realm', `${host}_${port}`);
}

// An absolute XDG_STATE_HOME, else `$HOME/.local/state`. A relative or empty HOME is refused:
// the config would land wherever the caller happens to run.
function stateHome(env) {
  const xdgState = env.XDG_STATE_HOME;
  if (typeof xdgState === 'string' && isAbsolute(xdgState)) return xdgState;
  const home = env.HOME === undefined ? homedir() : env.HOME;
  if (!isAbsolute(home)) {
    throw new Error(
      `local-host-login: HOME ('${home}') is not an absolute path and XDG_STATE_HOME is not set to one; set either to an absolute path`,
    );
  }
  return join(home, '.local', 'state');
}

// The origin the host is asked at. `localhost` is asked at 127.0.0.1, the host its config is
// keyed by, so the token and the config that holds it always name one host.
function requestOrigin(url) {
  const u = new URL(url.href);
  if (u.hostname === 'localhost') u.hostname = '127.0.0.1';
  return u.origin;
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

// Creates `path` exclusively holding this process's pid: true when created, false when it exists.
function createPidFile(path) {
  try {
    const fd = openSync(path, 'wx', 0o600);
    writeSync(fd, String(process.pid));
    closeSync(fd);
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  }
}

// What a pid file is judged by: its inode, mtime and text.
function pidFileState(path) {
  const st = statSync(path);
  return { ino: st.ino, mtimeMs: st.mtimeMs, text: readFileSync(path, 'utf8') };
}

// A pid file's state when it is stale (its pid is dead, or it is older than a minute), else null
// (held, gone, or still being written).
function stalePidFile(path) {
  let state;
  try {
    state = pidFileState(path);
  } catch {
    return null;
  }
  const pid = Number.parseInt(state.text, 10);
  const dead = Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
  return dead || Date.now() - state.mtimeMs > LOCK_STALE_MS ? state : null;
}

// Removes `path` only while it is still the file judged stale: same inode, mtime and text.
function removeIfUnchanged(path, judged) {
  let now;
  try {
    now = pidFileState(path);
  } catch {
    return;
  }
  if (now.ino === judged.ino && now.mtimeMs === judged.mtimeMs && now.text === judged.text) {
    rmSync(path, { force: true });
  }
}

// Removes a pid file only while it still holds this process's pid.
function removeIfMine(path) {
  try {
    if (readFileSync(path, 'utf8') === String(process.pid)) rmSync(path, { force: true });
  } catch {
    // Already gone.
  }
}

// A lock file created exclusively, holding its owner's pid. A held lock is waited on for up to a
// minute. A stale one is broken only by the waiter holding the break mutex (`<lock>.break`, its
// holder's pid, created exclusively), which removes the lock only if it is still the one judged
// stale; other waiters wait meanwhile. A stale break mutex is removed by the next waiter.
async function acquireLock(lock) {
  const breakMutex = `${lock}.break`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    if (createPidFile(lock)) return;
    let blockedOnBreak = false;
    const judged = stalePidFile(lock);
    if (judged !== null) {
      if (createPidFile(breakMutex)) {
        try {
          removeIfUnchanged(lock, judged);
        } finally {
          removeIfMine(breakMutex);
        }
        continue;
      }
      const staleBreak = stalePidFile(breakMutex);
      if (staleBreak !== null) {
        removeIfUnchanged(breakMutex, staleBreak);
        continue;
      }
      blockedOnBreak = existsSync(breakMutex);
    }
    if (Date.now() > deadline) {
      const why = blockedOnBreak
        ? `; it is stale, but the break mutex ${breakMutex} is held by a live process`
        : '';
      throw new Error(`local-host-login: gave up after 60 s waiting for the lock ${lock}${why}`);
    }
    await sleep(LOCK_POLL_MS);
  }
}

// Removes the part files (`<config>.<pid>.part`) left beside the config by processes that are
// gone. A live process's part file may still be in use and is left.
function sweepDeadParts(configPath) {
  const dir = dirname(configPath);
  const prefix = `${basename(configPath)}.`;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.part')) continue;
    const pidText = name.slice(prefix.length, -'.part'.length);
    if (!/^\d+$/.test(pidText)) continue;
    if (!pidAlive(Number(pidText))) rmSync(join(dir, name), { force: true });
  }
}

async function post(url, headers = {}) {
  return fetch(url, { method: 'POST', headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
}

// Whether the host still accepts `token`: 2xx yes, 401 no; any other answer is refused, as a
// re-mint on an unclear answer would leave the databases this identity owns unreachable.
async function tokenAccepted(origin, token, configPath) {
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
    `local-host-login: ${url} answered HTTP ${res.status} about the held token; nothing was minted or replaced. ` +
      `To start over as a new identity, delete ${configPath}`,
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

// Written whole or not at all: the CLI writes this process's own `.part` file, under umask 077
// so it is never readable by others, which is renamed into place once it holds the token. The
// token is on the CLI's argv while it runs and in no message.
function storeToken(configPath, token) {
  const part = `${configPath}.${process.pid}.part`;
  rmSync(part, { force: true });
  try {
    const umask = process.umask(0o077);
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
    } finally {
      process.umask(umask);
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

// The config's directory, created 0700 (with any missing parents) or made 0700, and refused when
// another uid owns it: whoever owns it could read or swap the token.
function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = statSync(dir);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(
      `local-host-login: the config directory ${dir} is owned by uid ${st.uid}, not this user; refusing to keep a token there`,
    );
  }
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

/**
 * Logs `configPath` (default: the server's per-host config) in to the loopback `server` as an
 * identity that host issued: a held token the host accepts is kept, else a new one is minted and
 * stored. The config is 0600 in a 0700 directory this user owns. Concurrent callers for one path
 * share one identity. Refuses a non-loopback server before any request. Resolves
 * `{ configPath, minted }`.
 */
export async function localHostLogin({ server, configPath = hostConfigPath(server) }) {
  const origin = requestOrigin(loopbackOrThrow(server));
  privateDir(dirname(configPath));
  const lock = `${configPath}.lock`;
  await acquireLock(lock);
  try {
    sweepDeadParts(configPath);
    const held = heldToken(configPath);
    if (held !== null && (await tokenAccepted(origin, held, configPath))) {
      if ((statSync(configPath).mode & 0o777) !== 0o600) chmodSync(configPath, 0o600);
      return { configPath, minted: false };
    }
    storeToken(configPath, await mintToken(origin));
    return { configPath, minted: true };
  } finally {
    removeIfMine(lock);
  }
}

/**
 * The message for a publish refused because another identity owns `db`, or null when `output`
 * holds no such refusal.
 */
export function ownerRefusal(output, db, server) {
  if (!OWNER_REFUSAL.test(String(output))) return null;
  if (!isLoopbackServer(server)) {
    return (
      `the database '${db}' on ${server} has another owner: your login did not publish it. ` +
      'Nothing was retried or deleted. Delete it as its owner, or publish under another name.'
    );
  }
  return (
    `the database '${db}' on ${server} has another owner: this host's identity ` +
    `(${hostConfigHome(server)}) did not publish it. ` +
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
  const advice = bareLoopbackAdvice(server);
  if (advice !== null) {
    process.stderr.write(`local-host-login: ${advice}\n`);
    return 1;
  }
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
