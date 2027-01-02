// The Electron app's main process: the windows, the two scheme handlers, the IPC handlers, the
// Steamworks binding and the worlds this shell hosts itself. It decides nothing about an address,
// a path, a link or a save: those are `shell-core`'s rules (./core) and the launcher's world
// entry. What reaches a bundled host is the host gate's to decide (./hostGate); what a world's
// directory holds and how its data moves to a new module is ./worlds. A world joined by an invite
// that pins its server's certificate runs in that pin's own session (./tlsPin), after a knock at
// its door (./worldDoor). A listed world is opened to friends and closed again by ./openToFriends;
// here are only the windows and the calls that say when. The official server a build names is
// opened from the launcher with no address from a page, and its player is signed in through
// Steam here (./steamTicket): the page is handed the account token and never the Steam ticket.
// In a build that names an account service for worlds, the same sign-in gets the page of any
// other world that world's one-use ticket, under the name this process authenticated the world
// by: the page is handed the ticket and never the token.

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  ipcMain,
  Menu,
  protocol,
  type Session,
  screen,
  session,
  shell,
} from 'electron';
import { reconnectKey } from '../../../client/src/net/authToken';
import { resolveConnectionConfig } from '../../../client/src/net/connectionConfig';
import { answerRequest, type SchemeSite } from './appProtocol';
import {
  accountTokenHandler,
  type DoorOutcome,
  namingReady,
  type OpenedAddress,
  officialHandlers,
  openExternalHandler,
  openWorldHandler,
  saveFileHandler,
  senderIs,
  worldsHandlers,
  worldTicketHandler,
} from './bridgeHandlers';
import { listBundleFiles } from './bundleFiles';
import {
  ACCOUNT_TOKEN_CHANNEL,
  FRIENDS_CLOSE_CHANNEL,
  FRIENDS_COPY_CHANNEL,
  FRIENDS_HOSTED_CHANNEL,
  FRIENDS_OPEN_CHANNEL,
  FRIENDS_SHOW_GAME_CHANNEL,
  FRIENDS_STATUS_CHANNEL,
  LAUNCHER_KEYBOARD_CHANNEL,
  OFFICIAL_OFFERED_CHANNEL,
  OFFICIAL_OPEN_CHANNEL,
  OPEN_EXTERNAL_CHANNEL,
  OPEN_WORLD_CHANNEL,
  OVERLAY_CHANNEL,
  PLAYER_SETTINGS_CHANNEL,
  SAVE_FILE_CHANNEL,
  SHOW_KEYBOARD_CHANNEL,
  WORLD_TICKET_CHANNEL,
  WORLDS_CREATE_CHANNEL,
  WORLDS_LIST_CHANNEL,
  WORLDS_OPEN_CHANNEL,
  WORLDS_REMOVE_CHANNEL,
  WORLDS_TELEMETRY_CHANNEL,
} from './channels';
import {
  content_security_policy,
  game_scheme,
  launcher_policy,
  launcher_scheme,
  official_document,
  passwordHasher,
} from './core';
import {
  hostedAddress,
  messageOf,
  nodeHostDeps,
  type OpeningWorld,
  type OpenSteps,
  openWorld,
  parseWorld,
  takeWorld,
  textOf,
  writeWholeSync,
} from './host';
import { type Endpoint, gameOrigin, type HostGate, startGate } from './hostGate';
import {
  createFriends,
  type Friends,
  friendsSettings,
  lanAddresses,
  openRefusal,
} from './openToFriends';
import { APP_HOST } from './origin';
import { createOverlaySignal } from './overlaySignal';
import { isTokenShaped, nodeConnect, openOwnerSession } from './publish';
import { createPlayerSettings } from './settings';
import { initSteam, type SteamBinding, type SteamClient, steamTickets } from './steam';
import { showKeyboardHandler } from './steamKeyboard';
import {
  type AccountSession,
  boundedFetch,
  createAccountSession,
  exchangeTicket,
  keepSignedIn,
  requestWorldTicket,
} from './steamTicket';
import { chromiumSwitches } from './switches';
import {
  PIN_REFUSED,
  pinCheck,
  pinnedPost,
  pinPartition,
  pinSession,
  toPinnedServer,
} from './tlsPin';
import {
  bringForward,
  fromBigPicture,
  gameWindowOptions,
  hardenContents,
  hardenSession,
  launcherWindowOptions,
  onScreen,
} from './windows';
import { ensureWorldCert, nameByCertificate, withWorldCert } from './worldCert';
import { knock } from './worldDoor';
import {
  admitPlayer,
  assertBuildHosts,
  chromiumRefusesPort,
  createWorldDirectory,
  embeddedModule,
  LISTED_OPEN_LIMIT_MS,
  listWorlds,
  newerRefusal,
  nodeCreateDeps,
  nodeTokenDeps,
  nodeWorldFiles,
  type PrepareDeps,
  recordTelemetry,
  removeWorld,
  stateOf,
  touchPlayed,
  type WorldPaths,
  worldSteps,
} from './worlds';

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
/** The module this build embeds, at its fixed place beside the built app. */
const MODULE_DIR = join(__dirname, 'module');
/** The switch naming the directory of a world to host and open at the start. */
const WORLD_SWITCH = 'mr-world';
/** How long a world may take to open before the opening is ended and the player told. */
const OPEN_LIMIT_MS = 60_000;
/** How often, and for how long, a world's page is asked for the token it plays with. */
const ADMIT_POLL_MS = 500;
const ADMIT_LIMIT_MS = 60_000;
/** The isolated world of the game page the token is read in: the page's own scripts cannot
 *  reach into it. */
