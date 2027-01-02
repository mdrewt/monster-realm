import { type ChildProcess, execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { type SecureVersion, connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { shellDriver } from './driver';
import {
  commandLine,
  hasExited,
  kindOf,
  processesHolding,
  quitFault,
  endAll as sharedEndAll,
  quit as sharedQuit,
} from './quit';

// friends.spec.ts: a listed world opened to friends and closed again, driven through the launcher
// pages of a host's app and a friend's app and seen from outside: sockets to this computer's own
// network address, the files under the user-data directories, /proc, and SQL asked of the world's
// host as its owner.
//
// Each group keeps one host app with one world. Its tests run in order and share them, but each
// brings the apps to the state it starts from (`backToList`, `opened`), so any one can run alone.
// Linux only (/proc). No fixed sleep: every wait polls a predicate with a bound.

test.skip(shellDriver().shell !== 'electron', 'worlds are opened to friends by the Electron app');

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
/** The game window's exact address: the shell's hidden window at the door has another path. */
const GAME_URL = 'mr://app/';
const LAUNCHER_URL = 'mr-shell://app/';
const GAME_ORIGIN = 'mr://app';
/** What Steam's Big Picture mode sets for the apps it starts. */
const STEAM_NAMES = ['SteamTenfoot', 'SteamGamepadUI'];
/** A recorded module hash that is no build's. */
const OTHER_MODULE = '0'.repeat(64);

/** A recorded release ordinal above any build's. */
const NEWER_ORDINAL = Number.MAX_SAFE_INTEGER;

const NEWER_VERSION =
  /^this build cannot open this world: .*last played on a newer version of the game/;
const CHOOSE_FIRST = 'choose who may join first: Open or Password';
const NO_CERTIFICATE = /^this world cannot be opened to friends: \S/;
/** Refusals that end by themselves shortly after a world was closed. */
const NOT_YET = /^(?:a world is already open|players are still leaving)/;
const PASSWORD_NEEDED = 'this world needs its password';
const PASSWORD_WRONG = "that is not the world's password";
const PASSWORD_LOCKED = 'too many wrong passwords: try again in ten minutes';

const RIGHT = Array<string>(4).fill('fern').join(' ');
const WRONG = Array<string>(4).fill('bracken').join(' ');
/** Password checks one source has in ten minutes. */
const CHECKS = 5;
/** Upgraded connections one address may hold. */
const UPGRADES = 4;
const FLOOD = 40;

/** The status lines of the launcher's three parts. */
const WORLDS_LINE = '[data-world-status]';
const FRIENDS_LINE = '[data-friends-status]';
const FORM_LINE = '[data-status]';

const TEST_MS = 300_000;
/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long a join, or anything else the world is told, may take to show. */
const JOIN_MS = 30_000;
/** How long something that was told to stop may take to be gone. */
const GONE_MS = 20_000;
/** How long a refused action is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long one request or connection may take. */
const REQUEST_MS = 15_000;
/** How long the launcher page may take to answer a press. */
const PRESS_MS = 5_000;
/** How long a window that was brought forward may take to have the focus. */
const FRONT_MS = 15_000;

/** Buttons of a standard pad, by index. */
const PAD_A = 0;
const PAD_RIGHT = 15;
const PAD_BUTTONS = 17;
/** The pad acts in the launcher about half a second after the page loads: this many animation
 *  frames are past that. */
const LAUNCHER_PAD_ACTS_FRAMES = 40;

type Access = 'open' | 'password';

interface Endpoint {
  readonly address: string;
  readonly port: number;
}

interface RunningApp {
  readonly userDataDir: string;
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
  /** What the app has written to stdout and stderr. */
  readonly output: () => string;
}

interface Answer {
  readonly status: number;
  readonly body: string;
}

interface WorldState {
  readonly module: string | null;
  readonly player?: string;
  readonly access?: string;
}

interface CreatedWorld {
  readonly id: string;
  readonly dir: string;
  /** The host's data directory: only a host of this world has it on its command line. */
  readonly data: string;
  readonly port: number;
  /** The identity of the world's own player, lowercase hex. */
  readonly player: string;
}

/** The app that hosts a group's world. */
interface Host {
  running: RunningApp;
  readonly world: CreatedWorld;
}

interface OpenedWorld {
  /** The launcher that stayed beside the game: the friends window. */
  readonly launcher: Page;
  /** The invite as the panel shows it. */
  readonly invite: string;
  /** Where the invite says the world listens. */
  readonly lan: Endpoint;
}

let root: string | undefined;
const launched: RunningApp[] = [];

function testRoot(): string {
  if (root === undefined) throw new Error('the test root was not made');
  return root;
}

// --- Processes ------------------------------------------------------------------------------

/** `spacetimedb-standalone`, from the directory of the `spacetime` CLI on PATH. */
function standaloneBinary(): string {
  const pathKey = 'spacetime Path: ';
  const line = execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
    .split('\n')
    .find((l) => l.startsWith(pathKey));
  if (line === undefined) throw new Error('`spacetime --version` prints no path');
  return join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone');
}

/** Where the bundled host of `world` listens, from its command line. */
function hostEndpoint(world: CreatedWorld): Endpoint {
  const [pid, ...others] = processesHolding(world.data);
  if (pid === undefined || others.length > 0) {
    throw new Error(`the world has ${pid === undefined ? 0 : others.length + 1} hosts, not one`);
  }
  const args = commandLine(pid);
  const match = /^(127\.0\.0\.1):(\d+)$/.exec(args[args.indexOf('--listen-addr') + 1] ?? '');
  if (match === null) throw new Error(`the host names no address on 127.0.0.1: ${args.join(' ')}`);
  return { address: match[1] ?? '', port: Number(match[2]) };
}

/** Run `check` repeatedly (at least three reads) until HOLD_MS has passed. */
async function hold(check: () => Promise<void> | void): Promise<void> {
  const until = Date.now() + HOLD_MS;
  for (let read = 1; read <= 3 || Date.now() < until; read += 1) {
    await check();
    // Pending I/O runs between two reads.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

// --- Files ----------------------------------------------------------------------------------

const freshDir = (name: string): string => mkdtempSync(join(testRoot(), `${name}-`));
const namesIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);
const worldsRoot = (userDataDir: string): string => join(userDataDir, 'worlds');
const backupsRoot = (userDataDir: string): string => join(userDataDir, 'world-backups');
const passwordPath = ({ dir }: CreatedWorld): string => join(dir, 'door-password');

function readState(dir: string): WorldState {
  return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as WorldState;
}

/** The files under `dir` whose bytes hold `text`, by relative path. A file that goes away during
 *  the walk of a running app's directory is passed over. */
function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const unlessGone = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const walk = (at: string): void => {
    for (const entry of unlessGone(() => readdirSync(at, { withFileTypes: true })) ?? []) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && unlessGone(() => readFileSync(path))?.includes(text)) {
        found.push(relative(dir, path));
      }
    }
  };
  walk(dir);
  return found.sort();
}

/** SHA-256 of a certificate's public key, lowercase hex. */
function fingerprintOf(certificate: Buffer): string {
  const spki = new X509Certificate(certificate).publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(spki).digest('hex');
}

const worldFingerprint = ({ dir }: CreatedWorld): string =>
  fingerprintOf(readFileSync(join(dir, 'tls', 'cert.pem')));

// --- The world's host, asked as its owner ---------------------------------------------------

/** One plain HTTP request. */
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

/** The rows `sql` selects, asked of the open world's own host as the world's owner. */
async function ownerRows(world: CreatedWorld, sql: string): Promise<unknown[][]> {
  const token = readFileSync(join(world.dir, 'owner-token'), 'utf8').trim();
  const answer = await ask(
    hostEndpoint(world),
    'POST',
    `/v1/database/world-${world.id}/sql`,
    { Authorization: `Bearer ${token}` },
    sql,
  );
  if (answer.status !== 200) throw new Error(`${sql}: HTTP ${answer.status} ${answer.body}`);
  const [result] = JSON.parse(answer.body) as { rows: unknown[][] }[];
  if (result === undefined) throw new Error(`${sql}: no result`);
  return result.rows;
}

/** An identity cell as lowercase hex without its `0x`. */
function identityIn(cell: unknown): string {
  const value: unknown = Array.isArray(cell) ? cell[0] : cell;
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/.test(value)) {
    throw new Error(`not an identity cell: ${JSON.stringify(cell)}`);
  }
  return value.slice(2);
}

