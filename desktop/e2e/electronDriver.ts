// The Electron driver: Playwright's Electron support, over the DevTools protocol. It starts the
// built app (electron/dist) with the Electron binary of desktop/package.json.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, type Page } from '@playwright/test';
import type { ShellApp, ShellDriver, ShellWindow, WindowKind } from './driver';

const MAIN = fileURLToPath(new URL('../electron/dist/main.cjs', import.meta.url));
/** The stand-in for `steamworks.js`, loaded ahead of the app when a start names a control file. */
const STEAM_FAKE = fileURLToPath(new URL('./steamFake.cjs', import.meta.url));

const ORIGINS: Readonly<Record<WindowKind, string>> = {
  launcher: 'mr-shell://app',
  game: 'mr://app',
};

function shellWindow(page: Page): ShellWindow {
  return {
    evaluate: async <T>(expression: string): Promise<T> => {
      // The expression's own JSON, so a value the protocol cannot carry never reaches a check.
      const json = await page.evaluate(
        `(async () => JSON.stringify((await (${expression})) ?? null))()`,
      );
      return JSON.parse(json as string) as T;
    },
    press: async (key) => {
      try {
        await page.keyboard.press(key);
      } catch (error) {
        // A key that closes its window is pressed and never released: that is not a failure.
        if (!page.isClosed()) throw error;
      }
    },
    type: (text) => page.keyboard.type(text),
  };
}

function shellApp(app: ElectronApplication, downloadDirs: readonly string[]): ShellApp {
  let exited = false;
  const gone = new Promise<void>((resolve) => {
    app.once('close', () => {
      exited = true;
      resolve();
    });
  });
  const pages = (kind: WindowKind): Page[] =>
    app.windows().filter((page) => !page.isClosed() && page.url().startsWith(`${ORIGINS[kind]}/`));
  return {
    downloadDirs,
    window: async (kind, timeoutMs = 30_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const [page] = pages(kind);
        if (page !== undefined) {
          await page.waitForLoadState('load', { timeout: Math.max(1, deadline - Date.now()) });
          return shellWindow(page);
        }
        const left = deadline - Date.now();
        if (left <= 0) {
          const open = app.windows().map((p) => (p.isClosed() ? 'closed' : p.url()));
          throw new Error(
            `no ${kind} window within ${timeoutMs} ms; open pages: ${JSON.stringify(open)}`,
          );
        }
        // A window is known by its address, which it has only once it navigated.
        await Promise.race([
          app.waitForEvent('window', { timeout: left }).catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, Math.min(left, 100))),
        ]);
      }
    },
    count: async (kind) => pages(kind).length,
    externalOpens: () =>
      app.evaluate(() => (globalThis as { __mrE2eOpened?: string[] }).__mrE2eOpened ?? []),
    exited: (timeoutMs) =>
      Promise.race([
        gone,
        new Promise<void>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`the app had not exited after ${timeoutMs} ms`)),
            timeoutMs,
          ),
        ),
      ]),
    close: async () => {
      if (!exited) await app.close();
    },
  };
}

export function electronDriver(): ShellDriver {
  return {
    shell: 'electron',
    origins: ORIGINS,
    start: async (userDataDir, options) => {
      const steam = options?.steam;
      const app = await _electron.launch({
        args: [
          ...(steam === undefined ? [] : ['-r', STEAM_FAKE]),
          MAIN,
          `--user-data-dir=${userDataDir}`,
        ],
        ...(steam === undefined ? {} : { env: { ...process.env, MR_E2E_STEAM: steam } }),
      });
      // A directory of the run's own, so a download that got through would be seen and the
      // machine's real one is never read.
      const downloads = mkdtempSync(join(tmpdir(), 'mr-desktop-downloads-'));
      await app.evaluate(({ app: electron }, dir) => electron.setPath('downloads', dir), downloads);
      // The system browser's place: the app's own check has passed by the time this is called.
      await app.evaluate(({ shell }) => {
        const opened: string[] = [];
        (globalThis as { __mrE2eOpened?: string[] }).__mrE2eOpened = opened;
        shell.openExternal = async (url) => {
          opened.push(url);
        };
      });
      return shellApp(app, [downloads]);
    },
  };
}
