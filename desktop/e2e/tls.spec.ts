import { type ChildProcess, execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { get as httpsGet } from 'node:https';
import { createServer, connect as netConnect, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { type SecureVersion, connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  _electron,
  type ElectronApplication,
  expect,
  type Page,
  type Response,
  test,
} from '@playwright/test';
import { sqlRows } from '../../client/e2e/stdb';
import { CONTROLS_STORAGE_KEY } from '../../client/src/input/bindingStore';
import { DEFAULT_BINDINGS, type KeyCode } from '../../client/src/input/bindings';
import { glyph } from '../../client/src/input/glyphs';
import {
  DISPLAY_STORAGE_KEY,
  TEXT_STEP_PROP,
  TEXT_STEP_SCALE,
  type TextStep,
} from '../../client/src/ui/displayPrefs';
import { t, tf } from '../../client/src/ui/i18n/resolver';
import type { BeyondListener, HostGate } from '../electron/src/hostGate';
import type { WorldCert } from '../electron/src/worldCert';
import { shellDriver } from './driver';
import { endAll, quitApp } from './quit';

// tls.spec.ts: the gate's listener beyond loopback, the Electron shell's pin and a browser joiner,
// from outside. No path of the app opens that listener, so the gate runs in this process, in front
// of the loopback world global-setup.ts keeps, with a forwarder between them that counts the
// WebSocket upgrades reaching the world.
//
// The gate shares this process's event loop: nothing here may block it, so the `player` table is
// read with an asynchronous child process, never with client/e2e/stdb.ts's `ownerSql`. Tests run
// serially. Each closes what it opened and waits until its players have left. No fixed sleep:
// every wait polls a predicate with a bound.

test.skip(shellDriver().shell !== 'electron', 'only the Electron app checks a pin');
test.describe.configure({ mode: 'serial' });

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
const CLIENT_DIST = fileURLToPath(new URL('../../client/dist', import.meta.url));
const APP_ORIGIN = 'mr://app';
/** The game's page. The shell knocks at a pinned world's door from a window nobody sees, at another
 *  path of this origin, so a page at the origin is not yet the game. */
const GAME_URL = `${APP_ORIGIN}/`;
const LAUNCHER_ORIGIN = 'mr-shell://app';
const REFUSAL_LINE = 'this world could not be joined: ';
/** How a connection that opens a WebSocket on the world's server begins. */
const SUBSCRIBE_START = 'GET /v1/database/';

/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long a join may take to show on the server. */
const JOIN_MS = 30_000;
/** How long a closed page's player may take to leave. */
const SESSION_END_MS = 15_000;
/** How long a refused pin is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long a page Chromium's own check stops is watched for a join. */
const UNPINNED_HOLD_MS = 10_000;
/** How long a pinned server stays away under an open page: several of the client's tries. */
const AWAY_MS = 12_000;
/** How long a page may take to rejoin a server that is back: past the client's longest wait
 *  between two tries (30 s). */
const REJOIN_MS = 45_000;
/** How long one connection may take. */
const REQUEST_MS = 15_000;

interface Invite {
  readonly uri: string;
  readonly db: string;
  readonly fingerprint?: string;
}

interface RunningApp {
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
  /** What the app has written to stderr. */
  readonly stderr: () => string;
}

interface Forwarder {
  readonly port: number;
  /** How many WebSocket upgrades have reached the world's server. */
  readonly subscribes: () => number;
  readonly close: () => Promise<void>;
}

interface Rig {
  readonly root: string;
  readonly gate: HostGate;
  readonly forwarder: Forwarder;
  readonly cert: WorldCert;
  /** Another key pair and certificate: not the world's. */
  readonly other: WorldCert;
  /** The reason a refused pin is told with. */
  readonly pinRefused: string;
  /** The names of the client bundle's files. */
  readonly files: readonly string[];
}

interface Listening {
  readonly listener: BeyondListener;
  readonly port: number;
}

/** The machine's first IPv4 address that is not loopback, or 127.0.0.1 when it has none. */
const ADDR =
  Object.values(networkInterfaces())
    .flatMap((addresses) => addresses ?? [])
    .find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '127.0.0.1';

let made: Rig | undefined;
let listening: Listening | undefined;
/** The user-data directory and the player of the first pinned join. */
let firstJoin: { readonly dir: string; readonly identity: string } | undefined;
/** What `afterAll` undoes, last first. */
const cleanups: (() => Promise<void> | void)[] = [];

function rig(): Rig {
  if (made === undefined) throw new Error('the gate was not started');
  return made;
}

function beyond(): Listening {
  if (listening === undefined) throw new Error('nothing listens beyond loopback');
  return listening;
}

function world(): { port: number; db: string; server: string } {
  const uri = process.env.MR_DESKTOP_URI ?? '';
  const db = process.env.MR_DESKTOP_DB ?? '';
  const port = Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/.exec(uri)?.[1]);
  if (!Number.isInteger(port) || db === '') {
    throw new Error('MR_DESKTOP_URI and MR_DESKTOP_DB must name the loopback world');
  }
  return { port, db, server: `http://127.0.0.1:${port}` };
}

const authority = (): string => `${ADDR}:${beyond().port}`;

/** The invite to the gate as it listens now, pinned to `fingerprint`. */
const pinned = (fingerprint = rig().cert.fingerprint): Invite => ({
  uri: `wss://${authority()}`,
  db: world().db,
  fingerprint,
});

// --- The gate and what stands around it -----------------------------------------------------

/** A port of `address` nothing listens on now. */
function freePort(address: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, address, () => {
      const at = probe.address();
      probe.close(() =>
        typeof at === 'object' && at !== null
          ? resolve(at.port)
          : reject(new Error('no port was assigned')),
      );
    });
  });
}

