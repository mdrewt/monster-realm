// `just publish` over a database that holds data must re-seed it as the owner: after the publish
// the recipe calls `sync_content` on the same database with the CLI's own identity, and a refused
// call fails the recipe. These tests RUN the real recipes with recording stand-ins for the
// `spacetime` CLI (and cargo, wasm-pack, npm) first on PATH, and an in-process identity host on a
// free loopback port: no test reaches a real SpacetimeDB host.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FORBIDDEN_REDUCERS } from './scripts/verify-release-reducers.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const JUSTFILE = join(ROOT, 'justfile');
const DB = 'lpw3-sentinel-db-7f3a';
const REFUSAL = 'Error: Response text: sync_content: caller is not the module owner';
// What the CLI prints when another identity owns the database (P3, spacetime 2.16.1).
const OWNER_REFUSAL =
  `Error: Pre-publish check failed with status 403 Forbidden: c200${'b'.repeat(60)} ` +
  `is not authorized to perform action on database c200${'a'.repeat(60)}`;
const PLAYTEST_DB = 'rb166-playtest-sentinel';
const LOAD_DB = 'monster-realm-load-zones-rb166';
const SMOKE_DB = 'rb166-smoke-sentinel';
const OWNER_WORDS = 'has another owner';

// The per-process part file a login writes, `<config>.<pid>.part`, with its pid read as PID: the
// helper is a child process whose pid the test cannot know.
const PID = 'PID';
const partOf = (arg) => arg.replace(/(cli\.toml)\.[1-9][0-9]*\.part$/, `$1.${PID}.part`);

// One record per invocation in $MR_FAKE_LOG: the tool, `cfg=<XDG_CONFIG_HOME>`, then each
// argument, tab-separated.
const recordLine = (tool) => [
  `tab="$(printf '\\t')"`,
  `line="${tool}\${tab}cfg=\${XDG_CONFIG_HOME-}"`,
  'for a in "$@"; do line="$line$tab$a"; done',
  `printf '%s\\n' "$line" >> "$MR_FAKE_LOG"`,
];

// The `spacetime` stand-in. It dispatches past a leading `--config-path X`; `login --token T`
// writes the token line to that path (else under $XDG_CONFIG_HOME); `publish` refuses as the CLI
// does for a database another identity owns when MR_FAKE_PUBLISH_REFUSE=1, else exits
// $MR_FAKE_PUBLISH_EXIT; `server ping` answers online (unreachable when MR_FAKE_PING_DOWN=1); a
// refused `call` prints the CLI's refusal;
// `describe`/`sql` exit $MR_FAKE_DESCRIBE_EXIT (default 1, which ends the playtest recipes there).
const STAND_IN = [
  '#!/bin/sh',
  ...recordLine('spacetime'),
  'cfgpath=""',
  'if [ "$1" = "--config-path" ]; then cfgpath="$2"; shift 2; fi',
  'case "$1" in',
  '  login)',
  '    tok=""; prev=""',
  '    for a in "$@"; do if [ "$prev" = "--token" ]; then tok="$a"; fi; prev="$a"; done',
  '    target="${cfgpath:-$XDG_CONFIG_HOME/spacetime/cli.toml}"',
  '    mkdir -p "$(dirname "$target")"',
  `    printf 'default_server = "maincloud"\\nspacetimedb_token = "%s"\\n' "$tok" > "$target"`,
  '    exit 0 ;;',
  '  publish)',
  '    if [ "${MR_FAKE_PUBLISH_REFUSE:-0}" = 1 ]; then',
  `      echo '${OWNER_REFUSAL}' >&2`,
  '      exit 1',
  '    fi',
  '    exit "${MR_FAKE_PUBLISH_EXIT:-0}" ;;',
  '  build) exit 0 ;;',
  '  server)',
  '    if [ "$2" = ping ] && [ "${MR_FAKE_PING_DOWN:-0}" = 1 ]; then',
  '      echo "Error: error sending request: connection refused" >&2; exit 1',
  '    fi',
  '    if [ "$2" = ping ]; then echo "Server is online: $3"; exit 0; fi',
  '    exit 97 ;;',
  '  call)',
  '    if [ "${MR_FAKE_CALL_EXIT:-0}" -ne 0 ]; then',
  `      echo '${REFUSAL}' >&2`,
  '    fi',
  '    exit "${MR_FAKE_CALL_EXIT:-0}" ;;',
  '  describe|sql) exit "${MR_FAKE_DESCRIBE_EXIT:-1}" ;;',
  'esac',
  'exit 97',
  '',
].join('\n');

const recorderOf = (tool, ...tail) => ['#!/bin/sh', ...recordLine(tool), ...tail, ''].join('\n');
const RECORDERS = {
  spacetime: STAND_IN,
  cargo: recorderOf('cargo', 'exit 0'),
  'wasm-pack': recorderOf('wasm-pack', 'exit 0'),
  // A Playwright summary line, so an e2e shard reads as passed.
  npm: recorderOf('npm', "echo '  1 passed (1.0s)'", 'exit 0'),
};

// The identity host: `POST /v1/identity` mints `tok-<n>`; `POST /v1/identity/websocket-token`
// answers 200 for a Bearer token it minted and 401 otherwise. Records every request. A
// `mintStatus` other than 200 refuses every mint with that status.
async function startStub({ mintStatus = 200 } = {}) {
  const minted = new Set();
  const requests = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/v1/identity' && mintStatus !== 200) {
        res.writeHead(mintStatus);
        res.end('refused');
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/identity') {
        const token = `tok-${minted.size + 1}`;
        minted.add(token);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ identity: `c200${'0'.repeat(60)}`, token }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/identity/websocket-token') {
        const auth = req.headers.authorization ?? '';
        if (auth.startsWith('Bearer ') && minted.has(auth.slice('Bearer '.length))) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ token: 'ws-token' }));
        } else {
          res.writeHead(401);
          res.end('Invalid token: InvalidSignature');
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    mints: () => minted.size,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  };
}

async function withStub(body, options = {}) {
  const stub = await startStub(options);
  try {
    return await body(stub);
  } finally {
    await stub.close();
  }
}

// `just <recipe>` as an async child (a blocking spawn would starve the in-process stub).
function spawnJust(args, { cwd, env }) {
  return new Promise((done, fail) => {
    const child = spawn('just', ['--justfile', JUSTFILE, '--working-directory', cwd, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d) => {
      stderr += d;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      fail(new Error(`could not run \`just\`: ${e.message}`));
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      done({ status, signal, stdout, stderr });
    });
  });
}

