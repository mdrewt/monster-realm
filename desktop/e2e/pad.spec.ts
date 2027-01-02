import { type ChildProcess, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { t } from '../../client/src/ui/i18n/resolver';
import { navItemId } from '../../client/src/ui/navRender';
import { STORED_WORLDS_KEY } from '../launcher/src/addressForm';
import { shellDriver } from './driver';
import { commandLine, endAll, processesHolding, quit as sharedQuit } from './quit';
import { writeSteamControl } from './steamRig';

// pad.spec.ts: the Electron app played with a gamepad, from the launcher into a world and its main
// menu. A gamepad and Steam's on-screen keyboard name a first world, the player and a monster; the
// gamepad alone, with no Steam, opens a listed world, types in each text field of the launcher and
// names the player, on each page's own keyboard. It names the player there too where Steam accepts
// the call for its keyboard and draws none. It deletes a world in the launcher, and closes the
// message that says why a world did not open. The pad is a fake: an own `navigator.getGamepads` in
// every page of the app, whose one pad the test sets and clears. Steam is the stand-in of
// ./steamFake.cjs; its keyboard types nothing, so Playwright's keyboard types what it would. What
// the presses did is read from the pages, the files under the user-data directory, the world's own
// host and /proc.
//
// A world a test starts with is created in an earlier launch, with the keyboard. The friend's world
// that asks for its password is a TLS server in this process with that one answer. Every wait polls
// a predicate with a bound. `afterEach` ends only processes that hold this file's own root, and
// fails when an app had to be ended by force or left a process. Linux only (/proc).

test.skip(shellDriver().shell !== 'electron', 'worlds are kept by the Electron app only');
test.skip(process.platform !== 'linux', 'the processes are read from /proc');

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
const STEAM_FAKE = fileURLToPath(new URL('./steamFake.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
const APP_ORIGIN = 'mr://app';
const LAUNCHER_ORIGIN = 'mr-shell://app';

/** The standard mapping's button indices. */
const PAD_A = 0;
const PAD_B = 1;
const PAD_START = 9;
const PAD_DOWN = 13;
const PAD_LEFT = 14;
const PAD_RIGHT = 15;
const PAD_BUTTONS = 17;
const PAD_ID = 'mr-fake-pad (STANDARD GAMEPAD)';
/** The pad acts in the launcher about half a second after the launcher opens: this many animation
 *  frames are past that. */
const LAUNCHER_PAD_ACTS_FRAMES = 40;

/** The launcher's text fields. */
const NEW_WORLD = 'input[data-new-world]';
const SERVER_URI = 'input[data-field="uri"]';
const SERVER_DB = 'input[data-field="db"]';
const SERVER_DOOR_FIELD = 'input[data-field="password"]';
const FRIENDS_DOOR_FIELD = 'input[data-password]';

/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long a join, or the admission after it, may take to show. */
const JOIN_MS = 30_000;
/** How long a process that was told to stop may take to be gone. */
const GONE_MS = 15_000;
/** How long a page is watched for an effect that must not come. */
const HOLD_MS = 3_000;
/** How long one request may take. */
const REQUEST_MS = 10_000;
/** How long a page may take to answer a press. */
const PRESS_MS = 5_000;

interface RunningApp {
  readonly userDataDir: string;
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
  /** What the app has written to stdout and stderr, and its pages to their consoles. */
  readonly output: () => string;
}

interface WorldState {
  readonly name: string;
  readonly lastPlayed: number | null;
  readonly player?: string;
}

interface CreatedWorld {
  readonly id: string;
  readonly name: string;
  readonly dir: string;
  /** The host's data directory: only a host of this world has it on its command line. */
  readonly data: string;
}

let root: string | undefined;
const launched: RunningApp[] = [];

function testRoot(): string {
  if (root === undefined) throw new Error('the test root was not made');
  return root;
}

// --- Processes and files ----------------------------------------------------------------------

/** `spacetimedb-standalone`, from the directory of the `spacetime` CLI on PATH. */
function standaloneBinary(): string {
  const pathKey = 'spacetime Path: ';
  const line = execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
    .split('\n')
    .find((l) => l.startsWith(pathKey));
  if (line === undefined) throw new Error('`spacetime --version` prints no path');
  return join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone');
}

function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const worldsRoot = (userDataDir: string): string => join(userDataDir, 'worlds');

/** The ids of the worlds on disk, sorted. */
function worldsOnDisk(userDataDir: string): string[] {
  const dir = worldsRoot(userDataDir);
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

function readState({ dir }: Pick<CreatedWorld, 'dir'>): WorldState {
  return JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as WorldState;
}

/** What the open world's own host answers its owner for `sql`. Asked with `node:http`: a host may
 *  listen on a port that `fetch` refuses. */
function ownerSql({ id, dir, data }: CreatedWorld, sql: string): Promise<string> {
  const args = commandLine(processesHolding(data)[0] ?? 0);
  const listen = args[args.indexOf('--listen-addr') + 1] ?? '';
  const [, host, port] = /^(127\.0\.0\.1):(\d+)$/.exec(listen) ?? [];
  if (host === undefined || port === undefined) {
    throw new Error(`the world's host names no address on 127.0.0.1: ${args.join(' ')}`);
  }
  const owner = readFileSync(join(dir, 'owner-token'), 'utf8').trim();
  return new Promise((resolve, reject) => {
    const asked = httpRequest(
      {
        host,
        port: Number(port),
        method: 'POST',
        path: `/v1/database/world-${id}/sql`,
        headers: { Authorization: `Bearer ${owner}` },
        agent: false,
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('error', reject);
        response.on('end', () => {
          if (response.statusCode === 200) resolve(text);
          else reject(new Error(`${sql}: HTTP ${response.statusCode} ${text}`));
        });
      },
    );
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`${sql}: no answer within ${REQUEST_MS} ms`));
    });
    asked.end(sql);
  });
}

/** The identities joined to the open world. */
const joinedPlayers = (world: CreatedWorld): Promise<string> =>
  ownerSql(world, 'SELECT identity FROM player');

