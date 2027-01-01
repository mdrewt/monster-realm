# Client platform: one client, any desktop shell

The client runs in a browser tab and is to run unchanged inside a desktop shell, Electron or
Tauri. This file is the plan for the refactor that gets it there without adding or removing a
feature. It has three parts: the host seam (every place the client reaches something a shell may
provide differently), what happens to the extractions `docs/refactors/client-shell.md` still
lists, and the duplication found across `client/src/`. Section 4 is the one ordered list of
extractions, each one slice. The decision and what it rules out are in `docs/DECISIONS.md`
("The client reaches its host through ports cut where a second host needs one").

Everything here is measured at commit `192b8b3d`, except a row an extraction has rewritten, which
describes the code after that extraction. "Non-test file" means a `.ts` file under
`client/src` that is not a `*.test.ts`, not a `*.d.ts` and not under `module_bindings/`: 198
files, about 51,700 lines.

## 1. The host seam

### 1.1 How it was measured

A scan of the 198 non-test files, with comments and string bodies blanked, lists every identifier
that names an ambient global: `window`, `document`, `navigator`, `location`, `history`,
`localStorage`, `sessionStorage`, `globalThis`, `matchMedia`, `fetch`, `crypto`, `performance`,
the timers, `console`, `URL`, `Blob`, the observers, `Intl`, `Date` and `import.meta.env`. Each
hit is placed in the top-level symbol that holds it. Injected hosts count too: a module that
takes a `host` parameter and reads `sessionStorage` from it is a call site of storage.

