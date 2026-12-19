// The shared local-host login: a loopback host's own identity, minted over HTTP and stored with
// `spacetime --config-path <part> login --token`, kept while the host accepts it, written whole
// (0600) or not at all, one identity per path under concurrency; the overnight runner loads it.
// Everything runs against an in-process stub host and a recording `spacetime` stand-in on PATH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsModule, {
  accessSync,
  chmodSync,
  existsSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  bareLoopbackAdvice,
  hostConfigHome,
  hostConfigPath,
  isLoopbackServer,
  localHostLogin,
  ownerRefusal,
} from './local-host-login.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, 'scripts', 'local-host-login.mjs');
const RUNNER = join(ROOT, 'scripts', 'net-experiment', 'run.mjs');
const IDENTITY = `c200${'0'.repeat(60)}`;
const REFUSAL_PREPUBLISH = `Error: Pre-publish check failed with status 403 Forbidden: c200${'b'.repeat(60)} is not authorized to perform action on database c200${'a'.repeat(60)}`;
const REFUSAL_RESET = `Error: c200${'b'.repeat(60)} is not authorized to perform action on database c200${'a'.repeat(60)}: reset database (403 Forbidden)`;

// The stand-in CLI: logs its argv tab-joined; `login --token T` writes the real CLI's line form
// to --config-path (else to $XDG_CONFIG_HOME/spacetime/cli.toml, as the real CLI does) with the
// mode its umask gives, and appends that mode (octal) to $MR_FAKE_MODE_LOG when set. With
// $MR_FAKE_LOCK_OVERWRITE set, it first overwrites that file with pid 1 (another live process).
const FAKE_JS = `import { appendFileSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const argv = process.argv.slice(2);
appendFileSync(process.env.MR_FAKE_SPACETIME_LOG, argv.join('\\t') + '\\n');
let cfg = null;
let rest = argv;
if (argv[0] === '--config-path') {
  cfg = argv[1];
  rest = argv.slice(2);
} else if (process.env.XDG_CONFIG_HOME) {
  cfg = join(process.env.XDG_CONFIG_HOME, 'spacetime', 'cli.toml');
}
if (rest[0] === 'login' && rest[1] === '--token' && cfg) {
  mkdirSync(dirname(cfg), { recursive: true });
  if (process.env.MR_FAKE_LOCK_OVERWRITE) writeFileSync(process.env.MR_FAKE_LOCK_OVERWRITE, '1');
  if (process.env.MR_FAKE_LOGIN_FAIL === '1') {
    writeFileSync(cfg, 'default_server = "maincloud"\\n');
    process.stderr.write('Error: could not save the config\\n');
    process.exit(1);
  }
  writeFileSync(cfg, 'default_server = "maincloud"\\nspacetimedb_token = "' + rest[2] + '"\\n');
  if (process.env.MR_FAKE_MODE_LOG) {
    appendFileSync(process.env.MR_FAKE_MODE_LOG, (statSync(cfg).mode & 0o777).toString(8) + '\\n');
  }
  process.stdout.write('Logged in with identity ${IDENTITY}\\n');
  process.exit(0);
}
process.exit(97);
`;

// Records every module URL the loader resolves, one per line, to $MR_MODULE_LOG.
const HOOK_JS = `import * as mod from 'node:module';
import { appendFileSync } from 'node:fs';
const log = process.env.MR_MODULE_LOG;
if (typeof mod.registerHooks === 'function') {
  mod.registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      appendFileSync(log, r.url + '\\n');
      return r;
    },
  });
} else {
  mod.register(new URL('./hooks-async.mjs', import.meta.url), { data: { log } });
}
`;
const HOOK_ASYNC_JS = `import { appendFileSync } from 'node:fs';
let log;
export function initialize(data) {
  log = data.log;
}
export async function resolve(specifier, context, next) {
  const r = await next(specifier, context);
  appendFileSync(log, r.url + '\\n');
  return r;
}
`;

let dir;
let bin;
let server;
let url;
let seq = 0;
const savedEnv = {};
const stub = {
  mintMode: 'ok',
  mintDelayMs: 0,
  checkStatus: null,
  n: 0,
  accepted: new Set(),
  requests: [],
};

function resetStub() {
  stub.mintMode = 'ok';
  stub.mintDelayMs = 0;
  stub.checkStatus = null;
  stub.n = 0;
  stub.accepted.clear();
  stub.requests.length = 0;
}

const mints = () => stub.requests.filter((r) => r.method === 'POST' && r.url === '/v1/identity');
const checks = () =>
  stub.requests.filter((r) => r.method === 'POST' && r.url === '/v1/identity/websocket-token');

function handle(req, res) {
  req.resume();
  req.on('end', async () => {
    stub.requests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization ?? null,
      host: req.headers.host ?? null,
    });
    if (req.method === 'POST' && req.url === '/v1/identity') {
      if (stub.mintDelayMs > 0) await sleep(stub.mintDelayMs);
      if (stub.mintMode === '500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('internal error');
        return;
      }
      if (stub.mintMode === 'empty') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      stub.n += 1;
      const token = `tok-${stub.n}`;
      stub.accepted.add(token);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ identity: IDENTITY, token }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/identity/websocket-token') {
      if (stub.checkStatus !== null) {
        res.writeHead(stub.checkStatus, { 'content-type': 'text/plain' });
        res.end('unavailable');
        return;
      }
      const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
      if (m && stub.accepted.has(m[1])) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'ws-short-lived' }));
      } else {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end('Invalid token: InvalidSignature');
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rb166-login-'));
  bin = join(dir, 'bin');
  mkdirSync(bin);
  const fakeJs = join(dir, 'fake-spacetime.mjs');
  writeFileSync(fakeJs, FAKE_JS);
  const fake = join(bin, 'spacetime');
  writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${fakeJs}" "$@"\n`);
  chmodSync(fake, 0o755);
  mkdirSync(join(dir, 'xdg-config'));
  for (const k of [
    'PATH',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'MR_FAKE_SPACETIME_LOG',
    'MR_FAKE_LOGIN_FAIL',
    'MR_FAKE_MODE_LOG',
    'MR_FAKE_LOCK_OVERWRITE',
  ]) {
    savedEnv[k] = process.env[k];
  }
  process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg-config');
  process.env.XDG_STATE_HOME = join(dir, 'xdg-state');
  server = createServer(handle);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  if (dir) rmSync(dir, { recursive: true, force: true });
});

// A fresh case dir, a fresh stand-in log and a reset stub.
function fresh() {
  resetStub();
  seq += 1;
  const caseDir = join(dir, `case-${seq}`);
  mkdirSync(caseDir);
  const log = join(caseDir, 'spacetime.log');
  process.env.MR_FAKE_SPACETIME_LOG = log;
  delete process.env.MR_FAKE_LOGIN_FAIL;
  delete process.env.MR_FAKE_MODE_LOG;
  delete process.env.MR_FAKE_LOCK_OVERWRITE;
  return {
    caseDir,
    log,
    configPath: join(caseDir, 'state', 'h', 'spacetime', 'cli.toml'),
  };
}

const calls = (log) =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => l.split('\t'))
    : [];

const loginCalls = (log) => calls(log).filter((a) => a.includes('login'));

const tokenLine = (t) => `spacetimedb_token = "${t}"`;

function writeConfig(configPath, token) {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `default_server = "maincloud"\n${tokenLine(token)}\n`, { mode: 0o600 });
}

function listTree(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true });
}

// The part file this process's login writes: per process, `<configPath>.<pid>.part`.
const ownPart = (configPath) => `${configPath}.${process.pid}.part`;

// Every `.part` file beside the config, whatever its name.
const partsBeside = (configPath) =>
  existsSync(dirname(configPath))
    ? readdirSync(dirname(configPath)).filter((n) => n.endsWith('.part'))
    : [];

const modeOf = (path) => statSync(path).mode & 0o777;

// The clock a refused-config copy is stamped by, and that stamp: YYYYMMDDTHHMMSSZ in UTC.
const NOW = new Date(Date.UTC(2026, 11, 19, 3, 4, 5));
const stampOf = (d) =>
  d
    .toISOString()
    .replace(/\.\d{3}Z$/, 'Z')
    .replace(/[-:]/g, '');
const refusedPath = (configPath, d = NOW) => `${configPath}.refused-${stampOf(d)}`;

// Every refused copy beside the config, by name.
const refusedBeside = (configPath) =>
  existsSync(dirname(configPath))
    ? readdirSync(dirname(configPath)).filter((n) =>
        n.startsWith(`${basename(configPath)}.refused-`),
      )
    : [];

// A warn sink: the lines handed to it, in order.
function warnSink() {
  const lines = [];
  return { lines, warn: (line) => void lines.push(line) };
}