async function identitiesIn(world: CreatedWorld, table: string): Promise<string[]> {
  const rows = await ownerRows(world, `SELECT identity FROM ${table}`);
  return rows.map(([cell]) => identityIn(cell)).sort();
}

const joinedPlayers = (world: CreatedWorld): Promise<string[]> => identitiesIn(world, 'player');
const admittedTo = (world: CreatedWorld): Promise<string[]> =>
  identitiesIn(world, 'world_admission');

/** The live connections of `identity`, each by its own id: a page that reconnected has another. */
async function connectionsOf(world: CreatedWorld, identity: string): Promise<string[]> {
  const rows = await ownerRows(world, 'SELECT identity, connection_id FROM player_session');
  return rows
    .filter(([cell]) => identityIn(cell) === identity)
    .map(([, connection]) => JSON.stringify(connection));
}

/** The access rule the module holds: its one row's cell is `[variant, []]`. */
async function ruleHeld(world: CreatedWorld): Promise<string> {
  const [row] = await ownerRows(world, 'SELECT rule FROM world_access');
  if (row === undefined) return 'never told';
  const [cell] = row;
  const variant: unknown = Array.isArray(cell) ? cell[0] : undefined;
  return ['open', 'password'][Number(variant)] ?? JSON.stringify(row);
}

async function expectPlayers(
  world: CreatedWorld,
  players: readonly string[],
  message: string,
): Promise<void> {
  await expect
    .poll(() => joinedPlayers(world), { message, timeout: JOIN_MS })
    .toEqual([...players].sort());
}

/** The one player who joins and is not among `known`. */
async function joinedIdentity(world: CreatedWorld, known: readonly string[]): Promise<string> {
  let joined: string[] = [];
  await expect
    .poll(
      async () => {
        joined = (await joinedPlayers(world)).filter((identity) => !known.includes(identity));
        return joined.length;
      },
      { message: 'exactly one more player joins', timeout: JOIN_MS },
    )
    .toBe(1);
  const [identity] = joined;
  if (identity === undefined) throw new Error('the new player is gone');
  return identity;
}

// --- The world's address, from this computer's network --------------------------------------