`document` is named 304 times. 298 of those build or read the DOM tree: `createElement` 157,
`getElementById` 58, `activeElement` 40, `body` 21, the document handed whole to a chrome builder
(`createFrame(document, …)`) 21, `createTextNode` 1. The other six are the root element (its
`lang`, `dir` and text size) and the visibility registration. A browser tab, Electron's Chromium
and Tauri's webviews all provide the DOM, so the tree is not part of the seam. Neither are
`console` (50), `performance.now` (23, in 6 files), the four timer functions (17 mentions, type
positions included), `Date` (8), `Intl` (6), `ResizeObserver` (8, the context-sheet placement in
four views), `queueMicrotask` (1), the `URL` parser (in 2 files) and `getComputedStyle` (1, and
once more through an element's own window): each is the same web API in all three hosts and no
host is known to need a different one.

### 1.2 Call sites

One row per file and symbol that reaches a capability a shell provides, or may provide,
differently. "Reaches" names the tokens the scan found there. The concern is the row of 1.3 that
owns it.

| File | Symbol | Reaches | Concern |
|---|---|---|---|
| `client/src/shell/config.ts` | module scope (`URI`, `DB`, `TARGET_KIND`) | `globalThis` handed to `readShellDocument`; `import.meta.env` (`DEV`) | shell document |
| `client/src/net/shellDocument.ts` | `readShellDocument`, `renderShellConfigScript` | the own property `__MR_SHELL_CONFIG__` of the injected host; the script text writes `globalThis` | shell document |
| `client/src/shell/config.ts` | `DEV_LOG_LEVEL` | `import.meta.env` (`VITE_MR_DEVLOG`, `DEV`) | build configuration |
| `client/src/shell/config.ts` | `OIDC_ISSUER` | `import.meta.env` (`VITE_MR_OIDC_ISSUER`) | build configuration |
| `client/src/net/buildInfo.ts` | `BUILD_INFO` | `import.meta.env` (`DEV`); the bare globals `__MR_BUILD_SHA__` and `__MR_BUILD_TIME__` the build defines | build configuration |
| `client/src/main.ts` | `TELEMETRY_CONFIG`, `WORLD_TICKET_ISSUER`, `WORLD_ACCESS`, `main` | `import.meta.env` (`VITE_MR_OTLP_ENDPOINT`, `VITE_MR_OTLP_INTERVAL_MS`, `VITE_MR_WORLD_TICKET_ISSUER`, `VITE_MR_OIDC_CLIENT_ID`, `VITE_MR_OIDC_REDIRECT_URI`, `DEV`) | build configuration |
| `client/src/shell/account.ts` | `SIGN_IN_OFFER` | `import.meta.env` (`VITE_MR_OIDC_PROVIDER_NAME`) | build configuration |
| `client/src/input/bindingStore.ts` | `browserStorage` | `window.` (`window.localStorage`); its three callers in `client/src/shell/inputState.ts` (`bindings`, `padBindings`, `applyTables`) and three in `client/src/main.ts` (`textStep`, `main` twice) take the handle it returns | device storage |
| `client/src/net/authToken.ts` | `TokenStorageHost`, `createAuthTokenGate`, `readAuthKind`, `writeAuthKind` | `localStorage`, `sessionStorage` of the injected host | credential storage |
| `client/src/net/claimCode.ts` | `ClaimCodeHost`, `claimCode` | `sessionStorage`, `readonly crypto?` of the injected host | credential storage |
| `client/src/net/oidc.ts` | `OidcHost`, `computeChallenge`, `createOidcClient` | `sessionStorage`, `readonly crypto?`, `readonly fetch?`, `readonly location?`, `readonly history?` of the injected host | sign-in navigation |
| `client/src/net/hostAccess.ts` | `storageMethod`, `drawRandomBytes` | `sessionStorage`, `localStorage`, `crypto` of the host its three callers pass in (`net/authToken.ts`, `net/claimCode.ts`, `net/oidc.ts`) | credential storage, sign-in navigation |
| `client/src/net/connection.ts` | `connect` | `globalThis` handed as the host at ten call sites (`createAuthTokenGate`, `createOidcClient`, `writeAuthKind`, `wasEverAuthenticated` twice, `claimCode.hasUnconsumed` twice, `.read`, `.mint`, `.clear`) | credential storage |
| `client/src/net/connection.ts` | `connect` (`beginOidcRedirect`) | `globalThis` read for `location.assign` | sign-in navigation |
| `client/src/shell/account.ts` | `applyClaim`, `openProfile` | `globalThis` handed to `claimCode.clear`, `.hasSeenFirstRunNudge`, `.markFirstRunNudgeSeen` | credential storage |
| `client/src/platform/handoff.ts` | `openExternal`, `saveFile` | `window.` (`window.open`, for the Steam store entry `applyMenuStep` passes); `createObjectURL`, `Blob`, a hidden `<a download>`, `revokeObjectURL` (for the personal-data export `downloadExportBundle` passes and the bug bundle `downloadBugBundle` passes) | hand-off |
| `client/src/render/resizeWiring.ts` | `installResizeHandler` | `innerWidth`, `innerHeight`, `devicePixelRatio`, the `resize` event and the root style of the injected `ResizeWindow` | window size |
| `client/src/render/world.ts` | `WorldRenderer` (`init`) | `window.` (`innerWidth`, `innerHeight`, `devicePixelRatio`) | window size |
| `client/src/main.ts` | `main` | `window.` handed to `installResizeHandler`; `innerWidth`, `innerHeight` for the request prompt | window size |
| `client/src/main.ts` | module scope | `window.` (`blur`), `visibilitychange`, `document.visibilityState`: both release held input | visibility and page life |
| `client/src/net/connection.ts` | `connect` | `window.` (`pagehide`, `pageshow`) | visibility and page life |
| `client/src/render/motionPreference.ts` | `MatchMediaHost`, `motionPreferenceFromWindow` | `matchMedia` of the injected host, `window` by default | motion preference |
| `client/src/shell/screenContext.ts` | `motionPreference` | calls `motionPreferenceFromWindow` with its default host, once at import | motion preference |
| `client/src/main.ts` | module scope | `window.` (`keydown` in the capture phase, `keydown`, `keyup`) | keyboard |
| `client/src/shell/inputState.ts` | `pad` | `navigator.` (`getGamepads`), read at each poll | gamepad |
| `client/src/input/pointerSource.ts` | `BROWSER_CLOCK` | `window.` (`setTimeout`, `clearTimeout`); pointer events on the game-screen element | pointer |
| `client/src/main.ts` | `LOCALE` | `window.` (`window.location.search`), `navigator.` (`languages`); writes `<html lang, dir>` | locale |
| `client/src/main.ts` | `main` | `navigator.` (`userAgent`, `maxTouchPoints`) handed to telemetry as hints | device hints |
| `client/src/main.ts` | module scope | `window.` (`error`, `unhandledrejection`) | error capture |
| `client/src/main.ts` | `main` | `requestAnimationFrame` | frame clock |
| `client/src/main.ts` | module scope | `window.` (`__game`, `__mrTrade`, `__mrPvp`, `__mrTactics` under `import.meta.env` `DEV`; `__mrBuild`) | debug hooks |
| `client/src/net/connection.ts` | `connect` (`build`) | the SDK's WebSocket, opened by `DbConnection.builder().withUri(…)` to the target's address | network and page policy |
| `client/src/observability/telemetry.ts` | `loadOtelSdk` | the metrics exporter's HTTP request to the build's endpoint, made toward an `official` or `test` target, and toward a `local` world whose player turned telemetry on | network and page policy |
| `client/src/render/world.ts` | `WorldRenderer` | Pixi's `Assets.load` of the art atlases, from the page's own origin | network and page policy |
| `client/src/shell/config.ts` | module scope (`STEP_MS`, `PROTOCOL_VERSION`) | the wasm package, compiled when the module is imported | network and page policy |
| `client/src/render/world.ts` | `WorldRenderer` (`init`) | the GPU context Pixi's `Application.init` creates on its canvas, and its `webglcontextrestored` event | rendering |

No file reads or requests fullscreen, and no file calls Steam; the store entry above is the only
Steam-related reach. The wasm module and the bundle's own chunks load from the page's origin like
the art.

### 1.3 Concerns, their ports and what each adapter provides

Every concern has one owner. The owner is a port, a module under `client/src/platform/`, only
where a second host is known to need one (1.5): "one port per concern" and "no port for a single
implementation no second host needs" are read together as one owner per concern. Every other concern keeps the owner it has: an
injected structural type the real global satisfies, or the module that registers the DOM event.
The Electron and Tauri columns say what that shell's adapter provides; "same web API" means the
shell provides nothing of its own and the browser code runs. A claim
about a shell comes from its documentation unless it says "unverified"; none was run here.

| Concern | Owner | Browser | Electron | Tauri |
|---|---|---|---|---|
| shell document | `readShellDocument` in `client/src/net/shellDocument.ts`, called once by `client/src/shell/config.ts` | the classic script `/shell-config.js` sets the page global | the preload sets it with `contextBridge.exposeInMainWorld` (measured, `docs/local-play.md` section 2) | an initialization script sets it before the document is parsed (documented; set by one in the overlay probe, its order against the page's scripts not checked: `docs/local-play.md` section 2) |
| build configuration | the build, no port: `import.meta.env` and the two build globals are fixed when the bundle is built, and one bundle serves every host | the build's values | the same bundle, so the same values | the same bundle, so the same values |
| device storage | `StorageLike` in `client/src/input/bindingStore.ts`, resolved by `browserStorage` | `window.localStorage` | same web API; the shell registers its page scheme as standard so Web Storage is enabled | same web API; persistence across launches under the app's scheme is unverified |
| credential storage | `TokenStorageHost` (`client/src/net/authToken.ts`), `ClaimCodeHost` (`client/src/net/claimCode.ts`) | `sessionStorage` and `localStorage` of `globalThis`, by target kind | same web API | same web API |
| sign-in navigation | `OidcHost` in `client/src/net/oidc.ts`; the credential port of 1.4 replaces it under a shell | `location.assign` to the issuer, the return leg read from `location` and cleaned with `history.replaceState` | nothing: the shell refuses navigation off its origin and hands a credential instead (1.4) | nothing: the same |
| hand-off | `client/src/platform/handoff.ts`: `openExternal`, `saveFile` | `window.open(url, '_blank', 'noopener')`; a blob URL on a hidden `<a download>` | the bridge's `openExternal` (the system browser or the Steam overlay's store page) and `saveFile` (a save dialog, then a write); where the shell supplies neither, `window.open` and the blob download run and its own handlers decide (`setWindowOpenHandler`, `will-download`) | the bridge's `openExternal` (the opener plugin or the overlay) and `saveFile` (a save dialog, then a write); a blob download is reported to fail under WKWebView, so `saveFile` is required there |
| window size | `ResizeWindow` in `client/src/render/resizeWiring.ts` | `window` | same web API | same web API |
| visibility and page life | `main.ts` (`blur`, `visibilitychange`) and `connect` in `client/src/net/connection.ts` (`pagehide`, `pageshow`) register the DOM events; no port | `blur`, `visibilitychange`, `pagehide`, `pageshow` | same web API, unverified; the overlay signal of 1.4 is separate | same web API, unverified |
| motion preference | `MatchMediaHost` in `client/src/render/motionPreference.ts` | `window.matchMedia` | same web API | same web API |
| keyboard | `KeyEventLike` in `client/src/input/keyboardSource.ts`; `main.ts` registers the DOM events | `keydown`, `keyup` on `window` | same web API | same web API |
| gamepad | `getPads` of `GamepadSource` in `client/src/input/gamepadSource.ts`, bound in `client/src/shell/inputState.ts` | `navigator.getGamepads` | same web API (Chromium) | same web API where the webview has it: WebKitGTK builds it only with libmanette and WKWebView is reported to return an empty list (1.4, the pad the Gamepad API does not show) |
| pointer | `PointerClock` in `client/src/input/pointerSource.ts`; the source registers its own DOM events | DOM pointer events, `window.setTimeout` | same web API | same web API |
| locale | `main.ts`, no port: it reads the `locale` query parameter first, then `navigator.languages` | the page URL and the browser's languages | the shell adds `?locale=` to the URL it loads when Steam's language differs | the same |
| device hints | `DeviceHints` in `client/src/observability/deviceClass.ts` | `navigator.userAgent`, `navigator.maxTouchPoints` | same web API | same web API |
| error capture | `main.ts` registers the DOM events; no port | `error`, `unhandledrejection` on `window` | same web API | same web API |
| frame clock | `main.ts` (`main`); no port | `requestAnimationFrame` | same web API | same web API |
| debug hooks | `main.ts`, no port: the four hooks are assigned only in a development build | properties of `window` | same web API | same web API |
| network and page policy | the SDK, the exporter, Pixi and the wasm loader, which open their own connections; no port | the page's origin and the configured addresses, with no content security policy | the app protocol serves the bundle, its art and the wasm module; the shell's content security policy names the world's server in `connect-src` and allows `'unsafe-eval'` (the SDK's serializers, Pixi and wasm compilation), the `style` attributes of `index.html` and `blob:` workers (measured in Chromium, `docs/local-play.md` section 2) | the same bundle and the same policy, sent by a scheme handler of the shell's own: Tauri's built-in asset protocol is not used, and its configured policy covers that protocol only (`docs/refactors/desktop-shells.md` section 4); unmeasured in a webview that is not Chromium |
| rendering | `WorldRenderer` in `client/src/render/world.ts`, through Pixi; no port | the browser's WebGL or WebGPU | Chromium's; of the switch combinations tried on Windows, the Steam overlay worked only with both `--in-process-gpu` and `--disable-direct-composition`, which `electronEnableSteamOverlay()` sets (`docs/local-play.md` section 2) | the webview's: a WebKit build drew the client with WebGL2 and no `navigator.gpu` (`docs/local-play.md` section 2) |

