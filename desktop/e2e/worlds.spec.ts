import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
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
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { shellDriver } from './driver';
import { commandLine, endAll, hasExited, processesHolding, quit as sharedQuit } from './quit';

// worlds.spec.ts: the worlds the Electron app keeps for its player, driven through the launcher
// page and seen from outside: the files under the user-data directory, /proc, and SQL asked of a
// world's own host as its owner.
//
// Every test makes its own user-data directory under one root and shares nothing with the world
// global-setup.ts keeps. `afterEach` quits what a test started, ends every process that still
// holds the root and removes the directories; it fails when an app had to be ended by force or left
// a process. Linux only (/proc). No fixed sleep: every wait polls a predicate with a bound.

test.skip(shellDriver().shell !== 'electron', 'worlds are kept by the Electron app only');
test.describe.configure({ mode: 'serial' });

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
/** What the build says of the module it embeds. */
const MODULE_JSON = join(dirname(MAIN), 'module', 'module.json');
/** A build of the module whose definition is not the embedded one's: it has two more reducers. */
const OTHER_BUILD = fileURLToPath(
  new URL('../../target/desktop-modules/dev_reducers.wasm', import.meta.url),
);
/** A reducer of both builds, and one of `OTHER_BUILD` alone. */
const SHARED_REDUCER = 'set_world_access';
const OTHER_REDUCER = 'grant_bait';
const APP_ORIGIN = 'mr://app';
const LAUNCHER_ORIGIN = 'mr-shell://app';
const REFUSAL_LINE = 'this world could not be opened: ';
const CANNOT_OPEN = 'this build cannot open this world';
const WORLD_ID = /^[0-9a-f]{16}$/;
/** A recorded module hash that is no build's. */
const OTHER_MODULE = '0'.repeat(64);

/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long a join, or the admission after it, may take to show. */
const JOIN_MS = 30_000;
/** How long a process that was told to stop may take to be gone. */
const GONE_MS = 15_000;
/** How long a refused action is watched for a late effect. */
const HOLD_MS = 3_000;
/** How long an orphaned host must outlive its shell to count as one. */
const ORPHAN_MS = 1_000;
/** How long one request may take. */
const REQUEST_MS = 10_000;
/** How long the launcher page may take to answer a key. */
const KEY_MS = 5_000;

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
  readonly name: string;
  readonly module: string | null;
  readonly lastPlayed: number | null;
  readonly upgrading?: string;
  readonly player?: string;
  /** The release ordinal of the build that recorded `module`. */
  readonly ordinal?: number;
  /** Present once the world's player turned telemetry on. */
  readonly telemetry?: 'on';
}

interface CreatedWorld {
  readonly id: string;
  readonly name: string;
  readonly dir: string;
  /** The host's data directory: only a host of this world has it on its command line. */
  readonly data: string;
  readonly backup: string;
  /** The identity the shell admitted, lowercase hex. */
  readonly player: string;
  /** The world's admission rows once it was created, each with the time it was written. */
  readonly admissions: unknown[][];
}

/** An open frame of the launcher's page. */
interface FrameShown {
  readonly title: string;
  readonly text: string;
  readonly buttons: readonly string[];
  /** The `data-action` of its button that has the focus; null while the focus is elsewhere. */
  readonly focus: string | null;
}

let root: string | undefined;
const launched: RunningApp[] = [];
const userDataDirs: string[] = [];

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

function descendsFrom(pid: number, ancestor: number): boolean {
  let at = pid;
  while (at > 1) {
    if (at === ancestor) return true;
    at = procState(at)?.parent ?? 0;
  }
  return false;
}

/** The one process that hosts the world whose data directory is `data`. */
function soleHost(data: string): number {
  const [pid, ...others] = processesHolding(data);
  if (pid === undefined || others.length > 0) {
    throw new Error(`the world has ${pid === undefined ? 0 : others.length + 1} hosts, not one`);
  }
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

// --- Files ----------------------------------------------------------------------------------

function freshUserDataDir(): string {
  const dir = mkdtempSync(join(testRoot(), 'app-'));
  userDataDirs.push(dir);
  return dir;
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** The names under `dir`, sorted; none when it does not exist. */
function namesIn(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

const worldsRoot = (userDataDir: string): string => join(userDataDir, 'worlds');
const backupsRoot = (userDataDir: string): string => join(userDataDir, 'world-backups');

/** Every entry under `dir` by its relative path: a file as its size and SHA-256. */
function snapshot(dir: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      const name = relative(dir, path);
      if (entry.isDirectory()) {
        entries[name] = 'directory';
        walk(path);
      } else if (entry.isFile()) {
        const bytes = readFileSync(path);
        entries[name] = `${bytes.length} ${createHash('sha256').update(bytes).digest('hex')}`;
      } else {
        entries[name] = 'neither a file nor a directory';
      }
    }
  };
  walk(dir);
  return entries;
}

/** The files under `dir` whose bytes hold `text`, by relative path, sorted. A file that goes away
 *  during the walk of a running app's directory is passed over. */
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

const statePath = (dir: string): string => join(dir, 'state.json');
const tokenPath = (dir: string): string => join(dir, 'owner-token');

function readState(dir: string): WorldState {
  return JSON.parse(readFileSync(statePath(dir), 'utf8')) as WorldState;
}

function writeState(dir: string, state: WorldState): void {
  writeFileSync(statePath(dir), JSON.stringify(state));
}

/** Make the closed world one that another build published last. */
function recordOtherModule({ dir }: CreatedWorld): void {
  writeState(dir, { ...readState(dir), module: OTHER_MODULE });
}

function ownerToken(dir: string): string {
  return readFileSync(tokenPath(dir), 'utf8').trim();
}

/** The hash of the module the build embeds. */
function embeddedHash(): string {
  const { sha256 } = JSON.parse(readFileSync(MODULE_JSON, 'utf8')) as { sha256?: unknown };
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`${MODULE_JSON} names no module hash`);
  }
  return sha256;
}

/** The release ordinal the build records beside that hash. */
function embeddedOrdinal(): number {
  const { ordinal } = JSON.parse(readFileSync(MODULE_JSON, 'utf8')) as { ordinal?: unknown };
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1) {
    throw new Error(`${MODULE_JSON} names no release ordinal: ${JSON.stringify(ordinal)}`);
  }
  return ordinal;
}

const MODULE_FILES = ['module.wasm', 'module.json'] as const;
/** Where the build's own module files are kept while `OTHER_BUILD` is in their place. */
let keptModule: string | undefined;

/** Put `OTHER_BUILD` in the place of the module the app embeds, and return its hash. */
function embedOtherBuild(): string {
  if (!existsSync(OTHER_BUILD)) {
    throw new Error(`${OTHER_BUILD} is missing: run \`just desktop-modules\` first`);
  }
  const bytes = readFileSync(OTHER_BUILD);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const described = JSON.parse(readFileSync(MODULE_JSON, 'utf8')) as Record<string, unknown>;
  const kept = mkdtempSync(join(testRoot(), 'module-'));
  for (const name of MODULE_FILES) {
    copyFileSync(join(dirname(MODULE_JSON), name), join(kept, name));
  }
  keptModule = kept;
  writeFileSync(join(dirname(MODULE_JSON), 'module.wasm'), bytes);
  writeFileSync(MODULE_JSON, JSON.stringify({ ...described, sha256 }));
  return sha256;
}

