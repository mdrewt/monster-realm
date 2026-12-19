#!/usr/bin/env node
// The CLI config a local run publishes with: an identity a loopback SpacetimeDB host issued
// itself, never the operator's cloud login. One config per host (keyed by host and port) under
// `${XDG_STATE_HOME:-$HOME/.local/state}/monster-realm/<host>_<port>/spacetime/cli.toml`, so every
// worktree publishing to one host owns its databases as one identity.
//
//   node scripts/local-host-login.mjs <server>
//     A loopback server: log in to it (keep a token it accepts, else mint one) and print the
//     config home, the value for XDG_CONFIG_HOME. A loopback host it does not log in to (one
//     named without a scheme, as `127.0.0.1:3000`, or by any other loopback spelling, as
//     `http://127.0.0.2:3000`): exit 1, naming the spelling to use. Any other server: print
//     nothing, exit 0, so the caller stays on the operator's login. A failure: exit 1 with the
//     reason on stderr.
//   node scripts/local-host-login.mjs --owner-refusal <db> <server> < publish-output
//     Print the "has another owner" message and exit 0 when the output holds the CLI's refusal of
//     a publish to a database another identity owns; else exit 1.
//
// Imports no sibling module: recipes run it from a copy of this file alone.
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  constants as fsConstants,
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
// A waiter outlasts a lock's turning stale by ten polls, so a holder that took the lock just
// before the waiter started is broken once stale rather than given up on.
const LOCK_WAIT_STALE_POLLS = 10;
const HTTP_TIMEOUT_MS = 10_000;
const TOKEN_LINE = /^spacetimedb_token\s*=\s*"([^"]*)"\s*$/m;
// The CLI's refusal of a publish (plain or `--delete-data`) by an identity that does not own the
// database.
const OWNER_REFUSAL = /is not authorized to perform action on database/;
// A loopback host named without a scheme, with any port and path: neither the CLI's nickname nor
// a URL.
const BARE_LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/.*)?$/i;
// A server's host as written: after an optional scheme and userinfo, up to a port, path or the
// end, an IPv6 address in brackets. Its port, when it names one.
const RAW_HOST = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?(\[[^\]]*\]|[^:/]*)(?::(\d+))?/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
// An IPv4-mapped IPv6 address, dotted (`[::ffff:127.0.0.2]`) or as the WHATWG parser writes it
// (`[::ffff:7f00:2]`).
const MAPPED_DOTTED = /^\[::ffff:(\d{1,3}(?:\.\d{1,3}){3})\]$/;
const MAPPED_HEX = /^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/;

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

// True for an IPv4 address in 127.0.0.0/8 other than 127.0.0.1.
function otherLoopbackV4(host) {
  const m = IPV4.exec(host);
  if (m === null || m.slice(1).some((o) => Number(o) > 255)) return false;
  return Number(m[1]) === 127 && host !== '127.0.0.1';
}

// True for a host that reaches this machine but that a local run does not log in to: another
// address in 127.0.0.0/8, `0.0.0.0`, `[::]`, an IPv4-mapped 127.0.0.0/8 address, `localhost.`.
function otherLoopbackHost(host) {
  if (host === '0.0.0.0' || host === '[::]' || host === 'localhost.') return true;
  if (otherLoopbackV4(host)) return true;
  const dotted = MAPPED_DOTTED.exec(host);
  if (dotted !== null) return IPV4.test(dotted[1]) && Number(dotted[1].split('.')[0]) === 127;
  const hex = MAPPED_HEX.exec(host);
  return hex !== null && Number.parseInt(hex[1], 16) >> 8 === 127;
}

/**
 * The advice for a server that names a loopback host a local run does not log in to, or null for
 * any other server: a loopback host named without a scheme (`127.0.0.1`, `localhost:3000`,
 * `[::1]/`, `127.0.0.1:3000/x`, any case), or by any other loopback spelling, with or without a
 * scheme (another address in 127.0.0.0/8, `0.0.0.0`, `[::]`, `[::ffff:127.0.0.2]`,
 * `localhost.`, userinfo on a loopback host, a scheme-less spelling that parses to one, as
 * `127.1:3000`). The host is read from the raw input lowercased and as parsed (a scheme-less
 * input as `http://<input>`), so `http://0x7f.0.0.2` is refused as 127.0.0.2.
 */
