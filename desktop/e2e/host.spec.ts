import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { sqlRows } from '../../client/e2e/stdb';
import { shellDriver } from './driver';
import { commandLine, hasExited, processesHolding, quitAndCheck, quitApp } from './quit';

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

/** The status a WebSocket upgrade, through the gate unless `to` says otherwise, is answered with;
 *  an opened socket is closed. */
function upgradeStatus(
  path: string,
  origin: string | undefined,
  { address, port }: Endpoint = gate(),
): Promise<number> {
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

function allPids(): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number);
}

/** Every process whose command line holds the world's data directory. */
function worldHosts(): number[] {
  return processesHolding(world().data);
}

/** `top` and every process it started, directly or not, that runs now. */
function processTree(top: number): number[] {
  const parents = allPids().map((pid) => ({ pid, parent: procState(pid)?.parent }));
  const tree = [top];
  // The walk also visits what it adds.
  for (const at of tree) {
    tree.push(...parents.filter(({ parent }) => parent === at).map(({ pid }) => pid));
  }
  return tree;
}

/** What `pid` has open, as its descriptors' link texts; `undefined` when this user may not look. */
function openFiles(pid: number): string[] | undefined {
  const at = `/proc/${pid}/fd`;
  let descriptors: string[];
  try {
    descriptors = readdirSync(at);
  } catch {
    return undefined;
  }
  return descriptors.flatMap((descriptor) => {
    try {
      return [readlinkSync(join(at, descriptor))];
    } catch {
      // Closed since the listing.
      return [];
    }
  });
}

/** The sockets and pipes `pid` holds; none when this user may not look. */
const channelsOf = (pid: number): string[] =>
  (openFiles(pid) ?? []).filter((link) => /^(?:socket|pipe):\[\d+\]$/.test(link));

/** A process as a failure shows it. */
const described = (pid: number): string => `${pid} ${commandLine(pid).join(' ').trim()}`;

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
  const match = /^(127\.0\.0\.1):(\d+)$/.exec(value);
  if (!args.includes('--listen-addr') || match === null) {
    throw new Error(`process ${pid} names no address on 127.0.0.1: ${args.join(' ')}`);
  }
  return { address: match[1] ?? '', port: Number(match[2]) };
}

/** The rows of `table`, read as the database's owner. */
function rowsOf(host: Endpoint, configHome: string, table: string): Record<string, string>[] {
  const printed = execFileSync(
    'spacetime',
    ['sql', '-s', `http://${host.address}:${host.port}`, DB, `SELECT * FROM ${table}`],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, XDG_CONFIG_HOME: configHome },
    },
  );
  return sqlRows(printed, `${table} table`);
}

/** The `player` table's identities, read as the database's owner. */
function playerIdentities(host: Endpoint, configHome: string): string[] {
  return rowsOf(host, configHome, 'player').map((row) => row.identity ?? '');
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
    await quitAndCheck(running, world().data, GONE_MS);
    await expect
      .poll(() => isAlive(pid), { message: 'the host stops with the shell', timeout: GONE_MS })
      .toBe(false);
    await expect
      .poll(() => existsSync(recordPath()), { message: 'the record goes', timeout: 5_000 })
      .toBe(false);
  });
});

test('[lpw-12.5] [lpw-50.5] a host a killed shell left behind is stopped at the next start, and the new one takes its port', async () => {
  test.setTimeout(180_000);
  const firstDir = freshUserDataDir();
  try {
    const first = await startApp(firstDir);
    try {
      await gameWindow(first);
      const orphan = recordedPid();
      const fixed: Endpoint = { address: '127.0.0.1', port: internalPortOnFile() };
      expect(listenAddress(orphan), "PRECONDITION: the orphan has the world's port").toEqual(fixed);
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
        expect(listenAddress(replacement), 'the new host has the same port').toEqual(fixed);
      });
    } finally {
      await quitApp(first);
      await endWorldHosts();
    }
  } finally {
    removeDir(firstDir);
  }
});

