// The Electron app's main process: the windows, the two scheme handlers, the IPC handlers, the
// Steamworks binding and the world this shell hosts itself. It decides nothing about an address,
// a path, a link or a save: those are `shell-core`'s rules (./core) and the launcher's world
// entry. What reaches a bundled host is the host gate's to decide (./hostGate).

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import { answerRequest, type SchemeSite } from './appProtocol';
import { openExternalHandler, openWorldHandler, saveFileHandler, senderIs } from './bridgeHandlers';
import { listBundleFiles } from './bundleFiles';
import { OPEN_EXTERNAL_CHANNEL, OPEN_WORLD_CHANNEL, SAVE_FILE_CHANNEL } from './channels';
import { content_security_policy, game_scheme, launcher_policy, launcher_scheme } from './core';
import { localDocument, nodeHostDeps, type OpeningWorld, openWorld, worldUri } from './host';
import { APP_HOST } from './origin';
import { initSteam, type SteamBinding } from './steam';
import { chromiumSwitches } from './switches';
import { gameWindowOptions, hardenContents, hardenSession, launcherWindowOptions } from './windows';

const GAME = game_scheme();
const LAUNCHER = launcher_scheme();

// The bundles sit at fixed places beside the built app; no environment variable names one.
const LAUNCHER_DIR = join(__dirname, '..', '..', 'launcher', 'dist');
const CLIENT_DIR = join(__dirname, '..', '..', '..', 'client', 'dist');
/** The bundled host, at its fixed place beside the built app. */
const HOST_BINARY = join(
  __dirname,
  'host',
  process.platform === 'win32' ? 'spacetimedb-standalone.exe' : 'spacetimedb-standalone',
);
/** The switch naming the directory of a world to host and open at the start. */
const WORLD_SWITCH = 'mr-world';
/** How long a world may take to open before the opening is ended and the player told. */
const OPEN_LIMIT_MS = 60_000;
/** How long a quit waits for the hosted world's host to stop. A host that outlives it keeps its
 *  record, and the next start stops it. */
const QUIT_STOP_MS = 12_000;

/** The open world: its document and its policy, fixed for its window's life. */
interface World {
  readonly documentJson: string;
  readonly policy: string;
}

let world: World | undefined;
let launcherWindow: BrowserWindow | undefined;
let gameWindow: BrowserWindow | undefined;
/** The world this shell hosts, from the start of its opening until its host has stopped. */
let hosted: OpeningWorld | undefined;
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

function openGame(opened: World): BrowserWindow {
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
  return win;
}

/** Tell the player `what` happened to a world and `why`, over the launcher. The line on stderr is
 *  the same words for whoever started the app from a terminal. */
function tellPlayer(what: string, why: string): void {
  console.error(`${what}: ${why}`);
  openLauncher();
  if (launcherWindow === undefined) return;
  dialog
    .showMessageBox(launcherWindow, {
      type: 'error',
      message: what.charAt(0).toUpperCase() + what.slice(1),
      detail: why,
    })
    .catch(() => undefined);
}

/** Host the world in `dir` and open its page once its host answers through the gate. The host
 *  lives as long as the page's window: closing either one ends the other. */
function openHosted(dir: string): void {
  const opening = openWorld(dir, HOST_BINARY, `${GAME}://${APP_HOST}`, nodeHostDeps());
  hosted = opening;
  let win: BrowserWindow | undefined;
  // An opening that never finishes would leave the app running with no window.
  let late = false;
  const limit = setTimeout(() => {
    late = true;
    void opening.close();
  }, OPEN_LIMIT_MS);
  void opening.ended.then(() => {
    if (hosted === opening) hosted = undefined;
    if (win === undefined || win.isDestroyed()) return;
    // The host stopped under its open page, which now has nothing to reach. Destroyed, not
    // closed: a page still loading must not go on to close the launcher that says why.
    win.destroy();
    if (!quitting) tellPlayer('this world has closed', 'its host stopped; open the world again');
  });
  opening.opened
    .then((opened) => {
      clearTimeout(limit);
      const documentJson = localDocument(opened);
      // The page refuses a document its own rules do not take; refused here, the player is told
      // why instead of meeting a page that cannot connect.
      resolveConnectionConfig(JSON.parse(documentJson), false);
      win = openGame({ documentJson, policy: content_security_policy(worldUri(opened)) });
      win.on('closed', () => void opening.close());
    })
    .catch((error: unknown) => {
      clearTimeout(limit);
      void opening.close();
      // A quit during the opening ends it; nobody is waiting to be told.
      if (quitting) return;
      const why = late
        ? `it did not open within ${OPEN_LIMIT_MS / 1000} seconds`
        : error instanceof Error
          ? error.message
          : String(error);
      tellPlayer('this world could not be opened', why);
    });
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

  let stoppingHost = false;
  app.on('before-quit', (event) => {
    quitting = true;
    if (hosted === undefined) return;
    // The host stops before the app goes: the quit is held, and asked again once it has.
    event.preventDefault();
    if (stoppingHost) return;
    stoppingHost = true;
    const limit = new Promise<void>((done) => {
      setTimeout(done, QUIT_STOP_MS);
    });
    void Promise.race([hosted.close(), limit]).then(() => {
      hosted = undefined;
      app.quit();
    });
  });
  // A closed game window has opened the launcher from its own `closed` handler by now, so no
  // window left means the player closed the launcher with no world open.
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
  const openPrivateWorld = openWorldHandler({
    busy: () => world !== undefined || gameWindow !== undefined || hosted !== undefined,
    open: openGame,
  });
  const fromGame = (event: IpcMainInvokeEvent): boolean => senderIs(event, gameWindow, GAME);
  ipcMain.handle(OPEN_EXTERNAL_CHANNEL, (event, url: unknown) =>
    openExternal(fromGame(event), url),
  );
  ipcMain.handle(SAVE_FILE_CHANNEL, (event, file: unknown) => saveFile(fromGame(event), file));
  ipcMain.handle(OPEN_WORLD_CHANNEL, (event, value: unknown) =>
    openPrivateWorld(senderIs(event, launcherWindow, LAUNCHER), value),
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
      // No page has text to spell-check, and a session that has a language to check asks a
      // server of Google's for its dictionary at every start: a name lookup off the machine.
      session.defaultSession.setSpellCheckerLanguages([]);
      const worldDir = app.commandLine.getSwitchValue(WORLD_SWITCH);
      if (worldDir === '') openLauncher();
      else openHosted(resolve(worldDir));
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