/** Put the build's own module back, if another is in its place. */
function restoreModule(): void {
  if (keptModule === undefined) return;
  for (const name of MODULE_FILES) {
    copyFileSync(join(keptModule, name), join(dirname(MODULE_JSON), name));
  }
  keptModule = undefined;
}

// --- Tokens and the host --------------------------------------------------------------------

/** The identity a token's payload names, or `undefined` when `text` is no token. */
function tokenIdentity(text: string): string | undefined {
  const [, payload, signature] = text.split('.');
  if (payload === undefined || signature === undefined) return undefined;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      hex_identity?: unknown;
    } | null;
    return typeof value?.hex_identity === 'string' ? value.hex_identity : undefined;
  } catch {
    return undefined;
  }
}

/** `token` with the same header and payload, signed by a key no host has. */
function signedByAnotherKey(token: string): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const signed = token.split('.').slice(0, 2).join('.');
  const signature = sign('sha256', Buffer.from(signed), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signed}.${signature.toString('base64url')}`;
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

type WorldPlace = Pick<CreatedWorld, 'id' | 'dir' | 'data'>;

/** The rows `sql` selects, asked of the open world's own host as the world's owner. */
async function ownerRows({ id, dir, data }: WorldPlace, sql: string): Promise<unknown[][]> {
  const answer = await ask(
    listenAddress(soleHost(data)),
    'POST',
    `/v1/database/world-${id}/sql`,
    { Authorization: `Bearer ${ownerToken(dir)}` },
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

function admissionRows(world: WorldPlace): Promise<unknown[][]> {
  return ownerRows(world, 'SELECT * FROM world_admission');
}

/** The names of the reducers of the module the open world runs. */
async function reducersOf({ id, data }: WorldPlace): Promise<string[]> {
  const path = `/v1/database/world-${id}/schema?version=9`;
  const answer = await ask(listenAddress(soleHost(data)), 'GET', path);
  expect(answer.status, `${path}: ${answer.body.slice(0, 300)}`).toBe(200);
  const { reducers } = JSON.parse(answer.body) as { reducers: { name: string }[] };
  return reducers.map(({ name }) => name);
}

/** The identities joined to the open world now. */
async function joinedPlayers(world: WorldPlace): Promise<string[]> {
  return (await ownerRows(world, 'SELECT identity FROM player')).map(([cell]) => identityIn(cell));
}

// --- The app --------------------------------------------------------------------------------

async function startApp(
  userDataDir: string,
  extraArgs: readonly string[] = [],
): Promise<RunningApp> {
  const app = await _electron.launch({
    args: [MAIN, `--user-data-dir=${userDataDir}`, ...extraArgs],
  });
  const main = app.process();
  let text = '';
  const keep = (chunk: unknown): void => {
    text += String(chunk);
  };
  main.stdout?.on('data', keep);
  main.stderr?.on('data', keep);
  const running = { userDataDir, app, main, output: () => text };
  launched.push(running);
  return running;
}

/** Quit the app and wait until it and every host it started are gone: the world is closed. */
const quit = (running: RunningApp): Promise<void> => sharedQuit(running, GONE_MS);

function pagesAt({ app }: RunningApp, origin: string): Page[] {
  return app.windows().filter((page) => !page.isClosed() && page.url().startsWith(`${origin}/`));
}

/** The launcher page, loaded and listing exactly the worlds on disk. */
async function launcherReady(running: RunningApp): Promise<Page> {
  await expect
    .poll(() => pagesAt(running, LAUNCHER_ORIGIN).length, {
      message: 'the launcher window appears',
      timeout: WINDOW_MS,
    })
    .toBe(1);
  const [launcher] = pagesAt(running, LAUNCHER_ORIGIN);
  if (launcher === undefined) throw new Error('the launcher closed as soon as it opened');
  await launcher.waitForLoadState('load');
  await launcher.locator('input[data-new-world]').waitFor({ timeout: WINDOW_MS });
  const onDisk = namesIn(worldsRoot(running.userDataDir));
  await expect
    .poll(async () => (await listedWorlds(launcher)).sort(), {
      message: 'the launcher lists every world directory',
      timeout: WINDOW_MS,
    })
    .toEqual(onDisk);
  return launcher;
}

/** The ids of the listed worlds, in the order shown. */
function listedWorlds(launcher: Page): Promise<string[]> {
  return launcher.evaluate<string[]>(
    `[...document.querySelectorAll('[data-world-list] button[data-world]')].map((b) => b.dataset.world)`,
  );
}

function worldStatus(launcher: Page): Promise<string> {
  return launcher.evaluate<string>(
    `(document.querySelector('[data-world-status]')?.textContent ?? '').trim()`,
  );
}

/** Press a key in the page; one that closes its window is pressed and never released. */
async function press(page: Page, key: string): Promise<void> {
  try {
    await page.keyboard.press(key);
  } catch (error) {
    if (!page.isClosed()) throw error;
  }
}

/** The game page once it has loaded. A launcher that shows a refusal instead fails the wait with
 *  the words it showed. */
async function gameOpens(running: RunningApp, launcher: Page): Promise<Page> {
  const seen = async (): Promise<string> => {
    if (pagesAt(running, APP_ORIGIN).length > 0) return 'the game window is open';
    return worldStatus(launcher).catch(() => 'the launcher is gone');
  };
  await expect
    .poll(seen, { message: 'the game window opens on the world', timeout: PUBLISH_MS })
    .toBe('the game window is open');
  const [game] = pagesAt(running, APP_ORIGIN);
  if (game === undefined) throw new Error('the game window closed as soon as it opened');
  await game.waitForLoadState('load');
  return game;
}

/** Create a world through the launcher, and wait until its player is admitted. */
async function createWorld(
  running: RunningApp,
  name: string,
): Promise<{ world: CreatedWorld; game: Page }> {
  const { userDataDir } = running;
  const before = namesIn(worldsRoot(userDataDir));
  const launcher = await launcherReady(running);
  await launcher.locator('input[data-new-world]').focus();
  await launcher.keyboard.type(name);
  await press(launcher, 'Enter');
  const game = await gameOpens(running, launcher);
  const [id, ...others] = namesIn(worldsRoot(userDataDir)).filter((n) => !before.includes(n));
  if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
  const dir = join(worldsRoot(userDataDir), id);
  await expect
    .poll(() => readState(dir), {
      message: `${name}: the shell admits its player and records it`,
      timeout: JOIN_MS,
    })
    .toMatchObject({ lastPlayed: expect.any(Number), player: expect.any(String) });
  const place = { id, dir, data: join(dir, 'data') };
  const world: CreatedWorld = {
    ...place,
    name,
    backup: join(backupsRoot(userDataDir), id),
    player: readState(dir).player ?? '',
    admissions: await admissionRows(place),
  };
  return { world, game };
}

/** Create a world in a launch of its own and quit. */
async function createdEarlier(userDataDir: string, name: string): Promise<CreatedWorld> {
  const running = await startApp(userDataDir);
  const { world } = await createWorld(running, name);
  await quit(running);
  return world;
}

const worldButton = (launcher: Page, { id }: CreatedWorld) =>
  launcher.locator(`button[data-world="${id}"]`);

/** Open `world` from the list and return its game page. */
async function openListed(running: RunningApp, world: CreatedWorld): Promise<Page> {
  const launcher = await launcherReady(running);
  await worldButton(launcher, world).click();
  return gameOpens(running, launcher);
}

/** Start the app, try to open `world`, see it refused with no game window and no host left, quit. */
async function expectCannotOpen(userDataDir: string, world: CreatedWorld): Promise<void> {
  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  await worldButton(launcher, world).click();
  await expect
    .poll(() => worldStatus(launcher), {
      message: 'the launcher says the build cannot open the world',
      timeout: PUBLISH_MS,
    })
    .toMatch(new RegExp(`^${CANNOT_OPEN}`));
  await expect
    .poll(() => processesHolding(world.data), {
      message: 'no host of the refused world is left',
      timeout: GONE_MS,
    })
    .toEqual([]);
  expect(pagesAt(running, APP_ORIGIN), 'no game window opened').toEqual([]);
  await quit(running);
}

/** The player joins again and the admission written at the creation is still there: a database
 *  published anew would hold no such row. */
async function expectEarlierDataKept(world: CreatedWorld): Promise<void> {
  await expect
    .poll(() => joinedPlayers(world), { message: 'the player is in the world', timeout: JOIN_MS })
    .toEqual([world.player]);
  expect(await admissionRows(world), 'the admission from before').toEqual(world.admissions);
}

// --- Hooks ----------------------------------------------------------------------------------

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mr-desktop-worlds-e2e-'));
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(standaloneBinary(), HOST_BINARY);
});

test.afterEach(async () => {
  try {
    await endAll(launched, testRoot(), GONE_MS);
  } finally {
    try {
      // Here too, because a test that ran out of time does not finish its body.
      restoreModule();
    } finally {
      for (const dir of userDataDirs.splice(0)) removeDir(dir);
    }
  }
});

test.afterAll(() => {
  if (root !== undefined) removeDir(root);
});

// --- Tests ----------------------------------------------------------------------------------

test('[lpw-13.1] creating a world publishes the embedded module as its owner and admits its player', async () => {
  test.setTimeout(240_000);
  const running = await startApp(freshUserDataDir());
  const { world, game } = await createWorld(running, 'Fern Hollow');
  const { id, dir, data } = world;

  expect(id, "the directory's name is an id").toMatch(WORLD_ID);
  expect(JSON.parse(readFileSync(join(dir, 'world.json'), 'utf8'))).toEqual({
    db: `world-${id}`,
    port: expect.any(Number),
    internalPort: expect.any(Number),
  });
  expect(readState(dir)).toMatchObject({ name: 'Fern Hollow', module: embeddedHash() });
  for (const name of ['data', join('keys', 'id_ecdsa.pub'), 'host.json']) {
    expect(existsSync(join(dir, name)), `${name} exists`).toBe(true);
  }
  expect(statSync(dir).mode & 0o777, "the directory is the user's alone").toBe(0o700);
  expect(statSync(tokenPath(dir)).mode & 0o777, "the token is the user's alone").toBe(0o600);

  const host = listenAddress(soleHost(data));
  const syncContent = async (headers: Record<string, string>): Promise<number> => {
    const path = `/v1/database/world-${id}/call/sync_content`;
    const json = { 'Content-Type': 'application/json' };
    return (await ask(host, 'POST', path, { ...json, ...headers }, '[]')).status;
  };
  expect(
    await syncContent({ Authorization: `Bearer ${ownerToken(dir)}` }),
    'the token on file is the owner',
  ).toBe(200);
  expect(await syncContent({}), 'nobody else is the owner').not.toBe(200);

  const stored = await game.evaluate<string[]>('Object.values(localStorage)');
  const identities = stored.map(tokenIdentity).filter((identity) => identity !== undefined);
  expect(identities, 'the one identity the page plays as').toEqual([world.player]);
  await expect
    .poll(() => joinedPlayers(world), { message: 'the page joins the world', timeout: JOIN_MS })
    .toEqual([world.player]);
  expect(
    world.admissions.map(([cell]) => identityIn(cell)),
    'the player alone is admitted',
  ).toEqual([world.player]);
});

/** All a page could show or keep: its document, its storage, its shell document and, in the
 *  launcher, what the bridge tells of the worlds. */
const PAGE_CONTENTS = `(async () => JSON.stringify([
  document.documentElement.outerHTML,
  Object.values(localStorage),
  Object.values(sessionStorage),
  globalThis.__MR_SHELL_CONFIG__ ?? null,
  (await globalThis.__MR_LAUNCHER__?.worlds?.list()) ?? null,
]))()`;

test('[lpw-13.2] the owner token is in no page, process argument, log or backup copy', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const first = await startApp(userDataDir);
  const { world, game: createdGame } = await createWorld(first, 'Fern Hollow');
  const token = ownerToken(world.dir);
  const needles = [token, token.split('.')[2] ?? ''];
  expect(needles[1]?.length, 'the token has a signature to look for').toBeGreaterThan(40);
  const expectNoToken = (text: string, where: string): void => {
    // A boolean, so a failure prints no token.
    for (const needle of needles) expect(text.includes(needle), where).toBe(false);
  };
  const expectNotInPage = async (page: Page, holds: string, where: string): Promise<void> => {
    const contents = await page.evaluate<string>(PAGE_CONTENTS);
    expect(contents, `${where}: the read reached the page's own data`).toContain(holds);
    expectNoToken(contents, where);
  };
  await expectNotInPage(createdGame, `world-${world.id}`, 'the game page of the creation');
  await quit(first);
  expectNoToken(first.output(), "the creating app's output");

  recordOtherModule(world);
  const second = await startApp(userDataDir);
  await expectNotInPage(await launcherReady(second), world.name, 'the launcher before the opening');
  const game = await openListed(second, world);
  expect(existsSync(join(world.backup, 'control-db')), 'the upgrade kept a backup copy').toBe(true);
  await expectNotInPage(game, `world-${world.id}`, 'the game page');

  const mainPid = second.main.pid ?? 0;
  const processes = allPids().filter(
    (pid) =>
      descendsFrom(pid, mainPid) || commandLine(pid).some((arg) => arg.includes(userDataDir)),
  );
  expect(processes, "the host is among the app's processes").toContain(soleHost(world.data));
  for (const pid of processes) {
    expectNoToken(commandLine(pid).join(' '), `the command line of process ${pid}`);
  }

  await game.evaluate('window.close()').catch(() => undefined);
  await expectNotInPage(await launcherReady(second), world.name, 'the launcher after the game');
  await quit(second);
  expectNoToken(second.output(), "the upgrading app's output");

  for (const needle of needles) {
    expect(filesHolding(userDataDir, needle), 'the files that hold the token').toEqual([
      join('worlds', world.id, 'owner-token'),
    ]);
  }
});

