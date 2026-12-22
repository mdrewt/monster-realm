// The Electron app's main process: the windows, the two scheme handlers, the IPC handlers and
// the Steamworks binding. It decides nothing about an address, a path, a link or a save: those
// are `shell-core`'s rules (./core) and the launcher's world entry.

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  protocol,
  session,
  shell,
} from 'electron';
import { answerRequest, type SchemeSite } from './appProtocol';
import { openExternalHandler, openWorldHandler, saveFileHandler, senderIs } from './bridgeHandlers';
import { listBundleFiles } from './bundleFiles';
import { OPEN_EXTERNAL_CHANNEL, OPEN_WORLD_CHANNEL, SAVE_FILE_CHANNEL } from './channels';
import { game_scheme, launcher_policy, launcher_scheme } from './core';
import { APP_HOST } from './origin';
import { initSteam, type SteamBinding } from './steam';
import { chromiumSwitches } from './switches';
import { gameWindowOptions, hardenContents, hardenSession, launcherWindowOptions } from './windows';

const GAME = game_scheme();
const LAUNCHER = launcher_scheme();

// The bundles sit at fixed places beside the built app; no environment variable names one.
const LAUNCHER_DIR = join(__dirname, '..', '..', 'launcher', 'dist');
const CLIENT_DIR = join(__dirname, '..', '..', '..', 'client', 'dist');

/** The open world: its document and its policy, fixed for its window's life. */
interface World {
  readonly documentJson: string;
  readonly policy: string;
}

let world: World | undefined;
let launcherWindow: BrowserWindow | undefined;
let gameWindow: BrowserWindow | undefined;
let quitting = false;
/** The scheme of the window being constructed, for the hardening its contents get at creation. */
let creating: string | undefined;

/** A hardened window on `scheme`: its contents are refused every foreign navigation from the
 *  moment they exist. */
function createWindow(
  scheme: string,
  options: ReturnType<typeof gameWindowOptions>,
): BrowserWindow {
  creating = scheme;
  try {
    return new BrowserWindow(options);
  } finally {
    creating = undefined;
  }
}

function readAppId(): string | undefined {
  try {
    return readFileSync(join(__dirname, '..', 'steam_appid.txt'), 'utf8');
  } catch {
    return undefined;
  }
}

/** Serve `scheme` from `dir`: the answer is `answerRequest`'s, and the file read is a name of
 *  the bundle's own list. */
function serve(scheme: string, dir: string, site: () => SchemeSite): void {
  protocol.handle(scheme, async (request) => {
    const answer = answerRequest(request.method, request.url, site());
    if (answer.status === 200) {
      try {
        const body = await readFile(join(dir, answer.file));
        return new Response(body, { status: 200, headers: answer.headers });
      } catch {
        // The bundle changed under the running app: answer as for a name it never held.
      }
    }
    const { 'Content-Type': _type, ...headers } = answer.headers;
    return new Response('not found', { status: 404, headers });
  });
}

/** A failed load leaves its window blank; the window's own `closed` handler decides what follows. */
function load(win: BrowserWindow, scheme: string): void {
  win.loadURL(`${scheme}://${APP_HOST}/`).catch((error: unknown) => {
    console.error(`the ${scheme} page did not load: ${String(error)}`);
  });
}

/** Show the launcher: the one already open, or a new one. */
function openLauncher(): void {
  if (launcherWindow !== undefined) {
    launcherWindow.focus();
    return;
  }
  const win = createWindow(LAUNCHER, launcherWindowOptions(join(__dirname, 'launcherPreload.cjs')));
  launcherWindow = win;
  win.on('closed', () => {
    if (launcherWindow === win) launcherWindow = undefined;
  });
  load(win, LAUNCHER);
}

