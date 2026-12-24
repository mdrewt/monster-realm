import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { sqlRows } from '../../client/e2e/stdb';
import { shellDriver } from './driver';

// host.spec.ts: the world the Electron app hosts itself, from outside: the app started with
// `--mr-world`, its gate asked over plain sockets, its host seen through /proc and its own files.
//
// ITS WORLD IS NOT THE SHARED ONE: global-setup.ts keeps one host up for the whole run and
// shell.spec.ts joins it. Here the setup publishes a world directory of its own, then stops the
// host that did it, so every host a test sees was started by the app. Nothing reads or writes the
// shared world's environment. Tests run serially, since each opens the same world on the same
// port: each quits its app and waits until no host holds the world's data. Linux only (/proc).
// No fixed sleep: every wait polls a predicate with a bound.

test.skip(shellDriver().shell !== 'electron', 'the bundled host is built in the Electron app only');
test.describe.configure({ mode: 'serial' });

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
const DB = 'mr-desktop-host-e2e';
const APP_ORIGIN = 'mr://app';
const SUBSCRIBE = `/v1/database/${DB}/subscribe`;
const TOKEN_ROUTE = '/v1/identity/websocket-token';
const REFUSAL_LINE = 'this world could not be opened: ';

/** How long the app may take to open the game window. */
const WINDOW_MS = 45_000;
/** How long a join may take to show on the server. */
const JOIN_MS = 30_000;
/** How long an app may take to quit before it is ended by force. */
const QUIT_MS = 20_000;
/** How long a process that was told to stop may take to be gone. */
const GONE_MS = 15_000;
/** How long a refused action is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long an orphaned host must outlive its shell to count as one. */
const ORPHAN_MS = 1_000;
/** How long one request may take. */
const REQUEST_MS = 10_000;

interface Endpoint {
  readonly address: string;
  readonly port: number;
}

interface PreparedWorld {
  readonly dir: string;
  /** The host's data directory: only a host of this world has it on its command line. */
  readonly data: string;
  readonly port: number;
  /** The CLI config home that owns the database. */
  readonly configHome: string;
  /** The `player` table's identities before any app opened the world. */
  readonly players: readonly string[];
}

interface RunningApp {
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
}

interface Answer {
  readonly status: number;
  readonly body: string;
}

let root: string | undefined;
let prepared: PreparedWorld | undefined;

function world(): PreparedWorld {
  if (prepared === undefined) throw new Error('the world was not prepared');
  return prepared;
}

function gate(): Endpoint {
  return { address: '127.0.0.1', port: world().port };
}

function recordPath(): string {
  return join(world().dir, 'host.json');
}

function hostLog(): string {
  return readFileSync(join(world().data, 'logs', 'spacetime-standalone.log'), 'utf8');
}

/** A loopback port nothing listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address !== null
          ? resolve(address.port)
          : reject(new Error('no port was assigned')),
      );
    });
  });
}

/** `spacetimedb-standalone`, from the directory of the `spacetime` CLI on PATH. */
function standaloneBinary(): string {
  const pathKey = 'spacetime Path: ';
  const line = execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
    .split('\n')
    .find((l) => l.startsWith(pathKey));
  if (line === undefined) throw new Error('`spacetime --version` prints no path');
  return join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone');
}

/** Let pending I/O run between two reads of a hold. */
function yieldTurn(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/** Run `check` repeatedly (at least three reads) until `ms` has passed. */
async function holdFor(ms: number, check: (read: number) => void): Promise<void> {
  const until = Date.now() + ms;
  let reads = 0;
  while (reads < 3 || Date.now() < until) {
    check(reads);
    reads += 1;
    await yieldTurn();
  }
}

/** One HTTP request with exactly these headers, beside the ones Node's client writes itself. */
function ask(
  to: Endpoint,
  method: string,
  path: string,
  headers: Readonly<Record<string, string>> = {},
  body?: string,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const asked = httpRequest(
      { host: to.address, port: to.port, method, path, headers: { ...headers }, agent: false },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
      },
    );
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`${method} ${path}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end(body);
  });
}

/** The status a WebSocket upgrade through the gate is answered with; an opened socket is closed. */
function upgradeStatus(path: string, origin: string | undefined): Promise<number> {
  const { address, port } = gate();
  const headers: Record<string, string> = {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    'Sec-WebSocket-Protocol': 'v2.bsatn.spacetimedb',
  };
  if (origin !== undefined) headers.Origin = origin;
  return new Promise((resolve, reject) => {
    const asked = httpRequest({ host: address, port, method: 'GET', path, headers, agent: false });
    asked.on('upgrade', (response, socket) => {
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(response.statusCode ?? 0);
    });
    asked.on('response', (response) => {
      response.on('error', () => undefined);
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`upgrade of ${path}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end();
  });
}