// The one line a refused held identity prints.
const refusedWarning = (origin, copy, configPath) =>
  `local-host-login: ${origin} refused the held identity; minted a new one. The old config is kept at ${copy}; move it back over ${configPath} to restore that identity.`;

// The pid of a process that has exited.
async function deadPid() {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((r) => child.on('exit', r));
  return child.pid;
}

// A lock file at `lock` holding `pid`, last modified `ageMs` ago.
function writeLock(lock, pid, ageMs = 0) {
  mkdirSync(dirname(lock), { recursive: true });
  writeFileSync(lock, String(pid));
  if (ageMs > 0) {
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(lock, at, at);
  }
}

// Resolves { code, signal, stdout, stderr } once the child exits.
function run(args, { env = process.env, input = null, cwd = ROOT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    if (input !== null) child.stdin.write(input);
    child.stdin.end();
  });
}

const cliEnv = (state, log) => ({
  ...process.env,
  XDG_STATE_HOME: state,
  MR_FAKE_SPACETIME_LOG: log,
});

// --- loopback rule -------------------------------------------------------------------------

for (const server of [
  'local',
  'http://127.0.0.1:3000',
  'https://localhost',
  'HTTP://LOCALHOST:3000/',
  'http://[::1]:3001',
]) {
  test(`[rb-166.1] isLoopbackServer(${JSON.stringify(server)}) is true`, () => {
    assert.equal(isLoopbackServer(server), true);
  });
}

for (const server of [
  'maincloud',
  'locals',
  '127.0.0.1',
  'localhost',
  '[::1]',
  'LOCALHOST:3000',
  '127.0.0.1:3000/',
  'http://127.0.0.1.example.com',
  'http://user@127.0.0.1:3000',
  'ftp://127.0.0.1',
  'http://10.0.0.5:3000',
]) {
  test(`[rb-166.1] isLoopbackServer(${JSON.stringify(server)}) is false`, () => {
    assert.equal(isLoopbackServer(server), false);
  });
}

// --- per-host config home ------------------------------------------------------------------

const ST = { XDG_STATE_HOME: '/st', HOME: '/h' };

for (const [server, key] of [
  ['local', '127.0.0.1_3000'],
  ['http://127.0.0.1:3000', '127.0.0.1_3000'],
  ['HTTP://LOCALHOST:3000/', '127.0.0.1_3000'],
  ['http://localhost:3001', '127.0.0.1_3001'],
  ['http://127.0.0.1', '127.0.0.1_80'],
  ['https://localhost', '127.0.0.1_443'],
  ['http://[::1]:3002', '::1_3002'],
]) {
  test(`[rb-166.1] hostConfigHome(${JSON.stringify(server)}) is keyed ${key} under XDG_STATE_HOME`, () => {
    assert.equal(hostConfigHome(server, ST), join('/st', 'monster-realm', key));
  });
}

test('[rb-166.1] hostConfigHome falls back to $HOME/.local/state when XDG_STATE_HOME is unset', () => {
  assert.equal(
    hostConfigHome('local', { HOME: '/h' }),
    join('/h', '.local', 'state', 'monster-realm', '127.0.0.1_3000'),
  );
});

test('[rb-166.1] hostConfigHome falls back to $HOME/.local/state when XDG_STATE_HOME is empty', () => {
  assert.equal(
    hostConfigHome('local', { XDG_STATE_HOME: '', HOME: '/h' }),
    join('/h', '.local', 'state', 'monster-realm', '127.0.0.1_3000'),
  );
});

test('[rb-166.1] hostConfigHome ignores a relative XDG_STATE_HOME', () => {
  assert.equal(
    hostConfigHome('local', { XDG_STATE_HOME: 'rel/state', HOME: '/h' }),
    join('/h', '.local', 'state', 'monster-realm', '127.0.0.1_3000'),
  );
});

for (const [label, env] of [
  ['a relative HOME, XDG_STATE_HOME unset', { HOME: 'rel/home' }],
  ['a relative HOME, XDG_STATE_HOME relative', { XDG_STATE_HOME: 'rel/state', HOME: 'rel/home' }],
  ['an empty HOME, XDG_STATE_HOME unset', { HOME: '' }],
  ['an empty HOME, XDG_STATE_HOME empty', { XDG_STATE_HOME: '', HOME: '' }],
]) {
  test(`[rb-166.1] hostConfigHome refuses ${label}, naming HOME`, () => {
    assert.throws(
      () => hostConfigHome('local', env),
      (e) => {
        // HOME itself, not only XDG_STATE_HOME.
        assert.match(e.message, /(?<![A-Z_])HOME\b/);
        return true;
      },
    );
  });
}

// Positive control: a usable XDG_STATE_HOME makes HOME irrelevant.
test('[rb-166.1] hostConfigHome takes an absolute XDG_STATE_HOME even beside a relative HOME', () => {
  assert.equal(
    hostConfigHome('local', { XDG_STATE_HOME: '/st', HOME: 'rel/home' }),
    join('/st', 'monster-realm', '127.0.0.1_3000'),
  );
});

test('[rb-166.1] hostConfigHome gives two ports on one host two homes', () => {
  assert.notEqual(
    hostConfigHome('http://127.0.0.1:3000', ST),
    hostConfigHome('http://127.0.0.1:3001', ST),
  );
});

test('[rb-166.1] hostConfigHome refuses a non-loopback server', () => {
  assert.throws(() => hostConfigHome('maincloud', ST));
});

test('[rb-166.1] hostConfigPath is spacetime/cli.toml under the home', () => {
  assert.equal(
    hostConfigPath('http://127.0.0.1:3001', ST),
    join(hostConfigHome('http://127.0.0.1:3001', ST), 'spacetime', 'cli.toml'),
  );
});

// --- localHostLogin ------------------------------------------------------------------------

test('[rb-166.1] a fresh path mints one identity and stores it with spacetime --config-path <part> login --token', async () => {
  const { log, configPath } = fresh();
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
  assert.equal(mints().length, 1);
  assert.deepEqual(calls(log), [
    ['--config-path', ownPart(configPath), 'login', '--token', 'tok-1'],
  ]);
});

test('[rb-166.1] a fresh login renames the config into place holding the minted token, mode 0600, no .part left', async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  assert.ok(readFileSync(configPath, 'utf8').includes(tokenLine('tok-1')));
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.deepEqual(partsBeside(configPath), []);
});

test("[rb-166.1] a login leaves the CLI's default config (XDG_CONFIG_HOME) untouched", async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  assert.ok(existsSync(configPath), 'precondition: the login wrote its own config');
  assert.deepEqual(listTree(process.env.XDG_CONFIG_HOME), []);
});

test('[rb-166.1] a config whose token the host accepts is kept: no mint, no login, bytes unchanged', async () => {
  const { log, configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  const before = readFileSync(configPath);
  const loginsBefore = loginCalls(log).length;
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: false, refusedCopy: null });
  assert.equal(mints().length, 1);
  assert.equal(loginCalls(log).length, loginsBefore);
  assert.deepEqual(readFileSync(configPath), before);
});

test('[rb-166.1] the kept token is the one asked about: the check carries it as a Bearer token', async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  await localHostLogin({ server: url, configPath });
  assert.deepEqual(
    checks().map((c) => c.auth),
    ['Bearer tok-1'],
  );
});

test('[rb-166.1] a config whose token the host refuses (401) is re-minted and replaced', async () => {
  const { log, configPath } = fresh();
  writeConfig(configPath, 'stale-token');
  const r = await localHostLogin({ server: url, configPath, now: () => NOW, warn: () => {} });
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: refusedPath(configPath) });
  assert.deepEqual(
    checks().map((c) => c.auth),
    ['Bearer stale-token'],
  );
  assert.equal(mints().length, 1);
  assert.deepEqual(loginCalls(log), [
    ['--config-path', ownPart(configPath), 'login', '--token', 'tok-1'],
  ]);
  const text = readFileSync(configPath, 'utf8');
  assert.ok(text.includes(tokenLine('tok-1')), text);
  assert.ok(!text.includes('stale-token'), text);
});

test('[rb-166.1] a host answering the mint with 500 is refused naming 500, and no config is written', async () => {
  const { log, configPath } = fresh();
  stub.mintMode = '500';
  await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
    assert.match(e.message, /500/);
    return true;
  });
  assert.equal(existsSync(configPath), false);
  assert.deepEqual(loginCalls(log), []);
});

test('[rb-166.1] a host answering the mint with no token is refused with "no token", and no config is written', async () => {
  const { log, configPath } = fresh();
  stub.mintMode = 'empty';
  await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
    assert.match(e.message, /no token/);
    return true;
  });
  assert.equal(existsSync(configPath), false);
  assert.deepEqual(loginCalls(log), []);
});

