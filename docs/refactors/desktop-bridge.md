# The desktop shell's bridge: where a verb the page may call is built and registered

A page of the Electron app calls the shell through named functions, here called verbs: the
launcher page has thirteen and the game page four. This plan says where the next verb is written,
and what `main` of `desktop/electron/src/main.ts`, which builds and registers every one of them,
looks like afterwards. It is measured at commit `2a8127b2`. Work is named by its id in the harness's specs (`rb-176`,
`lpw-16`, `sws-7`), as the commits' subjects name it.

## 1. What exists

### 1.1 The chain

A verb is written once in each layer below. "Tie" is what fails, at build or in a test, when the
layer above has a verb and this one does not.

| Layer | What it holds | Tie |
| --- | --- | --- |
| `desktop/launcher/src/bridge.ts` | The types of the two page globals. `LauncherBridge` has `openWorld` and two optional objects: `worlds` (`WorldsBridge`: `list`, `create`, `open`, `remove`, optional `telemetry`, and optional `friends`, a `FriendsBridge` of `hosted`, `status`, `open`, `close`, `copyInvite`) and `official` (`OfficialBridge`: `offered`, `open`). `ShellBridge`, the game page's, has `openExternal`, `saveFile`, optional `accountToken` and optional `worldTicket`. Seventeen functions, and the types of what they answer. | The first layer. |
| `desktop/electron/src/channels.ts` | Seventeen exported string constants, one for each function. | None. A constant nothing imports is no error. |
| `launcherPreload.ts`, `gamePreload.ts` | One line for each function: `ipcRenderer.invoke` of its channel with the arguments the line names. `gamePreload.ts` writes `worldTicket` only where the build constant `__MR_WORLD_TICKETS__` is true, and it also hands the page its shell document. | The object is annotated with its bridge type: the compiler refuses a required member left out, a member the type lacks and a wrong parameter list. An optional member left out compiles (`worlds`, `official`, `telemetry`, `friends`, `accountToken`, `worldTicket`). |
| `bridgeHandlers.ts` | `senderIs`, and a factory for each handler or group of handlers: `openExternalHandler`, `saveFileHandler`, `openWorldHandler`, `officialHandlers` (two verbs), `accountTokenHandler`, `worldTicketHandler` (with `worldTicketName` and `namingReady`), `worldsHandlers` (ten verbs, and `working` and `idle`, which the quit reads). A handler takes `trusted: boolean` first and each value the page sent as `unknown`. | None to the channel. Each factory has a `describe` of its own in `bridgeHandlers.test.ts`, which calls the handler directly. |
| `main` in `main.ts` | Each handler's construction from a literal of its dependencies, and one `ipcMain.handle` line for each channel (1.2). | The compiler checks the line's call of the handler against the handler's parameters. Nothing checks that a channel has a line, that the line calls that channel's handler, or that it asks `fromGame` or `fromLauncher` (1.4). |
| `client/src/platform/shellHost.ts` (a game-page verb only) | `ShellHost`: the four verbs as optional functions that answer `unknown`. `VERBS`: the four names. `readShellHost`: copies from the page global each name of `VERBS` that is an own function there. | None to `ShellBridge`: the two interfaces are in two packages and nothing compares their members. A name in `VERBS` that `ShellHost` lacks does not compile; a member of `ShellHost` that `VERBS` lacks compiles and is never read. `shellHost.test.ts` asserts the four names as literal lists. |

A verb is written in four more places that the spec section does not count as layers:

- **Its caller in the page.** In the launcher: `desktop/launcher/src/main.ts`, `addressForm.ts`,
  `worldList.ts`, `worldSettings.ts` and `officialEntry.ts`, whose unit tests hand in a fake typed
  as the bridge interface. In the client: `platform/handoff.ts` (`openExternal`, `saveFile`),
  `shell/config.ts` (`accountToken`) and `client/src/main.ts` (`worldTicket`), each through
  `readShellHost`.
- **A build constant, for a verb some builds lack.** `desktop/electron/build.mjs` writes
  `__MR_WORLDS__` into the main process and `__MR_WORLD_TICKETS__` into the game preload.
- **The key lists three end-to-end tests assert.** `desktop/e2e/shell.spec.ts` reads
  `Object.keys(__MR_SHELL_HOST__)` as `['accountToken', 'openExternal', 'saveFile']` and
  `Object.keys(__MR_LAUNCHER__)` as `['openWorld', 'worlds', 'official']` under Electron, and
  `desktop/e2e/steam.spec.ts` reads the game page's as those three and `worldTicket` in a build
  with world tickets. A member added to either preload's object changes one of them.
- **`docs/refactors/desktop-shells.md`**, whose sections 3.2 and 4 list the launcher's bridge as
  `openWorld` and the game page's as `openExternal` and `saveFile`: three of the seventeen.

A build that lacks a verb says so in one of three ways. For `worldTicket` the preload leaves the
member out and `main` registers no channel. For `worlds.telemetry` the member is there and the
channel is registered, and the handler, built without its `telemetry` dependencies, refuses every
call. For `official` and `accountToken` both are there, and `offered` answers `false` and
`accountToken` answers `none`.