// Run `just <recipe>` against `stub` (STDB_SERVER = its URL unless `server` names another), with
// a scratch XDG_CONFIG_HOME (the operator's default config) and a scratch XDG_STATE_HOME unless
// `state` shares one. `cwd: 'scratch'` runs in a fresh directory holding copies of the scripts the
// recipe runs there, a `client/` and a stand-in game-core source; `cwd: 'root'` runs in the repo
// (recipes that run nested `just`, or repo scripts). Returns the status, output and records:
// `spacetime` is the `spacetime` records without the tool name, `[cfg=…, ...argv]`.
async function runRecipe(
  recipe,
  {
    stub,
    server = stub.url,
    state = null,
    cwd = 'scratch',
    env: extra = {},
    publishExit = 0,
    publishRefuse = false,
    callExit = 0,
  },
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rb166-just-')));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [tool, text] of Object.entries(RECORDERS)) {
      writeFileSync(join(bin, tool), text);
      chmodSync(join(bin, tool), 0o755);
    }
    const xdg = join(dir, 'xdg-config');
    mkdirSync(xdg);
    const stateHome = state ?? join(dir, 'xdg-state');
    const work = join(dir, 'work');
    mkdirSync(join(work, 'scripts'), { recursive: true });
    for (const name of ['local-host-login.mjs', 'smoke-republish.sh']) {
      const from = join(ROOT, 'scripts', name);
      if (existsSync(from)) copyFileSync(from, join(work, 'scripts', name));
    }
    mkdirSync(join(work, 'client'));
    mkdirSync(join(work, 'game-core', 'src'), { recursive: true });
    writeFileSync(
      join(work, 'game-core', 'src', 'lib.rs'),
      'pub const CONTENT_VERSION: u32 = 7;\n',
    );
    const targetDir = join(dir, 'target');
    const devWasm = join(targetDir, 'wasm32-unknown-unknown', 'release');
    mkdirSync(devWasm, { recursive: true });
    writeFileSync(join(devWasm, 'monster_realm_module.wasm'), 'wasm');
    const log = join(dir, 'tools.log');
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (
        k.startsWith('JUST_') ||
        k.startsWith('MR_') ||
        k.startsWith('STDB_') ||
        k.startsWith('VITE_') ||
        k.startsWith('XDG_') ||
        k === 'CARGO_TARGET_DIR'
      ) {
        continue;
      }
      env[k] = v;
    }
    Object.assign(
      env,
      {
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        STDB_SERVER: server,
        VITE_STDB_DB: DB,
        // Fail closed: a real spacetime CLI reached instead of the stand-in holds no identity.
        XDG_CONFIG_HOME: xdg,
        XDG_STATE_HOME: stateHome,
        XDG_DATA_HOME: join(dir, 'xdg-data'),
        CARGO_TARGET_DIR: targetDir,
        MR_FAKE_LOG: log,
        MR_FAKE_PUBLISH_EXIT: String(publishExit),
        MR_FAKE_PUBLISH_REFUSE: publishRefuse ? '1' : '0',
        MR_FAKE_CALL_EXIT: String(callExit),
      },
      extra,
    );
    const result = await spawnJust([recipe], { cwd: cwd === 'root' ? ROOT : work, env });
    assert.notEqual(result.status, null, `just was killed by ${result.signal}`);
    const records = existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => line.split('\t').map(partOf))
      : [];
    const home = join(stateHome, 'monster-realm', `127.0.0.1_${stub.port}`);
    const hostConfig = join(home, 'spacetime', 'cli.toml');
    return {
      ...result,
      server,
      xdg,
      home,
      targetDir,
      records,
      spacetime: records.filter((r) => r[0] === 'spacetime').map((r) => r.slice(1)),
      hostConfigText: existsSync(hostConfig) ? readFileSync(hostConfig, 'utf8') : null,
      defaultConfigWritten: existsSync(join(xdg, 'spacetime')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The first login to a host: the token the host minted, stored into the per-host config's
// per-process `.part` file (`cli.toml.<pid>.part`, the helper's pid read as PID), run under the
// operator's (scratch) XDG_CONFIG_HOME.
const loginRecord = (run, token = 'tok-1') => [
  `cfg=${run.xdg}`,
  '--config-path',
  join(run.home, 'spacetime', `cli.toml.${PID}.part`),
  'login',
  '--token',
  token,
];

// The config a record ran under: the per-host home on a loopback server, the operator's otherwise.
const cfgOf = (run, loopback = true) => `cfg=${loopback ? run.home : run.xdg}`;

const isLogin = (rec) => rec.includes('login');

// The whole publish argument list, exactly: the server named, the database named, the data kept
// (no `-c` / `--delete-data` in any spelling), and the build told to enable `open_join`: the
// module the dev loop publishes admits players with no account only because the publish names
// that feature.
const publishRecord = (run, loopback = true) => [
  cfgOf(run, loopback),
  'publish',
  '-s',
  run.server,
  '--module-path',
  'server-module',
  '--build-options=--features open_join',
  DB,
];
const callRecord = (run, loopback = true) => [
  cfgOf(run, loopback),
  'call',
  '-s',
  run.server,
  DB,
  'sync_content',
];

function assertPublishOf(args, run) {
  assert.deepEqual(args, publishRecord(run));
}

// Run `just publish` against a fresh identity host, with the stand-in answering `publish` and
// `call` with the given codes.
function runPublish({ publishExit = 0, callExit = 0 } = {}) {
  return withStub(async (stub) => {
    const run = await runRecipe('publish', { stub, publishExit, callExit });
    return { ...run, calls: run.spacetime };
  });
}

test('after a publish that succeeds, just publish calls sync_content on the same database as the publishing identity', async () => {
  const run = await runPublish();
  const { status, stderr, calls } = run;
  assert.equal(status, 0, `just publish failed: ${stderr}`);
  assert.equal(calls.length, 3, `login, publish, call; got ${JSON.stringify(calls)}`);
  assert.deepEqual(calls[0], loginRecord(run));
  assertPublishOf(calls[1], run);
  assert.deepEqual(calls[2], callRecord(run));
});

test('a refused sync_content makes just publish exit non-zero and shows the refusal', async () => {
  for (const code of [1, 3]) {
    const run = await runPublish({ callExit: code });
    const { status, stderr, calls } = run;
    assert.notEqual(status, 0, `a refusal exiting ${code} must fail the recipe`);
    assert.ok(
      stderr.includes(REFUSAL),
      `the refusal reaches the operator (exit ${code}): ${stderr}`,
    );
    assert.equal(
      calls.length,
      3,
      `login, publish, call (exit ${code}), got ${JSON.stringify(calls)}`,
    );
    assert.deepEqual(calls[0], loginRecord(run));
    assertPublishOf(calls[1], run);
    assert.deepEqual(calls[2], callRecord(run));
  }
});

test('a failed publish is not followed by a sync_content call', async () => {
  const run = await runPublish({ publishExit: 1 });
  const { status, calls } = run;
  assert.notEqual(status, 0, 'a failed publish fails the recipe');
  assert.equal(calls.length, 2, `only the login and the publish ran, got ${JSON.stringify(calls)}`);
  assert.deepEqual(calls[0], loginRecord(run));
  assertPublishOf(calls[1], run);
});

// ---------------------------------------------------------------------------
// A loopback server is published to with the identity that host issued, kept in one CLI
// config per host under $XDG_STATE_HOME/monster-realm/; a non-loopback server keeps the
// operator's login.
// ---------------------------------------------------------------------------

test('[rb-166.2] just publish logs in to the loopback host into its per-host config, not the default config', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('publish', { stub });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.spacetime, [loginRecord(run), publishRecord(run), callRecord(run)]);
    assert.equal(stub.mints(), 1, 'one identity minted');
    assert.match(run.hostConfigText ?? '', /tok-1/, 'the per-host config holds the minted token');
    assert.equal(run.defaultConfigWritten, false, 'the operator config is left untouched');
  });
});

test('[rb-166.2] just publish to a non-loopback server runs on the operator login, naming the server', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('publish', { stub, server: 'maincloud' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.spacetime, [publishRecord(run, false), callRecord(run, false)]);
    assert.deepEqual(stub.requests, [], 'no identity host was asked');
  });
});

test('[rb-166.2] a second worktree reuses the host config: no second login, no second identity', async () => {
  await withStub(async (stub) => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), 'rb166-state-')));
    try {
      const first = await runRecipe('publish', { stub, state, cwd: 'root' });
      assert.equal(first.status, 0, first.stderr);
      assert.deepEqual(first.spacetime, [
        loginRecord(first),
        publishRecord(first),
        callRecord(first),
      ]);
      const second = await runRecipe('publish', { stub, state });
      assert.equal(second.status, 0, second.stderr);
      assert.deepEqual(second.spacetime, [publishRecord(second), callRecord(second)]);
      assert.equal(stub.mints(), 1, 'one identity for the host');
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });
});

const loadHostPublish = (run, loopback = true) => [
  cfgOf(run, loopback),
  'publish',
  '-s',
  run.server,
  '--bin-path',
  join(
    run.targetDir,
    'load-host',
    'wasm32-unknown-unknown',
    'release',
    'monster_realm_module.wasm',
  ),
  '--delete-data',
  '-y',
  LOAD_DB,
];

test('[rb-166.2] just load-host publishes to the loopback host under its per-host config', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('load-host', { stub, env: { MR_LOAD_HOST_DB: LOAD_DB } });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.spacetime, [loginRecord(run), loadHostPublish(run)]);
    assert.equal(stub.mints(), 1);
  });
});

test('[rb-166.2] just load-host to an allowed remote server runs on the operator login', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('load-host', {
      stub,
      server: 'https://example.invalid',
      env: { MR_LOAD_HOST_DB: LOAD_DB, MR_LOAD_ALLOW_REMOTE: '1' },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.spacetime, [loadHostPublish(run, false)]);
    assert.deepEqual(stub.requests, []);
  });
});

const describeRecord = (run, loopback = true) => [
  cfgOf(run, loopback),
  'describe',
  '--json',
  '-s',
  run.server,
  PLAYTEST_DB,
];

const playtestPublish = (run, ...dataFlags) => [
  cfgOf(run),
  'publish',
  '-s',
  run.server,
  '--module-path',
  'server-module',
  '--build-options=--features open_join',
  ...dataFlags,
  '-y',
  PLAYTEST_DB,
];

const playtestCall = (run) => [cfgOf(run), 'call', '-s', run.server, PLAYTEST_DB, 'sync_content'];

// The preflight needs no identity: it pings on the operator's config, before the login.
const preflightPing = (run) => [cfgOf(run, false), 'server', 'ping', run.server];

// The stand-in's `describe` exits 1, so each playtest recipe ends at its release check.
test('[rb-166.2] just playtest-up runs preflight, build, publish, call and the release check under one login', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('playtest-up', {
      stub,
      cwd: 'root',
      env: { MR_PLAYTEST_DB: PLAYTEST_DB },
    });
    assert.deepEqual(run.spacetime, [
      preflightPing(run),
      loginRecord(run),
      [cfgOf(run), 'build', '--module-path', 'server-module', '--features', 'open_join'],
      playtestPublish(run),
      playtestCall(run),
      describeRecord(run),
    ]);
    assert.equal(stub.mints(), 1);
  });
});

test('[rb-166.2] just playtest-wipe runs preflight, publish, call and the release check under one login', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('playtest-wipe', {
      stub,
      cwd: 'root',
      env: { MR_PLAYTEST_DB: PLAYTEST_DB },
    });
    assert.deepEqual(run.spacetime, [
      preflightPing(run),
      loginRecord(run),
      playtestPublish(run, '--delete-data'),
      playtestCall(run),
      describeRecord(run),
    ]);
    assert.equal(stub.mints(), 1);
  });
});

test('[rb-166.2] just playtest-verify-release describes the module under the per-host config', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('playtest-verify-release', {
      stub,
      cwd: 'root',
      env: { MR_PLAYTEST_DB: PLAYTEST_DB },
    });
    assert.deepEqual(run.spacetime, [loginRecord(run), describeRecord(run)]);
  });
});

test('[rb-166.2] just playtest-verify-release on a non-loopback server runs on the operator login', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('playtest-verify-release', {
      stub,
      server: 'maincloud',
      cwd: 'root',
      env: { MR_PLAYTEST_DB: PLAYTEST_DB },
    });
    assert.deepEqual(run.spacetime, [describeRecord(run, false)]);
    assert.deepEqual(stub.requests, []);
  });
});

test('[rb-166.2] just playtest-report queries under the per-host config', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('playtest-report', {
      stub,
      cwd: 'root',
      env: { MR_PLAYTEST_DB: PLAYTEST_DB },
    });
    assert.equal(run.spacetime.length, 2, JSON.stringify(run.spacetime));
    assert.deepEqual(run.spacetime[0], loginRecord(run));
    const sql = run.spacetime[1];
    assert.deepEqual(sql.slice(0, 7), [
      cfgOf(run),
      'sql',
      '--format',
      'json',
      '-s',
      run.server,
      PLAYTEST_DB,
    ]);
    assert.equal(sql.length, 8, 'then the query alone');
  });
});

test('[rb-166.2] just smoke-republish builds, publishes and calls under the per-host config', async () => {
  await withStub(async (stub) => {
    // The refused join_game call ends the script after its first call.
    const run = await runRecipe('smoke-republish', {
      stub,
      callExit: 1,
      env: { MR_SMOKE_DB: SMOKE_DB },
    });
    assert.deepEqual(run.spacetime, [
      loginRecord(run),
      [cfgOf(run), 'build', '--module-path', 'server-module', '--features', 'open_join'],
      [
        cfgOf(run),
        'publish',
        '-s',
        run.server,
        '--module-path',
        'server-module',
        '--build-options=--features open_join',
        '--delete-data',
        '-y',
        SMOKE_DB,
      ],
      [cfgOf(run), 'call', '-s', run.server, SMOKE_DB, 'join_game', '"SmokePlayer"'],
    ]);
    assert.equal(stub.mints(), 1);
  });
});

