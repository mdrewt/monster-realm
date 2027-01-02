# Desktop shells: two apps from one client

The operator asked for both an Electron app and a Tauri app that host the unchanged web client,
built so that two apps are little more work than one, and for a like-for-like comparison of them
afterwards (monster-realm#1063, 2026-12-21). This file is the plan they are built to: where the two
apps and the code they share live, what each shell keeps for itself, how each is driven end to end,
and which graphics backend and Steam-overlay surface each uses on Windows, Linux and macOS. The
shared core, the launcher, the Electron app and the Tauri app are built (`desktop/`); the Tauri app
holds its Steamworks binding and overlay surface on Windows alone (section 6).

It stands on the overlay record and the two measurements of `docs/local-play.md` section 2, on the
host seam and the shell bridge of `docs/refactors/client-platform.md`, and on two decisions in
`docs/DECISIONS.md`: "The desktop shell is Electron; a preload script hands the client its
connection", which the comparison kept (`docs/local-play.md` section 2), and "The client reaches its
host through ports cut where a second host needs one; a shell supplies them through one page
global". A claim about a shell that was not run here says "read" and names its source, or says
"not measured". What is read of Tauri's source is its `dev` branch, which is not necessarily the
2.13.1 release the overlay probe was built with. Section 9 collects everything a build must
measure before it relies on it.

## 1. Layout

```
desktop/
  shell-core/        Rust crate, a member of the root workspace: every rule a shell enforces in
                     its own process, and the vectors that state the expected answers
  shell-core-wasm/   Rust crate: shell-core's functions exported for Node (wasm-pack, target
                     nodejs), as client-wasm exports game-core for the browser
  launcher/          TypeScript: the world entry and the shell's own page (the address form),
                     built by Vite
  electron/          the Electron app: main process, two preloads, window and protocol wiring,
                     its Steamworks binding
  tauri/             the Tauri app: src-tauri (a Cargo workspace of its own), its initialization
                     scripts and capability files, and on Windows its Steamworks binding and
                     overlay surface (section 6)
  e2e/               one end-to-end spec, the driver interface it is written against, and a
                     driver per shell
  package.json       one npm package for everything TypeScript under desktop/, with one lockfile
```

`desktop/tauri/src-tauri` declares a workspace of its own and the root workspace excludes it: it
links the system webview's libraries, which `just ci` must not need. It depends on `shell-core` by
path, and its lockfile is a second one for the dependency audit to read. `shell-core` and
`shell-core-wasm` are root members, so `just ci` lints and tests them with the other crates.
`just desktop-tauri-lint`, `just desktop-tauri-test`, `just desktop-tauri-package` and
`just desktop-e2e tauri` reach the Tauri app.

The client is not moved and not forked. Both apps serve `client/dist`, the production bundle
`vite build` writes, byte for byte.

## 2. What is shared, and what each shell keeps

| Concern | Written once, in | Electron's own part | Tauri's own part |
|---|---|---|---|
| Is this address acceptable, and why not | `client/src/net/connectionConfig.ts` (`resolveConnectionConfig`), imported by `desktop/launcher/src/worldEntry.ts`; never copied | the main process imports `worldEntry.ts` and resolves again before it opens a world | none: the launcher page and the client page run it (section 3.2) |
| The address form | `desktop/launcher/` (one page, both shells) | serves it on the launcher scheme | serves it on the launcher scheme |
| The shell document for a typed address | `shell-core`: `private_document(uri, db)` | hands the result to the game window's preload | puts `document_script`'s text in the game window's initialization script |
| Which request a scheme answers, and with what type | `shell-core`: `served_file(path, files)`, `content_type(name)` | `protocol.handle` calls `answer_request`, which calls them, and reads the file | `register_uri_scheme_protocol` calls `answer_request` and returns the embedded file |
| The response headers | `shell-core`: `world_origin(uri)`, `content_security_policy(origin)`, `launcher_policy()`, the fixed headers, `connection_allowlist()` | sends the headers `answer_request` returns, the `Connection-Allowlist` among them (`Site.allowlist` set) | sends the headers `answer_request` returns, with no `Connection-Allowlist` (`Site.allowlist` unset) |
| The bridge's functions and their checks | names and argument types in `desktop/launcher/src/bridge.ts`; checks in `shell-core`: `external_open_allowed(url, since_last_ms)`, `saved_file_refusal(name, mime_type, byte_len)` | a preload exposes the functions; `ipcMain` handlers call the checks, then the system browser or a save dialog | an initialization script defines the functions; commands call the checks, then the system browser or a save dialog |
| The scheme names | `shell-core` constants | | |
| End-to-end checks | `desktop/e2e/shell.spec.ts` | `desktop/e2e/electronDriver.ts` | `desktop/e2e/tauriDriver.ts` |

The two page globals keep their one definition in the client (`SHELL_CONFIG_GLOBAL` in
`client/src/net/shellDocument.ts`, and the bridge global beside the hand-off port). `shell-core`
writes the document's name into `document_script`, and a test in `desktop/` fails when the crate's
text and the client's constant differ.

Each shell keeps four things: its **windows** (creating them, the refusals of section 4), its
**bridge adapter** (how a page function reaches the shell's process), its **process wiring** (the
scheme handlers, the user-data directory, quitting), and its **Steamworks binding** (`steamworks.js`
in Electron's main process; in Tauri's Rust process, on Windows, the `steamworks` crate with the
overlay surface Tauri needs, section 6). Nothing in that list decides whether an address, a path,
a link or a save is acceptable.

## 3. The shared core

### 3.1 `shell-core`: the rules, as one Rust crate

Pure functions with no I/O, no clock and no global state. Tauri links the crate. Electron's main
process loads `shell-core-wasm`'s Node build, which Node instantiates when the module is required,
so the functions are available before the app is ready.

- **`served_file(path, files) -> Option<index>`.** `files` is the list of file names one scheme
  may serve, made from that scheme's bundle directory when the app is built or started; the
  handler picks the list, and the policy, by the request's scheme, so the launcher scheme never
  answers with a file of the game's and the game scheme never with the launcher's. `path` is the
  request's path as the webview sent it, without its query. The answer is the entry equal to
  `path` without its leading `/`, compared byte for byte with no decoding and no normalization;
  `/` alone is `index.html`. `shell-config.js` is refused even when it is in the list, so the hook
  of section 4 is the only source of the document. Everything else is `None`, which the shell
  answers with 404. A `..` segment, a percent-encoded one, a backslash, a doubled slash and an
  absolute path are refused because none of them is a name in the list; no path is ever joined to
  a directory from the request's text. A name `content_type` has no type for is refused too. A
  bundle file whose name is not plain ASCII without spaces could never be requested under "no
  decoding", so the app's start fails on one, and on a file with no type (Vite's hashed names are
  plain).