/** What a TCP connection to `to` gets: `connected`, or the code it failed with. */
function tcpAnswer({ address, port }: Endpoint): Promise<string> {
  return new Promise((resolve) => {
    const socket = netConnect(port, address, () => {
      resolve('connected');
      socket.destroy();
    });
    socket.setTimeout(REQUEST_MS, () => {
      resolve('no answer');
      socket.destroy();
    });
    socket.on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
}

async function expectNothingListens(to: Endpoint, message: string): Promise<void> {
  await expect.poll(() => tcpAnswer(to), { message, timeout: GONE_MS }).toBe('ECONNREFUSED');
}

/** This computer's IPv4 addresses beyond loopback. */
function lanAddresses(): string[] {
  const found = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter(({ family, internal }) => family === 'IPv4' && !internal)
    .map(({ address }) => address);
  if (found.length === 0) throw new Error('PRECONDITION: this computer has no network address');
  return found;
}

/** The protocol and certificate fingerprint of a handshake with `to`, or `refused`. */
function handshake(
  { address, port }: Endpoint,
  maxVersion: SecureVersion,
): Promise<{ protocol: string; fingerprint: string } | string> {
  return new Promise((resolve) => {
    const socket = tlsConnect({
      host: address,
      port,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      maxVersion,
    });
    socket.setTimeout(REQUEST_MS, () => {
      resolve('no answer');
      socket.destroy();
    });
    socket.once('secureConnect', () => {
      resolve({
        protocol: socket.getProtocol() ?? '',
        fingerprint: fingerprintOf(socket.getPeerCertificate().raw),
      });
      socket.destroy();
    });
    socket.on('error', () => resolve('refused'));
  });
}

/** Ask the world's door from this process with `password`. */
function askDoor({ address, port }: Endpoint, password: string): Promise<Answer> {
  const body = JSON.stringify({ password });
  return new Promise((resolve, reject) => {
    const asked = httpsRequest(
      {
        host: address,
        port,
        method: 'POST',
        path: '/v1/door',
        rejectUnauthorized: false,
        agent: false,
        headers: {
          Host: `${address}:${port}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      },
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
      asked.destroy(new Error(`the door did not answer within ${REQUEST_MS} ms`));
    });
    asked.end(body);
  });
}

interface Upgrade {
  readonly answer: number | 'closed' | 'no answer';
  /** The open connection of a 101. */
  readonly socket?: Duplex;
}

/** Open a TLS connection of its own and ask for the world's WebSocket on it. */
function upgrade({ address, port }: Endpoint, { id }: CreatedWorld): Promise<Upgrade> {
  return new Promise((resolve) => {
    const asked = httpsRequest({
      host: address,
      port,
      method: 'GET',
      path: `/v1/database/world-${id}/subscribe`,
      rejectUnauthorized: false,
      agent: false,
      headers: {
        Host: `${address}:${port}`,
        Origin: GAME_ORIGIN,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        'Sec-WebSocket-Protocol': 'v2.bsatn.spacetimedb',
      },
    });
    asked.on('upgrade', (response, socket) => {
      socket.on('error', () => undefined);
      // Read, so a close by the other side is seen.
      socket.resume();
      resolve({ answer: response.statusCode ?? 0, socket });
    });
    asked.on('response', (response) => {
      response.on('error', () => undefined);
      response.resume();
      resolve({ answer: response.statusCode ?? 0 });
    });
    asked.on('error', () => resolve({ answer: 'closed' }));
    asked.setTimeout(REQUEST_MS, () => {
      resolve({ answer: 'no answer' });
      asked.destroy();
    });
    asked.end();
  });
}

// --- The app --------------------------------------------------------------------------------

/** Start an app with `steam` as the only ones of Steam's screen variables. */
async function launch(
  main: string,
  userDataDir: string,
  steam: Readonly<Record<string, string>> = {},
): Promise<RunningApp> {
  const own = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !STEAM_NAMES.includes(entry[0]),
  );
  const app = await _electron.launch({
    args: [main, `--user-data-dir=${userDataDir}`],
    env: { ...Object.fromEntries(own), ...steam },
  });
  const child = app.process();
  let text = '';
  const keep = (chunk: unknown): void => {
    text += String(chunk);
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const running = { userDataDir, app, main: child, output: () => text };
  launched.push(running);
  return running;
}

const startApp = (
  userDataDir: string,
  steam?: Readonly<Record<string, string>>,
): Promise<RunningApp> => launch(MAIN, userDataDir, steam);

/** Quit the app and wait until it and every host it started are gone. */
const quit = (running: RunningApp): Promise<void> => sharedQuit(running, GONE_MS);

/** End everything a group started, whatever state its tests left it in; fails when an app had to
 *  be ended by force or left a process. */
const endAll = (): Promise<void> => sharedEndAll(launched, testRoot(), GONE_MS);

const pagesAt = ({ app }: RunningApp, url: string): Page[] =>
  app.windows().filter((page) => !page.isClosed() && page.url() === url);
const gamePages = (running: RunningApp): Page[] => pagesAt(running, GAME_URL);
const launcherPages = (running: RunningApp): Page[] => pagesAt(running, LAUNCHER_URL);

const action = (page: Page, name: string) => page.locator(`button[data-action="${name}"]`);
const shows = (page: Page, name: string): Promise<boolean> =>
  action(page, name)
    .isVisible()
    .catch(() => false);

/** What the launcher's status line `line` says. */
function said(launcher: Page, line: string): Promise<string> {
  return launcher
    .evaluate<string>(`(document.querySelector(${JSON.stringify(line)})?.textContent ?? '').trim()`)
    .catch(() => 'the launcher is gone');
}

/** The game page once it has loaded. A launcher that says something in `line` instead fails the
 *  wait with its words. */
async function gameOpens(running: RunningApp, launcher: Page, line: string): Promise<Page> {
  const seen = async (): Promise<string> =>
    gamePages(running).length > 0 ? 'the game window is open' : said(launcher, line);
  await expect
    .poll(seen, { message: 'the game window opens', timeout: PUBLISH_MS })
    .toBe('the game window is open');
  const [game] = gamePages(running);
  if (game === undefined) throw new Error('the game window closed as soon as it opened');
  await game.waitForLoadState('load');
  return game;
}

/** The launcher as the app's one window, its game window closed first when there is one. */
async function launcherAlone(running: RunningApp): Promise<Page> {
  for (const game of gamePages(running)) {
    // The call may reject because its own window goes away mid-call.
    await game.evaluate('window.close()').catch(() => undefined);
  }
  await expect
    .poll(() => ({ game: gamePages(running).length, launcher: launcherPages(running).length }), {
      message: 'the launcher is the one window',
      timeout: WINDOW_MS,
    })
    .toEqual({ game: 0, launcher: 1 });
  const [launcher] = launcherPages(running);
  if (launcher === undefined) throw new Error('the launcher closed as soon as it opened');
  await launcher.waitForLoadState('load');
  return launcher;
}

// --- The host's side ------------------------------------------------------------------------

/** Start an app of its own and create a world in it through the launcher. The world is played. */
async function hostWithWorld(
  name: string,
  steam?: Readonly<Record<string, string>>,
): Promise<Host> {
  const userDataDir = freshDir('host');
  const running = await startApp(userDataDir, steam);
  const launcher = await launcherAlone(running);
  const field = launcher.locator('input[data-new-world]');
  await field.fill(name);
  await action(launcher, 'create-world').click();
  await gameOpens(running, launcher, WORLDS_LINE);
  const [id, ...others] = namesIn(worldsRoot(userDataDir));
  if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
  const dir = join(worldsRoot(userDataDir), id);
  await expect
    .poll(() => readState(dir).player, {
      message: 'the shell admits its player and records it',
      timeout: JOIN_MS,
    })
    .toEqual(expect.any(String));
  const { port } = JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8')) as { port: number };
  const player = readState(dir).player ?? '';
  return { running, world: { id, dir, data: join(dir, 'data'), port, player } };
}

/** The host's launcher showing its world list, with no world open. */
async function backToList({ running, world }: Host): Promise<Page> {
  const launcher = await launcherAlone(running);
  await expect
    .poll(() => processesHolding(world.data), {
      message: 'the closed world has no host',
      timeout: GONE_MS,
    })
    .toEqual([]);
  if (await shows(launcher, 'back')) {
    await action(launcher, 'back')
      .click({ timeout: PRESS_MS })
      .catch(() => undefined);
  }
  await launcher.locator(`button[data-world="${world.id}"]`).waitFor({ timeout: WINDOW_MS });
  return launcher;
}

/** Play the world from its plain button, until its player has joined and the launcher is gone. */
async function playAlone(host: Host): Promise<Page> {
  const { running, world } = host;
  const launcher = await backToList(host);
  // The app may still count the world as open for a moment after its host is gone.
  const pressed = async (): Promise<number> => {
    if (gamePages(running).length === 0) {
      await launcher
        .locator(`button[data-world="${world.id}"]`)
        .click({ timeout: PRESS_MS })
        .catch(() => undefined);
    }
    return gamePages(running).length;
  };
  await expect
    .poll(pressed, { message: 'the world opens', timeout: PUBLISH_MS, intervals: [1_000] })
    .toBe(1);
  await expectPlayers(world, [world.player], 'the host plays the world');
  await expect
    .poll(() => launcherPages(running).length, {
      message: 'the launcher goes once the game has loaded',
      timeout: WINDOW_MS,
    })
    .toBe(0);
  const [game] = gamePages(running);
  if (game === undefined) throw new Error('the game window closed');
  return game;
}

/** The friends panel of the closed world, reached from the list by its Friends button. */
async function friendsPanel(host: Host): Promise<Page> {
  const launcher = await backToList(host);
  await launcher.locator(`button[data-friends="${host.world.id}"]`).click();
  await action(launcher, 'open-friends').waitFor({ timeout: PRESS_MS });
  await expect(launcher.locator('#start'), 'the panel takes the place of the list').toBeHidden();
  return launcher;
}

/** The address the panel would listen on. */
async function chosenAddress(panel: Page): Promise<string> {
  const address = await panel.locator('select[data-address]').inputValue();
  if (address === '') throw new Error('PRECONDITION: the panel offers no network address');
  return address;
}

/** Choose `access` in the panel, type `password` when one is given, press open and wait for the
 *  invite. A refusal fails the wait with its words. */
async function openFromPanel(panel: Page, access: Access, password?: string): Promise<void> {
  await panel.locator(`input[name="access"][value="${access}"]`).check();
  if (password !== undefined) await panel.locator('input[data-password]').fill(password);
  const open = action(panel, 'open-friends');
  await open.click();
  const seen = async (): Promise<string> => {
    if (await shows(panel, 'close-friends')) return 'open to friends';
    const words = await said(panel, FRIENDS_LINE);
    if (NOT_YET.test(words)) await open.click({ timeout: PRESS_MS }).catch(() => undefined);
    return words;
  };
  await expect
    .poll(seen, { message: 'the world opens to friends', timeout: PUBLISH_MS })
    .toBe('open to friends');
}

/** The world open to friends under `access`: as it is when it already is, else opened now, from
 *  the panel beside the game or from the list. */
async function opened(host: Host, access: Access, password?: string): Promise<OpenedWorld> {
  const [shown] = launcherPages(host.running);
  const beside = gamePages(host.running).length > 0 ? shown : undefined;
  let launcher = beside;
  if (beside === undefined || !(await shows(beside, 'close-friends'))) {
    launcher =
      beside !== undefined && (await shows(beside, 'open-friends'))
        ? beside
        : await friendsPanel(host);
    await openFromPanel(launcher, access, password);
  }
  if (launcher === undefined) throw new Error('there is no friends window');
  const invite = await launcher.locator('textarea[data-invite]').inputValue();
  const { uri } = JSON.parse(invite) as { uri: string };
  const match = /^wss:\/\/([\d.]+):(\d+)$/.exec(uri);
  if (match === null) throw new Error(`the invite names no address: ${uri}`);
  return { launcher, invite, lan: { address: match[1] ?? '', port: Number(match[2]) } };
}

/** Press Close to friends and wait for the settings. */
async function closeToFriends(launcher: Page): Promise<void> {
  await action(launcher, 'close-friends').click();
  await action(launcher, 'open-friends').waitFor({ timeout: GONE_MS });
}

// --- The friend's side ----------------------------------------------------------------------

/** Press Join; the launcher may close under the press, once the game page has loaded. */
async function pressJoin(launcher: Page): Promise<void> {
  try {
    await action(launcher, 'join').click();
  } catch (error) {
    if (!launcher.isClosed()) throw error;
  }
}

/** Paste `invite` into the address form and press Join, from a launcher with no game open. */
async function paste(running: RunningApp, invite: string): Promise<Page> {
  const launcher = await launcherAlone(running);
  await launcher.locator('input[data-field="uri"]').fill(invite);
  await pressJoin(launcher);
  return launcher;
}

/** Paste `invite` and return the game page it opens. A question for the password fails the wait. */
async function enter(running: RunningApp, invite: string): Promise<Page> {
  return gameOpens(running, await paste(running, invite), FORM_LINE);
}

const passwordField = (launcher: Page) => launcher.locator('input[data-field="password"]');

async function givePassword(launcher: Page, password: string): Promise<void> {
  await passwordField(launcher).fill(password);
  await pressJoin(launcher);
}

async function expectFormSays(launcher: Page, words: string): Promise<void> {
  await expect
    .poll(() => said(launcher, FORM_LINE), { message: 'the form answers', timeout: JOIN_MS })
    .toBe(words);
}

const expectNoGame = (running: RunningApp): Promise<void> =>
  hold(() => {
    expect(gamePages(running).length, 'game windows').toBe(0);
  });

// --- Hooks ----------------------------------------------------------------------------------

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mr-desktop-friends-e2e-'));
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(standaloneBinary(), HOST_BINARY);
});

test.afterAll(() => {
  if (root !== undefined) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  root = undefined;
});

// --- Tests ----------------------------------------------------------------------------------

test('a quit that was not forced and leaves nothing is no fault, however the app ended [rb-178.2]', () => {
  expect(quitFault({ ms: 895, code: 0, signal: null, forced: false }, [])).toBeUndefined();
  const before = { ms: undefined, code: null, signal: 'SIGKILL', forced: false } as const;
  expect(quitFault(before, []), 'ended before the quit was asked for').toBeUndefined();
});

test('a forced quit that leaves nothing is a fault with its time and signal [rb-178.2]', () => {
  const fault = quitFault({ ms: 20_013, code: null, signal: 'SIGKILL', forced: true }, []);
  expect(fault).toContain('20013 ms');
  expect(fault).toContain('SIGKILL');
  expect(fault).toContain('ended by force');
  expect(fault, 'it has no exit code').not.toContain('exit code');
});

test('a quit that leaves processes is a fault with each one, its time and its exit code [rb-178.2]', () => {
  const left = [
    { pid: 40_211, kind: 'renderer', parent: 40_100 },
    { pid: 40_222, kind: 'spacetimedb-standalone', parent: 1 },
  ];
  const fault = quitFault({ ms: 895, code: 0, signal: null, forced: false }, left);
  expect(fault).toContain('895 ms');
  expect(fault).toContain('exit code 0');
  expect(fault, 'the test did not force it').not.toContain('ended by force');
  for (const { pid, kind, parent } of left) {
    expect(fault).toContain(String(pid));
    expect(fault).toContain(kind);
    expect(fault).toMatch(new RegExp(`parent ${parent}\\b`));
  }
});

test('a forced quit that leaves a process is a fault with both [rb-178.2]', () => {
  const left = [{ pid: 40_222, kind: 'spacetimedb-standalone', parent: 1 }];
  const fault = quitFault({ ms: 20_013, code: null, signal: 'SIGKILL', forced: true }, left);
  expect(fault).toContain('ended by force');
  expect(fault).toContain('40222');
  expect(fault).toContain('spacetimedb-standalone');
});

test('the kind of a process is read from its command line, joined or not [rb-178.2]', () => {
  const network = 'network.mojom.NetworkService';
  const kinds: readonly (readonly [args: readonly string[], kind: string])[] = [
    [['/x/electron --type=renderer --user-data-dir=/tmp/a', ''], 'renderer'],
    [['/x/electron', '--type=renderer', '--user-data-dir=/tmp/a', ''], 'renderer'],
    [
      [`/x/electron --type=utility --utility-sub-type=${network} --lang=en-US`, ''],
      `utility ${network}`,
    ],
    [
      ['/x/electron', '--type=utility', `--utility-sub-type=${network}`, '--lang=en-US', ''],
      `utility ${network}`,
    ],
    [['/x/host/spacetimedb-standalone', 'start', '--data-dir', '/a', ''], 'spacetimedb-standalone'],
    [['/x/electron', '/y/main.cjs', '--user-data-dir=/tmp/a', ''], 'electron'],
  ];
  for (const [args, kind] of kinds) expect(kindOf(args), args.join(' ')).toBe(kind);
});

test.describe('a world not open to friends', () => {
  test.describe.configure({ mode: 'serial' });
  let made: Host | undefined;

  function host(): Host {
    if (made === undefined) throw new Error('the host was not started');
    return made;
  }

  /** Every address of this computer beyond loopback, at the world's port. */
  const beyond = (): Endpoint[] =>
    lanAddresses().map((address) => ({ address, port: host().world.port }));

  /** Replace the closed world's key by text that is none; the file keeps its mode. */
  function breakKey(): void {
    writeFileSync(join(host().world.dir, 'tls', 'key.pem'), 'not a key');
  }

  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    made = await hostWithWorld('Fern Hollow');
  });

  test.afterAll(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  test('[lpw-14.1] a host who never chose who may join is asked to choose, and nothing opens', async () => {
    test.setTimeout(TEST_MS);
    const { running, world } = host();
    const panel = await friendsPanel(host());
    await expect(panel.locator('input[type="radio"][name="access"]')).toHaveCount(2);
    await expect(panel.locator('input[name="access"]:checked'), 'no rule is chosen').toHaveCount(0);

    await action(panel, 'open-friends').click();
    await expect(panel.locator(FRIENDS_LINE)).toHaveText(CHOOSE_FIRST);
    await expectNoGame(running);
    expect(processesHolding(world.data), 'no host was started').toEqual([]);
    expect(readState(world.dir), 'no choice is recorded').not.toHaveProperty('access');
  });

  test('[lpw-14.1] a world played from its plain button listens on loopback alone', async () => {
    test.setTimeout(TEST_MS);
    await playAlone(host());
    const loopback = { address: '127.0.0.1', port: host().world.port };
    expect(await tcpAnswer(loopback), 'loopback').toBe('connected');
    for (const to of beyond()) expect(await tcpAnswer(to), to.address).toBe('ECONNREFUSED');
  });

  test('[wr261225-a.1] a world last played on a newer build is refused from Play and open to friends too, and nothing starts', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { userDataDir } = host().running;
    await quit(host().running);
    const statePath = join(world.dir, 'state.json');
    const original = readFileSync(statePath, 'utf8');
    const newer = JSON.stringify({ ...readState(world.dir), ordinal: NEWER_ORDINAL });
    writeFileSync(statePath, newer);
    try {
      host().running = await startApp(userDataDir);
      const { running } = host();
      const launcher = await backToList(host());
      await expect(
        launcher.locator(`button[data-friends="${world.id}"]`),
        'the world is listed with its friends settings',
      ).toBeVisible();
      const panel = await friendsPanel(host());
      await panel.locator('input[name="access"][value="open"]').check();
      await action(panel, 'open-friends').click();
      await expect
        .poll(() => said(panel, FRIENDS_LINE), {
          message: 'the panel says the world is from a newer version',
          timeout: PUBLISH_MS,
        })
        .toMatch(NEWER_VERSION);
      await expectNoGame(running);
      expect(processesHolding(world.data), 'no host was started').toEqual([]);
      expect(readFileSync(statePath, 'utf8'), 'state.json is unchanged').toBe(newer);
    } finally {
      writeFileSync(statePath, original);
    }
  });

  test('[lpw-14.9] a world with no usable certificate says why it cannot be opened, and nothing starts', async () => {
    test.setTimeout(TEST_MS);
    const { running, world } = host();
    await backToList(host());
    breakKey();
    const panel = await friendsPanel(host());
    await panel.locator('input[name="access"][value="open"]').check();
    await action(panel, 'open-friends').click();
    await expect(panel.locator(FRIENDS_LINE)).toHaveText(NO_CERTIFICATE);
    await expectNoGame(running);
    expect(processesHolding(world.data), 'no host was started').toEqual([]);
    for (const to of beyond()) expect(await tcpAnswer(to), to.address).toBe('ECONNREFUSED');
  });

  test('[lpw-14.9] a world with no usable certificate still opens from its plain button, on loopback alone', async () => {
    test.setTimeout(TEST_MS);
    await backToList(host());
    breakKey();
    await playAlone(host());
    for (const to of beyond()) expect(await tcpAnswer(to), to.address).toBe('ECONNREFUSED');
  });
});

/** The main file of a plain Electron window, the browser of these tests: no preload, no bridge. It
 *  accepts the one certificate, as a player who has checked it would. */
const browserMain = (
  spkiBase64: string,
): string => `const { app, BrowserWindow } = require('electron');
app.commandLine.appendSwitch('ignore-certificate-errors-spki-list', ${JSON.stringify(spkiBase64)});
app.on('window-all-closed', () => {});
let win;
app.whenReady().then(() => {
  win = new BrowserWindow({ show: true });
  return win.loadURL('about:blank');
});
`;

test.describe('a world open to friends under Open', () => {
  test.describe.configure({ mode: 'serial' });
  let made: Host | undefined;
  let friend: { readonly running: RunningApp; readonly identity: string } | undefined;

  function host(): Host {
    if (made === undefined) throw new Error('the host was not started');
    return made;
  }

  /** The friend in the open world: the one who is there, or one who joins now. */
  async function friendIn(): Promise<{ running: RunningApp; identity: string }> {
    const { world } = host();
    const { invite } = await opened(host(), 'open');
    if (friend !== undefined && (await joinedPlayers(world)).includes(friend.identity)) {
      return friend;
    }
    await friendGone();
    const running = friend?.running ?? (await startApp(freshDir('friend')));
    await enter(running, invite);
    friend = { running, identity: await joinedIdentity(world, [world.player]) };
    return friend;
  }

  /** The friend's game window is closed and the host's player is the only one. */
  async function friendGone(): Promise<void> {
    if (friend !== undefined) await launcherAlone(friend.running);
    const { world } = host();
    await expectPlayers(world, [world.player], 'the host plays alone');
  }

  // The first half of the milestone flow: a world is created, played and quit, and the app started
  // again.
  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    friend = undefined;
    made = await hostWithWorld('Fern Hollow');
    await quit(made.running);
    made.running = await startApp(made.running.userDataDir);
  });

  test.afterAll(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  test('[lpw-14.5] a world opened to friends starts beside its friends window, whose invite names the address, database and certificate', async () => {
    test.setTimeout(TEST_MS);
    const { running, world } = host();
    const panel = await friendsPanel(host());
    const address = await chosenAddress(panel);
    await openFromPanel(panel, 'open');

    const invite = await panel.locator('textarea[data-invite]').inputValue();
    expect(JSON.parse(invite)).toEqual({
      uri: `wss://${address}:${world.port}`,
      db: `world-${world.id}`,
      fingerprint: worldFingerprint(world),
    });
    await gameOpens(running, panel, FRIENDS_LINE);
    await expectPlayers(world, [world.player], 'the host plays the world');
    await hold(() => {
      expect(panel.isClosed(), 'the friends window is closed').toBe(false);
    });
  });

  test("[lpw-14.2] the open world's address speaks only TLS 1.3, with the certificate of the invite", async () => {
    test.setTimeout(TEST_MS);
    const { lan, invite } = await opened(host(), 'open');
    const { fingerprint } = JSON.parse(invite) as { fingerprint: string };
    expect(await handshake(lan, 'TLSv1.3')).toEqual({ protocol: 'TLSv1.3', fingerprint });
    expect(await handshake(lan, 'TLSv1.2'), 'an older TLS').toBe('refused');
  });

  test('[lpw-14.5] a friend pastes the invite into an app of their own, joins as a new player and stays connected', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { identity } = await friendIn();
    expect(identity).not.toBe(world.player);
    const connected = await connectionsOf(world, identity);
    expect(connected, 'one connection').toHaveLength(1);
    await hold(async () => {
      expect(await connectionsOf(world, identity), 'the same connection').toEqual(connected);
    });
  });

  test("[lpw-14.2] the friend's character is not the host's", async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { identity } = await friendIn();
    const rows = await ownerRows(world, 'SELECT identity, entity_id FROM player');
    const entities = new Map(rows.map(([who, entity]) => [identityIn(who), String(entity)]));
    expect([...entities.keys()].sort()).toEqual([world.player, identity].sort());
    expect(entities.get(identity)).not.toBe(entities.get(world.player));
  });

  test("[lpw-14.4] Close to friends ends the listener and the friend's connection and keeps the host's", async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { identity } = await friendIn();
    const { launcher, lan } = await opened(host(), 'open');
    const own = await connectionsOf(world, world.player);
    expect(own, 'the host is connected once').toHaveLength(1);

    await closeToFriends(launcher);
    await expectNothingListens(lan, 'nothing listens beyond loopback');
    await expect
      .poll(() => connectionsOf(world, identity), {
        message: "the friend's connection ends",
        timeout: GONE_MS,
      })
      .toEqual([]);
    expect(await connectionsOf(world, world.player), "the host's connection").toEqual(own);
    expect(await joinedPlayers(world), 'the players left').toEqual([world.player]);
  });

  test('[lpw-14.4] after Close to friends the panel shows the settings with the choice that was made', async () => {
    test.setTimeout(TEST_MS);
    const { launcher } = await opened(host(), 'open');
    await closeToFriends(launcher);
    await expect(launcher.locator('input[name="access"][value="open"]')).toBeChecked();
    await expect(launcher.locator('textarea[data-invite]'), 'the invite is gone').toHaveCount(0);
  });

  test('[lpw-14.4] a world opened again has the same invite, and the friend is the same player', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { running, identity } = await friendIn();
    const before = await opened(host(), 'open');
    await closeToFriends(before.launcher);
    await friendGone();

    const again = await opened(host(), 'open');
    expect(again.invite).toBe(before.invite);
    await enter(running, again.invite);
    expect(await joinedIdentity(world, [world.player])).toBe(identity);
  });

  test("[lpw-14.3] a browser loads the whole page from the open world's address and plays", async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { lan } = await opened(host(), 'open');
    const known = await joinedPlayers(world);
    const main = join(freshDir('browser-app'), 'main.cjs');
    const spki = Buffer.from(worldFingerprint(world), 'hex').toString('base64');
    writeFileSync(main, browserMain(spki));
    const browser = await launch(main, freshDir('browser-data'));
    const page = await browser.app.firstWindow();
    const origin = `https://${lan.address}:${lan.port}`;
    const failed: string[] = [];
    page.on('requestfailed', (request) => {
      const why = request.failure()?.errorText ?? '';
      if (request.url().startsWith(`${origin}/`) && why !== 'net::ERR_ABORTED') {
        failed.push(`${request.url()}: ${why}`);
      }
    });
    await page.goto(`${origin}/`);
    expect(known, 'a new player').not.toContain(await joinedIdentity(world, known));
    expect(failed, 'files of the page that did not load').toEqual([]);
    await quit(browser);
  });

  test('[lpw-14.3] of forty upgrades at once from one address four are carried, and their places are free once they close', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { lan } = await opened(host(), 'open');
    // Every connection of this computer counts for the one address, so nobody else may hold one.
    await friendGone();
    const own = await connectionsOf(world, world.player);
    const held: Duplex[] = [];
    try {
      const upgrades = await Promise.all(
        Array.from({ length: FLOOD }, async () => {
          const asked = await upgrade(lan, world);
          if (asked.socket !== undefined) held.push(asked.socket);
          return asked.answer;
        }),
      );
      expect(upgrades.filter((answer) => answer === 101).length, 'carried').toBe(UPGRADES);
      expect(
        upgrades.filter((answer) => answer !== 101 && answer !== 503 && answer !== 'closed'),
        'answers that are neither a 503 nor a closed connection',
      ).toEqual([]);
      expect(await connectionsOf(world, world.player), "the host's connection").toEqual(own);
      expect(await joinedPlayers(world), 'the host still plays').toContain(world.player);
    } finally {
      for (const socket of held) socket.destroy();
    }
    const again = async (): Promise<Upgrade['answer']> => {
      const { answer, socket } = await upgrade(lan, world);
      socket?.destroy();
      return answer;
    };
    await expect.poll(again, { message: 'an upgrade after the flood', timeout: GONE_MS }).toBe(101);
  });

  test('[lpw-14.4] closing the friends window closes the world to friends and leaves the host playing', async () => {
    test.setTimeout(TEST_MS);
    const { running, world } = host();
    const { launcher, lan } = await opened(host(), 'open');
    await expectPlayersInclude(world, world.player);
    const own = await connectionsOf(world, world.player);
    expect(await tcpAnswer(lan), 'open before').toBe('connected');

    await launcher.evaluate('window.close()').catch(() => undefined);
    await expect
      .poll(() => launcherPages(running).length, {
        message: 'the friends window is closed',
        timeout: GONE_MS,
      })
      .toBe(0);
    await expectNothingListens(lan, 'nothing listens beyond loopback');
    await hold(async () => {
      expect(gamePages(running).length, 'the game window').toBe(1);
      expect(await connectionsOf(world, world.player), "the host's connection").toEqual(own);
    });
  });
});

