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
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { shellDriver } from './driver';
import { commandLine, endAll, processesHolding, quit as sharedQuit } from './quit';
import { type SteamRig, startSteamRig, writeSteamControl } from './steamRig';

// overlay.spec.ts: what the Electron app does as Steam's overlay opens and closes. Steam is the
// stand-in of ./steamFake.cjs, whose control file each test writes; the pad is a fake, an own
// `navigator.getGamepads` in the page. Where the player stands is read from the world's own host.
//
// While the control file says the overlay is open no key and no pointer press is sent to a page
// but where the test is about that press: a press makes the page take the overlay as closed.
// Every wait polls a predicate with a bound. Every quit goes through ./quit. Linux only (/proc).

test.skip(shellDriver().shell !== 'electron', 'only the Electron app loads the Steam binding');
test.skip(process.platform !== 'linux', 'the processes are read from /proc');

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
const STEAM_FAKE = fileURLToPath(new URL('./steamFake.cjs', import.meta.url));
/** Where the built app looks for its host. */
const HOST_BINARY = join(dirname(MAIN), 'host', 'spacetimedb-standalone');
const APP_ORIGIN = 'mr://app';
const LAUNCHER_ORIGIN = 'mr-shell://app';

/** The standard mapping's button indices. */
const PAD_START = 9;
const PAD_DOWN = 13;
const PAD_LEFT = 14;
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
const JOIN_MS = 45_000;
/** How long a process that was told to stop, or its connection, may take to be gone. */
const GONE_MS = 15_000;
/** How long a page is watched for an effect that must not come. */
const HOLD_MS = 3_000;
/** How long one request may take. */
const REQUEST_MS = 10_000;
/** How long a page may take to answer a press, or to hear of the overlay. */
const PRESS_MS = 5_000;
/** How long a walk along the start tile's row may take. */
const WALK_MS = 20_000;
/** A player who stands on one tile this long has stopped: several steps' time. */
const STILL_MS = 1_000;
/** How often a wait that races a walk looks. */
const QUICK = [50];

interface RunningApp {
  readonly userDataDir: string;
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
}

interface Tile {
  readonly x: number;
  readonly y: number;
}

interface OpenWorld {
  readonly running: RunningApp;
  readonly steam: string;
  readonly game: Page;
  readonly id: string;
  readonly dir: string;
  /** The tile the player joined on: walkable, and west of the free tiles of its row. */
  readonly home: Tile;
}

let root: string | undefined;
let controlFiles = 0;
const launched: RunningApp[] = [];

function testRoot(): string {
  if (root === undefined) throw new Error('the test root was not made');
  return root;
}

// --- The app ----------------------------------------------------------------------------------

/** `spacetimedb-standalone`, from the directory of the `spacetime` CLI on PATH. */
function standaloneBinary(): string {
  const pathKey = 'spacetime Path: ';
  const line = execFileSync('spacetime', ['--version'], { encoding: 'utf8' })
    .split('\n')
    .find((l) => l.startsWith(pathKey));
  if (line === undefined) throw new Error('`spacetime --version` prints no path');
  return join(dirname(line.slice(pathKey.length).trim()), 'spacetimedb-standalone');
}

const newUserDataDir = (): string => mkdtempSync(join(testRoot(), 'app-'));

const setOverlay = (steam: string, overlay: boolean): void =>
  writeSteamControl(steam, { running: true, overlay });

/** A new control file: Steam runs, its overlay closed. */
function steamRunning(): string {
  controlFiles += 1;
  const file = join(testRoot(), `steam-${controlFiles}.json`);
  setOverlay(file, false);
  return file;
}

async function startApp(userDataDir: string, steam: string): Promise<RunningApp> {
  const app = await _electron.launch({
    args: ['-r', STEAM_FAKE, MAIN, `--user-data-dir=${userDataDir}`],
    env: { ...process.env, MR_E2E_STEAM: steam },
  });
  const running = { userDataDir, app, main: app.process() };
  launched.push(running);
  return running;
}