### 1.2 `main`

`main` is 245 lines and runs to its end without awaiting. In order:

| Run | What it holds | Locals of `main` it reads |
| --- | --- | --- |
| The Chromium switches | A loop over `chromiumSwitches(process.platform)`. | none |
| Steam and the account session | `loadSteam`; `account`, the session `accountSession` builds on the client `initSteam` returns. | none |
| The schemes | `privileges`, and `protocol.registerSchemesAsPrivileged` for the two schemes. | none |
| The worlds handlers | `worlds`: `worldsHandlers` over a 62-line literal of its dependencies. The literal holds the delete dialog (`confirmRemove`), the removal sequence (`remove`: `takeWorld`, `removeWorld`, the release) and the friends actions; `telemetry` is in it only where the build names an endpoint. | none: it reads module-level bindings (`world`, `gameWindow`, `hosted`, `playing`, `launcherWindow`) and calls module-level functions |
| Three app events | `before-quit`, with its two flags `stopping` and `stopped`: it holds the quit until the hosted world's host has stopped and `worlds.idle()` has settled. `window-all-closed`. `web-contents-created`, which hardens every contents. | `worlds` |
| The other handlers | `openExternal`, `saveFile`, `worldBusy` (a closure over `worlds.working()`), `officialServer`, `accountToken`, `worldTicket` (`undefined` where the build names no account service for worlds), `openPrivateWorld`: 64 lines. | `account` (three of them), `worlds` (through `worldBusy`) |
| The registrations | `fromGame`, then four `ipcMain.handle` lines, the world ticket's inside `if (worldTicket !== undefined)`. `fromLauncher`, then thirteen. Each line names the arguments it passes on: none, one or two. | every handler |
| The start | `app.whenReady().then(…)`: the menu removed, the fetch classes loaded, the bundles' files listed, the two schemes served, the default session hardened and its spell-check languages emptied, and the launcher opened, or the world a switch named. Its `catch` ends a start that failed. | none |

`main` has fifteen locals. Seven are handlers, two are the caller checks, two are the quit's
flags, and `loadSteam`, `account`, `privileges` and `worldBusy` are the rest.

For a game-page verb the construction and the registration are two runs with other verbs'
lines between them: `worldTicket` is built above `openPrivateWorld` and `fromGame` and registered
below them. For a verb of `worlds` there are three sites: its type in `worldsHandlers`, its
dependencies in the literal, which stands above the app events, and its line among the
registrations, 120 or more lines below.

### 1.3 The section's claims, checked at the base

Each claim of the spec section holds at `2a8127b2`, with these differences and additions.

- **`just ci` compiles and runs none of this.** Its `lint` step formats and lints
  `desktop/**/*.ts` and nothing else of the gate reads `desktop/`'s TypeScript. `just
  desktop-test` runs the TypeScript compiler over `desktop/electron/src`, `desktop/launcher/src`
  and `desktop/e2e`, then the unit tests; `just desktop-e2e electron` starts the built app. The
  hosted `desktop` job runs both. So "the compiler checks" in this plan means `just desktop-test`.
- **Two of the seventeen registrations have no end-to-end test** (1.4): the section says the spec
  that calls a verb checks its registration, and for `worlds.friends.hosted` and
  `worlds.friends.copyInvite` no spec was found that does.
- **A registration's listener takes whatever type its line writes.** Electron types the
  arguments as `any`, so the `: unknown` on each parameter is a convention: with `url: string` in
  the `openExternal` line the file still compiles (tried on a scratch copy).
- **No test asserts a registration's caller check.** The unit tests call handlers with `trusted`
  written out. No spec has a page call the other page's channel, or a subframe call one. A line
  that asked `fromLauncher` for a game channel would fail that verb's spec; a line that passed
  `true` would fail nothing.
- **A verb of `worlds` has three sites in `main.ts`, not two** (1.2).
- **Seven of the nine spec files start the app** (`shell`, `host`, `worlds`, `friends`, `tls`,
  `pad`, `steam`); `server` and `acme` run the standalone server's script, which does not reach
  `main`.
- **`serve` exists twice** in `desktop/electron/src/`: remedy (b) means the exported one in
  `server.ts`. The parts lifted out of it (`certifyAsked`, `closedAfter`, `watched`,
  `renewalHooks`, `certifierFor`, `settledOptions`, `reportedSteps`, `openedToFriends`) are
  functions of the file that take what they read, and `serve` keeps its bindings and its `run`.
- **`OVERLAY_TIERS` is one record with one key list derived from it** (`OVERLAY_IDS`, through
  `Object.keys` and a cast at its definition); `OVERLAY_A11Y` is a second total record over the
  same ids. Both are read by key. Neither is walked to register anything.
- **The Tauri app's chain** has the same count and other ties: the name in `COMMANDS`
  (`commands.rs`), which `build.rs` hands to the access manifest; a `#[tauri::command]` function
  in `src-tauri/src/main.rs`, which checks its own caller with `from_window`; the name again in
  `tauri::generate_handler![…]` in the same file; a permission in the window's capability file;
  and a function of `scripts/game.js` or `scripts/launcher.js`. The macro refuses a name that is
  no command. Nothing compares `COMMANDS` with the macro's list, or either script with
  `bridge.ts`. Three of its four commands are bridge verbs (`open_world`, `open_external`,
  `save_file`); `open_overlay` is not a member of the bridge.