const ADMIT_WORLD_ID = 1_000;
/** Script for the game page of a world whose database is `db`: the stored strings shaped like a
 *  token, 16 at most, kept under a key that holds that name. Every world's page has the one
 *  origin and so the one storage, where a deleted world's token stays, and the page keeps a token
 *  under its database's name. Which string is the player's token is decided by its signature
 *  (./worlds `admitPlayer`), so no storage key of the client's is named here. */
const storedTokens = (db: string): string => `(() => {
  const found = [];
  try {
    for (let i = 0; i < localStorage.length && found.length < 16; i += 1) {
      const key = localStorage.key(i) ?? '';
      const value = key.includes(${JSON.stringify(db)}) ? localStorage.getItem(key) : null;
      if (
        typeof value === 'string' &&
        value.length <= 4096 &&
        /^[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+$/.test(value)
      ) {
        found.push(value);
      }
    }
  } catch {}
  return found;
})()`;
/** How long a pinned server has to answer the question of whether its certificate is the pinned
 *  one. */
const PIN_CHECK_MS = 10_000;
/** How long the door of a friend's world has to answer a knock, and the largest answer read. */
const DOOR_LIMITS = { timeoutMs: 10_000, maxBytes: 4096 };
/** How long the hidden window of a knock may live: its page load, two requests at the door and
 *  what it reads and writes of the page's storage. */
const GAME_STORAGE_LIMIT_MS = 30_000;
/** How long a quit waits for the hosted world's host to stop. A host that outlives it keeps its
 *  record, and the next start stops it. */
const QUIT_STOP_MS = 12_000;
/** How long that quit waits for the world's page to go by itself. */
const QUIT_PAGE_MS = 1_000;
/** How long a ticket for a world this shell hosts waits for that world to be told its name. */
const NAMING_LIMIT_MS = 10_000;

/** The telemetry endpoint this build names, the one its client bundle posts to
 *  (`VITE_MR_OTLP_ENDPOINT`, which ../build.mjs checks and writes in); `''`: it names none. */
declare const __MR_OTLP_ENDPOINT__: string;
const OTLP_ENDPOINT = __MR_OTLP_ENDPOINT__;

/** The official server this build names and the account service that signs its players in
 *  (../build.mjs checks them and writes them in); `null`: it names none. No page supplies any
 *  part of it. */
declare const __MR_OFFICIAL__: {
  readonly uri: string;
  readonly db: string;
  readonly issuer: string;
  readonly clientId: string;
} | null;
const OFFICIAL = __MR_OFFICIAL__;

/** The account service this build names for worlds, where a world's one-use ticket for the
 *  player is asked (../build.mjs checks it and writes it in); `null`: it names none, and no
 *  window's page is offered a ticket. With an official server named too it is that server's own
 *  account service. No page supplies any part of it. */
declare const __MR_WORLDS__: { readonly issuer: string; readonly clientId: string } | null;
const WORLDS = __MR_WORLDS__;

/** The open world: its document, its policy and its pin, fixed for its window's life. */
let world: OpenedAddress | undefined;
/** The telling of its name to the world this shell hosts in the open window, settled or not. */
let naming: { readonly world: OpenedAddress; readonly settled: Promise<void> } | undefined;
/** The client bundle's files, listed once the app is ready. */
let clientFiles: readonly string[] = [];
/** The session of each pin a window has been opened with, prepared once for the process. */
const pinnedSessions = new Map<string, Session>();
let launcherWindow: BrowserWindow | undefined;
let gameWindow: BrowserWindow | undefined;
/** The world this shell hosts, from the start of its opening until its host has stopped. */
let hosted: OpeningWorld | undefined;
/** The listed world being played, and its opening to friends. */
let playing:
  | {
      readonly id: string;
      readonly name: string;
      readonly friends: Friends;
    }
  | undefined;
/** The worker that hashes world passwords, started at the first one. */
const hasher = passwordHasher();
/** Whether Steam's overlay is open, for every window: Steam's callback reports to it. */
const overlay = createOverlaySignal();
const settingsPath = (): string => join(app.getPath('userData'), 'player-settings.json');
/** The player's settings every game page is given, whatever session it runs in. */
const playerSettings = createPlayerSettings({
  read: () => textOf(settingsPath()),
  write: (text) => writeWholeSync(settingsPath(), text),
  forget: () => rmSync(settingsPath(), { force: true }),
  log: (line) => console.error(line),
});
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

/** Join `win` to the overlay's signal in the turn its options were made, which hold the state of
 *  this moment: every report after it reaches the window's page as a message, a load of the page
 *  is told a state its arguments do not hold, and nothing is told once the window has closed. */
function joinOverlay(win: BrowserWindow): void {
  const seat = overlay.join((open) => win.webContents.send(OVERLAY_CHANNEL, open));
  win.webContents.on('did-finish-load', seat.loaded);
  win.on('closed', seat.leave);
}

/** The `devicePixelRatio` of the page in `win`: its display's scale times its zoom. No window has
 *  none. */
function pageScale(win: BrowserWindow | undefined): number {
  if (win === undefined) return Number.NaN;
  return screen.getDisplayMatching(win.getBounds()).scaleFactor * win.webContents.getZoomFactor();
}

function readAppId(): string | undefined {
  try {
    return readFileSync(join(__dirname, '..', 'steam_appid.txt'), 'utf8');
  } catch {
    return undefined;
  }
}

/** Serve `scheme` from `dir` in the session `schemes` belongs to: the answer is
 *  `answerRequest`'s, and the file read is a name of the bundle's own list. */