/** Carry each connection to the loopback port `target`, counting those that open a WebSocket. */
async function startForwarder(target: number): Promise<Forwarder> {
  const sockets = new Set<Socket>();
  let subscribes = 0;
  const server = createServer((client) => {
    const host = netConnect(target, '127.0.0.1');
    for (const [socket, other] of [
      [client, host],
      [host, client],
    ] as const) {
      sockets.add(socket);
      socket.on('error', () => other.destroy());
      socket.once('close', () => {
        sockets.delete(socket);
        other.destroySoon();
      });
    }
    let head: string | undefined = '';
    client.on('data', (chunk: Buffer) => {
      if (head === undefined) return;
      head += chunk.toString('latin1');
      if (head.length < SUBSCRIBE_START.length) return;
      if (head.startsWith(SUBSCRIBE_START)) subscribes += 1;
      head = undefined;
    });
    client.pipe(host);
    host.pipe(client);
  });
  const port = await freePort('127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  return {
    port,
    subscribes: () => subscribes,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/** Have the gate listen beyond loopback on a port it has not just had, with the one certificate. */
async function listenAnew(): Promise<void> {
  // Drawn while the earlier listener still holds its own, so the address does change.
  await listenAt(await freePort(ADDR));
}

/** Have the gate listen beyond loopback on `port` alone, with `cert`. */
async function listenAt(port: number, cert: WorldCert = rig().cert): Promise<void> {
  const { gate, files } = rig();
  await stopListening();
  const listener = await gate.listenBeyond({
    address: ADDR,
    port,
    names: [`${ADDR}:${port}`],
    certPem: cert.certPem,
    keyPem: cert.keyPem,
    page: { dir: CLIENT_DIST, files },
  });
  listening = { listener, port };
}

async function stopListening(): Promise<void> {
  const open = listening;
  listening = undefined;
  await open?.listener.close();
}

// --- The world's players --------------------------------------------------------------------

const run = promisify(execFile);

/** The identities joined to the world now, lowercase hex, read without blocking the gate. */
async function players(): Promise<string[]> {
  const { server, db } = world();
  const { stdout } = await run('spacetime', ['sql', '-s', server, db, 'SELECT * FROM player'], {
    encoding: 'utf8',
    timeout: REQUEST_MS,
  });
  return sqlRows(stdout, 'player table').map((row) =>
    (row.identity ?? '').toLowerCase().replace(/^0x/, ''),
  );
}

async function newPlayers(before: readonly string[]): Promise<string[]> {
  return (await players()).filter((identity) => !before.includes(identity));
}

/** The one player who joins and was not in `before`. */
async function joinedIdentity(before: readonly string[], label: string): Promise<string> {
  let joined: string[] = [];
  await expect
    .poll(
      async () => {
        joined = await newPlayers(before);
        return joined.length;
      },
      { message: `${label}: exactly one new player joins`, timeout: JOIN_MS },
    )
    .toBe(1);
  const [identity] = joined;
  if (identity === undefined) throw new Error(`${label}: the new player is gone`);
  return identity;
}

async function expectNoPlayerLeft(before: readonly string[], label: string): Promise<void> {
  await expect
    .poll(() => newPlayers(before), {
      message: `${label}: the player leaves`,
      timeout: SESSION_END_MS,
    })
    .toEqual([]);
}

/** Over `ms`, no WebSocket reaches the world's server, no player joins and `check` holds. */
async function expectNobodyJoins(
  ms: number,
  before: readonly string[],
  label: string,
  check: (at: string) => void,
): Promise<void> {
  const { forwarder } = rig();
  const reached = forwarder.subscribes();
  const until = Date.now() + ms;
  for (let read = 1; read <= 3 || Date.now() < until; read += 1) {
    const at = `${label}: read ${read}`;
    // A child process each time, so the gate runs between two reads.
    expect(await newPlayers(before), `${at}, no player joins`).toEqual([]);
    expect(forwarder.subscribes(), `${at}, no WebSocket reaches the server`).toBe(reached);
    check(at);
  }
}

// --- The app --------------------------------------------------------------------------------

function freshDir(name: string): string {
  return mkdtempSync(join(rig().root, `${name}-`));
}

async function startApp(userDataDir: string): Promise<RunningApp> {
  const app = await _electron.launch({ args: [MAIN, `--user-data-dir=${userDataDir}`] });
  const main = app.process();
  let text = '';
  main.stderr?.on('data', (chunk: unknown) => {
    text += String(chunk);
  });
  return { app, main, stderr: () => text };
}

/** Start the app over `dir`, run `body`, always quit, and wait until its players have left. */
async function withApp(
  dir: string,
  before: readonly string[],
  label: string,
  body: (running: RunningApp) => Promise<void>,
): Promise<void> {
  const running = await startApp(dir);
  try {
    await body(running);
  } finally {
    await quitApp(running);
  }
  await expectNoPlayerLeft(before, `${label}: the app has quit`);
}

function pagesAt({ app }: RunningApp, origin: string): Page[] {
  return app.windows().filter((page) => !page.isClosed() && page.url().startsWith(`${origin}/`));
}

const windowCounts = (running: RunningApp): { game: number; launcher: number } => ({
  game: pagesAt(running, APP_ORIGIN).length,
  launcher: pagesAt(running, LAUNCHER_ORIGIN).length,
});

/** The launcher page, alone and loaded. */
async function launcherAlone(running: RunningApp, label: string): Promise<Page> {
  await expect
    .poll(() => windowCounts(running), {
      message: `${label}: the launcher is the one window`,
      timeout: WINDOW_MS,
    })
    .toEqual({ game: 0, launcher: 1 });
  const [launcher] = pagesAt(running, LAUNCHER_ORIGIN);
  if (launcher === undefined) throw new Error(`${label}: the launcher closed as soon as it opened`);
  await launcher.waitForLoadState('load');
  return launcher;
}

/** Paste `invite` into the launcher's address field as one JSON text and press Enter. */
async function paste(running: RunningApp, invite: Invite, label: string): Promise<Page> {
  const launcher = await launcherAlone(running, label);
  const field = launcher.locator('input[data-field="uri"]');
  await field.fill(JSON.stringify(invite));
  try {
    await field.press('Enter');
  } catch (error) {
    // The launcher closes once the game page has loaded, maybe under the key.
    if (!launcher.isClosed()) throw error;
  }
  return launcher;
}

/** Paste `invite` and return the game's own page. Fails if any other page is at the game's origin
 *  when that page is found. A launcher that shows a refusal instead fails the wait with the words
 *  it showed. */
async function openInvite(running: RunningApp, invite: Invite, label: string): Promise<Page> {
  const launcher = await paste(running, invite, label);
  let game: Page | undefined;
  const seen = async (): Promise<string> => {
    game = pagesAt(running, APP_ORIGIN).find((page) => page.url() === GAME_URL);
    if (game !== undefined) return 'the game window is open';
    return launcher
      .evaluate<string>(`document.querySelector('[data-status]')?.textContent ?? ''`)
      .catch(() => 'the launcher is gone');
  };
  await expect
    .poll(seen, { message: `${label}: the game window opens`, timeout: WINDOW_MS })
    .toBe('the game window is open');
  if (game === undefined) throw new Error(`${label}: no game page was kept`);
  // The shell destroys the window of the knock before it makes the game's.
  expect(
    pagesAt(running, APP_ORIGIN).map((page) => page.url()),
    `${label}: the game's page is alone at its origin`,
  ).toEqual([GAME_URL]);
  await game.waitForLoadState('load');
  return game;
}

/** Close the game window, and wait for the launcher and for the player to leave. */
async function closeGame(
  running: RunningApp,
  game: Page,
  before: readonly string[],
  label: string,
): Promise<void> {
  // The call may reject because its own window goes away mid-call.
  await game.evaluate('window.close()').catch(() => undefined);
  await launcherAlone(running, `${label}: the game window is closed`);
  await expectNoPlayerLeft(before, `${label}: the game window is closed`);
}

/** How often the app has said that a server's certificate is not the pinned one. */
const refusalsTold = ({ stderr }: RunningApp): number =>
  stderr().split(`${REFUSAL_LINE}${rig().pinRefused}`).length - 1;

/** Paste an invite whose pin is wrong: the app names the refusal for the `times`th time and is back
 *  at the launcher. */
async function expectPinRefused(running: RunningApp, times: number, label: string): Promise<void> {
  await paste(running, pinned(rig().other.fingerprint), label);
  await expectRefusalTold(running, times, label);
}

/** The frames open in the launcher's page. */
const messagesShown = (launcher: Page): Promise<{ title: string; text: string }[]> =>
  launcher.evaluate(() =>
    [...document.querySelectorAll('[data-frame]')].map((frame) => ({
      title: frame.querySelector('h2')?.textContent ?? '',
      text: frame.querySelector('p')?.textContent ?? '',
    })),
  );

/** The app names the refusal for the `times`th time and the launcher is its one window. The
 *  launcher shows that one refusal, which is closed here: nothing behind it takes a key. */
async function expectRefusalTold(running: RunningApp, times: number, label: string): Promise<void> {
  await expect
    .poll(() => refusalsTold(running), {
      message: `${label}: the refusal is told by name`,
      timeout: WINDOW_MS,
    })
    .toBe(times);
  const launcher = await launcherAlone(running, `${label}: refused`);
  await expect
    .poll(() => messagesShown(launcher), {
      message: `${label}: the launcher shows the refusal`,
      timeout: WINDOW_MS,
    })
    .toEqual([{ title: 'This world could not be joined', text: rig().pinRefused }]);
  await launcher
    .locator('[data-frame] button[data-action="close-message"]')
    .click({ timeout: REQUEST_MS });
  await expect
    .poll(() => messagesShown(launcher), {
      message: `${label}: the refusal is closed`,
      timeout: REQUEST_MS,
    })
    .toEqual([]);
}

interface FailedRequest {
  readonly url: string;
  readonly error: string;
}

/** From now on, keep every request of the app's default session that fails. */
async function recordFailures({ app }: RunningApp): Promise<void> {
  await app.evaluate(({ session }) => {
    const failed: { url: string; error: string }[] = [];
    (globalThis as { __mrE2eFailed?: unknown }).__mrE2eFailed = failed;
    session.defaultSession.webRequest.onErrorOccurred(({ url, error }) => {
      failed.push({ url, error });
    });
  });
}

const recordedFailures = ({ app }: RunningApp): Promise<FailedRequest[]> =>
  app.evaluate(
    () => (globalThis as { __mrE2eFailed?: { url: string; error: string }[] }).__mrE2eFailed ?? [],
  );

/** What the app's default session gets for `url`: the status, or the words of the failure. */
const defaultSessionAnswer = ({ app }: RunningApp, url: string): Promise<string> =>
  app.evaluate(
    ({ session }, { asked, ms }) =>
      session.defaultSession.fetch(asked, { signal: AbortSignal.timeout(ms) }).then(
        (response) => `status ${response.status}`,
        (error: unknown) => String(error),
      ),
    { asked: url, ms: REQUEST_MS },
  );

const SHELL_CONFIG = 'globalThis.__MR_SHELL_CONFIG__';

// --- Hooks ----------------------------------------------------------------------------------

test.beforeAll(async () => {
  test.setTimeout(60_000);
  // Loaded here, so a missing module fails these tests alone and never a run of the other shell.
  const { startGate } = await import('../electron/src/hostGate');
  const { ensureWorldCert } = await import('../electron/src/worldCert');
  const { nodeTokenDeps } = await import('../electron/src/worlds');
  const { listBundleFiles } = await import('../electron/src/bundleFiles');
  const { PIN_REFUSED } = await import('../electron/src/tlsPin');

  const root = mkdtempSync(join(tmpdir(), 'mr-desktop-tls-e2e-'));
  cleanups.push(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  );
  const [certDir, otherDir] = [join(root, 'cert'), join(root, 'other-cert')];
  mkdirSync(certDir);
  mkdirSync(otherDir);
  const cert = ensureWorldCert(certDir, nodeTokenDeps());
  const other = ensureWorldCert(otherDir, nodeTokenDeps());

  const forwarder = await startForwarder(world().port);
  cleanups.push(forwarder.close);
  const gate = await startGate({
    port: await freePort('127.0.0.1'),
    origin: APP_ORIGIN,
    db: world().db,
    host: { address: '127.0.0.1', port: forwarder.port },
  });
  cleanups.push(() => gate.close());
  made = {
    root,
    gate,
    forwarder,
    cert,
    other,
    pinRefused: PIN_REFUSED,
    files: listBundleFiles(CLIENT_DIST),
  };
  await listenAnew();
});

test.beforeEach(() => {
  test.info().annotations.push({ type: 'interface', description: `the gate listens on ${ADDR}` });
});

test.afterAll(async () => {
  for (const undo of cleanups.splice(0).reverse()) await undo();
});

// --- The gate itself ------------------------------------------------------------------------

/** The protocol and certificate (DER, hex) of a handshake with the gate, or `refused`. */
function handshake(maxVersion: SecureVersion): Promise<{ protocol: string; der: string } | string> {
  return new Promise((resolve) => {
    const socket = tlsConnect({
      host: ADDR,
      port: beyond().port,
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
        der: socket.getPeerCertificate().raw.toString('hex'),
      });
      socket.destroy();
    });
    socket.on('error', () => resolve('refused'));
  });
}

