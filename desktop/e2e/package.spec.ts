import type { ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { shellDriver } from './driver';
import { commandLine, endAll, processesHolding, quit } from './quit';

// package.spec.ts: the tree `just desktop-package` leaves, copied out of the repository and started
// by its own program with Chromium's sandbox on. The copy and the app's data are under one temporary
// root, so every process of the app and of its host names that root. Linux only (/proc).

test.skip(shellDriver().shell !== 'electron', 'the package holds the Electron app');
test.skip(process.platform !== 'linux', 'the processes are read from /proc');

const PROGRAM = 'monster-realm-desktop';
const BUILT = fileURLToPath(new URL('../dist/monster-realm-desktop', import.meta.url));
/** Where the packaged app looks for its host, from the top of the tree. */
const HOST = join('resources', 'app', 'desktop', 'electron', 'dist', 'host');
const APP_ORIGIN = 'mr://app';
const LAUNCHER_ORIGIN = 'mr-shell://app';

/** How long the copy of the tree, or its removal, may take. */
const COPY_MS = 120_000;
/** How long the app may take to show a window. */
const WINDOW_MS = 45_000;
/** How long an opening that publishes the module may take. */
const PUBLISH_MS = 120_000;
/** How long the admission, or the drawing of the world, may take. */
const JOIN_MS = 30_000;
/** How long a process that was told to stop may take to be gone. */
const GONE_MS = 15_000;

interface RunningApp {
  readonly userDataDir: string;
  readonly app: ElectronApplication;
  readonly main: ChildProcess;
}

let root: string | undefined;
const launched: RunningApp[] = [];

function testRoot(): string {
  if (root === undefined) throw new Error('the test root was not made');
  return root;
}

const packageDir = (): string => join(testRoot(), 'package');

/** The file the process `pid` runs. */
const programOf = (pid: number): string => readlinkSync(`/proc/${pid}/exe`);

async function startPackage(): Promise<RunningApp> {
  const userDataDir = join(testRoot(), 'data');
  const app = await _electron.launch({
    executablePath: join(packageDir(), PROGRAM),
    chromiumSandbox: true,
    cwd: testRoot(),
    args: [`--user-data-dir=${userDataDir}`],
  });
  const running = { userDataDir, app, main: app.process() };
  launched.push(running);
  return running;
}

const pageAt = ({ app }: RunningApp, origin: string): Page | undefined =>
  app.windows().find((page) => !page.isClosed() && page.url().startsWith(`${origin}/`));

/** What the launcher says, or that its page is gone. */
const launcherStatus = (launcher: Page): Promise<string> =>
  launcher
    .evaluate<string>(`(document.querySelector('[data-world-status]')?.textContent ?? '').trim()`)
    .catch(() => 'the launcher is gone');

/** Create a world by its name in the launcher, and answer the game page once it has loaded. A
 *  refusal the launcher shows instead fails the wait with its words. */
async function createWorld(running: RunningApp, name: string): Promise<Page> {
  await expect
    .poll(() => pageAt(running, LAUNCHER_ORIGIN) !== undefined, {
      message: 'the launcher window appears',
      timeout: WINDOW_MS,
    })
    .toBe(true);
  const launcher = pageAt(running, LAUNCHER_ORIGIN);
  if (launcher === undefined) throw new Error('the launcher closed as soon as it opened');
  await launcher.waitForLoadState('load', { timeout: WINDOW_MS });
  const field = launcher.locator('input[data-new-world]');
  await field.waitFor({ timeout: WINDOW_MS });
  await field.focus({ timeout: WINDOW_MS });
  await launcher.keyboard.type(name);
  await launcher.keyboard.press('Enter').catch((error: unknown) => {
    // The key may close the launcher before it is released.
    if (!launcher.isClosed()) throw error;
  });
  const opened = 'the game window is open';
  await expect
    .poll(() => (pageAt(running, APP_ORIGIN) === undefined ? launcherStatus(launcher) : opened), {
      message: 'the game window opens on the world',
      timeout: PUBLISH_MS,
    })
    .toBe(opened);
  const game = pageAt(running, APP_ORIGIN);
  if (game === undefined) throw new Error('the game window closed as soon as it opened');
  await game.waitForLoadState('load', { timeout: WINDOW_MS });
  return game;
}

test.beforeAll(() => {
  test.setTimeout(COPY_MS);
  if (!existsSync(join(BUILT, PROGRAM))) {
    throw new Error(`the app's package is not built at ${BUILT}: just desktop-package open_join`);
  }
  const links = readdirSync(BUILT, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink())
    .map((entry) => entry.name);
  expect(links, 'the built tree holds no symbolic link').toEqual([]);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mr-desktop-package-e2e-')));
  cpSync(BUILT, packageDir(), { recursive: true });
});

test.afterEach(async () => {
  if (root !== undefined) await endAll(launched, root, GONE_MS);
});

test.afterAll(() => {
  test.setTimeout(COPY_MS);
  if (root === undefined) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  root = undefined;
});

test('[rb-193.3] the package, copied out of the repository, hosts a new world from its own binary and leaves no host', async () => {
  test.setTimeout(300_000);
  const running = await startPackage();
  const main = running.main.pid ?? 0;
  const line = commandLine(main).join(' ');
  expect(line, "the main process's own arguments were read").toContain(running.userDataDir);
  expect(line, "Chromium's sandbox is on").not.toContain('--no-sandbox');
  expect(programOf(main), "the app runs the copy's program").toBe(join(packageDir(), PROGRAM));

  const game = await createWorld(running, 'Fern Hollow');
  const worlds = join(running.userDataDir, 'worlds');
  const [id, ...others] = readdirSync(worlds);
  if (id === undefined || others.length > 0) throw new Error('not one world directory was made');
  const world = join(worlds, id);
  await expect
    .poll((): unknown => JSON.parse(readFileSync(join(world, 'state.json'), 'utf8')), {
      message: 'the shell admits its player and records it',
      timeout: JOIN_MS,
    })
    .toMatchObject({ lastPlayed: expect.any(Number), player: expect.any(String) });
  await expect(game.locator('canvas.mr-world-canvas'), 'the world is drawn').toBeVisible({
    timeout: JOIN_MS,
  });

  expect(
    processesHolding(join(world, 'data')).map(programOf),
    "the world's one host runs the copy's own binary",
  ).toEqual([join(packageDir(), HOST, 'spacetimedb-standalone')]);

  await quit(running, GONE_MS);
  await expect
    .poll(() => processesHolding(testRoot()), {
      message: 'no process of the package is left',
      timeout: GONE_MS,
    })
    .toEqual([]);
});