- **None of the three specced verbs is built**, so the chain is read as `rb-176` left it. 1.5
  says what each is specced to add.

### 1.4 What asserts a registration, and an order inside `main`

No unit test imports `main.ts`, `channels.ts` or either preload. The end-to-end test that would
fail without a verb's `ipcMain.handle` line, by the start of its title:

| Verb | Spec | Test | The call |
| --- | --- | --- | --- |
| `openWorld` | `shell.spec.ts` | "[lpw-11.1] the game page holds the world document as a fixed global and joins the world" | the address form |
| `worlds.list` | `worlds.spec.ts` | "[lpw-13.3] the list shows each world and is worked by the arrow keys, Enter and Escape" | the page |
| `worlds.create` | `worlds.spec.ts` | "[lpw-13.1] creating a world publishes the embedded module as its owner and admits its player" | the page |
| `worlds.open` | `worlds.spec.ts` | "[lpw-13.4] a world of another module is copied, published over and opened with its data" | the page |
| `worlds.remove` | `worlds.spec.ts` | "[lpw-13.6] a confirmed removal ends the host and takes the world and its copy, nothing else" | the page |
| `worlds.telemetry` | `worlds.spec.ts` | "[lpw-16.1] an opted-in world's page sends its export to the build's endpoint, and a world left off sends none" | the page |
| `worlds.friends.status`, `worlds.friends.open` | `friends.spec.ts` | "[lpw-14.5] a world opened to friends starts beside its friends window, whose invite names the address, database and certificate" | the page |
| `worlds.friends.close` | `friends.spec.ts` | "[lpw-14.4] Close to friends ends the listener and the friend's connection and keeps the host's" | the page |
| `worlds.friends.hosted` | none found | The launcher calls it at every load and ignores a rejection and a `null`; no spec loads a launcher while a listed world is being played. | |
| `worlds.friends.copyInvite` | none found | No spec presses the button or reads the clipboard. | |
| `official.offered`, `official.open` | `steam.spec.ts` | "[acs-12.1] with Steam running one click on the official entry joins the official server with no prompt" | the page |
| `openExternal` | `shell.spec.ts` | "[lpw-11.3] the game page's bridge hands the allow-listed store address to the system browser" | direct |
| `saveFile` | `shell.spec.ts` | "[lpw-11.3] the game page is served under the world's policy and sees only the shell bridge" (refused names only; the save dialog is never driven) | direct |
| `accountToken` | `steam.spec.ts` | "[acs-12.1] with Steam running one click on the official entry joins the official server with no prompt" | direct |
| `worldTicket` | `steam.spec.ts` | "[rb-176.1] the page of a pinned world is answered a ticket issued for the pin's name and no address" (a build with world tickets only; `just desktop-e2e electron` with no argument runs it first) | direct |

"None found" is a search of `desktop/e2e/` for the verb, its channel, its button and the
clipboard, not a run with the line removed.

**The orders.** `main` runs to its end before the app can be ready, so no statement of it runs
after the ready callback, in whatever order `main` writes them. The orders the section fixes
(Steam, the switches and the schemes before the app is ready; every channel before the first
window) hold for any shape that keeps those statements in `main`'s own run. What a spec asserts:

| Order inside `main` | Asserted by |
| --- | --- |
| The switches, Steam and the schemes before `app.whenReady()` | No spec. `steamFake.cjs` records nothing at `init`, and no spec reads a switch. Electron refuses `registerSchemesAsPrivileged` once the app is ready (its documentation; not run here), and every spec that loads a page would then fail. |
| `worlds` built before the quit is wired | No spec, and no order of the two can be told apart: the handler reads `worlds` when the event fires. "[lpw-12.5] quitting the shell stops its host and removes the record" (`host.spec.ts`) asserts what the handler does. |
| The three app events before the registrations | No spec. |
| A handler built before its registration | The language: a `const` read before its statement throws at start. `worldBusy` before `officialServer` and `openPrivateWorld` the same way, because both take it as a value. |
| The game page's registrations before the launcher's, and each page's among themselves | No spec: the channels are distinct. |
| Every registration before the first window | No spec forces the race. The launcher calls `official.offered()`, `worlds.list()` and `worlds.friends.hosted()` as it loads, so a registration made after an await could lose it. |
| Inside the ready callback, everything before the first window | "the shell's session spell-checks in no language, so it fetches no dictionary" (`host.spec.ts`) reads the value once a game window is up, and "[lpw-11.2] the game page cannot open windows, leave its origin, get permissions, host a webview or download" (`shell.spec.ts`) probes a game window. Both would catch a step removed; neither would catch it made late. No spec probes the launcher window's hardening. |
| The world-ticket channel unregistered in a build with no account service for worlds | No spec asks the channel. "[lpw-11.3] the game page is served under the world's policy and sees only the shell bridge" asserts that the page of such a build has no `worldTicket`, which is the preload's doing. |