async function expectPlayersInclude(world: CreatedWorld, player: string): Promise<void> {
  await expect
    .poll(() => joinedPlayers(world), { message: 'the player is in the world', timeout: JOIN_MS })
    .toContain(player);
}

test.describe('a world open to friends under Password', () => {
  test.describe.configure({ mode: 'serial' });
  let made: Host | undefined;
  /** The friend's app, and the identity it was admitted as once it was. */
  let friend: { readonly running: RunningApp; identity?: string } | undefined;

  function host(): Host {
    if (made === undefined) throw new Error('the host was not started');
    return made;
  }

  /** The friend's launcher with the password field, the invite pasted into it. */
  async function askedForPassword(): Promise<{ running: RunningApp; launcher: Page }> {
    const { invite } = await opened(host(), 'password', RIGHT);
    friend ??= { running: await startApp(freshDir('friend')) };
    const { running } = friend;
    const [shown] = launcherPages(running);
    if (shown !== undefined && (await passwordField(shown).isVisible())) {
      return { running, launcher: shown };
    }
    const launcher = await paste(running, invite);
    await passwordField(launcher).waitFor({ timeout: JOIN_MS });
    return { running, launcher };
  }

  /** Join with the right password; resolves with the identity that joined. */
  async function joinWithPassword(): Promise<string> {
    const { world } = host();
    const { running, launcher } = await askedForPassword();
    await givePassword(launcher, RIGHT);
    await gameOpens(running, launcher, FORM_LINE);
    const identity = await joinedIdentity(world, [world.player]);
    friend = { running, identity };
    return identity;
  }

  /** The friend who has been admitted, now or by an earlier test. */
  async function admittedFriend(): Promise<{ running: RunningApp; identity: string }> {
    const identity = friend?.identity ?? (await joinWithPassword());
    if (friend === undefined) throw new Error('the friend was not started');
    return { running: friend.running, identity };
  }

  test.beforeAll(async () => {
    test.setTimeout(TEST_MS);
    friend = undefined;
    made = await hostWithWorld('Fern Hollow');
  });

  test.afterAll(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  test('[lpw-14.10] a friend with the invite is asked for the password before any game window opens', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { running, launcher } = await askedForPassword();
    await expectFormSays(launcher, PASSWORD_NEEDED);
    await expectNoGame(running);
    expect(await joinedPlayers(world), 'the players').toEqual([world.player]);
  });

  test('[lpw-14.10] a wrong password is said to be wrong and opens nothing', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { running, launcher } = await askedForPassword();
    await givePassword(launcher, WRONG);
    await expectFormSays(launcher, PASSWORD_WRONG);
    await expectNoGame(running);
    expect(await joinedPlayers(world), 'the players').toEqual([world.player]);
  });

  test('[lpw-14.6] the right password opens the game and admits the friend as a new player', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const identity = await joinWithPassword();
    expect(await admittedTo(world), 'the admissions').toEqual([world.player, identity].sort());
  });

  test('[lpw-14.10] an admitted friend joins again as the same player and is asked for no password', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { running, identity } = await admittedFriend();
    const { invite } = await opened(host(), 'password', RIGHT);
    await launcherAlone(running);
    await expectPlayers(world, [world.player], 'the friend has left');
    await enter(running, invite);
    expect(await joinedIdentity(world, [world.player])).toBe(identity);
  });

  test('[lpw-14.6] the password is in no file, process argument or log, and its record is for the user alone', async () => {
    test.setTimeout(TEST_MS);
    const { running, world } = host();
    const friends = await admittedFriend();
    expect(readState(world.dir).access, 'the choice is recorded').toBe('password');
    expect(statSync(passwordPath(world)).mode & 0o777, 'the record').toBe(0o600);
    for (const app of [running, friends.running]) {
      for (const text of [RIGHT, encodeURIComponent(RIGHT)]) {
        expect(filesHolding(app.userDataDir, text), 'files that hold the password').toEqual([]);
        expect(app.output().includes(text), "the password is in the app's output").toBe(false);
      }
    }
    expect(processesHolding(RIGHT), 'processes given the password').toEqual([]);
  });

  test("[lpw-14.6] the copy an upgrade makes of the world's data holds no password record", async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    await opened(host(), 'password', RIGHT);
    const { userDataDir } = host().running;
    await quit(host().running);
    const state = { ...readState(world.dir), module: OTHER_MODULE };
    writeFileSync(join(world.dir, 'state.json'), JSON.stringify(state));
    host().running = await startApp(userDataDir);
    await playAlone(host());

    const backups = backupsRoot(userDataDir);
    expect(existsSync(join(backups, world.id, 'control-db')), 'there is a copy').toBe(true);
    const names = readdirSync(backups, { recursive: true, encoding: 'utf8' });
    expect(names.filter((name) => basename(name) === 'door-password')).toEqual([]);
    const record = JSON.parse(readFileSync(passwordPath(world), 'utf8')) as {
      salt: string;
      hash: string;
    };
    for (const text of [RIGHT, record.salt, record.hash]) {
      expect(text.length, 'something to look for').toBeGreaterThan(0);
      expect(filesHolding(backups, text)).toEqual([]);
    }
  });

  test('[lpw-14.8] a world left on Password lets its host in from the plain button after a restart, under Open', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    await opened(host(), 'password', RIGHT);
    expect(await ruleHeld(world), 'open to friends').toBe('password');
    const { userDataDir } = host().running;
    await quit(host().running);
    host().running = await startApp(userDataDir);

    await playAlone(host());
    expect(await ruleHeld(world), 'played alone').toBe('open');
    expect(readState(world.dir).access, 'the choice for friends is kept').toBe('password');
  });

  test('[lpw-14.8] a world opened under Password again still admits its earlier friend with no password', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    const { running, identity } = await admittedFriend();
    await launcherAlone(running);
    await backToList(host());

    const { invite } = await opened(host(), 'password');
    expect(await ruleHeld(world), 'open to friends again').toBe('password');
    await enter(running, invite);
    expect(await joinedIdentity(world, [world.player])).toBe(identity);
  });

  // The two tests below lock this computer's address out of the world's door for ten minutes, so
  // they come last.
  test('[lpw-14.6] five wrong passwords admit nobody and the next one is refused, though it is right', async () => {
    test.setTimeout(TEST_MS);
    const { world } = host();
    // Closed and started again, the world has a door that has counted nothing yet.
    await backToList(host());
    const { lan } = await opened(host(), 'password', RIGHT);
    const admitted = await admittedTo(world);
    for (let check = 1; check <= CHECKS; check += 1) {
      const answer = await askDoor(lan, WRONG);
      expect(answer.status, `wrong password ${check}`).toBe(403);
      expect(JSON.parse(answer.body)).toEqual({ error: 'wrong-password' });
    }
    const answer = await askDoor(lan, RIGHT);
    expect(answer.status, 'the right password after them').toBe(429);
    expect(JSON.parse(answer.body)).toEqual({ error: 'too-many-attempts' });
    expect(await admittedTo(world), 'the admissions').toEqual(admitted);
  });

  test('[lpw-14.10] a friend whose attempts are refused is told so, and nothing opens', async () => {
    test.setTimeout(TEST_MS);
    const { lan, invite } = await opened(host(), 'password', RIGHT);
    let status = 0;
    for (let check = 0; check <= CHECKS && status !== 429; check += 1) {
      ({ status } = await askDoor(lan, WRONG));
    }
    expect(status, 'PRECONDITION: this address is locked out').toBe(429);

    const running = await startApp(freshDir('late-friend'));
    const launcher = await paste(running, invite);
    await passwordField(launcher).waitFor({ timeout: JOIN_MS });
    await givePassword(launcher, RIGHT);
    await expectFormSays(launcher, PASSWORD_LOCKED);
    await expectNoGame(running);
  });
});

