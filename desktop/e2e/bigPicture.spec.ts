import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, expect, type Page, test } from '@playwright/test';
import { shellDriver } from './driver';

// bigPicture.spec.ts: the size of the Electron app's windows by what Steam's environment says. The
// app is started with the variables Steam sets, and its main process is asked about its windows. The
// game page's address has no server: the page opens and never connects.

test.skip(shellDriver().shell !== 'electron', 'only the Electron app reads the environment');

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
const WINDOW_MS = 45_000;
const STEAM_NAMES = ['SteamTenfoot', 'SteamGamepadUI'];

/** Start the app with `steam` as the only one of Steam's screen variables. */
function start(
  userDataDir: string,
  steam: Readonly<Record<string, string>>,
): Promise<ElectronApplication> {
  const own = Object.entries(process.env).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && !STEAM_NAMES.includes(entry[0]),
  );
  return _electron.launch({
    args: [MAIN, `--user-data-dir=${userDataDir}`],
    env: { ...Object.fromEntries(own), ...steam },
  });
}

/** The page at `origin`, once its window holds it. */
async function pageAt(app: ElectronApplication, origin: string): Promise<Page> {
  const find = () => app.windows().find((page) => page.url().startsWith(`${origin}/`));
  await expect.poll(() => find() !== undefined, { timeout: WINDOW_MS }).toBe(true);
  const page = find();
  if (page === undefined) throw new Error(`the window at ${origin} closed as soon as it opened`);
  await page.waitForLoadState('load');
  return page;
}

/** Whether the window at `origin` is full screen, as the main process tells it. */
const fullScreen = (app: ElectronApplication, origin: string): Promise<boolean | undefined> =>
  app.evaluate(
    ({ BrowserWindow }, at) =>
      BrowserWindow.getAllWindows()
        .find((win) => win.webContents.getURL().startsWith(`${at}/`))
        ?.isFullScreen(),
    origin,
  );

for (const { name, steam, full } of [
  { name: 'from Big Picture mode are full screen', steam: { SteamTenfoot: '1' }, full: true },
  { name: 'from a desktop are windows', steam: {}, full: false },
]) {
  test(`the launcher and the game of a start ${name}`, async () => {
    test.setTimeout(120_000);
    const userDataDir = mkdtempSync(join(tmpdir(), 'mr-desktop-e2e-'));
    const app = await start(userDataDir, steam);
    try {
      const launcher = await pageAt(app, 'mr-shell://app');
      await expect.poll(() => fullScreen(app, 'mr-shell://app')).toBe(full);
      await launcher.locator('input[data-field="uri"]').fill('ws://127.0.0.1:9');
      await launcher.locator('input[data-field="db"]').fill('nowhere');
      // The press may close the launcher before its release.
      await launcher.keyboard.press('Enter').catch(() => undefined);
      await pageAt(app, 'mr://app');
      await expect.poll(() => fullScreen(app, 'mr://app')).toBe(full);
    } finally {
      await app.close();
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