/** What a plaintext request to the gate gets: the bytes until the gate closes the socket. */
function plaintextAnswer(): Promise<{ closed: boolean; bytes: number }> {
  return new Promise((resolve) => {
    let bytes = 0;
    const socket = netConnect(beyond().port, ADDR, () => {
      socket.write(`GET /v1/ping HTTP/1.1\r\nHost: ${authority()}\r\n\r\n`);
    });
    socket.setTimeout(REQUEST_MS, () => {
      resolve({ closed: false, bytes });
      socket.destroy();
    });
    socket.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
    });
    socket.on('error', () => undefined);
    socket.once('close', () => resolve({ closed: true, bytes }));
  });
}

/** The status of `GET /v1/ping` over TLS. */
function securePing(): Promise<number> {
  return new Promise((resolve, reject) => {
    const asked = httpsGet(
      `https://${authority()}/v1/ping`,
      { rejectUnauthorized: false, agent: false },
      (response) => {
        response.on('error', () => undefined);
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`GET /v1/ping: no answer within ${REQUEST_MS} ms`));
    });
  });
}

test("[lpw-18.2] the gate beyond loopback speaks only TLS 1.3 with the world's certificate", async () => {
  test.setTimeout(90_000);
  const der = new X509Certificate(rig().cert.certPem).raw.toString('hex');
  expect(await handshake('TLSv1.3'), "the handshake shows the world's certificate").toEqual({
    protocol: 'TLSv1.3',
    der,
  });
  expect(await handshake('TLSv1.2'), 'an older TLS').toBe('refused');
  expect(await plaintextAnswer(), 'a plaintext request').toEqual({ closed: true, bytes: 0 });
  expect(await securePing(), 'the same request over TLS').toBe(200);
});