### 1.4 Ports with no call site today

The spec names these concerns. This plan adds no port for them; the slice that writes the first
call site adds the port, under `client/src/platform/`, with the browser adapter as its default.
The overlay's is `platform/overlay.ts` and the on-screen keyboard's `platform/keyboard.ts`; no
client code reaches the others.

| Concern | First call site comes from | Browser | Electron | Tauri |
|---|---|---|---|---|
| a credential the shell supplies | the Steam sign-in slice of M-account-service: one more `ConnectCredential` source for `connect` | none: the OIDC flow | the bridge hands an ID token; the Steam ticket stays in the main process (`auth.getAuthTicketForWebApi`) | the bridge hands an ID token (`User::authentication_session_ticket_for_webapi` in the Rust process) |
| achievements | M-steam-features | a no-op | `achievement.activate(name)` behind a bridge function | `UserStats::achievement(name)` and `store_stats` behind a bridge function |
| the overlay opened | the Steamworks slice: for a key held when Shift+Tab opens the overlay, the page gets no `keyup` in either shell on Windows (one synthesized key press per start, `docs/local-play.md` section 2) | `platform/overlay.ts`: `overlayOpen()` answers `false` | the page gets no `blur`. On Linux x64 and Windows x64 the app loads the project's own build of `steamworks.js`, which lists `GameOverlayActivated`; the main process registers for it after every start of Steam (`steam.ts`), keeps the one state (`overlaySignal.ts`) and tells each window, whose preload answers the bridge's `overlayOpen()`. The page's pad gate takes it as a reason, so the opening lets go of everything held. The published 0.4.0 package, which macOS keeps, exposes no such callback: there the answer stays `false` | `GameOverlayActivated { active }` in the Rust crate; the page gets `blur` when the shell's overlay surface takes the focus |
| an on-screen keyboard a pad can type on | the Steamworks slice: A on the pad with a text field focused (`shell/input.ts`, through `shell/padTyping.ts`) | `platform/keyboard.ts`: `showKeyboard(field)` answers `unavailable`, and the page draws its own keyboard (`ui/padKeyboard.ts`) | the bridge's `showKeyboard`: the main process (`steamKeyboard.ts`) asks Steam for its floating keyboard over the field's rectangle and answers `closed`, `unavailable` or `busy`. Steam draws it only in Big Picture mode or on a Steam Deck (`docs/local-play.md` section 2); elsewhere the answer is `unavailable`, and the page draws its own | no bridge verb: `unavailable`, and the page draws its own |
| a pad the Gamepad API does not show (Steam Input, or a webview without the API) | no slice: under Steam the route is the browser's Gamepad API (`docs/DECISIONS.md`, "Under Steam the game reads the pad through the browser's Gamepad API, and the app calls no Steam Input API"). A bridge read, if a pad is ever shown to need one, gives the pad source in `client/src/shell/inputState.ts` (`pad`), and the launcher's in `desktop/launcher/src/padKeys.ts`, a read function from the bridge in place of `navigator.getGamepads` | none: `navigator.getGamepads` | none: started from the Steam library with Steam Input on, Steam presents the pad as one Xbox pad with the `standard` mapping, which the page's Gamepad API lists and the gamepad concern reads, one press as one press. Measured on Windows with one pad model, as a non-Steam shortcut with Steam Input enabled by hand; started outside Steam, and with Steam Input disabled, the page listed no pad for it, and presses were not shown to have been made there (`docs/local-play.md` section 2, "What a pad looks like to the page under Steam"). The bridge read would be a function over `input.getDigitalAction` | not read with a pad; the bridge read would be the same function, over `Input::get_digital_action_data` |
| fullscreen | whichever slice adds a fullscreen control | `requestFullscreen` | `BrowserWindow.setFullScreen` | the window's `setFullscreen` (unverified) |