- **`content_type(name) -> Option<&str>`.** The type for a served name, from a fixed table of the
  extensions a bundle holds (`html`, `js`, `css`, `wasm`, `png`, `json`, the font types). A name
  outside the table is not served. Every response also carries `X-Content-Type-Options: nosniff`
  and `permissions_policy()`: each powerful feature the client does not use, allowed for no
  origin. The header has no form that denies everything, and the client reads gamepads, so
  `gamepad` is not in the list.
- **`world_origin(uri) -> Result<WorldOrigin, Refusal>`.** The scheme is `ws` or `wss` in any
  letter case; the host a name of labels in `[A-Za-z0-9-]` that start and end with a letter or
  digit, or an IPv4 address as four decimal parts; the port, when the `:` is there, a number from
  1 to 65535 with no leading zero. The answer is
  `scheme://host[:port]` written again from those parts with the scheme and host in lower case and
  the port as typed. The client's resolver accepts more than this: a host holding `;`, `,`, `'` or
  `*`, which the URL parser allows, a name in another script, an empty port, an IPv6 address in
  brackets, and the numeric spellings a URL parser reads as an IPv4 address (`0x7f.1`, `127.1`,
  `2130706433`), which the client would dial under another text than the policy holds. This
  function refuses those. Only it makes a `WorldOrigin`, so a policy never holds unchecked text. The origin is written into a policy, where such
  characters end a directive or widen a source, and where a host source has no form for a
  bracketed address (read: the grammar of CSP Level 3; not tried in a webview), so a world at one
  could only be allowed by scheme, which allows every server. A refused origin never becomes a
  policy with the world left out: no window opens. A world on IPv6 is joined by a name.
  `openWorld` returns the refusal's reason and the launcher shows it, as it shows the resolver's.
- **`content_security_policy(origin) -> String`** for the game page, and **`launcher_policy()`**
  for the launcher page. The game page's policy is the least the unchanged client was measured to
  run under (`docs/local-play.md` section 2, load p5):
  `default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; style-src-attr
  'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self' <origin> <http origin>;
  worker-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src
  'none'`. `connect-src` names the page's own origin, which the wasm module is fetched from, and
  the world's server under both of its schemes, and nothing else: `<http origin>` is the same host
  and port over `http:` (`https:` for `wss:`), where the SDK exchanges a kept reconnect token
  before it opens the socket (measured by the Electron app's end-to-end run: without it a relaunch
  never reconnected). The launcher page runs no wasm and opens no connection:
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self';
  connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src
  'none'`. Under Electron, and under Tauri on Linux, both policies are measured on the app's
  schemes, where `'self'` matches the custom-scheme origin (`docs/local-play.md` section 2, "The
  Tauri app on its own schemes"); the launcher page is written to pass its policy, with no wasm, no
  `style` attribute and no worker. Under Tauri on Windows the game policy is measured too:
  `'self'` matches `http://mr.localhost` (`docs/local-play.md` section 2, "The Tauri app on
  Windows"). Not measured on macOS: if WKWebView does not match `'self'` to its custom-scheme
  origin, the functions take the page's origin and write it in `'self'`'s place.
- **`private_document(uri, db) -> String`.** The JSON of
  `{"connection":{"uri":…,"db":…,"kind":"private"},"host":"desktop"}`. It takes two strings, so no
  input reaches `kind` and no other field exists to carry one. Later kinds (`local` for a world the
  shell hosts, `official` for the Steam sign-in) are functions of their own, added by the work that
  needs them.
- **`document_script(json) -> String`.** The text of the script that defines the document as a
  frozen, non-writable, non-configurable own property of the page global. The document's JSON is
  carried as a JSON string literal handed to `JSON.parse`, so no character of an address is ever
  script text. Its vectors hold a quote, a backslash, `</script>`, U+2028 and a NUL in each field.
  Only Tauri injects it; Electron's preload passes the parsed object to `contextBridge`.
- **`external_allowed(url) -> bool`.** True when `url` is, character for character, a member of
  the crate's allow-list. The list holds the one address the client opens today, the Steam store's
  (`OWNERSHIP_STORE_URL` in `client/src/ui/claimModel.ts`); a test in `desktop/` fails when the
  client's constant is not a member.
- **`answer_request(method, url, site) -> Answer`, `bundle_file_refusal(name)` and
  `external_open_allowed(url, since_last_ms)`.** The status, the file index and the headers a scheme
  answers a request with (`Site` is the scheme's file list, its policy and whether its answers
  carry the `Connection-Allowlist` header); the refusal of a bundle file name a request could never
  match or that has no content type, which stops the Tauri app's build and the Electron app's
  start; and `external_allowed` plus a one-second gap between two opens (`OPEN_EXTERNAL_GAP_MS`).
  Both apps call these, Electron's main process through the wasm build, which hands
  `answer_request`'s headers over as one flat list of names and values. The wasm build exports
  neither `external_allowed`, which no shell calls by itself, nor `document_script`.
- **`connection_allowlist() -> &str`.** The value of the `Connection-Allowlist` header, which
  `answer_request` adds for a site that asks: `("*://*:*");redirects=allow`. Chromium blocks WebRTC
  in a page whose response carries the header without `webrtc=allow`, and that is its whole use
  here: the one pattern matches every address, so which address a page may reach stays the
  policy's `connect-src` (`docs/DECISIONS.md`, "The Electron app stops WebRTC with a
  `Connection-Allowlist` header that lists every address").
- **`saved_file_refusal(name, mime_type, byte_len) -> Option<Refusal>`.** The name is at most 100
  bytes of `[A-Za-z0-9._-]` that start with a letter or digit and end in `.json`, with a stem that
  is not a Windows device name, so a page cannot have the dialog suggest a name the system would
  run; the type is the one the client writes (`application/json`); and the size is at most 32 MiB.
  The shell then shows a save dialog with the name as its suggestion and writes only to the path
  the player picks.

`desktop/shell-core/vectors/` holds the inputs and expected answers of every function as JSON:
request paths against a file list (the `..`, encoded, backslash and absolute cases live here,
because a webview resolves most of them before a handler sees the path), addresses against origins
and refusals (among them every kind of address the resolver accepts and this crate refuses),
origins against policy text, links against the allow-list, saved-file arguments. `cargo nextest`
runs every file against the crate, and `vitest` runs the files of the functions the wasm build
exports against that build, which is also the test of Electron's binding (`document_script.json`,
`overlay_open.json` and `steam_app_id.json` run against the crate only). If the crate is ported to
TypeScript, the vectors are the port's oracle.

### 3.2 `desktop/launcher`: the world entry and the shell's page

- **`worldEntry.ts`** turns what the player typed or pasted into `{ uri, db }` or a refusal with
  its reason. It refuses any input that carries a `kind` or a `telemetry` field, then asks the
  client's resolver whether `{ connection: { uri, db } }` is acceptable in a production build
  (`resolveConnectionConfig(doc, false)`, imported from `client/src/net/connectionConfig.ts`) and
  returns the resolver's message when it is not. The two strings it returns are the resolver's
  (trimmed), not the raw input. It builds no document: `private_document` does. Its property test
  is the one the Electron app's spec asks for: no input yields anything but a refusal or exactly
  the two strings.
- **The launcher page** is the address form: two fields and two buttons, moved between with the
  arrow keys, submitted with Enter, closed with Escape. It imports `worldEntry.ts`, shows the
  reason for a refused address, and calls one function of the shell, `openWorld({ uri, db })`,
  which the shell exposes to the launcher window and to no other, and which answers with a refusal
  the page shows or opens the game window. The page keeps the addresses it has opened in its own
  origin's `localStorage` and offers them again, so "the same entry" after a restart is one of
  those; the shell's process stores no world in this plan. The world list and world settings of
  later work are pages of this package.
- **`bridge.ts`** declares the two page globals a shell sets and the types of their functions.
  The launcher's: `openWorld(entry, password)`; in the Electron app also `worlds` (`list`,
  `create`, `open`, `remove`, `telemetry`, and under `friends`: `hosted`, `status`, `open`,
  `close`, `copyInvite`, `showGame`), `official` (`offered`, `open`), `messages` (`next`, `onHeld`),
  `overlayOpen()` and `showKeyboard(field)`. The game page's shell bridge: `openExternal(url)` and `saveFile(file)`; in
  the Electron app also `accountToken()`, `overlayOpen()`, `showKeyboard(field)` and, in a build
  that names an account service for worlds, `worldTicket()`. `overlayOpen()` is the one function a preload answers itself, from what the
  main process told its window. Functions and plain data only.