const FOCUSED_WORLD = 'document.activeElement?.dataset?.world ?? null';

async function expectFocusOn(launcher: Page, world: CreatedWorld, label: string): Promise<void> {
  await expect
    .poll(() => launcher.evaluate<string | null>(FOCUSED_WORLD), {
      message: `${label}: the focus is on ${world.name}`,
      timeout: KEY_MS,
    })
    .toBe(world.id);
}

test('[lpw-13.3] the list shows each world and is worked by the arrow keys, Enter and Escape', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const earlier = await createdEarlier(userDataDir, 'Fern Hollow');
  const later = await createdEarlier(userDataDir, 'Tidewater');

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  expect(await listedWorlds(launcher), 'the last played comes first').toEqual([
    later.id,
    earlier.id,
  ]);
  for (const world of [later, earlier]) {
    const text = (await worldButton(launcher, world).textContent()) ?? '';
    expect(text, 'the row names its world').toContain(world.name);
    expect(text, 'the row says when it was last played').toMatch(/last played .*\d/);
  }

  await expectFocusOn(launcher, later, 'the list appears');
  await press(launcher, 'ArrowDown');
  await expectFocusOn(launcher, earlier, 'ArrowDown');
  await press(launcher, 'ArrowUp');
  await expectFocusOn(launcher, later, 'ArrowUp');
  await press(launcher, 'ArrowDown');
  await expectFocusOn(launcher, earlier, 'ArrowDown again');
  await press(launcher, 'Enter');
  const game = await gameOpens(running, launcher);
  expect(
    await game.evaluate<unknown>('globalThis.__MR_SHELL_CONFIG__?.connection?.db'),
    'Enter opened the focused world',
  ).toBe(`world-${earlier.id}`);
  expect(processesHolding(earlier.data), 'its host runs on its data').toHaveLength(1);
  expect(processesHolding(later.data), 'the other world has no host').toEqual([]);
  await quit(running);

  const last = await startApp(userDataDir);
  await press(await launcherReady(last), 'Escape');
  await expect
    .poll(() => hasExited(last.main), { message: 'Escape ends the app', timeout: GONE_MS })
    .toBe(true);
});