### 1.5 The shape: ports where a second host needs one, one bundle, a run-time bridge

- **A port is a module under `client/src/platform/`** that exports plain functions and holds
  today's browser code as its default. `ui/`, `net/`, `input/`, `render/`, `tactics/`, the shell
  modules and `main.ts` may import it; it imports none of them.
- **This plan adds one port: `platform/handoff.ts`**, for what the client hands to the
  host's operating system. `openExternal(url)` opens an address outside the game; `saveFile`
  writes a file the client generated. A second host needs both: the desktop shell as specified
  refuses `window.open` (the Electron shell, `desktop/electron`), and a blob download is not
  known to work in every webview.
- **Every other concern keeps its owner.** Ten structural types exist and each is satisfied by
  the real global and by a small fake: `TokenStorageHost`, `ClaimCodeHost`, `OidcHost`,
  `StorageLike`, `PadLike` with `getPads`, `KeyEventLike`, `PointerClock`, `MatchMediaHost`,
  `ResizeWindow` and `DeviceHints`. Each is the owner of its concern. `globalThis`, `window` and
  `navigator` are handed to them at the composition points.
- **A shell supplies a port's function through one page global, the shell bridge.** It is set
  before the client module runs, by the hook that sets the shell document (an Electron preload,
  a Tauri initialization script), and holds only functions, one per port verb the shell
  overrides. It is an own property of the page global that the page cannot write or
  reconfigure, as the shell document is. The client reads it at each call, the property once, the
  way `readShellDocument` reads the shell document; a verb the bridge does not hold runs the
  browser code. Both shells implement the same bridge, so one bundle runs in a tab, in Electron
  and in Tauri. Its name is `__MR_SHELL_HOST__`, read by `readShellHost` beside the ports.
- **The bridge reader is `platform/shellHost.ts`.** A page global the client honours is behaviour
  a caller can observe, so it is a feature of the first shell that supplies a function (the
  Electron app, for `openExternal` and `saveFile`), not a part of this refactor; the Steam sign-in
  adds the credential. `readShellHost` returns the verbs the bridge holds as own functions, and
  `handoff.ts` calls one where it is held and its browser code where it is not, so a browser tab
  behaves as before. Under a bridge `saveFile`'s `onBlocked` runs after the shell has answered.
  The personal-data export and the bug bundle both save through `saveFile`.