So every order inside `main` stays as it is by the rule for a restructure (no order of side
effects changes), not because a spec would catch it.

### 1.5 The three verbs that are specced and not built

From the harness's `M21b-3-steamworks-shell.spec.md`, read with each slice's `touches:`.

| Verb | Slice | What it is specced to add | Where it differs from the built verbs |
| --- | --- | --- | --- |
| `overlayOpen(): boolean`, on `ShellBridge` and on `LauncherBridge` | sws-6 | The overlay's state reaches a window in its arguments when it is created and as a message at each change; each preload answers the verb from the newest. `overlaySignal.ts` holds the state. | It answers at once, so it has no `ipcMain.handle` line and no handler: its channel carries a message from the main process to the page. |
| `showKeyboard(field)`, on `ShellBridge` | sws-7 (blocked on a measurement only the operator can make) | A channel, a line of `gamePreload.ts`, and `steamKeyboard.ts`, which "checks the caller with `senderIs`, checks the four numbers, converts them" and calls Steam. One request is pending at a time in the shell. | The check of the caller is in the handler's module, where every built handler is told `trusted` by its registration. |
| `showKeyboard(field)`, on `LauncherBridge` | sws-8 | "answered by sws-7's handler for the launcher's window". Its `touches:` name `launcherPreload.ts`, `main.ts` and `bridge.ts`, and neither `channels.ts` nor `steamKeyboard.ts`. | One channel and one registration would answer two pages. |

None of the three names `desktop/e2e/shell.spec.ts` or `desktop/e2e/steam.spec.ts` in its
`touches:`, and each adds a member to an object whose keys those specs assert (1.1).

## 2. The remedies

Four are sketched: the three the section lists, and (b) and (c) together, since neither excludes
the other. Each sketch is `main.ts` at `2a8127b2` in that shape. Sketches (b) and (c) were each
written out whole on a scratch copy and compiled with `desktop/`'s compiler settings; neither was
run.

### 2.1 (a) No code: the bridge row of `desktop-shells.md` lists the places

The row "The bridge's functions and their checks" of `docs/refactors/desktop-shells.md` section 2
becomes the list a verb's author works down:

| Concern | Written once, in | Electron's own part | Tauri's own part |
| --- | --- | --- | --- |
| A function a page calls | its name, arguments and answer in `desktop/launcher/src/bridge.ts`; for the game page also `ShellHost` and `VERBS` in `client/src/platform/shellHost.ts`, and the port that calls it; a check both shells make, in `shell-core` | a channel in `channels.ts`; a line of `gamePreload.ts` or `launcherPreload.ts` that passes on the arguments it names; a handler in `bridgeHandlers.ts` that is told whether its caller is its page; in `main`, its construction and its `ipcMain.handle` line behind `fromGame` or `fromLauncher`; the key list in `desktop/e2e/shell.spec.ts` | a function of `scripts/game.js` or `scripts/launcher.js`; a command in `src-tauri/src/main.rs` that asks `from_window`; its name in `COMMANDS` and in `generate_handler!`; its permission in the window's capability file |

Sections 3.2 and 4 of that document list all seventeen functions by page. No file under
`desktop/` or `client/` changes.

### 2.2 (b) A restructure: `main` as an outline, with a part for each page

One function reshaped in one file. Five parts become functions of `main.ts`. Every statement is
lifted as it is, and every call into Electron keeps its place in the order.