**Where the resolver runs.** In Electron: in the launcher page, again in the main process before
the window opens, and again in the client page when it boots. In Tauri: in the launcher page and
in the client page; the Rust process cannot run TypeScript. What the Rust process checks itself is
everything it acts on: `world_origin` for the policy, `private_document` for the kind, and
`document_script` for how the two strings reach the page. So the difference is narrow. A launcher
page made to send an address the resolver refuses but `world_origin` accepts (a `db` outside its
character set, a path without its trailing `/`) gets, under Tauri, a game window whose client
refuses the document at boot and connects to nothing, where Electron opens no window. An address
the resolver accepts is one the player could have typed. The end-to-end spec asserts both
outcomes. Copying the resolver's rules into Rust to close the difference is ruled out: the rules
would then be written twice.

### 3.3 What the client gains

The client reads the shell bridge the way it reads the shell document: once, as an own property of
the page global, and a verb the bridge does not hold runs the browser's code
(`docs/refactors/client-platform.md` section 1.5). The reader ignores a member it does not know.
That reader, and `platform/handoff.ts` calling it, are new behaviour of the client and are built
by the Electron app's slice with the first bridge. They are not an extraction (section 8).

## 4. Each shell

Both shells open two kinds of window and never load one kind's page in the other's webview.

| | Launcher window | Game window |
|---|---|---|
| Scheme | `mr-shell` | `mr` |
| Page | `desktop/launcher/dist` | `client/dist` |
| Page global | the launcher bridge (`openWorld`; in the Electron app also `worlds`, `official`, `overlayOpen` and `showKeyboard`) | the shell document and the shell bridge |
| Created | at start, and again when the game window closes; it is closed while a world is open, so its process costs a weaker machine nothing during play | when a world is opened, with that world's document and policy fixed for the window's life |

The two schemes are two origins, so the launcher's storage and the game page's (which holds the
device-kept reconnect tokens) are separate. Under Electron the origins are `mr-shell://app` and
`mr://app`. Under Tauri they are `mr-shell://localhost` and `mr://localhost` on macOS and Linux
(measured on Linux, `docs/local-play.md` section 2, "The Tauri app on its own schemes"; read for
macOS, `tauri` 2.13 docs), and `http://mr-shell.localhost` and `http://mr.localhost` on Windows,
where WebView2 serves a custom scheme that way (measured for `mr`, `docs/local-play.md`
section 7). "The app's own scheme"
in a criterion means these origins; anything that compares an `Origin` header takes the shell's
value, not the text `mr://`. Every world's page shares the game origin, and so its storage: a
script that ran in one world's page could read the token of another (section 8, findings).