// --- The pin --------------------------------------------------------------------------------

test('[lpw-18.3] a pinned invite joins the world over wss', async () => {
  test.setTimeout(120_000);
  const label = 'pinned';
  const before = await players();
  const reached = rig().forwarder.subscribes();
  const dir = freshDir('app');
  const invite = pinned();
  await withApp(dir, before, label, async (running) => {
    const game = await openInvite(running, invite, label);
    expect(await game.evaluate<unknown>(SHELL_CONFIG), 'the document carries the pin').toEqual({
      connection: { ...invite, kind: 'private' },
      host: 'desktop',
    });
    const identity = await joinedIdentity(before, label);
    expect(rig().forwarder.subscribes() - reached, 'one WebSocket reached the server').toBe(1);
    firstJoin = { dir, identity };
  });
});

test('[lpw-18.3] the same address with another fingerprint is refused by name and opens no WebSocket', async () => {
  test.setTimeout(180_000);
  const label = 'wrong pin';
  const before = await players();
  await withApp(freshDir('app'), before, label, async (running) => {
    const game = await openInvite(running, pinned(), `${label}: the right one first`);
    await joinedIdentity(before, `${label}: the right one first`);
    await closeGame(running, game, before, label);
    expect(refusalsTold(running), 'nothing refused yet').toBe(0);

    const reached = rig().forwarder.subscribes();
    await expectPinRefused(running, 1, label);
    await expectNobodyJoins(HOLD_MS, before, label, (at) => {
      expect(windowCounts(running), `${at}, the launcher alone`).toEqual({ game: 0, launcher: 1 });
    });
    expect(rig().forwarder.subscribes(), 'no WebSocket since the paste').toBe(reached);
  });
});

test('[lpw-18.3] the right fingerprint still joins after a refusal, and a second refusal is named too [rb-198.5]', async () => {
  test.setTimeout(180_000);
  const label = 'after a refusal';
  const before = await players();
  await withApp(freshDir('app'), before, label, async (running) => {
    const reached = rig().forwarder.subscribes();
    await expectPinRefused(running, 1, `${label}: the first`);
    await expectPinRefused(running, 2, `${label}: the second`);
    expect(rig().forwarder.subscribes(), 'neither opened a WebSocket').toBe(reached);

    await openInvite(running, pinned(), `${label}: the right one`);
    await joinedIdentity(before, `${label}: the right one`);
    expect(refusalsTold(running), 'the right one is not refused').toBe(2);
  });
});

test("[lpw-18.5] the same server with no fingerprint is judged by Chromium's own certificate check", async () => {
  test.setTimeout(180_000);
  const label = 'no pin';
  const before = await players();
  await withApp(freshDir('app'), before, label, async (running) => {
    const game = await openInvite(running, pinned(), `${label}: the pinned one first`);
    await joinedIdentity(before, `${label}: the pinned one first`);
    await closeGame(running, game, before, label);

    const reached = rig().forwarder.subscribes();
    const { uri, db } = pinned();
    await recordFailures(running);
    const unpinned = await openInvite(running, { uri, db }, label);
    expect(await unpinned.evaluate<unknown>(SHELL_CONFIG), 'a document with no pin').toEqual({
      connection: { uri, db, kind: 'private' },
      host: 'desktop',
    });
    await expectNobodyJoins(UNPINNED_HOLD_MS, before, label, (at) => {
      expect(windowCounts(running).game, `${at}, the page stays open`).toBe(1);
    });
    const failed = (await recordedFailures(running)).filter(({ url }) => url.startsWith(`${uri}/`));
    expect(failed.length, "the page's WebSocket was tried and failed").toBeGreaterThan(0);
    expect(
      failed.map(({ error }) => error),
      'no failure is the answer of a refused pin',
    ).not.toContain('net::ERR_CERT_INVALID');
    // Electron may report a failed WebSocket without its cause, so the session itself is asked.
    expect(
      await defaultSessionAnswer(running, `https://${authority()}/v1/ping`),
      "Chromium's verdict on a certificate no authority signed",
    ).toContain('net::ERR_CERT_AUTHORITY_INVALID');
    expect(rig().forwarder.subscribes(), 'no WebSocket since the paste').toBe(reached);
    expect(running.stderr(), 'no pin was judged').not.toContain(rig().pinRefused);
    await closeGame(running, unpinned, before, `${label}: done`);
  });
});

test('[lpw-18.6] the same certificate at another address resumes the same player', async () => {
  test.setTimeout(180_000);
  if (firstJoin === undefined) throw new Error('PRECONDITION: no pinned join came before');
  const { dir, identity } = firstJoin;
  const before = await players();
  expect(before, 'PRECONDITION: the first player has left').not.toContain(identity);
  const { uri: earlierUri } = pinned();
  await listenAnew();
  expect(pinned().uri, 'PRECONDITION: the address changed').not.toBe(earlierUri);

  await withApp(dir, before, 'moved', async (running) => {
    await openInvite(running, pinned(), 'moved');
    expect(await joinedIdentity(before, 'moved'), 'the player of the old address').toBe(identity);
  });
  // The control: the identity comes from what that directory keeps, not from the server.
  await withApp(freshDir('app'), before, 'moved, fresh directory', async (running) => {
    await openInvite(running, pinned(), 'moved, fresh directory');
    expect(await joinedIdentity(before, 'moved, fresh directory')).not.toBe(identity);
  });
});

test('[lpw-18.3] a certificate that changes under an open window closes it with the named refusal', async () => {
  test.setTimeout(240_000);
  const label = 'changed certificate';
  const before = await players();
  try {
    await withApp(freshDir('app'), before, label, async (running) => {
      const game = await openInvite(running, pinned(), label);
      await joinedIdentity(before, label);
      expect(refusalsTold(running), 'the first certificate is not refused').toBe(0);

      const reached = rig().forwarder.subscribes();
      await listenAt(beyond().port, rig().other);
      await expectRefusalTold(running, 1, label);
      expect(game.isClosed(), 'the game window is closed').toBe(true);
      await expectNoPlayerLeft(before, label);
      await expectNobodyJoins(HOLD_MS, before, label, (at) => {
        expect(windowCounts(running), `${at}, the launcher alone`).toEqual({
          game: 0,
          launcher: 1,
        });
      });
      expect(rig().forwarder.subscribes(), 'no WebSocket since the change').toBe(reached);
      expect(refusalsTold(running), 'told once').toBe(1);
    });
  } finally {
    await listenAnew();
  }
});