test("an app ended by force leaves its world's host alone, which holds none of the app's files [rb-178.1]", async () => {
  test.setTimeout(150_000);
  const userDataDir = freshUserDataDir();
  try {
    const running = await startApp(userDataDir);
    try {
      const page = await gameWindow(running);
      await page.waitForLoadState('load');
      const main = pidOf(running.main);
      const host = recordedPid();
      const hostLine = described(host);
      const tree = processTree(main);
      const appPids = tree.filter((pid) => pid !== host);
      expect(tree, 'PRECONDITION: the host is one of the processes').toContain(host);
      expect(
        appPids.map(described).join('\n'),
        'PRECONDITION: the app has a renderer or a network process',
      ).toMatch(/--type=renderer|network\.mojom\.NetworkService/);
      expect(channelsOf(main), 'PRECONDITION: the app holds sockets or pipes').not.toEqual([]);
      const channels = new Set(appPids.flatMap(channelsOf));

      /** What the host has open that is the app's. */
      const appFilesInHost = (): string[] => {
        const files = openFiles(host);
        if (files === undefined) throw new Error(`the open files of host ${host} cannot be read`);
        return files.filter((link) => channels.has(link) || link.startsWith(`${userDataDir}/`));
      };
      expect(appFilesInHost(), "the app's files the host holds while the app runs").toEqual([]);

      running.main.kill('SIGKILL');
      const left = (): string[] =>
        [...new Set([...tree, ...processesHolding(userDataDir)])].filter(isAlive).map(described);
      await expect
        .poll(left, { message: 'the host alone is left of the app', timeout: GONE_MS })
        .toEqual([hostLine]);
      expect(appFilesInHost(), "the app's files the host holds after the app").toEqual([]);
    } finally {
      await quitApp(running);
      await endWorldHosts();
    }
  } finally {
    removeDir(userDataDir);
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

interface MessageShown {
  readonly title: string;
  readonly text: string;
}

const HOST_STOPPED: MessageShown = {
  title: 'This world has closed',
  text: 'its host stopped; open the world again',
};

/** The frames open in the launcher's page. */
const messagesShown = (launcher: Page): Promise<MessageShown[]> =>
  launcher.evaluate(() =>
    [...document.querySelectorAll('[data-frame]')].map((frame) => ({
      title: frame.querySelector('h2')?.textContent ?? '',
      text: frame.querySelector('p')?.textContent ?? '',
    })),
  );

const expectMessages = (
  launcher: Page,
  wanted: readonly MessageShown[],
  message: string,
): Promise<void> =>
  expect.poll(() => messagesShown(launcher), { message, timeout: GONE_MS }).toEqual(wanted);

test("a host that dies under its page takes the page's window and the gate with it, and the launcher says so until the message is closed [rb-198.5]", async () => {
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

    const launcher = running.app
      .windows()
      .find((p) => !p.isClosed() && p.url().startsWith('mr-shell://app/'));
    if (launcher === undefined) throw new Error('the launcher closed as soon as it opened');
    await launcher.waitForLoadState('load');
    await expectMessages(launcher, [HOST_STOPPED], 'the launcher says why the window went');
    await launcher.reload();
    await expectMessages(launcher, [HOST_STOPPED], 'loaded again before the message was closed');

    await launcher
      .locator('[data-frame] button[data-action="close-message"]')
      .click({ timeout: GONE_MS });
    await expectMessages(launcher, [], 'a click closes the message');
    await launcher.reload();
    const until = Date.now() + HOLD_MS;
    let shown = await messagesShown(launcher);
    while (shown.length === 0 && Date.now() < until) shown = await messagesShown(launcher);
    expect(shown, 'loaded again after the message was closed').toEqual([]);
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

// --- The host's own port ---------------------------------------------------------------------

function worldFile(): string {
  return join(world().dir, 'world.json');
}

/** The internal port `world.json` records. */
function internalPortOnFile(): number {
  const { internalPort } = JSON.parse(readFileSync(worldFile(), 'utf8')) as {
    internalPort?: unknown;
  };
  if (typeof internalPort !== 'number') throw new Error('world.json records no internal port');
  return internalPort;
}

/** The closed world's internal port, after one opening when none is recorded yet. */
async function fixedInternalPort(): Promise<number> {
  if (!readFileSync(worldFile(), 'utf8').includes('internalPort')) {
    await withWorldOpen(async (running) => {
      await gameWindow(running);
    });
  }
  return internalPortOnFile();
}

/** The ports a world's internal port is drawn from. */
async function listedPorts(): Promise<number[]> {
  // Loaded here, so only the tests that need the module fail without it.
  const { INTERNAL_PORTS } = await import('../electron/src/host');
  return [...INTERNAL_PORTS];
}

/** Whether 127.0.0.1 at `port` can be listened on now. */
function canListen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

async function freeListedPorts(): Promise<number[]> {
  const free: number[] = [];
  for (const port of await listedPorts()) if (await canListen(port)) free.push(port);
  return free;
}

/** The payload of a token, or `undefined` when `text` is no token. */
function payloadOf(text: string): Record<string, unknown> | undefined {
  const [, payload, signature] = text.split('.');
  if (payload === undefined || signature === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Wait until the identity `page` plays as is among the players of the world at `host`. */
async function expectJoined(page: Page, host: Endpoint): Promise<void> {
  await page.waitForLoadState('load');
  const joined = async (): Promise<boolean> => {
    const stored = await page.evaluate<string[]>('Object.values(localStorage)');
    const own = stored
      .map((text) => payloadOf(text)?.hex_identity)
      .filter((identity): identity is string => typeof identity === 'string');
    const players = playerIdentities(host, world().configHome);
    return own.some((identity) => players.some((player) => player.includes(identity)));
  };
  await expect.poll(joined, { message: 'the page joins the world', timeout: JOIN_MS }).toBe(true);
}

/** Everyone who ever joined, each with the number they were given: rows a player leaves behind. */
function everJoined(host: Endpoint): string[] {
  return rowsOf(host, world().configHome, 'player_handle').map((row) => JSON.stringify(row));
}

interface Received {
  readonly method: string;
  readonly path: string;
  readonly upgrade: boolean;
  readonly authorization: string | undefined;
}

/** What the shell itself asks a program on the host's port. */
const SHELL_ASKS: readonly string[] = [
  'GET /v1/ping',
  'GET /v1/identity/public-key',
  `POST ${TOKEN_ROUTE}`,
];

interface Impostor {
  /** Every request it was sent, WebSocket upgrades included. */
  readonly requests: readonly Received[];
  stop(): Promise<void>;
}

/** Whether `received` is the shell's challenge: a token that names no identity. */
function isChallenge({ method, path, authorization = '' }: Received): boolean {
  const payload = payloadOf(authorization.replace(/^Bearer /, ''));
  return (
    method === 'POST' &&
    path === TOKEN_ROUTE &&
    payload !== undefined &&
    !('hex_identity' in payload)
  );
}

/** Another program on 127.0.0.1 at `port` that answers the ping and shows the world's public key,
 *  and answers any challenge with `replayed` when it is given. */
async function startImpostor(
  port: number,
  replayed?: string,
  onChallenge: () => void = () => undefined,
): Promise<Impostor> {
  const requests: Received[] = [];
  const answers = new Map([
    ['GET /v1/ping', ''],
    [
      'GET /v1/identity/public-key',
      readFileSync(join(world().dir, 'keys', 'id_ecdsa.pub'), 'utf8'),
    ],
  ]);
  if (replayed !== undefined)
    answers.set(`POST ${TOKEN_ROUTE}`, JSON.stringify({ token: replayed }));
  const server = createHttpServer((request, response) => {
    const { method = '', url: path = '', headers } = request;
    const { authorization } = headers;
    const received: Received = { method, path, upgrade: false, authorization };
    requests.push(received);
    request.resume();
    const answer = answers.get(`${method} ${path}`);
    response.writeHead(answer === undefined ? 404 : 200).end(answer);
    if (isChallenge(received)) onChallenge();
  });
  server.on('upgrade', ({ method = '', url: path = '', headers }, socket) => {
    requests.push({ method, path, upgrade: true, authorization: headers.authorization });
    socket.on('error', () => undefined);
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n', () => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

test('[lpw-50.3] a world with no internal port on file gets one at its next open and keeps its data, name and port', async () => {
  test.setTimeout(180_000);
  const { port } = world();
  let before: string[] = [];
  await withWorldOpen(async (running) => {
    const page = await gameWindow(running);
    const host = listenAddress(recordedPid());
    await expectJoined(page, host);
    before = everJoined(host);
  });
  expect(before.length, 'PRECONDITION: somebody played here').toBeGreaterThan(0);

  // The file as the app wrote it before there was an internal port.
  writeFileSync(worldFile(), JSON.stringify({ db: DB, port }));
  const listed = await listedPorts();
  const listedFree = (await freeListedPorts()).length > 0;
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    const written: unknown = JSON.parse(readFileSync(worldFile(), 'utf8'));
    expect(written).toEqual({ db: DB, port, internalPort: expect.any(Number) });
    const internalPort = internalPortOnFile();
    expect(listed.includes(internalPort), 'a port browsers refuse, when one was free').toBe(
      listedFree,
    );
    const host = listenAddress(recordedPid());
    expect(host, 'where the host listens').toEqual({ address: '127.0.0.1', port: internalPort });
    expect(everJoined(host), 'the players from before').toEqual(expect.arrayContaining(before));
  });
});

test('[lpw-50.1] every open has the host on 127.0.0.1 at the recorded port and leaves world.json alone', async () => {
  test.setTimeout(180_000);
  const fixed: Endpoint = { address: '127.0.0.1', port: await fixedInternalPort() };
  const before = readFileSync(worldFile(), 'utf8');
  for (const open of ['one open', 'the next']) {
    await withWorldOpen(async (running) => {
      await gameWindow(running);
      expect(listenAddress(recordedPid()), open).toEqual(fixed);
      expect((await ask(fixed, 'GET', '/v1/ping')).status, `${open}, a ping there`).toBe(200);
    });
    expect(readFileSync(worldFile(), 'utf8'), `${open}, world.json`).toBe(before);
  }
});

test('[lpw-50.2] a world whose internal port another program holds opens on another port, and is back on its own once that is free', async () => {
  test.setTimeout(240_000);
  const fixed: Endpoint = { address: '127.0.0.1', port: await fixedInternalPort() };
  const before = readFileSync(worldFile(), 'utf8');
  const impostor = await startImpostor(fixed.port);
  try {
    await withWorldOpen(async (running) => {
      const page = await gameWindow(running);
      const host = listenAddress(recordedPid());
      expect(host.port, 'the port of this open').not.toBe(fixed.port);
      await expectJoined(page, host);
    });
    // Before the test's own ping below, which it records too.
    expect(impostor.requests, 'requests it was sent while the world was open').toEqual([]);
    expect((await ask(fixed, 'GET', '/v1/ping')).status, 'the other program answers').toBe(200);
    expect(readFileSync(worldFile(), 'utf8'), 'world.json').toBe(before);
  } finally {
    await impostor.stop();
  }

  await withWorldOpen(async (running) => {
    await gameWindow(running);
    expect(listenAddress(recordedPid()), 'the open after it is gone').toEqual(fixed);
  });
});

/** A stand-in for the host binary. Its first run writes the address it was told to listen on to
 *  `wanted`, waits until `listening` is there and a moment for `asked`, and then, like every later
 *  run, becomes the real host with the same arguments. All waits are bounded. */
const interposedHost = (signals: string, binary: string): string => `#!/bin/sh
awaited() {
  looks=0
  while [ ! -e "$1" ] && [ "$looks" -lt "$2" ]; do
    sleep 0.05
    looks=$((looks + 1))
  done
}
if mkdir '${signals}/first' 2>/dev/null; then
  last=''
  for arg in "$@"; do
    if [ "$last" = '--listen-addr' ]; then printf '%s' "$arg" > '${signals}/wanted.part'; fi
    last="$arg"
  done
  mv '${signals}/wanted.part' '${signals}/wanted'
  awaited '${signals}/listening' 200
  awaited '${signals}/asked' 20
fi
exec '${binary}' "$@"
`;

test('[lpw-50.2] a program that takes the internal port between the check and the bind is not taken for the host', async () => {
  test.setTimeout(240_000);
  const internalPort = await fixedInternalPort();
  const before = readFileSync(worldFile(), 'utf8');
  let older = '';
  await withWorldOpen(async (running) => {
    await gameWindow(running);
    older = await mintedToken(listenAddress(recordedPid()));
  });

  const signals = mkdtempSync(join(tmpdir(), 'mr-desktop-bind-'));
  const wanted = join(signals, 'wanted');
  const binary = standaloneBinary();
  let over = false;
  // The program takes the port the moment the first host is about to bind it.
  const taking = (async (): Promise<Impostor | undefined> => {
    while (!existsSync(wanted)) {
      if (over) return undefined;
      await sleep(20);
    }
    const impostor = await startImpostor(internalPort, older, () =>
      writeFileSync(join(signals, 'asked'), ''),
    );
    writeFileSync(join(signals, 'listening'), '');
    return impostor;
  })();
  // Awaited below; a failure before that is not an unhandled one.
  taking.catch(() => undefined);
  try {
    // The link goes first: a write through it would replace the real binary.
    rmSync(HOST_BINARY, { force: true });
    writeFileSync(HOST_BINARY, interposedHost(signals, binary), { flag: 'wx', mode: 0o755 });
    await withWorldOpen(async (running) => {
      const page = await gameWindow(running);
      expect(readFileSync(wanted, 'utf8'), 'PRECONDITION: the port the first host wanted').toBe(
        `127.0.0.1:${internalPort}`,
      );
      const impostor = await taking;
      if (impostor === undefined) throw new Error('PRECONDITION: nothing took the port');
      const pid = recordedPid();
      const host = listenAddress(pid);
      expect(host.port, 'the port of this open').not.toBe(internalPort);
      expect(worldHosts(), 'the recorded host is the only one').toEqual([pid]);
      await expectJoined(page, host);

      const { requests } = impostor;
      expect(requests.some(isChallenge), 'PRECONDITION: it was challenged').toBe(true);
      expect(
        requests.filter(
          ({ method, path, upgrade }) => upgrade || !SHELL_ASKS.includes(`${method} ${path}`),
        ),
        "requests other than the shell's own it was sent",
      ).toEqual([]);
      expect(
        requests.filter((got) => got.authorization !== undefined && !isChallenge(got)),
        'credentials it was sent',
      ).toEqual([]);
      expect(
        (await ask({ address: '127.0.0.1', port: internalPort }, 'GET', '/v1/ping')).status,
        'it still answers',
      ).toBe(200);
    });
    expect(readFileSync(worldFile(), 'utf8'), 'world.json').toBe(before);
  } finally {
    over = true;
    await (await taking.catch(() => undefined))?.stop();
    rmSync(HOST_BINARY, { force: true });
    symlinkSync(binary, HOST_BINARY);
    removeDir(signals);
  }
});

const WS_PROTOCOL = 'v2.bsatn.spacetimedb';

interface Site extends Endpoint {
  /** `fetch <path>` or `websocket <path>` for each request that arrived. */
  readonly arrived: readonly string[];
  stop(): Promise<void>;
}

/** A web server on `wanted`, or on a port of the system's choice: it answers every fetch, to any
 *  page, and opens every WebSocket. */
async function startSite(wanted = 0): Promise<Site> {
  const arrived: string[] = [];
  const sockets = new Set<Duplex>();
  const server = createHttpServer((request, response) => {
    arrived.push(`fetch ${request.url}`);
    response
      .writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' })
      .end('<!doctype html><title>another site</title>');
  });
  server.on('upgrade', (request, socket) => {
    arrived.push(`websocket ${request.url}`);
    sockets.add(socket);
    socket.on('error', () => undefined);
    // The accept value of RFC 6455, section 4.2.2.
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    const lines = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      `Sec-WebSocket-Protocol: ${WS_PROTOCOL}`,
    ];
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(wanted, '127.0.0.1', () => resolve());
  });
  return {
    address: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    arrived,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections();
      }),
  };
}

/** What a fetch by `page` comes to. `no-cors`, so an answer counts whatever its headers allow. */
const pageFetch = (page: Page, { address, port }: Endpoint, path: string): Promise<string> =>
  page.evaluate<string>(
    `fetch(${JSON.stringify(`http://${address}:${port}${path}`)}, { mode: 'no-cors' })
      .then(() => 'answered', () => 'failed')`,
  );

/** What a WebSocket opened by `page` comes to. */
const pageSocket = (page: Page, { address, port }: Endpoint, path: string): Promise<string> =>
  page.evaluate<string>(`new Promise((resolve) => {
    try {
      const url = ${JSON.stringify(`ws://${address}:${port}${path}`)};
      const socket = new WebSocket(url, ${JSON.stringify(WS_PROTOCOL)});
      socket.onopen = () => { resolve('opened'); socket.close(); };
      socket.onerror = () => resolve('failed');
    } catch {
      resolve('failed');
    }
  })`);

/** The free listed ports at which `page` reaches a site by fetch or WebSocket. */
async function reachedPorts(page: Page): Promise<number[]> {
  const reached: number[] = [];
  for (const port of await freeListedPorts()) {
    const site = await startSite(port).catch((error: NodeJS.ErrnoException) => {
      // Taken since it was found free.
      if (error.code === 'EADDRINUSE') return undefined;
      throw error;
    });
    if (site === undefined) continue;
    try {
      const fetched = await pageFetch(page, site, '/v1/ping');
      const socket = await pageSocket(page, site, SUBSCRIBE);
      if (fetched !== 'failed' || socket !== 'failed') reached.push(port);
    } finally {
      await site.stop();
    }
  }
  return reached;
}

/** The main file of a plain Electron window, the browser of the test: no preload, no bridge. */
const BROWSER_MAIN = `const { app, BrowserWindow } = require('electron');
app.on('window-all-closed', () => {});
let win;
app.whenReady().then(() => {
  win = new BrowserWindow({ show: true });
  return win.loadURL('about:blank');
});
`;

test("[lpw-50.4] a page of another origin in Chromium reaches the host's port by neither fetch nor WebSocket", async () => {
  test.setTimeout(180_000);
  await fixedInternalPort();
  if ((await freeListedPorts()).length === 0) {
    throw new Error('PRECONDITION: no port that browsers refuse is free on this computer');
  }
  const scratch = mkdtempSync(join(tmpdir(), 'mr-desktop-browser-'));
  const sites: Site[] = [];
  try {
    const site = await startSite();
    sites.push(site);
    const control = await startSite();
    sites.push(control);
    const main = join(scratch, 'main.cjs');
    writeFileSync(main, BROWSER_MAIN);
    await withWorldOpen(async (running) => {
      await gameWindow(running);
      const host = listenAddress(recordedPid());
      expect(await listedPorts(), "the host's port is one browsers refuse").toContain(host.port);

      const app = await _electron.launch({
        args: [main, `--user-data-dir=${join(scratch, 'data')}`],
      });
      const browser: RunningApp = { app, main: app.process() };
      try {
        const page = await app.firstWindow({ timeout: WINDOW_MS });
        const origin = `http://${site.address}:${site.port}`;
        await page.goto(`${origin}/`);

        expect(await pageFetch(page, control, '/v1/ping'), 'fetch of another port').toBe(
          'answered',
        );
        expect(await pageSocket(page, control, SUBSCRIBE), 'WebSocket to another port').toBe(
          'opened',
        );
        expect(control.arrived).toEqual(
          expect.arrayContaining(['fetch /v1/ping', `websocket ${SUBSCRIBE}`]),
        );

        expect(await pageFetch(page, host, '/v1/ping'), 'fetch of the host').toBe('failed');
        expect(await pageSocket(page, host, SUBSCRIBE), 'WebSocket to the host').toBe('failed');
        expect(await reachedPorts(page), 'the other listed ports the page reaches').toEqual([]);

        const ping = await ask(host, 'GET', '/v1/ping', { Origin: origin });
        expect(ping.status, 'the same request from Node').toBe(200);
        expect(await upgradeStatus(SUBSCRIBE, origin, host), 'the same upgrade from Node').toBe(
          101,
        );
      } finally {
        await quitApp(browser);
      }
    });
  } finally {
    for (const site of sites) await site.stop();
    removeDir(scratch);
  }
});