test('[rb-166.3] just e2e-shards logs in once before it starts the shards, and every shard runs under the per-host config', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('e2e-shards', { stub, env: { MR_E2E_SHARDS: '2' } });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.deepEqual(run.spacetime, [loginRecord(run)], 'one login, no other spacetime call');
    const loginAt = run.records.findIndex((r) => r[0] === 'spacetime' && isLogin(r));
    const npm = run.records.filter((r) => r[0] === 'npm');
    assert.equal(npm.length, 2, `two shards: ${JSON.stringify(run.records)}`);
    const firstNpm = run.records.findIndex((r) => r[0] === 'npm');
    assert.ok(loginAt >= 0 && loginAt < firstNpm, 'the login ran before any shard started');
    for (const shard of npm) assert.equal(shard[1], cfgOf(run), `shard env: ${shard.join(' ')}`);
    assert.equal(stub.mints(), 1);
  });
});

// A bare loopback spelling is neither a nickname nor a URL: the helper refuses it, so the recipe
// never falls through to the operator's login.
test('[rb-166.2] just publish to a bare loopback host:port stops before any spacetime call', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('publish', { stub, server: `127.0.0.1:${stub.port}` });
    assert.notEqual(run.status, 0, 'a bare loopback server fails the recipe');
    assert.deepEqual(run.spacetime, [], 'no spacetime call ran');
    assert.deepEqual(stub.requests, [], 'no identity host was asked');
  });
});

// A login refused by the host (mint answered 500) ends the recipe before any spacetime call.
for (const [recipe, env, cwd] of [
  ['publish', {}, 'scratch'],
  ['load-host', { MR_LOAD_HOST_DB: LOAD_DB }, 'scratch'],
  ['smoke-republish', { MR_SMOKE_DB: SMOKE_DB }, 'scratch'],
  ['playtest-verify-release', { MR_PLAYTEST_DB: PLAYTEST_DB }, 'root'],
  ['playtest-report', { MR_PLAYTEST_DB: PLAYTEST_DB }, 'root'],
  ['e2e-shards', { MR_E2E_SHARDS: '2' }, 'scratch'],
]) {
  test(`[rb-166.2] just ${recipe} whose login fails runs no spacetime call`, async () => {
    await withStub(
      async (stub) => {
        const run = await runRecipe(recipe, { stub, cwd, env });
        assert.notEqual(run.status, 0, 'a failed login fails the recipe');
        assert.ok(stub.requests.includes('POST /v1/identity'), 'the login asked the host');
        assert.deepEqual(run.spacetime, [], 'no spacetime call ran');
        assert.deepEqual(
          run.records.filter((r) => r[0] === 'npm'),
          [],
          'no e2e shard started',
        );
      },
      { mintStatus: 500 },
    );
  });
}

for (const recipe of ['playtest-up', 'playtest-wipe']) {
  // The preflight runs first, so only its ping precedes the failed login.
  test(`[rb-166.2] just ${recipe} whose login fails has run only the preflight ping`, async () => {
    await withStub(
      async (stub) => {
        const run = await runRecipe(recipe, {
          stub,
          cwd: 'root',
          env: { MR_PLAYTEST_DB: PLAYTEST_DB },
        });
        assert.notEqual(run.status, 0, 'a failed login fails the recipe');
        assert.ok(stub.requests.includes('POST /v1/identity'), 'the login asked the host');
        assert.deepEqual(run.spacetime, [preflightPing(run)]);
      },
      { mintStatus: 500 },
    );
  });

  // A stopped host gets the preflight's own guidance, and no login is tried.
  test(`[rb-166.2] just ${recipe} on a host that does not answer fails in the preflight, before any login`, async () => {
    await withStub(async (stub) => {
      const run = await runRecipe(recipe, {
        stub,
        cwd: 'root',
        env: { MR_PLAYTEST_DB: PLAYTEST_DB, MR_FAKE_PING_DOWN: '1' },
      });
      assert.notEqual(run.status, 0, 'an unanswered ping fails the recipe');
      assert.ok(run.stderr.includes('playtest-preflight'), run.stderr);
      assert.deepEqual(run.spacetime, [preflightPing(run)], 'the ping, and no login');
      assert.deepEqual(stub.requests, [], 'no identity host was asked');
    });
  });
}

// A publish another identity owns fails naming the database, with no new identity, no retry and
// no delete.
const OWNER_CASES = [
  ['publish', {}, DB, 'scratch'],
  ['load-host', { MR_LOAD_HOST_DB: LOAD_DB }, LOAD_DB, 'scratch'],
  ['playtest-up', { MR_PLAYTEST_DB: PLAYTEST_DB }, PLAYTEST_DB, 'root'],
  ['playtest-wipe', { MR_PLAYTEST_DB: PLAYTEST_DB }, PLAYTEST_DB, 'root'],
  ['smoke-republish', { MR_SMOKE_DB: SMOKE_DB }, SMOKE_DB, 'scratch'],
];

for (const [recipe, env, db, cwd] of OWNER_CASES) {
  test(`[rb-166.5] just ${recipe} refused by the database's owner fails naming ${db}, without a retry or a delete`, async () => {
    await withStub(async (stub) => {
      const run = await runRecipe(recipe, { stub, cwd, env, publishRefuse: true });
      assert.notEqual(run.status, 0, 'the refusal fails the recipe');
      const lines = `${run.stdout}\n${run.stderr}`.split('\n');
      assert.ok(
        lines.some((l) => l.includes(OWNER_WORDS) && l.includes(db)),
        `a line names ${db} and that it ${OWNER_WORDS}:\n${run.stdout}\n${run.stderr}`,
      );
      const sub = (rec) =>
        rec.find((a, i) => i > 0 && !a.startsWith('-') && rec[i - 1] !== '--config-path');
      assert.equal(run.spacetime.filter(isLogin).length, 1, 'one login');
      assert.equal(run.spacetime.filter((r) => sub(r) === 'publish').length, 1, 'one publish');
      assert.equal(run.spacetime.filter((r) => sub(r) === 'delete').length, 0, 'no delete');
      assert.equal(stub.mints(), 1, 'no second identity');
    });
  });
}

// Positive control: a publish that fails for another reason does not read as another owner.
test('[rb-166.5] a publish failing for another reason is not reported as another owner', async () => {
  const run = await runPublish({ publishExit: 1 });
  assert.notEqual(run.status, 0);
  assert.ok(!`${run.stdout}\n${run.stderr}`.includes(OWNER_WORDS), run.stderr);
});

const NOT_YOUR_LOGIN = 'your login did not publish it';
const FRESH_DATA_DIR = 'fresh data directory';

// On a non-loopback server the publisher is the operator's login, and no host data directory is
// theirs to reset.
test('[rb-166.5] a non-loopback publish refused by the owner says your login did not publish it, without the fresh-data-directory advice', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('publish', { stub, server: 'maincloud', publishRefuse: true });
    assert.notEqual(run.status, 0, 'the refusal fails the recipe');
    const out = `${run.stdout}\n${run.stderr}`;
    assert.ok(
      out.split('\n').some((l) => l.includes(OWNER_WORDS) && l.includes(DB)),
      `a line names ${DB} and that it ${OWNER_WORDS}:\n${out}`,
    );
    assert.ok(out.includes(NOT_YOUR_LOGIN), out);
    assert.ok(!out.includes(FRESH_DATA_DIR), out);
  });
});

// Positive control: on a loopback host the refusal keeps the fresh-data-directory advice.
test('[rb-166.5] a loopback publish refused by the owner still names the fresh data directory', async () => {
  await withStub(async (stub) => {
    const run = await runRecipe('publish', { stub, publishRefuse: true });
    assert.notEqual(run.status, 0);
    const out = `${run.stdout}\n${run.stderr}`;
    assert.ok(out.includes(OWNER_WORDS), out);
    assert.ok(out.includes(FRESH_DATA_DIR), out);
  });
});

// ---------------------------------------------------------------------------
// `just release-module <official|world>` and `just module-profile <wasm>`, run for real with a
// recording stand-in for `cargo` first on PATH. The stand-in writes the wasm fixture the test chose
// where cargo would put the artefact, and records its arguments and the four compiler-flag
// variables it receives. Beside it on PATH, a `spacetime` stand-in answers `--version` with a
// `spacetime Path:` line naming a CLI file in a directory off PATH, where a recording stand-in for
// `spacetimedb-standalone` prints the module definition the test chose; a second recording
// `spacetimedb-standalone` on PATH prints the same definition.
// ---------------------------------------------------------------------------

const RUSTFLAGS_VARS = [
  'RUSTFLAGS',
  'CARGO_BUILD_RUSTFLAGS',
  'CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS',
  'CARGO_ENCODED_RUSTFLAGS',
];

// The compiler-override variables: the compiler cargo invokes and the wrappers around it.
const COMPILER_VARS = ['RUSTC', 'RUSTC_WRAPPER', 'RUSTC_WORKSPACE_WRAPPER'];

// One shell line recording whether `v` reached the stand-in, and its value, into `logVar`.
const recordVar = (v, logVar) =>
  `if [ -n "\${${v}+x}" ]; then printf '%s\\tset\\t%s\\n' ${v} "$${v}" >> "$${logVar}"; ` +
  `else printf '%s\\tunset\\n' ${v} >> "$${logVar}"; fi`;