test('[rb-166.1] an unclear answer to the token check (503) is refused naming the check URL and status, without a mint', async () => {
  const { log, configPath } = fresh();
  writeConfig(configPath, 'tok-held');
  const before = readFileSync(configPath);
  stub.checkStatus = 503;
  await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
    assert.ok(e.message.includes(`${url}/v1/identity/websocket-token`), e.message);
    assert.match(e.message, /503/);
    return true;
  });
  assert.equal(mints().length, 0);
  assert.deepEqual(loginCalls(log), []);
  assert.deepEqual(readFileSync(configPath), before);
});

test('[rb-166.1] a refusal after an unclear token check never names the held token', async () => {
  const { configPath } = fresh();
  writeConfig(configPath, 'tok-held-SECRET');
  stub.checkStatus = 503;
  await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
    assert.ok(!e.message.includes('tok-held-SECRET'), e.message);
    return true;
  });
});

test('[rb-166.1] a spacetime login that fails leaves no config in place', async () => {
  const { configPath } = fresh();
  process.env.MR_FAKE_LOGIN_FAIL = '1';
  try {
    await assert.rejects(localHostLogin({ server: url, configPath }));
  } finally {
    delete process.env.MR_FAKE_LOGIN_FAIL;
  }
  assert.equal(existsSync(configPath), false);
});

test('[rb-166.1] a spacetime login that fails is refused without naming the minted token', async () => {
  const { configPath } = fresh();
  process.env.MR_FAKE_LOGIN_FAIL = '1';
  try {
    await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
      assert.ok(!e.message.includes('tok-1'), e.message);
      return true;
    });
  } finally {
    delete process.env.MR_FAKE_LOGIN_FAIL;
  }
});

test('[rb-166.1] a non-loopback server is refused with no request to any host and no login', async () => {
  const { log, configPath } = fresh();
  await assert.rejects(localHostLogin({ server: 'maincloud', configPath }));
  assert.deepEqual(stub.requests, []);
  assert.deepEqual(calls(log), []);
  assert.equal(existsSync(configPath), false);
});

test('[rb-166.1] two concurrent calls for one path mint one identity and leave one token', async () => {
  const { log, configPath } = fresh();
  stub.mintDelayMs = 300;
  const rs = await Promise.all([
    localHostLogin({ server: url, configPath }),
    localHostLogin({ server: url, configPath }),
  ]);
  assert.equal(mints().length, 1);
  assert.equal(loginCalls(log).length, 1);
  assert.deepEqual(
    rs.map((r) => r.configPath),
    [configPath, configPath],
  );
  assert.deepEqual(rs.map((r) => r.minted).sort(), [false, true]);
  assert.ok(readFileSync(configPath, 'utf8').includes(tokenLine('tok-1')));
});

// --- one host, one name (localhost) --------------------------------------------------------

test('[rb-166.1] a localhost server is asked at 127.0.0.1: the mint and the check name the host the key names', async () => {
  const { configPath } = fresh();
  const port = new URL(url).port;
  await localHostLogin({ server: `http://localhost:${port}`, configPath });
  await localHostLogin({ server: `http://localhost:${port}`, configPath });
  assert.equal(mints().length, 1, 'one mint');
  assert.equal(checks().length, 1, 'one check');
  assert.deepEqual(
    stub.requests.map((r) => r.host),
    [`127.0.0.1:${port}`, `127.0.0.1:${port}`],
  );
});

// --- no world-readable token -----------------------------------------------------------------

test('[rb-166.1] the spacetime login child writes its part file 0600 under a caller umask of 022', async () => {
  const { caseDir, configPath } = fresh();
  const modeLog = join(caseDir, 'modes.log');
  process.env.MR_FAKE_MODE_LOG = modeLog;
  const umask = process.umask(0o022);
  try {
    await localHostLogin({ server: url, configPath });
  } finally {
    process.umask(umask);
    delete process.env.MR_FAKE_MODE_LOG;
  }
  assert.deepEqual(readFileSync(modeLog, 'utf8').split('\n').filter(Boolean), ['600']);
});

// The helper narrows the umask for the CLI child only: the caller's umask is back afterwards.
for (const [label, fail] of [
  ['succeeds', false],
  ['fails', true],
]) {
  test(`[rb-166.1] the caller's umask of 022 is restored after a spacetime login that ${label}`, async () => {
    const { log, configPath } = fresh();
    if (fail) process.env.MR_FAKE_LOGIN_FAIL = '1';
    const umask = process.umask(0o022);
    let after;
    try {
      const p = localHostLogin({ server: url, configPath });
      if (fail) await assert.rejects(p);
      else await p;
      // Reading the umask by setting it: the value it returns is the one in force.
      after = process.umask(0o022);
    } finally {
      process.umask(umask);
      delete process.env.MR_FAKE_LOGIN_FAIL;
    }
    assert.equal(loginCalls(log).length, 1, 'precondition: spacetime login ran');
    assert.equal(after, 0o022);
  });
}

test('[rb-166.1] a config directory that already exists with mode 0755 is made 0700', async () => {
  const { configPath } = fresh();
  mkdirSync(dirname(configPath), { recursive: true });
  chmodSync(dirname(configPath), 0o755);
  await localHostLogin({ server: url, configPath });
  assert.equal(modeOf(dirname(configPath)), 0o700);
});

// A directory this uid can write to but does not own (a shared temp dir), if the machine has one.
function foreignWritableDir() {
  for (const d of [tmpdir(), '/tmp', '/var/tmp', '/dev/shm']) {
    try {
      accessSync(d, fsConstants.W_OK);
      if (statSync(d).uid !== process.getuid()) return d;
    } catch {
      // not there, or not writable
    }
  }
  return null;
}

test('[rb-166.1] a config directory owned by another uid is refused naming it, before any request', async (t) => {
  const foreign = foreignWritableDir();
  if (foreign === null) {
    t.skip('no writable directory owned by another uid on this machine');
    return;
  }
  const { log } = fresh();
  const base = `rb166-foreign-${process.pid}-${seq}-cli.toml`;
  const configPath = join(foreign, base);
  try {
    await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
      assert.ok(e.message.includes(foreign), e.message);
      // The refusal is the ownership check's, not a chmod failure naming the directory.
      assert.match(e.message, /owned by uid \d+/);
      return true;
    });
    assert.deepEqual(stub.requests, [], 'no host was asked');
    assert.deepEqual(calls(log), [], 'no CLI call');
    assert.deepEqual(
      readdirSync(foreign).filter((n) => n.startsWith(base)),
      [],
      'nothing written into the directory',
    );
  } finally {
    for (const n of readdirSync(foreign).filter((f) => f.startsWith(base))) {
      rmSync(join(foreign, n), { force: true });
    }
  }
});

test('[rb-166.1] a kept config whose mode is 0644 is made 0600, still kept', async () => {
  const { log, configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  chmodSync(configPath, 0o644);
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: false, refusedCopy: null });
  assert.equal(loginCalls(log).length, 1, 'no second login');
  assert.equal(modeOf(configPath), 0o600);
});

test('[rb-166.1] a re-mint replacing a 0644 config leaves it 0600', async () => {
  const { configPath } = fresh();
  writeConfig(configPath, 'stale-token');
  chmodSync(configPath, 0o644);
  const r = await localHostLogin({ server: url, configPath });
  assert.equal(r.minted, true);
  assert.equal(modeOf(configPath), 0o600);
});

// --- part file and lock ----------------------------------------------------------------------

test('[rb-166.1] a leftover part file of this process is gone after a successful login', async () => {
  const { configPath } = fresh();
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(ownPart(configPath), 'leftover\n');
  await localHostLogin({ server: url, configPath });
  assert.deepEqual(partsBeside(configPath), []);
  assert.ok(readFileSync(configPath, 'utf8').includes(tokenLine('tok-1')));
});

test('[rb-166.1] a failed spacetime login leaves no part file and no config', async () => {
  const { configPath } = fresh();
  process.env.MR_FAKE_LOGIN_FAIL = '1';
  try {
    await assert.rejects(localHostLogin({ server: url, configPath }));
  } finally {
    delete process.env.MR_FAKE_LOGIN_FAIL;
  }
  assert.deepEqual(partsBeside(configPath), []);
  assert.equal(existsSync(configPath), false);
});

test('[rb-166.1] a lock that another process holds when the login ends is left in place', async () => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  process.env.MR_FAKE_LOCK_OVERWRITE = lock;
  try {
    await localHostLogin({ server: url, configPath });
  } finally {
    delete process.env.MR_FAKE_LOCK_OVERWRITE;
  }
  assert.equal(existsSync(lock) ? readFileSync(lock, 'utf8') : null, '1');
  rmSync(lock, { force: true });
});