test('[lpw-18.3] a pinned server that is away is no refusal, and the same window rejoins when it is back', async () => {
  test.setTimeout(240_000);
  const label = 'away';
  const before = await players();
  const { port } = beyond();
  try {
    await withApp(freshDir('app'), before, label, async (running) => {
      const game = await openInvite(running, pinned(), label);
      const identity = await joinedIdentity(before, label);

      await stopListening();
      await expectNoPlayerLeft(before, label);
      await expectNobodyJoins(AWAY_MS, before, label, (at) => {
        expect(windowCounts(running).game, `${at}, the game window stays open`).toBe(1);
        expect(refusalsTold(running), `${at}, nothing is refused`).toBe(0);
      });

      await listenAt(port);
      await expect
        .poll(() => newPlayers(before), {
          message: `${label}: the same player is back`,
          timeout: REJOIN_MS,
        })
        .toEqual([identity]);
      expect(game.isClosed(), 'in the same window').toBe(false);
      expect(refusalsTold(running), 'nothing was refused').toBe(0);
    });
  } finally {
    await listenAnew();
  }
});

// A page that has joined asks over https: first, with its token. One that never has holds no token,
// so its every try is a WebSocket alone.
test('[lpw-18.3] a server away when the window opens is refused once it shows another certificate', async () => {
  test.setTimeout(240_000);
  const label = 'never joined';
  const before = await players();
  const { port } = beyond();
  const invite = pinned();
  try {
    await withApp(freshDir('app'), before, label, async (running) => {
      const reached = rig().forwarder.subscribes();
      await stopListening();
      await openInvite(running, invite, label);
      await expectNobodyJoins(HOLD_MS, before, label, (at) => {
        expect(windowCounts(running).game, `${at}, the game window stays open`).toBe(1);
        expect(refusalsTold(running), `${at}, nothing is refused`).toBe(0);
      });

      await listenAt(port, rig().other);
      await expectRefusalTold(running, 1, label);
      expect(rig().forwarder.subscribes(), 'no WebSocket reached the server').toBe(reached);
    });
  } finally {
    await listenAnew();
  }
});

// --- The player's settings --------------------------------------------------------------------

/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long a page may take to answer a press. */
const PRESS_MS = 10_000;
/** The keys of a page with the default table. */
const [START_KEY = ''] = DEFAULT_BINDINGS.buttons.Start;
const [CONFIRM_KEY = ''] = DEFAULT_BINDINGS.buttons.A;
const [DOWN_KEY = ''] = DEFAULT_BINDINGS.buttons.Down;
const [NEXT_TAB_KEY = ''] = DEFAULT_BINDINGS.buttons.RB;
/** Two keys the default table binds to nothing. */
const FIRST_KEY: KeyCode = 'KeyK';
const SECOND_KEY: KeyCode = 'KeyG';
/** A stored string with the shape of a reconnect token. */
const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;