/** Have the app close its launcher window as soon as it has made its next window. */
async function closeLauncherAtNextWindow({ app }: RunningApp): Promise<void> {
  await app.evaluate(({ app: electron, BrowserWindow }, url) => {
    const launcher = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url);
    if (launcher === undefined) throw new Error('there is no launcher to close');
    electron.once('browser-window-created', () => {
      setImmediate(() => launcher.close());
    });
  }, LAUNCHER_URL);
}

/** Crash the renderer of the app's launcher and wait until the app has been told. Returns the
 *  launcher window's id, and how many windows the app had at that moment. */
function crashLauncher({ app }: RunningApp): Promise<{ id: number; windows: number }> {
  return app.evaluate(({ BrowserWindow }, url) => {
    const launcher = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url);
    if (launcher === undefined) throw new Error('there is no launcher to crash');
    const { id } = launcher;
    return new Promise<{ id: number; windows: number }>((resolve) => {
      launcher.webContents.once('render-process-gone', () => {
        resolve({ id, windows: BrowserWindow.getAllWindows().length });
      });
      launcher.webContents.forcefullyCrashRenderer();
    });
  }, LAUNCHER_URL);
}

test.describe('a world whose friends window goes while it opens', () => {
  let made: Host | undefined;

  // Each test leaves the app without a working launcher, so each has an app and a world of its own.
  test.beforeEach(async () => {
    test.setTimeout(TEST_MS);
    made = await hostWithWorld('Fern Hollow');
  });

  test.afterEach(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  test('[lpw-14.4] a world whose friends window is closed before it opened to friends never opens to them, and its host plays on', async () => {
    test.setTimeout(TEST_MS);
    if (made === undefined) throw new Error('the host was not started');
    const host = made;
    const { world } = host;
    const beyond = lanAddresses().map((address) => ({ address, port: world.port }));

    // With its friends window left alone the same opening listens; how long that takes bounds the
    // wait below.
    const first = await friendsPanel(host);
    const chosen = { address: await chosenAddress(first), port: world.port };
    const from = Date.now();
    await openFromPanel(first, 'password', RIGHT);
    const took = Date.now() - from;
    expect(await tcpAnswer(chosen), 'PRECONDITION: the world opens to friends').toBe('connected');

    const { userDataDir } = host.running;
    await quit(host.running);
    host.running = await startApp(userDataDir);
    const { running } = host;
    const panel = await friendsPanel(host);
    await panel.locator('input[name="access"][value="password"]').check();
    await panel.locator('input[data-password]').fill(RIGHT);
    await closeLauncherAtNextWindow(running);
    await action(panel, 'open-friends').click();
    await gameOpens(running, panel, FRIENDS_LINE);
    await expect
      .poll(() => launcherPages(running).length, {
        message: 'the friends window is closed',
        timeout: GONE_MS,
      })
      .toBe(0);
    await expectPlayers(world, [world.player], 'the host plays the world');

    const until = Date.now() + took + HOLD_MS;
    while (Date.now() < until) {
      for (const to of beyond) expect(await tcpAnswer(to), to.address).toBe('ECONNREFUSED');
      // Seldom enough to leave the app the processor it would open with.
      await sleep(100);
    }
    expect(gamePages(running).length, 'the game window').toBe(1);
    expect(await connectionsOf(world, world.player), "the host's connection").toHaveLength(1);
    expect(await joinedPlayers(world), 'the players').toEqual([world.player]);
  });

  test('[lpw-14.4] a world whose friends window crashed while it was starting never opens to friends, and its host plays on', async () => {
    test.setTimeout(TEST_MS);
    if (made === undefined) throw new Error('the host was not started');
    const host = made;
    const { world } = host;
    const beyond = lanAddresses().map((address) => ({ address, port: world.port }));

    // With its friends window left alone the same opening listens; how long that takes bounds the
    // wait below.
    const first = await friendsPanel(host);
    const chosen = { address: await chosenAddress(first), port: world.port };
    const from = Date.now();
    await openFromPanel(first, 'password', RIGHT);
    const took = Date.now() - from;
    expect(await tcpAnswer(chosen), 'PRECONDITION: the world opens to friends').toBe('connected');

    const { userDataDir } = host.running;
    await quit(host.running);
    host.running = await startApp(userDataDir);
    const { running } = host;
    const panel = await friendsPanel(host);
    await panel.locator('input[name="access"][value="password"]').check();
    await panel.locator('input[data-password]').fill(RIGHT);
    await action(panel, 'open-friends').click();

    // The app makes the game window only once the world's host has answered it, and opens the world
    // to friends only after that: the host is held still until the crash has been noticed.
    let held: number[] = [];
    await expect
      .poll(
        () => {
          held = processesHolding(world.data);
          for (const pid of held) process.kill(pid, 'SIGSTOP');
          return held.length;
        },
        { message: "the world's host starts", timeout: WINDOW_MS, intervals: [20] },
      )
      .toBe(1);
    let crashed: { id: number; windows: number };
    try {
      crashed = await crashLauncher(running);
    } finally {
      for (const pid of held) process.kill(pid, 'SIGCONT');
    }
    expect(crashed.windows, 'PRECONDITION: the crash came before the game window').toBe(1);

    await gameOpens(running, panel, FRIENDS_LINE);
    const kept = await running.app.evaluate(
      ({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.isDestroyed() === false,
      crashed.id,
    );
    expect(kept, 'the crashed friends window is still a window').toBe(true);
    await expectPlayers(world, [world.player], 'the host plays the world');

    const until = Date.now() + took + HOLD_MS;
    while (Date.now() < until) {
      for (const to of beyond) expect(await tcpAnswer(to), to.address).toBe('ECONNREFUSED');
      // Seldom enough to leave the app the processor it would open with.
      await sleep(100);
    }
    expect(gamePages(running).length, 'the game window').toBe(1);
    expect(await connectionsOf(world, world.player), "the host's connection").toHaveLength(1);
    expect(await joinedPlayers(world), 'the players').toEqual([world.player]);
  });
});

// --- The window in front --------------------------------------------------------------------

/** The address in the window that has the focus. The main process is asked: Playwright makes every
 *  page believe it has the focus. */
const frontUrl = ({ app }: RunningApp): Promise<string> =>
  app.evaluate(
    ({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL() ?? 'no window',
  );

/** The window at `url` comes to the front and stays there. */
async function expectInFront(running: RunningApp, url: string, message: string): Promise<void> {
  await expect.poll(() => frontUrl(running), { message, timeout: FRONT_MS }).toBe(url);
  await hold(async () => {
    expect(await frontUrl(running), `${message}, and stays`).toBe(url);
  });
}

/** Bring the launcher to the front from the main process, as the player's desktop would. */
async function launcherToFront(running: RunningApp): Promise<void> {
  await running.app.evaluate(({ BrowserWindow }, url) => {
    const launcher = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL() === url);
    if (launcher === undefined) throw new Error('there is no launcher to bring forward');
    launcher.focus();
  }, LAUNCHER_URL);
  await expect
    .poll(() => frontUrl(running), {
      message: 'PRECONDITION: the launcher is in front',
      timeout: FRONT_MS,
    })
    .toBe(LAUNCHER_URL);
}

/** The launcher still shows the invite it showed, and the world listens at its address. */
async function expectStillOpen({ launcher, invite, lan }: OpenedWorld): Promise<void> {
  await expect(action(launcher, 'close-friends')).toBeVisible();
  await expect(launcher.locator('textarea[data-invite]')).toHaveValue(invite);
  expect(await tcpAnswer(lan), 'the address of the invite').toBe('connected');
}

interface FakePad {
  timestamp: number;
  readonly buttons: { pressed: boolean; touched: boolean; value: number }[];
}
type FakePadWindow = Window & { __mrFakePad?: FakePad };

/** Give the page one standard pad with every button up. */
const addFakePad = (page: Page): Promise<void> =>
  page.evaluate((count) => {
    const pad = {
      index: 0,
      id: 'mr-fake-pad (STANDARD GAMEPAD)',
      connected: true,
      mapping: 'standard',
      timestamp: 0,
      buttons: Array.from({ length: count }, () => ({ pressed: false, touched: false, value: 0 })),
      axes: [0, 0, 0, 0],
    };
    (window as unknown as FakePadWindow).__mrFakePad = pad;
    Object.defineProperty(navigator, 'getGamepads', {
      configurable: true,
      value: () => [pad, null, null, null],
    });
  }, PAD_BUTTONS);

/** Wait `count` animation frames in the page. */
const frames = (page: Page, count: number): Promise<void> =>
  page.evaluate(
    (n) =>
      new Promise<void>((resolve) => {
        const wait = (left: number): void => {
          if (left === 0) resolve();
          else requestAnimationFrame(() => wait(left - 1));
        };
        wait(n);
      }),
    count,
  );

/** Set the button `index` of the page's pad down or up, without waiting. */
const setButton = (page: Page, index: number, pressed: boolean): Promise<void> =>
  page.evaluate(
    (a) => {
      const pad = (window as unknown as FakePadWindow).__mrFakePad;
      const button = pad?.buttons[a.index];
      if (pad === undefined || button === undefined) throw new Error('no such fake pad button');
      button.pressed = a.pressed;
      button.touched = a.pressed;
      button.value = a.pressed ? 1 : 0;
      pad.timestamp += 1;
    },
    { index, pressed },
  );

/** Press Right on the pad until the focus is on the button `name`, once through the page's
 *  controls at most. */
async function padRightTo(page: Page, name: string): Promise<void> {
  const controls = 'button, input, select, textarea';
  const focusedAt = (): Promise<number> =>
    page.evaluate(
      (all) => [...document.querySelectorAll(all)].findIndex((el) => el === document.activeElement),
      controls,
    );
  const reached = (): Promise<boolean> =>
    action(page, name).evaluate((el) => el === document.activeElement);
  const limit = await page.locator(controls).count();
  for (let presses = 0; presses < limit && !(await reached()); presses += 1) {
    const from = await focusedAt();
    await setButton(page, PAD_RIGHT, true);
    await frames(page, 2);
    await setButton(page, PAD_RIGHT, false);
    await frames(page, 2);
    await expect
      .poll(focusedAt, { message: 'Right on the pad moves the focus', timeout: PRESS_MS })
      .not.toBe(from);
  }
  expect(await reached(), `the focus is on ${name}`).toBe(true);
}

test.describe('the window in front once a world is open to friends', () => {
  // The tests start the app differently, so each has an app and a world of its own.
  test.afterEach(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  test('from Big Picture mode the launcher comes in front with the invite, and its button brings the game back by pad with the world still open [rb-197.1] [rb-197.3]', async () => {
    test.setTimeout(TEST_MS);
    const host = await hostWithWorld('Fern Hollow', { SteamTenfoot: '1' });
    const { running } = host;
    const world = await opened(host, 'open');
    const { launcher } = world;
    await expectInFront(running, LAUNCHER_URL, 'the launcher is in front of the game');
    await expect(launcher.locator('textarea[data-invite]'), 'the invite').toBeVisible();

    await expect(action(launcher, 'show-game')).toBeVisible();
    await addFakePad(launcher);
    await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
    await padRightTo(launcher, 'show-game');
    await setButton(launcher, PAD_A, true);
    await frames(launcher, 2);
    // The release brings the game over this window, which may then draw no more frames.
    await setButton(launcher, PAD_A, false);
    await expectInFront(running, GAME_URL, 'the game is in front again');
    await expectStillOpen(world);

    await test.step('a launcher that crashes in front gives way to the game', async () => {
      await launcherToFront(running);
      await crashLauncher(running);
      await expectInFront(running, GAME_URL, 'the game is in front of the dead launcher');
    });
  });

  test('from a desktop the game stays in front, and the launcher brings it back by pointer and by key with the world still open [rb-197.5] [rb-197.3]', async () => {
    test.setTimeout(TEST_MS);
    const host = await hostWithWorld('Fern Hollow');
    const { running } = host;
    const world = await opened(host, 'open');
    const { launcher } = world;
    await expectInFront(running, GAME_URL, 'the game is in front after the opening');

    const back = action(launcher, 'show-game');
    await launcherToFront(running);
    await back.click({ timeout: PRESS_MS });
    await expectInFront(running, GAME_URL, 'a click brings the game to the front');

    await launcherToFront(running);
    await back.focus({ timeout: PRESS_MS });
    await launcher.keyboard.press('Enter');
    await expectInFront(running, GAME_URL, 'Enter brings the game to the front');
    await expectStillOpen(world);
  });
});

/** Every entry under `dir` by its relative path: a file as its SHA-256. */
function snapshot(dir: string): Record<string, string> {
  const names = readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort();
  return Object.fromEntries(
    names.map((name) => {
      const path = join(dir, name);
      return [
        name,
        statSync(path).isDirectory()
          ? 'directory'
          : createHash('sha256').update(readFileSync(path)).digest('hex'),
      ];
    }),
  );
}

/** The inode and modification time of `dir` and of every entry under it, by relative path: a write
 *  that leaves the same names and bytes still changes one of them. */
function stamps(dir: string): Record<string, { ino: number; mtimeMs: number }> {
  const names = ['.', ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()];
  return Object.fromEntries(
    names.map((name) => {
      const { ino, mtimeMs } = statSync(join(dir, name));
      return [name, { ino, mtimeMs }];
    }),
  );
}

test.describe('a world last played on a newer build', () => {
  // Each test leaves its world unopenable, so each has an app and a world of its own.
  test.afterEach(async () => {
    test.setTimeout(TEST_MS);
    await endAll();
  });

  function recordNewerBuild({ dir }: CreatedWorld): void {
    const state = { ...readState(dir), module: OTHER_MODULE, ordinal: NEWER_ORDINAL };
    writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  }

  /** Press "Play and open to friends" on the world in a new run of the app and see it refused.
   *  Not through `friendsPanel`, which waits until the world has no host. */
  async function refusedFromPanel(userDataDir: string, world: CreatedWorld): Promise<RunningApp> {
    const running = await startApp(userDataDir);
    const panel = await launcherAlone(running);
    await panel.locator(`button[data-friends="${world.id}"]`).click({ timeout: WINDOW_MS });
    await action(panel, 'open-friends').waitFor({ timeout: PRESS_MS });
    await chosenAddress(panel);
    await panel.locator('input[name="access"][value="open"]').check();
    await action(panel, 'open-friends').click();
    await expect
      .poll(() => said(panel, FRIENDS_LINE), {
        message: 'the panel says the world is from a newer version',
        timeout: PUBLISH_MS,
      })
      .toMatch(NEWER_VERSION);
    return running;
  }

  test('[wr261225-a.5] a newer world with no certificate is refused from Play and open to friends and gains none', async () => {
    test.setTimeout(TEST_MS);
    const { running: first, world } = await hostWithWorld('Fern Hollow');
    await quit(first);
    rmSync(join(world.dir, 'tls'), { recursive: true });
    recordNewerBuild(world);
    const before = snapshot(world.dir);
    const stampsBefore = stamps(world.dir);
    // Creating a world makes this directory, so it is there to be read.
    const backupsBefore = snapshot(backupsRoot(first.userDataDir));

    const running = await refusedFromPanel(first.userDataDir, world);
    await hold(() => {
      expect(processesHolding(world.data), 'no host').toEqual([]);
      expect(gamePages(running).length, 'game windows').toBe(0);
    });
    await quit(running);
    expect(snapshot(world.dir), 'the world is unchanged, still with no tls').toEqual(before);
    expect(stamps(world.dir), 'nothing in the world was written').toEqual(stampsBefore);
    const backupsAfter = snapshot(backupsRoot(first.userDataDir));
    expect(backupsAfter, 'the copies are unchanged').toEqual(backupsBefore);
  });

  test("[wr261225-a.5] a newer world's leftover host keeps running, with its record, when Play and open to friends refuses it", async () => {
    test.setTimeout(TEST_MS);
    const { running: killed, world } = await hostWithWorld('Fern Hollow');
    const [orphan] = processesHolding(world.data);
    if (orphan === undefined) throw new Error('PRECONDITION: the played world has no host');
    try {
      killed.main.kill('SIGKILL');
      await expect
        .poll(() => hasExited(killed.main), { message: 'the killed shell ends', timeout: GONE_MS })
        .toBe(true);
      await hold(() => {
        const hosts = processesHolding(world.data);
        expect(hosts, 'PRECONDITION: its host outlives it').toEqual([orphan]);
      });
      // Only a shell writes `state.json`, and there is none now.
      recordNewerBuild(world);
      const hostRecord = join(world.dir, 'host.json');
      expect(
        JSON.parse(readFileSync(hostRecord, 'utf8')),
        'PRECONDITION: the record names the leftover host',
      ).toMatchObject({ pid: orphan });
      // All but `data/`, which the running host writes.
      const besideData = (): Record<string, unknown> => ({
        names: namesIn(world.dir),
        host: readFileSync(hostRecord, 'utf8'),
        state: readFileSync(join(world.dir, 'state.json'), 'utf8'),
        tls: snapshot(join(world.dir, 'tls')),
      });
      const before = besideData();

      const running = await refusedFromPanel(killed.userDataDir, world);
      await hold(() => {
        expect(processesHolding(world.data), 'the leftover host alone').toEqual([orphan]);
        expect(besideData(), "the world's records").toEqual(before);
        expect(gamePages(running).length, 'game windows').toBe(0);
      });
    } finally {
      // Left on purpose, so ended here: the group's cleanup fails on a process a quit left.
      if (processesHolding(world.data).includes(orphan)) process.kill(orphan, 'SIGKILL');
      await expect
        .poll(() => processesHolding(world.data), {
          message: 'the leftover host is gone',
          timeout: GONE_MS,
        })
        .not.toContain(orphan);
    }
  });
});