// Positive control: the login's own lock is released.
test('[rb-166.1] the login releases its own lock', async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  assert.equal(existsSync(`${configPath}.lock`), false);
});

test('[rb-166.1] a lock left by a dead process is broken and the login proceeds', async () => {
  const { configPath } = fresh();
  writeLock(`${configPath}.lock`, await deadPid());
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
  assert.equal(mints().length, 1);
});

test('[rb-166.1] a lock held by a live process for under 60 s is waited on until it is removed', async () => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  // pid 1 is always alive.
  writeLock(lock, 1);
  let settled = false;
  const p = localHostLogin({ server: url, configPath }).finally(() => {
    settled = true;
  });
  await sleep(500);
  assert.equal(settled, false, 'the login waited on the held lock');
  assert.equal(mints().length, 0, 'nothing was minted while the lock was held');
  rmSync(lock);
  const r = await p;
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
});

test('[rb-166.1] a lock older than 60 s is broken even when its pid is alive', async () => {
  const { configPath } = fresh();
  writeLock(`${configPath}.lock`, 1, 61_000);
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
});

// --- stale-lock takeover through the break mutex ---------------------------------------------

// The break mutex a waiter holds while it breaks a stale lock: `<configPath>.lock.break`,
// holding its owner's pid.
const breakFile = (configPath) => `${configPath}.lock.break`;

const textOrNull = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);

test('[rb-166.1] a stale lock beside a break mutex held by a live process is not broken, and the login waits until the mutex is removed', async () => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  const dead = await deadPid();
  writeLock(lock, dead);
  // pid 1 is always alive.
  writeLock(breakFile(configPath), 1);
  let settled = false;
  const p = localHostLogin({ server: url, configPath }).finally(() => {
    settled = true;
  });
  try {
    await sleep(500);
    assert.equal(settled, false, 'the login waited on the held break mutex');
    assert.equal(mints().length, 0, 'nothing was minted while the mutex was held');
    assert.equal(textOrNull(lock), String(dead), 'the stale lock was left in place');
    assert.equal(textOrNull(breakFile(configPath)), '1', 'the live mutex was left in place');
    rmSync(breakFile(configPath));
    const r = await p;
    assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
    assert.equal(mints().length, 1);
  } finally {
    rmSync(breakFile(configPath), { force: true });
    rmSync(lock, { force: true });
    await p.catch(() => {});
  }
});

for (const [label, holder] of [
  ['a dead process', async () => ({ pid: await deadPid(), ageMs: 0 })],
  ['a live process over 60 s ago', async () => ({ pid: 1, ageMs: 61_000 })],
]) {
  test(`[rb-166.1] a stale lock beside a break mutex left by ${label} is cleared with the mutex, and the login proceeds`, async () => {
    const { configPath } = fresh();
    const lock = `${configPath}.lock`;
    writeLock(lock, await deadPid());
    const { pid, ageMs } = await holder();
    writeLock(breakFile(configPath), pid, ageMs);
    const r = await localHostLogin({ server: url, configPath });
    assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
    assert.equal(mints().length, 1);
    assert.equal(existsSync(breakFile(configPath)), false, 'the break mutex is gone');
    assert.equal(existsSync(lock), false, 'the lock is released');
  });
}

test('[rb-166.1] a lock judged stale but taken by a live holder before the break mutex frees is not broken', async () => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  writeLock(lock, await deadPid());
  writeLock(breakFile(configPath), 1);
  let settled = false;
  // The call judges the dead-pid lock stale and meets the held mutex before it first waits.
  const p = localHostLogin({ server: url, configPath }).finally(() => {
    settled = true;
  });
  try {
    // A live process takes the lock over (rewritten in place: same inode, new pid and mtime),
    // then the mutex frees.
    writeLock(lock, 1);
    rmSync(breakFile(configPath));
    await sleep(500);
    assert.equal(settled, false, 'the login waited on the live holder');
    assert.equal(mints().length, 0, 'nothing was minted while the live holder held the lock');
    assert.equal(textOrNull(lock), '1', "the live holder's lock was not broken");
    rmSync(lock);
    const r = await p;
    assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
    assert.equal(existsSync(breakFile(configPath)), false, 'the break mutex is gone');
  } finally {
    rmSync(breakFile(configPath), { force: true });
    rmSync(lock, { force: true });
    await p.catch(() => {});
  }
});

// Wraps node:fs `openSync` and `rmSync` (live in the helper's named imports after
// syncBuiltinESMExports): `onBreakCreate` runs once, just before the break mutex is created
// exclusively; `onBreakRemove` once, just before it is first removed. Returns the restorer.
function hookBreakMutex(configPath, { onBreakCreate = () => {}, onBreakRemove = () => {} }) {
  const realOpen = fsModule.openSync;
  const realRm = fsModule.rmSync;
  const mutex = breakFile(configPath);
  let created = false;
  let removed = false;
  fsModule.openSync = (path, flags, ...rest) => {
    if (!created && path === mutex && flags === 'wx') {
      created = true;
      onBreakCreate();
    }
    return realOpen(path, flags, ...rest);
  };
  fsModule.rmSync = (path, ...rest) => {
    if (!removed && path === mutex) {
      removed = true;
      onBreakRemove();
    }
    return realRm(path, ...rest);
  };
  syncBuiltinESMExports();
  return () => {
    fsModule.openSync = realOpen;
    fsModule.rmSync = realRm;
    syncBuiltinESMExports();
  };
}

const lockState = (lock) => {
  if (!existsSync(lock)) return null;
  const st = statSync(lock);
  return { ino: st.ino, mtimeMs: st.mtimeMs, text: readFileSync(lock, 'utf8') };
};

test('[rb-166.1] a lock a live process takes over between the stale judgement and the break is not removed by the break', async () => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  writeLock(lock, await deadPid());
  // Inside the window with no await: pid 1 (always alive) rewrites the lock in place, newer mtime.
  const restore = hookBreakMutex(configPath, {
    onBreakCreate: () => {
      writeLock(lock, 1);
      const at = Date.now() / 1000 + 10;
      utimesSync(lock, at, at);
    },
  });
  let settled = false;
  let p;
  try {
    p = localHostLogin({ server: url, configPath }).finally(() => {
      settled = true;
    });
    await sleep(500);
    assert.equal(settled, false, 'the login waited on the live holder');
    assert.equal(mints().length, 0, 'nothing was minted while the live holder held the lock');
    assert.equal(textOrNull(lock), '1', "the live holder's lock was not broken");
    rmSync(lock);
    const r = await p;
    assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
    assert.equal(existsSync(breakFile(configPath)), false, 'the break mutex is gone');
  } finally {
    restore();
    rmSync(lock, { force: true });
    await p?.catch(() => {});
  }
});

// Each part of the judged state alone: the lock stays stale, so only that break pass must spare it.
for (const [label, change] of [
  [
    'inode (replaced by a copy)',
    ({ lock, text, at }) => {
      const copy = `${lock}.copy`;
      writeFileSync(copy, text);
      utimesSync(copy, at, at);
      renameSync(copy, lock);
    },
  ],
  [
    'mtime',
    ({ lock, at }) => {
      utimesSync(lock, at + 5, at + 5);
    },
  ],
  [
    'text (another dead pid)',
    ({ lock, at, otherDead }) => {
      writeFileSync(lock, String(otherDead));
      utimesSync(lock, at, at);
    },
  ],
]) {
  test(`[rb-166.1] a stale lock whose ${label} alone changes between the stale judgement and the break survives that break`, async () => {
    const { configPath } = fresh();
    const lock = `${configPath}.lock`;
    const dead = await deadPid();
    const otherDead = await deadPid();
    assert.notEqual(otherDead, dead);
    // Whole seconds, so a restored mtime is exact.
    const at = Math.floor(Date.now() / 1000) - 5;
    writeLock(lock, dead);
    utimesSync(lock, at, at);
    const before = lockState(lock);
    let changed = null;
    let afterBreak;
    const restore = hookBreakMutex(configPath, {
      onBreakCreate: () => {
        change({ lock, text: String(dead), at, otherDead });
        changed = lockState(lock);
      },
      onBreakRemove: () => {
        afterBreak = lockState(lock);
      },
    });
    try {
      const r = await localHostLogin({ server: url, configPath });
      assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
      assert.notEqual(changed, null, 'the lock was changed before the break');
      assert.notDeepEqual(changed, before, 'the change took effect');
      assert.deepEqual(afterBreak, changed, 'the changed lock survived the first break pass');
    } finally {
      restore();
    }
  });
}