/** Quit the app and wait until it and every host it started are gone. */
const quit = (running: RunningApp): Promise<void> => sharedQuit(running, GONE_MS);

function worldsOnDisk(userDataDir: string): string[] {
  const dir = join(userDataDir, 'worlds');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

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
  await expect
    .poll(
      () =>
        launcher.evaluate<string[]>(
          `[...document.querySelectorAll('[data-world-list] button[data-world]')].map((b) => b.dataset.world).sort()`,
        ),
      { message: 'the launcher lists every world directory', timeout: WINDOW_MS },
    )
    .toEqual(worldsOnDisk(running.userDataDir));
  return launcher;
}

/** Press Enter in the launcher. It may close the window, so its release may find no page. */
async function pressEnter(launcher: Page): Promise<void> {
  await launcher.keyboard.press('Enter').catch((error: unknown) => {
    if (!launcher.isClosed()) throw error;
  });
}

/** The game page once it has loaded. A launcher that shows a refusal instead fails the wait with
 *  the words it showed. */
async function gameOpens(running: RunningApp, launcher: Page): Promise<Page> {
  const seen = async (): Promise<string> => {
    if (pagesAt(running, APP_ORIGIN).length > 0) return 'the game window is open';
    return launcher
      .evaluate<string>(
        `[...document.querySelectorAll('[role="alert"], [role="status"]')].map((el) => el.textContent).join(' ')`,
      )
      .catch(() => 'the launcher is gone');
  };
  await expect
    .poll(seen, { message: 'the game window opens', timeout: PUBLISH_MS })
    .toBe('the game window is open');
  const [game] = pagesAt(running, APP_ORIGIN);
  if (game === undefined) throw new Error('the game window closed as soon as it opened');
  await game.waitForLoadState('load');
  return game;
}

/** What the page's bridge answers `overlayOpen()` with, or that it has no such member. */
const overlayAnswer = (page: Page): Promise<unknown> =>
  page.evaluate<unknown>(`(() => {
    const bridge = globalThis.__MR_SHELL_HOST__ ?? globalThis.__MR_LAUNCHER__;
    return typeof bridge?.overlayOpen === 'function' ? bridge.overlayOpen() : 'no overlayOpen';
  })()`);

async function expectOverlay(page: Page, open: boolean, message: string): Promise<void> {
  await expect
    .poll(() => overlayAnswer(page), { message, timeout: PRESS_MS, intervals: QUICK })
    .toBe(open);
}

async function openOverlay(steam: string, page: Page): Promise<void> {
  setOverlay(steam, true);
  await expectOverlay(page, true, 'the page hears that the overlay opened');
}

async function closeOverlay(steam: string, page: Page): Promise<void> {
  setOverlay(steam, false);
  await expectOverlay(page, false, 'the page hears that the overlay closed');
}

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

// --- The fake pad -----------------------------------------------------------------------------

interface FakePad {
  timestamp: number;
  readonly buttons: { pressed: boolean; touched: boolean; value: number }[];
}
type FakePadWindow = Window & { __mrFakePad?: FakePad };

/** Runs in a page: one standard pad with every button up. */
const fakePadScript = ({ count, id }: { count: number; id: string }): void => {
  const pad = {
    index: 0,
    id,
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
};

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

/** Give the page the fake pad, and wait until its frame loop has read it with every button up. */
async function padReady(page: Page): Promise<void> {
  await page.evaluate(fakePadScript, { count: PAD_BUTTONS, id: PAD_ID });
  await frames(page, 2);
}

/** Set the button `index` of the page's pad down or up, and wait until the page has read it. */
async function setButton(page: Page, index: number, pressed: boolean): Promise<void> {
  await page.evaluate(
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
  await frames(page, 2);
}

async function padPress(page: Page, index: number): Promise<void> {
  await setButton(page, index, true);
  await setButton(page, index, false);
}

// --- Hooks ------------------------------------------------------------------------------------

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mr-desktop-overlay-e2e-'));
  mkdirSync(dirname(HOST_BINARY), { recursive: true });
  rmSync(HOST_BINARY, { force: true });
  symlinkSync(standaloneBinary(), HOST_BINARY);
});