```ts
type ListedWorlds = ReturnType<typeof worldsHandlers>;

/** The launcher's functions for the worlds of this shell's list, over this process's own steps. */
function listedWorlds(): ListedWorlds {
  return worldsHandlers({ /* the literal of today's `worlds`, as it is */ });
}

/** Hold a quit until the hosted world's host has stopped and what `worlds` has in flight has
 *  ended, or the limit has passed. */
function holdQuit(worlds: Pick<ListedWorlds, 'working' | 'idle'>): void {
  let stopping = false;
  let stopped = false;
  app.on('before-quit', (event) => { /* as it is */ });
}

/** The game page's bridge: each verb's handler, and its channel behind `fromGame`. */
function gameBridge(account: AccountSession | undefined): void {
  const fromGame = (event: IpcMainInvokeEvent): boolean => senderIs(event, gameWindow, GAME);
  const openExternal = openExternalHandler({ /* as it is */ });
  ipcMain.handle(OPEN_EXTERNAL_CHANNEL, (event, url: unknown) =>
    openExternal(fromGame(event), url),
  );
  const saveFile = saveFileHandler({ /* as it is */ });
  ipcMain.handle(SAVE_FILE_CHANNEL, (event, file: unknown) => saveFile(fromGame(event), file));
  const accountToken = accountTokenHandler({ /* as it is */ });
  ipcMain.handle(ACCOUNT_TOKEN_CHANNEL, (event) => accountToken(fromGame(event)));
  const worldTicket =                                                        // rb-176
    WORLDS === null ? undefined : worldTicketHandler({ /* as it is */ });
  if (worldTicket !== undefined) {                                           // rb-176
    // Whatever the page sent with the call is not read.
    ipcMain.handle(WORLD_TICKET_CHANNEL, (event) => worldTicket(fromGame(event)));
  }
}

/** The launcher page's bridge: each verb's handler, and its channel behind `fromLauncher`. */
function launcherBridge(account: AccountSession | undefined, worlds: ListedWorlds): void {
  const fromLauncher = (event: IpcMainInvokeEvent): boolean =>
    senderIs(event, launcherWindow, LAUNCHER);
  const worldBusy = (): boolean =>
    world !== undefined || gameWindow !== undefined || hosted !== undefined || worlds.working();
  const openPrivateWorld = openWorldHandler({ /* as it is */ });
  ipcMain.handle(OPEN_WORLD_CHANNEL, (event, value: unknown, password: unknown) =>
    openPrivateWorld(fromLauncher(event), value, password),
  );
  ipcMain.handle(WORLDS_LIST_CHANNEL, (event) => worlds.list(fromLauncher(event)));
  /* … the other nine lines of `worlds`, in today's order; `telemetry` is lpw-16's … */
  const officialServer = officialHandlers({ /* as it is */ });
  ipcMain.handle(OFFICIAL_OFFERED_CHANNEL, (event) => officialServer.offered(fromLauncher(event)));
  ipcMain.handle(OFFICIAL_OPEN_CHANNEL, (event) => officialServer.open(fromLauncher(event)));
}

/** Serve the two schemes, harden the default session and open the first window. */
function openFirstWindow(): void {
  /* the ready callback's statements, as they are */
}

function main(): void {
  for (const [name, value] of chromiumSwitches(process.platform)) { /* as it is */ }
  // Steam before any window: the overlay hooks the process that presents the frames.
  const loadSteam = (): SteamBinding => require('steamworks.js') as SteamBinding;
  const account = accountSession(initSteam({ appIdText: readAppId(), load: loadSteam }), loadSteam);

  // Standard and secure, so each scheme is an origin with storage that persists.
  const privileges = { standard: true, secure: true, supportFetchAPI: true, stream: true };
  protocol.registerSchemesAsPrivileged([ /* as it is */ ]);

  const worlds = listedWorlds();
  holdQuit(worlds);
  app.on('window-all-closed', () => { /* as it is */ });
  app.on('web-contents-created', (_event, contents) => { /* as it is */ });

  gameBridge(account);
  launcherBridge(account, worlds);

  app.whenReady().then(openFirstWindow).catch((error: unknown) => { /* as it is */ });
}
```

- **What each part takes.** `listedWorlds` and `openFirstWindow` take nothing, `holdQuit` and
  `gameBridge` one of `main`'s locals and `launcherBridge` two. Everything else they read is a
  module-level binding or function, which every function of the file reads already. `main` keeps
  four of its fifteen locals (`loadSteam`, `account`, `privileges`, `worlds`); the handlers, the caller checks, `worldBusy` and the quit's two
  flags become locals of the one part that uses them.
- **The sizes.** `main` 42 lines, `listedWorlds` 64, `holdQuit` 22, `gameBridge` 53,
  `launcherBridge` 52, `openFirstWindow` 24.
- **What stays inline.** The three opening runs and the two short app events stay statements of
  `main`, each under the comment that says why it comes first. A function for a four-line run
  would only shorten `main`.
- **The order of calls into Electron is today's:** the switches, Steam, the schemes, `before-quit`,
  `window-all-closed`, `web-contents-created`, the four game channels, the thirteen launcher
  channels in today's order, `whenReady`. What changes place is construction alone: a factory of
  `bridgeHandlers.ts` allocates its closures and calls nothing, so `saveFile` built after
  `openExternal` is registered cannot be observed.
- **A verb of `worlds` keeps two sites**: its dependencies in `listedWorlds` and its line in
  `launcherBridge`. `worlds` is read by the quit as well, and the quit is wired before any
  channel, so the worlds handlers cannot be built inside the launcher's part.
- **No control flow is rewritten**, so no test is needed that does not exist. The two statements
  of the world ticket (the conditional construction and the `if`) stay two statements.
- It adds no check: a channel with no line still compiles, and `ShellHost` is tied to nothing.

### 2.3 (c) An interface change: a record of channels for each bridge, and `main` registers from an object checked against it

`channels.ts` holds a record keyed by the bridge's member in place of the seventeen constants,
and `main` hands a helper an object with a listener for each key.