// Positive control: the mutex only guards breaking a stale lock; a free lock is taken at once.
test('[rb-166.1] a break mutex held by a live process does not hold up a login when no lock exists', async () => {
  const { configPath } = fresh();
  writeLock(breakFile(configPath), 1);
  try {
    const r = await localHostLogin({ server: url, configPath });
    assert.deepEqual(r, { configPath, minted: true, refusedCopy: null });
    assert.equal(textOrNull(breakFile(configPath)), '1', "a live process's mutex is left in place");
  } finally {
    rmSync(breakFile(configPath), { force: true });
  }
});

// --- part files of dead processes ------------------------------------------------------------

const partOf = (configPath, pid) => `${configPath}.${pid}.part`;

test('[rb-166.1] a part file left by a dead process is gone after a login that mints', async () => {
  const { configPath } = fresh();
  const part = partOf(configPath, await deadPid());
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(part, 'leftover\n');
  const r = await localHostLogin({ server: url, configPath });
  assert.equal(r.minted, true);
  assert.equal(existsSync(part), false);
});

test('[rb-166.1] a part file left by a dead process is gone after a login that keeps the token', async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  const part = partOf(configPath, await deadPid());
  writeFileSync(part, 'leftover\n');
  const r = await localHostLogin({ server: url, configPath });
  assert.equal(r.minted, false);
  assert.equal(existsSync(part), false);
});

// Positive control: a live process's part file may still be written; it is never removed.
test('[rb-166.1] a part file of a live process is left in place by a login', async () => {
  const { configPath } = fresh();
  // pid 1 is always alive.
  const part = partOf(configPath, 1);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(part, 'in progress\n');
  await localHostLogin({ server: url, configPath });
  assert.equal(textOrNull(part), 'in progress\n');
});

// --- an unclear answer to the token check ----------------------------------------------------

for (const status of [403, 500]) {
  test(`[rb-166.1] a token check answered ${status} is refused naming the cli.toml to delete, without a mint`, async () => {
    const { log, configPath } = fresh();
    writeConfig(configPath, 'tok-held');
    const before = readFileSync(configPath);
    stub.checkStatus = status;
    await assert.rejects(localHostLogin({ server: url, configPath }), (e) => {
      assert.ok(e.message.includes(String(status)), e.message);
      assert.ok(e.message.includes(configPath), e.message);
      return true;
    });
    assert.equal(mints().length, 0);
    assert.deepEqual(loginCalls(log), []);
    assert.deepEqual(readFileSync(configPath), before);
  });
}

// --- CLI -----------------------------------------------------------------------------------

test('[rb-166.1] the CLI given a loopback server logs in to its per-host config and prints the home', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  const r = await run([CLI, url], { env: cliEnv(state, log) });
  assert.equal(r.code, 0, r.stderr);
  const env = { XDG_STATE_HOME: state };
  assert.equal(r.stdout.trim(), hostConfigHome(url, env));
  assert.ok(readFileSync(hostConfigPath(url, env), 'utf8').includes(tokenLine('tok-1')));
  assert.equal(mints().length, 1);
});

test('[rb-166.1] two concurrent CLI children for one host mint once, share one token and print one home', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  stub.mintDelayMs = 300;
  const env = cliEnv(state, log);
  const [a, b] = await Promise.all([run([CLI, url], { env }), run([CLI, url], { env })]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const home = hostConfigHome(url, { XDG_STATE_HOME: state });
  assert.equal(a.stdout.trim(), home);
  assert.equal(b.stdout.trim(), home);
  assert.equal(mints().length, 1);
  assert.equal(loginCalls(log).length, 1);
  assert.ok(
    readFileSync(hostConfigPath(url, { XDG_STATE_HOME: state }), 'utf8').includes(
      tokenLine('tok-1'),
    ),
  );
});

test('[rb-166.1] the CLI given a non-loopback server prints nothing, exits 0 and asks no host', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  const r = await run([CLI, 'maincloud'], { env: cliEnv(state, log) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(stub.requests, []);
  assert.deepEqual(calls(log), []);
  assert.deepEqual(listTree(state), []);
});

// A bare loopback host is neither a nickname nor a URL: refused with the advice to name the
// server `local` or `http://<host>:<port>`. Ports are the stub's, so a stray request is recorded.
for (const [label, spell] of [
  ['127.0.0.1', () => '127.0.0.1'],
  ['localhost', () => 'localhost'],
  ['[::1]', () => '[::1]'],
  ['LOCALHOST:<port>', (port) => `LOCALHOST:${port}`],
  ['127.0.0.1:<port>/', (port) => `127.0.0.1:${port}/`],
  ['[::1]:<port>', (port) => `[::1]:${port}`],
  ['LocalHost/', () => 'LocalHost/'],
]) {
  test(`[rb-166.1] the CLI given the bare loopback ${label} exits 1 with the advice on stderr, prints nothing and asks no host`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const r = await run([CLI, spell(new URL(url).port)], { env: cliEnv(state, log) });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /\blocal\b/, 'the advice names `local`');
    assert.match(r.stderr, /http:\/\//, 'the advice names an http:// URL');
    assert.deepEqual(stub.requests, []);
    assert.deepEqual(calls(log), []);
    assert.deepEqual(listTree(state), []);
  });
}

// A bare loopback host followed by any path is refused the same way.
for (const [label, spell] of [
  ['127.0.0.1:<port>/x', (port) => `127.0.0.1:${port}/x`],
  ['localhost/anything', () => 'localhost/anything'],
  ['[::1]:<port>/v1/x', (port) => `[::1]:${port}/v1/x`],
]) {
  test(`[rb-166.1] the CLI given the bare loopback host with a path ${label} exits 1 with the advice on stderr, prints nothing and asks no host`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const r = await run([CLI, spell(new URL(url).port)], { env: cliEnv(state, log) });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /\blocal\b/, 'the advice names `local`');
    assert.match(r.stderr, /http:\/\//, 'the advice names an http:// URL');
    assert.deepEqual(stub.requests, []);
    assert.deepEqual(calls(log), []);
    assert.deepEqual(listTree(state), []);
  });
}

// Positive controls: names that only look like a loopback host stay on the operator's login.
// (127.0.0.10 and 127.0.0.10:3000/x are other loopback spellings: refused, below.)
for (const server of [
  'locals',
  '127.0.0.1.example.com',
  'localhost.example',
  'localhost.example/x',
]) {
  test(`[rb-166.1] the CLI given ${server} prints nothing and exits 0`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const r = await run([CLI, server], { env: cliEnv(state, log) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.deepEqual(stub.requests, []);
  });
}

test('[rb-166.1] two CLI children waiting on one stale lock mint once and both print the home', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  const lock = `${hostConfigPath(url, { XDG_STATE_HOME: state })}.lock`;
  writeLock(lock, await deadPid());
  stub.mintDelayMs = 300;
  const env = cliEnv(state, log);
  const [a, b] = await Promise.all([run([CLI, url], { env }), run([CLI, url], { env })]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const home = hostConfigHome(url, { XDG_STATE_HOME: state });
  assert.equal(a.stdout.trim(), home);
  assert.equal(b.stdout.trim(), home);
  assert.equal(mints().length, 1);
  assert.equal(loginCalls(log).length, 1);
  assert.equal(existsSync(lock), false, 'the lock is released');
});

test('[rb-166.1] the CLI exits 1 with the refusal on stderr and nothing on stdout when the host refuses an identity', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  stub.mintMode = '500';
  const r = await run([CLI, url], { env: cliEnv(state, log) });
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /500/);
});

// --- owner refusal -------------------------------------------------------------------------

for (const [label, output] of [
  ['pre-publish 403', REFUSAL_PREPUBLISH],
  ['--delete-data reset', REFUSAL_RESET],
]) {
  test(`[rb-166.1] ownerRefusal names the database and that it has another owner for the ${label} refusal`, () => {
    const msg = ownerRefusal(`Build finished.\n${output}\n`, 'mr-db-x', url);
    assert.equal(typeof msg, 'string');
    assert.ok(msg.includes('mr-db-x'), msg);
    assert.ok(msg.includes('has another owner'), msg);
  });
}

test('[rb-166.1] ownerRefusal is null for a publish failure that is not the owner refusal', () => {
  assert.equal(
    ownerRefusal('Error: failed to build module: cargo exited with 101\n', 'mr-db-x', url),
    null,
  );
});

test('[rb-166.1] the CLI --owner-refusal prints the message and exits 0 when stdin holds the refusal', {
  timeout: 30_000,
}, async () => {
  fresh();
  const r = await run([CLI, '--owner-refusal', 'mr-db-x', url], {
    input: `${REFUSAL_PREPUBLISH}\n`,
  });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes('mr-db-x'), r.stdout);
  assert.ok(r.stdout.includes('has another owner'), r.stdout);
});