How each shell meets what the Electron app's spec asks for, by the same names:

| Requirement | Electron | Tauri |
|---|---|---|
| The document is an own, non-writable property of the page global before the client's module script runs | the game preload calls `contextBridge.exposeInMainWorld` (the hook is measured, `docs/local-play.md` section 2) with the document the main process gave the window in `additionalArguments`; that route from the main process to the preload is asserted by the end-to-end spec | `initialization_script` runs `document_script`'s text (measured on Linux: it runs before any page script, and the end-to-end spec asserts that the client boots from the document it defines; on Windows the document is the same non-writable, frozen property and the client boots from it, the order not read directly; read for Windows and macOS, `tauri` 2.13 docs: before any page script on every navigation of the main frame) |
| A hardened page | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`, `webviewTag: false` | the page has no Node; `withGlobalTauri` is off; the app's commands are listed in `AppManifest::commands` so that none is callable without a grant (a command not listed there is callable from every window: read, Tauri's capabilities guide); the game window's capability file grants the bridge's commands and no core or plugin permission, and no plugin is linked |
| Navigation or redirect off the app's scheme is refused | `will-navigate` and `will-redirect` cancelled unless the target is the window's own origin | `on_navigation` returns `false` unless the target is the window's own origin |
| `window.open` is refused | `setWindowOpenHandler` denies | `on_new_window` denies (measured on Linux: `window.open` returns nothing) |
| A webview cannot be attached | `webviewTag: false`, and `will-attach-webview` cancelled | the system webviews have no such element; frames are refused by the policy's `default-src 'none'` |
| Every permission request is refused | `setPermissionRequestHandler` and `setPermissionCheckHandler` answer no | `on_permission_request` answers deny (Tauri's builder exposes it); on Linux the app also denies WebKitGTK's own permission-request signal and switches `enable-webrtc` and `enable-media-stream` off. Measured on Linux (`docs/local-play.md` section 2). On Windows `Notification.requestPermission()` answers `denied` and nothing else was asked; WebRTC is not switched off there (`RTCPeerConnection` exists in the page). Not measured on macOS, in particular the answer with no handler of the system's own |
| A peer connection reaches no address | every response of both schemes carries `connection_allowlist()`'s header, under which Chromium blocks WebRTC, and the windows set `disable_non_proxied_udp`. Measured on Linux (`docs/local-play.md` section 2): the end-to-end spec opens peer connections in the launcher page, the game page and a frame of it, naming a TCP and a UDP listener it owns, and nothing arrives; a script that opens one in a frame ends the page's process | on Linux `enable-webrtc` is off and the page has no `RTCPeerConnection`. On Windows it has one and the app does nothing about it: it sends no `Connection-Allowlist`, which was not measured in WebView2 |
| The policy is sent with every response | the headers on each `protocol.handle` response | the headers on each scheme response (Tauri's configured policy applies to its built-in asset protocol only: read, `crates/tauri/src/protocol/tauri.rs`) |
| A path outside the bundle, and `/shell-config.js`, answer 404 | `served_file` | `served_file`; Tauri's built-in asset protocol is not used, because it answers an unknown path with `index.html` (read, `crates/tauri/src/manager/mod.rs`) |
| No channel to the page but the bridge's functions | the game preload exposes the bridge and nothing else; handlers check the sender's origin | the capability file above; the page can reach Tauri's `invoke`, and every command but the granted ones is refused by the access check ("not allowed by ACL"). On Linux a capability with no remote entry is enough for a page on the app's custom scheme (measured, `docs/local-play.md` section 2), and on Windows for a page at `http://mr.localhost` (measured, the same section); not measured on macOS, where, if the page does not count as local, the capability names exactly the window's origin as its one remote address |
| A download is refused | `will-download` cancelled (every save goes through `saveFile`, section 8) | `on_download` returns `false` |
| The same player after a restart | the user-data directory is kept; both schemes are registered standard and secure, as the overlay probe's was, with the Fetch API and streaming; the restart case asserts that `localStorage` persists | the webview's data directory is kept (the app's local data directory, or the one `--user-data-dir=<path>` names; one instance per directory, a lock on `instance.lock`); `localStorage` persists under both schemes on Linux (the restart case) and on Windows (ten launches on one directory, one identity at the server); not measured on macOS (section 9 says what follows if it does not) |

**The bridge adapter.** Electron: the game preload exposes the bridge global with `contextBridge`;
each function but `overlayOpen` is an `ipcRenderer.invoke` to a handler in the main process that
calls the check in `shell-core` and then acts. Tauri: an initialization script defines the bridge
global as a frozen, non-writable own property whose functions call Tauri's `invoke`; each command
calls the same check and then acts. On Linux the calls go through while `connect-src` holds only `'self'` and the
world's two origins: `invoke` is a script message there, not a request (measured,
`docs/local-play.md` section 2, "The Tauri app on its own schemes"). On Windows they are answered
under the same policy, which names no origin of Tauri's (measured, the same section, "The Tauri
app on Windows"). Not measured on macOS, where `invoke` makes a request to an `ipc:` scheme of its
own and is reported to fall back to `postMessage` when that is refused (Tauri's
`ipc-protocol.js`, not confirmed for 2.13). If the fallback does not serve there, the policy under
Tauri names Tauri's IPC origin as well, and the record says so.