export function bareLoopbackAdvice(server) {
  if (typeof server !== 'string') return null;
  if (BARE_LOOPBACK.test(server)) {
    return (
      `the server '${server}' names a loopback host without a scheme; name it \`local\` or ` +
      'by URL, e.g. http://127.0.0.1:3000, so a local run publishes as the identity that host issued'
    );
  }
  const raw = RAW_HOST.exec(server.toLowerCase());
  const http = /^https?:\/\//i.test(server);
  const schemeLess = !/^[a-z][a-z0-9+.-]*:\/\//i.test(server);
  let parsed = null;
  if (http || schemeLess) {
    try {
      parsed = new URL(http ? server : `http://${server}`);
    } catch {
      parsed = null;
    }
  }
  // An accepted host is refused when written with userinfo, or without a scheme.
  const acceptedButMisspelled =
    parsed !== null &&
    LOOPBACK_HOSTS.has(parsed.hostname) &&
    (parsed.username !== '' || parsed.password !== '' || schemeLess);
  const refused =
    otherLoopbackHost(raw?.[1] ?? '') ||
    (parsed !== null && otherLoopbackHost(parsed.hostname)) ||
    acceptedButMisspelled;
  if (!refused) return null;
  const port = raw?.[2] ?? '3000';
  return (
    `the server '${server}' names a loopback host by a spelling a local run does not log in to; ` +
    `name it http://127.0.0.1:${port} so a local run publishes as the identity that host issued`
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

// A pid file's state when it is stale (its pid is dead, or it is older than `staleMs`), else null
// (held, gone, or still being written).
function stalePidFile(path, staleMs) {
  let state;
  try {
    state = pidFileState(path);
  } catch {
    return null;
  }
  const pid = Number.parseInt(state.text, 10);
  const dead = Number.isInteger(pid) && pid > 0 && !pidAlive(pid);
  return dead || Date.now() - state.mtimeMs > staleMs ? state : null;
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

// A lock file created exclusively, holding its owner's pid. A held lock is waited on for
// `waitMs`, by default ten polls longer than it takes to turn stale. A stale one is broken only by the waiter holding the break mutex (`<lock>.break`, its
// holder's pid, created exclusively), which removes the lock only if it is still the one judged
// stale; other waiters wait meanwhile. A stale break mutex is removed by the next waiter.
async function acquireLock(lock, { pollMs, staleMs, waitMs }) {
  const breakMutex = `${lock}.break`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (createPidFile(lock)) return;
    let blockedOnBreak = false;
    const judged = stalePidFile(lock, staleMs);
    if (judged !== null) {
      if (createPidFile(breakMutex)) {
        try {
          removeIfUnchanged(lock, judged);
        } finally {
          removeIfMine(breakMutex);
        }
        continue;
      }
      const staleBreak = stalePidFile(breakMutex, staleMs);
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
      throw new Error(
        `local-host-login: gave up after ${waitMs / 1000} s waiting for the lock ${lock}${why}`,
      );
    }
    await sleep(pollMs);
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

// The lock's times: any of `pollMs`, `staleMs` and `waitMs` given, the rest by default.
function lockTimesOf({ pollMs = LOCK_POLL_MS, staleMs = LOCK_STALE_MS, waitMs } = {}) {
  return { pollMs, staleMs, waitMs: waitMs ?? staleMs + LOCK_WAIT_STALE_POLLS * pollMs };
}

// `20261219T030405Z`: a moment in UTC, to the second.
function utcStamp(date) {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
}

// Copies the refused config, byte for byte, to `<config>.refused-<UTC stamp>` beside it, created
// exclusively and 0600; a name already taken gets `-2`, `-3`, ..., never an overwrite. Returns
// the copy's path.
function keepRefused(configPath, date) {
  const base = `${configPath}.refused-${utcStamp(date)}`;
  for (let n = 1; ; n += 1) {
    const copy = n === 1 ? base : `${base}-${n}`;
    try {
      copyFileSync(configPath, copy, fsConstants.COPYFILE_EXCL);
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw new Error(
        `local-host-login: could not keep the refused config ${configPath} at ${copy}: ${e.message}; nothing was minted or replaced`,
      );
    }
    chmodSync(copy, 0o600);
    return copy;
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
 * stored. A held token the host refuses (401) is first kept: the config is copied to
 * `<config>.refused-<UTC stamp>`, and stays itself until the new one is renamed over it; once the
 * new config is stored, one line naming the copy goes to `warn`. The config is 0600 in a 0700 directory this user
 * owns. Concurrent callers for one path share one identity. Refuses a non-loopback server before
 * any request. `now` and `lockTimes` (`{ pollMs, staleMs, waitMs }`) may be injected. Resolves
 * `{ configPath, minted, refusedCopy }`, `refusedCopy` null unless a refused config was kept.
 */
export async function localHostLogin({
  server,
  configPath = hostConfigPath(server),
  now = () => new Date(),
  warn = (line) => process.stderr.write(`${line}\n`),
  lockTimes,
}) {
  const origin = requestOrigin(loopbackOrThrow(server));
  privateDir(dirname(configPath));
  const lock = `${configPath}.lock`;
  await acquireLock(lock, lockTimesOf(lockTimes));
  try {
    sweepDeadParts(configPath);
    const held = heldToken(configPath);
    let refusedCopy = null;
    if (held !== null) {
      if (await tokenAccepted(origin, held, configPath)) {
        if ((statSync(configPath).mode & 0o777) !== 0o600) chmodSync(configPath, 0o600);
        return { configPath, minted: false, refusedCopy };
      }
      refusedCopy = keepRefused(configPath, now());
    }
    storeToken(configPath, await mintToken(origin));
    if (refusedCopy !== null) {
      warn(
        `local-host-login: ${origin} refused the held identity; minted a new one. The old config is kept at ${refusedCopy}; move it back over ${configPath} to restore that identity.`,
      );
    }
    return { configPath, minted: true, refusedCopy };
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
    `(${hostConfigPath(server)}) did not publish it. ` +
    'Nothing was retried or deleted. Delete it once as its owner, publish under another name, ' +
    'or start the host on a fresh data directory (a host on new keys can no longer verify the old owner). ' +
    'If this host refused an earlier identity, the helper kept it beside that file as ' +
    '`cli.toml.refused-<UTC stamp>`, the oldest copy the earliest identity: moving one back over ' +
    '`cli.toml` publishes as that identity again.'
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