- **Rules for any shell's bridge.** A bridge function validates in the shell's own process and
  trusts nothing the page sends: `openExternal` takes only an address on the shell's allow-list;
  `saveFile` writes only where the player picks in a dialog. `saveFile` is given the personal-data
  export: a shell never logs it and never sends it anywhere but the chosen file. No Steamworks
  or Node object crosses the bridge, only strings and plain data.
- **What this asks of the shell's specification.** The Electron shell is specified, in
  M-local-play, with a preload that exposes the shell document "and nothing else" and with "no IPC
  channel to the page"; the Steam sign-in, in M-account-service, already hands the page a token
  through a preload hook. A bridge needs that text to allow the bridge's named functions. Whether
  a shell's page may call into the shell at all is a question of the shell's security posture,
  which is the operator's: the bridge is this plan's default, and the operator may overrule it.
  Nothing in section 4 waits on the answer. If the answer is no, the ports stand, their browser
  code runs under the shell, and the shell handles `window.open` and the download in its own
  process; the shell's refusal of `window.open` then becomes "an address on the allow-list goes to
  the system browser, every other is refused".

### 1.6 Shapes judged

A judge scored four shapes from one dossier of the facts above, 0 to 10 per criterion, on a
rubric and tie-break fixed beforehand (the tie-break, for totals within 3 points, was the first
criterion, then the second, then the unweighted total).

- **A, one host object injected at boot:** one `Host` interface with a member per concern, a
  browser implementation, and a shell laying its members over it.
- **B, a port module per concern with the adapter chosen at build time:** seven port modules, an
  implementation file per host selected by a build variable, one bundle per host.
- **C, ports only where a second host needs one, one bundle, a run-time bridge:** this section.
- **D, the web platform is the port:** no client seam; each shell makes `window.open`, the blob
  download and navigation behave inside its own process.

| Criterion | Weight | A | B | C | D |
|---|---|---|---|---|---|
| 1. What each shell must write | 3 | 7 | 2 | 9 | 6 |
| 2. How it tests with the client's existing fakes | 3 | 5 | 3 | 9 | 10 |
| 3. What leaves `main.ts` | 2 | 5 | 5 | 7 | 5 |
| 4. No abstraction without a second host | 2 | 3 | 3 | 10 | 10 |
| 5. Safety as refactor slices | 2 | 4 | 3 | 8 | 10 |
| 6. Fit with what is recorded and specced | 3 | 6 | 2 | 8 | 3 |
| Total | 150 | 78 | 43 | 128 | 107 |

C is first by 21 points, so the tie-break did not apply. What decided it: A routes six concerns
through members no second host needs and moves listener registration out of `main.ts`; B builds
one bundle per shell, which the overlay probe's "the same bundle in both shells" rules out, and
faking a port needs a module mock; D adds no port for the Steam calls and leaves a webview that
cannot download a blob with no answer.

The judge named what would reverse the result. If the shell's specified rule, "no IPC channel to
the page", stands as written, the bridge is not allowed, C scores 107, level with D, and D wins the
tie-break. That reversal does not change section 4: `handoff.ts` defaults to the web APIs, so a
shell that supplies no bridge function handles `window.open` and the download in its own
process, which is D's mechanism behind C's port. The judge also noted that a shell may choose
this per verb, for example a bridge for the file save and its own handler for links.

### 1.7 What is not measured

- Whether `blur`, `visibilitychange` and `pagehide` fire in each shell's webview when its window
  is minimised, hidden or loses the focus. (On Windows the Steam overlay opening fires none of them
  in Electron; in Tauri's WebView2, measured only with the overlay surface the probe adds, it fires
  `blur` alone, with `focus` when it closes: `docs/local-play.md` section 2.)
- Whether a blob download and `window.open` behave in each Tauri webview when the shell handles
  them; whether Web Storage persists across launches under Tauri's origin. (In Electron both are
  refused and Web Storage persists: `docs/local-play.md` section 2.)
- How a Tauri initialization script reaches `invoke` without turning on `withGlobalTauri`, which
  exposes the whole Tauri API to the page.
- Whether a pad under Steam Input reaches the Gamepad API of the Tauri app's webviews, and of the
  Electron app's outside Windows. (In the Electron app's Chromium on Windows it does, for the one
  pad model read, when the app is started from the Steam library with Steam Input on:
  `docs/local-play.md` section 2, "What a pad looks like to the page under Steam".)
- Whether the page loads under a content security policy in a webview that is not Chromium, and
  whether a `blob:` download passes one. (What the page needs from a policy in Chromium is
  measured: `docs/local-play.md` section 2.)

The shell slices measure these; none changes an extraction below.

## 2. The rest of `docs/refactors/client-shell.md`

### 2.1 The twelve extraction lines against `main.ts`

The starting point is the list `client-shell.md` holds at `192b8b3d`: twelve numbered lines,
extractions 7 to 18, each naming a module under `client/src/shell/` and the symbols it takes.
Measured against `main.ts` at that commit, which holds 257 top-level declarations: the twelve
lines name 213 symbols, and 208 of them are declared in `main.ts`.

- **Five named symbols are not declared in `main.ts`:** `openPropose` (extraction 12) and
  `TRADE_ANSWER`, `TRADE_SETTLE`, `TRADE_CANCEL`, `TRADE_PROPOSE` (extraction 16). Section 4
  leaves them out.