/** The rows `sql` selects in the open world. */
async function ownerRows(world: CreatedWorld, sql: string): Promise<unknown[][]> {
  const [result] = JSON.parse(await ownerSql(world, sql)) as { rows: unknown[][] }[];
  if (result === undefined) throw new Error(`${sql}: no result`);
  return result.rows;
}

// --- The app ----------------------------------------------------------------------------------

/** `steam`: the control file of the stand-in Steam the app is started with; none when omitted. */
async function startApp(
  userDataDir: string,
  steam?: string,
  extraArgs: readonly string[] = [],
): Promise<RunningApp> {
  const args = [MAIN, `--user-data-dir=${userDataDir}`, ...extraArgs];
  const app = await _electron.launch(
    steam === undefined
      ? { args }
      : { args: ['-r', STEAM_FAKE, ...args], env: { ...process.env, MR_E2E_STEAM: steam } },
  );
  const main = app.process();
  let text = '';
  const keep = (chunk: unknown): void => {
    text += String(chunk);
  };
  main.stdout?.on('data', keep);
  main.stderr?.on('data', keep);
  app.context().on('console', (message) => keep(`${message.text()}\n`));
  const running = { userDataDir, app, main, output: () => text };
  launched.push(running);
  return running;
}

/** Quit the app and wait until it and every host it started are gone. */
const quit = (running: RunningApp): Promise<void> => sharedQuit(running, GONE_MS);

function pagesAt({ app }: RunningApp, origin: string): Page[] {
  return app.windows().filter((page) => !page.isClosed() && page.url().startsWith(`${origin}/`));
}

/** The ids of the listed worlds, in the order shown. */
function listedWorlds(launcher: Page): Promise<string[]> {
  return launcher.evaluate<string[]>(
    `[...document.querySelectorAll('[data-world-list] button[data-world]')].map((b) => b.dataset.world)`,
  );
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
  await expect
    .poll(async () => (await listedWorlds(launcher)).sort(), {
      message: 'the launcher lists every world directory',
      timeout: WINDOW_MS,
    })
    .toEqual(worldsOnDisk(running.userDataDir));
  return launcher;
}