test('[rb-166.1] the CLI --owner-refusal exits 1 when stdin holds another failure', {
  timeout: 30_000,
}, async () => {
  fresh();
  const r = await run([CLI, '--owner-refusal', 'mr-db-x', url], {
    input: 'Error: failed to build module\n',
  });
  assert.equal(r.code, 1);
  assert.ok(!r.stdout.includes('has another owner'), r.stdout);
});

// --- the overnight runner logs in through the helper ---------------------------------------

test('[rb-166.1] the overnight runner loads scripts/local-host-login.mjs', {
  timeout: 60_000,
}, async () => {
  const { caseDir } = fresh();
  const hook = join(caseDir, 'hooks.mjs');
  writeFileSync(hook, HOOK_JS);
  writeFileSync(join(caseDir, 'hooks-async.mjs'), HOOK_ASYNC_JS);
  const moduleLog = join(caseDir, 'modules.log');
  writeFileSync(moduleLog, '');
  const r = await run(['--import', pathToFileURL(hook).href, RUNNER], {
    env: { ...process.env, MR_MODULE_LOG: moduleLog },
  });
  assert.equal(r.code, 2, `run.mjs with no command should print usage and exit 2: ${r.stderr}`);
  const urls = readFileSync(moduleLog, 'utf8').split('\n');
  assert.ok(
    urls.includes(pathToFileURL(join(ROOT, 'scripts', 'net-experiment', 'rng.mjs')).href),
    'control: the hook did not record the runner module graph',
  );
  assert.ok(
    urls.includes(pathToFileURL(CLI).href),
    `run.mjs does not load scripts/local-host-login.mjs; loaded: ${urls.map((u) => relative(ROOT, u.replace(/^file:\/\//, ''))).join(', ')}`,
  );
});

// Loader hooks for the runner's login seam: run.mjs's import of the helper resolves to a
// recording stand-in, and run.mjs's source gains an export of its Night class under an alias.
const SEAM_HOOK_JS = `import * as mod from 'node:module';
const d = {
  runner: process.env.MR_RUNNER_URL,
  helper: process.env.MR_HELPER_URL,
  fake: process.env.MR_FAKE_HELPER_URL,
};
const SEAM = '\\nexport { Night as __seamNight };\\n';
if (typeof mod.registerHooks === 'function') {
  mod.registerHooks({
    resolve(specifier, context, next) {
      const r = next(specifier, context);
      return r.url === d.helper && context.parentURL === d.runner ? { ...r, url: d.fake } : r;
    },
    load(url, context, next) {
      const r = next(url, context);
      return url === d.runner ? { ...r, source: String(r.source) + SEAM } : r;
    },
  });
} else {
  mod.register(new URL('./seam-async.mjs', import.meta.url), { data: d });
}
`;
const SEAM_ASYNC_JS = `let d;
const SEAM = '\\nexport { Night as __seamNight };\\n';
export function initialize(data) {
  d = data;
}
export async function resolve(specifier, context, next) {
  const r = await next(specifier, context);
  return r.url === d.helper && context.parentURL === d.runner ? { ...r, url: d.fake } : r;
}
export async function load(url, context, next) {
  const r = await next(url, context);
  return url === d.runner ? { ...r, source: String(r.source) + SEAM } : r;
}
`;
// The helper as run.mjs sees it: localHostLogin records its argument and answers; every other
// export is the real helper's.
const fakeHelperJs = (realUrl) => `import { appendFileSync } from 'node:fs';
export * from ${JSON.stringify(realUrl)};
export async function localHostLogin(args) {
  appendFileSync(process.env.MR_FAKE_HELPER_LOG, JSON.stringify(args) + '\\n');
  return { configPath: args.configPath, minted: 'the-helper-answered' };
}
`;
const SEAM_DRIVER_JS = `import { writeFileSync } from 'node:fs';
const { __seamNight: Night } = await import(process.env.MR_RUNNER_URL);
// Importing run.mjs with no command prints its usage and sets exit code 2.
process.exitCode = 0;
const result = await new Night(process.env.MR_RUN_DIR, 'night').login();
writeFileSync(process.env.MR_RESULT, JSON.stringify(result));
`;

test("[rb-166.1] the overnight runner's login is the helper's: it hands the helper its loopback host and run config, and returns the helper's answer", {
  timeout: 60_000,
}, async () => {
  const { caseDir } = fresh();
  writeFileSync(join(caseDir, 'seam.mjs'), SEAM_HOOK_JS);
  writeFileSync(join(caseDir, 'seam-async.mjs'), SEAM_ASYNC_JS);
  const fakeHelper = join(caseDir, 'fake-helper.mjs');
  writeFileSync(fakeHelper, fakeHelperJs(pathToFileURL(CLI).href));
  const driver = join(caseDir, 'driver.mjs');
  writeFileSync(driver, SEAM_DRIVER_JS);
  const runDir = join(caseDir, 'run');
  mkdirSync(runDir);
  const helperLog = join(caseDir, 'helper.log');
  const result = join(caseDir, 'result.json');
  const r = await run(['--import', pathToFileURL(join(caseDir, 'seam.mjs')).href, driver], {
    env: {
      ...process.env,
      MR_RUNNER_URL: pathToFileURL(RUNNER).href,
      MR_HELPER_URL: pathToFileURL(CLI).href,
      MR_FAKE_HELPER_URL: pathToFileURL(fakeHelper).href,
      MR_FAKE_HELPER_LOG: helperLog,
      MR_RUN_DIR: runDir,
      MR_RESULT: result,
    },
  });
  assert.equal(r.code, 0, r.stderr);
  const handed = existsSync(helperLog)
    ? readFileSync(helperLog, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  assert.equal(handed.length, 1, `the helper was called once: ${JSON.stringify(handed)}`);
  assert.equal(isLoopbackServer(handed[0].server), true, handed[0].server);
  assert.equal(handed[0].configPath, join(runDir, 'cli.toml'));
  assert.deepEqual(JSON.parse(readFileSync(result, 'utf8')), {
    configPath: join(runDir, 'cli.toml'),
    minted: 'the-helper-answered',
  });
});

// --- a refused held identity is kept ---------------------------------------------------------

// A refused config holding lines the CLI would not write and no final newline: copied byte-for-byte.
const REFUSED_BYTES = Buffer.from(
  `default_server = "local"\n${tokenLine('refused-token')}\n\n[[server_configs]]\nnickname = "local"\nhost = "127.0.0.1:3000"`,
);

function writeRefusedConfig(configPath, mode = 0o600) {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, REFUSED_BYTES, { mode });
  chmodSync(configPath, mode);
}

test('[wr261204-lh1.1] a held token the host refuses (401) is copied byte-for-byte to <config>.refused-<UTC stamp>', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  await localHostLogin({ server: url, configPath, now: () => NOW, warn: warnSink().warn });
  assert.deepEqual(refusedBeside(configPath), [basename(refusedPath(configPath))]);
  assert.deepEqual(readFileSync(refusedPath(configPath)), REFUSED_BYTES);
});

test('[wr261204-lh1.1] a 401 login resolves naming the copy, and the config holds the newly minted token', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  const r = await localHostLogin({
    server: url,
    configPath,
    now: () => NOW,
    warn: warnSink().warn,
  });
  assert.deepEqual(r, { configPath, minted: true, refusedCopy: refusedPath(configPath) });
  const text = readFileSync(configPath, 'utf8');
  assert.ok(text.includes(tokenLine('tok-1')), text);
  assert.ok(!text.includes('refused-token'), text);
});

test('[wr261204-lh1.1] the refused copy is 0600 even when the refused config was 0644 under a umask of 022', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath, 0o644);
  const umask = process.umask(0o022);
  try {
    await localHostLogin({ server: url, configPath, now: () => NOW, warn: warnSink().warn });
  } finally {
    process.umask(umask);
  }
  assert.equal(modeOf(refusedPath(configPath)), 0o600);
});

test('[wr261204-lh1.1] the copy is stamped in UTC when the local date differs', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  const at = new Date(Date.UTC(2026, 11, 19, 12, 0, 0));
  const savedTz = process.env.TZ;
  process.env.TZ = 'Pacific/Kiritimati';
  try {
    assert.notEqual(at.getDate(), at.getUTCDate(), 'precondition: local and UTC dates differ');
    const r = await localHostLogin({
      server: url,
      configPath,
      now: () => at,
      warn: warnSink().warn,
    });
    assert.equal(r.refusedCopy, `${configPath}.refused-20261219T120000Z`);
  } finally {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  }
});

test('[wr261204-lh1.1] a 401 hands warn exactly one line naming the host, the copy and the config', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  const sink = warnSink();
  await localHostLogin({ server: url, configPath, now: () => NOW, warn: sink.warn });
  assert.deepEqual(sink.lines, [refusedWarning(url, refusedPath(configPath), configPath)]);
});