```ts
// channels.ts
import type {
  FriendsBridge, LauncherBridge, OfficialBridge, ShellBridge, WorldsBridge,
} from '../../launcher/src/bridge';

export const GAME_CHANNELS = {
  openExternal: 'mr:open-external',
  saveFile: 'mr:save-file',
  accountToken: 'mr:account-token',
  worldTicket: 'mr:world-ticket',                                            // rb-176
} as const satisfies Record<keyof ShellBridge, string>;

export const LAUNCHER_CHANNELS = {
  openWorld: 'mr:open-world',
} as const satisfies Record<Exclude<keyof LauncherBridge, 'worlds' | 'official'>, string>;

export const WORLDS_CHANNELS = {
  list: 'mr:worlds-list',
  create: 'mr:worlds-create',
  open: 'mr:worlds-open',
  remove: 'mr:worlds-remove',
  telemetry: 'mr:worlds-telemetry',                                          // lpw-16
} as const satisfies Record<Exclude<keyof WorldsBridge, 'friends'>, string>;

export const FRIENDS_CHANNELS = { /* hosted, status, open, close, copyInvite */ }
  as const satisfies Record<keyof FriendsBridge, string>;
export const OFFICIAL_CHANNELS = { /* offered, open */ }
  as const satisfies Record<keyof OfficialBridge, string>;
```

```ts
// main.ts
/** What answers one channel: it is handed the call's event and whatever the page's preload
 *  sent, and passes on the arguments it names. */
type Listener = (event: IpcMainInvokeEvent, ...sent: unknown[]) => unknown;

/** Register the listener of each channel in `channels`. A channel with no member in `listeners`
 *  does not compile; one whose listener is `undefined` is left unregistered. */
function register<C extends Readonly<Record<string, string>>>(
  channels: C,
  listeners: { readonly [K in keyof C]: Listener | undefined },
): void {
  for (const verb in channels) {
    const listener = listeners[verb];
    if (listener !== undefined) ipcMain.handle(channels[verb], listener);
  }
}

// in main(), where the registrations are
const fromGame = (event: IpcMainInvokeEvent): boolean => senderIs(event, gameWindow, GAME);
register(GAME_CHANNELS, {
  openExternal: (event, url) => openExternal(fromGame(event), url),
  saveFile: (event, file) => saveFile(fromGame(event), file),
  accountToken: (event) => accountToken(fromGame(event)),
  // Whatever the page sent with the call is not read.
  worldTicket:                                                               // rb-176
    worldTicket === undefined ? undefined : (event) => worldTicket(fromGame(event)),
});
const fromLauncher = (event: IpcMainInvokeEvent): boolean =>
  senderIs(event, launcherWindow, LAUNCHER);
register(LAUNCHER_CHANNELS, {
  openWorld: (event, value, password) => openPrivateWorld(fromLauncher(event), value, password),
});
register(WORLDS_CHANNELS, {
  list: (event) => worlds.list(fromLauncher(event)),
  create: (event, name) => worlds.create(fromLauncher(event), name),
  open: (event, id) => worlds.open(fromLauncher(event), id),
  remove: (event, id) => worlds.remove(fromLauncher(event), id),
  telemetry: (event, id, on) => worlds.telemetry(fromLauncher(event), id, on),   // lpw-16
});
register(FRIENDS_CHANNELS, { /* five listeners */ });
register(OFFICIAL_CHANNELS, { /* two listeners */ });
```

```ts
// gamePreload.ts: each line names its channel through the record
openExternal: (url) => ipcRenderer.invoke(GAME_CHANNELS.openExternal, url),
```

- **What the compiler then refuses** (each tried on the scratch copy): a member of a bridge type
  with no channel; a channel with no listener; a channel no bridge member has; a listener whose
  parameter is typed anything but `unknown`.
- **What it still does not refuse:** an optional member left out of a preload; a listener that
  calls another verb's handler or asks the other page's caller check; `undefined` written for a
  verb every build has; two records naming one channel (Electron throws at the second
  registration and the app does not start: its documentation, not run here); `ShellHost` and
  `VERBS`.
- **Five records, not two.** The launcher's bridge nests three deep. One record for each of its
  four interfaces keeps the helper free of casts. One nested record for the page type-checks
  against a recursive mapped type, and the walk that registers from it then needs two casts,
  because the compiler cannot tie a nested listener to its nested channel (tried).
- **Each listener is still written by hand** and still names the arguments it passes on and asks
  its page's caller check, as the section fixes. The helper passes the listener to Electron
  untouched.
- **The order of registration is the order of each record's keys**, written as today's.
- **Control flow is rewritten:** seventeen statements become five calls of a loop. The
  registration of two verbs has no test that would fail (1.4), and no unit test can reach the
  helper while it stands in `main.ts`.
- The constructions stay where they are, so a verb's construction and its listener are as far
  apart as today.
- Both preloads change the name of the channel on every line, and nothing else on it.
- `overlayOpen` (1.5) is a member of both bridges that the main process does not answer. Each
  record's key type would name it as an exception, as `LAUNCHER_CHANNELS` names `worlds` and
  `official`.

### 2.4 (b) and (c) together