- **42 declarations are named by no line and are not in "What `main.ts` keeps".** 41 of them have
  an owner: `shell/config.ts` holds four sign-in constants (`OPERATED_BY_US`, `OIDC_ISSUER`,
  `SIGN_IN_MODE`, `ACCOUNT_REQUIRED`), `shell/notices.ts` holds `openedTradeSessions`,
  `shell/battleFrame.ts` holds the battle playback (`resultsAwaitDrain`, `serverClock`,
  `feedTacticsShell`, `holdResultsForPlayback`), `shell/frames.ts` holds `worldIsBare`,
  `shell/movement.ts` holds `owed`, `lastRendered`, `worldRevealed`, `zoneWarpsById` and
  `zoneWarps`, `shell/account.ts` holds `SIGN_IN_OFFER` and `ownNameModel`, `shell/screens.ts`
  holds the trade editor (`pendingTradeOpen`, `TRADE_OPEN_WAIT_MS`, `knownSessionIds`,
  `resetTradeSessionState`, `openTradeEditor`, `closeTradeEditor`, `tradeOpenExpired`),
  `shell/menu.ts` holds the sign-in gate (`signInGate`, `saidGateLine`, `signInGateView`,
  `showSignInGate`, `lowerSignInGate`, `applySignInGate`, `holdSignInGate`), `shell/views.ts`
  holds `evolutionNoticeOk`, `shell/input.ts` holds the pad poll (`TerminalPhase`,
  `terminalPhase`, `padPhase`, `pollTerminalPad`, `pollPad`, `pressEdges`,
  `settleControlsCapture`), and `shell/devHooks.ts` holds the rest: `MrSessionOffer`,
  `mrSessionOffer`.
  `protocolMismatchLine` stays in `main.ts` beside the `connect` callback that calls it. A world's
  own gate (`worldGate`, `formatGateTime`, `gatesDown`, `syncGateFrame`, `applyWorldGate`) came
  after this measurement and is in `shell/menu.ts` with the sign-in gate it shares the frame with.
- **`main.ts` registers 23 batch listeners.** Three have no place in that list's registration
  order: the Name section's repaint, the sign-in gate's lowering and the server-clock feed after
  `refreshBattle`; and the listener it names for the trade panel follows the trade sessions.
  `client-shell.md`'s "Registration order" lists all 23 in the order `main.ts` registers them.
- **Three call cycles cross the module map.** `applyMenuStep` calls `dispatch` and
  `showSignInGate` calls `applyStack` (both menu); `runInteract` (interact) calls `dispatch`;
  `closeTradeEditor` (screens) calls `dispatch`. `commands.ts` sits above all three in the map
  and imports them. Their callers reach `dispatch` and `applyStack` through the command port
  (2.2). The battle port serves `battleFrame.ts` alone.
- **One lower module writes a higher one's bindings.** `holdResultsForPlayback`
  (`shell/battleFrame.ts`) clears `outcomeShownAtMs` and `autoContinuedAtMs`, which `frames.ts`
  owns, through the battle port (2.2), whose `clearOutcomeEdge` is the `frames.ts` owner function
  of that name.

### 2.2 The command port

`dispatch` and `applyStack` are reached from four modules below `commands.ts`. They get one
port: `client/src/shell/commandPort.ts`, a module that imports no shell module and holds a typed
object with those two members, installed once by `main.ts` before its first listener registers
and throwing until then, as the hint host does. `battleFrame.ts`, `screens.ts`, `menu.ts` and
`interact.ts` call it. The battle port (`installBattlePort`, `shell/battleFrame.ts`) carries what
only the battle frame needs from the stack: the read of `contextStack` in
`popOverBattleBeforeSwitch` and `buildResultsPanel`, and a function that clears the outcome edge
for `holdResultsForPlayback`. Of the command port's eight callers, `buildDeployPanel`,
`buildResultsPanel`, `tacticsShellDeps` and `popOverBattleBeforeSwitch` call it from
`shell/battleFrame.ts`, `closeTradeEditor` from `shell/screens.ts`, `applyMenuStep` and
`showSignInGate` from `shell/menu.ts`, and `runInteract` from `shell/interact.ts`, so moving it
into its module changes no call to `dispatch` or `applyStack`.

### 2.3 Disposition of extractions 7 to 18

Each of the twelve is carried into section 4, which is the one list, or is built;
`client-shell.md` keeps its rules, module map, ports, pumps and owner tables and points here. The
numbers in the first column are the list's at `192b8b3d`, not the rows of the module map. "Kept"
means the same module takes the same responsibility, with the symbols section 4 lists or, once
built, the symbols it holds. None is superseded and none is dropped.