// The line reports a mint that happened: warn runs once, with the new config already in place.
test('[wr261204-lh1.1] a 401 calls warn once, after the newly minted config is stored', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  const seen = [];
  await localHostLogin({
    server: url,
    configPath,
    now: () => NOW,
    warn: (line) => void seen.push({ line, config: readFileSync(configPath, 'utf8') }),
  });
  assert.equal(seen.length, 1, `warn calls: ${seen.length}`);
  assert.ok(seen[0].config.includes(tokenLine('tok-1')), `config at warn: ${seen[0].config}`);
  assert.ok(!seen[0].config.includes('refused-token'), `config at warn: ${seen[0].config}`);
});

test('[wr261204-lh1.1] a copy name already taken gets -2, and the earlier file is not overwritten', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  writeFileSync(refusedPath(configPath), 'earlier\n', { mode: 0o600 });
  const r = await localHostLogin({
    server: url,
    configPath,
    now: () => NOW,
    warn: warnSink().warn,
  });
  assert.equal(r.refusedCopy, `${refusedPath(configPath)}-2`);
  assert.equal(readFileSync(refusedPath(configPath), 'utf8'), 'earlier\n');
  assert.deepEqual(readFileSync(`${refusedPath(configPath)}-2`), REFUSED_BYTES);
});

test('[wr261204-lh1.1] with the copy name and its -2 both taken, the copy is -3 and neither is overwritten', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  writeFileSync(refusedPath(configPath), 'first\n', { mode: 0o600 });
  writeFileSync(`${refusedPath(configPath)}-2`, 'second\n', { mode: 0o600 });
  const r = await localHostLogin({
    server: url,
    configPath,
    now: () => NOW,
    warn: warnSink().warn,
  });
  assert.equal(r.refusedCopy, `${refusedPath(configPath)}-3`);
  assert.equal(readFileSync(refusedPath(configPath), 'utf8'), 'first\n');
  assert.equal(readFileSync(`${refusedPath(configPath)}-2`, 'utf8'), 'second\n');
  assert.deepEqual(readFileSync(`${refusedPath(configPath)}-3`), REFUSED_BYTES);
});

test('[wr261204-lh1.1] a 401 followed by a mint answering 500 keeps the untouched config and the copy, warns never, and the refusal propagates', async () => {
  const { log, configPath } = fresh();
  writeRefusedConfig(configPath);
  stub.mintMode = '500';
  const sink = warnSink();
  await assert.rejects(
    localHostLogin({ server: url, configPath, now: () => NOW, warn: sink.warn }),
    (e) => {
      assert.match(e.message, /500/);
      return true;
    },
  );
  assert.deepEqual(readFileSync(configPath), REFUSED_BYTES, 'the config is untouched');
  assert.deepEqual(readFileSync(refusedPath(configPath)), REFUSED_BYTES, 'the copy is kept');
  assert.equal(stub.n, 0, 'no identity was issued');
  assert.deepEqual(loginCalls(log), []);
  assert.deepEqual(sink.lines, [], 'nothing was minted, so nothing is warned');
});

test('[wr261204-lh1.1] a 401 followed by a failing spacetime login keeps the untouched config and the copy, and warns never', async () => {
  const { configPath } = fresh();
  writeRefusedConfig(configPath);
  process.env.MR_FAKE_LOGIN_FAIL = '1';
  const sink = warnSink();
  try {
    await assert.rejects(
      localHostLogin({ server: url, configPath, now: () => NOW, warn: sink.warn }),
    );
  } finally {
    delete process.env.MR_FAKE_LOGIN_FAIL;
  }
  assert.deepEqual(readFileSync(configPath), REFUSED_BYTES, 'the config is untouched');
  assert.deepEqual(readFileSync(refusedPath(configPath)), REFUSED_BYTES, 'the copy is kept');
  assert.deepEqual(sink.lines, [], 'no new config was stored, so nothing is warned');
});

// Every path but a 401 on a held token: no copy, no warning, refusedCopy null.
for (const [label, setup, rejects] of [
  [
    'a held token the host accepts',
    async (configPath) => {
      await localHostLogin({ server: url, configPath, warn: () => {} });
    },
    false,
  ],
  ['a first login with no config', async () => {}, false],
  [
    'a held config with no token line',
    async (configPath) => {
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, 'default_server = "maincloud"\n', { mode: 0o600 });
    },
    false,
  ],
  [
    'a held token whose check is answered 503',
    async (configPath) => {
      writeConfig(configPath, 'tok-held');
      stub.checkStatus = 503;
    },
    true,
  ],
]) {
  test(`[wr261204-lh1.1] ${label} writes no refused copy and calls warn never`, async () => {
    const { configPath } = fresh();
    await setup(configPath);
    const sink = warnSink();
    const p = localHostLogin({ server: url, configPath, now: () => NOW, warn: sink.warn });
    if (rejects) {
      await assert.rejects(p);
    } else {
      const r = await p;
      assert.equal(r.refusedCopy, null);
    }
    assert.deepEqual(sink.lines, []);
    assert.deepEqual(refusedBeside(configPath), []);
  });
}

test('[wr261204-lh1.1] the CLI on a refused held token prints the one warning on stderr, keeps the copy and prints the home', {
  timeout: 30_000,
}, async () => {
  const { caseDir, log } = fresh();
  const state = join(caseDir, 'xdg-state');
  const env = { XDG_STATE_HOME: state };
  const configPath = hostConfigPath(url, env);
  writeRefusedConfig(configPath);
  const startSec = Math.floor(Date.now() / 1000) * 1000;
  const r = await run([CLI, url], { env: cliEnv(state, log) });
  const end = Date.now();
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), hostConfigHome(url, env));
  const copies = refusedBeside(configPath);
  assert.equal(copies.length, 1, `one copy: ${copies.join(', ')}`);
  const m = /\.refused-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(copies[0]);
  assert.ok(m, copies[0]);
  const stamped = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  assert.ok(stamped >= startSec && stamped <= end, `stamp ${copies[0]} is the run's wall clock`);
  const copy = join(dirname(configPath), copies[0]);
  assert.deepEqual(readFileSync(copy), REFUSED_BYTES);
  assert.equal(r.stderr, `${refusedWarning(url, copy, configPath)}\n`);
});

// --- every other loopback spelling is refused -------------------------------------------------

// Each spelling, and the port the advice names (the input's, else 3000).
for (const [server, port] of [
  ['127.0.0.2', '3000'],
  ['127.0.0.10', '3000'],
  ['127.0.0.10:3000/x', '3000'],
  ['127.255.255.254:4000', '4000'],
  ['http://127.0.0.2:3000', '3000'],
  ['HTTP://127.0.0.2:3001/', '3001'],
  ['http://127.0.0.2', '3000'],
  ['https://127.1.2.3:3443/v1/x', '3443'],
  ['http://user@127.0.0.2:3000', '3000'],
  ['0.0.0.0', '3000'],
  ['http://0.0.0.0:3000', '3000'],
  ['[::]:5000', '5000'],
  ['http://[::]:3000', '3000'],
  ['http://[::ffff:127.0.0.1]:3000', '3000'],
  ['[::ffff:127.0.0.2]:3001', '3001'],
  ['http://[::FFFF:127.9.9.9]', '3000'],
  ['localhost.', '3000'],
  ['LOCALHOST.:3002/x', '3002'],
  ['http://localhost.:3000', '3000'],
  ['http://0x7f.0.0.2', '3000'],
]) {
  test(`[wr261204-lh1.2] bareLoopbackAdvice(${JSON.stringify(server)}) refuses it, naming http://127.0.0.1:${port}`, () => {
    const advice = bareLoopbackAdvice(server);
    assert.equal(typeof advice, 'string', `no advice for ${server}`);
    assert.ok(advice.includes(`'${server}'`), advice);
    assert.equal(/http:\/\/127\.0\.0\.1:(\d+)/.exec(advice)?.[1], port, advice);
  });
}

// Positive controls: the three accepted loopback spellings stay accepted.
for (const server of [
  'local',
  'http://127.0.0.1:3000',
  'https://127.0.0.1',
  'http://localhost:3000',
  'http://[::1]:3001',
]) {
  test(`[wr261204-lh1.2] ${server} stays accepted: no advice, and loopback`, () => {
    assert.equal(bareLoopbackAdvice(server), null);
    assert.equal(isLoopbackServer(server), true);
  });
}