test.afterAll(() => {
  if (root !== undefined) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// --- The launcher -----------------------------------------------------------------------------

test.describe('the launcher', () => {
  test.afterEach(() => endAll(launched, testRoot(), GONE_MS));

  /** An app with no world, its launcher and its control file. */
  async function launcherAlone(): Promise<{ launcher: Page; steam: string }> {
    const steam = steamRunning();
    const running = await startApp(newUserDataDir(), steam);
    return { launcher: await launcherReady(running), steam };
  }

  /** The control with the focus: a field by its name, a button by its action. */
  const focused = (launcher: Page): Promise<string | null> =>
    launcher.evaluate<string | null>(
      `document.activeElement?.dataset?.field ?? document.activeElement?.dataset?.action ?? null`,
    );

  async function expectFocus(launcher: Page, control: string, message: string): Promise<void> {
    await expect.poll(() => focused(launcher), { message, timeout: PRESS_MS }).toBe(control);
  }

  /** The launcher read by the fake pad, the focus moved one field down with it. */
  async function padInLauncher(): Promise<{ launcher: Page; steam: string }> {
    const { launcher, steam } = await launcherAlone();
    await expectFocus(launcher, 'uri', 'the launcher starts on the address');
    await padReady(launcher);
    await frames(launcher, LAUNCHER_PAD_ACTS_FRAMES);
    await padPress(launcher, PAD_DOWN);
    await expectFocus(launcher, 'db', 'Down on the pad moves the focus');
    return { launcher, steam };
  }

  test('while the overlay is open Down on the pad moves no focus in the launcher [sws-6.2]', async () => {
    test.setTimeout(120_000);
    const { launcher, steam } = await padInLauncher();
    await openOverlay(steam, launcher);
    await padPress(launcher, PAD_DOWN);
    await expectHolds(() => focused(launcher), 'db', 'the focus stays');
  });

  test('a pad button held as the overlay closes acts in the launcher only once released and pressed again [sws-6.2]', async () => {
    test.setTimeout(120_000);
    const { launcher, steam } = await padInLauncher();
    await openOverlay(steam, launcher);
    await setButton(launcher, PAD_DOWN, true);
    await closeOverlay(steam, launcher);
    await expectHolds(() => focused(launcher), 'db', 'the held button moves nothing');
    await setButton(launcher, PAD_DOWN, false);
    expect(await focused(launcher), 'its release moves nothing').toBe('db');
    await padPress(launcher, PAD_DOWN);
    await expectFocus(launcher, 'join', 'the fresh press moves the focus');
  });

  const presses: readonly [string, (launcher: Page) => Promise<void>][] = [
    ['a pointer press', (launcher) => launcher.locator('h1').click()],
    ['a key press', (launcher) => launcher.keyboard.press('Shift')],
  ];
  for (const [what, press] of presses) {
    test(`${what} in a page told that the overlay is open makes it closed until it is told again [sws-6.4]`, async () => {
      test.setTimeout(120_000);
      const { launcher, steam } = await launcherAlone();
      await openOverlay(steam, launcher);
      await press(launcher);
      await expectOverlay(launcher, false, 'the page takes the overlay as closed');
      await expectHolds(() => overlayAnswer(launcher), false, 'it stays closed with no new report');
      setOverlay(steam, false);
      // The page answers the same before and after this report: the hold gives it time to pass.
      await expectHolds(() => overlayAnswer(launcher), false, 'a report of closed changes nothing');
      await openOverlay(steam, launcher);
    });
  }

  test('a page loaded again while the overlay is open answers open again [sws-6.5]', async () => {
    test.setTimeout(120_000);
    const { launcher, steam } = await launcherAlone();
    await openOverlay(steam, launcher);
    await launcher.reload();
    await expectOverlay(launcher, true, 'the page loaded again answers open');
  });

  // The game page's address has no server: the page opens and never connects.
  test('a launcher opened while the overlay is open answers open at its first read [sws-6.5]', async () => {
    test.setTimeout(240_000);
    const steam = steamRunning();
    const running = await startApp(newUserDataDir(), steam);
    const first = await launcherReady(running);
    await first.locator('input[data-field="uri"]').fill('ws://127.0.0.1:9');
    await first.locator('input[data-field="db"]').fill('nowhere');
    await pressEnter(first);
    const game = await gameOpens(running, first);
    await expect
      .poll(() => first.isClosed(), { message: 'the first launcher closes', timeout: WINDOW_MS })
      .toBe(true);
    await openOverlay(steam, game);
    // The page may be gone before it answers.
    await game.evaluate('window.close()').catch(() => undefined);
    const next = await launcherReady(running);
    expect(await overlayAnswer(next), 'what the new launcher answers').toBe(true);
  });
});

// --- A world ----------------------------------------------------------------------------------

test.describe('a world', () => {
  let opened: OpenWorld | undefined;

  function world(): OpenWorld {
    if (opened === undefined) throw new Error('the world did not open (see beforeAll)');
    return opened;
  }

  /** The rows `sql` selects, asked of the open world's own host as the world's owner. Asked with
   *  `node:http`: a host may listen on a port that `fetch` refuses. */
  async function ownerRows({ id, dir }: Pick<OpenWorld, 'id' | 'dir'>, sql: string) {
    const args = commandLine(processesHolding(join(dir, 'data'))[0] ?? 0);
    const listen = args[args.indexOf('--listen-addr') + 1] ?? '';
    const [, host, port] = /^(127\.0\.0\.1):(\d+)$/.exec(listen) ?? [];
    if (host === undefined || port === undefined) {
      throw new Error(`the world's host names no address on 127.0.0.1: ${args.join(' ')}`);
    }
    const owner = readFileSync(join(dir, 'owner-token'), 'utf8').trim();
    const body = await new Promise<string>((resolve, reject) => {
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
    const [result] = JSON.parse(body) as { rows: unknown[][] }[];
    if (result === undefined) throw new Error(`${sql}: no result`);
    return result.rows;
  }

  /** The tile of the world's one player: the `character` row its `player` row names. */
  async function playerTile(of: Pick<OpenWorld, 'id' | 'dir'>): Promise<Tile> {
    const [player, ...others] = await ownerRows(of, 'SELECT entity_id FROM player');
    if (player === undefined || others.length > 0) throw new Error('not one player is joined');
    const [at] = await ownerRows(
      of,
      `SELECT tile_x, tile_y FROM character WHERE entity_id = ${String(player[0])}`,
    );
    if (at === undefined) throw new Error('the player has no character');
    return { x: Number(at[0]), y: Number(at[1]) };
  }

  const tile = (): Promise<Tile> => playerTile(world());

  /** The player's tile once it has not changed for STILL_MS. */
  async function stopsAt(message: string): Promise<Tile> {
    let at = await tile();
    let since = Date.now();
    await expect
      .poll(
        async () => {
          const now = await tile();
          if (!isDeepStrictEqual(now, at)) {
            at = now;
            since = Date.now();
          }
          return Date.now() - since >= STILL_MS;
        },
        { message, timeout: WALK_MS, intervals: QUICK },
      )
      .toBe(true);
    return at;
  }

  /** Walk east with the keyboard to the end of the row, and answer that tile. */
  async function walkEast(): Promise<Tile> {
    const { game, home } = world();
    const from = await tile();
    await game.keyboard.down('ArrowRight');
    await expect
      .poll(async () => (await tile()).x, {
        message: 'the held Right walks east',
        timeout: PRESS_MS,
        intervals: QUICK,
      })
      .toBeGreaterThan(from.x);
    const end = await stopsAt('the player reaches the end of the row');
    await game.keyboard.up('ArrowRight');
    expect(end.y, 'the walk stays in its row').toBe(home.y);
    expect(end.x - home.x, 'the row has room for a held walk back').toBeGreaterThanOrEqual(5);
    return end;
  }

  async function expectWalksWestOf(from: Tile, message: string): Promise<void> {
    await expect
      .poll(async () => (await tile()).x, { message, timeout: PRESS_MS, intervals: QUICK })
      .toBeLessThan(from.x);
  }

  /** From the row's east end walk west by `hold`, open the overlay on the way with the hold kept,
   *  and answer the tile the player stops on: one with free tiles still ahead. */
  async function stoppedByOverlay(hold: () => Promise<void>): Promise<Tile> {
    const { game, steam, home } = world();
    const east = await walkEast();
    await hold();
    await expectWalksWestOf(east, 'the held direction walks west');
    await openOverlay(steam, game);
    const stopped = await stopsAt('the player stops');
    expect(stopped.y, 'the stop is in the same row').toBe(home.y);
    expect(stopped.x, 'the stop leaves free tiles ahead').toBeGreaterThan(home.x);
    return stopped;
  }

  const holdKey = (): Promise<void> => world().game.keyboard.down('ArrowLeft');
  const holdPad = (): Promise<void> => setButton(world().game, PAD_LEFT, true);

  /** The menus, screens and sheets the game page shows, by id or class. */
  const framesShown = (): Promise<string[]> =>
    world().game.evaluate<string[]>(
      `[...document.querySelectorAll('[aria-modal="true"], [data-context-sheet]')]
        .filter((el) => el.checkVisibility({ visibilityProperty: true }))
        .map((el) => el.id || el.className || el.tagName)`,
    );

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    const steam = steamRunning();
    const running = await startApp(newUserDataDir(), steam);
    const launcher = await launcherReady(running);
    await launcher.locator('input[data-new-world]').focus();
    await launcher.keyboard.type('Fern Hollow');
    await pressEnter(launcher);
    const game = await gameOpens(running, launcher);
    const [id, ...others] = worldsOnDisk(running.userDataDir);
    if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
    const dir = join(running.userDataDir, 'worlds', id);
    await expect(game.locator('canvas.mr-world-canvas'), 'the world is drawn').toBeVisible({
      timeout: JOIN_MS,
    });
    await expect
      .poll(async () => (await ownerRows({ id, dir }, 'SELECT entity_id FROM player')).length, {
        message: 'the page joins the world',
        timeout: JOIN_MS,
      })
      .toBe(1);
    await expect
      .poll(() => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as unknown, {
        message: 'the shell admits the player and records it',
        timeout: JOIN_MS,
      })
      .toMatchObject({ player: expect.any(String) });
    await padReady(game);
    opened = { running, steam, game, id, dir, home: await playerTile({ id, dir }) };
  });

  // Each test starts with the overlay closed and nothing held.
  test.beforeEach(async () => {
    const { game, steam } = world();
    setOverlay(steam, false);
    await expect
      .poll(() => overlayAnswer(game), { message: 'the overlay is closed', timeout: PRESS_MS })
      .not.toBe(true);
    await game.keyboard.up('ArrowLeft');
    await game.keyboard.up('Enter');
    await setButton(game, PAD_LEFT, false);
  });

  test.afterAll(async () => {
    test.setTimeout(120_000);
    await endAll(launched, testRoot(), GONE_MS);
  });

  test('the overlay opening stops a player who walks by a held key [sws-6.1]', async () => {
    test.setTimeout(120_000);
    const stopped = await stoppedByOverlay(holdKey);
    await expectHolds(tile, stopped, 'the player stays while the overlay is open');
  });

  test('a key held since before the overlay opened walks only once released and pressed again after it closes [sws-6.2]', async () => {
    test.setTimeout(120_000);
    const { game, steam } = world();
    const stopped = await stoppedByOverlay(holdKey);
    await closeOverlay(steam, game);
    await expectHolds(tile, stopped, 'the key still held walks nowhere');
    await game.keyboard.up('ArrowLeft');
    await game.keyboard.down('ArrowLeft');
    await expectWalksWestOf(stopped, 'the fresh press walks on: no wall stopped the player');
    await game.keyboard.up('ArrowLeft');
  });

  test('the overlay opening stops a player who walks by the held D-pad [sws-6.1]', async () => {
    test.setTimeout(120_000);
    const stopped = await stoppedByOverlay(holdPad);
    await expectHolds(tile, stopped, 'the player stays while the overlay is open');
  });

  test('a D-pad held since before the overlay opened walks only once released and pressed again after it closes [sws-6.2]', async () => {
    test.setTimeout(120_000);
    const { game, steam } = world();
    const stopped = await stoppedByOverlay(holdPad);
    await closeOverlay(steam, game);
    await expectHolds(tile, stopped, 'the D-pad still held walks nowhere');
    await setButton(game, PAD_LEFT, false);
    await setButton(game, PAD_LEFT, true);
    await expectWalksWestOf(stopped, 'the fresh press walks on: no wall stopped the player');
    await setButton(game, PAD_LEFT, false);
  });

  test('a key press in the game page told that the overlay is open makes it closed until it is told again [sws-6.4]', async () => {
    test.setTimeout(120_000);
    const { game, steam } = world();
    await openOverlay(steam, game);
    await game.keyboard.press('Shift');
    await expectOverlay(game, false, 'the page takes the overlay as closed');
    setOverlay(steam, false);
    // The page answers the same before and after this report: the hold gives it time to pass.
    await expectHolds(() => overlayAnswer(game), false, 'a report of closed changes nothing');
    await openOverlay(steam, game);
    await closeOverlay(steam, game);
  });

  /** Press Escape until no menu or screen is shown (a focused text field takes one first). */
  async function closeFrames(): Promise<void> {
    const { game } = world();
    for (let i = 0; i < 6 && (await framesShown()).length > 0; i += 1) {
      await game.keyboard.press('Escape');
      await frames(game, 2);
    }
  }

  /** Open the main menu and move its cursor onto the row that reads `row`. */
  async function menuOn(row: string): Promise<void> {
    const { game } = world();
    await game.keyboard.press('Escape');
    await expect
      .poll(framesShown, { message: 'Escape opens the main menu', timeout: PRESS_MS })
      .toEqual(['menu-overlay']);
    const active = (): Promise<string> =>
      game.evaluate(() => document.querySelector('#menu-overlay .is-active')?.textContent ?? '');
    for (let i = 0; i < 20 && (await active()) !== row; i += 1) {
      await game.keyboard.press('ArrowDown');
      await frames(game, 2);
    }
    expect(await active(), 'the menu cursor').toBe(row);
  }

  test('Enter held since it opened Profile does not press Close by its repeats while the overlay is open or after it; pressed afresh it does [rb-184 C2.3]', async () => {
    test.setTimeout(120_000);
    const { game, steam } = world();
    // A key the driver already holds down goes down again as an OS repeat.
    const repeats = async (): Promise<void> => {
      for (let i = 0; i < 3; i += 1) await game.keyboard.down('Enter');
      await frames(game, 2);
    };
    try {
      await menuOn('Profile');
      await game.keyboard.down('Enter');
      await expect
        .poll(framesShown, { message: 'Enter opens Profile', timeout: PRESS_MS })
        .toEqual(['profile-overlay']);
      await game.locator('#profile-close-btn').evaluate((close: HTMLElement) => close.focus());
      await openOverlay(steam, game);
      await frames(game, 2);
      await repeats();
      expect(await framesShown(), 'the overlay open').toEqual(['profile-overlay']);
      await closeOverlay(steam, game);
      await repeats();
      expect(await framesShown(), 'the overlay closed').toEqual(['profile-overlay']);
      await game.keyboard.up('Enter');
      await game.keyboard.press('Enter');
      await expect
        .poll(framesShown, { message: 'the fresh press closes Profile', timeout: PRESS_MS })
        .not.toContain('profile-overlay');
    } finally {
      await game.keyboard.up('Enter');
      setOverlay(steam, false);
      await closeFrames();
    }
    expect(await framesShown(), 'nothing is left open').toEqual([]);
  });

  test('Start on the pad opens no menu while the overlay is open, and opens it once the overlay is closed [sws-6.2]', async () => {
    test.setTimeout(120_000);
    const { game, steam } = world();
    await openOverlay(steam, game);
    await padPress(game, PAD_START);
    await expectHolds(framesShown, [], 'no menu opens under the overlay');
    await closeOverlay(steam, game);
    expect(await framesShown(), 'the press is not acted on later').toEqual([]);
    await padPress(game, PAD_START);
    await expect
      .poll(framesShown, { message: 'Start opens the main menu', timeout: PRESS_MS })
      .toEqual(['menu-overlay']);
  });

  // Last: it ends the app the tests above share.
  test('a game window opened while the overlay is open answers open at its first frame [sws-6.5]', async () => {
    test.setTimeout(300_000);
    const { running: before, id } = world();
    await quit(before);
    const steam = steamRunning();
    const running = await startApp(before.userDataDir, steam);
    // Runs at each document's start, where the bridge may not exist yet.
    await running.app.context().addInitScript(() => {
      requestAnimationFrame(() => {
        const page = window as unknown as {
          __MR_SHELL_HOST__?: { overlayOpen?: () => unknown };
          __mrFirstFrame?: unknown;
        };
        const verb = page.__MR_SHELL_HOST__?.overlayOpen;
        page.__mrFirstFrame = typeof verb === 'function' ? verb() : 'no overlayOpen';
      });
    });
    const launcher = await launcherReady(running);
    await expect
      .poll(
        () => launcher.evaluate<string | null>('document.activeElement?.dataset?.world ?? null'),
        { message: 'the world has the focus', timeout: PRESS_MS },
      )
      .toBe(id);
    await openOverlay(steam, launcher);
    // The key makes the launcher's page alone take the overlay as closed.
    await pressEnter(launcher);
    const game = await gameOpens(running, launcher);
    await expect
      .poll(() => game.evaluate<unknown>(`globalThis.__mrFirstFrame ?? 'no frame yet'`), {
        message: 'what the page read at its first frame',
        timeout: PRESS_MS,
      })
      .toBe(true);
  });
});

// --- The official server ------------------------------------------------------------------------

test.describe('the official server', () => {
  let rig: SteamRig | undefined;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    rig = await startSteamRig();
  });

  test.afterEach(() => endAll(launched, testRoot(), GONE_MS));

  test.afterAll(async () => {
    test.setTimeout(120_000);
    await rig?.stop();
  });

  test('a game signed in by a Steam started after the app hears the overlay open [sws-6.1]', async () => {
    test.setTimeout(240_000);
    if (rig === undefined) throw new Error('the Steam rig did not start (see beforeAll)');
    const { players, setSteam, steamFile } = rig;
    const before = players('players before');
    const added = (label: string): string[] => players(label).filter((id) => !before.includes(id));
    const steam = steamFile('not-running');
    const running = await startApp(newUserDataDir(), steam);
    const launcher = await launcherReady(running);
    setSteam(steam, 'owner');
    // The click may close its own window.
    await launcher
      .locator('button[data-action="official"]')
      .click({ timeout: PRESS_MS })
      .catch((error: unknown) => {
        if (!launcher.isClosed()) throw error;
      });
    const game = await gameOpens(running, launcher);
    await expect
      .poll(() => added('join').length, { message: 'the player joins', timeout: JOIN_MS })
      .toBe(1);

    setSteam(steam, 'owner', true);
    await expectOverlay(game, true, 'the game page hears that the overlay opened');

    await quit(running);
    await expect
      .poll(() => added('after the quit'), {
        message: 'the closed app leaves no player behind',
        timeout: GONE_MS,
      })
      .toEqual([]);
  });
});