const CARGO_STAND_IN = [
  '#!/bin/sh',
  'for a in "$@"; do printf \'%s\\t\' "$a" >> "$MR_FAKE_CARGO_LOG"; done',
  'printf \'\\n\' >> "$MR_FAKE_CARGO_LOG"',
  ...RUSTFLAGS_VARS.map((v) => recordVar(v, 'MR_FAKE_CARGO_ENV')),
  ...COMPILER_VARS.map((v) => recordVar(v, 'MR_FAKE_CARGO_COMPILER')),
  'if [ "$MR_FAKE_CARGO_EXIT" -ne 0 ]; then',
  "  echo 'error: could not compile `monster-realm-module`' >&2",
  '  exit "$MR_FAKE_CARGO_EXIT"',
  'fi',
  'dir=""',
  'prev=""',
  'for a in "$@"; do',
  '  if [ "$prev" = "--target-dir" ]; then dir="$a"; fi',
  '  prev="$a"',
  'done',
  'if [ "$1" = "build" ] && [ -n "$dir" ]; then',
  '  mkdir -p "$dir/wasm32-unknown-unknown/release"',
  '  cp "$MR_FAKE_WASM" "$dir/wasm32-unknown-unknown/release/monster_realm_module.wasm"',
  '  exit 0',
  'fi',
  'exit 97',
  '',
].join('\n');

// `spacetime --version` as the CLI prints it, its first line naming the CLI's own file
// (`$MR_FAKE_SPACETIME_CLI`, which need not exist). `MR_FAKE_SPACETIME_VERSION=no-path` drops that
// line; any value but `ok` or `no-path` fails the command. Every other subcommand exits 97.
const SPACETIME_VERSION_STAND_IN = [
  '#!/bin/sh',
  'if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then',
  '  case "$MR_FAKE_SPACETIME_VERSION" in',
  '    ok) printf \'spacetime Path: %s\\n\' "$MR_FAKE_SPACETIME_CLI" ;;',
  '    no-path) ;;',
  "    *) echo 'error: the spacetime CLI could not start' >&2; exit 1 ;;",
  '  esac',
  "  echo 'Commit: 1a2b3c4'",
  "  echo 'spacetimedb tool version 2.12.0; spacetimedb-lib version 2.12.0;'",
  '  exit 0',
  'fi',
  'exit 97',
  '',
].join('\n');

// The definition extractor beside the CLI's file: records its arguments (one invocation per line,
// tab-separated), each release output that exists when it runs, and a copy of the file it is
// handed; then prints `$MR_FAKE_DEF` and exits `$MR_FAKE_DEF_EXIT`.
const EXTRACTOR_STAND_IN = [
  '#!/bin/sh',
  'for a in "$@"; do printf \'%s\\t\' "$a" >> "$MR_FAKE_DEF_LOG"; done',
  'printf \'\\n\' >> "$MR_FAKE_DEF_LOG"',
  'for f in "$MR_FAKE_RELEASE_DIR"/monster-realm-*; do',
  '  if [ -e "$f" ]; then printf \'%s\\n\' "$f" >> "$MR_FAKE_DEF_OUTPUTS"; fi',
  'done',
  'if [ "$#" -eq 2 ] && [ -f "$2" ]; then cp "$2" "$MR_FAKE_DEF_READ"; fi',
  'printf \'%s\' "$MR_FAKE_DEF"',
  'exit "$MR_FAKE_DEF_EXIT"',
  '',
].join('\n');

// An extractor of the same name first on PATH: it records that it ran and answers as the one
// beside the CLI's file does.
const PATH_EXTRACTOR_STAND_IN = [
  '#!/bin/sh',
  'for a in "$@"; do printf \'%s\\t\' "$a" >> "$MR_FAKE_PATH_DEF_LOG"; done',
  'printf \'\\n\' >> "$MR_FAKE_PATH_DEF_LOG"',
  'printf \'%s\' "$MR_FAKE_DEF"',
  'exit "$MR_FAKE_DEF_EXIT"',
  '',
].join('\n');

// --- module definitions as `spacetimedb-standalone extract-schema <wasm>` prints them: one JSON
// object, each section an object whose one key is its kind.

const reducerDef = (name) => ({
  source_name: name,
  params: { elements: [] },
  visibility: { ClientCallable: [] },
  ok_return_type: { Product: { elements: [] } },
  err_return_type: { String: [] },
});

const DEF_SECTIONS = [
  { Typespace: { types: [{ Product: { elements: [] } }] } },
  { Types: [] },
  { Tables: [] },
  { Reducers: [reducerDef('join_game'), reducerDef('sync_content')] },
  { Views: [] },
  { Schedules: [] },
  { LifeCycleReducers: [] },
  { ExplicitNames: { entries: [] } },
];

const definitionOf = (...sections) => JSON.stringify({ V10: { sections } });

// A clean definition carrying empty HTTP sections, which the check passes: a build may carry
// them empty, and the 2.16.1 build carries none, with the crate's `unstable` feature on or off.
const CLEAN_DEF = definitionOf(...DEF_SECTIONS, { HttpHandlers: [] }, { HttpRoutes: [] });

// --- wasm fixtures: the 8-byte header, then custom sections (id 0, LEB128 size, LEB128 name
// length, name, payload).

function leb128(n) {
  const out = [];
  let rest = n;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    out.push(byte);
  } while (rest !== 0);
  return Buffer.from(out);
}

function customSection(name, payload) {
  const nameBytes = Buffer.from(name, 'utf8');
  const body = Buffer.concat([leb128(nameBytes.length), nameBytes, Buffer.from(payload, 'utf8')]);
  return Buffer.concat([Buffer.from([0x00]), leb128(body.length), body]);
}

const WASM_HEADER = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

// A section longer than 127 bytes ahead of the profile, so its size takes two LEB128 bytes.
// Section names a wasm engine gives a meaning to (`name`, `producers`) are avoided.
const PADDING = customSection('fixture.padding', 'p'.repeat(300));

function wasmOf(...sections) {
  return Buffer.concat([WASM_HEADER, PADDING, ...sections, customSection('fixture.trailer', 'z')]);
}

const profileSection = (text) => customSection('mr_build_profile', text);

// A non-custom section: its id byte, the LEB128 size of the payload, the payload bytes.
function sectionOf(id, payload) {
  const body = Buffer.from(payload);
  return Buffer.concat([Buffer.from([id]), leb128(body.length), body]);
}

// A wasm name: its LEB128 byte length, then its UTF-8 bytes.
function wasmName(text) {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([leb128(bytes.length), bytes]);
}

// A type section with one `() -> ()` function type, then an import section with one function
// import of that type per `[module, name]` pair.
function importSections(...pairs) {
  const entries = pairs.map(([module, name]) =>
    Buffer.concat([wasmName(module), wasmName(name), Buffer.from([0x00, 0x00])]),
  );
  return [
    sectionOf(1, [0x01, 0x60, 0x00, 0x00]),
    sectionOf(2, Buffer.concat([leb128(pairs.length), ...entries])),
  ];
}

// The host call a published module must not import.
const SCHEDULE_IMMEDIATE = 'volatile_nonatomic_schedule_immediate';
const NOT_WASM = Buffer.from('not a wasm module');

const PRODUCTION_ISSUER = `https:${'//'}auth.monster-realm.invalid/`;
const OFFICIAL_TEXT =
  'profile=official\nenforces_ownership=true\ndev_reducers=false\n' +
  `login_issuer=${PRODUCTION_ISSUER}\n`;
const WORLD_TEXT = 'profile=world\nenforces_ownership=true\ndev_reducers=false\n';
const GOOD = {
  official: wasmOf(profileSection(OFFICIAL_TEXT)),
  world: wasmOf(profileSection(WORLD_TEXT)),
};

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function buildArgs(profile, targetRoot) {
  return [
    'build',
    '--locked',
    '-p',
    'monster-realm-module',
    '--release',
    '--target',
    'wasm32-unknown-unknown',
    '--no-default-features',
    '--features',
    profile,
    '--target-dir',
    `${targetRoot}/release-module/${profile}`,
  ];
}

// Every file under `root`, as a path relative to it.
const listFiles = (root, rel = '') =>
  readdirSync(join(root, rel), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(root, join(rel, entry.name)) : [join(rel, entry.name)],
  );