// Positive controls: non-loopback servers, some only resembling a refused spelling, get no advice.
for (const server of [
  'https://maincloud.spacetimedb.com',
  'http://10.0.0.5:3000',
  'http://128.0.0.1',
  'maincloud',
  'http://127.0.0.2.example.com',
  '1127.0.0.1',
]) {
  test(`[wr261204-lh1.2] ${server} is not loopback and gets no advice`, () => {
    assert.equal(bareLoopbackAdvice(server), null);
    assert.equal(isLoopbackServer(server), false);
  });
}

for (const [label, spell] of [
  ['127.0.0.10', () => '127.0.0.10'],
  ['127.0.0.10:3000/x', () => '127.0.0.10:3000/x'],
  ['http://127.0.0.2:<port>', (port) => `http://127.0.0.2:${port}`],
  ['http://0.0.0.0:<port>', (port) => `http://0.0.0.0:${port}`],
  ['http://[::ffff:127.0.0.1]:<port>', (port) => `http://[::ffff:127.0.0.1]:${port}`],
  ['http://localhost.:<port>', (port) => `http://localhost.:${port}`],
  ['[::]:<port>', (port) => `[::]:${port}`],
]) {
  test(`[wr261204-lh1.2] the CLI given ${label} exits 1 with the advice on stderr and asks no host`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const server = spell(new URL(url).port);
    const advice = bareLoopbackAdvice(server);
    assert.equal(typeof advice, 'string', `no advice for ${server}`);
    const r = await run([CLI, server], { env: cliEnv(state, log) });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, `local-host-login: ${advice}\n`);
    assert.deepEqual(stub.requests, []);
    assert.deepEqual(calls(log), []);
    assert.deepEqual(listTree(state), []);
  });
}

// An accepted loopback host carrying a username or password is refused, naming the plain URL.
for (const [server, port] of [
  ['http://user@127.0.0.1:3000', '3000'],
  ['http://u:p@localhost:3001', '3001'],
  ['http://user@[::1]:3002', '3002'],
]) {
  test(`[wr261204-lh1.2] bareLoopbackAdvice(${JSON.stringify(server)}) refuses the userinfo, naming http://127.0.0.1:${port}`, () => {
    const advice = bareLoopbackAdvice(server);
    assert.equal(typeof advice, 'string', `no advice for ${server}`);
    assert.ok(advice.includes(`'${server}'`), advice);
    assert.equal(/http:\/\/127\.0\.0\.1:(\d+)/.exec(advice)?.[1], port, advice);
  });
}

for (const [label, spell] of [
  ['http://user@127.0.0.1:<port>', (port) => `http://user@127.0.0.1:${port}`],
  ['http://u:p@localhost:<port>', (port) => `http://u:p@localhost:${port}`],
  ['http://user@[::1]:<port>', (port) => `http://user@[::1]:${port}`],
]) {
  test(`[wr261204-lh1.2] the CLI given ${label} exits 1 with the advice on stderr and asks no host`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const server = spell(new URL(url).port);
    const r = await run([CLI, server], { env: cliEnv(state, log) });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, '');
    const advice = bareLoopbackAdvice(server);
    assert.equal(typeof advice, 'string', `no advice for ${server}`);
    assert.equal(r.stderr, `local-host-login: ${advice}\n`);
    assert.deepEqual(stub.requests, []);
    assert.deepEqual(calls(log), []);
    assert.deepEqual(listTree(state), []);
  });
}

// A scheme-less input is read as http://<input> too: a loopback spelling only the parser reveals.
for (const server of [
  '127.1:3000',
  '0x7f.0.0.2:3000',
  '2130706434:3000',
  '[0::0]:3000',
  '127.0.0.2.:3000',
]) {
  test(`[wr261204-lh1.2] bareLoopbackAdvice(${JSON.stringify(server)}) refuses the scheme-less spelling, naming http://127.0.0.1:3000`, () => {
    const advice = bareLoopbackAdvice(server);
    assert.equal(typeof advice, 'string', `no advice for ${server}`);
    assert.ok(advice.includes(`'${server}'`), advice);
    assert.equal(/http:\/\/127\.0\.0\.1:(\d+)/.exec(advice)?.[1], '3000', advice);
  });
}

// Positive controls: scheme-less names that parse to no loopback host get no advice.
for (const server of ['local', 'maincloud', '10.0.0.5:3000', 'example.com']) {
  test(`[wr261204-lh1.2] the scheme-less ${server} gets no advice`, () => {
    assert.equal(bareLoopbackAdvice(server), null);
  });
}

// The input's own port is the one named, read through the CLI.
for (const [label, spell] of [
  ['127.1:<port>', (port) => `127.1:${port}`],
  ['2130706434:<port>', (port) => `2130706434:${port}`],
]) {
  test(`[wr261204-lh1.2] the CLI given the scheme-less ${label} exits 1 naming http://127.0.0.1:<port> and asks no host`, {
    timeout: 30_000,
  }, async () => {
    const { caseDir, log } = fresh();
    const state = join(caseDir, 'xdg-state');
    const port = new URL(url).port;
    const server = spell(port);
    const r = await run([CLI, server], { env: cliEnv(state, log) });
    assert.equal(r.code, 1, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(/http:\/\/127\.0\.0\.1:(\d+)/.exec(r.stderr)?.[1], port, r.stderr);
    assert.deepEqual(stub.requests, []);
    assert.deepEqual(calls(log), []);
    assert.deepEqual(listTree(state), []);
  });
}

// --- the lock wait outlasts staleness -----------------------------------------------------------

// The pid of a process that stays alive until the test ends: a live lock holder.
function liveHolder(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  child.unref();
  t.after(() => {
    child.kill('SIGKILL');
  });
  return child.pid;
}

test('[wr261204-lh1.3] a waiter that starts as a live holder takes the lock breaks it once it turns stale and logs in', {
  timeout: 10_000,
}, async (t) => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  const lockTimes = { pollMs: 20, staleMs: 600 };
  t.after(() => rmSync(lock, { force: true }));
  const start = Date.now();
  writeLock(lock, liveHolder(t));
  utimesSync(lock, start / 1000, start / 1000);
  const p = localHostLogin({ server: url, configPath, lockTimes });
  // Five polls after the waiter starts, a second live holder takes the lock over (an atomic
  // rename, no gap), stamped then: it turns stale only after a wait of staleMs would have ended.
  const takenAt = start + 5 * lockTimes.pollMs;
  await sleep(5 * lockTimes.pollMs);
  const next = `${lock}.next`;
  writeFileSync(next, String(liveHolder(t)));
  utimesSync(next, takenAt / 1000, takenAt / 1000);
  renameSync(next, lock);
  const r = await p;
  const elapsed = Date.now() - start;
  assert.equal(r.minted, true);
  assert.ok(elapsed >= takenAt - start + lockTimes.staleMs, `resolved after ${elapsed} ms`);
  assert.equal(existsSync(lock), false, "the holder's lock is gone");
});

test('[wr261204-lh1.3] a wait shorter than the stale time gives up stating the real wait', {
  timeout: 10_000,
}, async (t) => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  writeLock(lock, liveHolder(t));
  t.after(() => rmSync(lock, { force: true }));
  const lockTimes = { pollMs: 20, staleMs: 2000, waitMs: 300 };
  const start = Date.now();
  await assert.rejects(localHostLogin({ server: url, configPath, lockTimes }), (e) => {
    assert.equal(
      e.message,
      `local-host-login: gave up after ${lockTimes.waitMs / 1000} s waiting for the lock ${lock}`,
    );
    return true;
  });
  assert.ok(Date.now() - start >= lockTimes.waitMs);
  assert.equal(mints().length, 0);
});

test('[wr261204-lh1.3] with waitMs omitted, a lock a live holder keeps fresh is waited on for staleMs plus ten polls, then given up stating that wait', {
  timeout: 10_000,
}, async (t) => {
  const { configPath } = fresh();
  const lock = `${configPath}.lock`;
  writeLock(lock, liveHolder(t));
  // The holder keeps touching its lock, so it never turns stale.
  const touch = setInterval(() => {
    try {
      const at = Date.now() / 1000;
      utimesSync(lock, at, at);
    } catch {
      // Gone: the waiter broke it, which the assertions below report.
    }
  }, 50);
  t.after(() => {
    clearInterval(touch);
    rmSync(lock, { force: true });
  });
  const lockTimes = { pollMs: 20, staleMs: 600 };
  const waitMs = lockTimes.staleMs + 10 * lockTimes.pollMs;
  const start = Date.now();
  await assert.rejects(localHostLogin({ server: url, configPath, lockTimes }), (e) => {
    assert.equal(
      e.message,
      `local-host-login: gave up after ${waitMs / 1000} s waiting for the lock ${lock}`,
    );
    return true;
  });
  assert.ok(Date.now() - start >= waitMs);
  assert.equal(mints().length, 0);
});