/** The `token` of a JSON answer, or `undefined` when it holds none. */
function tokenOf(body: string): string | undefined {
  try {
    const token = (JSON.parse(body) as { token?: unknown } | null)?.token;
    return typeof token === 'string' && token !== '' ? token : undefined;
  } catch {
    return undefined;
  }
}

/** A token `host` minted itself. */
async function mintedToken(host: Endpoint): Promise<string> {
  const answer = await ask(host, 'POST', '/v1/identity');
  const token = tokenOf(answer.body);
  if (token === undefined) throw new Error(`the host minted no token: HTTP ${answer.status}`);
  return token;
}

const JWT_HEADER = Buffer.from('{"typ":"JWT","alg":"ES256"}').toString('base64url');
const JWT_SIGNATURE = 'A'.repeat(86);

/** A token of a host's own shape whose payload names `iss`; its signature is not a real one. */
function jwtNaming(iss: unknown, signature = JWT_SIGNATURE): string {
  const payload = {
    hex_identity: 'c2'.repeat(32),
    sub: randomUUID(),
    iss,
    aud: ['spacetimedb'],
    iat: Math.floor(Date.now() / 1000),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${JWT_HEADER}.${encoded}.${signature}`;
}

function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error('the process did not start');
  return child.pid;
}

/** The state and parent pid of `pid`, or `undefined` when there is no such process. */
function procState(pid: number): { state: string; parent: number } | undefined {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return undefined;
  }
  const [state = '', parent = ''] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state, parent: Number(parent) };
}

/** Whether `pid` runs: an exited process its parent has not reaped yet does not. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  const state = procState(pid)?.state;
  return state !== undefined && state !== 'Z';
}

function commandLine(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    // A process that ended, or one this user may not read.
    return [];
  }
}

/** Every process whose command line holds the world's data directory. */
function worldHosts(): number[] {
  const { data } = world();
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => commandLine(pid).some((arg) => arg.includes(data)));
}

/** The pid the shell recorded for the open world's host. */
function recordedPid(): number {
  const { pid } = JSON.parse(readFileSync(recordPath(), 'utf8')) as { pid?: unknown };
  if (typeof pid !== 'number') throw new Error(`${recordPath()} names no pid`);
  return pid;
}

/** Where the host `pid` listens, from its command line. */
function listenAddress(pid: number): Endpoint {
  const args = commandLine(pid);
  const value = args[args.indexOf('--listen-addr') + 1] ?? '';
  const match = /^(127\.\d+\.\d+\.\d+):(\d+)$/.exec(value);
  if (!args.includes('--listen-addr') || match === null) {
    throw new Error(`process ${pid} names no loopback listen address: ${args.join(' ')}`);
  }
  return { address: match[1] ?? '', port: Number(match[2]) };
}

/** The `player` table's identities, read as the database's owner. */
function playerIdentities(host: Endpoint, configHome: string): string[] {
  const table = execFileSync(
    'spacetime',
    ['sql', '-s', `http://${host.address}:${host.port}`, DB, 'SELECT * FROM player'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
    },
  );
  return sqlRows(table, 'player table').map((row) => row.identity ?? '');
}

function appArguments(userDataDir: string): string[] {
  return [MAIN, `--user-data-dir=${userDataDir}`, `--mr-world=${world().dir}`];
}

function freshUserDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'mr-desktop-e2e-'));
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