test('[lpw-13.4] a world of another module is copied, published over and opened with its data', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const otherHash = embedOtherBuild();
  const creating = await startApp(userDataDir);
  const { world } = await createWorld(creating, 'Fern Hollow');
  const reducersBefore = await reducersOf(world);
  await quit(creating);
  restoreModule();
  expect(otherHash, 'PRECONDITION: the app now embeds another build').not.toBe(embeddedHash());
  expect(readState(world.dir).module, "the other build's module is recorded").toBe(otherHash);
  expect(reducersBefore, 'the world runs the other build').toEqual(
    expect.arrayContaining([SHARED_REDUCER, OTHER_REDUCER]),
  );
  expect(existsSync(world.backup), 'no copy before the upgrade').toBe(false);
  const dataBefore = snapshot(world.data);

  const running = await startApp(userDataDir);
  await openListed(running, world);
  const reducersAfter = await reducersOf(world);
  expect(reducersAfter, 'the world runs a module').toContain(SHARED_REDUCER);
  expect(reducersAfter, 'and it is the embedded one').not.toContain(OTHER_REDUCER);
  const state = readState(world.dir);
  expect(state.module, 'the embedded module is recorded').toBe(embeddedHash());
  expect(state, 'the upgrade is finished').not.toHaveProperty('upgrading');
  expect(namesIn(world.backup)).toEqual(expect.arrayContaining(['control-db', 'replicas']));
  expect(snapshot(world.backup), 'the copy is the data as it was').toEqual(dataBefore);
  await expectEarlierDataKept(world);
});

test('[lpw-13.5] a refused upgrade is told, undone at the next open and possible again after', async () => {
  test.setTimeout(420_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  recordOtherModule(world);
  const dataBefore = snapshot(world.data);
  const realToken = readFileSync(tokenPath(world.dir), 'utf8');
  writeFileSync(tokenPath(world.dir), signedByAnotherKey(realToken.trim()));

  await expectCannotOpen(userDataDir, world);
  expect(readState(world.dir), 'the upgrade is left unfinished').toMatchObject({
    module: OTHER_MODULE,
    upgrading: embeddedHash(),
  });
  expect(snapshot(world.backup), 'the copy is the data as it was').toEqual(dataBefore);

  await expectCannotOpen(userDataDir, world);
  const restored = readState(world.dir);
  expect(restored.module, 'the old module is recorded').toBe(OTHER_MODULE);
  expect(restored, 'no upgrade is under way').not.toHaveProperty('upgrading');
  expect(snapshot(world.data), 'the data is the copy').toEqual(snapshot(world.backup));

  writeFileSync(tokenPath(world.dir), realToken);
  const running = await startApp(userDataDir);
  await openListed(running, world);
  expect(readState(world.dir).module, 'the upgrade went through').toBe(embeddedHash());
  await expectEarlierDataKept(world);
});

/** Put the closed, upgraded world in the state on disk of a shell that died while it published, and
 *  return the snapshot of its backup copy. */
function leaveUpgradeUnfinished(world: CreatedWorld): Record<string, string> {
  const copy = snapshot(world.backup);
  const log = Object.keys(copy).find((name) => /(^|\/)clog\/[^/]+\.log$/.test(name));
  if (log === undefined) throw new Error('PRECONDITION: the copy holds no commit log');
  appendFileSync(join(world.data, log), Buffer.from([0x7f]));
  expect(snapshot(world.data), 'PRECONDITION: the data is not the copy').not.toEqual(copy);
  writeState(world.dir, {
    ...readState(world.dir),
    module: OTHER_MODULE,
    upgrading: embeddedHash(),
  });
  return copy;
}

test('[lpw-13.5] an upgrade a dead shell left unfinished is undone at the next open', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  recordOtherModule(world);
  const upgrade = await startApp(userDataDir);
  await openListed(upgrade, world);
  await quit(upgrade);
  const copy = leaveUpgradeUnfinished(world);

  await expectCannotOpen(userDataDir, world);
  expect(snapshot(world.data), 'the data is the copy again').toEqual(copy);
  expect(snapshot(world.backup), 'the copy is kept').toEqual(copy);
  const state = readState(world.dir);
  expect(state.module, 'the old module is recorded').toBe(OTHER_MODULE);
  expect(state, 'no upgrade is under way').not.toHaveProperty('upgrading');
});

/** The frames open in the launcher's page, the top one last. */
const framesShown = (launcher: Page): Promise<FrameShown[]> =>
  launcher.evaluate(() =>
    [...document.querySelectorAll('[data-frame]')].map((frame) => {
      const focused = document.activeElement;
      return {
        title: frame.querySelector('h2')?.textContent ?? '',
        text: frame.querySelector('p')?.textContent ?? '',
        buttons: [...frame.querySelectorAll('button')].map((button) => button.textContent ?? ''),
        focus:
          focused instanceof HTMLElement && frame.contains(focused)
            ? (focused.dataset.action ?? focused.tagName)
            : null,
      };
    }),
  );

/** Press Delete on the world's focused button and give `answer` in the question, with a click or
 *  with Tab and Enter. The list may be drawn again under the focus, so Delete is pressed until the
 *  question is shown. Returns the question. */
async function askRemoval(
  launcher: Page,
  world: CreatedWorld,
  answer: 'cancel-delete' | 'confirm-delete',
  by: 'pointer' | 'keys' = 'pointer',
): Promise<FrameShown> {
  const button = worldButton(launcher, world);
  const shown = async (): Promise<number> => {
    const { length } = await framesShown(launcher);
    if (length > 0) return length;
    await button.focus({ timeout: KEY_MS });
    await press(launcher, 'Delete');
    return 0;
  };
  await expect
    .poll(shown, { message: 'the page asks before the world is deleted', timeout: GONE_MS })
    .toBe(1);
  const [question] = await framesShown(launcher);
  if (question === undefined) throw new Error('the question is gone');
  if (by === 'pointer') {
    const choice = launcher.locator(`[data-frame] button[data-action="${answer}"]`);
    await choice.click({ timeout: KEY_MS });
    return question;
  }
  const focus = async () => (await framesShown(launcher)).map((frame) => frame.focus);
  await expect
    .poll(focus, { message: 'the question opens on Cancel', timeout: KEY_MS })
    .toEqual(['cancel-delete']);
  if (answer === 'confirm-delete') {
    await press(launcher, 'Tab');
    await expect
      .poll(focus, { message: 'Tab brings the focus to Delete', timeout: KEY_MS })
      .toEqual(['confirm-delete']);
  }
  await press(launcher, 'Enter');
  return question;
}