function serve(
  schemes: Pick<typeof protocol, 'handle'>,
  scheme: string,
  dir: string,
  site: () => SchemeSite,
): void {
  schemes.handle(scheme, async (request) => {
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
  const win = createWindow(
    LAUNCHER,
    onScreen(
      launcherWindowOptions(join(__dirname, 'launcherPreload.cjs'), overlay.open()),
      process.env,
    ),
  );
  joinOverlay(win);
  launcherWindow = win;
  // The launcher that stays beside a world is its friends window: without it nobody could close
  // the world to friends again, so the world closes to them with it.
  const closeToFriends = (): void => void playing?.friends.close();
  win.on('closed', () => {
    if (launcherWindow === win) launcherWindow = undefined;
    closeToFriends();
  });
  win.webContents.on('render-process-gone', () => {
    closeToFriends();
    // Full screen, a dead launcher in front would hide the game for good.
    if (!quitting && fromBigPicture(process.env)) bringForward(gameWindow);
  });
  load(win, LAUNCHER);
}

/** The game page's site in every session that serves it. */
const gameSite = (): SchemeSite => ({ scheme: GAME, files: clientFiles, policy: world?.policy });

/** The session a world pinned to `pin` runs in. A session keeps its verdict on a certificate for
 *  as long as it lives, whatever is asked of it later, so each pin has a session to itself, set
 *  up once: it takes the pinned certificate and no other, and is otherwise the default session
 *  again (the same refusals, the same game page). */
function pinnedSession(pin: string): Session {
  const ready = pinnedSessions.get(pin);
  if (ready !== undefined) return ready;
  const pinned = session.fromPartition(pinPartition(pin));
  pinSession(pinned, pin);
  hardenSession(pinned);
  pinned.setSpellCheckerLanguages([]);
  serve(pinned.protocol, GAME, CLIENT_DIR, gameSite);
  // A page is told nothing of why its connection failed. A failure of the certificate is the
  // pin's refusal; a socket that failed without a reason is asked about.
  let checking = false;
  pinned.webRequest.onErrorOccurred(({ url, error }) => {
    const win = gameWindow;
    if (win === undefined || win.isDestroyed() || win.webContents.session !== pinned) return;
    if (world === undefined || !toPinnedServer(url, world.uri)) return;
    if (error.includes('ERR_CERT_')) refusePin(win);
    else if (url.startsWith('wss:') && !checking) {
      checking = true;
      void checkPin(win, pinned, url).finally(() => {
        checking = false;
      });
    }
  });
  pinnedSessions.set(pin, pinned);
  return pinned;
}

/** Close `win`, whose server showed a certificate that is not the pinned one, and say so. */
function refusePin(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  // Destroyed, not closed: a page still loading must not go on to close the launcher that says why.
  win.destroy();
  if (!quitting) tellPlayer('this world could not be joined', PIN_REFUSED);
}

/** Ask the server at `uri` through `pinned` whether its certificate is the pinned one, and close
 *  `win` when it is not. A server that is away is the page's to report. */
async function checkPin(win: BrowserWindow, pinned: Session, uri: string): Promise<void> {
  const fetch = (url: string, init: RequestInit): Promise<unknown> => pinned.fetch(url, init);
  if ((await pinCheck(fetch, uri, PIN_CHECK_MS)) === 'refused') refusePin(win);
}

/** Open the game window on `opened`. The launcher goes once the page has loaded, unless
 *  `keepLauncher`: a world started for friends keeps it as its friends window. */
function openGame(opened: OpenedAddress, keepLauncher = false): BrowserWindow {
  const preload = join(__dirname, 'gamePreload.cjs');
  const pinned = opened.pin === undefined ? undefined : pinnedSession(opened.pin);
  const win = createWindow(
    GAME,
    onScreen(
      gameWindowOptions(
        preload,
        opened.documentJson,
        opened.pin === undefined ? undefined : pinPartition(opened.pin),
        overlay.open(),
        playerSettings.kept(),
      ),
      process.env,
    ),
  );
  joinOverlay(win);
  gameWindow = win;
  world = opened;
  if (pinned !== undefined) void checkPin(win, pinned, opened.uri);
  win.on('closed', () => {
    if (gameWindow === win) {
      gameWindow = undefined;
      world = undefined;
      naming = undefined;
    }
    playerSettings.retry();
    if (!quitting) openLauncher();
  });
  // A page whose process died cannot be played or closed from inside: close its window.
  win.webContents.on('render-process-gone', () => win.destroy());
  // Play needs no launcher: it goes once the game page has loaded, after the launcher page has
  // kept the address it opened.
  const closeLauncher = (): void => {
    // Forgotten before it closes: a refusal that comes while it closes opens a launcher to say so.
    const going = launcherWindow;
    launcherWindow = undefined;
    going?.close();
  };
  if (!keepLauncher) {
    win.webContents.once('did-finish-load', closeLauncher);
    win.webContents.once('did-fail-load', closeLauncher);
  }
  load(win, GAME);
  return win;
}

/** What the official server's game window is opened on, or `undefined` in a build that names
 *  none. The policy names the build's telemetry endpoint when it has one: the official server is
 *  the one target whose page sends telemetry without being asked. Throws the reason for an
 *  address the shell's rules or the page's own refuse. */
function officialAddress(): OpenedAddress | undefined {
  if (OFFICIAL === null) return undefined;
  const { uri, db } = OFFICIAL;
  const documentJson = official_document(uri, db);
  resolveConnectionConfig(JSON.parse(documentJson), false);
  return {
    documentJson,
    policy:
      OTLP_ENDPOINT === ''
        ? content_security_policy(uri)
        : content_security_policy(uri, OTLP_ENDPOINT),
    uri,
    official: true,
  };
}

/** The session that signs the player in through Steam at the account service this build names,
 *  for the official server and for worlds alike, or `undefined` in a build that names none.
 *  `steam` is the client of the app's start, if Steam was running then. A Steam that was started
 *  after the app is connected to at the next sign-in, without the overlay's drawing, which only a
 *  start can hook. Every such connection registers for the overlay's state again: the one before
 *  it reports nothing from then on. */
function accountSession(
  steam: SteamClient | undefined,
  loadSteam: () => SteamBinding,
): AccountSession | undefined {
  const service = OFFICIAL ?? WORLDS;
  if (service === null) return undefined;
  const { issuer, clientId } = service;
  return createAccountSession({
    steamTicket: steamTickets({
      client: steam,
      connect: () =>
        initSteam({
          appIdText: readAppId(),
          load: loadSteam,
          overlay: false,
          onOverlay: overlay.report,
        }),
    }),
    exchange: (ticketHex) =>
      exchangeTicket(
        { issuer, clientId, fetch: boundedFetch((url, init) => fetch(url, init)) },
        ticketHex,
      ),
    now: () => Date.now(),
    log: (line) => console.error(line),
  });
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

interface HostedOptions {
  readonly limitMs: number;
  /** Whether the world's player turned telemetry on, asked once when its page is opened. Without
   *  it the world sends none. */
  readonly telemetry?: () => boolean;
  readonly steps?: OpenSteps;
  /** Called with the world's window once it exists. */
  readonly opened?: (win: BrowserWindow) => void;
  /** Called with the gate in front of the world's host once it listens. */
  readonly gate?: (gate: HostGate) => void;
  /** Leave the launcher open beside the world's window. */
  readonly keepLauncher?: boolean;
  /** The fingerprint of the world's certificate, asked once when its page is opened. Without it
   *  the world has no name a ticket could be asked under. */
  readonly certificate?: () => string | undefined;
}

/** Host the world in `dir` and open its page once its host answers through the gate. The host
 *  lives as long as the page's window: closing either one ends the other. Resolves once the
 *  window exists; rejects with the reason for the player once the opening has ended and nothing
 *  of it is left running. */
function openHosted(dir: string, options: HostedOptions): Promise<void> {
  const origin = gameOrigin();
  const deps = {
    ...nodeHostDeps(),
    startGate: async (given: Parameters<typeof startGate>[0]) => {
      const gate = await startGate(given);
      options.gate?.(gate);
      return gate;
    },
  };
  const opening = openWorld(dir, HOST_BINARY, origin, deps, options.steps);
  hosted = opening;
  let win: BrowserWindow | undefined;
  // An opening that never finishes would leave the app running with no window.
  let late = false;
  const limit = setTimeout(() => {
    late = true;
    void opening.close();
  }, options.limitMs);
  void opening.ended.then(() => {
    if (hosted === opening) hosted = undefined;
    // A quit closes the window itself, so that its page still hands over the player's settings.
    if (quitting || win === undefined || win.isDestroyed()) return;
    // The host stopped under its open page, which now has nothing to reach. Destroyed, not
    // closed: a page still loading must not go on to close the launcher that says why.
    win.destroy();
    tellPlayer('this world has closed', 'its host stopped; open the world again');
  });
  return opening.opened
    .then((opened) => {
      clearTimeout(limit);
      const certificate = options.certificate?.();
      const address: OpenedAddress = {
        ...hostedAddress(opened, options.telemetry?.() ?? false, OTLP_ENDPOINT),
        ...(certificate === undefined ? {} : { certificate }),
      };
      // The page refuses a document its own rules do not take; refused here, the player is told
      // why instead of meeting a page that cannot connect.
      resolveConnectionConfig(JSON.parse(address.documentJson), false);
      const page = openGame(address, options.keepLauncher);
      win = page;
      page.on('closed', () => void opening.close());
      options.opened?.(page);
    })
    .catch(async (error: unknown) => {
      clearTimeout(limit);
      // Heard only once the host has stopped, so the player can open a world again at once.
      await opening.close();
      throw new Error(
        late ? `it did not open within ${options.limitMs / 1000} seconds` : messageOf(error),
      );
    });
}

/** Open the world a switch named at the start, as the directory holds it: no module is
 *  published and no data moved. A world of the list is opened from the list alone, where the
 *  steps that keep its data and its module together run. */
function openNamed(dir: string): void {
  const refused = (why: string): void => {
    // A quit during the opening ends it; nobody is waiting to be told.
    if (!quitting) tellPlayer('this world could not be opened', why);
  };
  // One of the list's worlds by what it holds or by where it is: a world whose removal was cut
  // short has lost its `state.json` and must open for nobody.
  let listed = existsSync(join(dir, 'state.json'));
  try {
    listed ||= dirname(realpathSync(dir)) === realpathSync(worldPaths().worlds);
  } catch {
    // No such directory, or no world has been made yet: not one of the list's.
  }
  if (listed) {
    refused("it is one of this app's own worlds; open it from the world list");
    return;
  }
  let port: number | undefined;
  try {
    port = parseWorld(readFileSync(join(dir, 'world.json'), 'utf8')).port;
  } catch {
    // The opening says what is wrong with the file.
  }
  if (port !== undefined && chromiumRefusesPort(port)) {
    refused(`its port ${port} is one no page is allowed to reach; give the world another port`);
    return;
  }
  openHosted(dir, { limitMs: OPEN_LIMIT_MS }).catch((error: unknown) => refused(messageOf(error)));
}

function worldPaths(): WorldPaths {
  const root = app.getPath('userData');
  return { worlds: join(root, 'worlds'), backups: join(root, 'world-backups') };
}

function prepareDeps(): PrepareDeps {
  return {
    files: nodeWorldFiles(),
    tokens: nodeTokenDeps(),
    module: () => embeddedModule(MODULE_DIR),
    nowMs: () => Date.now(),
    session: (host, publicKeyPem) =>
      openOwnerSession(nodeConnect(), host, publicKeyPem, () => Date.now()),
  };
}

/** Admit the player of the listed world `id` once its page holds the token it plays with: the
 *  page is asked until `admitPlayer` finds that token, the window closes or the limit passes.
 *  Nothing is asked before `after` settles: the admission and what `after` stands for each
 *  rewrite the world's `state.json`, one at a time. Resolves once the player is admitted or
 *  nothing more is asked. */
function admitWhenConnected(
  win: BrowserWindow,
  id: string,
  host: Endpoint,
  deps: PrepareDeps,
  after: Promise<void>,
): Promise<void> {
  const until = Date.now() + ADMIT_LIMIT_MS;
  let told = false;
  let done: () => void = () => undefined;
  const look = async (): Promise<void> => {
    await after;
    if (win.isDestroyed() || Date.now() > until) {
      done();
      return;
    }
    let admitted: string | undefined;
    try {
      const { db } = parseWorld(textOf(join(worldPaths().worlds, id, 'world.json')) ?? '');
      const stored: unknown = await win.webContents.executeJavaScriptInIsolatedWorld(
        ADMIT_WORLD_ID,
        [{ code: storedTokens(db) }],
      );
      const candidates = Array.isArray(stored) ? stored : [];
      admitted = await admitPlayer(worldPaths(), id, host, candidates, deps);
    } catch (error) {
      // The refusals of ./worlds and ./publish hold no token.
      if (!told) console.error(`this world's player is not admitted yet: ${messageOf(error)}`);
      told = true;
    }
    if (admitted === undefined) setTimeout(() => void look(), ADMIT_POLL_MS);
    else done();
  };
  win.webContents.once('did-finish-load', () => void look());
  return new Promise((resolve) => {
    // A page that never loads is never looked at: the limit is counted from here.
    const limit = setTimeout(resolve, ADMIT_LIMIT_MS);
    done = () => {
      clearTimeout(limit);
      resolve();
    };
    win.once('closed', done);
  });
}

/** Make the listed world `id`, being played in `win` behind `gate`, one its host can open to
 *  friends, until its window closes: closing the window closes the world to them. `stayed` is
 *  the launcher that was kept open as its friends window, when one was. */
function playListed(
  win: BrowserWindow,
  id: string,
  host: Endpoint,
  gate: HostGate,
  deps: PrepareDeps,
  admitted: Promise<void>,
  stayed: BrowserWindow | undefined,
): void {
  let mine: typeof playing;
  try {
    const paths = worldPaths();
    const friends = createFriends({
      paths,
      id,
      host,
      gate,
      prepare: deps,
      hash: (password, salt) => hasher.hash(password, salt),
      salt: () => randomBytes(16),
      nowMs: () => performance.now(),
      page: { dir: CLIENT_DIR, files: clientFiles },
      addresses: () => lanAddresses(),
      joined: admitted,
      // A window whose page died shows no invite and closes nothing: it is not there.
      beside: () =>
        stayed !== undefined &&
        launcherWindow === stayed &&
        !stayed.isDestroyed() &&
        !stayed.webContents.isCrashed(),
    });
    mine = { id, name: stateOf(join(paths.worlds, id)).name, friends };
  } catch (error) {
    console.error(`this world cannot be opened to friends: ${messageOf(error)}`);
    return;
  }
  playing = mine;
  win.on('closed', () => {
    if (playing === mine) playing = undefined;
    void mine?.friends.close();
    // The friends window shows the world list again.
    if (!quitting && stayed !== undefined && launcherWindow === stayed && !stayed.isDestroyed()) {
      stayed.webContents.reload();
    }
  });
}

/** Run `work` with the storage the game page has in the session of `pin`: `run` evaluates a
 *  script at the game's origin in a window nobody sees, which holds none of the page's scripts. */
async function withGameStorage<T>(
  pin: string,
  work: (run: (code: string) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  pinnedSession(pin);
  const win = createWindow(GAME, {
    show: false,
    webPreferences: {
      partition: pinPartition(pin),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
    },
  });
  let limit: NodeJS.Timeout | undefined;
  const failed = new Promise<never>((_, reject) => {
    const fail = (): void => reject(new Error('the world could not be asked; try again'));
    win.webContents.once('render-process-gone', fail);
    limit = setTimeout(fail, GAME_STORAGE_LIMIT_MS);
  });
  const asked = (async () => {
    // A path the game scheme has no file for: the origin and its storage, and nothing else.
    await win.loadURL(`${GAME}://${APP_HOST}/door`);
    return work((code) =>
      win.webContents.executeJavaScriptInIsolatedWorld(ADMIT_WORLD_ID, [{ code }]),
    );
  })();
  try {
    return await Promise.race([asked, failed]);
  } finally {
    clearTimeout(limit);
    win.destroy();
  }
}

/** Knock at the door of the friend's world `opened` (database `db`) before its window is made,
 *  over a connection that sends nothing to a server with another certificate. The knock carries
 *  the reconnect token the game page holds for that server, and a token the door gives a new
 *  player is put where the page will look for it. A server with no door, and one that does not
 *  answer, are the page's to open or report. */
async function knockAtDoor(
  opened: OpenedAddress,
  db: string,
  password: string | undefined,
): Promise<DoorOutcome> {
  const { pin, uri } = opened;
  if (pin === undefined) return { enter: true };
  const key = JSON.stringify(reconnectKey(uri, db, pin));
  return withGameStorage(pin, async (run) => {
    const held = await run(
      `(() => { try { return localStorage.getItem(${key}); } catch { return null; } })()`,
    );
    const outcome = await knock(
      (body, token) =>
        pinnedPost(
          uri,
          '/v1/door',
          pin,
          {
            'Content-Type': 'application/json',
            ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
          },
          body,
          DOOR_LIMITS,
        ),
      {
        ...(isTokenShaped(held) ? { token: held } : {}),
        ...(password === undefined ? {} : { password }),
      },
    );
    switch (outcome.kind) {
      case 'password':
        return {
          enter: false,
          reason: `the world's password is ${outcome.why}`,
          password: outcome.why,
        };
      case 'certificate':
        // Told as a pinned window's refusal is: by name, over the launcher.
        tellPlayer('this world could not be joined', PIN_REFUSED);
        return { enter: false, reason: PIN_REFUSED };
      case 'refused':
        return {
          enter: false,
          reason: 'the world did not let you in just now; try again in a moment',
        };
      case 'enter':
        if (outcome.token !== undefined) {
          await run(`localStorage.setItem(${key}, ${JSON.stringify(outcome.token)})`);
        }
        return { enter: true };
      default:
        return { enter: true };
    }
  });
}

/** Open the listed world `id`: its data is brought to this build's module, or put back, inside
 *  the opening (./worlds `worldSteps`). `forFriends` keeps the launcher open beside it. */
function openListed(id: string, forFriends = false): Promise<void> {
  const paths = worldPaths();
  const deps = prepareDeps();
  // A quit that has begun has already asked what there is to stop.
  if (quitting) return Promise.reject(new Error('the app is closing'));
  // Asked before the opening starts: an opening holds the world's port, stops a host an earlier
  // shell left and makes a missing certificate, all ahead of the refusal in ./worlds' own steps.
  // A world from a later release is left whole, with whatever host still runs for it.
  const newer = newerRefusal(paths, id, deps.module);
  if (newer !== undefined) return Promise.reject(new Error(newer));
  const dir = join(paths.worlds, id);
  // A world with no certificate gets one here.
  let certified = true;
  const steps = withWorldCert(dir, worldSteps(paths, id, deps), deps.tokens, (why) => {
    certified = false;
    console.error(`this world has no certificate to show friends: ${why}`);
  });
  // Where the host listens comes from the opening itself, never from the world's directory.
  let host: Endpoint | undefined;
  let gate: HostGate | undefined;
  const stayed = forFriends ? launcherWindow : undefined;
  return openHosted(dir, {
    limitMs: LISTED_OPEN_LIMIT_MS,
    telemetry: () => stateOf(dir).telemetry === 'on',
    certificate: () => {
      if (!certified) return undefined;
      try {
        return ensureWorldCert(dir, deps.tokens).fingerprint;
      } catch {
        return undefined;
      }
    },
    keepLauncher: forFriends,
    gate: (made) => {
      gate = made;
    },
    steps: {
      beforeHost: steps.beforeHost,
      withHost: async (at) => {
        host = at;
        await steps.withHost?.(at);
      },
      abort: steps.abort,
    },
    opened: (win) => {
      const touched = touchPlayed(paths, id, Date.now(), deps.files).catch((error: unknown) => {
        console.error(`the time this world was played was not recorded: ${messageOf(error)}`);
      });
      const at = host;
      if (at === undefined) return;
      const admitted = admitWhenConnected(win, id, at, deps, touched);
      if (gate !== undefined) playListed(win, id, at, gate, deps, admitted, stayed);
      if (certified) {
        const told = nameByCertificate(paths, id, at, deps).catch((error: unknown) => {
          // The refusals of ./worldCert, ./worlds and ./publish hold no key and no token. The
          // next open tries again.
          console.error(`this world was not told its name: ${messageOf(error)}`);
        });
        // A ticket for this window waits for it: a world asked before it knows the name refuses
        // the ticket, and the ticket is spent.
        if (world !== undefined) naming = { world, settled: told };
      }
    },
  });
}

/** What `listedWorlds` builds, for the launcher's page and for the quit. */
type ListedWorlds = ReturnType<typeof worldsHandlers>;

/** The launcher's handlers for the worlds of this shell's list, over this process's own steps. */
function listedWorlds(): ListedWorlds {
  return worldsHandlers({
    busy: () => world !== undefined || gameWindow !== undefined || hosted !== undefined,
    list: () => listWorlds(worldPaths()),
    create: async (name) => {
      // Checked before a directory is made: a build with no host or no module makes no world.
      assertBuildHosts(HOST_BINARY, () => embeddedModule(MODULE_DIR));
      return createWorldDirectory(worldPaths(), name, nodeCreateDeps());
    },
    open: (id) => openListed(id),
    // A build that names no endpoint has nothing to turn on.
    ...(OTLP_ENDPOINT === ''
      ? {}
      : {
          telemetry: {
            read: (id) => stateOf(join(worldPaths().worlds, id)).telemetry === 'on',
            record: (id, on) => recordTelemetry(worldPaths(), id, on, nodeWorldFiles()),
          },
        }),
    friends: {
      hosted: () => (playing === undefined ? undefined : { id: playing.id, name: playing.name }),
      status: (id) =>
        playing?.id === id
          ? playing.friends.status()
          : friendsSettings(worldPaths(), id, nodeTokenDeps(), lanAddresses()),
      refusal: (id, request) =>
        openRefusal(worldPaths(), id, request, prepareDeps(), lanAddresses()),
      start: (id) => openListed(id, true),
      open: async (request) => {
        const world = playing;
        if (world === undefined) throw new Error('this world is not being played');
        return world.friends.open(request);
      },
      close: async () => playing?.friends.close(),
      copy: (text) => clipboard.writeText(text),
      launcherCovered: () => fromBigPicture(process.env),
      showLauncher: () => {
        if (!quitting) bringForward(launcherWindow);
      },
      showGame: () => bringForward(gameWindow),
    },
    confirmRemove: async (summary) => {
      if (launcherWindow === undefined) return false;
      const played =
        summary.lastPlayed === null
          ? 'It has never been played.'
          : `It was last played ${new Date(summary.lastPlayed).toLocaleString()}.`;
      const { response } = await dialog.showMessageBox(launcherWindow, {
        type: 'warning',
        buttons: ['Cancel', 'Delete'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: `Delete the world "${summary.name}"?`,
        detail: `${played} Its saved game is removed from this computer and cannot be brought back. (World ${summary.id})`,
      });
      return response === 1;
    },
    remove: async (id) => {
      const paths = worldPaths();
      const release = await takeWorld(join(paths.worlds, id), gameOrigin(), nodeHostDeps());
      try {
        await removeWorld(paths, id, nodeWorldFiles());
      } finally {
        await release();
      }
    },
  });
}

/** Register what the game page may call, each line behind `fromGame`. `showKeyboard`, which both
 *  pages ask, is built in `main`; every other handler is built directly above its line. */
function gameBridge(
  account: AccountSession | undefined,
  showKeyboard: ReturnType<typeof showKeyboardHandler>,
): void {
  const fromGame = (event: IpcMainEvent | IpcMainInvokeEvent): boolean =>
    senderIs(event, gameWindow, GAME);
  const openExternal = openExternalHandler({
    open: (url) => {
      shell.openExternal(url).catch(() => undefined);
    },
    now: () => Date.now(),
  });
  ipcMain.handle(OPEN_EXTERNAL_CHANNEL, (event, url: unknown) =>
    openExternal(fromGame(event), url),
  );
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
  ipcMain.handle(SAVE_FILE_CHANNEL, (event, file: unknown) => saveFile(fromGame(event), file));
  const accountToken = accountTokenHandler({
    official: () => world?.official === true,
    token: async () => (await account?.token()) ?? { kind: 'none' },
  });
  ipcMain.handle(ACCOUNT_TOKEN_CHANNEL, (event) => accountToken(fromGame(event)));
  const worldTicket =
    WORLDS === null
      ? undefined
      : worldTicketHandler({
          world: () => world,
          ready: namingReady({ naming: () => naming, limitMs: NAMING_LIMIT_MS }),
          token: async () => (await account?.token()) ?? { kind: 'none' },
          release: () => account?.release(),
          forget: (token) => account?.forget(token),
          ticket: (idToken, name) =>
            requestWorldTicket(
              {
                issuer: WORLDS.issuer,
                fetch: boundedFetch((url, init) => fetch(url, init)),
              },
              idToken,
              name,
            ),
          now: () => Date.now(),
        });
  if (worldTicket !== undefined) {
    // Whatever the page sent with the call is not read.
    ipcMain.handle(WORLD_TICKET_CHANNEL, (event) => worldTicket(fromGame(event)));
  }
  ipcMain.handle(
    SHOW_KEYBOARD_CHANNEL,
    (event, x: unknown, y: unknown, width: unknown, height: unknown) =>
      showKeyboard(fromGame(event), () => pageScale(gameWindow), x, y, width, height),
  );
  ipcMain.on(PLAYER_SETTINGS_CHANNEL, (event, controls: unknown, display: unknown) =>
    playerSettings.take(fromGame(event), controls, display),
  );
}

/** Register what the launcher page may call, each line behind `fromLauncher`. `worlds`, which the
 *  quit reads too, and `showKeyboard`, which both pages ask, are built in `main`; every other
 *  handler is built directly above its first line. */
function launcherBridge(
  account: AccountSession | undefined,
  worlds: ListedWorlds,
  showKeyboard: ReturnType<typeof showKeyboardHandler>,
): void {
  const fromLauncher = (event: IpcMainInvokeEvent): boolean =>
    senderIs(event, launcherWindow, LAUNCHER);
  const worldBusy = (): boolean =>
    world !== undefined || gameWindow !== undefined || hosted !== undefined || worlds.working();
  ipcMain.handle(
    LAUNCHER_KEYBOARD_CHANNEL,
    (event, x: unknown, y: unknown, width: unknown, height: unknown) =>
      showKeyboard(fromLauncher(event), () => pageScale(launcherWindow), x, y, width, height),
  );
  const openPrivateWorld = openWorldHandler({
    busy: worldBusy,
    open: (opened) => {
      openGame(opened);
    },
    door: async (opened, db, password) => {
      const outcome = await knockAtDoor(opened, db, password);
      // A player who closed the launcher meanwhile asked for no game.
      return launcherWindow === undefined
        ? { enter: false, reason: 'the launcher was closed' }
        : outcome;
    },
  });
  ipcMain.handle(OPEN_WORLD_CHANNEL, (event, value: unknown, password: unknown) =>
    openPrivateWorld(fromLauncher(event), value, password),
  );
  ipcMain.handle(WORLDS_LIST_CHANNEL, (event) => worlds.list(fromLauncher(event)));
  ipcMain.handle(WORLDS_CREATE_CHANNEL, (event, name: unknown) =>
    worlds.create(fromLauncher(event), name),
  );
  ipcMain.handle(WORLDS_OPEN_CHANNEL, (event, id: unknown) => worlds.open(fromLauncher(event), id));
  ipcMain.handle(WORLDS_REMOVE_CHANNEL, (event, id: unknown) =>
    worlds.remove(fromLauncher(event), id),
  );
  ipcMain.handle(WORLDS_TELEMETRY_CHANNEL, (event, id: unknown, on: unknown) =>
    worlds.telemetry(fromLauncher(event), id, on),
  );
  ipcMain.handle(FRIENDS_HOSTED_CHANNEL, (event) => worlds.friends.hosted(fromLauncher(event)));
  ipcMain.handle(FRIENDS_STATUS_CHANNEL, (event, id: unknown) =>
    worlds.friends.status(fromLauncher(event), id),
  );
  ipcMain.handle(FRIENDS_OPEN_CHANNEL, (event, id: unknown, request: unknown) =>
    worlds.friends.open(fromLauncher(event), id, request),
  );
  ipcMain.handle(FRIENDS_CLOSE_CHANNEL, (event) => worlds.friends.close(fromLauncher(event)));
  ipcMain.handle(FRIENDS_COPY_CHANNEL, (event) => worlds.friends.copyInvite(fromLauncher(event)));
  ipcMain.handle(FRIENDS_SHOW_GAME_CHANNEL, (event) =>
    worlds.friends.showGame(fromLauncher(event)),
  );
  const officialServer = officialHandlers({
    address: officialAddress,
    busy: worldBusy,
    open: (opened) => {
      const win = openGame(opened);
      if (account !== undefined) keepSignedIn(account, win);
    },
  });
  ipcMain.handle(OFFICIAL_OFFERED_CHANNEL, (event) => officialServer.offered(fromLauncher(event)));
  ipcMain.handle(OFFICIAL_OPEN_CHANNEL, (event) => officialServer.open(fromLauncher(event)));
}

/** Serve the two schemes, harden the default session and open the first window: the launcher, or
 *  the world a switch named. */
function openFirstWindow(): void {
  Menu.setApplicationMenu(null);
  // Node loads its fetch classes at their first use, and that load can fail when it is a
  // scheme request arriving during start-up (the page then fails with ERR_UNEXPECTED). Used
  // here, the load is done before any request.
  new Response(null);
  const launcherFiles = listBundleFiles(LAUNCHER_DIR);
  clientFiles = listBundleFiles(CLIENT_DIR);
  serve(protocol, LAUNCHER, LAUNCHER_DIR, () => ({
    scheme: LAUNCHER,
    files: launcherFiles,
    policy: launcher_policy(),
  }));
  serve(protocol, GAME, CLIENT_DIR, gameSite);
  // The default session gets no certificate check of the shell's: a world with no pin is
  // judged by Chromium alone.
  hardenSession(session.defaultSession);
  // No page has text to spell-check, and a session that has a language to check asks a
  // server of Google's for its dictionary at every start: a name lookup off the machine.
  session.defaultSession.setSpellCheckerLanguages([]);
  const worldDir = app.commandLine.getSwitchValue(WORLD_SWITCH);
  if (worldDir === '') openLauncher();
  else openNamed(resolve(worldDir));
}

function main(): void {
  for (const [name, value] of chromiumSwitches(process.platform)) {
    if (value === undefined) app.commandLine.appendSwitch(name);
    else app.commandLine.appendSwitch(name, value);
  }
  // Steam before any window: the overlay hooks the process that presents the frames.
  const loadSteam = (): SteamBinding => require('steamworks.js') as SteamBinding;
  const steam = initSteam({ appIdText: readAppId(), load: loadSteam, onOverlay: overlay.report });
  const account = accountSession(steam, loadSteam);

  // Standard and secure, so each scheme is an origin with storage that persists.
  const privileges = { standard: true, secure: true, supportFetchAPI: true, stream: true };
  protocol.registerSchemesAsPrivileged([
    { scheme: GAME, privileges },
    { scheme: LAUNCHER, privileges },
  ]);

  const worlds = listedWorlds();

  let stopping = false;
  let stopped = false;
  app.on('before-quit', (event) => {
    quitting = true;
    if (stopped || (hosted === undefined && !worlds.working())) return;
    // The host stops, and a removal under way ends, before the app goes: the quit is held, and
    // asked again once they have or the limit has passed, and that second quit is not held. An
    // upgrade cut short here is undone at the world's next open.
    event.preventDefault();
    if (stopping) return;
    stopping = true;
    const limit = new Promise<void>((done) => {
      setTimeout(done, QUIT_STOP_MS);
    });
    const page = gameWindow;
    const pageGone = new Promise<void>((done) => {
      if (page === undefined) return done();
      page.once('closed', done);
      // A page that hangs does not go by itself.
      setTimeout(done, QUIT_PAGE_MS);
      page.close();
    });
    const over = Promise.all([hosted?.close(), worlds.idle(), pageGone]);
    void Promise.race([over, limit]).then(() => {
      stopped = true;
      hosted = undefined;
      gameWindow?.destroy();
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

  // Only the client of the app's start shows a keyboard: a Steam that was started after the app
  // is connected without the overlay's drawing, which the keyboard is part of.
  // Both pages ask the one handler, which holds the one pending request.
  const showKeyboard = showKeyboardHandler({
    steam: () => steam?.utils,
    // Joined as a window is, and never leaving: the handler hears every report for as long as
    // the app runs.
    overlay: (listener) => {
      overlay.join(listener);
    },
    dismissed: () => overlay.report(false),
  });
  gameBridge(account, showKeyboard);
  launcherBridge(account, worlds, showKeyboard);

  app
    .whenReady()
    .then(openFirstWindow)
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