| Extraction | Module | Disposition | Section 4 |
|---|---|---|---|
| 7 | `shell/notices.ts` | kept; takes `openedTradeSessions` as well | none: built |
| 8 | `shell/battleFrame.ts` | kept; takes the battle playback symbols; its port carries the stack reads and the outcome edge, and the command port the rest | none: built |
| 9 | `shell/frames.ts` | kept; takes `worldIsBare` | none: built |
| 10 | `shell/movement.ts` | kept; takes `owed`, `lastRendered`, `worldRevealed`, `zoneWarpsById`, `zoneWarps` | none: built |
| 11 | `shell/account.ts` | kept; takes `SIGN_IN_OFFER`, `ownNameModel` and the Name repaint; its export download calls `saveFile` | none: built |
| 12 | `shell/screens.ts` | kept; takes the trade editor symbols | none: built |
| 13 | `shell/menu.ts` | kept; takes the sign-in gate and a world's gate; its host carries the boot locale and whether the client has a world access | none: built |
| 14 | `shell/interact.ts` | kept; `evolutionNoticeOk` is a mount of `shell/views.ts` | none: built |
| 15 | `shell/bugReport.ts` | kept; its bug bundle save calls `saveFile` | none: built |
| 16 | `shell/commands.ts` | kept | none: built |
| 17 | `shell/input.ts` | kept; takes the pad poll | none: built |
| 18 | `shell/devHooks.ts` | kept; takes `MrSessionOffer`, `mrSessionOffer` | none: built |

All twelve keep their relative order. The callers in 2.1's three cycles reach `dispatch` and
`applyStack` through the command port (2.2), and the issuer `account.ts` builds the sign-in offer
from is in `shell/config.ts`. `account.ts`'s export download and `bugReport.ts`'s bug bundle
(both through `saveFile`) and `menu.ts`'s store row (`openExternal`) call the hand-off port,
`platform/handoff.ts`.

## 3. Duplication and structure across `client/src/`

### 3.1 How it was measured

A scan hashes every window of six consecutive normalised lines (comments, imports and bare
punctuation dropped; the catalogs excluded) across the non-test files: 51 clone pairs, 392
paired lines. Three readers then went through `ui/`, `net/` with `shell/` and `main.ts`, and
`render/` with `input/`, `tactics/` and `prediction/`, reading every copy of each candidate. Each
finding below was checked against the code again before it was written down.

### 3.2 Findings

"Extraction" names the row of section 4. "Not worth moving" gives the reason.

| # | What repeats or sits in the wrong place | Where | Outcome |
|---|---|---|---|
| D1 | `ensureElement` and `frameAnchor`, declared once and imported by four views (a fifth `ensureElement`, in `ui/evolutionNotice.ts`, is a different function) | `ui/domParts.ts`, imported by `ui/claimView.ts`, `ui/controlsView.ts`, `ui/privacyView.ts`, `ui/sessionView.ts` | built: `ui/domParts.ts` |
| D2 | three SDK row shapes, declared once and imported by `wireTables` | `net/rowConvert.ts` (`SdkPlayerConversation`, `SdkHealLocationRow`, `SdkNpcRow`), imported by `net/connection.ts` | built: `net/rowConvert.ts` exports them |
| D3 | narrowing an injected host to one storage method, drawing random bytes, hex encoding, the `prefix\|uri\|db` key, declared once and imported by three modules | `net/hostAccess.ts` (`storageMethod`, `drawRandomBytes`, `toLowerHex`, `targetKey`), imported by `net/authToken.ts`, `net/claimCode.ts`, `net/oidc.ts` | built: `net/hostAccess.ts`; each caller keeps its own failure direction |
| D4 | the keep-set reconcile loop, written once and called by the twelve keyed view reconciles | `net/store.ts` (`#reconcileKeyed`; monsters, inventory and export chunks pass `shallowRowEq`, battles, trade sessions, quests and the six tactical views `deepRowEq`) | built: `#reconcileKeyed` takes the equality as a parameter |
| D5 | the insert, update and delete registration of a table, written once and called by twelve tables | `net/connection.ts` (`wireRows`, local to `wireTables`) | built: `wireRows` registers the three in that order |
| D6 | the battle panels' element helper, root and title, and countdown line, each written once | `tactics/panelParts.ts` (`el`, `battleRoot`, `CountdownLine`), imported by `tactics/clock.ts`, `tactics/hud.ts`, `tactics/deployPanel.ts`, `tactics/results.ts`, `tactics/tacticsBattle.ts` | built: `tactics/panelParts.ts`; each panel names its own class, and the tag and parent of its countdown line |
| D7 | store-to-view-model mappers kept apart from the wasm port | `tactics/storeMap.ts` (`shellKind`, `activeUnitOf`, `statusTagOf`, `intentKind`, `overlaySets`, `unitRowOf`), beside the wasm port `tactics/wasm.ts` whose types they read | built: `tactics/storeMap.ts` |
| D8 | the Blob, object URL and hidden anchor of a download, written once and called by the two downloads | `platform/handoff.ts` (`saveFile`), called by `shell/account.ts` (`downloadExportBundle`) and `shell/bugReport.ts` (`downloadBugBundle`) | built: `saveFile` in `platform/handoff.ts`; each caller passes its own `onBlocked` (the export logs a fixed line, the bug bundle logs its bundle) |
| D9 | `globalThis` handed as the host at ten call sites | `net/connection.ts` (`connect`) | not worth moving: one local alias saves ten identical words and changes no dependency; `connect` takes a host option when a shell supplies a credential |
| D10 | "if the view is open, refresh it" batch listeners with the same inner `try` | `shell/screens.ts` (quest log, heal, shop, leaderboard, challenges) | not worth moving: their guards and log tags differ, and a helper saves under thirty lines |
| D11 | SDK row and store row types mirror each other | `net/rowConvert.ts`, `net/store.ts`, `ui/exportAssembly.ts` | not worth moving: they are the two sides of the conversion boundary and differ at identity, enums and essence |
| D12 | a store row rebuilt into an SDK shape so `convert` can unwrap it | `shell/movement.ts` (`reconcileFromStore`), `convert/convert.ts` | not worth moving: eight lines, and the fix is a store-shaped overload in `convert/`, which no row of section 4 takes |
| D13 | frame section helpers (`sectionHeader`, the claim and privacy row sections) | `ui/claimView.ts`, `ui/privacyView.ts`, `ui/renameView.ts`, `ui/sessionView.ts` | not worth moving: two or three copies of four to thirty lines whose differences (a fallback row, a refused branch) would become parameters |
| D14 | hand-built title bars beside `createFrame` | `ui/boxView.ts`, `ui/raisingView.ts` and five smaller variants | not worth moving: five of the seven locate their bar in static markup, which `createFrame` does not do |
| D15 | the `ResizeObserver` that re-places a context sheet | `ui/boxView.ts`, `ui/raisingView.ts`, `ui/controlsView.ts`, `ui/shopView.ts` | not worth moving: four to six lines each, and the four placement bodies differ in slot and host |
| D16 | the keyed-render check | `ui/boxView.ts`, `ui/raisingView.ts` (the same private method) and five inline variants | not worth moving: sharing it hands each view's key field to a helper to save nine lines, and the variants key on different things |
| D17 | Start, Select and B handling at the top of each screen's button switch | eight files under `ui/screens/` | not worth moving: four lines per screen inside that screen's exhaustive switch; a helper returns a result each caller still branches on |
| D18 | the binding-table parsers for keys and for the pad | `input/bindingStore.ts` (`parseBindings`, `parsePadBindings`) | not worth moving: the two differ on purpose in how a duplicate claim is treated, so a generic parser carries both policies as parameters |
| D19 | the show and hide skeleton of the three battle panels | `tactics/deployPanel.ts`, `tactics/results.ts`, `tactics/tacticsBattle.ts` | not worth moving: the shared part is `ui/overlayA11y.ts` already; the rest is an order each panel states in its header |
| D20 | the window size read in two places | `render/world.ts` (`init`), `render/resizeWiring.ts` | not worth moving: three property reads; `init` applies its own scale on purpose |
| D21 | view-model shapes and the unknown-name fallback | `ui/boxModel.ts`, `ui/tradeModel.ts`, `ui/raisingModel.ts`, `ui/shopModel.ts` | not worth moving: they project different store rows, and one shape would couple the trade card to the box card |
| D22 | exhaustive event-tag switches, the protected-button subset, the empty overlay literals, the art-pack sheet rows | `tactics/presentation.ts`, `tactics/results.ts`, `input/bindings.ts`, `tactics/boardModel.ts`, `render/art/packs/` | not worth moving: each is a compile-time roster, a deliberate subset, two distinct types, or data a test checks against the files |