test.describe("the player's settings", () => {
  /** The world of the rig with no gate before it. */
  const unpinned = (): Invite => ({ uri: process.env.MR_DESKTOP_URI ?? '', db: world().db });

  /** Press a key, and wait two animation frames, so the page has drawn what it did. */
  async function pressKey(game: Page, code: KeyCode): Promise<void> {
    await game.keyboard.press(code);
    await game.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
  }

  /** How many menus, screens and sheets the game page shows. */
  const framesShown = (game: Page): Promise<number> =>
    game.evaluate<number>(
      `[...document.querySelectorAll('[aria-modal="true"], [data-context-sheet]')]
        .filter((el) => el.checkVisibility({ visibilityProperty: true })).length`,
    );

  const expectWorldDrawn = (game: Page, label: string): Promise<void> =>
    expect(game.locator('canvas.mr-world-canvas'), `${label}: the world is drawn`).toBeVisible({
      timeout: JOIN_MS,
    });

  /** Press Down until the cursor of `list` is on `key`, once through the list at most. */
  async function downTo(game: Page, list: string, key: string, label: string): Promise<void> {
    const cursor = (): Promise<string | null> =>
      game.evaluate<string | null>(
        `document.querySelector('${list} [aria-selected="true"]')?.getAttribute('data-nav-key') ?? null`,
      );
    await expect
      .poll(cursor, { message: `${label}: ${list} has a cursor`, timeout: PRESS_MS })
      .not.toBeNull();
    const rows = await game.locator(`${list} [data-nav-key]`).count();
    let at = await cursor();
    for (let presses = 0; at !== key && presses < rows; presses += 1) {
      const from = at;
      await pressKey(game, DOWN_KEY);
      await expect
        .poll(cursor, { message: `${label}: Down moves off ${from}`, timeout: PRESS_MS })
        .not.toBe(from);
      at = await cursor();
    }
    expect(at, `${label}: the cursor is on ${key}`).toBe(key);
  }

  /** Open Controls from the main menu with the keyboard, `confirm` the key that confirms. */
  async function openControls(game: Page, confirm: KeyCode, label: string): Promise<void> {
    await expectWorldDrawn(game, label);
    const entry = game.locator('#menu-rows [data-nav-key="controls"]');
    // Start also closes the menu, so it is pressed only while nothing is shown.
    const menuOpen = async (): Promise<boolean> => {
      if ((await framesShown(game)) === 0) await pressKey(game, START_KEY);
      return entry.isVisible();
    };
    await expect
      .poll(menuOpen, { message: `${label}: Start opens the main menu`, timeout: JOIN_MS })
      .toBe(true);
    await downTo(game, '#menu-rows', 'controls', label);
    await pressKey(game, confirm);
    await expect(
      game.locator('#controls-overlay'),
      `${label}: ${confirm} confirms: Controls opens`,
    ).toBeVisible({ timeout: PRESS_MS });
  }

  /** The open Controls shows `key` in Confirm's primary slot. */
  const expectConfirmSlot = (game: Page, key: KeyCode, label: string): Promise<void> =>
    expect(
      game.locator('#controls-rows [data-nav-key="A_0"]'),
      `${label}: Confirm's primary slot`,
    ).toHaveText(tf('controls.slot.primary', { label: t('controls.button.a'), key: glyph(key) }), {
      timeout: PRESS_MS,
    });

  async function expectTextStep(game: Page, step: TextStep, label: string): Promise<void> {
    const shown = (): Promise<string> =>
      game.evaluate(
        (name) => document.documentElement.style.getPropertyValue(name),
        TEXT_STEP_PROP,
      );
    await expect
      .poll(shown, { message: `${label}: the text size is ${step}`, timeout: JOIN_MS })
      .toBe(String(TEXT_STEP_SCALE[step]));
  }

  /** In the open Controls, put `next` in the place of the key that confirms, then choose a text
   *  size with it. */
  async function changeSettings(
    game: Page,
    confirm: KeyCode,
    next: KeyCode,
    step: TextStep,
    label: string,
  ): Promise<void> {
    await downTo(game, '#controls-rows', 'A_0', label);
    await pressKey(game, confirm);
    const capture = game.locator('#controls-capture');
    await expect(capture, `${label}: the slot waits for a key`).toBeVisible({ timeout: PRESS_MS });
    await pressKey(game, next);
    await expect(capture, `${label}: the slot has its key`).toBeHidden({ timeout: PRESS_MS });
    await expectConfirmSlot(game, next, label);

    for (const tab of ['shortcuts', 'display']) {
      await pressKey(game, NEXT_TAB_KEY);
      await expect(
        game.locator(`#controls-tab-${tab}`),
        `${label}: the tab ${tab}`,
      ).toHaveAttribute('aria-selected', 'true', { timeout: PRESS_MS });
    }
    await downTo(game, '#controls-rows', step, label);
    await pressKey(game, next);
    await expectTextStep(game, step, `${label}: chosen`);
  }

  /** The page plays with `confirm` and `step`. Leaves Controls open. */
  async function expectSettings(
    game: Page,
    confirm: KeyCode,
    step: TextStep,
    label: string,
  ): Promise<void> {
    await expectTextStep(game, step, label);
    await openControls(game, confirm, label);
    await expectConfirmSlot(game, confirm, label);
  }

  const storageOf = (game: Page): Promise<Record<string, string>> =>
    game.evaluate<Record<string, string>>('({ ...localStorage })');

  /** Write `records` into the page's storage. */
  const store = (game: Page, records: Readonly<Record<string, string>>): Promise<void> =>
    game.evaluate((given) => {
      for (const [key, value] of Object.entries(given)) localStorage.setItem(key, value);
    }, records);

  const displayRecord = (step: TextStep): string => JSON.stringify({ v: 1, textStep: step });

  /** The one reconnect token the joined page keeps. */
  async function keptToken(game: Page, label: string): Promise<string> {
    let tokens: string[] = [];
    const count = async (): Promise<number> => {
      tokens = Object.values(await storageOf(game)).filter((value) => TOKEN.test(value));
      return tokens.length;
    };
    await expect
      .poll(count, { message: `${label}: the page keeps one token`, timeout: JOIN_MS })
      .toBe(1);
    return tokens[0] ?? '';
  }

  /** `text` holds no part of `secrets`. A count, so a failure prints no token. */
  function expectHoldsNone(text: string, secrets: readonly string[], where: string): void {
    const parts = secrets.flatMap((secret) =>
      TOKEN.test(secret) ? [secret, secret.split('.')[2] ?? ''] : [secret],
    );
    expect(
      parts.every((part) => part !== ''),
      'every part is one to look for',
    ).toBe(true);
    expect(parts.filter((part) => text.includes(part)).length, where).toBe(0);
  }

  const settingsText = (dir: string): string => {
    const path = join(dir, 'player-settings.json');
    return existsSync(path) ? readFileSync(path, 'utf8') : '{}';
  };

  /** The shell's file holds the two records alone, the text size `step`, and none of `secrets`. */
  async function expectFile(
    dir: string,
    step: TextStep,
    secrets: readonly string[],
    label: string,
  ): Promise<void> {
    const seen = (): { kinds: string[]; display: unknown } => {
      const held = JSON.parse(settingsText(dir)) as Record<string, unknown>;
      return { kinds: Object.keys(held).sort(), display: held.display };
    };
    await expect
      .poll(seen, { message: `${label}: the shell's file`, timeout: PRESS_MS })
      .toEqual({ kinds: ['controls', 'display'], display: { v: 1, textStep: step } });
    expectHoldsNone(settingsText(dir), secrets, `${label}: tokens or planted keys in the file`);
  }

  test("a key and a text size changed in one world are the next world's, pinned or not, and a page loaded again keeps the newer ones [rb-196.1] [rb-196.2]", async () => {
    test.setTimeout(420_000);
    const before = await players();
    await withApp(freshDir('settings'), before, 'settings', async (running) => {
      const first = await openInvite(running, unpinned(), 'unpinned');
      await joinedIdentity(before, 'unpinned');
      await expectTextStep(first, 'normal', 'unpinned, at first');
      await openControls(first, CONFIRM_KEY, 'unpinned');
      await changeSettings(first, CONFIRM_KEY, FIRST_KEY, 'large', 'unpinned');
      await closeGame(running, first, before, 'unpinned');

      const second = await openInvite(running, pinned(), 'pinned');
      const identity = await joinedIdentity(before, 'pinned');
      await expectSettings(second, FIRST_KEY, 'large', 'pinned');
      await changeSettings(second, FIRST_KEY, SECOND_KEY, 'xlarge', 'pinned');

      const reached = rig().forwarder.subscribes();
      await second.reload();
      await expect
        .poll(() => rig().forwarder.subscribes(), {
          message: 'the page loaded again connects',
          timeout: JOIN_MS,
        })
        .toBeGreaterThan(reached);
      expect(await joinedIdentity(before, 'loaded again'), 'the same player').toBe(identity);
      await expectSettings(second, SECOND_KEY, 'xlarge', 'loaded again');
      await closeGame(running, second, before, 'pinned');

      const third = await openInvite(running, unpinned(), 'unpinned again');
      await joinedIdentity(before, 'unpinned again');
      await expectSettings(third, SECOND_KEY, 'xlarge', 'unpinned again');
    });
  });

  test("nothing else of a world's storage, its reconnect token first, reaches the shell's file or another world's storage [rb-196.4]", async () => {
    test.setTimeout(300_000);
    const before = await players();
    const dir = freshDir('carried');
    // No dots, which would give a name the shape of a token.
    const planted = {
      unpinned: { key: 'e2e-key-of-the-unpinned-world', value: 'planted-in-the-unpinned-world' },
      pinned: { key: 'e2e-key-of-the-pinned-world', value: 'planted-in-the-pinned-world' },
    };
    await withApp(dir, before, 'carried', async (running) => {
      const first = await openInvite(running, unpinned(), 'unpinned');
      await joinedIdentity(before, 'unpinned');
      const ofUnpinned = [
        await keptToken(first, 'unpinned'),
        planted.unpinned.key,
        planted.unpinned.value,
      ];
      await store(first, {
        [planted.unpinned.key]: planted.unpinned.value,
        [CONTROLS_STORAGE_KEY]: JSON.stringify({ v: 1, ...DEFAULT_BINDINGS }),
        [DISPLAY_STORAGE_KEY]: displayRecord('large'),
      });
      const keysBefore = Object.keys(await storageOf(first)).sort();
      await closeGame(running, first, before, 'unpinned');
      await expectFile(dir, 'large', ofUnpinned, 'after the unpinned world');

      const second = await openInvite(running, pinned(), 'pinned');
      await joinedIdentity(before, 'pinned');
      const ofPinned = [
        await keptToken(second, 'pinned'),
        planted.pinned.key,
        planted.pinned.value,
      ];
      expect(ofPinned[0] === ofUnpinned[0], 'each world has a token of its own').toBe(false);
      const inPinned = await storageOf(second);
      expect(inPinned[DISPLAY_STORAGE_KEY], 'the record did cross').toBe(displayRecord('large'));
      expectHoldsNone(JSON.stringify(inPinned), ofUnpinned, "the unpinned world's in the pinned");
      await store(second, {
        [planted.pinned.key]: planted.pinned.value,
        [DISPLAY_STORAGE_KEY]: displayRecord('xlarge'),
      });
      await closeGame(running, second, before, 'pinned');
      await expectFile(dir, 'xlarge', [...ofUnpinned, ...ofPinned], 'after the pinned world');

      const third = await openInvite(running, unpinned(), 'unpinned again');
      await joinedIdentity(before, 'unpinned again');
      const inUnpinned = await storageOf(third);
      expect(inUnpinned[DISPLAY_STORAGE_KEY], 'the record crossed back').toBe(
        displayRecord('xlarge'),
      );
      expectHoldsNone(JSON.stringify(inUnpinned), ofPinned, "the pinned world's in the unpinned");
      expect(Object.keys(inUnpinned).sort(), 'no key the page did not have').toEqual(keysBefore);
    });
  });

  /** What the main process keeps of the window that is not the game's. */
  interface OtherWindow {
    readonly win: { isDestroyed(): boolean; destroy(): void };
    /** The text size records that arrived from it, as they were sent. */
    readonly arrived: unknown[];
  }

  /** Open a hidden window at another path of the game's origin, with the game's preload and a
   *  storage of its own. Returns the address it shows. */
  async function openOtherWindow({ app }: RunningApp): Promise<string> {
    const { PLAYER_SETTINGS_CHANNEL } = await import('../electron/src/channels');
    return app.evaluate(
      async ({ BrowserWindow, ipcMain, session }, { channel, preload, url }) => {
        const partition = 'other-window';
        const scheme = new URL(url).protocol.slice(0, -1);
        const headers = { 'Content-Type': 'text/html' };
        const emptyPage = () => new globalThis.Response('<!doctype html>', { headers });
        session.fromPartition(partition).protocol.handle(scheme, emptyPage);
        const win = new BrowserWindow({
          show: false,
          webPreferences: {
            preload,
            partition,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
          },
        });
        const { webContents } = win;
        const arrived: unknown[] = [];
        (globalThis as { __mrE2eOther?: OtherWindow }).__mrE2eOther = { win, arrived };
        // Called after the app's own listener, which writes the file before it returns.
        ipcMain.on(channel, (event, _controls: unknown, display: unknown) => {
          if (event.sender === webContents) arrived.push(display);
        });
        await win.loadURL(url);
        return webContents.getURL();
      },
      {
        channel: PLAYER_SETTINGS_CHANNEL,
        preload: join(dirname(MAIN), 'gamePreload.cjs'),
        url: `${APP_ORIGIN}/other`,
      },
    );
  }

  /** Write `value` under `key` in the other window's storage, from its page. */
  const storeInOther = ({ app }: RunningApp, key: string, value: string): Promise<void> =>
    app.evaluate(
      async ({ webContents }, { url, code }) => {
        const other = webContents.getAllWebContents().find((contents) => contents.getURL() === url);
        if (other === undefined) throw new Error('the other window is gone');
        await other.executeJavaScript(code);
      },
      {
        url: `${APP_ORIGIN}/other`,
        code: `localStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
      },
    );

  const arrivedFromOther = ({ app }: RunningApp): Promise<unknown[]> =>
    app.evaluate(() => (globalThis as { __mrE2eOther?: OtherWindow }).__mrE2eOther?.arrived ?? []);

  const destroyOther = ({ app }: RunningApp): Promise<void> =>
    app.evaluate(() => {
      const win = (globalThis as { __mrE2eOther?: OtherWindow }).__mrE2eOther?.win;
      if (win !== undefined && !win.isDestroyed()) win.destroy();
    });

  test("a text size handed over by another window at the game's origin is not kept, and the game window's next one is [rb-196.5]", async () => {
    test.setTimeout(180_000);
    const label = 'another window';
    const before = await players();
    const dir = freshDir('other-window');
    await withApp(dir, before, label, async (running) => {
      const game = await openInvite(running, unpinned(), label);
      await joinedIdentity(before, label);
      await store(game, {
        [CONTROLS_STORAGE_KEY]: JSON.stringify({ v: 1, ...DEFAULT_BINDINGS }),
        [DISPLAY_STORAGE_KEY]: displayRecord('large'),
      });
      await expectFile(dir, 'large', [], `${label}: the game window's`);
      const held = settingsText(dir);

      try {
        expect(await openOtherWindow(running), "it is at the game's origin").toBe(
          `${APP_ORIGIN}/other`,
        );
        await storeInOther(running, DISPLAY_STORAGE_KEY, displayRecord('xlarge'));
        await expect
          .poll(() => arrivedFromOther(running), {
            message: `${label}: its text size reaches the main process`,
            timeout: PRESS_MS,
          })
          .toEqual([displayRecord('xlarge')]);
        expect(settingsText(dir), "the file is still the game window's").toBe(held);

        // The control: the same channel still takes what the game window hands over.
        await store(game, { [DISPLAY_STORAGE_KEY]: displayRecord('normal') });
        await expectFile(dir, 'normal', [], `${label}: the game window's next`);
      } finally {
        await destroyOther(running);
      }
    });
  });

  /** Put the `spacetimedb-standalone` of the `spacetime` CLI on PATH where the app looks for its
   *  host. */
  async function placeHost(): Promise<void> {
    const pathKey = 'spacetime Path: ';
    const { stdout } = await run('spacetime', ['--version'], { timeout: REQUEST_MS });
    const line = stdout.split('\n').find((l) => l.startsWith(pathKey));
    if (line === undefined) throw new Error('`spacetime --version` prints no path');
    mkdirSync(dirname(HOST_BINARY), { recursive: true });
    rmSync(HOST_BINARY, { force: true });
    symlinkSync(
      join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone'),
      HOST_BINARY,
    );
  }

  /** Create a world through the launcher and return its game page. A launcher that shows a refusal
   *  instead fails the wait with the words it showed. */
  async function createWorld(running: RunningApp, name: string): Promise<Page> {
    const launcher = await launcherAlone(running, name);
    const field = launcher.locator('input[data-new-world]');
    await field.fill(name, { timeout: WINDOW_MS });
    await field.press('Enter').catch((error: unknown) => {
      // The launcher closes once the game page has loaded, maybe under the key.
      if (!launcher.isClosed()) throw error;
    });
    let game: Page | undefined;
    const seen = async (): Promise<string> => {
      game = pagesAt(running, APP_ORIGIN).find((page) => page.url() === GAME_URL);
      if (game !== undefined) return 'the game window is open';
      return launcher
        .evaluate<string>(`document.querySelector('[data-world-status]')?.textContent ?? ''`)
        .catch(() => 'the launcher is gone');
    };
    await expect
      .poll(seen, { message: `${name}: the game window opens`, timeout: PUBLISH_MS })
      .toBe('the game window is open');
    if (game === undefined) throw new Error(`${name}: no game page was kept`);
    await game.waitForLoadState('load');
    return game;
  }

  test("a text size changed just before the app quits, while it hosts the open world, is a pinned world's at the next start [rb-196.2]", async () => {
    test.skip(process.platform !== 'linux', 'what a quit leaves is read from /proc');
    test.setTimeout(360_000);
    await placeHost();
    const before = await players();
    const dir = freshDir('hosting');
    const hosting = await startApp(dir);
    try {
      const game = await createWorld(hosting, 'Fern Hollow');
      await expectWorldDrawn(game, 'hosted');
      expect(
        await game.evaluate<unknown>(`${SHELL_CONFIG}?.connection?.db`),
        'the app hosts the open world',
      ).toMatch(/^world-[0-9a-f]{16}$/);
      await expectTextStep(game, 'normal', 'hosted');
      // The page and its preload share one sequence of timer ids. With every timer cleared in the
      // turn of the change, only the page's going can hand the change over.
      await game.evaluate(
        ({ key, value }) => {
          const last = window.setTimeout(() => {}, 0);
          for (let id = 1; id <= last; id += 1) window.clearInterval(id);
          localStorage.setItem(key, value);
        },
        { key: DISPLAY_STORAGE_KEY, value: displayRecord('xlarge') },
      );
      const { forced } = await quitApp(hosting);
      expect(forced, 'the app had to be ended by force').toBe(false);
    } finally {
      // The host too: a process that is left fails here.
      await endAll([{ ...hosting, userDataDir: dir }], dir, SESSION_END_MS);
    }

    await withApp(dir, before, 'started again', async (running) => {
      const game = await openInvite(running, pinned(), 'started again');
      await joinedIdentity(before, 'started again');
      await expectTextStep(game, 'xlarge', 'started again');
    });
  });
});