async function startApp(userDataDir: string): Promise<RunningApp> {
  const app = await _electron.launch({ args: appArguments(userDataDir) });
  return { app, main: app.process() };
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** Quit the app; end it by force when it does not quit (an open error box blocks it). */
async function quitApp({ app, main }: RunningApp): Promise<void> {
  if (hasExited(main)) return;
  await Promise.race([
    app.close().catch(() => undefined),
    sleep(QUIT_MS, undefined, { ref: false }),
  ]);
  if (!hasExited(main)) main.kill('SIGKILL');
}

/** Wait until no host of the world runs, ending one that stays: the next test opens it again. */
async function endWorldHosts(): Promise<void> {
  try {
    await expect.poll(worldHosts, { timeout: GONE_MS }).toEqual([]);
  } catch {
    for (const pid of worldHosts()) {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
    await expect.poll(worldHosts, { timeout: GONE_MS }).toEqual([]);
  }
}

/** Start the app on the world with a fresh user-data directory, run `body`, and always quit. */
async function withWorldOpen(body: (running: RunningApp) => Promise<void>): Promise<void> {
  const dir = freshUserDataDir();
  try {
    const running = await startApp(dir);
    try {
      await body(running);
    } finally {
      await quitApp(running);
      await endWorldHosts();
    }
  } finally {
    removeDir(dir);
  }
}

/** The game window, as soon as it exists. */
async function gameWindow({ app }: RunningApp): Promise<Page> {
  const open = (): Page[] => app.windows().filter((page) => !page.isClosed());
  await expect
    .poll(() => open().map((page) => page.url()), {
      message: 'the app opens the game window on its world',
      timeout: WINDOW_MS,
    })
    .toContainEqual(expect.stringContaining(`${APP_ORIGIN}/`));
  const page = open().find((p) => p.url().startsWith(`${APP_ORIGIN}/`));
  if (page === undefined) throw new Error('the game window closed as soon as it opened');
  return page;
}

test.beforeAll(async () => {
  test.setTimeout(240_000);
  const base = mkdtempSync(join(tmpdir(), 'mr-desktop-host-e2e-'));
  root = base;
  const dir = join(base, 'world');
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  const binary = standaloneBinary();
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(binary, HOST_BINARY);

  const setup: Endpoint = { address: '127.0.0.1', port: await freePort() };
  const server = `http://${setup.address}:${setup.port}`;
  const log = openSync(join(base, 'setup-host.log'), 'a');
  const host = spawn(
    binary,
    [
      'start',
      '--data-dir',
      data,
      '--jwt-key-dir',
      join(dir, 'keys'),
      '--listen-addr',
      `${setup.address}:${setup.port}`,
      '--non-interactive',
    ],
    { stdio: ['ignore', log, log] },
  );
  closeSync(log);
  const gone = new Promise<void>((resolve) => host.once('exit', () => resolve()));
  const unstarted = new Promise<never>((_resolve, reject) => host.once('error', reject));
  unstarted.catch(() => undefined);
  let configHome: string;
  let players: string[];
  try {
    const ping = (): Promise<number> =>
      ask(setup, 'GET', '/v1/ping').then(
        (answer) => answer.status,
        () => 0,
      );
    await Promise.race([
      expect.poll(ping, { message: 'the setup host answers', timeout: 60_000 }).toBe(200),
      unstarted,
    ]);
    configHome = execFileSync('node', [join(REPO, 'scripts', 'local-host-login.mjs'), server], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    }).trim();
    if (configHome === '') throw new Error(`the login to ${server} printed no config home`);
    execFileSync(
      'spacetime',
      [
        'publish',
        '-s',
        server,
        '--module-path',
        join(REPO, 'server-module'),
        '--build-options=--features open_join',
        '-y',
        DB,
      ],
      {
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, XDG_CONFIG_HOME: configHome },
      },
    );
    players = playerIdentities(setup, configHome);
  } finally {
    if (host.pid !== undefined) {
      host.kill();
      await gone;
    }
  }
  const port = await freePort();
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ db: DB, port }));
  prepared = { dir, data, port, configHome, players };
});

test.afterAll(async () => {
  if (prepared !== undefined) await endWorldHosts();
  if (root !== undefined) removeDir(root);
});