test('[lpw-13.6] a confirmed removal ends the host and takes the world and its copy, nothing else [rb-198.2]', async () => {
  test.setTimeout(420_000);
  const userDataDir = freshUserDataDir();
  const bystander = await createdEarlier(userDataDir, 'Tidewater');
  const doomed = await createdEarlier(userDataDir, 'Fern Hollow');
  const playedBefore = readState(doomed.dir).lastPlayed;

  // The first world gets a backup copy, and a host its killed shell leaves running.
  recordOtherModule(doomed);
  const killed = await startApp(userDataDir);
  await openListed(killed, doomed);
  await expect
    .poll(() => readState(doomed.dir).lastPlayed, { message: 'played now', timeout: JOIN_MS })
    .not.toBe(playedBefore);
  const orphan = soleHost(doomed.data);
  killed.main.kill('SIGKILL');
  await expect
    .poll(() => hasExited(killed.main), { message: 'the killed shell ends', timeout: GONE_MS })
    .toBe(true);
  await holdFor(ORPHAN_MS, () => {
    if (!isAlive(orphan)) throw new Error(`PRECONDITION: host ${orphan} died with its shell`);
  });

  mkdirSync(bystander.backup, { recursive: true });
  writeFileSync(join(bystander.backup, 'kept'), "the other world's copy");
  const bystanderDir = snapshot(bystander.dir);
  const bystanderBackup = snapshot(bystander.backup);
  const doomedBackup = snapshot(doomed.backup);

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  await askRemoval(launcher, doomed, 'cancel-delete');
  await expect
    .poll(() => worldStatus(launcher), { message: 'the removal is off', timeout: KEY_MS })
    .toBe('cancelled');
  await holdFor(HOLD_MS, (read) => {
    expect(isAlive(orphan), `read ${read + 1}: the host still runs`).toBe(true);
    expect(existsSync(tokenPath(doomed.dir)), `read ${read + 1}: the world stays`).toBe(true);
  });
  expect(snapshot(doomed.backup), 'the copy stays').toEqual(doomedBackup);
  expect((await listedWorlds(launcher)).sort()).toEqual([bystander.id, doomed.id].sort());

  const question = await askRemoval(launcher, doomed, 'confirm-delete', 'keys');
  expect(question.title, 'the question names the world').toContain(doomed.name);
  expect(question.buttons, 'its buttons').toEqual(['Cancel', 'Delete']);
  await expect
    .poll(() => listedWorlds(launcher), {
      message: 'the list shows the other world alone',
      timeout: JOIN_MS,
    })
    .toEqual([bystander.id]);
  expect(isAlive(orphan), 'the host is stopped').toBe(false);
  expect(processesHolding(doomed.data), "no process holds the world's data").toEqual([]);
  expect(namesIn(worldsRoot(userDataDir)), 'the worlds left').toEqual([bystander.id]);
  expect(namesIn(backupsRoot(userDataDir)), 'the copies left').toEqual([bystander.id]);
  expect(snapshot(bystander.dir), 'the other world is unchanged').toEqual(bystanderDir);
  expect(snapshot(bystander.backup), 'its copy is unchanged').toEqual(bystanderBackup);
});

/** What stands behind a question asked in the launcher: a world's button, Join and Close. */
const BEHIND = ['button[data-world]', 'button[data-action="join"]', 'button[data-action="close"]'];

interface Spot {
  readonly selector: string;
  readonly x: number;
  readonly y: number;
}

/** The middle of each of `BEHIND` that is in view, without those under a button of the frame. */
const spotsBehind = (launcher: Page): Promise<Spot[]> =>
  launcher.evaluate(
    (selectors) =>
      selectors.flatMap((selector) => {
        const control = document.querySelector(selector);
        if (control === null) throw new Error(`the launcher has no ${selector}`);
        const { left, top, width, height } = control.getBoundingClientRect();
        const spot = { selector, x: left + width / 2, y: top + height / 2 };
        const hit = document.elementFromPoint(spot.x, spot.y);
        return hit === null || hit.closest('[data-frame] button') !== null ? [] : [spot];
      }),
    BEHIND,
  );

/** Give the app's one window a content size, wait until its page has it, and return the old one. */
async function resizeLauncher(
  { app }: RunningApp,
  launcher: Page,
  size: readonly [width: number, height: number],
): Promise<[width: number, height: number]> {
  const old = await app.evaluate(
    ({ BrowserWindow }, { width, height }) => {
      const [win] = BrowserWindow.getAllWindows();
      if (win === undefined) throw new Error('the app has no window');
      const [oldWidth = 0, oldHeight = 0] = win.getContentSize();
      win.setContentSize(width, height);
      return { width: oldWidth, height: oldHeight };
    },
    { width: size[0], height: size[1] },
  );
  await expect
    .poll(() => launcher.evaluate(() => [window.innerWidth, window.innerHeight]), {
      message: 'PRECONDITION: the launcher has its new size',
      timeout: KEY_MS,
    })
    .toEqual([...size]);
  return [old.width, old.height];
}

/** How far down the page is at each of the next 30 frames, enough for a smooth scroll to show. */
const scrolledTo = (launcher: Page): Promise<number[]> =>
  launcher.evaluate(async () => {
    const seen: number[] = [];
    while (seen.length < 30) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      seen.push(window.scrollY);
    }
    return seen;
  });

