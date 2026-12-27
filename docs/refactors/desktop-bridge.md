# The desktop shell's bridge: where a verb the page may call is built and registered

A page of the Electron app calls the shell through named functions, here called verbs: the launcher
page has thirteen and the game page four. This plan says where the next verb is written, and what
`main` of `desktop/electron/src/main.ts`, which builds and registers every one of them, looks like
afterwards. It answers section `st-59` of the harness's structure spec
(`specs/monster-realm-v2/structure.spec.md`), called "the section" below: that section names the
layers a verb is written in, lists three remedies to score, fixes what no remedy may change, and
asks three questions for the plan to decide. The decision and what it rules out are in
`docs/DECISIONS.md` ("`main` of the Electron shell is an outline of named parts; a page's verbs are
built and registered in that page's part"). It is measured at commit `2a8127b2`. Work is named by
its id in the harness's specs (`rb-176`, `lpw-16`, `sws-7`), as the commits' subjects name it.

## 1. What exists

### 1.1 The chain

A verb is written once in each layer below. "Tie" is what fails, at build or in a test, when the
layer above has a verb and this one does not.

| Layer | What it holds | Tie |
| --- | --- | --- |
| `desktop/launcher/src/bridge.ts` | The types of the two page globals. `LauncherBridge` has `openWorld` and two optional objects: `worlds` (`WorldsBridge`: `list`, `create`, `open`, `remove`, optional `telemetry`, and optional `friends`, a `FriendsBridge` of `hosted`, `status`, `open`, `close`, `copyInvite`) and `official` (`OfficialBridge`: `offered`, `open`). `ShellBridge`, the game page's, has `openExternal`, `saveFile`, optional `accountToken` and optional `worldTicket`. Seventeen functions, and the types of what they answer. | The first layer. |
| `desktop/electron/src/channels.ts` | Seventeen exported string constants, one for each function. | None. A constant no file imports is no error. |
| `launcherPreload.ts`, `gamePreload.ts` | One line for each function: `ipcRenderer.invoke` of its channel with the arguments the line names. `gamePreload.ts` writes `worldTicket` only where the build constant `__MR_WORLD_TICKETS__` is true, and it also hands the page its shell document. | The object is annotated with its bridge type: the compiler refuses a required member left out, a member the type lacks that is written in the literal itself, and a parameter of a conflicting type. It accepts an optional member left out (`worlds`, `official`, `telemetry`, `friends`, `accountToken`, `worldTicket`), a member written through a spread, as `worldTicket` is, under any name, and a line that names fewer arguments than its type (each tried on a scratch copy). |
| `bridgeHandlers.ts` | `senderIs`, and a factory for each handler or group of handlers: `openExternalHandler`, `saveFileHandler`, `openWorldHandler`, `officialHandlers` (two verbs), `accountTokenHandler`, `worldTicketHandler` (with `worldTicketName` and `namingReady`), `worldsHandlers` (ten verbs, and `working` and `idle`, which the quit reads). A handler takes `trusted: boolean` first and each value the page sent as `unknown`. | None to the channel. Each factory has a `describe` of its own in `bridgeHandlers.test.ts`, which calls the handler directly. |
| `main` in `main.ts` | Each handler's construction from a literal of its dependencies, and one `ipcMain.handle` line for each channel (1.2). | The compiler checks the line's call of the handler against the handler's parameters, and it refuses a channel that `main.ts` imports and never reads (`noUnusedLocals`), so a line removed fails `just desktop-test` (tried). Neither the compiler nor a unit test checks that a channel `main.ts` does not import has a line, even where a preload invokes it (tried), that a line calls its own channel's handler, or that it asks `fromGame` or `fromLauncher` (1.4). |
| `client/src/platform/shellHost.ts` (a game-page verb only) | `ShellHost`: the four verbs as optional functions that answer `unknown`. `VERBS`: the four names. `readShellHost`: copies from the page global each name of `VERBS` that is an own function there. | None to `ShellBridge`: the two interfaces are in two packages and nothing compares their members. A name in `VERBS` that `ShellHost` lacks does not compile; a member of `ShellHost` that `VERBS` lacks compiles and is never read. `shellHost.test.ts` asserts the four names as literal lists. |

A verb is written in four more places that the spec section does not count as layers:

- **Its caller in the page.** In the launcher: `desktop/launcher/src/main.ts`, `addressForm.ts`,
  `worldList.ts`, `worldSettings.ts` and `officialEntry.ts`, whose unit tests hand in a fake typed
  as the bridge interface. In the client: `platform/handoff.ts` (`openExternal`, `saveFile`),
  `shell/config.ts` (`accountToken`) and `client/src/main.ts` (`worldTicket`), each through
  `readShellHost`.
- **A build constant, for a verb some builds lack.** `desktop/electron/build.mjs` writes
  `__MR_WORLDS__` into the main process and `__MR_WORLD_TICKETS__` into the game preload.
- **The key lists four end-to-end assertions hold.** `desktop/e2e/shell.spec.ts` reads
  `Object.keys(__MR_SHELL_HOST__)` as `['accountToken', 'openExternal', 'saveFile']` once and
  `Object.keys(__MR_LAUNCHER__)` as `['openWorld', 'worlds', 'official']` twice under Electron, and
  `desktop/e2e/steam.spec.ts` reads the game page's as those three and `worldTicket` in a build with
  world tickets. A member added at the top level of either bridge changes at least one, and a
  game-page verb every build has changes one in each file. A member of `worlds`, `friends` or
  `official` changes none.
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

- **`just ci` compiles and runs none of this.** Its `lint` step formats and lints `desktop/**/*.ts`,
  its `security` step scans the files for secrets, and nothing of the gate compiles or runs them.
  `just desktop-test` runs the TypeScript compiler over `desktop/electron/src`,
  `desktop/launcher/src` and `desktop/e2e`, then the unit tests; `just desktop-e2e electron` starts
  the built app. The hosted `desktop` job runs both. So "the compiler checks" in this plan means
  `just desktop-test`.
- **Two of the seventeen registrations have no end-to-end test** (1.4): the section says the spec
  that calls a verb checks its registration, and for `worlds.friends.hosted` and
  `worlds.friends.copyInvite` no spec was found that does. The compiler refuses either line
  removed all the same (1.1).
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
| The switches, Steam and the schemes before `app.whenReady()` | No spec names the order. `steamFake.cjs` records nothing at `init`, and no spec reads a switch. By Electron's documentation (not run here) it refuses `registerSchemesAsPrivileged` once the app is ready, and every spec that loads a page would then fail. |
| `worlds` built before the quit is wired | No spec, and no order of the two can be told apart: the handler reads `worlds` when the event fires. "[lpw-12.5] quitting the shell stops its host and removes the record" (`host.spec.ts`) asserts what the handler does. |
| The three app events before the registrations | No spec. |
| A handler built before its registration | The language, in two places: the world ticket's `if` reads `worldTicket` at once, and `officialServer` and `openPrivateWorld` take `worldBusy` as a value, so either `const` read above its statement throws at start. Every other listener reads its handler only when a call arrives, so its line could stand above the construction and nothing would tell. |
| The game page's registrations before the launcher's, and each page's among themselves | No spec: the channels are distinct. |
| Every registration before the first window | No spec forces the race. The launcher calls `official.offered()`, `worlds.list()` and `worlds.friends.hosted()` as it loads, so a registration made after an await could lose it. |
| Inside the ready callback, everything before the first window | "the shell's session spell-checks in no language, so it fetches no dictionary" (`host.spec.ts`) reads the value once a game window is up, and "[lpw-11.2] the game page cannot open windows, leave its origin, get permissions, host a webview or download" (`shell.spec.ts`) probes a game window. Both would catch a step removed; neither would catch it made late. No spec probes the launcher window's hardening. |
| The world-ticket channel unregistered in a build with no account service for worlds | No spec asks the channel. "[lpw-11.3] the game page is served under the world's policy and sees only the shell bridge" asserts that the page of such a build has no `worldTicket`, which is the preload's doing. |

So no spec names an order inside `main`. One would be caught all the same, the schemes declared
late. The others stay as they are by the rule for a restructure (no order of side effects
changes), not because a spec would catch them.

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
| A function a page calls | its name, arguments and answer in `desktop/launcher/src/bridge.ts`; for the game page also `ShellHost` and `VERBS` in `client/src/platform/shellHost.ts`, and the port that calls it; a check both shells make, in `shell-core` | a channel in `channels.ts`; a line of `gamePreload.ts` or `launcherPreload.ts` that passes on the arguments it names; a handler in `bridgeHandlers.ts` that is told whether its caller is its page; in `main`, its construction and its `ipcMain.handle` line behind `fromGame` or `fromLauncher`; for a member at the bridge's top level, the key lists in `desktop/e2e/shell.spec.ts` and, for the game page, `steam.spec.ts` | a function of `scripts/game.js` or `scripts/launcher.js`; a command in `src-tauri/src/main.rs` that asks `from_window`; its name in `COMMANDS` and in `generate_handler!`; its permission in the window's capability file |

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
  four of its fifteen locals (`loadSteam`, `account`, `privileges`, `worlds`); the handlers, the
  caller checks, `worldBusy` and the quit's two flags become locals of the one part that uses
  them.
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
- It adds one check. Each page's part declares its own caller check and not the other's, so a
  line that asks the other page's check does not compile (tried on the scratch copy). Everything
  else the compiler refuses is what it refuses today (1.1), and `ShellHost` is tied to nothing.
- The chosen design keeps the quit's wiring a statement of `main`, without `holdQuit` (section 4).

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

Each change to the chain as it landed, then as it would land on each shape of section 2. "Sites" are
separate places in production code under `desktop/`, and in `client/src/platform/shellHost.ts`, that
the verb itself is written in. What the feature behind the verb needs elsewhere (the account
session, a world's certificate, a stored setting) lands as it landed in every shape, and is not
counted. One file's edits to one thing count once: the three places `worldsHandlers` names a verb
are one site. Each verb also adds its channel's name to the import list of `main.ts` and of one
preload; under (c) those two edits go, because the files import the record.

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

Of the eight, the compiler demanded none in turn: the member is optional, so the preload compiled
without its line, and the channel's constant compiled with no file importing it. (Once `main.ts`
imports a channel, it does not compile until the channel is registered, 1.1.) Its unit tests are in
`bridgeHandlers.test.ts` and `shellHost.test.ts`; "[rb-176.1]" in `steam.spec.ts` is what calls the
registered channel.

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
| (b) | 7, then 4 and the game's back at 8 | For the game page alone the construction and the registration are adjacent statements of `gameBridge`: `const keyboard = steamKeyboard({ … });` and `ipcMain.handle(GAME_KEYBOARD_CHANNEL, (event, field: unknown) => keyboard(fromGame(event), field, gameWindow));`. Once the launcher has the verb the handler serves two pages, so its construction moves to `main`'s outline and is handed to both parts, as `worlds` is: `gameBridge(account, keyboard)` and `launcherBridge(account, worlds, keyboard)`, with the launcher's line behind `fromLauncher` on a channel of its own. The game's construction and registration are then two sites again, and both parts' parameter lists and calls change. |
| (c) | 8, then 4 | `showKeyboard` in `ShellBridge` demands the key in `GAME_CHANNELS`, which demands the listener; in `LauncherBridge` it demands a key in `LAUNCHER_CHANNELS` and its listener. The two records each need a channel string of their own, which nothing checks. The construction as specced. |
| (b) and (c) | 8, then 4 | As (c), with the construction in `gameBridge`, and in `main`'s outline once two pages share it, and the listeners in the two parts. |

What the specced `overlayOpen` (sws-6) does on each shape, since it shares the chain: on (a) and
(b) nothing differs from the spec, because it has no handler and no `ipcMain.handle` line, and its
wiring belongs to the Steam start and to the two functions that create a window. On (c) and on (b)
with (c), each of the two records it is a member of names it as an exception in its key type.

## 4. The judge's scores

A `judge` that wrote none of the remedies scored the four from sections 1 to 3 and the code,
before the sections below existed and without being told which the author preferred. (One search
the judge ran printed lines of this file's sections 1.5 and 3.3, which name no choice.) The rubric
was the four questions set for this plan, each scored 0 (no) to 3 (yes), with the tie-break set
beforehand: between equal totals, the remedy that changes less code.

1. Does the change then touch one obvious place? (Per replay; a remedy a replay would not have
   changed scores that replay as it landed.)
2. Does the remedy follow something the repository already does, named by file and symbol?
3. Is it no more general than the variation that exists today?
4. Is behaviour kept under the existing gate, with no assertion edited and no module mock added
   or widened, and does each part whose control flow it rewrites have a test that asserts its
   outcome?

| Remedy | 1 one place | 2 precedent | 3 no more general | 4 behaviour and tests | Total |
| --- | --- | --- | --- | --- | --- |
| (a) the row | 1 | 3 | 3 | 3 | 10 |
| (b) outline | 2 | 3 | 3 | 3 | 11 |
| (c) records | 1 | 2 | 2 | 1 | 6 |
| (b) and (c) | 2 | 2 | 2 | 1 | 7 |

Question 1 by replay. The judge read it as: 1, several places, each findable; 2, the wiring in
`main.ts` in one named place and only the boundary's layers elsewhere; 3, one place.

| Remedy | rb-176 | lpw-16 | `showKeyboard` |
| --- | --- | --- | --- |
| (a) | 1 | 1 | 1 |
| (b) | 2 | 1 | 2 |
| (c) | 1 | 2 | 1 |
| (b) and (c) | 2 | 2 | 2 |

The judge's reasons:

- **(a)** changes no code, so each replay lands as it landed. It extends a row the document
  already has, adds no generality and cannot change behaviour. It helps an author find the sites
  and brings none of them together. It is nothing a plan may not offer.
- **(b)** makes a game verb's construction and registration neighbours in `gameBridge`. lpw-16
  keeps two sites, in two named functions. The keyboard verb is a 2 for the game page and nearer
  a 1 once the launcher shares the handler. The precedents are real: `settledOptions`,
  `reportedSteps` and `openedToFriends` in `server.ts`, and `accountSession`, already a part of
  `main` in the same file. Compared line by line, every call into Electron keeps today's order.
  Constructions do move past registrations, which cannot be observed while every factory of
  `bridgeHandlers.ts` only allocates. It is not cosmetic splitting: the parts take none, one or
  two of `main`'s fifteen locals, are named for what they do, and the two page parts do not depend
  on each other. `openFirstWindow` is the weakest part, and it names one job.
- **(c)** moves no site closer to another. lpw-16 scores 2 because the bridge type then demands
  the channel, the listener and, through the listener's call, the handler's member. Its listeners
  still name their arguments and ask their page's caller check, so it is no generic forwarder,
  and the helper needs no cast at the call, so it is no forbidden table; five records, a generic
  and a mapped type are still more to read than seventeen lines. It is more general than today's
  variation: every listener may be `undefined`, where one verb needs that. `OVERLAY_TIERS` is
  precedent for the total record and `VERBS` only partly for the walk. Question 4 is a 1: the
  helper rewrites the control flow of all seventeen registrations, and two of them have no test
  that would fail.
- **(b) and (c)** gains both on question 1 and inherits (c)'s costs on the other three. Inside
  `gameBridge` the other verbs' constructions stand between a construction and its listener
  again. A restructure and an interface change may not share a slice, so it is two.

No remedy changes a result, an error value or an order of side effects as sketched. The order
after the scores is (b), (a), (b) and (c), (c). No totals are equal, so the tie-break was not
used.

**What would overturn the result.** The gap between (b) and (a) is one point, and it is question
1's: (b)'s replays are 2, 1 and 2, which the judge rounded up. Scored 1 overall, (b) ties with (a)
and the tie-break picks (a), which changes less code. That follows if the keyboard verb is counted
as the launcher leaves it, or if a verb of `worlds`, which ten of the seventeen are, is taken as the
typical one. A factory of `bridgeHandlers.ts` that had an effect when called, or a call into
Electron that moved in the built slice, would bring (b)'s question 4 down and (a) would win. Tests
for the two registrations that have none would raise (c) to 8 and (b) and (c) to 9, still behind
both.

Checked after the scores: each factory of `bridgeHandlers.ts` was read again, and each declares
its state and returns its closures and calls no dependency while it is built.

**The judge's corrections to sections 1 to 3**, made after the scoring, none of which the judge
said moved a score: only two orders of construction are enforced by the language (1.4); the key
lists are asserted four times, not three (1.1); once the launcher shares the keyboard handler the
game page's verb is back at eight sites under (b) (3.3); a verb's two import-list edits were not
counted, which favours (c) slightly (section 3); and the count is generous to
`bridgeHandlers.ts`, the same for every remedy (section 3).

**Corrections made after the scores, by review.** The judge read sections 1 to 3 without them. The
compiler refuses a channel that `main.ts` imports and does not register, so a line removed is caught
without a test (1.1, 1.3, 3.1): the tie remedy (c) adds is narrower than the judge was told, which
bears against (c). A new channel that `main.ts` never imports is still caught at build only by (c).
A preload's line may name fewer arguments than its type, and a member written through a spread is
not checked (1.1): no remedy changes either. Only a member at a bridge's top level changes a key
list (1.1, 2.1). The gate's secret scan reads these files (1.3). One order inside `main` would be
caught by the specs, though none names it (1.4). Under (b) a line that asks the other page's caller
check does not compile, which 2.2 as the judge read it did not say: that favours (b). None of these
favours a remedy that scored below (b), and nothing was scored again.

**One part dropped after the scores.** The sketch the judge scored (2.2) has a fifth part,
`holdQuit`, with the quit's two flags as its locals. `stopping` and `stopped` are the only `let`
bindings of `main`, and a restructure changes no owner of a mutable binding
(`standards/spec-driven.md`, "Refactor slices"). So the chosen design leaves the quit's wiring a
statement of `main` (section 5). No reason the judge gave rests on that part: question 1 is about
the two page parts, and on question 4 fewer statements move. The design without it was compiled
the same way as the sketch; it was not scored again.

**Two questions asked apart from the scores.** Whether the three opening runs of `main` and its
two short app events should be parts too: they stay statements. They are a few lines each, their
point is that they come first, and a function for one would only make sense called in sequence
and would exist to shorten `main`. Whether the keyboard verb as specced fits what the section
fixes: it does not, whatever remedy is chosen. One registration that answers two pages, with
`senderIs` asked inside `steamKeyboard.ts`, asks neither `fromGame` nor `fromLauncher` for its own
page. It needs a channel and a registration for each page and a handler told `trusted`; one
handler can still hold the single pending request.

## 5. The chosen design: (b)

`main` is an outline. What must happen before the app is ready stays as its opening statements,
and its three app events stay statements; the rest is four functions of `main.ts`, each taking
what it reads: `listedWorlds`, `gameBridge`, `launcherBridge` and `openFirstWindow`. A verb is
built and registered in its page's part, the registration directly under the construction. The
contract is the sketch of 2.2 with those names and shapes, and with the body of `holdQuit` where
that sketch calls it (section 4). `main` is then 62 lines.

### 5.1 Module map

No module is added and none changes what it imports. `desktop/electron/src/main.ts` stays the
Electron app's composition root, and a file no unit test imports.

### 5.2 Who owns what

No module-level binding of `main.ts` changes owner (`world`, `naming`, `clientFiles`,
`pinnedSessions`, `launcherWindow`, `gameWindow`, `hosted`, `playing`, `hasher`, `quitting`,
`creating`). `main`'s fifteen locals:

| Local of `main` today | After slice 1 |
| --- | --- |
| `loadSteam`, `account`, `privileges` | locals of `main` |
| `worlds` | a local of `main`, built by `listedWorlds()`, read by the quit and handed to `launcherBridge` |
| `stopping`, `stopped` | locals of `main`, as today: the two `let` bindings, which the quit alone reads and writes |
| `fromGame`, `openExternal`, `saveFile`, `accountToken`, `worldTicket` | locals of `gameBridge` |
| `fromLauncher`, `worldBusy`, `openPrivateWorld`, `officialServer` | locals of `launcherBridge` |

A `const` moves with the one part that uses it. `account`, which both page parts read, and
`worlds`, which the quit and the launcher's part read, stay `main`'s. No mutable binding changes
owner, of the module's or of `main`'s.

### 5.3 `main` and each layer: the row that reshapes it, or why it is left alone

| Layer or function | Ruling |
| --- | --- |
| `main` | **Slice 1** reshapes it into the outline of 2.2. Its three opening runs and its three app events are left alone as statements (section 4). |
| `bridge.ts` | Left alone. It is the first layer and the contract between a page and a shell; an optional member is how a shell that lacks a verb is typed. |
| `channels.ts` | Left alone: seventeen constants, one for each function. The record that would tie a channel to its registration is remedy (c), which scored last. What checks that a channel has a registration stays the compiler's error for an import `main.ts` never reads, and the end-to-end test that calls the verb. |
| `launcherPreload.ts`, `gamePreload.ts` | Left alone: each line passes on the arguments it names and nothing else, which is the boundary. What the compiler does not hold a line to (1.1) is a finding (section 9), and no remedy scored here changes it. |
| `bridgeHandlers.ts` | Left alone: each factory already has one member for each verb, and a handler's checks are the boundary. `worldsHandlers` and its sibling factories are not lifted apart: their methods share closures (`inFlight`, `listed`, `closed`, `act`) that would then pass through every one. |
| `shellHost.ts`: `ShellHost`, `VERBS` | Left alone (section 7 says why no type ties them to `ShellBridge`). |
| `openListed`, `openHosted` | Left alone: a world's opening, not a verb. Each replayed commit added an option there, and each is one sequence. |
| `playListed`, `admitWhenConnected`, `knockAtDoor` | Left alone: one job each. |
| The Tauri app's four commands | Left alone (5.4). |

### 5.4 What the plan decides

- **Which orders inside `main` a spec under `desktop/e2e/` asserts.** None names one (1.4). One
  would be caught all the same: by Electron's documentation the schemes declared late are
  refused, and every spec that loads a page then fails. Of the orders handlers are built in, the
  language enforces two (`worldBusy` and `worldTicket` are read at once). Every order stays: slice 1
  lifts each statement as it is and keeps each call into Electron in today's place. What moves is
  the construction of a handler past another verb's registration, and no factory acts when it is
  called.
- **Whether the parts of (b) can take `main`'s local bindings without becoming cosmetic
  splitting.** Yes, as they are cut here. The parts take two of `main`'s locals between them:
  `account` (both page parts) and `worlds` (`launcherBridge`). Each is read in more than one
  place, so it cannot be a local of one part. Every handler, each caller check and `worldBusy`
  becomes a local of the one part that uses it, and is not passed. That a part can already read
  the module-level bindings is why this works: `listedWorlds` and `openFirstWindow` take nothing.
  A part cannot take a `let`, so the quit, which owns two, is not a part. The cut would be
  cosmetic splitting if a part were handed a handler only it registers, or a module-level binding
  as a parameter, or if the three opening runs became functions.
- **Whether the Tauri shell's four commands take the same answer or stay as they are.** They stay.
  A command there has no construction apart from its registration: it is one function in
  `src-tauri/src/main.rs` that asks `from_window` itself and reads the app's one `Shell` state,
  and the four are registered by one macro call in the same file. So the two lines this plan
  brings together are already one. No verb is specced for that app: the Steamworks spec says no
  slice edits `desktop/tauri/` and that it offers none of the new verbs.

### 5.5 Where the next verb lands

| The change | Where it is written |
| --- | --- |
| A verb of one page, whose handler nothing else reads | Its type in `bridge.ts`; for the game page also `ShellHost`, `VERBS` and the port that calls it. Its channel in `channels.ts`. Its line in that page's preload. Its handler's factory in `bridgeHandlers.ts`, or in a module of its own where it holds something of another module's (the Steam keyboard), told `trusted` first either way. In `gameBridge` or `launcherBridge`: its construction, and directly under it its `ipcMain.handle` line, which names what it passes on and asks that page's caller check. For a member at the bridge's top level, the key lists in `desktop/e2e/shell.spec.ts` and, for the game page, `desktop/e2e/steam.spec.ts` (that one alone for a verb only a build with world tickets has). |
| A verb whose handler two pages share, or an app event reads | The handler is built in `main`'s outline and handed to each part that registers it, as `worlds` is. Each page has a channel and a line of its own. The same holds for a closure a second part comes to need, such as `worldBusy`. |
| A verb of `worlds` | Its member in `worldsHandlers`, its dependencies in `listedWorlds`, its line in `launcherBridge`. |
| A verb a preload answers itself (the overlay's state) | No line in either page's part. Its state is wired where the main process produces it (for the overlay, the Steam run of `main`) and where a window is created (`openGame`, `openLauncher`). |
| A verb some builds lack | As its spec says. The three specced verbs are present in every build and answer `false` or `unavailable`; the world ticket's channel stays unregistered where the build names no account service for worlds. |
| Something that must happen before the app is ready | A statement of `main` above `listedWorlds()`, under a comment that says why it comes first. |
| Something done once the app is ready | `openFirstWindow`. |
| Something a quit waits for | The `before-quit` statement of `main`. |
| Another app event | A statement of `main` beside the three. |

Slice 1 deletes this file. What stays is the decision's entry in `docs/DECISIONS.md` and the
comment above each part.

## 6. Slices, in order

One slice. It is bound by `standards/spec-driven.md` section "Refactor slices": behaviour, every
asserted value, the order of every side effect and every signature stay as they are, and a defect
met on the way is reported, never fixed in the slice. It deletes its row, and with it this file.

| # | What | Kind | Tier | Size |
| --- | --- | --- | --- | --- |
| 1 | `main` is an outline | restructure | hard | M |

1. **`main` in `desktop/electron/src/main.ts` is an outline of its named parts.** Restructure.
   - Symbols: `main`, reshaped where it stands. New private functions of the same file:
     `listedWorlds`, `gameBridge`, `launcherBridge` and `openFirstWindow`, and the type alias
     `ListedWorlds`.
   - The shape it leaves: the outline of section 5 and the owners of 5.2. `main` holds its three
     opening runs as statements, then `const worlds = listedWorlds();`, the three app events as
     they are (the quit with its two flags), `gameBridge(account);`,
     `launcherBridge(account, worlds);` and `app.whenReady().then(openFirstWindow)` with today's
     `catch`. In each page's part a handler's construction stands directly above its
     registration, and the registrations are in today's order. The world ticket's two statements
     stay two. Every statement is lifted as it is. Confirm at merge: each of the four parts is a
     function in `main.ts` that `main` calls; `main` takes and returns nothing as at the base;
     the file exports nothing as at the base; no other production file is in the diff; this
     plan's row and file are gone.
   - Tests. None is added. No control flow is rewritten, so no part needs a test shown failing,
     and every statement is lifted as it is, which `standards/testing-tdd.md` leaves to the
     compiler and the suites that already reach the function. A tester still works first: it
     reads the parts against the table of 1.4, and adds a test only for reshaped behaviour of a
     protected category that no test reaches at any level. The two registrations with no
     end-to-end test are not that: their handlers have unit tests, and the compiler refuses
     either line removed. The suites that already reach `main` are the seven spec files that
     start the app (1.3). The gate is `just desktop-test`, `just desktop-e2e electron` with no
     argument (the world-ticket build first, then the plain one) and `just ci`.
   - Pins: none. No test reads `main.ts` as text, and no mutation run covers TypeScript.
   - Touches: `desktop/electron/src/main.ts`, `docs/DECISIONS.md` (the two sentences of this
     plan's entry that point at this file), and this file. `ARCHITECTURE.md` names no statement
     of `main`.
   - Order: before the three specced verbs, so each lands on the outline (5.5); built after them
     it lifts their lines with the rest. It does not run beside another slice that edits
     `main.ts`.

### 6.1 What the three specced verbs' contracts need

The choice needs the keyboard verb's contract changed, and all three slices' file lists widened.
These are edits to the harness's `M21b-3-steamworks-shell.spec.md`, which this repository does
not hold; each is filed as a note for whoever sections those slices, and is owed before the
slice it names is built.

- **The game page's keyboard verb (sws-7).** Its handler is told `trusted` by its registration,
  which stands behind `fromGame` in `gameBridge`; `steamKeyboard.ts` does not ask `senderIs`.
  The refusal of a frame that is not its window's main frame is then shown as each built verb
  shows it: by the handler's unit test with `trusted` false and by `senderIs`'s own tests. No
  test asserts the line that joins the two, as for the seventeen (section 9).
- **The launcher's keyboard verb (sws-8).** It has a channel of its own, so `channels.ts` joins
  its files, and a line of its own behind `fromLauncher` in `launcherBridge`. The handler's
  construction moves from `gameBridge` into `main`'s outline and is handed to both parts, which
  is how one handler holds the one pending request.
- **The key lists.** `overlayOpen` (sws-6) and both keyboard verbs are members at a bridge's top
  level, so each slice's files gain `desktop/e2e/shell.spec.ts`, and the game page's two gain
  `desktop/e2e/steam.spec.ts`.
- **The overlay's state (sws-6)** needs no change of contract: it has no handler and no line in
  either part (5.5).

## 7. What this plan does not offer

- **Remedy (a), the row, as the remedy or beside (b).** It scored one point below (b) and is the
  remedy left if (b)'s question 1 is overturned (section 4). It is not a second slice here. A
  list in a document demands nothing of the next author, and this document's own lists show it:
  none of the five slices that added a verb edited `desktop-shells.md`, which still lists three
  functions of seventeen. (That was found after the scoring; it counts against (a), so it does not
  change the order.) The game page's list is corrected by the overlay slice, which is told to.
- **Remedy (c), the records, alone or with (b).** The tie is real: the compiler already refuses a
  channel `main.ts` imports and does not register, and not one that only a preload imports. Its cost
  is a loop and a mapped type in a file no unit test imports, in place of seventeen statements that
  read at sight, with an exception to write for the first verb a preload answers itself.
- **A helper that hands a handler whatever the page sent**, or one that asks the caller check on
  every listener's behalf and hands on `trusted`. With the check taken out, a listener would only
  rename its arguments and the next author would pass the handler itself. The section fixes both.
- **One nested record of channels for each page.** Its walk needs two casts (2.3).
- **`main`'s statements put in another order, with no part**: each handler directly above its
  line. It gives the adjacency without a new function. Both pages' lines then stay in one body
  with either caller check in scope, and a page's wiring has no name. The section does not list
  it and it was not scored.
- **Functions for the opening runs or the two short app events** (section 4).
- **A function for the quit** (`holdQuit` of 2.2). Its two flags would change owner, which a
  restructure may not do, and a part cannot be handed a `let` (section 4).
- **The worlds handlers built inside the launcher's part.** The quit reads them and is wired
  before any channel; either the quit would move below the registrations or the part would hand
  them back for it. Both change an order of side effects or make the part do two jobs.
- **One block for the world ticket** (`if (WORLDS !== null) { … }` around its construction and
  its registration). It reads better and rewrites control flow that no test asserts in a build
  with no account service for worlds.
- **`account` or a handler as a module-level binding**, or **the page parts in a module of their
  own.** The first changes an owner; the second is a move as the remedy, and the parts read
  module-level bindings and functions of `main.ts` (`gameWindow`, `launcherWindow`, `world`,
  `naming`, `hosted`, `openGame`, `knockAtDoor`, `officialAddress`) that the move would have to
  hand over or export.
- **A type that ties `ShellHost` to `ShellBridge`.** The two differ on purpose in what a member
  is (the shell types its answer; the client reads `unknown` and checks it), so only the names
  could be compared, and for one shell of two: the Tauri app's bridge is a script. A verb in one
  list and not the other already fails where it is used. The port that calls it does not compile
  without the member of `ShellHost`; without the name in `VERBS` the port gets no function, and
  the verb's tests that go through `readShellHost` fail; and the preload's object does not
  compile with a member `ShellBridge` lacks, unless the member is written through a spread (1.1).
  (Each tried on a scratch copy.)
- **A test that reads `main.ts` or `channels.ts` as text** to count registrations. It would name
  code by where it lives, which `docs/refactors/test-pins.md` removes.
- **The same reshaping for the Tauri app** (5.4).
- **A new end-to-end test in the slice**, for `copyInvite` or for a caller check. A lift of
  statements earns none under `standards/testing-tdd.md`; the gaps are findings (section 9).
- **An edited assertion, a widened mock or a deleted test.** The slice needs none.
- **A change to a result, an error value or an order of side effects.** The shape of section 6
  keeps each.

## 8. Earlier plans

- **`docs/refactors/client-join.md`**, the join gate's plan, made under the same rules (decision "A
  connection's join decision is a pure function in `net/joinGate.ts`; the connection reads the facts
  and carries the answer out"). Followed: the rubric, its tie-break and the scoring before the
  choice; a fourth sketch for two remedies together; one slice; the row deletes the file. Different:
  that plan's slice adds tests and this one adds none, since it rewrites no control flow. There the
  outline scored last and was called cosmetic splitting, because a part of the snapshot handler that
  takes what it reads takes most of the gate's bindings. Here the parts take two of fifteen locals
  between them, and the outline scored first. There the remedy pulled a decision out into a pure
  function with its own test; `main` decides nothing a function could return, because it builds and
  registers. That plan's remedy carries a compiler's tie (`satisfies never` after a switch); here
  the compiler's tie is remedy (c), and it scored last because nothing but the end-to-end specs can
  run what it rewrites.
- **`docs/refactors/desktop-shells.md`.** Followed: each shell keeps its bridge adapter and its
  process wiring, and nothing of the chain moves into `shell-core`. Its section 2 row and its
  lists of the bridge are not edited by this plan's slice (section 7).
- **`docs/refactors/client-platform.md`** section 1.5 (decision "The client reaches its host
  through ports cut where a second host needs one; a shell supplies them through one page
  global"). Followed: a bridge function validates in the shell's own process and trusts nothing
  the page sends, and the page reads the bridge through `readShellHost`. Neither changes.
- **`docs/refactors/client-shell.md`** (decision "Code leaves `client/src/main.ts` into owner
  modules under `client/src/shell/`; `main.ts` stays the composition root"). That plan gives the
  client's `main.ts` module-level owners in other files. The shell's `main.ts` keeps its bindings
  where they are; only locals of `main` move, each into the part that uses it.
- **`docs/refactors/test-pins.md`.** Followed: no check that reads source as text is added.
- **`docs/refactors/account-checks.md`, `tactics-content.md`, `combat-carried-rules.md`,
  `idle-tick.md`.** Nothing in them bears on `desktop/electron/src/main.ts`.

## 9. Not measured, and findings

- Nothing of the chosen design was run. It and sketch (b) as scored were each written out whole on a
  scratch copy and compiled with `desktop/`'s compiler settings; neither was linted, built or
  started. Sketch (c) was compiled the same way, with four edits that it is meant to refuse. (b) and
  (c) together was not compiled.
- "None found" for a test of `worlds.friends.hosted` and `worlds.friends.copyInvite` is a search
  of `desktop/e2e/`, not a run with the line removed.
- Three things are Electron's documented behaviour and were not run here: it refuses
  `registerSchemesAsPrivileged` once the app is ready; a second `ipcMain.handle` on one channel
  throws; `ipcRenderer.invoke` on a channel with no handler rejects.
- Whether a driver step can load a launcher while a listed world is being played, which a test of
  `worlds.friends.hosted`'s answer needs, was not tried.
- Findings, none of them slice 1's to fix:
  - No test asserts a registration's caller check, and `worlds.friends.hosted`'s answer is
    asserted by none (1.3, 1.4).
  - `desktop-shells.md` sections 3.2 and 4 list three of the seventeen functions (1.1). The
    overlay slice is told to add the game page's; nothing is told to add the launcher's.
  - The three specced verbs each add a member to an object whose keys `shell.spec.ts` or
    `steam.spec.ts` asserts, and none names those files (1.5).
  - The keyboard verb as specced does not fit what the section fixes (section 4, 6.1).
  - A preload's line that names fewer arguments than its type compiles, so a dropped argument is
    caught only by that verb's tests, and a member written through a spread is not checked
    against the bridge type (1.1).
  - In the Tauri app nothing compares `COMMANDS` with the list in `generate_handler!` (1.3).
  - The `: unknown` on a listener's parameters is kept by hand (1.3).