Single-sourced already, so nothing to do: overlay open and close (`ui/overlayA11y.ts`), the
frame feedback machine (`ui/frame.ts`), roving focus (`ui/screens/profileScreen.ts`), the context
sheet (`ui/contextSheet.ts`), the empty state (`ui/emptyState.ts`), HP percent
(`ui/boxModel.ts`), scale maths (`render/viewport.ts`), metric names (`observability/names.ts`),
interpolation constants (`shared/interpConfig.ts`) and movement marshalling
(`convert/convert.ts`).

## 4. Extractions, in order

Each row is one slice under `standards/spec-driven.md` section "Refactor slices". A **move**
relocates whole top-level symbols and is `tier: routine`; an **interface** change adds or changes
a signature, a port or an owner function and is `tier: hard`. No row does both. Every row adds no
feature and removes none: behaviour, public signatures outside the named symbols, registration
order and every asserted value stay as they are, and a defect met on the way is reported, never
fixed in the slice. The slice for a row deletes that row.

Every extraction this plan listed is made: no row is left.

## 5. Findings for follow-up

Defects and stale statements met while measuring. None is fixed by an extraction of section 4;
each has a tracked row, and a row that is fixed says so.

| # | Finding | Where | Follow-up |
|---|---|---|---|
| F1 | Comments name a check, a file or a line that is not there: `main.ts` as the owner of the OIDC navigation and of reducer-rejection routing, which `net/connection.ts` and `shell/session.ts` hold; a source-scan gate on `WorldRenderer.init`; `battleModel.ts` as an importer of `hpPercent`; `ui/frame.ts` as unwired | `client/src/net/oidc.ts`, `client/src/net/connection.ts`, `client/src/render/world.ts`, `client/src/ui/boxModel.ts`, `client/src/ui/frame.ts` | `R-st-21-NOTEA408CD` |
| F2 | Three exports have no production caller, only tests: `SIGN_IN_REASONS`, `characterFieldsFromWasm`, `EMPTY_OVERLAYS` | `client/src/net/oidc.ts`, `client/src/convert/convert.ts`, `client/src/tactics/boardModel.ts` | `R-st-21-NOTECB143D` |
| F3 | Fixed: the bug bundle saves through `saveFile`, which removes the anchor and revokes the object URL in a `finally`, so a throw after the URL is made leaves neither behind | `client/src/shell/bugReport.ts` (`downloadBugBundle`), `client/src/platform/handoff.ts` (`saveFile`) | `R-st-21-NOTED582FF`, closed |
| F4 | The challenges listener builds its view model on every batch before it checks whether the panel shows | `client/src/main.ts` (the PvP batch listener) | `R-st-21-NOTEAD375C` |