function openGame(opened: World): void {
  const preload = join(__dirname, 'gamePreload.cjs');
  const win = createWindow(GAME, gameWindowOptions(preload, opened.documentJson));
  gameWindow = win;
  world = opened;
  win.on('closed', () => {
    if (gameWindow === win) {
      gameWindow = undefined;
      world = undefined;
    }
    if (!quitting) openLauncher();
  });
  // A page whose process died cannot be played or closed from inside: close its window.
  win.webContents.on('render-process-gone', () => win.destroy());
  // Play needs no launcher: it goes once the game page has loaded, after the launcher page has
  // kept the address it opened.
  const closeLauncher = (): void => launcherWindow?.close();
  win.webContents.once('did-finish-load', closeLauncher);
  win.webContents.once('did-fail-load', closeLauncher);
  load(win, GAME);
}

function main(): void {
  for (const [name, value] of chromiumSwitches(process.platform)) {
    if (value === undefined) app.commandLine.appendSwitch(name);
    else app.commandLine.appendSwitch(name, value);
  }
  // Steam before any window: the overlay hooks the process that presents the frames.
  initSteam({
    appIdText: readAppId(),
    load: () => require('steamworks.js') as SteamBinding,
  });

  // Standard and secure, so each scheme is an origin with storage that persists.
  const privileges = { standard: true, secure: true, supportFetchAPI: true, stream: true };
  protocol.registerSchemesAsPrivileged([
    { scheme: GAME, privileges },
    { scheme: LAUNCHER, privileges },
  ]);

  app.on('before-quit', () => {
    quitting = true;
  });
  // A closed game window opens the launcher from its `closed` handler, which runs before this:
  // no window left here means the player closed the launcher with no world open.
  app.on('window-all-closed', () => {
    if (launcherWindow === undefined && gameWindow === undefined) app.quit();
  });
  app.on('web-contents-created', (_event, contents) => {
    // Hardened before its first navigation. A contents no window of ours asked for has no
    // scheme, so every navigation of it is refused.
    hardenContents(contents, creating ?? '');
  });

  const openExternal = openExternalHandler({
    open: (url) => {
      shell.openExternal(url).catch(() => undefined);
    },
    now: () => Date.now(),
  });
  const saveFile = saveFileHandler({
    pickPath: async (suggestedName) => {
      if (gameWindow === undefined) return undefined;
      const picked = await dialog.showSaveDialog(gameWindow, {
        defaultPath: suggestedName,
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      return picked.canceled || picked.filePath === '' ? undefined : picked.filePath;
    },
    write: (path, text) => writeFile(path, text, 'utf8'),
  });
  const openWorld = openWorldHandler({
    busy: () => world !== undefined || gameWindow !== undefined,
    open: openGame,
  });
  const fromGame = (event: IpcMainInvokeEvent): boolean => senderIs(event, gameWindow, GAME);
  ipcMain.handle(OPEN_EXTERNAL_CHANNEL, (event, url: unknown) =>
    openExternal(fromGame(event), url),
  );
  ipcMain.handle(SAVE_FILE_CHANNEL, (event, file: unknown) => saveFile(fromGame(event), file));
  ipcMain.handle(OPEN_WORLD_CHANNEL, (event, value: unknown) =>
    openWorld(senderIs(event, launcherWindow, LAUNCHER), value),
  );

  app
    .whenReady()
    .then(() => {
      Menu.setApplicationMenu(null);
      // Node loads its fetch classes at their first use, and that load can fail when it is a
      // scheme request arriving during start-up (the page then fails with ERR_UNEXPECTED). Used
      // here, the load is done before any request.
      new Response(null);
      const launcherFiles = listBundleFiles(LAUNCHER_DIR);
      const clientFiles = listBundleFiles(CLIENT_DIR);
      serve(LAUNCHER, LAUNCHER_DIR, () => ({
        scheme: LAUNCHER,
        files: launcherFiles,
        policy: launcher_policy(),
      }));
      serve(GAME, CLIENT_DIR, () => ({ scheme: GAME, files: clientFiles, policy: world?.policy }));
      hardenSession(session.defaultSession);
      openLauncher();
    })
    .catch((error: unknown) => {
      // A start that cannot serve its bundles ends, with its reason, and frees the instance lock.
      console.error(error);
      dialog.showErrorBox('Monster Realm could not start', String(error));
      app.exit(1);
    });
}

// One instance per user-data directory: a second start would share the first one's storage.
if (app.requestSingleInstanceLock()) main();
else app.quit();
