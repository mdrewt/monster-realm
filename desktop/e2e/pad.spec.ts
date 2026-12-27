import { type ChildProcess, execFileSync } from 'node:child_process';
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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { t } from '../../client/src/ui/i18n/resolver';
import { shellDriver } from './driver';

// pad.spec.ts: the Electron app played with a gamepad alone, from the launcher's world list into a
// world and its main menu. The pad is a fake: an own `navigator.getGamepads` in every page of the
// app, whose one pad the test sets and clears. What the presses did is read from the pages, the
// files under the user-data directory and /proc.
//
// The worlds are created in earlier launches, with the keyboard. Every wait polls a predicate with
// a bound. `afterEach` ends only processes that hold this file's own root. Linux only (/proc).

test.skip(shellDriver().shell !== 'electron', 'worlds are kept by the Electron app only');
test.skip(process.platform !== 'linux', 'the processes are read from /proc');

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
const APP_ORIGIN = 'mr://app';
const LAUNCHER_ORIGIN = 'mr-shell://app';

/** The standard mapping's button indices. */
const PAD_A = 0;
const PAD_START = 9;
const PAD_DOWN = 13;
const PAD_BUTTONS = 17;
const PAD_ID = 'mr-fake-pad (STANDARD GAMEPAD)';
/** The pad acts in the launcher about half a second after the launcher opens: this many animation
 *  frames are past that. */
const LAUNCHER_PAD_ACTS_FRAMES = 40;

/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long a join, or the admission after it, may take to show. */
const JOIN_MS = 30_000;
/** How long an app may take to quit before it is ended by force. */
const QUIT_MS = 20_000;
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
}

interface WorldState {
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

function commandLine(pid: number): string[] {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    // A process that ended, or one this user may not read.
    return [];
  }
}

/** Every process whose command line holds `text`. */
function processesHolding(text: string): number[] {
  return readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => commandLine(pid).some((arg) => arg.includes(text)));
}

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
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

/** The identities joined to the open world, as its own host answers its owner. Asked with
 *  `node:http`: a host may listen on a port that `fetch` refuses. */
function joinedPlayers({ id, dir, data }: CreatedWorld): Promise<string> {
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
          else reject(new Error(`the joined players: HTTP ${response.statusCode} ${text}`));
        });
      },
    );
    asked.on('error', reject);
    asked.setTimeout(REQUEST_MS, () => {
      asked.destroy(new Error(`the joined players: no answer within ${REQUEST_MS} ms`));
    });
    asked.end('SELECT identity FROM player');
  });
}

// --- The app ----------------------------------------------------------------------------------

async function startApp(userDataDir: string): Promise<RunningApp> {
  const app = await _electron.launch({ args: [MAIN, `--user-data-dir=${userDataDir}`] });
  const running = { userDataDir, app, main: app.process() };
  launched.push(running);
  return running;
}

/** Quit the app; end it by force when it does not quit. */
async function quitApp({ app, main }: RunningApp): Promise<void> {
  if (hasExited(main)) return;
  await Promise.race([
    app.close().catch(() => undefined),
    sleep(QUIT_MS, undefined, { ref: false }),
  ]);
  if (!hasExited(main)) main.kill('SIGKILL');
}

/** Quit the app and wait until it and every host it started are gone. */
async function quit(running: RunningApp): Promise<void> {
  await quitApp(running);
  await expect
    .poll(() => processesHolding(running.userDataDir), {
      message: 'the app and its hosts are gone after a quit',
      timeout: GONE_MS,
    })
    .toEqual([]);
}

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

/** Create a world with the keyboard in a launch of its own, wait until its player is admitted, and
 *  quit. */
async function createdEarlier(userDataDir: string, name: string): Promise<CreatedWorld> {
  const running = await startApp(userDataDir);
  const before = worldsOnDisk(userDataDir);
  const launcher = await launcherReady(running);
  await launcher.locator('input[data-new-world]').focus();
  await launcher.keyboard.type(name);
  // The key closes its own window, so its release may find no page.
  await launcher.keyboard.press('Enter').catch((error: unknown) => {
    if (!launcher.isClosed()) throw error;
  });
  await gameOpens(running, launcher);
  const [id, ...others] = worldsOnDisk(userDataDir).filter((n) => !before.includes(n));
  if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
  const dir = join(worldsRoot(userDataDir), id);
  await expect
    .poll(() => readState({ dir }), {
      message: `${name}: the shell admits its player and records it`,
      timeout: JOIN_MS,
    })
    .toMatchObject({ lastPlayed: expect.any(Number), player: expect.any(String) });
  await quit(running);
  return { id, name, dir, data: join(dir, 'data') };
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

// --- Hooks ------------------------------------------------------------------------------------

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mr-desktop-pad-e2e-'));
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(standaloneBinary(), HOST_BINARY);
});

test.afterEach(async () => {
  for (const running of launched.splice(0)) await quitApp(running);
  const left = (): number[] => processesHolding(testRoot());
  try {
    await expect.poll(left, { timeout: GONE_MS }).toEqual([]);
  } catch {
    for (const pid of left()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    await expect.poll(left, { timeout: GONE_MS }).toEqual([]);
  }
});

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
