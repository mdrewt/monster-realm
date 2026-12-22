# Desktop shells: two apps from one client

The operator asked for both an Electron app and a Tauri app that host the unchanged web client,
built so that two apps are little more work than one, and for a like-for-like comparison of them
afterwards (monster-realm#1063, 2026-12-21). This file is the plan they are built to: where the two
apps and the code they share live, what each shell keeps for itself, how each is driven end to end,
and which graphics backend and Steam-overlay surface each uses on Windows, Linux and macOS. No
desktop code exists yet: there is no `desktop/` directory.

It stands on the overlay record and the two measurements of `docs/local-play.md` section 2, on the
host seam and the shell bridge of `docs/refactors/client-platform.md`, and on two decisions in
`docs/DECISIONS.md`: "The desktop shell is Electron; a preload script hands the client its
connection", which stands until the comparison records its result, and "The client reaches its
host through ports cut where a second host needs one; a shell supplies them through one page
global". A claim about a shell that was not run here says "read" and names its source, or says
"not measured".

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
                     scripts and capability files, its Steamworks binding, its overlay surface
  e2e/               one end-to-end spec, the driver interface it is written against, and a
                     driver per shell
  package.json       one npm package for everything TypeScript under desktop/, with one lockfile
```

`desktop/tauri/src-tauri` is excluded from the root workspace: it links the system webview's
libraries, which `just ci` must not need. It depends on `shell-core` by path. `shell-core` and
`shell-core-wasm` are root members, so `just ci` lints and tests them with the other crates.

The client is not moved and not forked. Both apps serve `client/dist`, the production bundle
`vite build` writes, byte for byte.

## 2. What is shared, and what each shell keeps

| Concern | Written once, in | Electron's own part | Tauri's own part |
|---|---|---|---|
| Is this address acceptable, and why not | `client/src/net/connectionConfig.ts` (`resolveConnectionConfig`), imported by `desktop/launcher/src/worldEntry.ts`; never copied | the main process imports `worldEntry.ts` and resolves again before it opens a world | none: the launcher page and the client page run it (section 3.2) |
| The address form | `desktop/launcher/` (one page, both shells) | serves it on the launcher scheme | serves it on the launcher scheme |
| The shell document for a typed address | `shell-core`: `private_document(uri, db)` | hands the result to the game window's preload | puts the result in the game window's initialization script |
| Which request the app scheme answers | `shell-core`: `served_file(path, files)` | `protocol.handle` calls it and reads the file | `register_uri_scheme_protocol` calls it and returns the embedded file |
| The content security policy | `shell-core`: `world_origin(uri)`, `content_security_policy(origin)`, `launcher_policy()` | sets the response header | sets the response header |
| The bridge's functions and their checks | names and argument types in `desktop/launcher/src/bridge.ts`; checks in `shell-core`: `external_allowed(url)`, `saved_file_refusal(name, mime_type, byte_len)` | a preload exposes the functions; `ipcMain` handlers call the checks, then the system browser or a save dialog | an initialization script defines the functions; commands call the checks, then the opener or a save dialog |
| The scheme and global names | `shell-core` constants; the two page globals are the client's (`SHELL_CONFIG_GLOBAL` in `client/src/net/shellDocument.ts`, and the bridge global beside the hand-off port), and a test fails when the crate's copy of a name differs | | |
| End-to-end checks | `desktop/e2e/shell.spec.ts` | `desktop/e2e/electronDriver.ts` | `desktop/e2e/tauriDriver.ts` |

Each shell keeps four things: its **windows** (creating them, the refusals of section 4), its
**bridge adapter** (how a page function reaches the shell's process), its **process wiring** (the
scheme handler, the user-data directory, quitting), and its **Steamworks binding** (`steamworks.js`
in Electron's main process, the `steamworks` crate in Tauri's Rust process, with the overlay
surface Tauri needs). Nothing in that list decides whether an address, a path, a link or a save is
acceptable.

## 3. The shared core

### 3.1 `shell-core`: the rules, as one Rust crate

Pure functions with no I/O, no clock and no global state. Tauri links the crate. Electron's main
process loads `shell-core-wasm`'s Node build, which Node instantiates synchronously when the
module is required; the functions are available before the app is ready.

- **`served_file(path, files) -> Option<index>`.** `files` is the list of file names the scheme
  may serve, made from the bundle directory when the app is built or started. `path` is the
  request's path exactly as the webview sent it. The answer is the entry equal to `path` without
  its leading `/`, compared byte for byte with no decoding and no normalization; `/` alone is
  `index.html`. `shell-config.js` is refused even when it is in the list, so the hook of section
  4 is the only source of the document. Everything else is `None`, which the shell answers with
  404. A `..` segment, a percent-encoded one, a backslash, a doubled slash and an absolute path
  are refused because none of them is a name in the list; no path is ever joined to a directory
  from the request's text.
- **`world_origin(uri) -> Result<String, Refusal>`.** The scheme must be `ws` or `wss`; the host a
  name or IPv4 address of `[A-Za-z0-9.-]`, or an IPv6 address in brackets; the port digits. The
  answer is `scheme://host[:port]` written again from those parts. The client's resolver accepts
  a host holding `;`, `,`, `'` or `*`, which the URL parser allows; this function refuses it,
  because the origin is written into a policy where those characters end a directive or widen a
  source.
- **`content_security_policy(origin) -> String`** for the game page, and **`launcher_policy()`**
  for the launcher page. The game page's policy is the one `docs/local-play.md` section 2 measured
  as the least the unchanged client runs under:
  `default-src 'none'; script-src 'self' 'unsafe-eval'; style-src 'self'; style-src-attr
  'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self' <origin>; worker-src blob:;
  base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`. `connect-src`
  names the page's own origin, which the wasm module is fetched from, and the world's server and
  nothing else. The launcher page runs no wasm and opens no connection: `script-src 'self'`,
  `connect-src 'none'`, no `unsafe-eval`, no `blob:`.
- **`private_document(uri, db) -> String`.** The JSON of
  `{"connection":{"uri":…,"db":…,"kind":"private"},"host":"desktop"}`. It takes two strings, so no
  input reaches `kind` and no other field exists to carry one. Later kinds (`local` for a world the
  shell hosts, `official` for the Steam sign-in) are added here as functions of their own by the
  slices that need them.
- **`external_allowed(url) -> bool`.** True when `url` is, character for character, a member of
  the crate's allow-list. The list holds the one address the client opens today, the Steam store's
  (`OWNERSHIP_STORE_URL` in `client/src/ui/claimModel.ts`); a test in `desktop/` fails when the
  client's constant is not a member.
- **`saved_file_refusal(name, mime_type, byte_len) -> Option<Refusal>`.** The name is one path
  component with no separator and no control character, the type is one the client writes
  (`application/json`, `text/plain`), and the size is under a stated cap. The shell then shows a
  save dialog with the name as its suggestion and writes only to the path the player picks.

`desktop/shell-core/vectors/` holds the inputs and expected answers of every function as JSON:
request paths against a file list, addresses against origins and refusals, origins against policy
text, links against the allow-list, saved-file arguments. `cargo nextest` runs them against the
crate, and `vitest` runs the same files against the wasm build, which is also the test of
Electron's binding. If the comparison keeps Electron and the crate is ported to TypeScript, the
vectors are the port's oracle.

### 3.2 `desktop/launcher`: the world entry and the shell's page

- **`worldEntry.ts`** turns what the player typed or pasted into `{ uri, db }` or a refusal with
  its reason. It refuses any input that carries a `kind` or a `telemetry` field, then asks the
  client's resolver whether `{ connection: { uri, db } }` is acceptable in a production build
  (`resolveConnectionConfig(doc, false)`, imported from `client/src/net/connectionConfig.ts`) and
  returns the resolver's message when it is not. It builds no document: `private_document` does.
  Its property test is the one the Electron app's spec asks for: no input yields anything but a
  refusal or exactly the two strings.
- **The launcher page** is the address form: two fields and two buttons, moved between with the
  arrow keys, submitted with Enter, closed with Escape. It imports `worldEntry.ts`, shows the
  reason for a refused address, and calls one function of the shell, `openWorld({ uri, db })`,
  which the shell exposes to the launcher window and to no other. The world list and world
  settings of later work are pages of this package.
- **`bridge.ts`** declares the two page globals a shell sets and the types of their functions: the
  launcher's (`openWorld`) and the game page's shell bridge (`openExternal(url)`,
  `saveFile(file)`, and under Tauri `openOverlay()`, section 6). Functions and plain data only.

**Where the resolver runs.** In Electron: in the launcher page, again in the main process before
the window opens, and again in the client page when it boots. In Tauri: in the launcher page and
in the client page; the Rust process cannot run TypeScript. What the Rust process checks itself is
what it uses: `world_origin` for the policy, and `private_document`, which fixes the kind. So a
launcher page that was made to send a bad address gets, under Tauri, a game window whose client
refuses the document at boot and connects to nothing, instead of no window. The end-to-end spec
asserts that outcome for both shells. Copying the resolver's rules into Rust to close the
difference is ruled out: the rules would then be written twice.

### 3.3 What the client gains

The client reads the shell bridge the way it reads the shell document: once, as an own property of
the page global, and a verb the bridge does not hold runs the browser's code
(`docs/refactors/client-platform.md` section 1.5). That reader, and `platform/handoff.ts` calling
it, are new behaviour of the client and are built by the Electron app's slice with the first
bridge. They are not an extraction (section 8).

## 4. Each shell

Both shells open two kinds of window and never load one kind's page in the other's webview.

| | Launcher window | Game window |
|---|---|---|
| Scheme | `mr-shell` | `mr` |
| Page | `desktop/launcher/dist` | `client/dist` |
| Page global | the launcher bridge (`openWorld`) | the shell document and the shell bridge |
| Created | at start, and when the game window closes | when a world is opened, with that world's document and policy fixed for the window's life |

The two schemes are two origins, so the launcher's storage and the game page's (which holds the
device-kept reconnect token) are separate. Under Electron the origins are `mr-shell://app` and
`mr://app`. Under Tauri they are `mr-shell://localhost` and `mr://localhost` on macOS and Linux,
and `http://mr-shell.localhost` and `http://mr.localhost` on Windows, where WebView2 serves a
custom scheme that way (measured for `mr`, `docs/local-play.md` section 7). "The app's own scheme"
in a criterion means these origins; anything that compares an `Origin` header takes the shell's
value, not the text `mr://`.

How each shell meets what the Electron app's spec asks for, by the same names:

| Requirement | Electron | Tauri |
|---|---|---|
| The document is an own, non-writable property of the page global before the client's module script runs | the game preload calls `contextBridge.exposeInMainWorld` with the document it was given in `additionalArguments` (measured, `docs/local-play.md` section 2) | `initialization_script` defines the property with `Object.defineProperty` from a frozen value parsed from JSON text (read: it runs before any page script on every navigation of the main frame; the overlay probe set the global this way; its order against the page's scripts is asserted by the end-to-end spec) |
| A hardened page | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, `webSecurity: true`, `webviewTag: false` | the page has no Node; `withGlobalTauri` is off; the app's commands are listed in `AppManifest::commands` so that none is callable without a grant; the capability file of the game window grants the bridge's commands and no core or plugin permission |
| Navigation or redirect off the app's scheme is refused | `will-navigate` and `will-redirect` cancelled unless the target is the window's own origin | `on_navigation` returns `false` unless the target is the window's own origin |
| `window.open` is refused | `setWindowOpenHandler` denies | `on_new_window` denies (read, `tauri` 2.13 docs) |
| A webview cannot be attached | `webviewTag: false`, and `will-attach-webview` cancelled | the system webviews have no such element; frames are refused by the policy's `default-src 'none'` |
| Every permission request is refused | `setPermissionRequestHandler` and `setPermissionCheckHandler` answer no | not settled: `wry` has a permission handler for all three webviews, and whether Tauri's builder exposes it was not confirmed (read). The Tauri app's slice measures each webview's answer with no handler and installs the refusal through the builder or, failing that, through `with_webview` on the platform's own object |
| The policy is sent with every response | the header on each `protocol.handle` response | the header on each scheme response (Tauri's configured policy applies to its built-in asset protocol only: read, `crates/tauri/src/protocol/tauri.rs`) |
| A path outside the bundle, and `/shell-config.js`, answer 404 | `served_file` | `served_file`; Tauri's built-in asset protocol is not used, because it answers an unknown path with `index.html` (read, `crates/tauri/src/manager/mod.rs`) |
| No channel to the page but the bridge's functions | the game preload exposes the bridge and nothing else; handlers check the sender's origin | the capability file above; the page can reach Tauri's `invoke`, and every command but the granted ones is refused by the access check |
| A download is refused | `will-download` cancelled (a save goes through `saveFile`) | `on_download` returns `false` |
| The same player after a restart | the user-data directory is kept; both schemes are registered as standard and secure, so `localStorage` persists | the webview's data directory is kept; whether `localStorage` persists under these origins is not measured, and the end-to-end spec's restart case decides it |

**The bridge adapter.** Electron: the game preload exposes the bridge global with `contextBridge`;
each function is an `ipcRenderer.invoke` to a handler in the main process that calls the check in
`shell-core` and then acts. Tauri: an initialization script defines the bridge global as a frozen,
non-writable own property whose functions call Tauri's `invoke`; each command calls the same check
and then acts. Whether those calls go through while `connect-src` holds only `'self'` and the
world's origin is not measured: Tauri's `invoke` makes a request to an `ipc:` scheme of its own and
falls back to `postMessage` when that is refused (read). If the fallback does not serve, the
policy under Tauri names Tauri's IPC origin as well, and the record says so.

**Process wiring.** Each shell registers the two schemes, serves them through `served_file`,
keeps one user-data directory (the end-to-end driver points it at a directory of its own), and
quits when its last window closes. The app id is `480` from `steam_appid.txt` in a development
build and comes from the shell's build configuration; it is never in the page or the client
bundle.

**The Steamworks binding.** Each shell initialises Steam before it creates a window and runs
without it when Steam is not there (the end-to-end runs have no Steam). Electron calls
`electronEnableSteamOverlay()`, which sets the two switches its window needs. Tauri keeps the
overlay surface of section 6 and opens the overlay itself when the page reports Shift+Tab. Steam
Input, the overlay-opened signal and achievements belong to the Steamworks work that follows.

## 5. The end-to-end driver per shell

One spec, `desktop/e2e/shell.spec.ts`, run by the Playwright test runner once per shell. It is
written against `ShellDriver` (`desktop/e2e/driver.ts`): start the app on a user-data directory,
wait for the launcher or the game window, evaluate a script in a window's page and get JSON back,
send keys to a window, close the app. The spec reads nothing the interface does not give, so
neither driver's extra reach leaks into a check.

| | Electron | Tauri |
|---|---|---|
| Driver | Playwright's Electron support (`_electron.launch`), over the DevTools protocol | `tauri-driver`, a WebDriver server, spoken to with W3C WebDriver requests |
| Needs | the Electron binary of `desktop/package.json` | `msedgedriver` matching the WebView2 runtime on Windows; `WebKitWebDriver` (the `webkit2gtk-driver` package) on Linux |
| Runs on | Linux under a virtual display in CI; Windows on the operator's host | Linux under a virtual display in CI; Windows on the operator's host |
| macOS | not run: no macOS runner is used by the gate | not run: `tauri-driver` has no macOS support, because WKWebView has no WebDriver server (read, Tauri's WebDriver guide) |

The world the spec joins is a loopback `spacetimedb-standalone` started by the spec's setup with
its own data directory and keys, the module published with `open_join`, as the client's own
end-to-end runs do. The restart case launches twice over one user-data directory and reads the
player's row from that server, so "the same player" is the server's answer, not the page's.
A check that only one shell can express (Playwright can evaluate in Electron's main process) is not
written.

`just desktop-test` builds the wasm core and runs `vitest` for `desktop/`; the crate's own tests
run in `just ci` with the workspace. `just desktop-e2e <shell>` builds the client, the launcher and
that shell, and runs the spec through its driver.

## 6. Graphics backend and overlay surface

The operator prefers a Vulkan surface to a Direct3D one where Vulkan is possible, and wants the
game playable on Linux and macOS as well as Windows. The page draws with WebGL 2 through PixiJS;
the client asks for no WebGPU device. What decides each cell is who owns the process that presents
the window, because the Steam overlay draws on the frames presented by the process that
initialised Steamworks (`docs/local-play.md` section 2).

| Shell, system | The page draws through | The overlay draws on | Why, and what is not measured |
|---|---|---|---|
| Electron, Windows | **Vulkan**, through ANGLE (`--use-angle=vulkan` beside the two overlay switches), on the condition below; else Direct3D 11 through ANGLE | the window's own swap chain, in the main process | The shell can use Vulkan: with the three switches the page's WebGL 2 context and the compositor run on ANGLE's Vulkan backend in the main process (b2, `docs/local-play.md` section 2), and Steam's Vulkan overlay layer is installed for the GPU. Not measured: the overlay on that swap chain (Steam was closed and the host in use), and frame time against Direct3D 11. Seen in b2: no WebGPU adapter, and GPU rasterization reported unavailable |
| Electron, Linux | **Vulkan**, through ANGLE on X11 (`--use-angle=vulkan` with the features `Vulkan`, `DefaultANGLEVulkan` and `VulkanFromANGLE`, `--ozone-platform=x11`); else OpenGL through GLX (`--use-angle=gl`) | the window's own swap chain, in the main process (`--in-process-gpu`) | Chromium carries the backend on Linux, and Steam's Linux overlay hooks Vulkan on X11 surfaces and GLX, not EGL and not Wayland surfaces (read: steam-for-linux issue 8020), so the window is an X11 one. Nothing is measured on Linux. In the Steam Deck's game mode the overlay is a window of Steam's own that gamescope composites over the game (read: gamescope's `steamcompmgr.cpp`), so it does not depend on this |
| Electron, macOS | **Metal**, through ANGLE | the window's Metal layer, in the main process | macOS has no Vulkan driver; a Vulkan layer over Metal would put a translation between ANGLE and the API it already targets. Valve lists Metal among the APIs the overlay supports (read). Not measured; one report says the overlay under `steamworks.js` worked on Windows only (read, unconfirmed) |
| Tauri, Windows | **Direct3D 11**, through ANGLE in WebView2's GPU process | a transparent **Direct3D 11** swap chain on a window the Tauri process owns | The shell cannot move the page to Vulkan: WebView2 presents from its own GPU process, which the shell reaches only through browser arguments, and in Chromium 156 the Vulkan argument with the GPU outside the main process gave software compositing with WebGL read back (b5; WebView2 itself not measured). The surface could be Vulkan only on some machines: of the host's two GPUs the NVIDIA one reports a pre-multiplied alpha mode for a window surface and the integrated AMD one reports opaque only, and the surface must be transparent. One surface that works on both is chosen; it carries an empty frame, so the page's backend is the same either way. Direct3D 11 is the route measured (t21, t22), on the NVIDIA GPU only |
| Tauri, Linux | WebKitGTK's own renderer (OpenGL through EGL, in WebKit's processes) | a transparent **Vulkan** surface on an X11 window the Tauri process owns; else an OpenGL one through GLX | WebKitGTK has no switch that selects Vulkan (read). The page is presented outside the Tauri process as on Windows, so the shell needs a surface of its own, and Steam's Linux overlay hooks Vulkan on X11 surfaces. Nothing is measured: whether a transparent surface over the WebKitGTK widget shows the page, and whether the overlay draws on it. The Steam Deck's game mode does not depend on it (above) |
| Tauri, macOS | WKWebView's own renderer (Metal, in WebKit's GPU process) | a transparent **Metal** layer on a view the Tauri process owns | No Vulkan driver on macOS, and the page's renderer is WebKit's. Not measured; one report describes an overlay working over a Tauri window on macOS without saying how (read, unconfirmed) |

**How the two Vulkan-first cells on Windows and Linux are settled.** The backend is one switch
set in each Electron app, so nothing is built twice. On Windows the Electron app's slice runs two
starts of the overlay probe with `--use-angle=vulkan` (`tools\vulkan-overlay.ps1` beside the
probes on the Windows host): if the overlay opens with Shift+Tab, takes a click and closes, the app
ships the switch; if it does not, or the host cannot be driven, the app ships Direct3D 11 and the
row is recorded with what was seen. The comparison then measures the Electron app under both
backends on Windows and states which one its decision keeps; a backend that costs a player's
weaker machine frame time is the reason the operator's preference yields. On Linux the Electron
app's slice records the backend its end-to-end run reports, and the overlay waits for a machine
with a Linux Steam client.

**What the Tauri app adds for the overlay.** The surface of `docs/local-play.md` section 2, made
to follow its window when it moves or resizes; the game window's initialization script reports
Shift+Tab through `openOverlay()`, a bridge function with no argument that the client never calls;
on Steam's overlay-activated callback the shell gives the surface the keyboard and takes it back
when the overlay closes.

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
B with three additions at 131, and those are in this plan: the document step, the origin and the
allow-list check live in the crate too; the vectors are the crate's fixtures and also run against
the wasm build; one end-to-end spec runs through a driver per shell.

What would reverse it, by the judge's account: a packaging or start-up problem with wasm in
Electron's main process; or the comparison keeping Electron, where a Rust dependency is then
carried for about a hundred lines, which is when the crate is ported with the vectors as its
oracle. Left open in every layout scored: under Tauri the resolver does not run in the shell's own
process (section 3.2).

## 8. Client extractions

**None.** The plan needs no code moved or re-shaped in `client/` before the apps are built:

- `connectionConfig.ts` and `shellDocument.ts` are pure and are already imported outside the
  bundle, by `client/vite.config.ts`, so `desktop/launcher` imports them where they are.
- The hand-off port exists (`client/src/platform/handoff.ts`). Reading the bridge is a feature
  (section 3.3), not a move.
- Both shells serve the production bundle unchanged, under the policy of section 3.1.

Changes that were weighed and are not needed:

| Change | What it would buy | Why it is not a row |
|---|---|---|
| Import `pixi.js/unsafe-eval`, PixiJS's module for pages that forbid `eval` | With it the renderer starts under `script-src 'self' 'wasm-unsafe-eval'` (measured in a scratch build) | The connection then fails at its first message: the pinned SpacetimeDB SDK builds its serializers with `Function(...)`, so `'unsafe-eval'` stays in the policy whatever PixiJS does |
| Move the 13 `style` attributes of `client/index.html` into the stylesheet | The policy could drop `style-src-attr 'unsafe-inline'` | That allowance admits style attributes and no script; with `'unsafe-eval'` required it is not what limits the policy |
| Load textures without PixiJS's worker | The policy could say `worker-src 'none'` | It changes how every host loads art; the shells allow `blob:` workers instead |
| Move the roving-focus helper out of `ui/screens/profileScreen.ts` for the launcher to import | One keyboard-navigation implementation | The address form has four controls; importing the client's screen code into the shell's page would tie the two bundles together for a few lines |

Findings for the work that follows, each tracked outside this file:

- The policy cannot forbid `eval` while the client uses the pinned SDK. The device-kept reconnect
  token's defence is therefore that no foreign script loads (`script-src 'self'`, no inline
  script), not that injected text cannot be evaluated.
- A page served with `worker-src 'none'` stalls before it connects: PixiJS's texture worker is
  refused and the boot waits on it (measured, 30 seconds, no connection opened).
- The resolver accepts a host holding `;`, `,`, `'` or `*`. Nothing it guards breaks on one today;
  `world_origin` refuses them for the policy.

## 9. Not measured

- The Steam overlay over an Electron window that draws through Vulkan, on any system.
- Frame time, CPU and memory under either backend, in either shell.
- Anything on Linux or macOS: a start, the backend, the overlay, a package.
- WebView2 with the Vulkan argument; a transparent Vulkan window surface on any GPU.
- Under Tauri: the order of the initialization script against the page's scripts; `localStorage`
  across launches; a permission request with no handler; the bridge's calls under the policy of
  section 3.1; a blob download.
- Whether the client's page draws its world under the policy: the measurement loaded the bundle
  with no server to join, and saw the canvas created and the connection attempted. The Electron
  app's end-to-end run joins a world under it.
- wasm in a packaged Electron app's main process.