The parts of 2.2, with each page's part ending in the `register` calls of 2.3 in place of its
`ipcMain.handle` statements:

```ts
function gameBridge(account: AccountSession | undefined): void {
  const fromGame = (event: IpcMainInvokeEvent): boolean => senderIs(event, gameWindow, GAME);
  const openExternal = openExternalHandler({ /* as it is */ });
  const saveFile = saveFileHandler({ /* as it is */ });
  const accountToken = accountTokenHandler({ /* as it is */ });
  const worldTicket = WORLDS === null ? undefined : worldTicketHandler({ /* as it is */ });
  register(GAME_CHANNELS, {
    openExternal: (event, url) => openExternal(fromGame(event), url),
    saveFile: (event, file) => saveFile(fromGame(event), file),
    accountToken: (event) => accountToken(fromGame(event)),
    worldTicket: worldTicket === undefined ? undefined : (event) => worldTicket(fromGame(event)),
  });
}
```

A verb's construction and its listener are then in one function of about fifty lines, with the
other verbs' constructions between them. The two halves were compiled apart, not together.

## 3. The two commits and the keyboard verb, sketched twice

Each change to the chain as it landed, then as it would land on each shape of section 2. "Sites"
are separate places in production code under `desktop/`, and in `client/src/platform/shellHost.ts`,
that the verb itself is written in. What the feature behind the verb needs elsewhere (the account session, a
world's certificate, a stored setting) lands as it landed in every shape, and is not counted.

### 3.1 rb-176 (`5095cebd`): the game page's `worldTicket`

**As it landed.** Eight sites:

```ts
// bridge.ts
worldTicket?(): Promise<WorldTicketResult>;        // and the type WorldTicketResult
// channels.ts
export const WORLD_TICKET_CHANNEL = 'mr:world-ticket';
// gamePreload.ts
declare const __MR_WORLD_TICKETS__: boolean;
...(__MR_WORLD_TICKETS__ ? { worldTicket: () => ipcRenderer.invoke(WORLD_TICKET_CHANNEL) } : {}),
// bridgeHandlers.ts
export function worldTicketName(opened: OpenedAddress): string | undefined { … }
export function worldTicketHandler(deps: { … }): (trusted: boolean) => Promise<WorldTicketResult> { … }
export function namingReady(deps: { … }): (world: OpenedAddress) => Promise<void> { … }
// main.ts, among the handlers
const worldTicket = WORLDS === null ? undefined : worldTicketHandler({ /* seven dependencies */ });
// main.ts, among the registrations, below `openPrivateWorld` and `fromGame`
if (worldTicket !== undefined) {
  ipcMain.handle(WORLD_TICKET_CHANNEL, (event) => worldTicket(fromGame(event)));
}
// shellHost.ts
readonly worldTicket?: () => unknown;              // in ShellHost
const VERBS = ['openExternal', 'saveFile', 'accountToken', 'worldTicket'] as const;
```

Of the eight, the compiler demanded none: the member is optional, so the preload compiled
without its line, and the channel compiled without its registration. Its unit tests are in
`bridgeHandlers.test.ts` and `shellHost.test.ts`; "[rb-176.1]" in `steam.spec.ts` is what calls
the registered channel.

| Shape | Sites | What is written, and what demands it |
| --- | --- | --- |
| (a) | 8 | The same eight. The row of `desktop-shells.md` lists them; nothing demands one. The slice adds the verb to that document's list. |
| (b) | 7 | The construction and the registration are one site, adjacent statements of `gameBridge`. The other six as landed. Nothing demands one. |
| (c) | 8 | The channel is a key of `GAME_CHANNELS`, which does not compile until it is there, because `ShellBridge` has the member. The registration is a member of the listeners object, which does not compile until it is there. The construction stands where it landed. The preload's line and `shellHost.ts` as landed, demanded by nothing. |
| (b) and (c) | 8 | As (c), with the construction and the listener both in `gameBridge`, other verbs' lines between them. |

### 3.2 lpw-16 (`ea2db501`): the launcher's `worlds.telemetry`

**As it landed.** Six sites:

```ts
// bridge.ts
telemetry?(id: string, on?: boolean): Promise<TelemetryResult>;   // in WorldsBridge; and the type
// channels.ts
export const WORLDS_TELEMETRY_CHANNEL = 'mr:worlds-telemetry';
// launcherPreload.ts
telemetry: (id, on) => ipcRenderer.invoke(WORLDS_TELEMETRY_CHANNEL, id, on),
// bridgeHandlers.ts: in worldsHandlers, its dependencies, its returned type and its body
readonly telemetry?: { read(id: string): boolean; record(id: string, on: boolean): Promise<void> };
telemetry(trusted: boolean, id: unknown, on?: unknown): Promise<TelemetryResult>;
telemetry: async (trusted, id, on) => { … },
// main.ts, in the literal `worlds` is built from, above the app events
...(OTLP_ENDPOINT === '' ? {} : { telemetry: { read: …, record: … } }),
// main.ts, among the registrations
ipcMain.handle(WORLDS_TELEMETRY_CHANNEL, (event, id: unknown, on: unknown) =>
  worlds.telemetry(fromLauncher(event), id, on),
);
```

The compiler demanded none of them in turn: the member is optional in `WorldsBridge` and its
dependencies are optional in `worldsHandlers`.

| Shape | Sites | What is written, and what demands it |
| --- | --- | --- |
| (a) | 6 | The same six, listed by the row. |
| (b) | 6 | The dependencies are in `listedWorlds` and the line is in `launcherBridge`: two functions where there were two runs of one. The other four as landed. |
| (c) | 6 | The channel is a key of `WORLDS_CHANNELS` and the registration a member of its listeners object, each demanded once `WorldsBridge` has the member. The dependencies in the literal, the preload's line and the handler as landed; the listener's call of `worlds.telemetry` does not compile until the handler has the member. |
| (b) and (c) | 6 | As (c), with the dependencies in `listedWorlds`. |

### 3.3 `showKeyboard` (sws-7 for the game page, sws-8 for the launcher), unbuilt

**As specced, on `main` as it is.** The spec states the contract in words; this is one reading
that keeps to each slice's `touches:`.

```ts
// sws-7 — bridge.ts, shellHost.ts
showKeyboard?(field: FieldRect): Promise<'closed' | 'unavailable'>;       // in ShellBridge
readonly showKeyboard?: (field: FieldRect) => unknown;                    // in ShellHost, and VERBS
// sws-7 — channels.ts, gamePreload.ts
export const SHOW_KEYBOARD_CHANNEL = 'mr:show-keyboard';
showKeyboard: (field) => ipcRenderer.invoke(SHOW_KEYBOARD_CHANNEL, field),
// sws-7 — steamKeyboard.ts: the handler asks `senderIs` itself
export function steamKeyboard(deps: { pages(): readonly Page[]; show(…): Promise<boolean>; … }):
  (event: IpcMainInvokeEvent, field: unknown) => Promise<'closed' | 'unavailable'> { … }
// sws-7 — main.ts, among the handlers, and among the registrations
const showKeyboard = steamKeyboard({ pages: () => [[gameWindow, GAME]], … });
ipcMain.handle(SHOW_KEYBOARD_CHANNEL, (event, field: unknown) => showKeyboard(event, field));

// sws-8 — bridge.ts, launcherPreload.ts; no new channel and no edit of steamKeyboard.ts
showKeyboard?(field: FieldRect): Promise<'closed' | 'unavailable'>;       // in LauncherBridge
showKeyboard: (field) => ipcRenderer.invoke(SHOW_KEYBOARD_CHANNEL, field),
// sws-8 — main.ts: the one registration now answers two pages
const showKeyboard = steamKeyboard({ pages: () => [[gameWindow, GAME], [launcherWindow, LAUNCHER]], … });
```

Eight sites for the game page's verb and three more for the launcher's. The registration is the
first that asks neither `fromGame` nor `fromLauncher`, and the first that answers two pages. Under
what the section fixes (each registration asks `fromGame` or `fromLauncher` for its own page), every
shape below gives the launcher a channel and a registration of its own, and has the handler told
whether its caller is its page. The handler's third argument in these sketches is the window whose
scale converts the rectangle: the main process names it, and the page sends the rectangle alone.
How the handler holds its one pending request is the keyboard slice's to settle.

| Shape | Sites | What is written, and what demands it |
| --- | --- | --- |
| (a) | 8, then 4 | As specced but for the registration, which the row says is behind `fromGame`; the launcher's verb then needs a channel and a line of its own behind `fromLauncher`. The row tells the author each site; nothing demands one. |
| (b) | 7, then 4 | For the game page alone the construction and the registration are adjacent statements of `gameBridge`: `const keyboard = steamKeyboard({ … });` and `ipcMain.handle(GAME_KEYBOARD_CHANNEL, (event, field: unknown) => keyboard(fromGame(event), field, gameWindow));`. Once the launcher has the verb the handler serves two pages, so its construction moves to `main`'s outline and is handed to both parts, as `worlds` is: `gameBridge(account, keyboard)` and `launcherBridge(account, worlds, keyboard)`, with the launcher's line behind `fromLauncher` on a channel of its own. |
| (c) | 8, then 4 | `showKeyboard` in `ShellBridge` demands the key in `GAME_CHANNELS`, which demands the listener; in `LauncherBridge` it demands a key in `LAUNCHER_CHANNELS` and its listener. The two records each need a channel string of their own, which nothing checks. The construction as specced. |
| (b) and (c) | 8, then 4 | As (c), with the construction in `gameBridge`, and in `main`'s outline once two pages share it, and the listeners in the two parts. |

What the specced `overlayOpen` (sws-6) does on each shape, since it shares the chain: on (a) and
(b) nothing differs from the spec, because it has no handler and no `ipcMain.handle` line, and its
wiring belongs to the Steam start and to the two functions that create a window. On (c) and on (b)
with (c), each of the two records it is a member of names it as an exception in its key type.