**Process wiring.** Each shell registers the two schemes, serves them through `served_file` and
`content_type`, keeps one user-data directory (each driver points it at a directory of its own, by
that shell's means), and quits when the player closes the launcher window. The app id is `480` from
`steam_appid.txt` in a development build and comes from the shell's build configuration; it is
never in the page or the client bundle.

**The Steamworks binding.** Electron initialises Steam before it creates a window and runs
without it when Steam is not there (the end-to-end runs have no Steam), and calls
`electronEnableSteamOverlay()`, which sets the two switches its window needs. The Tauri app makes
the same start on Windows (the `steamworks` crate, under the app id of `steam_appid.txt`, which
the build reads), keeps the overlay surface of section 6 over the game window and opens the
overlay itself when the page reports Shift+Tab. On Linux and macOS it links no Steam binding, so
Steam counts as absent there. The Electron app tells its pages whether the overlay is open (the
bridge's `overlayOpen()`); the Tauri app's bridge has no such function. Steam Input and
achievements belong to the Steamworks work that follows.

### 4.1 The Electron app's package

`just desktop-package` builds the app and lays it out as a player has it installed, in
`desktop/dist/monster-realm-desktop/`, in place of an earlier package. It is a plain tree: no
archive, no installer and no signature. Started as `monster-realm-desktop` there, it needs nothing
from this repository.

| Part | What it is |
|---|---|
| `monster-realm-desktop` and the files beside it | Electron's whole distribution, its program renamed and its sample app taken out |
| `resources/app/desktop/electron/dist/` | the main process, the two preloads, and in `module/` the server module a world is created with and upgraded to, with its hash |
| `resources/app/desktop/electron/dist/host/` | the SpacetimeDB host the app runs a world with, and `SpacetimeDB-LICENSE.txt`, its licence text |
| `resources/app/client/dist/`, `resources/app/desktop/launcher/dist/` | the game's page and the launcher's |
| `resources/app/desktop/shell-core-wasm/pkg/` | the shells' rules |
| `resources/app/desktop/node_modules/steamworks.js/` | the Steam binding, with this system's library alone |
| `resources/app/desktop/electron/steam_appid.txt` | the Steam app id, 480 |

Each part sits where the built app has it, because the main process finds it by its place beside
itself. `packageElectron` (`desktop/electron/package.mjs`) is the one layout, and the measuring kit
(`scripts/shell-compare`) calls it with no host. A missing part is refused by name, and an earlier
package stays until the new tree is whole. The host is the `spacetimedb-standalone` beside the
`spacetime` on `PATH`. Its version is not checked: it must be the pinned 2.16.1, which the licence
text is for. That text (`desktop/electron/licenses/`) is the vendor's file at the tag `v2.16.1`,
unchanged, and a test fails when the pinned version is another.

The module is the `world` build, which enforces game ownership. An app built with it and without
`MR_WORLD_ISSUER` and `MR_WORLD_CLIENT_ID` creates and opens worlds its own player cannot enter play
in, so a package to give out is built with both. The build does not refuse: it prints only that no
account service is named for worlds. `just desktop-package open_join`
embeds the module for anonymous play instead. The tests use that package; it checks no ownership
and is not one to give out. `just desktop-e2e electron` leaves its own test build in the same
directory.

Run on Linux (x86-64): `desktop/e2e/package.spec.ts` copies the `open_join` package out of the
repository, starts its program with Chromium's sandbox on, creates a world and reads which binary
its host runs from. Not run: the recipe and its tree on Windows; a start from Steam; a player
entering play in the `world` package. On macOS the recipe refuses, because Electron's distribution
there is an application bundle this layout does not make.

## 5. The end-to-end driver per shell

One spec, `desktop/e2e/shell.spec.ts`, run by the Playwright test runner once per shell. It is
written against `ShellDriver` (`desktop/e2e/driver.ts`): start the app on a user-data directory,
wait for the launcher or the game window, evaluate a script in a window's page and get JSON back,
send keys to a window, close the app. The spec reads nothing the interface does not give, so
neither driver's extra reach leaks into a check. The interface also carries `shell`
(`'electron' | 'tauri'`) and `origins` (the launcher's and the game's page origin), which the spec
reads instead of fixed text.

| | Electron | Tauri |
|---|---|---|
| Driver | Playwright's Electron support (`_electron.launch`), over the DevTools protocol | `tauri-driver`, a WebDriver server, spoken to with W3C WebDriver requests |
| Needs | the Electron binary of `desktop/package.json` | `tauri-driver` and `WebKitWebDriver` (the `webkitgtk-webdriver` package on Ubuntu 26.04, `webkit2gtk-driver` before it; its version must match the installed libwebkit2gtk, so a copy made by hand goes stale on an upgrade) on Linux; on Windows `msedgedriver` matching the WebView2 runtime, which no run has used |
| Runs on | Linux under a virtual display in CI; Windows on the operator's host | Linux only, under a virtual display in CI and locally; Windows not driven |
| macOS | not run: no macOS runner is used by the gate | not run: `tauri-driver` has no macOS support, because WKWebView has no WebDriver server (read, Tauri's WebDriver guide) |

What the spec checks from inside a page, through `evaluate` alone, so both drivers check the same
thing: the document's property descriptor; a fetch of `/shell-config.js`, of a missing name and of
a percent-encoded `..` path, each answered 404 (a plain `..` never reaches a handler, so the
vectors hold it); the `Content-Security-Policy` header of a fetched file; `window.open` returning
nothing, a navigation that leaves the page where it was, `Notification.requestPermission()`
answering `denied` and `getUserMedia` rejecting; a bridge call with an address off the allow-list
refused; under Tauri, an `invoke` of a command the window was not granted refused. One check reads
outside the page: after the page clicks a `download` link to a `blob:` address, the user-data
directory and the driver's download directory hold no new file. The address
form's keys are sent through the driver; the two drivers synthesize keys differently, so the
form's checks read only where the focus is and what the page shows.

The world the spec joins is a loopback `spacetimedb-standalone` started by the spec's setup with
its own data directory and keys, the module published with `open_join`, as the client's own
end-to-end runs do. The restart case launches twice over one user-data directory and reads the
player's row from that server, so "the same player" is the server's answer, not the page's. A check
that needs one driver's extra reach (Playwright can evaluate in Electron's main process) is not
written; the two checks that exist for one shell only, the ungranted `invoke` calls from each
window, run through `evaluate` like the rest (23 tests, 21 of them under both shells). Neither driver's keys reach Steam, so the overlay and Tauri's relayed
Shift+Tab are measured on the operator's host as the overlay probes were, not by this spec.

`just desktop-test` builds the wasm core and runs `vitest` for `desktop/`; the crate's own tests
run in `just ci` with the workspace. `just desktop-e2e <shell>` builds the client, the launcher and
that shell, and runs the spec through its driver.

## 6. Graphics backend and overlay surface

The operator prefers a Vulkan surface to a Direct3D one where Vulkan is possible, and wants the
game playable on Linux and macOS as well as Windows. The page draws with WebGL 2 through PixiJS;
the client asks for no WebGPU device. What decides each cell is which process presents the window.
The Steam overlay opened and closed with the keyboard and took a click only where the frames are
presented by the process that initialised Steamworks and owns the window: Electron's main process
under the two switches, and a surface of the Tauri process's own. Drawn in another process of the
shell, it was drawn and read no input (`docs/local-play.md` section 2). Rows b0 to b6 are that
section's backend record.

| Shell, system | The page draws through | The overlay draws on | Why, and what is not measured |
|---|---|---|---|
| Electron, Windows | Direct3D 11 through ANGLE; Vulkan (`--use-angle=vulkan` beside the two overlay switches) failed the condition below | the window's own swap chain, in the main process | The shell can use Vulkan: with the three switches the page's WebGL 2 context and the compositor run on ANGLE's Vulkan backend in the main process (b2), and Steam's Vulkan overlay layer is installed for the GPU. Measured by the comparison: the same frame time as through Direct3D 11, and an overlay that draws nothing on that swap chain. Seen in b2: no WebGPU adapter, and GPU rasterization reported unavailable, which would put the rasterizing of the page's HTML on the CPU (not measured) |
| Electron, Linux | **Vulkan**, through ANGLE on X11 (`--use-angle=vulkan` with the features `Vulkan`, `DefaultANGLEVulkan` and `VulkanFromANGLE`), on the condition below; else Chromium's default backend for Linux. Either way `--ozone-platform=x11 --in-process-gpu` | the window's own swap chain, in the main process | Chromium carries the backend on Linux (read: the feature names are in Chromium's `ui/gl/gl_switches.cc`; the set of three is the Arch wiki's Chromium page, written for Chromium 126). Steam's Linux overlay hooks Vulkan on X11 surfaces and GLX, not EGL and not Wayland surfaces (read: steam-for-linux issue 8020), so the window is an X11 one, and the GPU runs in the main process as the Windows overlay needed. Nothing is measured on Linux, the two switches included, and a CI run on a virtual display draws in software, which shows nothing about this. In the Steam Deck's game mode the overlay is a window of Steam's own that gamescope composites over the game (read: gamescope's `steamcompmgr.cpp`), so it does not depend on this |
| Electron, macOS | **Metal**, through ANGLE, with `--in-process-gpu` | the window's Metal layer, in the main process | macOS has no Vulkan driver; a Vulkan layer over Metal would put a translation between ANGLE and the API it already targets. Valve's overlay documentation lists Metal among the APIs it supports (read: Steamworks' overlay page). Not measured: the backend Electron takes there, the switch, the overlay |
| Tauri, Windows | **Direct3D 11**, through ANGLE, WebView2's default: the app passes no browser argument | a transparent **Direct3D 11** swap chain on a window the Tauri process owns, over the game window's client area | Measured in the app (`docs/local-play.md` section 2, "The Tauri app on Windows"). The page: with the three switches of b2 as browser arguments the page reads a Vulkan renderer, but WebView2 composites in software with WebGL read back, so the condition below fails and no argument is passed. The surface: it must be transparent, and of the host's two GPUs the NVIDIA one reports a pre-multiplied alpha mode for a Vulkan window surface while the integrated AMD one reports opaque only. One surface for every GPU is chosen, and Direct3D 11 is the only one measured to work (on the NVIDIA GPU). It carries an empty frame, so it does not decide what the page draws through. Not measured: a WebView2 hosting mode other than the windowed one `wry` uses, in which the app would own the swap chain the page is drawn into and need no second window |
| Tauri, Linux | WebKitGTK's own renderer, in WebKit's processes (OpenGL through EGL as far as this plan read; not confirmed, and no switch for another is known to it) | on an X11 window the Tauri process owns (the app runs with `GDK_BACKEND=x11`): a transparent **Vulkan** surface if every GPU measured reports a transparent alpha mode, else an OpenGL one through GLX | The page is presented outside the Tauri process as on Windows, so the shell needs a surface of its own, on X11 because that is what Steam's Linux overlay hooks and because the Wayland protocol gives a client no way to position one top-level window over another. The one-surface rule of the Windows row applies. Nothing is measured: the alpha modes, whether a transparent window over the WebKitGTK widget shows the page, whether the overlay draws on it. No surface is built for Linux until a machine with a Linux Steam client can measure one. The Steam Deck's game mode does not depend on it (above) |
| Tauri, macOS | WKWebView's own renderer, in WebKit's processes (Metal; not confirmed) | a transparent **Metal** layer on a view the Tauri process owns | No Vulkan driver on macOS, and the page's renderer is WebKit's. Not measured, and not built until a Mac with Steam can measure it |

The Tauri app builds its Windows row. Its Linux and macOS rows are the plan, not the app: there
it links no Steam binding, has no overlay surface and draws through the system webview's default
backend.

**How the Vulkan-first cells are settled.** In each app the page's backend is one switch set, so
nothing is built twice.

- *Electron, Windows.* Settled: Direct3D 11, and no backend switch. The condition was a start
  with `--use-angle=vulkan` beside the two overlay switches in which the overlay opens with
  Shift+Tab and closes. The comparison ran it with the app, in one start under its low-end
  profile: Shift+Tab changed nothing on screen and the page drew 24 frames in the four seconds
  after it; the page otherwise drew with the same frame time and CPU as through Direct3D 11,
  more memory, and GPU rasterization unavailable (`docs/local-play.md` section 2, "The Electron
  and Tauri apps compared like for like").
- *Tauri, Windows.* Settled: Direct3D 11, and no argument. The condition was a start with
  `--use-angle=vulkan --in-process-gpu --disable-direct-composition` as browser arguments that
  reads a Vulkan renderer with GPU compositing on, and the two surface starts of the overlay
  record (relayed Shift+Tab opens and closes it; it takes a click) as they are without arguments.
  The renderer is Vulkan and both surface starts work, but WebView2 composites in software with
  GPU rasterization unavailable, and Steam attaches a second overlay interface to the WebView2
  browser process (`docs/local-play.md` section 2, "The Tauri app on Windows").
- *Electron, Linux.* The condition is a start on a Linux machine with a GPU that reads a Vulkan
  renderer with GPU compositing on, and, with a Linux Steam client, the overlay opening and
  closing on it. The comparison reached no Linux machine with a GPU and records the start as not
  measured. Until that start exists the Electron app passes
  `--ozone-platform=x11 --in-process-gpu` on Linux and no backend switch.

**The Tauri app's overlay on Windows.** The surface of `docs/local-play.md` section 2 covers the
game window's client area and follows the window when it moves, resizes, is minimised or is
restored; each game window has its own. When the app initialised Steam, the game window's
initialization script listens for Shift+Tab and calls one more command, `open_overlay`, which
takes no argument, is granted to the game window alone and is not a member of the shell bridge
the client reads. The crate's `overlay_open_allowed` ignores the call when Steam is absent or the
overlay is already open, and passes at most one call a second, so a page that calls it in a loop
cannot hold the keyboard. The app refuses more of its own: it passes nothing on while the surface
presents no frame or the game window is not the window in front. On Steam's overlay-activated
callback the surface takes the keyboard from the game window, and from no other program, and
gives it back when the overlay closes. Steam keeps its overlay open when the game window under it
closes, so the app keeps Steam's last report and the next game window's surface takes the
keyboard. A call that is ignored while the overlay is open has the surface take the keyboard
again, which is how a player who came back to the game window past the overlay reaches it.

## 7. Layouts judged

A judge scored four layouts from one dossier of the facts above, 0 to 10 per criterion, on a
rubric and tie-break fixed beforehand (for totals within 5 points: security, then what each shell
is left holding, then the unweighted total).

- **A, a TypeScript core with the native rules kept as data:** Electron's main process imports
  the core; the policy, the allow-list and a manifest of servable paths are data files that each
  shell interprets in a few lines of its own language, held equal by shared vectors.
- **B, a Rust core crate, native in Tauri and compiled to wasm for Electron:** this plan, before
  the judge's additions.
- **C, everything shared runs in the launcher page:** the page builds the document and the policy
  and the shell's process uses what it is handed.
- **D, two independent apps and one end-to-end suite.**

| Criterion | Weight | A | B | C | D |
|---|---|---|---|---|---|
| 1. What each shell is left holding | 3 | 8 | 9 | 7 | 1 |
| 2. One source for each rule | 3 | 6 | 8 | 3 | 2 |
| 3. Security: every check in the shell's own process, in both shells | 3 | 8 | 8 | 2 | 4 |
| 4. Risk to the browser client | 2 | 9 | 9 | 9 | 9 |
| 5. After one shell is chosen | 2 | 7 | 6 | 4 | 8 |
| 6. Toolchain, build and CI cost | 1 | 7 | 5 | 8 | 7 |
| 7. Testability and a like-for-like end-to-end run | 2 | 7 | 7 | 5 | 6 |
| Total | 160 | 119 | 124 | 80 | 74 |

B is first by 5 points, so the tie-break applied: security is level and B leaves each shell less.
C has the shell's process trust a page for the document's kind and the policy's text. D writes the
core twice, and its Tauri half either checks nothing or copies the resolver. The judge then scored
B with four additions at 131, and they are in this plan: the document step, the origin and the
allow-list check live in the crate too; the vectors are the crate's fixtures and also run against
the wasm build, which makes them the oracle for a port to TypeScript; one end-to-end spec runs through a driver per shell; the launcher and the game run in
separately labelled windows with every command in `AppManifest::commands`.

The judge named three things that would reverse B over A, each scored against B before its
additions: a packaging or start-up problem with wasm in Electron's main process; B dropping to
118 if the document step and the origin were left outside the crate, where this plan puts them
inside; and A rising to 129 if each of its copies were an exact-key lookup, which passes B's 124
and not the 131 of B with its additions. Left open in A, in B and in B with its additions: under
Tauri the resolver does not run in the shell's own process (section 3.2).

## 8. Client extractions

One row, in the form of `docs/refactors/client-platform.md` section 4, with one difference from
that section's rule, stated under it. It is made before the Electron app is built; the browser
client's `just ci` and end-to-end runs stay green through it.

| # | Module | Kind | Tier | Creates | Covering tests | Feature change |
|---|---|---|---|---|---|---|
| 1 | bug bundle save | interface | hard | nothing | `client/src/shell/bugReport.test.ts`, `client/src/platform/handoff.test.ts` | none added, none removed |

1. `downloadBugBundle` in `client/src/shell/bugReport.ts` saves the bundle by calling `saveFile`
   of `client/src/platform/handoff.ts` with the name, the type `application/json` and the
   serialized text, and its own Blob, object URL and anchor are deleted. Its console fallback and
   status line are the `onBlocked` it passes, and serializing stays inside a `try` of its own
   that runs the same fallback, because `saveFile` takes text. Both shells refuse every download
   and take saves through the bridge's `saveFile` alone; until this row is made the bug bundle
   would save nothing under either, with no error, because a refused download does not throw.
   Touches: `client/src/shell/bugReport.ts`, `client/src/shell/bugReport.test.ts`,
   `docs/refactors/client-platform.md` (rows D8 and F3, and the sentence of section 1.5 about the
   bug bundle).

   The difference: a row of that section fixes no defect, and this one changes one behaviour in a
   browser. Today a throw after the object URL is made leaves the URL and the anchor behind;
   through `saveFile` both are released. That is finding F3 of
   `docs/refactors/client-platform.md`, whose recorded fix is this call, so the row is that
   finding's fix and is sectioned as one, not as a behaviour-preserving move.

Nothing else in `client/` moves:

- `connectionConfig.ts` and `shellDocument.ts` are pure and are already imported outside the
  bundle, by `client/vite.config.ts`, so `desktop/launcher` imports them where they are.
- The hand-off port exists (`client/src/platform/handoff.ts`). Reading the bridge is a feature
  (section 3.3), not a move.
- Both shells serve the production bundle unchanged, under the policy of section 3.1.

Changes that were weighed and are not rows:

| Change | What it would buy | Why it is not a row |
|---|---|---|
| Import `pixi.js/unsafe-eval`, PixiJS's module for pages that forbid `eval` | With it the renderer starts under `script-src 'self' 'wasm-unsafe-eval'` (measured in a scratch build) | The connection then fails: the pinned SpacetimeDB SDK builds its serializers with `Function(...)`, so `'unsafe-eval'` stays in the policy whatever PixiJS does |
| Move the 13 `style` attributes of `client/index.html` into the stylesheet | The policy could drop `style-src-attr 'unsafe-inline'` | That allowance admits style attributes and no script; with `'unsafe-eval'` required it is not what limits the policy |
| Load textures without PixiJS's worker | The policy could say `worker-src 'none'` | It changes how every host loads art; the shells allow `blob:` workers instead |
| Move the roving-focus helper out of `ui/screens/profileScreen.ts` for the launcher to import | One keyboard-navigation implementation | The address form has four controls; importing the client's screen code into the shell's page would tie the two bundles together for a few lines |

Findings for the work that follows; each is recorded with the plan's notes for the specification:

- The policy cannot forbid `eval` while the client uses the pinned SDK. The text the SDK compiles
  is built from the field names of the client's own generated bindings (read in the SDK's source);
  whether any value a server sends can reach it was not examined. What keeps a script out of the
  game origin is that no foreign script loads (`script-src 'self'`, no inline script) and the
  client's text discipline, not that injected text cannot be evaluated.
- Every world's page shares one origin, so a script running in one world's page could read the
  reconnect token the device keeps for another. An origin per world would confine it; it is not
  planned here, and an account token is never stored (`docs/DECISIONS.md`, "The desktop shell
  keeps a single-player or friends world's reconnect token on the device").
- A page served with `worker-src 'none'` stalls before it connects: PixiJS's texture worker is
  refused and the boot waits on it (measured, 30 seconds, no connection opened).
- The resolver accepts a host holding `;`, `,`, `'` or `*`. Nothing it guards breaks on one today;
  `world_origin` refuses them for the policy.

## 9. Not measured

Each line names who measures it, where a build depends on the answer.

- Frame time, CPU and memory of the Tauri app through Vulkan on Windows, where WebView2
  composites in software; and of the Electron app through Vulkan with no cap (the comparison
  measured it under its low-end profile, with the overlay over it, which does not work there).
- Anything on Linux or macOS with a GPU: the backend, the overlay, a package. (The Electron app
  and the Tauri app start and play on Linux under a virtual display, drawing in software.)
- Why WebView2 composites in software under the Vulkan arguments where Electron does not; a
  transparent Vulkan window surface on any GPU; a WebView2 hosting mode other than the windowed
  one.
- Of the Tauri app's overlay on Windows: what `docs/local-play.md` section 2 lists ("The Tauri app
  on Windows"), among it a physical keyboard, fullscreen, a second display, a Steam shortcut other
  than Shift+Tab, Steam exiting while its overlay is open, and the installed package under Steam.
- A policy naming a world at an IPv6 address.
- The policy under the Tauri app's schemes on macOS: under Electron and under Tauri on Linux both
  pages run under their policies (`docs/local-play.md` section 2, "The Tauri app on its own
  schemes"), with `'self'` matching the origin and `worker-src` and `style-src-attr` honoured, and
  under Tauri on Windows the game page does (the launcher page's policy was not read there).
  Whether WKWebView honours `worker-src` and `style-src-attr` as WebKitGTK does (a refused texture
  worker stalls the boot) is open (section 3.1).
- Under Tauri on macOS (Linux and Windows are measured): the order of the initialization script
  against the page's scripts; a permission request with no handler of the system's own; the
  bridge's calls under the policy where `invoke` is a request, and whether the capability needs the
  window's origin named as remote; whether the client draws; `localStorage` across launches; what
  `window.close()` does (`wry` handles it on Linux only). If `localStorage` does not persist under
  WKWebView, the device-kept token has nowhere to live there: the client's token store
  (`TokenStorageHost` in `client/src/net/authToken.ts`) then needs a port a shell can supply,
  which is a client interface change made before the Tauri app can resume a player on that system.
- Under Tauri on Windows: the order of the initialization script read directly (the client boots
  from the document it defines); what `window.close()` does; a permission request other than a
  notification's; what a page can send through WebRTC, which the app switches off in WebKitGTK
  alone.
- The `Connection-Allowlist` header in the Electron app on Windows and macOS, and in any Chromium
  but that of Electron 45.8.2. Chromium's source calls the feature a prototype whose shape may
  change, so the spec's peer-connection case is what says, after each Electron upgrade, that the
  header still does what it is sent for.
- The Tauri app's save dialog, which no run has driven (the spec stops at the refusals before it).
- wasm in the main process of an Electron app packed into an archive: the comparison started the
  app packaged as a plain tree, which loads it; no slice packs an archive.