test('while the page asks whether to delete a world, clicks and Tab act on nothing behind the question, and a double click on Delete or a launcher closed then deletes nothing [rb-198.6] [rb-198.3]', async () => {
  test.setTimeout(240_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  const before = snapshot(world.dir);

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  /** What both status lines say: a press that reached the page behind would change one. */
  const lines = (): Promise<string[]> =>
    launcher.evaluate(() =>
      [...document.querySelectorAll('[data-status], [data-world-status]')].map(
        (line) => line.textContent ?? '',
      ),
    );
  const linesBefore = await lines();
  const state = async () => ({
    games: pagesAt(running, APP_ORIGIN).length,
    launchers: pagesAt(running, LAUNCHER_ORIGIN).length,
    lines: await lines(),
    focus: (await framesShown(launcher)).map(({ focus }) => focus),
  });
  const untouched = { games: 0, launchers: 1, lines: linesBefore };

  const deleter = await launcher.locator(`button[data-delete="${world.id}"]`).boundingBox();
  if (deleter === null) throw new Error('the Delete button is not shown');
  await launcher.mouse.dblclick(deleter.x + deleter.width / 2, deleter.y + deleter.height / 2);
  await expect
    .poll(state, { message: 'a double click on Delete asks, and no more', timeout: KEY_MS })
    .toEqual({ ...untouched, focus: ['cancel-delete'] });

  const spots = await spotsBehind(launcher);
  expect(spots.length, 'places to click behind the question').toBeGreaterThan(0);
  for (const { selector, x, y } of spots) {
    await launcher.mouse.click(x, y);
    await expect
      .poll(state, { message: `a click where ${selector} is`, timeout: KEY_MS })
      .toEqual({ ...untouched, focus: ['cancel-delete'] });
  }
  // Once past the last of the question's two buttons.
  for (const presses of [1, 2, 3]) {
    await press(launcher, 'Tab');
    await expect
      .poll(state, { message: `Tab, ${presses} times`, timeout: KEY_MS })
      .toEqual({ ...untouched, focus: [expect.stringMatching(/^(?:cancel|confirm)-delete$/)] });
  }
  await holdFor(HOLD_MS, (read) => {
    expect(processesHolding(world.data), `read ${read + 1}: no host`).toEqual([]);
    expect(pagesAt(running, APP_ORIGIN), `read ${read + 1}: no game window`).toEqual([]);
    expect(launcher.isClosed(), `read ${read + 1}: the launcher is closed`).toBe(false);
    expect(existsSync(statePath(world.dir)), `read ${read + 1}: the world stays`).toBe(true);
  });

  // In a window too small for the page, no key or wheel scrolls it behind the question.
  const oldSize = await resizeLauncher(running, launcher, [500, 300]);
  const page = await launcher.evaluate(() => ({
    hidden: document.documentElement.scrollHeight - window.innerHeight,
    scrollY: window.scrollY,
  }));
  expect(page.hidden, 'PRECONDITION: the page is taller than its window').toBeGreaterThan(0);
  expect(page.scrollY, 'PRECONDITION: the page can scroll down').toBeLessThan(page.hidden);
  await press(launcher, 'PageDown');
  expect(new Set(await scrolledTo(launcher)), 'PageDown').toEqual(new Set([page.scrollY]));
  // The window's corner is the backdrop's.
  await launcher.mouse.move(4, 4);
  await launcher.mouse.wheel(0, 200);
  expect(new Set(await scrolledTo(launcher)), 'the wheel').toEqual(new Set([page.scrollY]));
  await resizeLauncher(running, launcher, oldSize);

  expect(await framesShown(launcher), 'the question is still open').toHaveLength(1);
  await launcher.evaluate('window.close()').catch(() => undefined);
  await expect
    .poll(() => hasExited(running.main), {
      message: 'the app ends with its launcher',
      timeout: GONE_MS,
    })
    .toBe(true);
  expect(snapshot(world.dir), 'the world is unchanged').toEqual(before);
});

test('when the host of a world open to friends dies, its launcher loads again and says so once, and Enter closes the message [rb-198.5]', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  await launcher.locator(`button[data-friends="${world.id}"]`).click();
  const openToFriends = launcher.locator('button[data-action="open-friends"]');
  await openToFriends.waitFor({ timeout: KEY_MS });
  if ((await launcher.locator('select[data-address]').inputValue()) === '') {
    throw new Error('PRECONDITION: this computer has no network address');
  }
  await launcher.locator('input[name="access"][value="open"]').check();
  await openToFriends.click();
  const friendsSay = async (): Promise<string> => {
    if (await launcher.locator('button[data-action="close-friends"]').isVisible()) return 'open';
    return (await launcher.locator('[data-friends-status]').textContent()) ?? '';
  };
  await expect
    .poll(friendsSay, { message: 'the world opens to friends', timeout: PUBLISH_MS })
    .toBe('open');
  await gameOpens(running, launcher);

  // Gone once the page is loaded again.
  await launcher.evaluate('window.__mrE2eEarlierPage = true');
  process.kill(soleHost(world.data), 'SIGKILL');
  await expect
    .poll(() => pagesAt(running, APP_ORIGIN).length, {
      message: 'the game window goes',
      timeout: GONE_MS,
    })
    .toBe(0);
  const launcherNow = async () => ({
    loadedAgain: await launcher.evaluate<boolean>('window.__mrE2eEarlierPage === undefined'),
    frames: await framesShown(launcher),
  });
  await expect
    .poll(() => launcherNow().catch(() => 'the page is loading'), {
      message: 'the launcher loads again and shows the message',
      timeout: WINDOW_MS,
    })
    .toMatchObject({
      loadedAgain: true,
      frames: [
        {
          title: 'This world has closed',
          text: 'its host stopped; open the world again',
          focus: 'close-message',
        },
      ],
    });
  expect(pagesAt(running, LAUNCHER_ORIGIN), 'one launcher').toHaveLength(1);

  await press(launcher, 'Enter');
  const afterClose = async () => ({
    frames: (await framesShown(launcher)).length,
    focusOnControl: await launcher.evaluate<boolean>(
      `document.activeElement?.matches('button, input, select, textarea') === true &&
        document.activeElement.closest('[data-frame], [hidden], [inert]') === null`,
    ),
    games: pagesAt(running, APP_ORIGIN).length,
  });
  const closed = { frames: 0, focusOnControl: true, games: 0 };
  await expect
    .poll(afterClose, { message: 'Enter closes the message', timeout: KEY_MS })
    .toEqual(closed);
  const until = Date.now() + HOLD_MS;
  let seen = await afterClose();
  while (seen.frames === 0 && Date.now() < until) seen = await afterClose();
  expect(seen, 'no message comes back').toEqual(closed);
});

test('[lpw-13] --mr-world on a listed world is refused and changes nothing', async () => {
  test.setTimeout(240_000);
  const world = await createdEarlier(freshUserDataDir(), 'Fern Hollow');
  const before = snapshot(world.dir);

  // The package's main module is the path of its binary, whatever its types say.
  const electronPath = (await import('electron')).default as unknown as string;
  // Not through Playwright, so stderr is read from its first byte; the sandbox is off as
  // Playwright has it on Linux.
  const child = spawn(
    electronPath,
    ['--no-sandbox', MAIN, `--user-data-dir=${freshUserDataDir()}`, `--mr-world=${world.dir}`],
    { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } },
  );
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
    await holdFor(HOLD_MS, (read) => {
      expect(processesHolding(world.data), `read ${read + 1}: no host`).toEqual([]);
    });
  } finally {
    child.kill('SIGKILL');
    await expect.poll(() => child.pid === undefined || hasExited(child)).toBe(true);
  }
  expect(snapshot(world.dir), 'the world is unchanged').toEqual(before);
});

const tlsPath = (dir: string, name = ''): string => join(dir, 'tls', name);

/** The hash of each of the world's two TLS files, so a failure prints no key. */
function tlsHashes({ dir }: CreatedWorld): { cert: string; key: string } {
  const hashOf = (name: string): string =>
    createHash('sha256')
      .update(readFileSync(tlsPath(dir, name)))
      .digest('hex');
  return { cert: hashOf('cert.pem'), key: hashOf('key.pem') };
}

test('[lpw-18.1] a created world has its own key and certificate, kept for the user alone', async () => {
  test.setTimeout(240_000);
  const running = await startApp(freshUserDataDir());
  const { world } = await createWorld(running, 'Fern Hollow');
  const { dir } = world;

  expect(statSync(tlsPath(dir)).mode & 0o777, "the directory is the user's alone").toBe(0o700);
  expect(statSync(tlsPath(dir, 'key.pem')).mode & 0o777, "the key is the user's alone").toBe(0o600);
  const certificate = new X509Certificate(readFileSync(tlsPath(dir, 'cert.pem')));
  const key = createPrivateKey(readFileSync(tlsPath(dir, 'key.pem')));
  expect(certificate.checkPrivateKey(key), 'the certificate is over the key').toBe(true);

  const spki = certificate.publicKey.export({ type: 'spki', format: 'der' });
  const named = (): string => {
    const path = tlsPath(dir, 'named');
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : 'no such file';
  };
  await expect
    .poll(named, { message: 'the world is named by its certificate', timeout: JOIN_MS })
    .toBe(createHash('sha256').update(spki).digest('hex'));
});