function worldStatus(launcher: Page): Promise<string> {
  return launcher.evaluate<string>(
    `(document.querySelector('[data-world-status]')?.textContent ?? '').trim()`,
  );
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

/** The one world on disk that is not in `before`. */
function newWorld(userDataDir: string, before: readonly string[]): CreatedWorld {
  const [id, ...others] = worldsOnDisk(userDataDir).filter((n) => !before.includes(n));
  if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
  const dir = join(worldsRoot(userDataDir), id);
  return { id, name: readState({ dir }).name, dir, data: join(dir, 'data') };
}

async function expectAdmitted(world: CreatedWorld): Promise<void> {
  await expect
    .poll(() => readState(world), {
      message: `${world.name}: the shell admits its player and records it`,
      timeout: JOIN_MS,
    })
    .toMatchObject({ lastPlayed: expect.any(Number), player: expect.any(String) });
}

/** Create a world with the keyboard in a launch of its own, wait until its player is admitted, and
 *  quit. */
async function createdEarlier(userDataDir: string, name: string): Promise<CreatedWorld> {
  const running = await startApp(userDataDir);
  const before = worldsOnDisk(userDataDir);
  const launcher = await launcherReady(running);
  await launcher.locator(NEW_WORLD).focus();
  await launcher.keyboard.type(name);
  await enterOpensWorld(launcher);
  await gameOpens(running, launcher);
  const world = newWorld(userDataDir, before);
  await expectAdmitted(world);
  await quit(running);
  return world;
}

/** Press Enter, which opens a world: the key closes its own window, so its release may find no
 *  page. */
async function enterOpensWorld(launcher: Page): Promise<void> {
  await launcher.keyboard.press('Enter').catch((error: unknown) => {
    if (!launcher.isClosed()) throw error;
  });
}

// --- The fake pad -----------------------------------------------------------------------------

interface FakePad {
  timestamp: number;
  readonly buttons: { pressed: boolean; touched: boolean; value: number }[];
}
type FakePadWindow = Window & { __mrFakePad?: FakePad };

/** Runs in a page: one standard pad with every button up. A page that has it keeps it. */
const fakePadScript = ({ count, id }: { count: number; id: string }): void => {
  const holder = window as unknown as FakePadWindow;
  if (holder.__mrFakePad !== undefined) return;
  const pad = {
    index: 0,
    id,
    connected: true,
    mapping: 'standard',
    timestamp: 0,
    buttons: Array.from({ length: count }, () => ({ pressed: false, touched: false, value: 0 })),
    axes: [0, 0, 0, 0],
  };
  holder.__mrFakePad = pad;
  Object.defineProperty(navigator, 'getGamepads', {
    configurable: true,
    value: () => [pad, null, null, null],
  });
};
const FAKE_PAD = { count: PAD_BUTTONS, id: PAD_ID };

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

/** Wait two animation frames in the page, so its own frame loop has read the pad once. */
const twoFrames = (page: Page): Promise<void> => frames(page, 2);

/** The page has the fake pad, and its frame loop has read it with every button up. */
async function padReady(page: Page): Promise<void> {
  await page.evaluate(fakePadScript, FAKE_PAD);
  expect(
    await page.evaluate(() =>
      navigator.getGamepads().map((pad) => pad && [pad.id, pad.buttons.some((b) => b.pressed)]),
    ),
    'the page reads the fake pad alone, every button up',
  ).toEqual([[PAD_ID, false], null, null, null]);
  await twoFrames(page);
}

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

async function padPress(page: Page, index: number): Promise<void> {
  await setButton(page, index, true);
  await twoFrames(page);
  await setButton(page, index, false);
  await twoFrames(page);
}

// --- What the player sees -----------------------------------------------------------------------

const FOCUSED_WORLD = 'document.activeElement?.dataset?.world ?? null';

async function expectFocusOn(launcher: Page, world: CreatedWorld, label: string): Promise<void> {
  await expect
    .poll(() => launcher.evaluate<string | null>(FOCUSED_WORLD), {
      message: `${label}: the focus is on ${world.name}`,
      timeout: PRESS_MS,
    })
    .toBe(world.id);
}

/** The menus, screens and sheets the game page shows, by id or class. */
const framesShown = (game: Page): Promise<string[]> =>
  game.evaluate<string[]>(
    `[...document.querySelectorAll('[aria-modal="true"], [data-context-sheet]')]
      .filter((el) => el.checkVisibility({ visibilityProperty: true }))
      .map((el) => el.id || el.className || el.tagName)`,
  );

/** Read again and again (at least three times) until HOLD_MS has passed: every answer is
 *  `wanted`. */
async function expectHolds<T>(read: () => Promise<T>, wanted: T, message: string): Promise<void> {
  const until = Date.now() + HOLD_MS;
  let seen = await read();
  for (let reads = 1; reads < 3 || Date.now() < until; reads += 1) {
    if (!isDeepStrictEqual(seen, wanted)) break;
    seen = await read();
  }
  expect<unknown>(seen, message).toEqual(wanted);
}

/** The world is drawn, its player on file has joined it, and nothing is over it. */
async function expectWorldClear(game: Page, world: CreatedWorld): Promise<void> {
  await expect(game.locator('canvas.mr-world-canvas'), 'the world is drawn').toBeVisible({
    timeout: JOIN_MS,
  });
  await expect
    .poll(() => joinedPlayers(world), { message: 'the page joins the world', timeout: JOIN_MS })
    .toContain(readState(world).player ?? 'no player on file');
  await expectHolds(() => framesShown(game), [], 'no menu, screen or sheet is over the world');
}

/** The id of the row under the cursor of the list `frame`, or null while it shows no cursor. */
const cursorOf = (game: Page, frame: string): Promise<string | null> =>
  game.evaluate<string | null>(
    `document.querySelector('[id^="${navItemId(frame, null, '')}"][aria-selected="true"]')?.id ?? null`,
  );

/** Press Down on the pad until the cursor of the list `frame` is on `key`, once round the list at
 *  most. */
async function padDownTo(game: Page, frame: string, key: string): Promise<void> {
  const wanted = navItemId(frame, null, key);
  await expect
    .poll(() => cursorOf(game, frame), { message: `${frame} has a cursor`, timeout: PRESS_MS })
    .not.toBeNull();
  const rows = await game.locator(`[id^="${navItemId(frame, null, '')}"]`).count();
  let at = await cursorOf(game, frame);
  for (let presses = 0; at !== wanted && presses < rows; presses += 1) {
    const from = at;
    await padPress(game, PAD_DOWN);
    await expect
      .poll(() => cursorOf(game, frame), {
        message: `${frame}: Down on the pad moves the cursor from ${from}`,
        timeout: PRESS_MS,
      })
      .not.toBe(from);
    at = await cursorOf(game, frame);
  }
  expect(at, `${frame}: the cursor is on ${key}`).toBe(wanted);
}

// --- Steam's keyboard ---------------------------------------------------------------------------

interface KeyboardCall {
  readonly mode: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Steam runs, and has a keyboard to show, takes it away, or accepts a call and draws none. */
const setKeyboard = (steam: string, keyboard: boolean | 'undrawn'): void =>
  writeSteamControl(steam, { running: true, overlay: false, keyboard });

/** Every call for Steam's keyboard the app has made (./steamFake.cjs). */
function keyboardCalls(steam: string): KeyboardCall[] {
  const file = `${steam}.keyboard`;
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as KeyboardCall[]) : [];
}

/** The call for a single-line keyboard over the field `selector`, in the page's device pixels. */
const callOver = (page: Page, selector: string): Promise<KeyboardCall> =>
  page.evaluate((wanted) => {
    const field = document.querySelector(wanted);
    if (field === null) throw new Error(`no field ${wanted}`);
    const { x, y, width, height } = field.getBoundingClientRect();
    const pixels = (css: number): number => Math.round(css * devicePixelRatio);
    return {
      mode: 0,
      x: pixels(x),
      y: pixels(y),
      width: pixels(width),
      height: pixels(height),
    };
  }, selector);

/** `selector` when the focused element matches it, else that element's own tag. */
const focusOf = (page: Page, selector: string): Promise<string> =>
  page.evaluate((wanted) => {
    const focused = document.activeElement;
    if (focused === null) return 'nothing';
    return focused.matches(wanted) ? wanted : (focused.cloneNode(false) as Element).outerHTML;
  }, selector);

async function expectFieldFocused(
  page: Page,
  selector: string,
  message: string,
  timeout = PRESS_MS,
): Promise<void> {
  await expect.poll(() => focusOf(page, selector), { message, timeout }).toBe(selector);
}

/** What the bridge of the page, the game's or the launcher's, answers `overlayOpen()` with. */
const overlayAnswer = (page: Page): Promise<unknown> =>
  page.evaluate<unknown>(
    '(globalThis.__MR_SHELL_HOST__ ?? globalThis.__MR_LAUNCHER__)?.overlayOpen?.()',
  );

async function expectOverlay(game: Page, open: boolean, message: string): Promise<void> {
  await expect.poll(() => overlayAnswer(game), { message, timeout: PRESS_MS }).toBe(open);
}

/** Steam takes the shown keyboard away, and the page hears that the overlay closed. */
async function closeKeyboard(steam: string, game: Page): Promise<void> {
  setKeyboard(steam, false);
  await expectOverlay(game, false, 'the page hears that the keyboard has gone');
}

// --- The page's own keyboard --------------------------------------------------------------------

interface KeysSeen {
  readonly rows: string[][];
  readonly row: number;
  readonly col: number;
}

/** The keys of the page's own keyboard by row, and where its cursor is. */
const readKeys = (game: Page): Promise<KeysSeen> =>
  game.evaluate(() => {
    const rows = [...document.querySelectorAll('.mr-keys .mr-keys-row')].map((row) => [
      ...row.querySelectorAll<HTMLElement>('.mr-key'),
    ]);
    const active = rows.map((keys) => keys.findIndex((k) => k.classList.contains('is-active')));
    const row = active.findIndex((col) => col >= 0);
    if (row < 0) throw new Error('the keyboard shows no cursor');
    return {
      rows: rows.map((keys) => keys.map((k) => k.dataset.key ?? '')),
      row,
      col: active[row] ?? -1,
    };
  });

/** Walk the keyboard's cursor to `key` on the pad, Down to its row and Right to its place, and
 *  press A on it. A key of the other page of keys is reached through the key that switches. */
async function padTypes(game: Page, key: string): Promise<void> {
  const place = (at: KeysSeen): string => `${at.row},${at.col}`;
  let at = await readKeys(game);
  if (key !== 'page' && !at.rows.some((keys) => keys.includes(key))) {
    await padTypes(game, 'page');
    at = await readKeys(game);
  }
  const limit = at.rows.length + Math.max(...at.rows.map((keys) => keys.length));
  for (let presses = 0; at.rows[at.row]?.[at.col] !== key; presses += 1) {
    if (presses >= limit) throw new Error(`${key}: not reached in ${limit} presses`);
    const from = place(at);
    await padPress(game, at.rows[at.row]?.includes(key) ? PAD_RIGHT : PAD_DOWN);
    await expect
      .poll(async () => place(await readKeys(game)), {
        message: `the pad moves the keyboard's cursor from ${from}`,
        timeout: PRESS_MS,
      })
      .not.toBe(from);
    at = await readKeys(game);
  }
  await padPress(game, PAD_A);
}

/** From the launcher of an app just started, on the pad alone: open `world`, its one listed world,
 *  and Profile in it, whose Name field then has the focus. */
async function padOpensProfile(running: RunningApp, world: CreatedWorld): Promise<Page> {
  await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
  const launcher = await launcherReady(running);
  await expectFocusOn(launcher, world, 'the list appears');
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
  await setButton(launcher, PAD_A, true);
  await twoFrames(launcher);
  // The release opens the world, which closes this window.
  await setButton(launcher, PAD_A, false);

  const game = await gameOpens(running, launcher);
  await padReady(game);
  await expectWorldClear(game, world);

  await padPress(game, PAD_START);
  await padDownTo(game, 'menu', 'profile');
  await padPress(game, PAD_A);
  await expectFieldFocused(game, '#rename-input', 'Profile opens with the focus on Name');
  return game;
}

/** Type `name` on the page's own keyboard, open over the empty Name field, and close it with Start:
 *  the server saves the name, and Profile stays open. */
async function padSavesName(game: Page, world: CreatedWorld, name: string): Promise<void> {
  for (const key of name) await padTypes(game, key);
  await expect(game.locator('#rename-input'), 'the field holds the name').toHaveValue(name, {
    timeout: PRESS_MS,
  });
  await padPress(game, PAD_START);
  await expect(game.locator('.mr-keys'), 'Start closes the keyboard').toHaveCount(0, {
    timeout: PRESS_MS,
  });
  await expect
    .poll(() => ownerRows(world, 'SELECT name FROM player'), {
      message: "the server saves the player's name",
      timeout: JOIN_MS,
    })
    .toEqual([[name]]);
  expect(await framesShown(game), 'Profile is still open').toContain('profile-overlay');
}

// --- The launcher's fields ----------------------------------------------------------------------

/** Press Right on the pad until the focus is on `selector`, once through the page's controls at
 *  most. */
async function padRightTo(launcher: Page, selector: string): Promise<void> {
  const limit = await launcher.locator('button, input, select, textarea').count();
  let at = await focusOf(launcher, selector);
  for (let presses = 0; at !== selector && presses < limit; presses += 1) {
    const from = at;
    await padPress(launcher, PAD_RIGHT);
    await expect
      .poll(() => focusOf(launcher, selector), {
        message: `Right on the pad moves the focus from ${from}`,
        timeout: PRESS_MS,
      })
      .not.toBe(from);
    at = await focusOf(launcher, selector);
  }
  expect(at, `the focus is on ${selector}`).toBe(selector);
}

/** Open the launcher's own keyboard with A on the focused field `selector` and type `text` on it.
 *  The keyboard is left open. */
async function padTypesInto(launcher: Page, selector: string, text: string): Promise<void> {
  await expectFieldFocused(launcher, selector, `the focus is on ${selector}`);
  const keyboard = launcher.locator('.mr-keys');
  expect(await keyboard.count(), `${selector}: the focus alone opens no keyboard`).toBe(0);
  await padPress(launcher, PAD_A);
  await expect(keyboard, `A on ${selector} opens the page's own keyboard`).toBeVisible({
    timeout: PRESS_MS,
  });
  for (const key of text) await padTypes(launcher, key);
  await expect(launcher.locator(selector), `${selector} holds what was typed`).toHaveValue(text, {
    timeout: PRESS_MS,
  });
}

/** Close the launcher's own keyboard with B: the launcher stays, with the focus and the text. */
async function padClosesKeyboard(
  running: RunningApp,
  launcher: Page,
  selector: string,
  text: string,
): Promise<void> {
  await padPress(launcher, PAD_B);
  await expect(launcher.locator('.mr-keys'), 'B closes the keyboard').toHaveCount(0, {
    timeout: PRESS_MS,
  });
  await twoFrames(launcher);
  expect(
    {
      launchers: pagesAt(running, LAUNCHER_ORIGIN).length,
      focus: await focusOf(launcher, selector),
      text: await launcher.locator(selector).inputValue(),
    },
    'B closes the keyboard and nothing else',
  ).toEqual({ launchers: 1, focus: selector, text });
}

type KeyCountWindow = Window & { __mrTrustedKeys?: number };

/** Runs in a loaded page: counts, from then on, the key presses a keyboard makes in it. */
const countTrustedKeys = (): void => {
  const holder = window as unknown as KeyCountWindow;
  holder.__mrTrustedKeys = 0;
  window.addEventListener(
    'keydown',
    (event) => {
      if (event.isTrusted) holder.__mrTrustedKeys = (holder.__mrTrustedKeys ?? 0) + 1;
    },
    true,
  );
};

/** Count the page's trusted key presses from now on, first seeing that a real key is counted.
 *  Returns how the count is read. */
async function watchTrustedKeys(launcher: Page): Promise<() => Promise<number | undefined>> {
  const trustedKeys = (): Promise<number | undefined> =>
    launcher.evaluate(() => (window as unknown as KeyCountWindow).__mrTrustedKeys);
  await launcher.evaluate(countTrustedKeys);
  await launcher.keyboard.press('Shift');
  expect(await trustedKeys(), 'a real key is counted').toBe(1);
  await launcher.evaluate(() => {
    (window as unknown as KeyCountWindow).__mrTrustedKeys = 0;
  });
  return trustedKeys;
}

// --- The launcher's frames ----------------------------------------------------------------------

const CANCEL_DELETE = '[data-frame] button[data-action="cancel-delete"]';
const CONFIRM_DELETE = '[data-frame] button[data-action="confirm-delete"]';
const CLOSE_MESSAGE = '[data-frame] button[data-action="close-message"]';

interface LauncherFrame {
  readonly title: string;
  readonly text: string;
}

/** The questions and messages open in the launcher's page, the top one last. */
const launcherFrames = (launcher: Page): Promise<LauncherFrame[]> =>
  launcher.evaluate(() =>
    [...document.querySelectorAll('[data-frame]')].map((frame) => ({
      title: frame.querySelector('h2')?.textContent ?? '',
      text: frame.querySelector('p')?.textContent ?? '',
    })),
  );

interface AskingDoor {
  readonly uri: string;
  /** The pin an invite to it carries. */
  readonly fingerprint: string;
  close(): Promise<void>;
}

/** A friend's server on loopback whose door answers every knock that it needs the password. */
async function startAskingDoor(): Promise<AskingDoor> {
  // Loaded here, so a missing module fails this test alone and never a run of the other shell.
  const { certificateFingerprint, selfSignedCertificate } = await import(
    '../electron/src/worldCert'
  );
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const cert = selfSignedCertificate(key);
  const fingerprint = certificateFingerprint(cert);
  if (fingerprint === undefined) throw new Error('the certificate has no fingerprint');
  const server = createTlsServer({ key, cert }, (request, response) => {
    request.resume();
    const knocked = request.method === 'POST' && request.url === '/v1/door';
    response.writeHead(knocked ? 401 : 500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: knocked ? 'password-required' : 'not a door' }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const at = server.address();
  if (typeof at !== 'object' || at === null) throw new Error('no port was assigned');
  return {
    uri: `wss://127.0.0.1:${at.port}`,
    fingerprint,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// --- Hooks ------------------------------------------------------------------------------------

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mr-desktop-pad-e2e-'));
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(standaloneBinary(), HOST_BINARY);
});

test.afterEach(() => endAll(launched, testRoot(), GONE_MS));

test.afterAll(() => {
  if (root !== undefined) removeDir(root);
});

// --- The journey ------------------------------------------------------------------------------

test('on the pad alone, Down and A in the launcher open the second world with nothing pressed in it, and Start opens the main menu [sws-5.6]', async () => {
  test.setTimeout(420_000);
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const second = await createdEarlier(userDataDir, 'Fern Hollow');
  const first = await createdEarlier(userDataDir, 'Tidewater');
  const playedBefore = { first: readState(first).lastPlayed, second: readState(second).lastPlayed };

  // From here on the fake pad is the only input.
  const running = await startApp(userDataDir);
  await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
  const launcher = await launcherReady(running);
  expect(await listedWorlds(launcher), 'the last played comes first').toEqual([
    first.id,
    second.id,
  ]);
  await expectFocusOn(launcher, first, 'the list appears');
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);

  await padPress(launcher, PAD_DOWN);
  await expectFocusOn(launcher, second, 'Down on the pad');

  await setButton(launcher, PAD_A, true);
  const launcherNow = async () => {
    await twoFrames(launcher).catch(() => undefined);
    return {
      focus: await launcher.evaluate<string | null>(FOCUSED_WORLD).catch(() => 'no launcher'),
      status: await worldStatus(launcher).catch(() => 'no launcher'),
      games: pagesAt(running, APP_ORIGIN).length,
      hosts: [first, second].flatMap(({ data }) => processesHolding(data)),
    };
  };
  await expectHolds(
    launcherNow,
    { focus: second.id, status: '', games: 0, hosts: [] },
    'nothing opens while A is down',
  );
  await setButton(launcher, PAD_A, false);

  const game = await gameOpens(running, launcher);
  await padReady(game);
  expect(processesHolding(second.data), "the second world's host runs").toHaveLength(1);
  expect(processesHolding(first.data), 'the first world has no host').toEqual([]);
  await expect
    .poll(() => readState(second).lastPlayed, {
      message: 'the second world is played now',
      timeout: JOIN_MS,
    })
    .toBeGreaterThan(playedBefore.second ?? 0);
  expect(readState(first).lastPlayed, 'the first world is not').toBe(playedBefore.first);

  await expect(game.locator('canvas.mr-world-canvas'), 'the world is drawn').toBeVisible({
    timeout: JOIN_MS,
  });
  await expect
    .poll(() => joinedPlayers(second), { message: 'the page joins the world', timeout: JOIN_MS })
    .toContain(readState(second).player ?? 'no player on file');
  await expectHolds(
    async () => {
      await twoFrames(game);
      return framesShown(game);
    },
    [],
    'no menu, screen or sheet is over the world',
  );

  await padPress(game, PAD_START);
  await expect
    .poll(() => framesShown(game), { message: 'Start opens the main menu', timeout: PRESS_MS })
    .toEqual(['menu-overlay']);
  await expect(game.locator('#menu-overlay .mr-frame-title'), "the menu's title").toHaveText(
    t('menu.title'),
  );
});

test("A on the pad asks for Steam's keyboard over the Name field and over a monster's nickname, and what it types is saved on the server [sws-7.6]", async () => {
  test.setTimeout(420_000);
  const playerName = 'Marlow';
  const nickname = 'Biscuit';
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const world = await createdEarlier(userDataDir, 'Fern Hollow');

  // From here on the keys are only what Steam's keyboard would type.
  const steam = join(testRoot(), 'steam-keyboard.json');
  setKeyboard(steam, true);
  const running = await startApp(userDataDir, steam);
  const game = await padOpensProfile(running, world);

  // The name.
  await expectHolds(
    async () => keyboardCalls(steam),
    [],
    'the focus arriving on Name asks for no keyboard',
  );

  await padPress(game, PAD_A);
  await expect
    .poll(() => keyboardCalls(steam).length, {
      message: "A on Name asks for Steam's keyboard",
      timeout: PRESS_MS,
    })
    .toBe(1);
  const overName = await callOver(game, '#rename-input');
  expect(keyboardCalls(steam), 'the one call is over the Name field').toEqual([overName]);
  await expectOverlay(game, true, 'the page hears the shown keyboard as an open overlay');

  await game.keyboard.type(playerName.slice(0, 1));
  await padPress(game, PAD_B);
  await expectHolds(
    async () => ({
      overlay: await overlayAnswer(game),
      profile: (await framesShown(game)).includes('profile-overlay'),
      focus: await focusOf(game, '#rename-input'),
      typed: await game.locator('#rename-input').inputValue(),
    }),
    { overlay: true, profile: true, focus: '#rename-input', typed: playerName.slice(0, 1) },
    'after a typed key the pad still does nothing in the page',
  );
  await game.keyboard.type(playerName.slice(1));
  await game.keyboard.press('Enter');
  await closeKeyboard(steam, game);
  await expect
    .poll(() => ownerRows(world, 'SELECT name FROM player'), {
      message: "the server saves the player's name",
      timeout: JOIN_MS,
    })
    .toEqual([[playerName]]);

  // The pad is the page's again.
  await twoFrames(game);
  await padPress(game, PAD_B);
  await expect
    .poll(() => framesShown(game), { message: 'B closes Profile alone', timeout: PRESS_MS })
    .toEqual(['menu-overlay']);

  // The nickname.
  setKeyboard(steam, true);
  await padDownTo(game, 'menu', 'monsters');
  await padPress(game, PAD_A);
  await expect(
    game.locator('#monsters-panel [data-nav-key][aria-current="true"]:not([data-empty])'),
    'Monsters opens with the cursor on the starter',
  ).toBeVisible({ timeout: PRESS_MS });
  await padPress(game, PAD_A);
  await padDownTo(game, 'monstersSheet', 'nickname');
  expect(keyboardCalls(steam), 'nothing asked on the way').toEqual([overName]);

  await padPress(game, PAD_A);
  await expectFieldFocused(game, '#monsters-nickname-input', 'Nickname opens its field focused');
  await expect
    .poll(() => keyboardCalls(steam).length, {
      message: "opening the nickname field asks for Steam's keyboard",
      timeout: PRESS_MS,
    })
    .toBe(2);
  expect(keyboardCalls(steam), 'the second call is over the nickname field').toEqual([
    overName,
    await callOver(game, '#monsters-nickname-input'),
  ]);
  await expectOverlay(game, true, 'the page hears the second keyboard as an open overlay');
  await game.keyboard.type(nickname);
  await game.keyboard.press('Enter');
  await closeKeyboard(steam, game);
  await expect
    .poll(() => ownerRows(world, 'SELECT nickname FROM monster'), {
      message: "the server saves the monster's nickname",
      timeout: JOIN_MS,
    })
    .toEqual([[nickname]]);
});

test("with no Steam, A on the pad over the Name field opens the page's own keyboard, and the name typed on it is saved on the server [sws-10.1]", async () => {
  test.setTimeout(420_000);
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const world = await createdEarlier(userDataDir, 'Fern Hollow');

  // From here on the fake pad is the only input.
  const running = await startApp(userDataDir);
  const game = await padOpensProfile(running, world);
  const keyboard = game.locator('.mr-keys');
  expect(await keyboard.count(), 'the focus alone opens no keyboard').toBe(0);

  await padPress(game, PAD_A);
  await expect(keyboard, "A on Name opens the page's own keyboard").toBeVisible({
    timeout: PRESS_MS,
  });
  await padSavesName(game, world, 'milo');
});

test("where Steam accepts the call for its keyboard and draws none, A on the pad over the Name field opens the page's own keyboard, the name typed on it is saved on the server, and the next A asks Steam nothing [rb-185.1]", async () => {
  test.setTimeout(420_000);
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const world = await createdEarlier(userDataDir, 'Fern Hollow');

  // From here on the fake pad is the only input.
  const steam = join(mkdtempSync(join(testRoot(), 'steam-')), 'control.json');
  setKeyboard(steam, 'undrawn');
  const running = await startApp(userDataDir, steam);
  const game = await padOpensProfile(running, world);
  const keyboard = game.locator('.mr-keys');
  expect(await keyboard.count(), 'the focus alone opens no keyboard').toBe(0);
  const overName = await callOver(game, '#rename-input');

  await padPress(game, PAD_A);
  await expect(keyboard, "A on Name opens the page's own keyboard").toBeVisible({
    timeout: PRESS_MS,
  });
  expect(keyboardCalls(steam), 'Steam was asked once, over the Name field').toEqual([overName]);
  await padSavesName(game, world, 'milo');

  await expectFieldFocused(game, '#rename-input', 'the focus stays on Name');
  await padPress(game, PAD_A);
  await expect(keyboard, "the next A opens the page's own keyboard").toBeVisible({
    timeout: PRESS_MS,
  });
  expect(keyboardCalls(steam), 'Steam was not asked again').toEqual([overName]);
});

test("with no world yet, A on the pad asks for Steam's keyboard over the new world's name in the launcher, and what it types makes the world, which Start finds at its main menu [sws-8.3]", async () => {
  test.setTimeout(420_000);
  const worldName = 'Marlow Fen';
  const zoom = 1.25;
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const steam = join(mkdtempSync(join(testRoot(), 'steam-')), 'control.json');
  setKeyboard(steam, true);

  // The keys of this test are only what Steam's keyboard would type.
  const running = await startApp(userDataDir, steam);
  await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
  const launcher = await launcherReady(running);
  // The launcher's own scale, so a call at any other scale is over another rectangle.
  const unzoomed = await launcher.evaluate(() => devicePixelRatio);
  await running.app.evaluate(({ BrowserWindow }, by) => {
    for (const { webContents } of BrowserWindow.getAllWindows()) {
      webContents.setZoomFactor(webContents.getZoomFactor() * by);
    }
  }, zoom);
  await expect
    .poll(() => launcher.evaluate(() => devicePixelRatio), {
      message: 'the launcher is zoomed',
      timeout: PRESS_MS,
    })
    .toBeCloseTo(unzoomed * zoom, 3);
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);

  await expectFieldFocused(launcher, SERVER_URI, 'the launcher opens on the address');
  await padPress(launcher, PAD_LEFT);
  await padPress(launcher, PAD_LEFT);
  await expectFieldFocused(launcher, NEW_WORLD, "Left twice reaches the new world's name");
  expect(keyboardCalls(steam), 'the focus arriving there asks for no keyboard').toEqual([]);

  await padPress(launcher, PAD_A);
  await expect
    .poll(() => keyboardCalls(steam).length, {
      message: "A on the new world's name asks for Steam's keyboard",
      timeout: PRESS_MS,
    })
    .toBe(1);
  expect(keyboardCalls(steam), 'the one call is over that field').toEqual([
    await callOver(launcher, NEW_WORLD),
  ]);
  await expectOverlay(launcher, true, 'the launcher hears the shown keyboard as an open overlay');

  await launcher.keyboard.type(worldName.slice(0, 1));
  await padPress(launcher, PAD_B);
  await expectHolds(
    async () => ({
      launchers: pagesAt(running, LAUNCHER_ORIGIN).length,
      overlay: await overlayAnswer(launcher),
      focus: await focusOf(launcher, NEW_WORLD),
      typed: await launcher.locator(NEW_WORLD).inputValue(),
      ownKeyboards: await launcher.locator('.mr-keys').count(),
    }),
    {
      launchers: 1,
      overlay: true,
      focus: NEW_WORLD,
      typed: worldName.slice(0, 1),
      ownKeyboards: 0,
    },
    'after a typed key the pad still does nothing in the launcher',
  );
  await launcher.keyboard.type(worldName.slice(1));
  await enterOpensWorld(launcher);
  setKeyboard(steam, false);

  const game = await gameOpens(running, launcher);
  const world = newWorld(userDataDir, []);
  expect(world.name, 'the world has the typed name').toBe(worldName);
  await expectOverlay(game, false, 'no overlay is over the game');
  await padReady(game);
  await expectAdmitted(world);
  await expectWorldClear(game, world);

  await padPress(game, PAD_START);
  await expect
    .poll(() => framesShown(game), { message: 'Start opens the main menu', timeout: PRESS_MS })
    .toEqual(['menu-overlay']);
  await expect(game.locator('#menu-overlay .mr-frame-title'), "the menu's title").toHaveText(
    t('menu.title'),
  );
});

test("with no Steam and no key pressed, the pad types in each text field of the launcher on the launcher's own keyboard, and makes a world [sws-8.4]", async () => {
  test.setTimeout(420_000);
  // Characters near q, and in each password one from the page of symbols.
  const friendsTyped = 'qw?,';
  const uri = 'qwe';
  const db = 'ert';
  const serverTyped = 'qas?';
  const worldName = 'wert';
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const first = await createdEarlier(userDataDir, 'Fern Hollow');

  const door = await startAskingDoor();
  try {
    const running = await startApp(userDataDir);
    await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
    const launcher = await launcherReady(running);
    await launcher.evaluate(({ key, value }) => localStorage.setItem(key, value), {
      key: STORED_WORLDS_KEY,
      value: JSON.stringify([{ uri: door.uri, db: 'fern', fingerprint: door.fingerprint }]),
    });
    await launcher.reload();
    await launcherReady(running);
    await expectFocusOn(launcher, first, 'the list appears');

    const trustedKeys = await watchTrustedKeys(launcher);

    // From here on the fake pad is the only input.
    await padReady(launcher);
    await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);

    // The password for friends.
    await padRightTo(launcher, `button[data-friends="${first.id}"]`);
    await padPress(launcher, PAD_A);
    const forFriends = launcher.locator(FRIENDS_DOOR_FIELD);
    await expect(forFriends, 'Friends opens its panel').toBeVisible({ timeout: PRESS_MS });
    await padRightTo(launcher, FRIENDS_DOOR_FIELD);
    await padTypesInto(launcher, FRIENDS_DOOR_FIELD, friendsTyped);
    await padClosesKeyboard(running, launcher, FRIENDS_DOOR_FIELD, friendsTyped);
    await expect(forFriends, 'its text is masked').toHaveAttribute('type', 'password');
    await padRightTo(launcher, 'button[data-action="back"]');
    await padPress(launcher, PAD_A);
    await expect(launcher.locator(NEW_WORLD), 'Back shows the start page').toBeVisible({
      timeout: PRESS_MS,
    });

    // The address.
    await padRightTo(launcher, SERVER_URI);
    await padTypesInto(launcher, SERVER_URI, uri);
    await padClosesKeyboard(running, launcher, SERVER_URI, uri);
    await padRightTo(launcher, SERVER_DB);
    await padTypesInto(launcher, SERVER_DB, db);
    await padClosesKeyboard(running, launcher, SERVER_DB, db);

    // The server's password: typing an address takes its field away, so it comes after them.
    await padRightTo(launcher, 'button[data-stored]');
    await padPress(launcher, PAD_A);
    await expectFieldFocused(
      launcher,
      SERVER_DOOR_FIELD,
      'the stored world asks for its password',
      JOIN_MS,
    );
    await padTypesInto(launcher, SERVER_DOOR_FIELD, serverTyped);
    await padClosesKeyboard(running, launcher, SERVER_DOOR_FIELD, serverTyped);
    await expect(launcher.locator(SERVER_DOOR_FIELD), 'its text is masked').toHaveAttribute(
      'type',
      'password',
    );

    // The new world's name.
    await padRightTo(launcher, NEW_WORLD);
    await padTypesInto(launcher, NEW_WORLD, worldName);
    expect(
      {
        uri: await launcher.locator(SERVER_URI).inputValue(),
        db: await launcher.locator(SERVER_DB).inputValue(),
        password: await launcher.locator(SERVER_DOOR_FIELD).inputValue(),
        name: await launcher.locator(NEW_WORLD).inputValue(),
      },
      'each field of the start page holds what was typed in it',
    ).toEqual({ uri, db, password: serverTyped, name: worldName });
    expect(await trustedKeys(), 'no key of a keyboard reached the launcher').toBe(0);

    // What the last check reads does hold what a page and the app say.
    await launcher.evaluate(() => console.info('mr-e2e-page-said'));
    await running.app.evaluate(() => console.error('mr-e2e-app-said'));
    for (const said of ['mr-e2e-page-said', 'mr-e2e-app-said']) {
      await expect
        .poll(running.output, { message: `the output holds ${said}`, timeout: PRESS_MS })
        .toContain(said);
    }

    await padPress(launcher, PAD_START);
    const game = await gameOpens(running, launcher);
    const made = newWorld(userDataDir, [first.id]);
    expect(made.name, 'the new world has the typed name').toBe(worldName);
    expect(processesHolding(made.data), "the new world's host runs").toHaveLength(1);
    expect(processesHolding(first.data), 'the first world has no host').toEqual([]);
    await expect(game.locator('canvas.mr-world-canvas'), 'the world is drawn').toBeVisible({
      timeout: JOIN_MS,
    });

    for (const password of [friendsTyped, serverTyped]) {
      expect(running.output(), 'no password is in the output of the app').not.toContain(password);
    }
  } finally {
    await door.close();
  }
});