// --- A browser ------------------------------------------------------------------------------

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

/** Whether the page holds any of the client. */
const CLIENT_STATE = `document.querySelector('canvas') === null &&
  globalThis.__MR_SHELL_CONFIG__ === undefined ? 'no client' : 'the client'`;

test.describe('a browser joiner', () => {
  let browser: Page | undefined;
  let before: readonly string[] = [];

  function page(): Page {
    if (browser === undefined) throw new Error('the browser was not started');
    return browser;
  }

  test.beforeAll(async () => {
    test.setTimeout(90_000);
    await listenAnew();
    before = await players();
    const main = join(freshDir('browser-app'), 'main.cjs');
    writeFileSync(main, browserMain(Buffer.from(rig().cert.fingerprint, 'hex').toString('base64')));
    const app = await _electron.launch({
      args: [main, `--user-data-dir=${freshDir('browser-data')}`],
    });
    cleanups.push(async () => {
      await quitApp({ app, main: app.process() });
    });
    browser = await app.firstWindow();
  });

  test('[lpw-18.7] a browser loads the page from the gate and plays from that one origin', async () => {
    test.setTimeout(90_000);
    const asked: string[] = [];
    const sockets: string[] = [];
    page().on('request', (request) => asked.push(request.url()));
    page().on('websocket', (socket) => sockets.push(socket.url()));
    await page().goto(`https://${authority()}/`);

    expect(await page().evaluate<unknown>(SHELL_CONFIG)).toEqual({
      connection: { uri: `wss://${authority()}`, db: world().db, kind: 'private' },
    });
    await joinedIdentity(before, 'browser');

    expect(asked, 'the page itself was asked for').toContain(`https://${authority()}/`);
    expect(sockets.length, 'a WebSocket was opened').toBeGreaterThan(0);
    const own = [`https://${authority()}/`, `wss://${authority()}/`];
    const elsewhere = [...asked, ...sockets].filter(
      (url) => !/^(?:blob|data):/.test(url) && !own.some((origin) => url.startsWith(origin)),
    );
    expect(elsewhere, 'addresses off the one origin').toEqual([]);
  });

  test("[lpw-18.8] the gate's page is never stored and can register no service worker", async () => {
    test.setTimeout(120_000);
    const responses: Response[] = [];
    page().on('response', (response) => responses.push(response));
    await page().reload();
    const pathOf = (response: Response): string => new URL(response.url()).pathname;
    const servedAs = (matches: (path: string) => boolean): Response | undefined =>
      responses.find((response) => response.status() === 200 && matches(pathOf(response)));
    const isAsset = (path: string): boolean => path.startsWith('/assets/') && path.endsWith('.js');
    const wanted: readonly (readonly [string, (path: string) => boolean])[] = [
      ['the page', (path) => path === '/'],
      ['a script', isAsset],
      ['the wasm module', (path) => path.endsWith('.wasm')],
    ];
    for (const [what, matches] of wanted) {
      await expect
        .poll(() => servedAs(matches) !== undefined, {
          message: `the reload loads ${what}`,
          timeout: WINDOW_MS,
        })
        .toBe(true);
      const headers = servedAs(matches)?.headers() ?? {};
      expect(headers['cache-control'], `${what}: Cache-Control`).toBe('no-store');
      const workers = (headers['content-security-policy'] ?? '')
        .split(';')
        .map((directive) => directive.trim())
        .filter((directive) => /^worker-src(?:\s|$)/i.test(directive));
      expect(workers, `${what}: worker sources`).toEqual(['worker-src blob:']);
    }

    const script = servedAs(isAsset);
    if (script === undefined) throw new Error('the reload loaded no script');
    const refused = await page().evaluate<{ name: string; message: string }>(
      `navigator.serviceWorker.register(${JSON.stringify(pathOf(script))}).then(
        () => ({ name: 'registered', message: '' }),
        (error) => ({ name: error.name, message: error.message }),
      )`,
    );
    expect(refused).toEqual({
      name: 'SecurityError',
      message: expect.stringMatching(/Content Security Policy/),
    });
    expect(
      await page().evaluate<number>(
        'navigator.serviceWorker.getRegistrations().then((found) => found.length)',
      ),
      'registrations',
    ).toBe(0);

    expect(await page().evaluate<string>(CLIENT_STATE), 'while the gate serves it').toBe(
      'the client',
    );
    await stopListening();
    // A reload that fails in the network loaded nothing; any other failure shows its own words.
    const reloaded = await page()
      .reload()
      .then(
        () => page().evaluate<string>(CLIENT_STATE),
        (error: Error) => (/net::ERR_/.test(error.message) ? 'no client' : error.message),
      );
    expect(reloaded, 'after the gate stopped').toBe('no client');
  });
});