/** Close the world's page and open the world again, or `next`, in the same run of the app. */
async function reopen(
  running: RunningApp,
  game: Page,
  world: CreatedWorld,
  next: CreatedWorld = world,
): Promise<void> {
  await game.evaluate('window.close()').catch(() => undefined);
  await expect
    .poll(() => processesHolding(world.data), {
      message: 'the closed world has no host',
      timeout: GONE_MS,
    })
    .toEqual([]);
  const launcher = await launcherReady(running);
  // The app may still count the world as open for a moment after its host is gone.
  const opened = async (): Promise<number> => {
    if (pagesAt(running, APP_ORIGIN).length === 0) {
      await worldButton(launcher, next)
        .click({ timeout: KEY_MS })
        .catch(() => undefined);
    }
    return pagesAt(running, APP_ORIGIN).length;
  };
  await expect
    .poll(opened, { message: 'the world opens again', timeout: PUBLISH_MS, intervals: [1_000] })
    .toBe(1);
}

test('[lpw-18.1] the certificate is the same file after a restart, an upgrade and a restore, and no copy holds its key', async () => {
  test.setTimeout(480_000);
  const userDataDir = freshUserDataDir();
  const backups = backupsRoot(userDataDir);
  const first = await startApp(userDataDir);
  const { world, game } = await createWorld(first, 'Fern Hollow');
  const made = tlsHashes(world);
  const keyLines = readFileSync(tlsPath(world.dir, 'key.pem'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line !== '' && !line.startsWith('-----'));
  expect(keyLines.length, 'the key has a body to look for').toBeGreaterThan(0);
  const expectNoKeyInBackups = (when: string): void => {
    expect(existsSync(join(world.backup, 'control-db')), `${when}: there is a copy`).toBe(true);
    const keyFiles = Object.keys(snapshot(backups)).filter((name) => basename(name) === 'key.pem');
    expect(keyFiles, `${when}: key files among the copies`).toEqual([]);
    // Counted, so a failure prints no key.
    const held = keyLines.filter((line) => filesHolding(backups, line).length > 0).length;
    expect(held, `${when}: lines of the key among the copies`).toBe(0);
  };

  await reopen(first, game, world);
  expect(tlsHashes(world), 'after the world was closed and opened').toEqual(made);
  await quit(first);

  const second = await startApp(userDataDir);
  await openListed(second, world);
  expect(tlsHashes(world), 'after a restart of the app').toEqual(made);
  await quit(second);

  recordOtherModule(world);
  const upgrade = await startApp(userDataDir);
  await openListed(upgrade, world);
  expect(readState(world.dir).module, 'the upgrade went through').toBe(embeddedHash());
  expect(tlsHashes(world), 'after an upgrade').toEqual(made);
  await quit(upgrade);
  expectNoKeyInBackups('after an upgrade');

  const copy = leaveUpgradeUnfinished(world);
  await expectCannotOpen(userDataDir, world);
  expect(snapshot(world.data), 'the data was restored').toEqual(copy);
  expect(tlsHashes(world), 'after a restore').toEqual(made);
  expectNoKeyInBackups('after a restore');
});

test('[lpw-18.1] a world made before certificates gets one at its next open', async () => {
  test.setTimeout(240_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  removeDir(tlsPath(world.dir));

  await openListed(await startApp(userDataDir), world);
  expect(existsSync(tlsPath(world.dir, 'key.pem')), 'the key').toBe(true);
  expect(existsSync(tlsPath(world.dir, 'cert.pem')), 'the certificate').toBe(true);
});

test("[wr261225-a.2] the build records an ordinal beside its module's hash, and a created world records it with the module", async () => {
  test.setTimeout(300_000);
  const recorded = { module: embeddedHash(), ordinal: embeddedOrdinal() };
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  const { ordinal, ...rest } = readState(world.dir);
  expect({ module: rest.module, ordinal }, 'after the creation').toEqual(recorded);

  // With no ordinal on file, only the end of the upgrade can have put it there.
  writeState(world.dir, { ...rest, module: OTHER_MODULE });
  await openListed(await startApp(userDataDir), world);
  expect(readState(world.dir), 'after an upgrade').toMatchObject(recorded);
});

test('[wr261225-a.1] a world last played on a newer build is refused from the list and left as it was', async () => {
  test.setTimeout(300_000);
  const ordinal = embeddedOrdinal();
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  mkdirSync(world.backup, { recursive: true });
  writeFileSync(join(world.backup, 'kept'), 'the copy of an earlier upgrade');
  writeState(world.dir, {
    ...readState(world.dir),
    module: OTHER_MODULE,
    ordinal: ordinal + 1,
  });
  const dirBefore = snapshot(world.dir);
  const backupsBefore = snapshot(backupsRoot(userDataDir));

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  await worldButton(launcher, world).click();
  await expect
    .poll(() => worldStatus(launcher), {
      message: 'the launcher says the world is from a newer version',
      timeout: PUBLISH_MS,
    })
    .toMatch(new RegExp(`^${CANNOT_OPEN}: .*last played on a newer version of the game`));
  await holdFor(HOLD_MS, (read) => {
    expect(processesHolding(world.data), `read ${read + 1}: no host`).toEqual([]);
    expect(pagesAt(running, APP_ORIGIN), `read ${read + 1}: no game window`).toEqual([]);
  });
  await expect(worldButton(launcher, world), 'the world is still listed').toContainText(world.name);
  await quit(running);
  expect(snapshot(world.dir), 'the world is unchanged').toEqual(dirBefore);
  expect(snapshot(backupsRoot(userDataDir)), 'the copies are unchanged').toEqual(backupsBefore);

  // The ordinal was the obstacle: recorded as this build's own again, the world opens.
  writeState(world.dir, { ...readState(world.dir), module: embeddedHash(), ordinal });
  await openListed(await startApp(userDataDir), world);
  await expectEarlierDataKept(world);
});

/** Make the world one that the next release of the game played last. */
function recordNewerBuild({ dir }: CreatedWorld): void {
  writeState(dir, { ...readState(dir), module: OTHER_MODULE, ordinal: embeddedOrdinal() + 1 });
}

/** Click `world` and see it refused as a newer build's. The status line is emptied first, so the
 *  words read are the answer to this click. */
async function clickRefusedAsNewer(launcher: Page, world: CreatedWorld): Promise<void> {
  await launcher.evaluate(`document.querySelector('[data-world-status]').textContent = ''`);
  await worldButton(launcher, world).click();
  await expect
    .poll(() => worldStatus(launcher), {
      message: 'the launcher says the world is from a newer version',
      timeout: PUBLISH_MS,
    })
    .toMatch(new RegExp(`^${CANNOT_OPEN}: .*last played on a newer version of the game`));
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

test('[wr261225-a.5] a newer world with no certificate is refused from the list and gains none', async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const world = await createdEarlier(userDataDir, 'Fern Hollow');
  removeDir(tlsPath(world.dir));
  recordNewerBuild(world);
  const dirBefore = snapshot(world.dir);
  const stampsBefore = stamps(world.dir);
  const backupsBefore = snapshot(backupsRoot(userDataDir));

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  for (const attempt of ['first', 'second']) {
    await clickRefusedAsNewer(launcher, world);
    await holdFor(HOLD_MS, (read) => {
      const when = `${attempt} attempt, read ${read + 1}`;
      expect(processesHolding(world.data), `${when}: no host`).toEqual([]);
      expect(pagesAt(running, APP_ORIGIN), `${when}: no game window`).toEqual([]);
    });
  }
  await quit(running);
  expect(snapshot(world.dir), 'the world is unchanged, still with no tls').toEqual(dirBefore);
  expect(stamps(world.dir), 'nothing in the world was written').toEqual(stampsBefore);
  expect(snapshot(backupsRoot(userDataDir)), 'the copies are unchanged').toEqual(backupsBefore);
});

/** What is in the world's directory beside the `data/` its running host writes. */
function besideData({ dir }: CreatedWorld): Record<string, unknown> {
  return {
    names: namesIn(dir),
    host: readFileSync(join(dir, 'host.json'), 'utf8'),
    state: readFileSync(statePath(dir), 'utf8'),
    tls: snapshot(tlsPath(dir)),
  };
}

test("[wr261225-a.5] a newer world's leftover host keeps running, with its record, when the list refuses it [rb-198.2]", async () => {
  test.setTimeout(300_000);
  const userDataDir = freshUserDataDir();
  const killed = await startApp(userDataDir);
  const { world } = await createWorld(killed, 'Fern Hollow');
  const orphan = soleHost(world.data);
  killed.main.kill('SIGKILL');
  await expect
    .poll(() => hasExited(killed.main), { message: 'the killed shell ends', timeout: GONE_MS })
    .toBe(true);
  await holdFor(ORPHAN_MS, () => {
    if (!isAlive(orphan)) throw new Error(`PRECONDITION: host ${orphan} died with its shell`);
  });
  // Only a shell writes `state.json`, and there is none now.
  recordNewerBuild(world);
  const before = besideData(world);
  expect(
    JSON.parse(readFileSync(join(world.dir, 'host.json'), 'utf8')),
    'PRECONDITION: the record names the leftover host',
  ).toMatchObject({ pid: orphan });

  const running = await startApp(userDataDir);
  const launcher = await launcherReady(running);
  for (const attempt of ['first', 'second']) {
    await clickRefusedAsNewer(launcher, world);
    await holdFor(HOLD_MS, (read) => {
      const when = `${attempt} attempt, read ${read + 1}`;
      expect(isAlive(orphan), `${when}: the leftover host runs`).toBe(true);
      expect(processesHolding(world.data), `${when}: no other host`).toEqual([orphan]);
      expect(besideData(world), `${when}: the world's records`).toEqual(before);
      expect(pagesAt(running, APP_ORIGIN), `${when}: no game window`).toEqual([]);
    });
  }

  // Delete still takes the world, its leftover host stopped first.
  await askRemoval(launcher, world, 'confirm-delete');
  await expect
    .poll(() => listedWorlds(launcher), {
      message: 'the list no longer shows the world',
      timeout: JOIN_MS,
    })
    .toEqual([]);
  expect(isAlive(orphan), 'the leftover host is stopped').toBe(false);
  expect(namesIn(worldsRoot(userDataDir)), 'the worlds left').toEqual([]);
});

const METRICS_PATH = '/v1/metrics';
/** Longer than one export interval of the build under test (15 s, 16.5 s with its jitter). */
const NO_EXPORT_MS = 20_000;
/** How long an opted-in page may take to send its first export. */
const EXPORT_MS = 45_000;

interface Received {
  readonly method: string;
  readonly path: string;
  readonly origin: string | undefined;
}

/** An HTTPS server at `endpoint` with the world's certificate that answers as the ingest does and
 *  keeps what it was asked. */
async function startIngest(
  endpoint: string,
  { dir }: CreatedWorld,
): Promise<{ readonly received: readonly Received[]; readonly close: () => Promise<void> }> {
  const received: Received[] = [];
  const tls = {
    cert: readFileSync(tlsPath(dir, 'cert.pem')),
    key: readFileSync(tlsPath(dir, 'key.pem')),
  };
  const server = createHttpsServer(tls, (request, response) => {
    const { method = '', url = '', headers } = request;
    received.push({ method, path: url, origin: headers.origin });
    request.resume();
    response.setHeader('Vary', 'Origin');
    if (headers.origin === APP_ORIGIN) {
      response.setHeader('Access-Control-Allow-Origin', APP_ORIGIN);
      response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'content-type');
      response.setHeader('Access-Control-Max-Age', '3600');
      // Asked of a server on loopback only; the real ingest is public.
      if (headers['access-control-request-private-network'] !== undefined) {
        response.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
    }
    if (method === 'OPTIONS') response.writeHead(204).end();
    else response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  const { hostname, port } = new URL(endpoint);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), hostname, resolve);
  });
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  return { received, close };
}