test("on the pad alone, A on a world's Delete asks first, A on Cancel and B delete nothing, and A on the question's Delete deletes that world and no other [rb-198.1] [rb-198.2] [rb-198.3]", async () => {
  test.setTimeout(420_000);
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const second = await createdEarlier(userDataDir, 'Fern Hollow');
  const first = await createdEarlier(userDataDir, 'Tidewater');
  const both = [first.id, second.id].sort();
  const stateBefore = readState(first);

  const running = await startApp(userDataDir);
  await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
  const launcher = await launcherReady(running);
  await expectFocusOn(launcher, first, 'the list appears');
  const trustedKeys = await watchTrustedKeys(launcher);

  // From here on the fake pad is the only input.
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
  const deleteSecond = `button[data-delete="${second.id}"]`;
  await padRightTo(launcher, deleteSecond);

  const padAsks = async (): Promise<LauncherFrame> => {
    await padPress(launcher, PAD_A);
    await expectFieldFocused(
      launcher,
      CANCEL_DELETE,
      'the question opens with the focus on Cancel',
    );
    const [question, ...others] = await launcherFrames(launcher);
    if (question === undefined || others.length > 0) throw new Error('not one question is open');
    return question;
  };
  const afterAnswer = async () => ({
    frames: (await launcherFrames(launcher)).length,
    focus: await focusOf(launcher, deleteSecond),
    status: await worldStatus(launcher),
    launchers: pagesAt(running, LAUNCHER_ORIGIN).length,
    worlds: worldsOnDisk(userDataDir),
  });
  const cancelled = {
    frames: 0,
    focus: deleteSecond,
    status: 'cancelled',
    launchers: 1,
    worlds: both,
  };

  const question = await padAsks();
  expect(question.title, 'the question names the world').toContain(second.name);
  expect(question.text, 'it says what is lost').toContain('saved game is removed');
  expect(question.text, 'and for how long').toContain('cannot be brought back');
  await padPress(launcher, PAD_A);
  await expect
    .poll(afterAnswer, { message: 'A on Cancel deletes nothing', timeout: PRESS_MS })
    .toEqual(cancelled);

  await padAsks();
  await padPress(launcher, PAD_B);
  await expect
    .poll(afterAnswer, { message: 'B closes the question', timeout: PRESS_MS })
    .toEqual(cancelled);
  await expectHolds(afterAnswer, cancelled, 'B closes nothing else and deletes nothing');

  await padAsks();
  await padPress(launcher, PAD_RIGHT);
  await expectFieldFocused(launcher, CONFIRM_DELETE, "Right reaches the question's Delete");
  expect(worldsOnDisk(userDataDir), 'nothing is deleted before the answer').toEqual(both);
  await padPress(launcher, PAD_A);
  await expect
    .poll(
      async () => ({
        listed: await listedWorlds(launcher),
        onDisk: worldsOnDisk(userDataDir),
        frames: (await launcherFrames(launcher)).length,
      }),
      { message: 'the one world is deleted, and the other stays', timeout: JOIN_MS },
    )
    .toEqual({ listed: [first.id], onDisk: [first.id], frames: 0 });
  expect(readState(first), 'the other world is as it was').toEqual(stateBefore);
  expect(await trustedKeys(), 'no key of a keyboard reached the launcher').toBe(0);
});