// Run `just <args>` from a fresh temp dir with the cargo and spacetime stand-ins first on PATH.
// `wasm` is what the cargo stand-in builds; `env(dir)` adds variables; `preseed` writes a good
// artefact where a release build would land before the recipe runs, and `leftover` the bytes of
// one where a default build lands. `def` and `defExit` are what the definition extractor prints
// and exits with; `spacetimeVersion` is `ok`, `no-path` or `fail`. Returns everything the
// assertions need, read before the temp dir is removed.
function runJust(
  args,
  {
    wasm = null,
    cargoExit = 0,
    env: extra = () => ({}),
    preseed = null,
    leftover = null,
    def = CLEAN_DEF,
    defExit = 0,
    spacetimeVersion = 'ok',
  } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'acs6-just-')));
  try {
    const install = (path, text) => {
      writeFileSync(path, text);
      chmodSync(path, 0o755);
    };
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    install(join(bin, 'cargo'), CARGO_STAND_IN);
    install(join(bin, 'spacetime'), SPACETIME_VERSION_STAND_IN);
    install(join(bin, 'spacetimedb-standalone'), PATH_EXTRACTOR_STAND_IN);
    // The CLI's own directory, off PATH.
    const cliDir = join(dir, 'spacetime-cli');
    mkdirSync(cliDir);
    install(join(cliDir, 'spacetimedb-standalone'), EXTRACTOR_STAND_IN);
    const fixture = join(dir, 'fixture.wasm');
    if (wasm) writeFileSync(fixture, wasm);
    if (preseed) {
      const built = join(
        dir,
        'target',
        'release-module',
        preseed.profile,
        'wasm32-unknown-unknown',
        'release',
      );
      mkdirSync(built, { recursive: true });
      writeFileSync(join(built, 'monster_realm_module.wasm'), preseed.wasm);
    }
    if (leftover) {
      const built = join(dir, 'target', 'wasm32-unknown-unknown', 'release');
      mkdirSync(built, { recursive: true });
      writeFileSync(join(built, 'monster_realm_module.wasm'), leftover);
    }
    const log = join(dir, 'cargo.log');
    const envLog = join(dir, 'cargo.env');
    const compilerLog = join(dir, 'cargo.compiler');
    const defLog = join(dir, 'extractor.log');
    const pathDefLog = join(dir, 'extractor-on-path.log');
    const defOutputs = join(dir, 'extractor.outputs');
    const defRead = join(dir, 'extractor.read');
    const extraEnv = extra(dir);
    const targetRoot = extraEnv.CARGO_TARGET_DIR ?? join(dir, 'target');
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (
        k.startsWith('JUST_') ||
        k === 'CARGO_TARGET_DIR' ||
        RUSTFLAGS_VARS.includes(k) ||
        COMPILER_VARS.includes(k)
      ) {
        continue;
      }
      env[k] = v;
    }
    Object.assign(
      env,
      {
        PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
        MR_FAKE_CARGO_LOG: log,
        MR_FAKE_CARGO_ENV: envLog,
        MR_FAKE_CARGO_COMPILER: compilerLog,
        MR_FAKE_CARGO_EXIT: String(cargoExit),
        MR_FAKE_WASM: fixture,
        MR_FAKE_SPACETIME_VERSION: spacetimeVersion,
        MR_FAKE_SPACETIME_CLI: join(cliDir, 'spacetimedb-cli'),
        MR_FAKE_DEF: def,
        MR_FAKE_DEF_EXIT: String(defExit),
        MR_FAKE_DEF_LOG: defLog,
        MR_FAKE_PATH_DEF_LOG: pathDefLog,
        MR_FAKE_DEF_OUTPUTS: defOutputs,
        MR_FAKE_DEF_READ: defRead,
        MR_FAKE_RELEASE_DIR: join(targetRoot, 'release-module'),
      },
      extraEnv,
    );
    const argv = typeof args === 'function' ? args({ dir, fixture }) : args;
    const result = spawnSync(
      'just',
      ['--justfile', JUSTFILE, '--working-directory', dir, ...argv],
      {
        env,
        encoding: 'utf8',
      },
    );
    if (result.error) {
      throw new Error(`could not run \`just\`: ${result.error.message}`);
    }
    assert.notEqual(result.status, null, `just was killed by ${result.signal}`);
    const readCalls = (file) =>
      existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => line.split('\t').slice(0, -1))
        : [];
    const calls = readCalls(log);
    const readRecords = (file) =>
      existsSync(file)
        ? readFileSync(file, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => line.split('\t'))
        : [];
    const flags = readRecords(envLog);
    const compiler = readRecords(compilerLog);
    const outputsUnder = (root, profile) => {
      const copy = join(root, 'release-module', `monster-realm-${profile}.wasm`);
      const sum = `${copy}.sha256`;
      return {
        copyPath: copy,
        copy: existsSync(copy) ? readFileSync(copy) : null,
        sum: existsSync(sum) ? readFileSync(sum, 'utf8') : null,
      };
    };
    return {
      dir,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls,
      flags,
      compiler,
      targetRoot,
      outputs: {
        official: outputsUnder(targetRoot, 'official'),
        world: outputsUnder(targetRoot, 'world'),
      },
      extractions: readCalls(defLog),
      pathExtractions: readCalls(pathDefLog),
      outputsAtExtraction: existsSync(defOutputs)
        ? readFileSync(defOutputs, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
        : [],
      extractedBytes: existsSync(defRead) ? readFileSync(defRead) : null,
      files: listFiles(dir).sort(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const lastLine = (text) => text.trimEnd().split('\n').at(-1);

function assertNoOutputs(run, profile, label) {
  const out = run.outputs[profile];
  assert.equal(out.copy, null, `${label}: no copy of the artefact is written`);
  assert.equal(out.sum, null, `${label}: no .sha256 is written`);
}

function assertAccepted(run, profile, artefact) {
  assert.equal(run.status, 0, `release-module ${profile} failed: ${run.stderr}`);
  const out = run.outputs[profile];
  assert.ok(out.copy, `the copy exists at ${out.copyPath}`);
  assert.ok(out.copy.equals(artefact), 'the copy is byte-identical to the built artefact');
  const hex = sha256(artefact);
  assert.equal(out.sum, `${hex}  monster-realm-${profile}.wasm\n`, 'the .sha256 file');
  assert.equal(
    lastLine(run.stdout),
    `release-module: ${profile} ${hex} ${out.copyPath}`,
    'the last stdout line names the profile, the hash and the absolute path of the copy',
  );
}

for (const bad of ['dev', 'test', 'official,world', '', 'Official', 'official ', 'default']) {
  test(`release-module ${JSON.stringify(bad)} exits 64, says why on stderr and never runs cargo`, () => {
    const run = runJust(['release-module', bad], { wasm: GOOD.official });
    assert.equal(run.status, 64, `exit status for ${JSON.stringify(bad)}: ${run.stderr}`);
    assert.ok(run.stderr.trim().length > 0, 'a line on stderr');
    assert.deepEqual(run.calls, [], 'cargo is never run');
    assertNoOutputs(run, 'official', JSON.stringify(bad));
  });
}

const EXPORTED_FLAGS = {
  RUSTFLAGS: '-C debug-assertions=on',
  CARGO_BUILD_RUSTFLAGS: '--cfg feature="open_join"',
  CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: '--cfg feature="dev_reducers"',
  // Cargo's encoded form separates flags with the unit separator, 0x1f.
  CARGO_ENCODED_RUSTFLAGS: `--cfg${String.fromCharCode(0x1f)}feature="open_join"`,
};

const CLEARED_FLAGS = [
  ['RUSTFLAGS', 'unset'],
  ['CARGO_BUILD_RUSTFLAGS', 'unset'],
  ['CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS', 'unset'],
  ['CARGO_ENCODED_RUSTFLAGS', 'set', ''],
];

// Path-like values a caller could export to swap the compiler cargo runs.
const EXPORTED_COMPILER = {
  RUSTC: '/nonexistent/rustc',
  RUSTC_WRAPPER: '/nonexistent/wrapper',
  RUSTC_WORKSPACE_WRAPPER: '/nonexistent/workspace-wrapper',
};

const CLEARED_COMPILER = [
  ['RUSTC', 'unset'],
  ['RUSTC_WRAPPER', 'unset'],
  ['RUSTC_WORKSPACE_WRAPPER', 'unset'],
];

for (const profile of ['official', 'world']) {
  test(`release-module ${profile} runs one cargo build, the feature alone, compiler flags cleared whatever the caller exported`, () => {
    const run = runJust(['release-module', profile], {
      wasm: GOOD[profile],
      env: () => ({ ...EXPORTED_FLAGS, ...EXPORTED_COMPILER }),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.calls, [buildArgs(profile, 'target')], 'exactly this one cargo command');
    assert.deepEqual(run.flags, CLEARED_FLAGS, 'the compiler-flag variables cargo was handed');
    assert.deepEqual(
      run.compiler,
      CLEARED_COMPILER,
      'the compiler and wrapper variables are unset for cargo',
    );
  });
}

test('release-module official sets CARGO_ENCODED_RUSTFLAGS empty when the caller exported nothing', () => {
  const run = runJust(['release-module', 'official'], { wasm: GOOD.official });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, [buildArgs('official', 'target')]);
  assert.deepEqual(run.flags, CLEARED_FLAGS);
  assert.deepEqual(run.compiler, CLEARED_COMPILER);
});

test('release-module builds into and writes under $CARGO_TARGET_DIR when it is set', () => {
  const run = runJust(['release-module', 'official'], {
    wasm: GOOD.official,
    env: (dir) => ({ CARGO_TARGET_DIR: join(dir, 'shared-target') }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.calls, [buildArgs('official', run.targetRoot)]);
  assertAccepted(run, 'official', GOOD.official);
});

for (const profile of ['official', 'world']) {
  test(`release-module ${profile} accepts a good ${profile} artefact: the copy, its .sha256 and the last stdout line`, () => {
    const run = runJust(['release-module', profile], { wasm: GOOD[profile] });
    assert.equal(run.calls.length, 1, 'one cargo command');
    assertAccepted(run, profile, GOOD[profile]);
  });
}

const OFFICIAL_LINES = [
  'profile=official',
  'enforces_ownership=true',
  'dev_reducers=false',
  `login_issuer=${PRODUCTION_ISSUER}`,
];
const linesText = (lines) => `${lines.join('\n')}\n`;
const officialWith = (i, line) => linesText(OFFICIAL_LINES.map((l, j) => (j === i ? line : l)));

const REFUSALS = [
  ['official', 'no mr_build_profile section', wasmOf()],
  [
    'official',
    'two mr_build_profile sections',
    wasmOf(profileSection(OFFICIAL_TEXT), profileSection(OFFICIAL_TEXT)),
  ],
  ['official', 'profile=test', wasmOf(profileSection(officialWith(0, 'profile=test')))],
  [
    'official',
    'profile=world when official was asked',
    wasmOf(profileSection(linesText(['profile=world', ...OFFICIAL_LINES.slice(1)]))),
  ],
  [
    'world',
    'profile=official when world was asked',
    wasmOf(profileSection(linesText(['profile=official', ...OFFICIAL_LINES.slice(1, 3)]))),
  ],
  [
    'official',
    'enforces_ownership=false',
    wasmOf(profileSection(officialWith(1, 'enforces_ownership=false'))),
  ],
  ['official', 'dev_reducers=true', wasmOf(profileSection(officialWith(2, 'dev_reducers=true')))],
  [
    'official',
    'no enforces_ownership line',
    wasmOf(profileSection(linesText(OFFICIAL_LINES.filter((_, j) => j !== 1)))),
  ],
  [
    'official',
    'no dev_reducers line',
    wasmOf(profileSection(linesText(OFFICIAL_LINES.filter((_, j) => j !== 2)))),
  ],
  [
    'official',
    'official with no issuer',
    wasmOf(profileSection(linesText(OFFICIAL_LINES.slice(0, 3)))),
  ],
  [
    'official',
    'official with two issuers',
    wasmOf(
      profileSection(
        linesText([...OFFICIAL_LINES, `login_issuer=https:${'//'}auth.monster-realm.example/`]),
      ),
    ),
  ],
  [
    'official',
    'official with an http: issuer',
    wasmOf(profileSection(officialWith(3, `login_issuer=http:${'//'}auth.monster-realm.invalid/`))),
  ],
  [
    'world',
    'world with an issuer',
    wasmOf(profileSection(`${WORLD_TEXT}login_issuer=${PRODUCTION_ISSUER}\n`)),
  ],
  [
    'official',
    'a profile=officialx line',
    wasmOf(profileSection(officialWith(0, 'profile=officialx'))),
  ],
  [
    'official',
    'a xprofile=official line',
    wasmOf(profileSection(officialWith(0, 'xprofile=official'))),
  ],
  ...FORBIDDEN_REDUCERS.map((name) => [
    'official',
    `an artefact whose bytes contain ${name}`,
    wasmOf(profileSection(OFFICIAL_TEXT), customSection('reducers', name)),
  ]),
];

for (const [profile, label, artefact] of REFUSALS) {
  test(`release-module ${profile} refuses ${label}, exiting non-zero and writing neither output`, () => {
    const run = runJust(['release-module', profile], { wasm: artefact });
    assert.equal(run.calls.length, 1, `the build ran (${label}): ${JSON.stringify(run.calls)}`);
    assert.notEqual(run.status, 0, `${label} must be refused`);
    assertNoOutputs(run, profile, label);
  });
}

test('release-module fails when cargo fails, even over a good artefact a previous build left', () => {
  const run = runJust(['release-module', 'official'], {
    wasm: GOOD.official,
    cargoExit: 101,
    preseed: { profile: 'official', wasm: GOOD.official },
  });
  assert.equal(run.calls.length, 1, 'the build ran');
  assert.notEqual(run.status, 0, 'a failing cargo fails the recipe');
  assertNoOutputs(run, 'official', 'a failing cargo');
});

// --- the release artefact's module definition, read through the extractor beside the CLI's file.

const PROFILE_TEXT = { official: OFFICIAL_TEXT, world: WORLD_TEXT };

// The artefact the recipe built, as it names it: cargo's target directory, then cargo's path in it.
const builtOf = (run) =>
  `${run.calls[0].at(-1)}/wasm32-unknown-unknown/release/monster_realm_module.wasm`;

// Refused over the definition: the build ran, the recipe exits non-zero and writes neither output,
// a stderr line begins `release-module: refusing <built>: `, and stderr names each line of `named`.
function assertRefusedOverDefinition(run, profile, label, named = []) {
  assert.equal(run.calls.length, 1, `${label}: the build ran: ${JSON.stringify(run.calls)}`);
  assert.notEqual(run.status, 0, `${label}: refused`);
  assertNoOutputs(run, profile, label);
  const prefix = `release-module: refusing ${builtOf(run)}: `;
  assert.ok(
    run.stderr.split('\n').some((line) => line.startsWith(prefix)),
    `${label}: a stderr line begins ${JSON.stringify(prefix)}: ${run.stderr}`,
  );
  for (const line of named) {
    assert.ok(
      run.stderr.includes(line),
      `${label}: stderr names ${JSON.stringify(line)}: ${run.stderr}`,
    );
  }
}

const SECTIONS_WITHOUT_REDUCERS = DEF_SECTIONS.filter((s) => !Object.hasOwn(s, 'Reducers'));

// Definitions that declare what the access design refuses, each with the lines that name it.
const DECLARING_DEFINITIONS = [
  [
    'an HTTP handler',
    definitionOf(
      ...DEF_SECTIONS,
      { HttpHandlers: [{ source_name: 'on_webhook' }] },
      { HttpRoutes: [] },
    ),
    ['HTTP handler `on_webhook`'],
  ],
  [
    'an HTTP route',
    definitionOf(
      ...DEF_SECTIONS,
      { HttpHandlers: [] },
      {
        HttpRoutes: [
          { handler_function: 'on_webhook', method: { Any: [] }, path: '/hooks/payment' },
        ],
      },
    ),
    ['HTTP route `/hooks/payment` to handler `on_webhook`'],
  ],
  [
    'a row filter',
    definitionOf(...DEF_SECTIONS, {
      RowLevelSecurity: [{ sql: 'SELECT * FROM player WHERE identity = :sender' }],
    }),
    ['row filter `SELECT * FROM player WHERE identity = :sender`'],
  ],
  [
    'an HTTP handler inside a submodule',
    definitionOf(...DEF_SECTIONS, {
      Submodules: [
        {
          namespace: 'payments',
          module: { sections: [{ HttpHandlers: [{ source_name: 'on_callback' }] }] },
        },
      ],
    }),
    ['submodule `payments`: HTTP handler `on_callback`'],
  ],
  [
    'a row filter and an HTTP handler',
    definitionOf(
      ...DEF_SECTIONS,
      { RowLevelSecurity: [{ sql: 'SELECT * FROM config' }] },
      { HttpHandlers: [{ source_name: 'on_ping' }] },
    ),
    ['row filter `SELECT * FROM config`', 'HTTP handler `on_ping`'],
  ],
];

// The `runJust` options under which the definition cannot be read.
const UNREADABLE_DEFINITIONS = [
  ['the extractor exits 1 over a clean definition', { defExit: 1 }],
  ['the extractor exits 2 printing nothing', { def: '', defExit: 2 }],
  ['the extractor prints nothing', { def: '' }],
  ['the extractor prints no JSON', { def: 'error: the module did not load' }],
  [
    'a V10 definition with no Reducers section',
    { def: definitionOf(...SECTIONS_WITHOUT_REDUCERS) },
  ],
  [
    'a V10 definition with an empty Reducers section',
    { def: definitionOf(...SECTIONS_WITHOUT_REDUCERS, { Reducers: [] }) },
  ],
  ['a V9 definition', { def: JSON.stringify({ V9: { sections: DEF_SECTIONS } }) }],
  ['spacetime --version prints no Path line', { spacetimeVersion: 'no-path' }],
  ['spacetime --version fails', { spacetimeVersion: 'fail' }],
];

for (const profile of ['official', 'world']) {
  test(`release-module ${profile} refuses an artefact whose definition declares an HTTP handler, route or row filter (lpw-34.6)`, () => {
    for (const [label, def, named] of DECLARING_DEFINITIONS) {
      const run = runJust(['release-module', profile], { wasm: GOOD[profile], def });
      assertRefusedOverDefinition(run, profile, label, named);
    }
  });

  test(`release-module ${profile} refuses when the definition cannot be read (lpw-34.6)`, () => {
    for (const [label, options] of UNREADABLE_DEFINITIONS) {
      const run = runJust(['release-module', profile], { wasm: GOOD[profile], ...options });
      assertRefusedOverDefinition(run, profile, label);
      assert.deepEqual(run.pathExtractions, [], `${label}: no extractor found on PATH runs`);
    }
  });

  test(`release-module ${profile} reads the definition of exactly the built artefact, once (lpw-34.6)`, () => {
    const run = runJust(['release-module', profile], { wasm: GOOD[profile] });
    assertAccepted(run, profile, GOOD[profile]);
    assert.equal(
      run.stdout,
      `release-module: ${profile} ${sha256(GOOD[profile])} ${run.outputs[profile].copyPath}\n`,
      'stdout is the one release line, the definition not echoed',
    );
    assert.equal(run.extractions.length, 1, `one extraction: ${JSON.stringify(run.extractions)}`);
    const [call] = run.extractions;
    assert.equal(call.length, 2, `extract-schema and one path: ${JSON.stringify(call)}`);
    assert.equal(call[0], 'extract-schema');
    assert.equal(
      resolve(run.dir, call[1]),
      resolve(run.dir, builtOf(run)),
      'the extractor reads the artefact cargo built',
    );
    assert.ok(
      run.extractedBytes?.equals(GOOD[profile]),
      'the file handed to the extractor holds the built bytes',
    );
    assert.deepEqual(
      run.outputsAtExtraction,
      [],
      'no release output exists when the definition is read',
    );
    assert.deepEqual(
      run.pathExtractions,
      [],
      'the extractor beside the CLI file runs, never one found on PATH',
    );

    // Under $CARGO_TARGET_DIR the artefact read is the one built there.
    const shared = runJust(['release-module', profile], {
      wasm: GOOD[profile],
      env: (dir) => ({ CARGO_TARGET_DIR: join(dir, 'shared-target') }),
    });
    assertAccepted(shared, profile, GOOD[profile]);
    assert.deepEqual(
      shared.extractions.map((c) => c.map((a, i) => (i === 1 ? resolve(shared.dir, a) : a))),
      [
        [
          'extract-schema',
          join(
            shared.targetRoot,
            'release-module',
            profile,
            'wasm32-unknown-unknown',
            'release',
            'monster_realm_module.wasm',
          ),
        ],
      ],
      'under $CARGO_TARGET_DIR: one extraction, of the artefact built there',
    );
    assert.deepEqual(shared.pathExtractions, [], 'under $CARGO_TARGET_DIR: none from PATH');

    // An artefact the profile and dev-reducer checks refuse is refused before its definition is
    // read: the first of those checks and the last.
    for (const [label, artefact] of [
      ['an artefact with no mr_build_profile section', wasmOf()],
      [
        `an artefact whose bytes contain ${FORBIDDEN_REDUCERS[0]}`,
        wasmOf(
          profileSection(PROFILE_TEXT[profile]),
          customSection('reducers', FORBIDDEN_REDUCERS[0]),
        ),
      ],
    ]) {
      const bad = runJust(['release-module', profile], { wasm: artefact });
      assert.equal(bad.calls.length, 1, `${label}: the build ran`);
      assert.notEqual(bad.status, 0, `${label}: refused`);
      assertNoOutputs(bad, profile, label);
      assert.deepEqual(bad.extractions, [], `${label}: the definition is never read`);
      assert.deepEqual(bad.pathExtractions, [], `${label}: no extractor on PATH runs`);
    }
  });
}

// --- `just module-definition`: the default build's module definition, read the same way.

// The module alone with no feature named (the manifest's `default` is empty), from the committed
// lock file, into `targetRoot`.
const defaultBuildArgs = (targetRoot) => [
  'build',
  '--locked',
  '-p',
  'monster-realm-module',
  '--release',
  '--target',
  'wasm32-unknown-unknown',
  '--target-dir',
  targetRoot,
];

// The artefact of the build that names no feature: the `default` profile, which enforces
// ownership and is no release profile.
const DEFAULT_BUILD = wasmOf(
  profileSection('profile=default\nenforces_ownership=true\ndev_reducers=false\n'),
);

// The default build's artefact under the run's target root.
const defaultBuilt = (run) =>
  join(run.targetRoot, 'wasm32-unknown-unknown', 'release', 'monster_realm_module.wasm');

// The files the harness itself leaves in a run's directory: the fixture and the stand-ins' records,
// and the stand-ins under these two directories.
const HARNESS_FILES = new Set([
  'fixture.wasm',
  'cargo.log',
  'cargo.env',
  'cargo.compiler',
  'extractor.log',
  'extractor-on-path.log',
  'extractor.outputs',
  'extractor.read',
]);
const HARNESS_DIRS = ['bin/', 'spacetime-cli/'];

// Every other file the run left: cargo's artefact, and whatever the recipe wrote.
const leftByRun = (run) =>
  run.files.filter((f) => !HARNESS_FILES.has(f) && !HARNESS_DIRS.some((d) => f.startsWith(d)));

const DEFINITION_LINE = 'module-definition: ';
const DEFINITION_REFUSAL = 'module-definition: refusing ';
const DEFINITION_CLEAN =
  ' declares no HTTP handler, HTTP route or row filter and imports no volatile_nonatomic_schedule_immediate';

// Accepted: exit 0; one extraction, by the extractor beside the CLI's file, of exactly the built
// artefact; the last stdout line names that artefact as clean; no file beside cargo's artefact.
function assertDefinitionClean(run, label, artefact) {
  assert.equal(run.status, 0, `${label}: module-definition failed: ${run.stderr}`);
  const built = defaultBuilt(run);
  assert.equal(
    run.extractions.length,
    1,
    `${label}: one extraction: ${JSON.stringify(run.extractions)}`,
  );
  const [call] = run.extractions;
  assert.equal(call.length, 2, `${label}: extract-schema and one path: ${JSON.stringify(call)}`);
  assert.equal(call[0], 'extract-schema', label);
  assert.equal(
    resolve(run.dir, call[1]),
    built,
    `${label}: the extractor reads the artefact cargo built`,
  );
  assert.ok(
    run.extractedBytes?.equals(artefact),
    `${label}: the file handed to the extractor holds the built bytes`,
  );
  assert.deepEqual(run.pathExtractions, [], `${label}: never an extractor found on PATH`);
  const line = lastLine(run.stdout);
  assert.ok(
    line.startsWith(DEFINITION_LINE) && line.endsWith(DEFINITION_CLEAN),
    `${label}: the last stdout line: ${JSON.stringify(line)}`,
  );
  assert.equal(
    resolve(run.dir, line.slice(DEFINITION_LINE.length, -DEFINITION_CLEAN.length)),
    built,
    `${label}: the last stdout line names the built artefact`,
  );
  assert.deepEqual(
    leftByRun(run),
    [relative(run.dir, built)],
    `${label}: no file written beside cargo's artefact`,
  );
}

// Refused: the build ran, the recipe exits non-zero and writes no file beside cargo's artefact,
// and a stderr line begins `module-definition: refusing <built>: ` and names each of `named`.
function assertDefinitionRefused(run, label, named = []) {
  assert.equal(run.calls.length, 1, `${label}: the build ran: ${JSON.stringify(run.calls)}`);
  assert.notEqual(run.status, 0, `${label}: refused`);
  const built = defaultBuilt(run);
  const refusals = run.stderr.split('\n').filter((l) => {
    if (!l.startsWith(DEFINITION_REFUSAL)) return false;
    const rest = l.slice(DEFINITION_REFUSAL.length);
    const end = rest.indexOf(': ');
    return end > 0 && resolve(run.dir, rest.slice(0, end)) === built;
  });
  assert.ok(
    refusals.length > 0,
    `${label}: a stderr line begins ${JSON.stringify(`${DEFINITION_REFUSAL}<built>: `)}: ${run.stderr}`,
  );
  for (const line of named) {
    assert.ok(
      refusals.some((r) => r.includes(line)),
      `${label}: the refusal names ${JSON.stringify(line)}: ${run.stderr}`,
    );
  }
  assert.deepEqual(
    leftByRun(run),
    [relative(run.dir, built)],
    `${label}: no file written beside cargo's artefact`,
  );
}

test('module-definition builds the module with its default features and reads the definition of exactly that build, once (lpw-34.6)', () => {
  const run = runJust(['module-definition'], { wasm: DEFAULT_BUILD });
  assert.deepEqual(run.calls, [defaultBuildArgs('target')], 'exactly this one cargo command');
  assertDefinitionClean(run, 'the default target directory', DEFAULT_BUILD);

  // A definition with no HTTP section at all reads as clean too.
  const plain = runJust(['module-definition'], {
    wasm: DEFAULT_BUILD,
    def: definitionOf(...DEF_SECTIONS),
  });
  assert.deepEqual(plain.calls, [defaultBuildArgs('target')], 'no HTTP section: the one build');
  assertDefinitionClean(plain, 'no HTTP section', DEFAULT_BUILD);

  const shared = runJust(['module-definition'], {
    wasm: DEFAULT_BUILD,
    env: (dir) => ({ CARGO_TARGET_DIR: join(dir, 'shared-target') }),
  });
  assert.deepEqual(
    shared.calls,
    [defaultBuildArgs(shared.targetRoot)],
    'under $CARGO_TARGET_DIR: exactly this one cargo command',
  );
  assertDefinitionClean(shared, 'under $CARGO_TARGET_DIR', DEFAULT_BUILD);
});

test('module-definition refuses a default build whose definition declares an HTTP handler, route or row filter (lpw-34.6)', () => {
  for (const [label, def, named] of DECLARING_DEFINITIONS) {
    const run = runJust(['module-definition'], { wasm: DEFAULT_BUILD, def });
    assertDefinitionRefused(run, label, named);
  }
});

test('module-definition refuses when the definition cannot be read or the build fails (lpw-34.6)', () => {
  for (const [label, options] of UNREADABLE_DEFINITIONS) {
    const run = runJust(['module-definition'], { wasm: DEFAULT_BUILD, ...options });
    assertDefinitionRefused(run, label);
    assert.deepEqual(run.pathExtractions, [], `${label}: no extractor found on PATH runs`);
  }

  // A failing cargo, over the artefact an earlier default build left: no definition is read.
  const failed = runJust(['module-definition'], {
    wasm: DEFAULT_BUILD,
    cargoExit: 101,
    leftover: DEFAULT_BUILD,
  });
  assert.equal(failed.calls.length, 1, 'a failing cargo: the build ran');
  assert.notEqual(failed.status, 0, 'a failing cargo fails the recipe');
  assert.deepEqual(failed.extractions, [], 'a failing cargo: no definition is read');
  assert.deepEqual(failed.pathExtractions, [], 'a failing cargo: no extractor on PATH runs');
});

// Profile texts the no-feature build must not carry: [label, the section's text, the found lines
// the refusal names].
const NOT_DEFAULT_PROFILES = [
  [
    'the open_join profile',
    'profile=open_join\nenforces_ownership=false\ndev_reducers=false\n',
    ['profile=open_join', 'enforces_ownership=false'],
  ],
  [
    'the test profile',
    'profile=test\nenforces_ownership=false\ndev_reducers=false\n',
    ['profile=test', 'enforces_ownership=false'],
  ],
  [
    'the default profile not enforcing ownership',
    'profile=default\nenforces_ownership=false\ndev_reducers=false\n',
    ['enforces_ownership=false'],
  ],
  [
    'the official profile',
    'profile=official\nenforces_ownership=true\ndev_reducers=false\nlogin_issuer=https://x.invalid/\n',
    ['profile=official'],
  ],
  [
    'the world profile',
    'profile=world\nenforces_ownership=true\ndev_reducers=false\n',
    ['profile=world'],
  ],
  [
    'the dev-enforcing profile',
    'profile=dev-enforcing\nenforces_ownership=true\ndev_reducers=false\n',
    ['profile=dev-enforcing'],
  ],
  [
    'the default profile compiling dev reducers',
    'profile=default\nenforces_ownership=true\ndev_reducers=true\n',
    ['dev_reducers=true'],
  ],
  [
    'the default profile trusting a login issuer',
    'profile=default\nenforces_ownership=true\ndev_reducers=false\nlogin_issuer=https://x.invalid/\n',
    ['login_issuer=https://x.invalid/'],
  ],
  [
    'the default profile with no ownership line',
    'profile=default\ndev_reducers=false\n',
    ['is ["profile=default","dev_reducers=false"]'],
  ],
  [
    'the default profile with CRLF line ends',
    'profile=default\r\nenforces_ownership=true\r\ndev_reducers=false\r\n',
    ['is ["profile=default\\r","enforces_ownership=true\\r","dev_reducers=false\\r"]'],
  ],
  [
    'the default profile with an extra blank line',
    'profile=default\nenforces_ownership=true\ndev_reducers=false\n\n',
    ['is ["profile=default","enforces_ownership=true","dev_reducers=false",""]'],
  ],
  [
    'the default profile with no final line end',
    'profile=default\nenforces_ownership=true\ndev_reducers=false',
    ['is ["profile=default","enforces_ownership=true","dev_reducers=false"], not'],
  ],
  [
    'the default profile with trailing spaces on its last line',
    'profile=default\nenforces_ownership=true\ndev_reducers=false  \n',
    ['"dev_reducers=false  "'],
  ],
];

// Each non-default profile is refused, naming the lines found, before the definition is read.
test('module-definition refuses a no-feature artefact whose build profile is not default and enforcing, naming the profile found rb-165', () => {
  for (const [label, text, named] of NOT_DEFAULT_PROFILES) {
    const run = runJust(['module-definition'], { wasm: wasmOf(profileSection(text)) });
    assertDefinitionRefused(run, label, named);
    assert.deepEqual(run.extractions, [], `${label}: the definition is never read`);
    assert.deepEqual(run.pathExtractions, [], `${label}: no extractor on PATH runs`);
  }
});

// A profile that cannot be read (no section, or two) is refused before the definition is read.
test('module-definition refuses an artefact with no build profile section or two of them rb-165', () => {
  const DEFAULT_TEXT = 'profile=default\nenforces_ownership=true\ndev_reducers=false\n';
  for (const [label, artefact] of [
    ['no mr_build_profile section', wasmOf()],
    [
      'two mr_build_profile sections',
      wasmOf(profileSection(DEFAULT_TEXT), profileSection(DEFAULT_TEXT)),
    ],
  ]) {
    const run = runJust(['module-definition'], { wasm: artefact });
    assertDefinitionRefused(run, label);
    assert.deepEqual(run.extractions, [], `${label}: the definition is never read`);
    assert.deepEqual(run.pathExtractions, [], `${label}: no extractor on PATH runs`);
  }
});

// Positive control: the default, enforcing profile passes and its definition is read.
test('module-definition passes the no-feature artefact carrying the default enforcing profile rb-165', () => {
  const run = runJust(['module-definition'], { wasm: DEFAULT_BUILD });
  assert.deepEqual(run.calls, [defaultBuildArgs('target')], 'exactly this one cargo command');
  assertDefinitionClean(run, 'the default profile', DEFAULT_BUILD);
});

// --- the host calls a built module imports.

// True when one stderr line begins `release-module: refusing <built>: ` and names `name`.
const refusedNaming = (run, name) =>
  run.stderr
    .split('\n')
    .some(
      (line) =>
        line.startsWith(`release-module: refusing ${builtOf(run)}: `) && line.includes(name),
    );

for (const profile of ['official', 'world']) {
  test(`release-module ${profile} refuses a good-profile artefact importing volatile_nonatomic_schedule_immediate rb-161`, () => {
    const artefact = wasmOf(
      profileSection(PROFILE_TEXT[profile]),
      ...importSections(['spacetime_10.0', 'console_log'], ['spacetime_10.0', SCHEDULE_IMMEDIATE]),
    );
    const run = runJust(['release-module', profile], { wasm: artefact });
    assert.equal(run.calls.length, 1, `the build ran: ${JSON.stringify(run.calls)}`);
    assert.notEqual(run.status, 0, 'the import is refused');
    assert.ok(
      refusedNaming(run, SCHEDULE_IMMEDIATE),
      `the refusal names the import: ${run.stderr}`,
    );
    assertNoOutputs(run, profile, 'the forbidden import');
    assert.deepEqual(run.extractions, [], 'the definition is never read');
    assert.deepEqual(run.pathExtractions, [], 'no extractor on PATH runs');
  });

  test(`release-module ${profile} accepts a good-profile artefact importing only console_log rb-161`, () => {
    const artefact = wasmOf(
      profileSection(PROFILE_TEXT[profile]),
      ...importSections(['spacetime_10.0', 'console_log']),
    );
    const run = runJust(['release-module', profile], { wasm: artefact });
    assertAccepted(run, profile, artefact);
  });
}

test('release-module refuses bytes that are not a WebAssembly module with a refusal line rb-161', () => {
  const run = runJust(['release-module', 'official'], { wasm: NOT_WASM });
  assert.equal(run.calls.length, 1, `the build ran: ${JSON.stringify(run.calls)}`);
  assert.notEqual(run.status, 0, 'not a module: refused');
  const prefix = `release-module: refusing ${builtOf(run)}: `;
  assert.ok(
    run.stderr.split('\n').some((line) => line.startsWith(prefix)),
    `a stderr line begins ${JSON.stringify(prefix)}: ${run.stderr}`,
  );
  assertNoOutputs(run, 'official', 'not a module');
});

// The default build's profile, with the given host-call imports.
const defaultBuildImporting = (...pairs) =>
  wasmOf(
    profileSection('profile=default\nenforces_ownership=true\ndev_reducers=false\n'),
    ...importSections(...pairs),
  );

test('module-definition refuses a default build importing volatile_nonatomic_schedule_immediate, before the definition is read rb-161', () => {
  const artefact = defaultBuildImporting(
    ['spacetime_10.0', 'console_log'],
    ['spacetime_10.0', SCHEDULE_IMMEDIATE],
  );
  const run = runJust(['module-definition'], { wasm: artefact });
  assertDefinitionRefused(run, 'the forbidden import', [SCHEDULE_IMMEDIATE]);
  assert.deepEqual(run.extractions, [], 'the definition is never read');
  assert.deepEqual(run.pathExtractions, [], 'no extractor on PATH runs');
});

test('module-definition names the forbidden import even when spacetime --version fails rb-161', () => {
  const artefact = defaultBuildImporting(['spacetime_10.0', SCHEDULE_IMMEDIATE]);
  const run = runJust(['module-definition'], { wasm: artefact, spacetimeVersion: 'fail' });
  assertDefinitionRefused(run, 'the forbidden import, spacetime failing', [SCHEDULE_IMMEDIATE]);
});

test('module-definition passes a default build importing only console_log rb-161', () => {
  const artefact = defaultBuildImporting(['spacetime_10.0', 'console_log']);
  const run = runJust(['module-definition'], { wasm: artefact });
  assertDefinitionClean(run, 'console_log only', artefact);
});

test('module-definition refuses bytes that are not a WebAssembly module rb-161', () => {
  const run = runJust(['module-definition'], { wasm: NOT_WASM });
  assertDefinitionRefused(run, 'not a module');
  assert.deepEqual(run.extractions, [], 'the definition is never read');
  assert.deepEqual(run.pathExtractions, [], 'no extractor on PATH runs');
});

test('module-profile prints the mr_build_profile section bytes exactly and runs no cargo', () => {
  for (const [label, sectionText] of [
    ['official', OFFICIAL_TEXT],
    ['world', WORLD_TEXT],
    ['test', 'profile=test\nenforces_ownership=false\ndev_reducers=true\n'],
  ]) {
    const artefact = wasmOf(profileSection(sectionText));
    const run = runJust(({ fixture }) => ['module-profile', fixture], { wasm: artefact });
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    assert.equal(run.stdout, sectionText, `${label}: stdout is the section, byte for byte`);
    assert.deepEqual(run.calls, [], `${label}: no cargo`);
  }
});

test('module-profile refuses an artefact with no profile section or with two', () => {
  for (const [label, artefact] of [
    ['none', wasmOf()],
    ['two', wasmOf(profileSection(OFFICIAL_TEXT), profileSection(WORLD_TEXT))],
  ]) {
    const run = runJust(({ fixture }) => ['module-profile', fixture], { wasm: artefact });
    assert.notEqual(run.status, 0, `${label}: refused`);
    assert.ok(run.stderr.trim().length > 0, `${label}: a line on stderr`);
  }
});

// ---------------------------------------------------------------------------
// The desktop and server packages: how the host is found and what build.mjs is handed.
// ---------------------------------------------------------------------------

// Records the directory it runs in and each argument, one per line.
const NODE_STAND_IN = '#!/bin/sh\n{ pwd -P; printf \'%s\\n\' "$@"; } >> "$MR_FAKE_LOG"\n';

// Run `just _package <kind>` with stand-ins for `spacetime` and `node`; `version` is the
// `spacetime` stand-in's answer. `handed` is what `node` recorded, null when it did not run.
async function runPackage(kind, version = 'ok') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mr-package-just-')));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'spacetime'), SPACETIME_VERSION_STAND_IN, { mode: 0o755 });
    writeFileSync(join(bin, 'node'), NODE_STAND_IN, { mode: 0o755 });
    const log = join(dir, 'node.log');
    const cliDir = join(dir, 'the cli');
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('JUST_'))),
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      MR_FAKE_LOG: log,
      MR_FAKE_SPACETIME_VERSION: version,
      MR_FAKE_SPACETIME_CLI: join(cliDir, 'spacetimedb-cli'),
    };
    const run = await spawnJust(['_package', kind], { cwd: ROOT, env });
    const handed = existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : null;
    return { ...run, cliDir, handed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const kind of ['desktop', 'server']) {
  test(`_package ${kind} hands build.mjs its directory and the host beside the CLI [rb-193.1]`, async () => {
    const run = await runPackage(kind);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.handed, [
      ROOT,
      'desktop/electron/build.mjs',
      `--${kind}-package=${join(ROOT, 'desktop', 'dist', `monster-realm-${kind}`)}`,
      `--host=${join(run.cliDir, 'spacetimedb-standalone')}`,
    ]);
  });
}

test('_package builds nothing when spacetime --version prints no path [rb-193.1]', async () => {
  // The same run with a path reaches node, so the missing path is what stops it.
  assert.notEqual((await runPackage('desktop')).handed, null);
  const run = await runPackage('desktop', 'no-path');
  assert.ok(run.status > 0, `exit ${run.status}`);
  assert.equal(run.handed, null);
});

// The commands `just` would run for these arguments, as `--dry-run` prints them.
function dryRun(...args) {
  const run = spawnSync('just', ['--justfile', JUSTFILE, '--dry-run', ...args], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(run.status, 0, `${run.error ?? run.stderr}`);
  return run.stderr;
}

for (const [args, kind, module] of [
  [['desktop-package'], 'desktop', 'world'],
  [['server-package'], 'server', 'world'],
  [['desktop-package', 'open_join'], 'desktop', 'open_join'],
]) {
  test(`just ${args.join(' ')} builds the app with the ${module} module, then packages it [rb-193.1]`, () => {
    const printed = dryRun(...args);
    const packaging = dryRun('_package', kind);
    assert.ok(printed.endsWith(packaging), 'the packaging comes last');
    const before = printed
      .slice(0, -packaging.length)
      .split('\n')
      .map((line) => line.trim());
    assert.ok(before.includes(`module='${module}'`), `embeds ${module}`);
    assert.ok(
      before.some((line) => line.startsWith('node electron/build.mjs')),
      'the app is built first',
    );
  });
}