/** The switch that makes Chromium take the world's certificate from any server. */
function trustSwitch({ dir }: CreatedWorld): string {
  const { publicKey } = new X509Certificate(readFileSync(tlsPath(dir, 'cert.pem')));
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const hash = createHash('sha256').update(spki).digest('base64');
  return `--ignore-certificate-errors-spki-list=${hash}`;
}

/** Turn the listed world's telemetry on in its settings and go back to the list. */
async function turnTelemetryOn(launcher: Page, { id }: CreatedWorld): Promise<void> {
  await launcher.locator(`button[data-friends="${id}"]`).click();
  const toggle = launcher.locator('[data-telemetry-toggle]');
  await expect(toggle, 'the shell answers the setting').toBeEnabled({ timeout: REQUEST_MS });
  await expect(toggle, 'telemetry is off until the player turns it on').not.toBeChecked();
  await toggle.click();
  await expect(toggle, 'the shell records the setting').toBeEnabled({ timeout: REQUEST_MS });
  await expect(toggle, 'telemetry is on').toBeChecked();
}

test("[lpw-16.1] an opted-in world's page sends its export to the build's endpoint, and a world left off sends none", async () => {
  test.setTimeout(480_000);
  const endpoint = process.env.MR_E2E_OTLP_ENDPOINT ?? '';
  if (endpoint === '') {
    throw new Error('MR_E2E_OTLP_ENDPOINT is not set: `just desktop-e2e electron` sets it');
  }
  const userDataDir = freshUserDataDir();
  const optedIn = await createdEarlier(userDataDir, 'Fern Hollow');
  const leftOff = await createdEarlier(userDataDir, 'Tidewater');

  const { received, close } = await startIngest(endpoint, optedIn);
  try {
    const running = await startApp(userDataDir, [trustSwitch(optedIn)]);
    const launcher = await launcherReady(running);
    await turnTelemetryOn(launcher, optedIn);
    expect(readState(optedIn.dir).telemetry, 'the setting is on file').toBe('on');
    expect(readState(leftOff.dir), "the other world's is not").not.toHaveProperty('telemetry');
    await launcher.locator('[data-action=back]').click();

    const quiet = await openListed(running, leftOff);
    const sent = await quiet.evaluate<string>(
      `fetch(${JSON.stringify(`${endpoint}${METRICS_PATH}`)}, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).then(() => 'answered', () => 'rejected')`,
    );
    expect(sent, "the page's policy refuses the endpoint").toBe('rejected');
    // Thrown, not expected: the hold reads far too often for a report line each.
    await holdFor(NO_EXPORT_MS, () => {
      if (quiet.isClosed()) throw new Error('the page of the world left off has closed');
      if (received.length > 0) throw new Error(`the ingest got ${JSON.stringify(received)}`);
    });
    expect(received, 'the world left off sent nothing').toEqual([]);

    await reopen(running, quiet, leftOff, optedIn);
    await expect
      .poll(() => received.filter(({ method }) => method === 'POST')[0], {
        message: "the opted-in world's page sends its export",
        timeout: EXPORT_MS,
      })
      .toEqual({ method: 'POST', path: METRICS_PATH, origin: APP_ORIGIN });
    expect(
      received.filter(({ path }) => path !== METRICS_PATH),
      'requests for anything else',
    ).toEqual([]);
  } finally {
    await close();
  }
});