test('[lpw-12.1] opening a world starts its host and shows the page once the gate answers', async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    const page = await gameWindow(running);
    expect((await ask(gate(), 'GET', '/v1/ping')).status, 'ping through the gate').toBe(200);

    await page.waitForLoadState('load');
    expect(await page.evaluate<unknown>('window.__MR_SHELL_CONFIG__')).toEqual({
      connection: { uri: `ws://127.0.0.1:${world().port}`, db: DB, kind: 'local' },
      host: 'desktop',
    });

    const pid = recordedPid();
    expect(isAlive(pid), 'the recorded host runs').toBe(true);
    expect(procState(pid)?.parent, "the host is the app's own child").toBe(pidOf(running.main));
    expect(worldHosts(), "the recorded host runs on the world's data").toEqual([pid]);
    const host = listenAddress(pid);
    expect(host, 'the host listens elsewhere than the gate').not.toEqual(gate());

    const { configHome, players } = world();
    await expect
      .poll(() => playerIdentities(host, configHome).filter((id) => !players.includes(id)).length, {
        message: 'the page joins the world through the gate',
        timeout: JOIN_MS,
      })
      .toBe(1);
  });
});

test('[lpw-12.2] the gate refuses every route but the WebSocket route and the ping', async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    const host = listenAddress(recordedPid());
    const origin = { Origin: APP_ORIGIN };

    const refused: readonly (readonly [method: string, path: string, body?: string])[] = [
      ['POST', '/v1/identity'],
      ['GET', '/v1/identity/public-key'],
      ['PUT', `/v1/database/${DB}`, 'module'],
      ['POST', `/v1/database/${DB}/sql`],
      ['POST', `/v1/database/${DB}/call/join_game`],
      ['GET', `/v1/database/${DB}/logs`],
      ['GET', `/v1/database/${DB}/schema`],
      ['GET', `/v1/database/${DB}`],
      ['GET', '/v1/ping/'],
    ];
    for (const [method, path, body] of refused) {
      const answer = await ask(gate(), method, path, origin, body);
      expect(answer.status, `${method} ${path} through the gate`).toBe(404);
      expect(tokenOf(answer.body), `${method} ${path} mints no identity`).toBeUndefined();
    }

    // The host itself serves two of them, so it is the gate that refused.
    const minted = await ask(host, 'POST', '/v1/identity', origin);
    expect(minted.status, 'POST /v1/identity straight to the host').toBe(200);
    expect(tokenOf(minted.body), 'the host mints an identity').toBeDefined();
    const key = await ask(host, 'GET', '/v1/identity/public-key', origin);
    expect(key.status, 'the public key straight from the host').toBe(200);
    expect((await ask(gate(), 'GET', '/v1/ping', origin)).status, 'the ping passes').toBe(200);
  });
});

test("[lpw-12.3] the gate refuses a WebSocket upgrade from any origin but the app's", async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    expect(await upgradeStatus(SUBSCRIBE, APP_ORIGIN), "the app's own origin").toBe(101);
    const foreign = [
      'http://evil.example',
      'mr://app.evil',
      'null',
      `http://127.0.0.1:${world().port}`,
      undefined,
    ];
    for (const origin of foreign) {
      expect(await upgradeStatus(SUBSCRIBE, origin), `Origin: ${origin ?? '(none)'}`).toBe(403);
    }
  });
});

test('[lpw-12.4] a token of another issuer or a broken one never reaches the host', async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    const host = listenAddress(recordedPid());
    const askToken = (token: string): Promise<Answer> =>
      ask(gate(), 'POST', TOKEN_ROUTE, { Origin: APP_ORIGIN, Authorization: `Bearer ${token}` });

    // Loopback on a closed port, so a lookup that did happen would leave nothing.
    const gateMarker = `lpw12-gate-${randomUUID()}`;
    const room = 5000 - jwtNaming('localhost', '').length;
    const refused: readonly (readonly [label: string, token: string, statuses: number[]])[] = [
      ['another issuer', jwtNaming(`http://127.0.0.1:9/${gateMarker}`), [401]],
      ['an issuer that is no string', jwtNaming(7), [401]],
      ['an oversized token', jwtNaming('localhost', 'A'.repeat(room)), [401, 431]],
    ];
    for (const [label, token, statuses] of refused) {
      expect(statuses, `${label}, token route`).toContain((await askToken(token)).status);
      const asQuery = await upgradeStatus(`${SUBSCRIBE}?token=${token}`, APP_ORIGIN);
      expect(statuses, `${label}, upgrade`).toContain(asQuery);
    }
    const broken = await askToken(`${JWT_HEADER}.!!!.${JWT_SIGNATURE}`);
    expect(broken.status, 'a payload that is not base64url').toBe(401);

    await holdFor(HOLD_MS, (read) => {
      expect(hostLog(), `read ${read + 1}: no issuer lookup`).not.toContain(gateMarker);
    });

    // The same token shape straight to the host is looked up and logged.
    const directIssuer = `http://127.0.0.1:9/lpw12-direct-${randomUUID()}`;
    await ask(host, 'POST', TOKEN_ROUTE, { Authorization: `Bearer ${jwtNaming(directIssuer)}` });
    await expect
      .poll(hostLog, { message: 'the host logs an issuer lookup', timeout: 10_000 })
      .toContain(`Fetching key for issuer ${directIssuer}`);
    expect(hostLog(), 'no lookup logged before the direct one').not.toContain(gateMarker);

    // The host's own token passes on both routes.
    const accepted = await askToken(await mintedToken(host));
    expect(accepted.status, "the host's own token, token route").toBe(200);
    const short = tokenOf(accepted.body);
    if (short === undefined) throw new Error('the token route answered no token');
    expect(
      await upgradeStatus(`${SUBSCRIBE}?token=${short}`, APP_ORIGIN),
      "the host's own token, upgrade",
    ).toBe(101);
  });
});

