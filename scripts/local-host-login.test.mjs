// The shared local-host login: a loopback host's own identity, minted over HTTP and stored with
// `spacetime --config-path <part> login --token`, kept while the host accepts it, written whole
// (0600) or not at all, one identity per path under concurrency; the overnight runner loads it.
// Everything runs against an in-process stub host and a recording `spacetime` stand-in on PATH.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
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
// to --config-path (else to $XDG_CONFIG_HOME/spacetime/cli.toml, as the real CLI does), 0644.
const FAKE_JS = `import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from 'node:fs';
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
  if (process.env.MR_FAKE_LOGIN_FAIL === '1') {
    writeFileSync(cfg, 'default_server = "maincloud"\\n');
    process.stderr.write('Error: could not save the config\\n');
    process.exit(1);
  }
  writeFileSync(cfg, 'default_server = "maincloud"\\nspacetimedb_token = "' + rest[2] + '"\\n');
  chmodSync(cfg, 0o644);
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
  assert.deepEqual(r, { configPath, minted: true });
  assert.equal(mints().length, 1);
  assert.deepEqual(calls(log), [
    ['--config-path', `${configPath}.part`, 'login', '--token', 'tok-1'],
  ]);
});

test('[rb-166.1] a fresh login renames the config into place holding the minted token, mode 0600, no .part left', async () => {
  const { configPath } = fresh();
  await localHostLogin({ server: url, configPath });
  assert.ok(readFileSync(configPath, 'utf8').includes(tokenLine('tok-1')));
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal(existsSync(`${configPath}.part`), false);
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
  assert.deepEqual(r, { configPath, minted: false });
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
  const r = await localHostLogin({ server: url, configPath });
  assert.deepEqual(r, { configPath, minted: true });
  assert.deepEqual(
    checks().map((c) => c.auth),
    ['Bearer stale-token'],
  );
  assert.equal(mints().length, 1);
  assert.deepEqual(loginCalls(log), [
    ['--config-path', `${configPath}.part`, 'login', '--token', 'tok-1'],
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