test('on the pad alone, a player reads why the world named at the start did not open, closes the message with A, and opens the world from the list [rb-198.5]', async () => {
  test.setTimeout(420_000);
  const userDataDir = mkdtempSync(join(testRoot(), 'app-'));
  const world = await createdEarlier(userDataDir, 'Fern Hollow');

  const running = await startApp(userDataDir, undefined, [`--mr-world=${world.dir}`]);
  await running.app.context().addInitScript(fakePadScript, FAKE_PAD);
  const launcher = await launcherReady(running);
  // The message shows what the app also says on stderr. The words are written out here, as
  // Playwright may miss the first lines of that stream.
  await expect
    .poll(() => launcherFrames(launcher), {
      message: 'the launcher says why the world did not open',
      timeout: WINDOW_MS,
    })
    .toEqual([
      {
        title: 'This world could not be opened',
        text: "it is one of this app's own worlds; open it from the world list",
      },
    ]);
  await expectFieldFocused(launcher, CLOSE_MESSAGE, 'the focus is on Close');

  // The fake pad is the only input.
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
  await padPress(launcher, PAD_A);
  await expect
    .poll(() => launcherFrames(launcher), { message: 'A closes the message', timeout: PRESS_MS })
    .toEqual([]);
  await expectFocusOn(launcher, world, 'the message is closed');

  await launcher.reload();
  await launcherReady(running);
  await expectHolds(() => launcherFrames(launcher), [], 'the message does not come back');
  await expectFocusOn(launcher, world, 'the launcher is loaded again');
  await padReady(launcher);
  await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
  await setButton(launcher, PAD_A, true);
  await twoFrames(launcher);
  // The release opens the world, which closes this window.
  await setButton(launcher, PAD_A, false);
  await gameOpens(running, launcher);
  expect(processesHolding(world.data), "the world's host runs").toHaveLength(1);
});