test('[lpw-12.5] quitting the shell stops its host and removes the record', async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    const pid = recordedPid();
    expect(isAlive(pid), 'the host runs before the quit').toBe(true);
    await running.app.close();
    await expect
      .poll(() => isAlive(pid), { message: 'the host stops with the shell', timeout: GONE_MS })
      .toBe(false);
    await expect
      .poll(() => existsSync(recordPath()), { message: 'the record goes', timeout: 5_000 })
      .toBe(false);
  });
});

test('[lpw-12.5] a host a killed shell left behind is stopped at the next start', async () => {
  test.setTimeout(180_000);
  const firstDir = freshUserDataDir();
  try {
    const first = await startApp(firstDir);
    try {
      await gameWindow(first);
      const orphan = recordedPid();
      first.main.kill('SIGKILL');
      await expect
        .poll(() => hasExited(first.main), { message: 'the first shell ends', timeout: GONE_MS })
        .toBe(true);
      await holdFor(ORPHAN_MS, () => {
        if (!isAlive(orphan)) throw new Error(`PRECONDITION: host ${orphan} died with its shell`);
      });

      await withWorldOpen(async (second) => {
        await gameWindow(second);
        expect(isAlive(orphan), 'the orphan is gone').toBe(false);
        const replacement = recordedPid();
        expect(replacement, 'the record names a new host').not.toBe(orphan);
        expect(isAlive(replacement), 'the new host runs').toBe(true);
      });
    } finally {
      await quitApp(first);
      await endWorldHosts();
    }
  } finally {
    removeDir(firstDir);
  }
});

interface Identity {
  readonly executable: string;
  readonly startedAt: string;
}

/** Run `body` with a process unrelated to the world, whose record is what `recorded` makes of its
 *  true identity. */
async function withRecordedStranger(
  recorded: (identity: Identity) => Identity,
  body: (pid: number) => Promise<void>,
): Promise<void> {
  // Loaded here, so only the tests that need the module fail without it.
  const { identifyProcess } = await import('../electron/src/host');
  const stranger = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  try {
    const pid = pidOf(stranger);
    const identity = await identifyProcess(pid);
    if (identity === undefined) throw new Error(`process ${pid} has no identity`);
    writeFileSync(recordPath(), JSON.stringify({ pid, ...recorded(identity) }));
    await body(pid);
  } finally {
    stranger.kill('SIGKILL');
    rmSync(recordPath(), { force: true });
  }
}

const MISMATCHES: readonly (readonly [string, (identity: Identity) => Identity])[] = [
  [
    'start time',
    ({ executable, startedAt }) => ({
      executable,
      startedAt: `${startedAt.slice(0, -1)}${startedAt.endsWith('0') ? '1' : '0'}`,
    }),
  ],
  ['executable', ({ executable, startedAt }) => ({ executable: `${executable}-other`, startedAt })],
];

for (const [difference, change] of MISMATCHES) {
  test(`[lpw-12.5] a recorded pid with another ${difference} is left running`, async () => {
    test.setTimeout(90_000);
    await withRecordedStranger(change, async (stranger) => {
      await withWorldOpen(async (running) => {
        await gameWindow(running);
        await holdFor(HOLD_MS, (read) => {
          expect(isAlive(stranger), `read ${read + 1}: the process still runs`).toBe(true);
        });
        expect(recordedPid(), "the record names the world's own host").not.toBe(stranger);
      });
    });
  });
}

test('[lpw-12.5] a recorded pid with the same executable and start time is stopped', async () => {
  test.setTimeout(90_000);
  await withRecordedStranger(
    (identity) => identity,
    async (stranger) => {
      await withWorldOpen(async (running) => {
        await gameWindow(running);
        expect(isAlive(stranger), 'the recorded process is gone').toBe(false);
      });
    },
  );
});

test('[lpw-12.6] a world whose port is taken is refused with the reason and starts nothing', async () => {
  test.setTimeout(120_000);
  const { port } = world();
  // The package's main module is the path of its binary, whatever its types say.
  const electronPath = (await import('electron')).default as unknown as string;
  const dir = freshUserDataDir();
  const holder = createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject);
      holder.listen(port, '127.0.0.1', () => resolve());
    });
    // Not through Playwright, so stderr is read from its first byte; the sandbox is off as
    // Playwright has it on Linux.
    const child = spawn(electronPath, ['--no-sandbox', ...appArguments(dir)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    try {
      let stderr = '';
      child.on('error', (error) => {
        stderr += `the app did not start: ${String(error)}\n`;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      await expect
        .poll(() => stderr, { message: 'the app says why', timeout: WINDOW_MS })
        .toContain(REFUSAL_LINE);
      const reason = (): string =>
        stderr.split('\n').find((line) => line.startsWith(REFUSAL_LINE)) ?? '';
      await expect.poll(reason, { timeout: 5_000 }).toContain('in use');
      expect(reason(), 'the reason names the port').toContain(String(port));

      await holdFor(HOLD_MS, (read) => {
        expect(existsSync(recordPath()), `read ${read + 1}: no record`).toBe(false);
        expect(worldHosts(), `read ${read + 1}: no host`).toEqual([]);
      });
    } finally {
      child.kill('SIGKILL');
      await expect.poll(() => child.pid === undefined || hasExited(child)).toBe(true);
      await endWorldHosts();
    }
  } finally {
    if (holder.listening) await new Promise<void>((resolve) => holder.close(() => resolve()));
    removeDir(dir);
  }

  // The same world opens once the port is free: the port was the reason.
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    expect(worldHosts(), 'the world now has its host').toEqual([recordedPid()]);
  });
});

test("a host that dies under its page takes the page's window and the gate with it", async () => {
  test.setTimeout(150_000);
  await withWorldOpen(async (running) => {
    const page = await gameWindow(running);
    await page.waitForLoadState('load');
    expect((await ask(gate(), 'GET', '/v1/ping')).status, 'the gate answers before').toBe(200);
    const showing = (prefix: string): boolean =>
      running.app.windows().some((p) => !p.isClosed() && p.url().startsWith(prefix));

    process.kill(recordedPid(), 'SIGKILL');
    await expect
      .poll(() => showing(`${APP_ORIGIN}/`), { message: 'the game window goes', timeout: GONE_MS })
      .toBe(false);
    await expect
      .poll(() => showing('mr-shell://app/'), {
        message: 'the launcher window appears',
        timeout: GONE_MS,
      })
      .toBe(true);
    await expect
      .poll(() => existsSync(recordPath()), { message: 'the record goes', timeout: GONE_MS })
      .toBe(false);
    const ping = (): Promise<string> =>
      ask(gate(), 'GET', '/v1/ping').then(
        (answer) => `HTTP ${answer.status}`,
        (error: NodeJS.ErrnoException) => error.code ?? error.message,
      );
    await expect
      .poll(ping, { message: 'nothing listens at the gate', timeout: GONE_MS })
      .toBe('ECONNREFUSED');
  });
});

// Chromium looks up a server off the machine for the dictionary of each language a session
// spell-checks in, and a packet capture (docs/local-play.md, section 5) cannot run here.
test("the shell's session spell-checks in no language, so it fetches no dictionary", async () => {
  test.setTimeout(90_000);
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    const languages = await running.app.evaluate(({ session }) =>
      session.defaultSession.getSpellCheckerLanguages(),
    );
    expect(languages, 'the languages the session spell-checks in').toEqual([]);
  });
});
